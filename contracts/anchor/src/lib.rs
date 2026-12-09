//! AgentAnchor anchoring contract (Concordium testnet).
//!
//! Stores audit-log root-hash commitments submitted by the accountable
//! owner's account. Each call to `anchor` appends one record containing the
//! SHA-256 root hash of an AgentAnchor hash-chained audit log, the number of
//! records the root commits to, the sequence range, the anchoring account
//! and the block time — and emits the same data as an event so the anchor is
//! visible in block explorers (CCDExplorer) without querying contract state.

use concordium_std::*;

/// Parameters for the `anchor` entrypoint: one audit-log commitment.
#[derive(Serial, Deserial, SchemaType)]
pub struct AnchorParams {
    /// Hex-encoded SHA-256 root hash of the audit log.
    pub root_hash: String,
    /// Number of audit records the root hash commits to.
    pub record_count: u32,
    /// First sequence number covered (inclusive).
    pub from_seq: u32,
    /// Last sequence number covered (inclusive).
    pub to_seq: u32,
}

/// One stored anchor record.
#[derive(Serial, Deserial, SchemaType, Clone)]
pub struct AnchorRecord {
    pub root_hash: String,
    pub record_count: u32,
    pub from_seq: u32,
    pub to_seq: u32,
    pub anchored_by: AccountAddress,
    pub anchored_at: Timestamp,
}

/// Event emitted when a new root hash is anchored.
#[derive(Serial, Deserial, SchemaType)]
pub struct AnchoredEvent {
    pub root_hash: String,
    pub record_count: u32,
    pub from_seq: u32,
    pub to_seq: u32,
    pub anchored_by: AccountAddress,
}

/// Contract state: anchors stored by sequential index.
#[derive(Serial, DeserialWithState, Deletable)]
#[concordium(state_parameter = "S")]
pub struct State<S> {
    next_index: u32,
    anchors: StateMap<u32, AnchorRecord, S>,
}

#[init(contract = "agent_anchor")]
fn contract_init<S: HasStateApi>(
    _ctx: &impl HasInitContext,
    state_builder: &mut StateBuilder<S>,
) -> InitResult<State<S>> {
    Ok(State {
        next_index: 0,
        anchors: state_builder.new_map(),
    })
}

#[receive(
    contract = "agent_anchor",
    name = "anchor",
    parameter = "AnchorParams",
    error = "AnchorError",
    mutable,
    enable_logger
)]
fn contract_anchor<S: HasStateApi>(
    ctx: &impl HasReceiveContext,
    host: &mut impl HasHost<State<S>, StateApiType = S>,
    logger: &mut impl HasLogger,
) -> Result<(), AnchorError> {
    let sender = match ctx.sender() {
        Address::Account(account) => account,
        Address::Contract(_) => return Err(AnchorError::OnlyAccount),
    };
    let params: AnchorParams = ctx.parameter_cursor().get()?;
    if params.root_hash.len() != 64 || !params.root_hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(AnchorError::InvalidRootHash);
    }
    if params.record_count == 0 || params.to_seq < params.from_seq {
        return Err(AnchorError::InvalidRange);
    }
    let record = AnchorRecord {
        root_hash: params.root_hash.clone(),
        record_count: params.record_count,
        from_seq: params.from_seq,
        to_seq: params.to_seq,
        anchored_by: sender,
        anchored_at: ctx.metadata().slot_time(),
    };
    let index = host.state().next_index;
    host.state_mut().anchors.insert(index, record);
    host.state_mut().next_index = index + 1;
    logger.log(&AnchoredEvent {
        root_hash: params.root_hash,
        record_count: params.record_count,
        from_seq: params.from_seq,
        to_seq: params.to_seq,
        anchored_by: sender,
    })?;
    Ok(())
}

/// View: return all anchors stored so far, in submission order.
#[receive(contract = "agent_anchor", name = "view", return_value = "Vec<AnchorRecord>")]
fn contract_view<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ReceiveResult<Vec<AnchorRecord>> {
    let state = host.state();
    let mut out = Vec::with_capacity(state.next_index as usize);
    for i in 0..state.next_index {
        if let Some(record) = state.anchors.get(&i) {
            out.push((*record).clone());
        }
    }
    Ok(out)
}

/// View: return how many anchors have been stored.
#[receive(contract = "agent_anchor", name = "count", return_value = "u32")]
fn contract_count<S: HasStateApi>(
    _ctx: &impl HasReceiveContext,
    host: &impl HasHost<State<S>, StateApiType = S>,
) -> ReceiveResult<u32> {
    Ok(host.state().next_index)
}

#[derive(Debug, PartialEq, Eq, Reject, Serial, SchemaType)]
pub enum AnchorError {
    #[from(ParseError)]
    ParseParams,
    #[from(LogError)]
    LogEvent,
    OnlyAccount,
    InvalidRootHash,
    InvalidRange,
}
