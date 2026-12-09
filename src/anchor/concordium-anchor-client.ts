import type { AnchorPayload } from "../audit/audit-log.js";
import type { AnchorClient, AnchorReceipt } from "./anchor-client.js";

/**
 * Configuration for the real Concordium testnet anchoring client.
 *
 * `grpcEndpoint`, `accountAddress` and `contractAddress` come from the
 * accountable owner's wallet step: a testnet account created in a
 * Concordium wallet, funded with free test CCD, whose owner has completed
 * identity verification for the "Verified by Concordium" badge.
 * `signingKey` is the account's Ed25519 signing key (hex), supplied at
 * runtime from the owner's secret store — it is never committed to the
 * repository and never logged. Without it the client can validate the
 * configuration but refuses to submit, exactly like the pre-wallet build.
 *
 * Transport note: `grpcEndpoint` names the submission gateway base URL.
 * The client submits through the official Concordium wallet-proxy REST
 * API (the same gateway Concordium's own wallets use) because node gRPC
 * ports (20000/20001) are unreachable from restricted networks; signing
 * and serialization are done locally with @concordium/web-sdk, so no key
 * material ever leaves the owner's machine.
 */
export interface ConcordiumAnchorConfig {
  /** Wallet-proxy base URL, e.g. "https://wallet-proxy.testnet.concordium.com". */
  grpcEndpoint?: string;
  /** Testnet account address that signs the anchoring transaction. */
  accountAddress?: string;
  /** Address of the deployed anchoring contract (index,subindex), e.g. "1234,0". */
  contractAddress?: string;
  /** Ed25519 signing key (hex) for the account, from the owner's secret store. */
  signingKey?: string;
}

export class AnchorNotConfiguredError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(
      "Concordium anchoring is not configured — missing: " +
        missing.join(", ") +
        ". These come from the owner's Concordium testnet wallet step " +
        "(create testnet wallet, claim free test CCD, complete identity verification). " +
        "Use MockAnchorClient for local runs until then.",
    );
    this.name = "AnchorNotConfiguredError";
    this.missing = missing;
  }
}

/** CCDExplorer (testnet) transaction page for a transaction hash. */
export function explorerTxUrl(txHash: string): string {
  return `https://testnet.ccdexplorer.io/testnet/transaction/${txHash}`;
}

/** Minimal structural view of the @concordium/web-sdk surface we use. The
 * SDK is loaded dynamically so the core package keeps zero runtime
 * dependencies; it is a devDependency used by the live demo runner. Only
 * its offline signing/serialization helpers are used — never its network
 * transports. */
interface SdkModule {
  AccountTransactionType: { Update: unknown };
  buildBasicAccountSigner: (signingKey: string) => unknown;
  signTransaction: (tx: unknown, signer: unknown) => Promise<unknown>;
  serializeAccountTransactionForSubmission: (tx: unknown, sig: unknown) => Uint8Array;
  getAccountTransactionHash: (tx: unknown, sig: unknown) => string;
  AccountAddress: { fromBase58: (s: string) => unknown };
  ContractAddress: { create: (index: bigint, subindex: bigint) => unknown };
  CcdAmount: { fromMicroCcd: (n: bigint) => unknown };
  Energy: { create: (n: bigint) => unknown };
  TransactionExpiry: { fromDate: (d: Date) => unknown };
  Parameter: { fromHexString: (h: string) => unknown };
  ReceiveName: { fromString: (s: string) => unknown };
  SequenceNumber: { create: (n: bigint) => unknown };
}

async function loadSdk(): Promise<SdkModule> {
  const specifier = "@concordium/web-sdk";
  return (await import(/* @vite-ignore */ specifier)) as unknown as SdkModule;
}

/** Serialize the anchoring contract's AnchorParams without a schema:
 * String = u32 LE length + UTF-8 bytes; u32 = little-endian. */
export function serializeAnchorParams(payload: AnchorPayload): string {
  const root = new TextEncoder().encode(payload.rootHash);
  const buf = new Uint8Array(4 + root.length + 12);
  const view = new DataView(buf.buffer);
  view.setUint32(0, root.length, true);
  buf.set(root, 4);
  view.setUint32(4 + root.length, payload.recordCount, true);
  view.setUint32(8 + root.length, payload.fromSeq, true);
  view.setUint32(12 + root.length, payload.toSeq, true);
  return Buffer.from(buf).toString("hex");
}

/** Decode the AnchoredEvent our contract emits:
 * String root_hash, u32 record_count, u32 from_seq, u32 to_seq, AccountAddress. */
export function decodeAnchoredEvent(hex: string): {
  rootHash: string;
  recordCount: number;
  fromSeq: number;
  toSeq: number;
} | null {
  try {
    const buf = Buffer.from(hex, "hex");
    const len = buf.readUInt32LE(0);
    const rootHash = buf.subarray(4, 4 + len).toString("utf8");
    const recordCount = buf.readUInt32LE(4 + len);
    const fromSeq = buf.readUInt32LE(8 + len);
    const toSeq = buf.readUInt32LE(12 + len);
    if (!/^[0-9a-f]{64}$/.test(rootHash)) return null;
    return { rootHash, recordCount, fromSeq, toSeq };
  } catch {
    return null;
  }
}

/** Retry helper: public testnet access from restricted networks can stall;
 * every HTTP call gets a hard per-attempt timeout and several attempts. */
async function fetchRetry(
  label: string,
  url: string,
  init: RequestInit = {},
  attempts = 5,
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(600_000) });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label} failed: ${String(lastErr)}`);
}

interface SubmissionStatus {
  status?: string;
  outcome?: unknown;
}

/** Deep-search a JSON value for the first array stored under `key`. */
function findArray(o: unknown, key: string): unknown[] | undefined {
  if (o && typeof o === "object") {
    const rec = o as Record<string, unknown>;
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
    for (const v of Object.values(rec)) {
      const f = findArray(v, key);
      if (f) return f;
    }
  }
  return undefined;
}

/**
 * Concordium testnet implementation of {@link AnchorClient}.
 *
 * Builds the contract-update transaction that submits the audit log's
 * root hash to the deployed `agent_anchor` contract (entrypoint
 * `agent_anchor.anchor`), signs it locally with @concordium/web-sdk,
 * submits the serialized block item through the official wallet-proxy
 * (`PUT /v0/submitRawTransaction`), and polls `/v0/submissionStatus`
 * until finalization. The returned receipt's explorer URL points at the
 * CCDExplorer transaction page. `verify` re-reads the finalized
 * transaction's emitted event from the chain (via the proxy) and checks
 * it commits to exactly the payload's root hash, record count and
 * sequence range — the anchor is never taken on the client's own word.
 */
export class ConcordiumAnchorClient implements AnchorClient {
  readonly kind = "concordium";
  readonly network = "concordium-testnet";
  private readonly config: ConcordiumAnchorConfig;
  private sdkPromise: Promise<SdkModule> | null = null;

  constructor(config: ConcordiumAnchorConfig = {}) {
    this.config = config;
  }

  private requireConfig(): Required<Omit<ConcordiumAnchorConfig, "signingKey">> {
    const missing: string[] = [];
    if (!this.config.grpcEndpoint) missing.push("grpcEndpoint");
    if (!this.config.accountAddress) missing.push("accountAddress (owner's testnet wallet)");
    if (!this.config.contractAddress) missing.push("contractAddress (anchoring contract)");
    if (missing.length > 0) {
      throw new AnchorNotConfiguredError(missing);
    }
    return this.config as Required<Omit<ConcordiumAnchorConfig, "signingKey">>;
  }

  private requireSigningKey(what: string): string {
    if (!this.config.signingKey) {
      throw new Error(
        `Concordium anchoring transport is not wired yet: configuration is complete, ` +
          `but ${what} needs the account signing key (config.signingKey, supplied from ` +
          `the owner's secret store at runtime).`,
      );
    }
    return this.config.signingKey;
  }

  private base(): string {
    return this.requireConfig().grpcEndpoint.replace(/\/+$/, "");
  }

  private sdk(): Promise<SdkModule> {
    if (!this.sdkPromise) this.sdkPromise = loadSdk();
    return this.sdkPromise;
  }

  private async submissionStatus(txHash: string): Promise<SubmissionStatus | null> {
    const r = await fetchRetry("submissionStatus", `${this.base()}/v0/submissionStatus/${txHash}`, {}, 3);
    if (!r.ok) return null;
    return (await r.json()) as SubmissionStatus;
  }

  /** Poll submission status until finalized (or ~15 minutes elapse). */
  private async waitFinalized(txHash: string): Promise<SubmissionStatus> {
    for (let i = 0; i < 45; i++) {
      const st = await this.submissionStatus(txHash).catch(() => null);
      if (st?.status === "finalized") return st;
      await new Promise((r) => setTimeout(r, 20_000));
    }
    throw new Error(`transaction ${txHash} not finalized in time`);
  }

  /** Events emitted by the finalized transaction, as hex strings. The
   * wallet-proxy reports them under `trace[].events` (the `outcome` field
   * itself is just the string "success"), so search the whole status. */
  private statusEvents(st: SubmissionStatus): string[] {
    const events = findArray(st, "events");
    return (events ?? []).filter((e): e is string => typeof e === "string");
  }

  private outcomeSucceeded(st: SubmissionStatus): boolean {
    const o = st.outcome as { outcome?: string } | string | undefined;
    if (o === undefined) return true;
    if (typeof o === "string") return o === "success";
    return o.outcome === undefined || o.outcome === "success";
  }

  async anchor(payload: AnchorPayload): Promise<AnchorReceipt> {
    const cfg = this.requireConfig();
    const signingKey = this.requireSigningKey("submitting to the testnet contract");
    const sdk = await this.sdk();
    const sender = sdk.AccountAddress.fromBase58(cfg.accountAddress);
    const signer = sdk.buildBasicAccountSigner(signingKey);
    const nonceResp = await fetchRetry("accNonce", `${this.base()}/v0/accNonce/${cfg.accountAddress}`, {}, 4);
    if (!nonceResp.ok) throw new Error(`accNonce failed: HTTP ${nonceResp.status}`);
    const { nonce } = (await nonceResp.json()) as { nonce: number };
    const [index, subindex] = cfg.contractAddress.split(",").map((s) => BigInt(s.trim()));
    const tx = {
      type: sdk.AccountTransactionType.Update,
      header: {
        sender,
        nonce: sdk.SequenceNumber.create(BigInt(nonce)),
        expiry: sdk.TransactionExpiry.fromDate(new Date(Date.now() + 3600_000)),
      },
      payload: {
        amount: sdk.CcdAmount.fromMicroCcd(0n),
        address: sdk.ContractAddress.create(index, subindex ?? 0n),
        receiveName: sdk.ReceiveName.fromString("agent_anchor.anchor"),
        message: sdk.Parameter.fromHexString(serializeAnchorParams(payload)),
        maxContractExecutionEnergy: sdk.Energy.create(30_000n),
      },
    };
    const signature = await sdk.signTransaction(tx, signer);
    const txHash = sdk.getAccountTransactionHash(tx, signature);
    const pre = await this.submissionStatus(txHash).catch(() => null);
    if (!pre || pre.status === "absent") {
      const forSubmission = sdk.serializeAccountTransactionForSubmission(tx, signature);
      // The wallet-proxy expects a bare block item: drop the leading
      // version byte (the next byte is already the block-item kind).
      const raw = Buffer.from(forSubmission).subarray(1);
      const put = await fetchRetry(
        "submitRawTransaction",
        `${this.base()}/v0/submitRawTransaction`,
        { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: Buffer.from(raw) },
        3,
      );
      if (!put.ok) {
        throw new Error(`submitRawTransaction failed: HTTP ${put.status} ${(await put.text()).slice(0, 200)}`);
      }
    }
    const st = await this.waitFinalized(txHash);
    if (!this.outcomeSucceeded(st)) {
      throw new Error(`anchor transaction finalized but did not succeed: ${JSON.stringify(st.outcome).slice(0, 300)}`);
    }
    return {
      anchorId: txHash,
      clientKind: this.kind,
      network: this.network,
      rootHash: payload.rootHash,
      recordCount: payload.recordCount,
      anchoredAt: new Date().toISOString(),
      explorerUrl: explorerTxUrl(txHash),
    };
  }

  async getReceipt(anchorId: string): Promise<AnchorReceipt | null> {
    this.requireConfig();
    this.requireSigningKey("reading anchors back from CCDExplorer");
    const st = await this.submissionStatus(anchorId).catch(() => null);
    if (!st || st.status !== "finalized" || !this.outcomeSucceeded(st)) return null;
    for (const ev of this.statusEvents(st)) {
      const rec = decodeAnchoredEvent(ev);
      if (rec) {
        return {
          anchorId,
          clientKind: this.kind,
          network: this.network,
          rootHash: rec.rootHash,
          recordCount: rec.recordCount,
          anchoredAt: "",
          explorerUrl: explorerTxUrl(anchorId),
        };
      }
    }
    return null;
  }

  async verify(payload: AnchorPayload, receipt: AnchorReceipt): Promise<boolean> {
    this.requireConfig();
    this.requireSigningKey("on-chain verification");
    if (receipt.rootHash !== payload.rootHash || receipt.recordCount !== payload.recordCount) return false;
    const st = await this.submissionStatus(receipt.anchorId).catch(() => null);
    if (!st || st.status !== "finalized" || !this.outcomeSucceeded(st)) return false;
    return this.statusEvents(st).some((ev) => {
      const rec = decodeAnchoredEvent(ev);
      return (
        rec !== null &&
        rec.rootHash === payload.rootHash &&
        rec.recordCount === payload.recordCount &&
        rec.fromSeq === payload.fromSeq &&
        rec.toSeq === payload.toSeq
      );
    });
  }
}
