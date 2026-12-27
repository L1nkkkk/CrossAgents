//! Live agent sessions: start, deliver messages one turn at a time, cancel, stop, and turn
//! what happens inside a session into events.

mod dispatch;
use dispatch::run_turns;
#[cfg(test)]
mod node_restart;
mod notices;
mod recovery;
mod session_model;
use notices::NoticeState;
#[cfg(test)]
use notices::compose_notices;
use session_model::{CodexDefault, SessionModel};

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use crossagents_core::store::DeliveryRecord;
use crossagents_core::{
    Agent, AgentId, AgentKey, AgentStatus, AttachmentSupport, Capabilities, CarriedNotice,
    CoreError, DeliveryState, DeliveryStatus, DiffSource, DriverSession, EXTERNAL_PLUGIN, Envelope,
    EventBus, EventKind, McpServerSpec, MessageId, MessageSource, NameSource, NoticeClass,
    OutputStream, PendingNotice, PermissionPolicy, Prompt, QueuedReason, SessionEvent,
    SessionEventKind, SessionSpec, StopReason, Store, validate_agent_name,
};
use crossagents_plugins::PluginRegistry;
use tokio::sync::{Mutex, Notify, mpsc};

use crate::stream_rules::{self, Injection, StreamRules};

const FLUSH_INTERVAL: Duration = Duration::from_millis(150);

/// Extra per-session setup supplied by higher layers (collaboration MCP server, role
/// instructions, ...).
#[async_trait]
pub trait SessionSetup: Send + Sync {
    /// Prepares per-session extras for `agent`. `mcp_supported` comes from the resolved driver's
    /// `capabilities().mcp` so drivers without per-session MCP (e.g. `antigravity-native`) get a
    /// matching guide without unmounted MCP tool docs.
    async fn prepare(&self, agent: &Agent, mcp_supported: bool)
    -> Result<SessionExtras, CoreError>;

    /// Only the environment of [`Self::prepare`], for taking a running session over
    /// (nothing new is issued for it).
    async fn environment(&self, agent: &Agent) -> Result<Vec<(String, String)>, CoreError> {
        Ok(self.prepare(agent, true).await?.env)
    }

    /// Some(empty) means the login is known but has no catalog yet.
    async fn account_models(
        &self,
        _agent: &Agent,
    ) -> Result<Option<Vec<crossagents_core::ModelInfo>>, CoreError> {
        Ok(None)
    }

    /// How the agent's permission requests are decided: an override of its policy and a
    /// handler (docs/tasks/DOGFOOD.md §7). Also for sessions taken over.
    async fn permissions(
        &self,
        _agent: &Agent,
    ) -> (
        Option<PermissionPolicy>,
        Option<Arc<dyn crossagents_core::PermissionHandler>>,
    ) {
        (None, None)
    }
}

#[derive(Default, Clone)]
pub struct SessionExtras {
    /// Login that supplied this session's environment, including implicit logins.
    pub login: Option<String>,
    pub mcp_servers: Vec<McpServerSpec>,
    pub instructions: Option<String>,
    /// Extra environment for the agent process (e.g. its account's home).
    pub env: Vec<(String, String)>,
    /// Overrides the agent's own permission policy (`config.permission`).
    pub permission: Option<PermissionPolicy>,
    /// Decides the session's permission requests (docs/tasks/DOGFOOD.md §7).
    pub permissions: Option<Arc<dyn crossagents_core::PermissionHandler>>,
}

struct Live {
    generation: u64,
    session: Arc<dyn DriverSession>,
    inbox: Arc<Inbox>,
    control: mpsc::UnboundedSender<Control>,
    /// Negotiated transport limits, falling back to the driver's declaration.
    attachments: Option<AttachmentSupport>,
    /// Last committed next-turn permission for transcript reads. The model
    /// lock also serializes delivery with ACP controls waiting for a prompt.
    committed_image: AtomicBool,
    model: Mutex<SessionModel>,
    /// The driver can hand a message to the running turn (`DriverSession::steer`).
    steer: bool,
    /// Codex targets steers by turn ID and can share a process across threads.
    codex: bool,
    /// A hosted thread may be silent when the next hub takes over.
    codex_turn_file: Option<PathBuf>,
}

impl Live {
    fn attachments_for(&self, image: bool) -> Option<AttachmentSupport> {
        let mut support = self.attachments?;
        support.image &= image;
        Some(support)
    }

    async fn attachment_support(&self, steer: bool) -> Option<AttachmentSupport> {
        let model = self.model.lock().await;
        let running = if steer && self.steer && self.codex {
            *self.inbox.running.lock().unwrap()
        } else {
            None
        };
        self.attachments_for(model.image_for(running))
    }

    async fn check_images(
        &self,
        files: &[crossagents_core::Attachment],
        steer: bool,
    ) -> Result<(), CoreError> {
        if let Some(file) = files.iter().find(|file| file.is_image())
            && !self
                .attachment_support(steer)
                .await
                .is_some_and(|s| s.image)
        {
            return Err(CoreError::Conflict(format!(
                "{}：目标轮次不支持图片，请重新选择模型",
                file.name
            )));
        }
        Ok(())
    }
}

/// What became of a message handed to an agent.
#[derive(Debug, Clone, PartialEq)]
pub struct Delivery {
    pub message_id: MessageId,
    /// It waits for its turn (or, for a steer that could not go in, for the next one).
    pub queued: bool,
    /// Why it waits, or why a steer did not go in; `None` when it started at once.
    pub queued_reason: Option<QueuedReason>,
    /// It went into the running turn (`agent.steered`); `queued` is then `false`.
    pub steered: bool,
}

impl Delivery {
    fn new(message_id: MessageId, queued: bool, queued_reason: Option<QueuedReason>) -> Self {
        Self {
            message_id,
            queued,
            queued_reason,
            steered: false,
        }
    }
}

/// Why a steer produced no delivery.
#[derive(Debug)]
pub enum SteerFailure {
    /// The message never reached the CLI: nothing was queued, and the sender decides
    /// whether to send it again (docs/tasks/DELIVERY-AUDIT.md §3).
    Refused {
        message_id: MessageId,
        reason: QueuedReason,
        error: String,
    },
    /// The write timed out: it may or may not have reached the CLI. Nothing is queued and
    /// it is not sent again; the sender is told the outcome is unknown
    /// (docs/tasks/DELIVERY-AUDIT.md §3, §4).
    Unknown {
        message_id: MessageId,
        error: String,
    },
    /// Nothing was delivered for another reason (the agent is archived, it stopped, ...).
    Error(CoreError),
}

impl From<CoreError> for SteerFailure {
    fn from(err: CoreError) -> Self {
        Self::Error(err)
    }
}

/// One fixed client id's first send: `Pending` while it is being delivered, `Done` after.
enum ClientEntry {
    Pending(tokio::sync::watch::Receiver<()>),
    Done(Delivery),
    /// The write may have reached the agent: a repeat must not write it again.
    Unknown(MessageId),
}

/// How many finished deliveries one agent keeps by client id. A hub runs for weeks, so the
/// ids it will never see again are dropped oldest first instead of piling up; a send still
/// in flight (`Pending`) is never dropped (docs/tasks/DELIVERY-AUDIT.md §4).
const CLIENT_HISTORY: usize = 256;

/// The answer to a repeat of a message whose earlier write timed out: it may already be in,
/// so writing it again could make the model read it twice.
const UNKNOWN_REPEAT: &str = "the earlier attempt may or may not have reached the agent; \
                              it was not sent again";

/// Deliveries by fixed client id, per agent, bounded to [`CLIENT_HISTORY`] each.
#[derive(Default)]
struct ClientLog {
    agents: HashMap<AgentId, ClientEntries>,
}

#[derive(Default)]
struct ClientEntries {
    /// The latest delivery by client id.
    entries: HashMap<MessageId, ClientEntry>,
    /// The `Done` ids in the order they were kept, oldest first: what overflows drops.
    order: VecDeque<MessageId>,
}

impl ClientLog {
    fn get(&self, agent: AgentId, client: MessageId) -> Option<&ClientEntry> {
        self.agents.get(&agent)?.entries.get(&client)
    }

    /// Remembers a send that is being delivered, until it settles.
    fn pending(
        &mut self,
        agent: AgentId,
        client: MessageId,
        wait: tokio::sync::watch::Receiver<()>,
    ) {
        self.agents
            .entry(agent)
            .or_default()
            .entries
            .insert(client, ClientEntry::Pending(wait));
    }

    /// Keeps what the first send on an id turned into (dropping this agent's oldest kept one
    /// once they pass [`CLIENT_HISTORY`]), or frees the id when nothing was delivered.
    fn settle(&mut self, agent: AgentId, client: MessageId, settled: Settled<'_>) {
        match settled {
            Settled::Delivery(delivery) => {
                self.keep(agent, client, ClientEntry::Done(delivery.clone()));
            }
            Settled::Unknown(message_id) => {
                self.keep(agent, client, ClientEntry::Unknown(message_id));
            }
            Settled::Nothing => {
                if let Some(entries) = self.agents.get_mut(&agent) {
                    entries.entries.remove(&client);
                }
            }
        }
    }

    fn keep(&mut self, agent: AgentId, client: MessageId, entry: ClientEntry) {
        let entries = self.agents.entry(agent).or_default();
        entries.entries.insert(client, entry);
        entries.order.push_back(client);
        while entries.order.len() > CLIENT_HISTORY {
            if let Some(oldest) = entries.order.pop_front() {
                entries.entries.remove(&oldest);
            }
        }
    }

    /// Evict the memory cache. Durable receipts still prevent replay.
    fn forget(&mut self, agent: AgentId) {
        if let Some(entries) = self.agents.get_mut(&agent) {
            entries.order.clear();
            entries.entries.retain(|_, entry| matches!(entry, ClientEntry::Pending(wait) if wait.has_changed().is_ok()));
            if entries.entries.is_empty() {
                self.agents.remove(&agent);
            }
        }
    }
}

/// What a send with a client id found.
enum ClientClaim {
    /// This id was already delivered: answer with that delivery.
    Repeat(Delivery),
    /// This id's earlier write may have reached the agent: answer "unknown" again and do
    /// not write it twice.
    RepeatUnknown(MessageId),
    /// The first send on this id: deliver, then [`Runtime::settle_client`] it.
    First(Option<(MessageId, tokio::sync::watch::Sender<()>)>),
}

/// What a first send on a client id settled to, for repeats.
enum Settled<'a> {
    Delivery(&'a Delivery),
    /// The write may or may not have arrived; the id must not send it again.
    Unknown(MessageId),
    /// Refused before delivery: the same id may try again.
    Nothing,
}

impl Drop for Live {
    fn drop(&mut self) {
        // Ends the session's turn loop once nobody can deliver to it any more.
        self.inbox.close();
    }
}

/// Messages waiting for their turn. Unlike a channel, a waiting message can be taken back
/// or jump the line.
#[derive(Default)]
struct Inbox {
    /// Popping a turn and editing its waiting digest must be mutually exclusive.
    turn: std::sync::Mutex<()>,
    waiting: std::sync::Mutex<VecDeque<(MessageId, Prompt)>>,
    /// The messages a person sent, waiting or running: work is not put ahead of them
    /// (docs/tasks/S1.md §3.3).
    from_person: std::sync::Mutex<HashSet<MessageId>>,
    /// The message whose turn is running.
    running: std::sync::Mutex<Option<MessageId>>,
    /// A turn is running.
    // The next turn must not start until the prior interrupt RPC has returned.
    interrupt: Mutex<()>,
    /// An image steer and dequeue must agree on the running message.
    image_steer: Mutex<()>,
    cancelled: AtomicBool,
    /// From dequeue until the driver acknowledges start (or the prompt fails).
    /// The hub's earlier TurnStarted commit alone does not bind the driver model.
    dispatching: AtomicBool,
    busy: AtomicBool,
    closed: AtomicBool,
    notify: Notify,
    /// Held by a sender from the moment it works out whether its message waits until the
    /// moment it is in line. Without it two sends can both be told they are next and then
    /// enter the queue in a different order than they were told
    /// (docs/tasks/DELIVERY-AUDIT.md §7, item 8).
    admit: tokio::sync::Mutex<()>,
}

impl Inbox {
    fn push(&self, message: (MessageId, Prompt), first: bool) {
        let mut waiting = self.waiting.lock().unwrap();
        if first {
            waiting.push_front(message);
        } else {
            waiting.push_back(message);
        }
        drop(waiting);
        self.notify.notify_one();
    }

    /// Whether a message admitted now waits, and why. Taken under the admission lock (see
    /// [`Self::admit`]), with the push, so a concurrent sender cannot slip in between.
    fn queue_state(&self) -> (bool, Option<QueuedReason>) {
        // Same lock order as `next` and `is_idle`: waiting, then the turn flags.
        let waiting = self.waiting.lock().unwrap();
        let busy = self.busy.load(Ordering::SeqCst);
        if waiting.is_empty() && !busy {
            return (false, None);
        }
        let running = *self.running.lock().unwrap();
        let person = self.from_person.lock().unwrap();
        // A person's message that is not the running one is waiting ahead of this send.
        let ahead = person.iter().any(|id| Some(*id) != running);
        let reason = if ahead {
            QueuedReason::OwnerQueueAhead
        } else {
            QueuedReason::TurnRunning
        };
        (true, Some(reason))
    }

    /// Moves a waiting message to the front, keeping its id and its place as a person's
    /// message; `Some(queued)` when it was waiting, `None` when it already started or is
    /// unknown. `queued`: a turn must stop before it runs.
    fn promote(&self, id: MessageId) -> Option<bool> {
        let mut waiting = self.waiting.lock().unwrap();
        let index = waiting.iter().position(|(m, _)| *m == id)?;
        let message = waiting.remove(index).expect("found just above");
        let queued = self.busy.load(Ordering::SeqCst);
        waiting.push_front(message);
        drop(waiting);
        self.notify.notify_one();
        Some(queued)
    }

    /// Replaces a waiting message's text; `false` if it is not waiting any more.
    fn update(&self, id: MessageId, text: &str) -> bool {
        let mut waiting = self.waiting.lock().unwrap();
        match waiting.iter_mut().find(|(m, _)| *m == id) {
            Some((_, old)) => {
                text.clone_into(&mut old.text);
                true
            }
            None => false,
        }
    }

    /// Takes a waiting message out; `false` if it is not waiting (started or unknown).
    fn withdraw(&self, id: MessageId) -> bool {
        let mut waiting = self.waiting.lock().unwrap();
        let Some(index) = waiting.iter().position(|(m, _)| *m == id) else {
            return false;
        };
        waiting.remove(index);
        self.from_person.lock().unwrap().remove(&id);
        self.notify.notify_one();
        true
    }

    fn finish_turn(&self) {
        self.dispatching.store(false, Ordering::Release);
        if let Some(id) = self.running.lock().unwrap().take() {
            self.from_person.lock().unwrap().remove(&id);
        }
        self.busy.store(false, Ordering::SeqCst);
    }

    /// A person's message is being answered or waits in line.
    fn serving_person(&self) -> bool {
        !self.from_person.lock().unwrap().is_empty()
    }

    /// Why the agent cannot be moved now, if it cannot: what it is doing.
    fn busy_with(&self, name: &str) -> Option<String> {
        if self.is_idle() {
            return None;
        }
        let running = *self.running.lock().unwrap();
        let person = self.from_person.lock().unwrap();
        Some(match running {
            Some(id) if person.contains(&id) => format!("{name} is answering a person's message"),
            _ if !person.is_empty() => format!("a person's message is waiting for {name}"),
            Some(_) => format!("{name} is in the middle of a turn"),
            None => format!("messages are waiting for {name}"),
        })
    }

    fn is_idle(&self) -> bool {
        let waiting = self.waiting.lock().unwrap();
        waiting.is_empty() && !self.busy.load(Ordering::SeqCst)
    }

    /// What a client should see: the same facts `is_idle` and `busy_with` read, in one
    /// answer (docs/tasks/DELIVERY-AUDIT.md §8 P1-4).
    fn delivery(&self) -> DeliveryStatus {
        // Same lock order as `next` and `is_idle`: waiting, then the turn flags.
        let waiting = self.waiting.lock().unwrap();
        let queued = waiting.len();
        let state = if self.busy.load(Ordering::SeqCst) {
            DeliveryState::Turn
        } else if queued > 0 {
            // A message is in line but its turn has not begun: the session is starting or
            // the previous turn just ended.
            DeliveryState::Starting
        } else {
            DeliveryState::Idle
        };
        DeliveryStatus { state, queued }
    }

    /// A turn runs: a message can be steered into it.
    fn is_running(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    fn is_waiting(&self, id: MessageId) -> bool {
        self.waiting.lock().unwrap().iter().any(|(m, _)| *m == id)
    }

    /// Pops the next message and marks a turn running, under the queue's lock: a closing
    /// [`Self::close_if_idle`] sees the message still queued, or the turn running, never
    /// neither. Leave an incompatible recovered image in place until the
    /// user changes the model or withdraws the original message.
    fn pop_turn(&self, images: bool) -> Option<(MessageId, Prompt)> {
        let mut waiting = self.waiting.lock().unwrap();
        if self.closed.load(Ordering::SeqCst)
            || (!images && waiting.front()?.1.attachments.iter().any(|a| a.is_image()))
        {
            return None;
        }
        let message = waiting.pop_front()?;
        self.dispatching.store(true, Ordering::Release);
        self.cancelled.store(false, Ordering::Release);
        self.busy.store(true, Ordering::SeqCst);
        *self.running.lock().unwrap() = Some(message.0);
        Some(message)
    }

    /// Closes the queue unless a turn runs in it, decided under the queue's lock (see
    /// [`Self::pop_turn`]). What waits stays queued, for the session that takes it over.
    /// `false` when a turn runs: nothing is closed then.
    fn close_if_idle(&self) -> bool {
        let _waiting = self.waiting.lock().unwrap();
        if self.busy.load(Ordering::SeqCst) {
            return false;
        }
        self.closed.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        true
    }

    async fn wait_for_message(&self) {
        self.notify.notified().await;
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }

    fn has_waiting(&self) -> bool {
        !self.waiting.lock().unwrap().is_empty()
    }

    /// Takes over what `other` holds waiting, behind what this queue already holds.
    fn take_from(&self, other: &Inbox) {
        let moved: Vec<(MessageId, Prompt)> = other.waiting.lock().unwrap().drain(..).collect();
        let people: Vec<MessageId> = other.from_person.lock().unwrap().drain().collect();
        self.waiting.lock().unwrap().extend(moved);
        self.from_person.lock().unwrap().extend(people);
        self.notify.notify_one();
    }
}

/// A message waiting for an agent outside the hub: id, sender, text.
pub type Waiting = (MessageId, MessageSource, String);

#[derive(Default)]
struct AgentUnit {
    lifecycle: Arc<Mutex<()>>,
    // Finish a callback's writes before making a replacement session visible.
    callbacks: Mutex<()>,
    stop: tokio::sync::watch::Sender<()>,
    going_home: AtomicBool,
    archiving: AtomicBool,
}

type LiveMap = Arc<Mutex<HashMap<AgentId, Arc<Live>>>>;

pub(crate) enum ModelChange {
    Requested(Option<String>),
    Resolved {
        id: String,
        revision: Option<String>,
    },
}

#[derive(Clone, Copy, PartialEq)]
enum ModelInput {
    Requested,
    Saved,
    Resolved,
}

/// The agent config key that says its next session starts fresh ([`Runtime::renew`]). Unlike
/// [`crossagents_core::CONTEXT_LOST`] it is not a warning: starting a round is not a loss.
const NEW_SESSION: &str = "new_session";

#[derive(Clone)]
pub struct Runtime {
    bus: Arc<EventBus>,
    plugins: PluginRegistry,
    setup: Option<Arc<dyn SessionSetup>>,
    catalog: Option<(
        Arc<crate::accounts::Accounts>,
        Arc<crate::models::ModelChoice>,
    )>,
    /// The CrossAgents home, for what a session reads from it as it starts (an extension's
    /// stream rules). `None` when the runtime was built without one: then only the
    /// project's own rules are read.
    home: Option<PathBuf>,
    live: LiveMap,
    /// Serializes start/stop per agent without blocking other agents.
    units: Arc<Mutex<HashMap<AgentId, Arc<AgentUnit>>>>,
    /// Pending notices: what is recorded, what is queued as a wake, and what a turn is reading.
    notice_state: Arc<NoticeState>,
    /// Messages for agents outside the hub, until they read them (`inbox_read`).
    external: Arc<Mutex<HashMap<AgentId, Vec<Waiting>>>>,
    /// What changed about the agent that it has not been told yet (its model or effort, its
    /// name), by topic: said at the top of the next message it gets.
    notices: Arc<Mutex<HashMap<AgentId, BTreeMap<String, String>>>>,
    /// The queues of agents whose session was renewed ([`Runtime::renew`]): their waiting
    /// messages go on into the next session, which takes them over in [`Runtime::install`].
    carried: Arc<Mutex<HashMap<AgentId, Arc<Inbox>>>>,
    /// Answers to teammates that were only written, to forward (crate::replies).
    replies: Arc<std::sync::Mutex<crate::replies::ReplyTracker>>,
    /// Each fixed client id's first delivery, by agent: a repeat gets it instead of a new
    /// turn (docs/tasks/DELIVERY-AUDIT.md §4).
    clients: Arc<Mutex<ClientLog>>,
    generation: Arc<AtomicU64>,
    /// Where each session's CLI version is recorded as working or broken.
    cli_runs: Option<Arc<crate::cli_runs::CliRuns>>,
    /// Connected remote execution nodes (`crossagents node run`).
    remote_nodes: Option<Arc<crate::remote_nodes::RemoteNodes>>,
}

/// Whether `agent` executes on a remote node rather than the hub's built-in local node.
pub use crossagents_orchestrator::approval::is_remote_agent;

/// Messages to an agent's event forwarder, kept in order with the session's own events.
enum Control {
    TurnStarted(MessageId, tokio::sync::oneshot::Sender<Result<(), String>>),
    /// The turn's outcome, and what it changed when the hub works that out itself; the
    /// forwarder has published all of it once it answers.
    ///
    /// The next turn waits for that answer: its prompt may already be on its way to the
    /// session, and the forwarder must not still be reading the last turn's output then
    /// (it would file it under the new turn).
    TurnFinished(
        MessageId,
        Result<StopReason, String>,
        Option<String>,
        tokio::sync::oneshot::Sender<()>,
    ),
    /// The session's context was compacted (`Runtime::compact`): stream rules may repeat.
    Compacted,
    Stopped,
    Detached,
}

/// A session's event and control channels.
struct Channels {
    events: mpsc::UnboundedReceiver<SessionEvent>,
    control_tx: mpsc::UnboundedSender<Control>,
    control_rx: mpsc::UnboundedReceiver<Control>,
    generation: u64,
}

/// What a hub start found of the previous hub's agents (see [`Runtime::recover`]).
#[derive(Debug, Default)]
pub struct Recovery {
    /// Taken over with their processes.
    pub adopted: Vec<AgentId>,
    /// Their running turn was lost and closed as `interrupted`.
    pub interrupted: Vec<AgentId>,
    /// Messages that had not started and were queued again.
    pub planned: usize,
    pub waiting_for_node: usize,
    pub failed: usize,
    pub requeued: usize,
    /// Runtime hosts nobody claimed, stopped.
    pub released: usize,
}

impl Runtime {
    pub fn new(bus: Arc<EventBus>, plugins: PluginRegistry) -> Self {
        Self {
            bus,
            plugins,
            setup: None,
            catalog: None,
            home: None,
            live: LiveMap::default(),
            units: Arc::new(Mutex::default()),
            notice_state: Arc::new(NoticeState::new()),
            notices: Arc::new(Mutex::default()),
            external: Arc::new(Mutex::default()),
            carried: Arc::new(Mutex::default()),
            replies: Arc::new(std::sync::Mutex::default()),
            clients: Arc::new(Mutex::default()),
            generation: Arc::new(AtomicU64::new(0)),
            cli_runs: None,
            remote_nodes: None,
        }
    }

    /// Attaches the remote node registry so agents with `agent.node` run on their target node.
    pub fn with_remote_nodes(mut self, nodes: Arc<crate::remote_nodes::RemoteNodes>) -> Self {
        self.remote_nodes = Some(nodes);
        self
    }

    /// Returns the attached remote node registry, if any.
    pub fn remote_nodes(&self) -> Option<&Arc<crate::remote_nodes::RemoteNodes>> {
        self.remote_nodes.as_ref()
    }

    /// Best-effort target OS for `agent`: the connected remote node's OS when `agent.node`
    /// names a remote node (`DeviceOs::Other` when that node is offline or its OS is unknown),
    /// or `DeviceOs::current()` for local agents.
    pub fn target_os(&self, agent: &Agent) -> crossagents_core::DeviceOs {
        if let Some(node) = agent
            .node
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case(crate::builtin_node::LOCAL))
        {
            return self
                .remote_nodes
                .as_ref()
                .and_then(|nodes| nodes.online_os(node))
                .unwrap_or(crossagents_core::DeviceOs::Other);
        }
        crossagents_core::DeviceOs::current()
    }

    /// Returns the plugin's bypass-only permission constraint reason for `plugin` on `os` when
    /// `permission` is not `Bypass`.
    pub fn permission_constraint_for_os(
        &self,
        plugin: &str,
        os: crossagents_core::DeviceOs,
        permission: crossagents_core::PermissionPolicy,
    ) -> Option<String> {
        if permission == crossagents_core::PermissionPolicy::Bypass {
            return None;
        }
        self.plugins
            .config(plugin)
            .and_then(|config| config.bypass_only_reason_for(os).map(str::to_owned))
    }

    /// Resolves the [`crossagents_core::Driver`] for `agent` (local built-in node or remote node).
    async fn resolve_driver(
        &self,
        agent: &Agent,
    ) -> Result<crossagents_plugins::Resolved, CoreError> {
        if let Some(node) = agent
            .node
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case(crate::builtin_node::LOCAL))
        {
            let nodes = self.remote_nodes.as_ref().ok_or_else(|| {
                CoreError::Unsupported(format!(
                    "{} runs on node {node:?}, and remote nodes are not configured",
                    agent.name
                ))
            })?;
            let driver = nodes
                .driver(node, &agent.plugin, agent.driver.as_deref())
                .await?;
            return Ok(crossagents_plugins::Resolved {
                driver,
                warning: None,
            });
        }
        self.plugins.driver(&agent.plugin, agent.driver.as_deref())
    }

    /// Returns the driver kind for `agent`, resolving remote nodes when needed.
    pub async fn driver_kind(&self, agent: &Agent) -> Option<crossagents_core::DriverKind> {
        if is_remote_agent(agent) {
            if let Ok(resolved) = self.resolve_driver(agent).await {
                return Some(resolved.driver.kind());
            }
            return agent
                .driver
                .as_deref()
                .and_then(|d| d.parse().ok())
                .or_else(|| {
                    self.plugins
                        .driver(&agent.plugin, agent.driver.as_deref())
                        .ok()
                        .map(|r| r.driver.kind())
                });
        }
        self.plugins
            .driver(&agent.plugin, agent.driver.as_deref())
            .ok()
            .map(|r| r.driver.kind())
    }

    /// Records what each session's CLI version did (`crate::cli_runs`).
    pub fn with_cli_runs(mut self, runs: Arc<crate::cli_runs::CliRuns>) -> Self {
        self.cli_runs = Some(runs);
        self
    }

    /// A witness for a session of `agent`, when the runtime records CLI runs and the CLI
    /// it launches reports where it is and its version.
    async fn witness(&self, agent: &Agent) -> Option<crate::cli_runs::Witness> {
        if is_remote_agent(agent) {
            return None;
        }
        let runs = self.cli_runs.clone()?;
        let resolved = self
            .plugins
            .driver(&agent.plugin, agent.driver.as_deref())
            .ok()?;
        let located = resolved.driver.cli_status().await?.located?;
        let version = located.version?;
        Some(crate::cli_runs::Witness::new(
            runs,
            agent.plugin.clone(),
            located.path.display().to_string(),
            version,
        ))
    }

    pub fn with_setup(mut self, setup: Arc<dyn SessionSetup>) -> Self {
        self.setup = Some(setup);
        self
    }

    /// The home whose enabled extensions contribute stream rules to a new session.
    pub fn with_home(mut self, home: PathBuf) -> Self {
        self.home = Some(home);
        self
    }

    /// How long a batch of notices waits: `quiet` after the latest, and at most `max` after
    /// the earliest. Defaults are 60s and 180s. Zero wakes on the next check.
    pub fn with_notice_windows(self, quiet: Duration, max: Duration) -> Self {
        self.notice_state
            .quiet_ms
            .store(quiet.as_millis() as u64, Ordering::Relaxed);
        self.notice_state
            .max_ms
            .store(max.as_millis() as u64, Ordering::Relaxed);
        self
    }

    pub fn plugins(&self) -> &PluginRegistry {
        &self.plugins
    }

    fn store(&self) -> &Arc<dyn Store> {
        self.bus.store()
    }

    /// Marks every agent stopped; used at hub start, when no session can be alive.
    pub async fn reset_statuses(&self) -> Result<(), CoreError> {
        for agent in self.store().list_agents().await? {
            set_status(&self.bus, agent.id, AgentStatus::Stopped).await;
        }
        Ok(())
    }

    /// The hub is going away: agents running in runtime hosts are left running for the
    /// next hub to take over (their waiting messages with them); the others are stopped.
    pub async fn leave(&self) {
        crossagents_drivers::host::leave();
        let lives: Vec<(AgentId, Arc<Live>)> = self.live.lock().await.drain().collect();
        for (id, live) in lives {
            if live.session.outlives_hub() {
                let _ = live.control.send(Control::Detached);
                continue;
            }
            let gate = self.notice_state.gate(id).await;
            self.withdraw_waiting(id, &live).await;
            drop(gate);
            let _ = live.session.interrupt().await;
            live.session.shutdown().await;
            let _ = live.control.send(Control::Stopped);
            set_status(&self.bus, id, AgentStatus::Stopped).await;
        }
    }

    /// Takes back every message still waiting in a session that goes away.
    async fn withdraw_waiting(&self, id: AgentId, live: &Live) {
        let _admission = live.inbox.admit.lock().await;
        live.inbox.close();
        self.withdraw_queue(id, &live.inbox).await;
    }

    /// Takes back what waits in `queue`, the way [`Self::withdraw_waiting`] does.
    async fn withdraw_queue(&self, id: AgentId, queue: &Inbox) {
        let waiting: Vec<MessageId> = queue
            .waiting
            .lock()
            .unwrap()
            .drain(..)
            .map(|(m, _)| m)
            .collect();
        for message_id in waiting {
            self.notice_state.clear_digest_if(id, message_id);
            if let Err(err) = self.store().settle_carried_notices(message_id, false).await {
                tracing::warn!(%message_id, error = %err, "cannot release notices on stop");
            }
            publish(&self.bus, EventKind::AgentInputWithdrawn { id, message_id }).await;
        }
    }

    /// Takes back the queue carried to a renewed session that never opened: a stopped,
    /// archived or deleted agent does not get its messages through a session it lost.
    async fn withdraw_carried(&self, id: AgentId) {
        let Some(queue) = self.carried.lock().await.remove(&id) else {
            return;
        };
        queue.close();
        self.withdraw_queue(id, &queue).await;
    }

    /// Whether messages wait in the queue carried to a renewed session that has not opened.
    async fn carried_waiting(&self, id: AgentId) -> bool {
        self.carried
            .lock()
            .await
            .get(&id)
            .is_some_and(|queue| queue.has_waiting())
    }

    async fn unit(&self, id: AgentId) -> Arc<AgentUnit> {
        self.units.lock().await.entry(id).or_default().clone()
    }

    async fn agent_lock(&self, id: AgentId) -> Arc<Mutex<()>> {
        self.unit(id).await.lifecycle.clone()
    }

    pub(crate) async fn forget_agent(&self, id: AgentId) {
        self.units.lock().await.remove(&id);
        self.notice_state.forget(id);
        self.clients.lock().await.agents.remove(&id);
        self.external.lock().await.remove(&id);
        self.notices.lock().await.remove(&id);
        self.carried.lock().await.remove(&id);
    }

    pub async fn is_live(&self, id: AgentId) -> bool {
        self.live.lock().await.contains_key(&id)
    }

    /// What the agent's driver can do now (docs/TODO.md §7): a live session's own
    /// declaration of the files it takes (ACP `promptCapabilities`) overrides the
    /// driver's static answer.
    pub async fn capabilities(&self, agent: &Agent) -> Option<Capabilities> {
        let resolved = self.resolve_driver(agent).await.ok()?;
        let mut capabilities = resolved.driver.capabilities();
        if !is_remote_agent(agent)
            && let Some(move_cwd) = self.plugins.config(&agent.plugin).and_then(|c| c.move_cwd)
        {
            capabilities.move_cwd = move_cwd;
        }
        let live = self.live.lock().await.get(&agent.id).cloned();
        if let Some(live) = live {
            capabilities.attachments =
                live.attachments_for(live.committed_image.load(Ordering::Acquire));
        } else if let Some(support) = &mut capabilities.attachments {
            // A read must never open a session to negotiate transport (ACP).
            // A stale saved choice cannot confer image permission either.
            support.image &= self.preview_images(agent).await.unwrap_or(false);
        }
        Some(capabilities)
    }

    async fn preview_images(&self, agent: &Agent) -> Result<bool, CoreError> {
        let mut pending = agent.clone();
        let effort = effort_of(agent);
        if self.bind_codex_reset(&mut pending).await? {
            return self
                .select_codex_default(&mut pending, effort.as_deref(), CodexDefault::Saved, None)
                .await;
        }
        Ok(self
            .select_model(&mut pending, effort.as_deref(), ModelInput::Saved)
            .await?
            .unwrap_or(true))
    }

    /// Support for an ordinary send, negotiating ACP if necessary.
    pub async fn attachment_support(
        &self,
        agent: &Agent,
    ) -> Result<Option<AttachmentSupport>, CoreError> {
        self.upload_support(agent, false).await
    }

    pub(crate) async fn upload_support(
        &self,
        agent: &Agent,
        steer: bool,
    ) -> Result<Option<AttachmentSupport>, CoreError> {
        if agent.plugin == EXTERNAL_PLUGIN {
            return Ok(Some(AttachmentSupport::ALL));
        }
        let live = self.live.lock().await.get(&agent.id).cloned();
        if let Some(live) = live {
            return Ok(live.attachment_support(steer).await);
        }
        let Ok(resolved) = self.resolve_driver(agent).await else {
            return Ok(None);
        };
        if let Some(mut declared) = resolved.driver.capabilities().attachments {
            let mut pending = agent.clone();
            declared.image &= self
                .select_launch_model(&mut pending, effort_of(agent).as_deref())
                .await?
                .unwrap_or(true);
            return Ok(Some(declared));
        }
        self.start(&AgentKey::Id(agent.id)).await?;
        let Some(live) = self.live.lock().await.get(&agent.id).cloned() else {
            return Ok(None);
        };
        Ok(live.attachment_support(steer).await)
    }

    /// Starts the agent's session if it is not running. Idempotent.
    pub async fn start(&self, key: &AgentKey) -> Result<Agent, CoreError> {
        let agent = self.store().get_agent(key).await?;
        if agent.plugin == EXTERNAL_PLUGIN {
            return Err(CoreError::Conflict(format!(
                "{} runs outside the hub; it reads its messages with inbox_read",
                agent.name
            )));
        }
        let lock = self.agent_lock(agent.id).await;
        let _guard = lock.lock().await;
        {
            // The first send after a node restart can beat the exit event.
            // Retire an expired idle handle here too, under the lifecycle lock,
            // so the normal open path resumes the last vendor session.
            let mut live = self.live.lock().await;
            if let Some(current) = live.get(&agent.id) {
                if !current.session.is_invalidated() {
                    return Ok(agent);
                }
                // The exit callback owns settlement of an interrupted turn
                // and its queue. Do not accept more work into that inbox.
                if !current.inbox.is_idle() {
                    return Err(CoreError::Busy(format!(
                        "{} is finishing an interrupted session",
                        agent.name
                    )));
                }
                live.remove(&agent.id);
            }
        }
        // Read again under the lock: `place` may have moved it meanwhile.
        let agent = self.store().get_agent(&AgentKey::Id(agent.id)).await?;
        self.open(&agent, false).await?;
        Ok(agent)
    }

    /// Opens (or resumes) the agent's session; the caller holds its lock. With `carry` a
    /// session that cannot be resumed is an error instead of a new one: the agent was moved
    /// to work with its conversation (docs/tasks/S1.md §3.1).
    async fn open(&self, agent: &Agent, carry: bool) -> Result<(), CoreError> {
        let mut agent = agent.clone();
        // Guardrail: never silently degrade an explicit account binding on an older remote node
        // that does not advertise local account resolution & egress enforcement.
        if let Some(node) = agent
            .node
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case(crate::builtin_node::LOCAL))
            && let Some(account_id) = agent
                .config
                .get("account")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            let supported = match &self.remote_nodes {
                Some(nodes) => {
                    nodes
                        .has_capability(node, crossagents_node::CAPABILITY_ACCOUNT_BINDING)
                        .await
                }
                None => false,
            };
            if !supported {
                let message = format!(
                    "节点 {node:?} 不支持多账号隔离绑定（账号 {account_id:?}），已拒绝启动以避免静默退回默认账号；请升级该节点或取消显式账号绑定"
                );
                publish(
                    &self.bus,
                    EventKind::AgentError {
                        id: agent.id,
                        message: message.clone(),
                    },
                )
                .await;
                set_status(&self.bus, agent.id, AgentStatus::Error).await;
                return Err(CoreError::Agent(message));
            }
        }
        let resolved = match self.resolve_driver(&agent).await {
            Ok(resolved) => resolved,
            Err(CoreError::NotFound { .. }) => {
                return Err(CoreError::Agent(format!(
                    "unknown plugin {:?}",
                    agent.plugin
                )));
            }
            Err(err) => return Err(err),
        };

        let effort = effort_of(&agent);
        let model_image = self
            .select_launch_model(&mut agent, effort.as_deref())
            .await?;
        // An old session can outlive a cleared launch preference. Never give
        // its marker to a new default session, even on a resumed thread.
        let old_marker = agent.config[crossagents_core::driver::VERIFIED_MODEL].is_object();
        if model_image.is_none() && old_marker {
            agent
                .config
                .as_object_mut()
                .unwrap()
                .remove(crossagents_core::driver::VERIFIED_MODEL);
        }
        if model_image.is_none()
            && let Some(allowed) = self.model_levels(&agent, resolved.driver.as_ref()).await?
            && let Some(effort) = effort
            && !allowed.iter().any(|a| a.eq_ignore_ascii_case(&effort))
        {
            return Err(CoreError::Unsupported(format!(
                "model {:?} does not support effort {effort}",
                agent.model
            )));
        }
        set_status(&self.bus, agent.id, AgentStatus::Starting).await;
        if let Some(message) = resolved.warning {
            publish(
                &self.bus,
                EventKind::AgentError {
                    id: agent.id,
                    message,
                },
            )
            .await;
        }
        let mcp_supported = resolved.driver.capabilities().mcp;
        let extras = match &self.setup {
            Some(setup) => match setup.prepare(&agent, mcp_supported).await {
                Ok(extras) => extras,
                Err(err) => {
                    set_status(&self.bus, agent.id, AgentStatus::Error).await;
                    return Err(err);
                }
            },
            None => SessionExtras::default(),
        };
        let (mut events_tx, mut events_rx) = mpsc::unbounded_channel();
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let generation = self.generation.fetch_add(1, Ordering::Relaxed);

        let spec = |events: &mpsc::UnboundedSender<SessionEvent>| SessionSpec {
            agent: agent.clone(),
            mcp_servers: extras.mcp_servers.clone(),
            permission: extras.permission.unwrap_or_else(|| permission_of(&agent)),
            permissions: extras.permissions.clone(),
            command: command_of(&agent),
            instructions: extras.instructions.clone(),
            env: extras.env.clone(),
            events: events.clone(),
        };
        // Carry on the agent's last conversation when the driver can, unless it is known
        // not to carry on from where the agent is now.
        let lost = agent.context_lost().map(str::to_owned);
        // A renewed session (a new round's lead) starts fresh without a warning: it is the
        // normal way a round starts, and the handoff in its kickoff carries the facts.
        let renewed = agent.config.get(NEW_SESSION).is_some();
        let previous = if resolved.driver.capabilities().resume && lost.is_none() && !renewed {
            self.store()
                .last_session_id(agent.id)
                .await
                .unwrap_or_default()
        } else {
            None
        };
        let start = std::time::Instant::now();
        let mut stop = self.unit(agent.id).await.stop.subscribe();
        let opened = tokio::select! {
            biased;
            _=stop.changed()=>return Err(CoreError::Conflict("start cancelled".into())),
            result=async {match previous {
            Some(previous) => match resolved.driver.resume(&previous, spec(&events_tx)).await {
                Ok(session) => Ok(session),
                Err(err) if carry => Err(CoreError::Agent(format!(
                    "cannot resume {}'s session in {} ({err}): its context was not carried over",
                    agent.name,
                    agent.cwd.display()
                ))),
                Err(err) => {
                    publish(
                        &self.bus,
                        EventKind::AgentWarning {
                            id: agent.id,
                            message: format!(
                                "cannot resume the previous session ({err}); started a new one"
                            ),
                        },
                    )
                    .await;
                    // A channel of its own: what the failed attempt still reports (its
                    // process exiting) must not end the new session.
                    (events_tx, events_rx) = mpsc::unbounded_channel();
                    resolved.driver.open(spec(&events_tx)).await
                }
            },
            None => resolved.driver.open(spec(&events_tx)).await,
        }}=>result};
        tracing::debug!(id=%agent.id,elapsed_ms=start.elapsed().as_millis(),"driver open");
        drop(events_tx);
        let session: Arc<dyn DriverSession> = match opened {
            Ok(session) => Arc::from(session),
            Err(err) => {
                publish(
                    &self.bus,
                    EventKind::AgentError {
                        id: agent.id,
                        message: err.to_string(),
                    },
                )
                .await;
                set_status(&self.bus, agent.id, AgentStatus::Error).await;
                return Err(err);
            }
        };

        // The restrictions at OPEN belong to this session, not to the older
        // selection or to whatever catalog is current when a new hub adopts it.
        let model = SessionModel::new(&agent, extras.login, model_image.unwrap_or(true));
        if !model.remote && (old_marker || model.login != crate::accounts::account_of(&agent)) {
            let marker = model.marker(&agent, session.session_id());
            if let Err(err) = self.store().record_session_model(agent.id, &marker).await {
                session.shutdown().await;
                set_status(&self.bus, agent.id, AgentStatus::Error).await;
                return Err(err);
            }
        }

        // Only now that the new session is up: a start that failed says it again next time.
        // Both marks are cleared once the new session is up. A renewed session (a round the lead
        // chose to start) is not a loss of context: its handoff is in the kickoff, so no warning.
        if renewed {
            self.forget_mark(agent.id, NEW_SESSION).await;
        }
        if let Some(why) = lost {
            self.forget_lost_context(agent.id).await;
            if !renewed {
                publish(
                    &self.bus,
                    EventKind::AgentWarning {
                        id: agent.id,
                        message: format!("这是新会话，没有带上之前的上下文：{why}"),
                    },
                )
                .await;
            }
        }

        // Drivers that do not report what a turn changed get it worked out by the hub.
        let diff_dir = (!is_remote_agent(&agent)
            && !resolved.driver.capabilities().structured_diff)
            .then(|| agent.cwd.clone());
        self.install(
            agent.id,
            session,
            Channels {
                events: events_rx,
                control_tx,
                control_rx,
                generation,
            },
            diff_dir,
            None,
            resolved.driver.kind(),
            resolved.driver.capabilities(),
            model,
        )
        .await;
        set_status(&self.bus, agent.id, AgentStatus::Idle).await;
        Ok(())
    }

    /// Moves the agent to work in `dir` (docs/tasks/S1.md §3.1): an idle session's process
    /// stops, and the session resumes there, with its conversation. Busy while a turn runs
    /// or a message waits: what was asked of it is not cut off, nor put behind the move.
    /// With `carry` the session resumes right away and failing to is an error (it is not
    /// replaced by a new one); without, it resumes with its next message, as any start does.
    pub async fn place(&self, key: &AgentKey, dir: &Path, carry: bool) -> Result<Agent, CoreError> {
        let agent = self.store().get_agent(key).await?;
        if agent.plugin == EXTERNAL_PLUGIN {
            return Err(CoreError::Conflict(format!(
                "{} runs outside the hub and cannot be moved",
                agent.name
            )));
        }
        let lock = self.agent_lock(agent.id).await;
        let _guard = lock.lock().await;
        // Messages waiting for a renewed session that has not opened: they go on there first.
        if self.carried_waiting(agent.id).await {
            return Err(CoreError::Busy(format!(
                "messages are waiting for {}",
                agent.name
            )));
        }
        // A move resumes in a new process. Validate before tearing down
        // the original session. In-place reuse keeps the original binding.
        if carry && (agent.cwd != dir || !self.is_live(agent.id).await) {
            self.validate_saved_model(&mut agent.clone()).await?;
        }
        let live = {
            let mut live = self.live.lock().await;
            match live.get(&agent.id) {
                Some(l) => match l.inbox.busy_with(&agent.name) {
                    Some(why) => return Err(CoreError::Busy(why)),
                    None if carry && agent.cwd == dir => return Ok(agent),
                    None => live.remove(&agent.id),
                },
                None => None,
            }
        };
        if let Some(live) = live {
            live.session.shutdown().await;
            let _ = live.control.send(Control::Stopped);
            set_status(&self.bus, agent.id, AgentStatus::Stopped).await;
        }
        self.unit(agent.id)
            .await
            .going_home
            .swap(false, Ordering::AcqRel);
        if agent.cwd != dir {
            self.store().update_agent_cwd(agent.id, dir).await?;
        }
        let agent = self.store().get_agent(&AgentKey::Id(agent.id)).await?;
        publish(
            &self.bus,
            EventKind::AgentUpdated {
                agent: agent.clone(),
            },
        )
        .await;
        if carry && self.store().last_session_id(agent.id).await?.is_some() {
            self.open(&agent, true).await?;
        }
        Ok(agent)
    }

    /// Sends the agent back to its workspace: now when it is idle, else once its turn ends
    /// and nothing waits for it. `true` when it moved now.
    pub async fn send_home(&self, key: &AgentKey) -> Result<bool, CoreError> {
        let agent = self.store().get_agent(key).await?;
        match self.place(key, agent.home(), false).await {
            Ok(_) => Ok(true),
            Err(CoreError::Busy(_)) => {
                self.unit(agent.id)
                    .await
                    .going_home
                    .store(true, Ordering::Release);
                // Its turn may have ended in between, with nobody left to notice.
                self.settle_home(agent.id).await;
                Ok(false)
            }
            Err(err) => Err(err),
        }
    }

    /// Moves an agent waiting to go home there, if it is idle now.
    async fn settle_home(&self, id: AgentId) {
        if !self.unit(id).await.going_home.load(Ordering::Acquire) {
            return;
        }
        let agent = match self.store().get_agent(&AgentKey::Id(id)).await {
            Ok(agent) => agent,
            Err(_) => {
                self.unit(id).await.going_home.swap(false, Ordering::AcqRel);
                return;
            }
        };
        match self.place(&AgentKey::Id(id), agent.home(), false).await {
            Ok(_) | Err(CoreError::Busy(_)) => {}
            Err(err) => {
                self.unit(id).await.going_home.swap(false, Ordering::AcqRel);
                tracing::warn!(%id, error = %err, "cannot send the agent home");
            }
        }
    }

    /// Archives the agent once its turn ends and nothing waits for it: now when it is idle.
    /// `true` when it was archived now.
    pub async fn archive_after_turn(&self, key: &AgentKey) -> Result<bool, CoreError> {
        let agent = self.store().get_agent(key).await?;
        if !self.is_busy(agent.id).await {
            self.archive(&AgentKey::Id(agent.id), true).await?;
            return Ok(true);
        }
        self.unit(agent.id)
            .await
            .archiving
            .store(true, Ordering::Release);
        // Its turn may have ended in between, with nobody left to notice.
        self.settle_archive(agent.id).await;
        Ok(false)
    }

    /// Archives an agent waiting to be, if it is idle now.
    async fn settle_archive(&self, id: AgentId) {
        if !self.unit(id).await.archiving.load(Ordering::Acquire) || self.is_busy(id).await {
            return;
        }
        // Taken out first, so that two turns ending together archive it once.
        if !self.unit(id).await.archiving.swap(false, Ordering::AcqRel) {
            return;
        }
        if let Err(err) = self.archive(&AgentKey::Id(id), true).await {
            tracing::warn!(%id, error = %err, "cannot archive the agent after its turn");
        }
    }

    /// Follows turns ending, to send home (or archive) the agents that were busy when asked.
    pub fn watch_moves(self: &Arc<Self>) {
        let this = self.clone();
        let mut events = self.bus.reliable();
        tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(event) => {
                        let id = match event.kind {
                            EventKind::AgentTurnCompleted { id, .. }
                            | EventKind::AgentStatusChanged { id, .. } => id,
                            _ => continue,
                        };
                        if this.unit(id).await.going_home.load(Ordering::Acquire) {
                            let this = this.clone();
                            tokio::spawn(async move { this.settle_home(id).await });
                        }
                        if this.unit(id).await.archiving.load(Ordering::Acquire) {
                            let this = this.clone();
                            tokio::spawn(async move { this.settle_archive(id).await });
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let ids: Vec<AgentId> = this
                            .units
                            .lock()
                            .await
                            .iter()
                            .filter(|(_, u)| u.going_home.load(Ordering::Acquire))
                            .map(|(id, _)| *id)
                            .collect();
                        for id in ids {
                            this.settle_home(id).await;
                        }
                        let ids: Vec<AgentId> = this
                            .units
                            .lock()
                            .await
                            .iter()
                            .filter(|(_, u)| u.archiving.load(Ordering::Acquire))
                            .map(|(id, _)| *id)
                            .collect();
                        for id in ids {
                            this.settle_archive(id).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
    }

    /// Follows turns that answer a teammate's message, and forwards the answer when the agent
    /// only wrote it (crate::replies). Agents on a run's task are left out: they report
    /// through the task tools, and their turn texts are not meant for the lead.
    pub fn watch_replies(self: &Arc<Self>) {
        let this = self.clone();
        let mut events = self.bus.reliable();
        tokio::spawn(async move {
            loop {
                let event = match events.recv().await {
                    Ok(event) => event,
                    // A forward or two may be missed; nothing else depends on it.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                };
                let forward = this
                    .replies
                    .lock()
                    .unwrap()
                    .on_event(&event.kind, std::time::Instant::now());
                if let Some(forward) = forward {
                    let this = this.clone();
                    tokio::spawn(async move { this.forward_reply(forward).await });
                }
            }
        });
    }

    async fn forward_reply(&self, forward: crate::replies::Forward) {
        for id in [forward.from, forward.to] {
            if matches!(self.store().claim_of(id).await, Ok(Some(_))) {
                return;
            }
        }
        let Ok(from) = self.store().get_agent(&AgentKey::Id(forward.from)).await else {
            return;
        };
        let id = MessageId::new();
        let text = format!(
            "Message from {} (id {id}; its answer to your message, forwarded by the hub because it did not send one):\n{}",
            from.name, forward.text
        );
        let envelope = Envelope {
            id,
            from: MessageSource::Agent {
                agent_id: forward.from,
            },
            text,
            reply_to: Some(forward.answers),
            attachments: Vec::new(),
            session_refs: Vec::new(),
            session_context: None,
        };
        self.replies.lock().unwrap().mark_forwarded(id);
        if let Err(err) = self
            .deliver(&AgentKey::Id(forward.to), envelope, false, None, None)
            .await
        {
            tracing::warn!(from = %forward.from, to = %forward.to, error = %err, "cannot forward an answer");
        }
    }

    /// A teammate's message, as the reply tracker needs to know it was sent.
    async fn note_send(&self, key: &AgentKey, envelope: &Envelope) {
        let MessageSource::Agent { agent_id } = envelope.from else {
            return;
        };
        let to = match key {
            AgentKey::Id(id) => *id,
            other => match self.store().get_agent(other).await {
                Ok(agent) => agent.id,
                Err(_) => return,
            },
        };
        self.replies
            .lock()
            .unwrap()
            .note_send(agent_id, to, std::time::Instant::now());
    }

    /// Whether a person waits on the agent: its running turn answers a person's message,
    /// or one is in line. Work is not given to it ahead of them (docs/tasks/S1.md §3.3).
    pub async fn serving_person(&self, id: AgentId) -> bool {
        self.live
            .lock()
            .await
            .get(&id)
            .is_some_and(|live| live.inbox.serving_person())
    }

    /// Whether a turn runs or a message waits.
    pub async fn is_busy(&self, id: AgentId) -> bool {
        let live = self
            .live
            .lock()
            .await
            .get(&id)
            .map(|live| !live.inbox.is_idle());
        match live {
            Some(busy) => busy,
            // Messages carried to a session that has not opened yet are waiting all the same.
            None => self.carried_waiting(id).await,
        }
    }

    /// Whether a message is in line for the agent, asked as one of its turns ends: one
    /// waiting in its inbox (or carried to a session not open yet), or one whose turn has
    /// begun already. The inbox lets the ended turn go before that end is published, so a
    /// running turn here is the next one, started from the line; the turn that ended never
    /// counts.
    pub async fn has_queued(&self, id: AgentId) -> bool {
        let live =
            self.live.lock().await.get(&id).map(|live| {
                live.inbox.has_waiting() || live.inbox.running.lock().unwrap().is_some()
            });
        match live {
            Some(queued) => queued,
            None => self.carried_waiting(id).await,
        }
    }

    /// What the agent's session does with messages now, from the same inbox the hub admits
    /// them into (docs/tasks/DELIVERY-AUDIT.md §8 P1-4). An external agent's messages wait
    /// for it to fetch them (`held`); an agent with no session is idle, or still `starting`
    /// while its first session opens.
    pub async fn delivery_state(&self, agent: &Agent) -> DeliveryStatus {
        if agent.plugin == EXTERNAL_PLUGIN {
            let queued = self
                .external
                .lock()
                .await
                .get(&agent.id)
                .map_or(0, Vec::len);
            let state = if queued > 0 {
                DeliveryState::Held
            } else {
                DeliveryState::Idle
            };
            return DeliveryStatus { state, queued };
        }
        let live = self
            .live
            .lock()
            .await
            .get(&agent.id)
            .filter(|live| !live.inbox.is_closed())
            .map(|live| live.inbox.clone());
        // A renewed session that has not opened yet still holds what was sent to the agent.
        let inbox = match live {
            Some(inbox) => Some(inbox),
            None => self.carried.lock().await.get(&agent.id).cloned(),
        };
        match inbox {
            Some(inbox) => inbox.delivery(),
            None => DeliveryStatus {
                state: if agent.status == AgentStatus::Starting {
                    DeliveryState::Starting
                } else {
                    DeliveryState::Idle
                },
                queued: 0,
            },
        }
    }

    /// Tells clients what the agent's session does with messages now, when that just
    /// changed (docs/tasks/DELIVERY-AUDIT.md §8 P1-4). The agent is read again, so a status
    /// changed just before this call (`stop`) is the one the state is worked out from.
    async fn announce_delivery(&self, id: AgentId) {
        let Ok(agent) = self.store().get_agent(&AgentKey::Id(id)).await else {
            return;
        };
        let delivery = self.delivery_state(&agent).await;
        publish(&self.bus, EventKind::AgentDeliveryChanged { id, delivery }).await;
    }

    /// Makes `session` the agent's live one: its events are published, its inbox served.
    /// `adopted`: the message whose turn was running when the session was taken over.
    async fn install(
        &self,
        id: AgentId,
        session: Arc<dyn DriverSession>,
        channels: Channels,
        diff_dir: Option<PathBuf>,
        adopted: Option<MessageId>,
        kind: crossagents_core::DriverKind,
        capabilities: Capabilities,
        mut model: SessionModel,
    ) -> Arc<Inbox> {
        let Channels {
            events,
            control_tx,
            control_rx,
            generation,
        } = channels;
        // Move messages, never reopen the predecessor's queue. Its dispatcher
        // and late drops must not consume or close the new session's inbox.
        let carried = self.carried.lock().await.remove(&id);
        let inbox = Arc::new(Inbox::default());
        if let Some(carried) = carried {
            let _admit = carried.admit.lock().await;
            inbox.take_from(&carried);
        }
        let adopted_model = adopted.map(|id| model.start_turn(id));
        if adopted.is_some() {
            *inbox.running.lock().unwrap() = adopted;
            inbox.busy.store(true, Ordering::SeqCst);
        }
        let mut attachments = session.attachment_support().or(capabilities.attachments);
        if let (Some(support), Some(driver)) = (&mut attachments, capabilities.attachments) {
            support.image &= driver.image;
        }
        let codex = kind == crossagents_core::DriverKind::CODEX_NATIVE;
        let codex_turn_file = if codex && !model.remote && session.outlives_hub() {
            self.codex_turn_file(id)
        } else {
            None
        };
        let live = Arc::new(Live {
            generation,
            session,
            inbox: inbox.clone(),
            control: control_tx,
            attachments,
            committed_image: AtomicBool::new(model.image),
            model: Mutex::new(model),
            steer: capabilities.steer,
            codex,
            codex_turn_file,
        });
        // The stream rules of the agent's workspace, read as its session starts.
        let (rules, witness) = match self.store().get_agent(&AgentKey::Id(id)).await {
            Ok(agent) => (
                StreamRules::new(stream_rules::load(&agent.cwd, self.home.as_deref())),
                self.witness(&agent).await,
            ),
            Err(_) => (StreamRules::default(), None),
        };
        let unit = self.unit(id).await;
        let _install = unit.callbacks.lock().await;
        self.live.lock().await.insert(id, live.clone());
        tokio::spawn(forward_events(
            self.bus.clone(),
            id,
            events,
            control_rx,
            unit.clone(),
            adopted,
            adopted_model,
            self.live.clone(),
            generation,
            rules,
            self.notice_state.clone(),
            witness,
        ));
        tokio::spawn(run_turns(
            id,
            Arc::downgrade(&live),
            inbox.clone(),
            diff_dir,
            adopted,
            self.notice_state.clone(),
            self.bus.clone(),
        ));
        inbox
    }

    /// Delivers a message, starting the agent if needed.
    pub async fn send(
        &self,
        key: &AgentKey,
        text: String,
        from: MessageSource,
    ) -> Result<Delivery, CoreError> {
        self.deliver(key, Envelope::new(from, text), false, None, None)
            .await
    }

    /// Delivers a prepared message (its id fixed by the sender, possibly a reply).
    pub async fn send_envelope(
        &self,
        key: &AgentKey,
        envelope: Envelope,
    ) -> Result<Delivery, CoreError> {
        self.note_send(key, &envelope).await;
        self.deliver(key, envelope, false, None, None).await
    }

    /// Like [`Self::send_envelope`], with the sender's own id for the message: a repeat of
    /// that id gets the first delivery instead of another turn.
    pub async fn send_envelope_from(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        client_message_id: Option<MessageId>,
    ) -> Result<Delivery, CoreError> {
        self.note_send(key, &envelope).await;
        self.deliver(key, envelope, false, client_message_id, None)
            .await
    }

    /// Like [`Self::send_envelope`], ahead of everything waiting, interrupting the running
    /// turn.
    pub async fn send_now_envelope(
        &self,
        key: &AgentKey,
        envelope: Envelope,
    ) -> Result<Delivery, CoreError> {
        self.note_send(key, &envelope).await;
        self.deliver(key, envelope, true, None, None).await
    }

    /// [`Self::send_now_envelope`], with the sender's own id: a repeat gets the first
    /// delivery instead of being put ahead a second time.
    pub async fn send_now_envelope_from(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        client_message_id: Option<MessageId>,
    ) -> Result<Delivery, CoreError> {
        self.note_send(key, &envelope).await;
        self.deliver(key, envelope, true, client_message_id, None)
            .await
    }

    /// Hands a message to the agent's running turn when its driver can steer, else queues
    /// it for the next one. A steer that cannot go in because the driver has no steer, or
    /// because no turn runs, is queued with that reason; a write that failed is a visible
    /// refusal and is not queued (docs/tasks/DELIVERY-AUDIT.md §3).
    pub async fn steer_envelope(
        &self,
        key: &AgentKey,
        envelope: Envelope,
    ) -> Result<Delivery, SteerFailure> {
        self.steer_envelope_from(key, envelope, None).await
    }

    /// [`Self::steer_envelope`], with the sender's own id for the message: a repeat of
    /// that id gets the first delivery instead of steering again.
    pub async fn steer_envelope_from(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        client_message_id: Option<MessageId>,
    ) -> Result<Delivery, SteerFailure> {
        self.note_send(key, &envelope).await;
        let stored = self.store().get_agent(key).await?;
        let claim = self.claim_client(stored.id, client_message_id).await?;
        let claimed = match claim {
            ClientClaim::Repeat(delivery) => return Ok(delivery),
            ClientClaim::RepeatUnknown(message_id) => {
                return Err(SteerFailure::Unknown {
                    message_id,
                    error: UNKNOWN_REPEAT.into(),
                });
            }
            ClientClaim::First(claimed) => claimed,
        };
        // Once claimed, the commit and queue handoff outlive the HTTP request.
        let runtime = self.clone();
        let key = key.clone();
        tokio::spawn(async move {
            let outcome = runtime.steer_once(&key, envelope, client_message_id).await;
            // A steer that went in or was queued is this client id's answer from now on; one
            // whose write timed out is answered "unknown" again, never written twice; a refused
            // one frees the id, so the same id can try again.
            let settled = match &outcome {
                Ok(delivery) => Settled::Delivery(delivery),
                Err(SteerFailure::Unknown { message_id, .. }) => Settled::Unknown(*message_id),
                Err(_) => Settled::Nothing,
            };
            runtime.settle_client(stored.id, claimed, settled).await;
            outcome
        })
        .await
        .map_err(|e| CoreError::OutcomeUnknown(e.to_string()))?
    }

    async fn steer_once(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        client: Option<MessageId>,
    ) -> Result<Delivery, SteerFailure> {
        let message_id = envelope.id;
        let stored = self.store().get_agent(key).await?;
        let live = if stored.archived_at.is_none() && stored.plugin != EXTERNAL_PLUGIN {
            self.live.lock().await.get(&stored.id).cloned()
        } else {
            None
        };
        let live = live.filter(|live| !live.inbox.is_closed());
        let Some(live) = live else {
            // Archived, or an agent outside the hub: `deliver` says what happens to it.
            return self
                .deliver_once(key, envelope, false, client, None)
                .await
                .map_err(Into::into);
        };
        // An image steer must not cross into another turn while awaiting the
        // write. Allow ordinary sends and interrupts throughout the RPC.
        // A stream-json user message can instead open a later turn. Keep its
        // images in our queue so the next model cannot change underneath it.
        let image = envelope.attachments.iter().any(|a| a.is_image());
        let can_steer = live.steer && (!image || live.codex);
        let steering = if can_steer && image {
            Some(live.inbox.image_steer.lock().await)
        } else {
            None
        };
        let running = live.inbox.is_running();
        if !running || !can_steer {
            drop(steering);
            // Nothing to steer into: the message is the next turn. The reason says which
            // of the two it was.
            let reason = if running {
                QueuedReason::RuntimeNoSteer
            } else {
                QueuedReason::NoActiveTurn
            };
            return self
                .deliver_once(key, envelope, false, client, Some(reason))
                .await
                .map_err(Into::into);
        }
        live.check_images(&envelope.attachments, true).await?;
        // What changed since the last message (model, effort, name) goes with the steered
        // text, but the bubble shows what the person wrote, not the notes. The notes are
        // only consumed if the message really goes in: a queued copy below gets them from
        // `deliver`.
        let (display, mut sent, consumed) = {
            let notices = self.notices.lock().await;
            match notices.get(&stored.id).filter(|notes| !notes.is_empty()) {
                Some(notes) => {
                    let lines: Vec<&str> = notes.values().map(String::as_str).collect();
                    (
                        envelope.text.clone(),
                        format!("{}\n\n{}", lines.join("\n"), envelope.text),
                        notes.clone(),
                    )
                }
                None => (
                    envelope.text.clone(),
                    envelope.text.clone(),
                    BTreeMap::new(),
                ),
            }
        };
        if let Some(ctx) = &envelope.session_context {
            if sent.trim().is_empty() {
                sent = ctx.clone();
            } else {
                sent = format!("{sent}\n\n{ctx}");
            }
        }
        let prompt = Prompt {
            text: sent,
            attachments: envelope.attachments.clone(),
        };
        self.store()
            .reserve_steer(stored.id, message_id, client)
            .await?;
        let response = tokio::time::timeout(
            Duration::from_secs(90),
            live.session.steer(message_id, &prompt),
        )
        .await
        .unwrap_or_else(|_| Err(CoreError::OutcomeUnknown("steer response timed out".into())));
        drop(steering);
        if !self
            .live
            .lock()
            .await
            .get(&stored.id)
            .is_some_and(|active| active.generation == live.generation)
        {
            return Err(SteerFailure::Unknown {
                message_id,
                error: "session replaced during steer".into(),
            });
        }
        match response {
            Ok(()) => {
                if !consumed.is_empty() {
                    let mut notices = self.notices.lock().await;
                    if let Some(notes) = notices.get_mut(&stored.id) {
                        for topic in consumed.keys() {
                            notes.remove(topic);
                        }
                        if notes.is_empty() {
                            notices.remove(&stored.id);
                        }
                    }
                }
                if let Err(err) = self
                    .bus
                    .publish_delivery(
                        EventKind::AgentSteered {
                            id: stored.id,
                            message_id,
                            text: display,
                            from: Some(envelope.from),
                            attachments: envelope.attachments,
                        },
                        Some(DeliveryRecord {
                            client,
                            ..Default::default()
                        }),
                    )
                    .await
                {
                    // The CLI may already have the message. Never retry a write on a logging error.
                    return Err(SteerFailure::Unknown {
                        message_id,
                        error: err.to_string(),
                    });
                }
                Ok(Delivery {
                    message_id,
                    queued: false,
                    queued_reason: None,
                    steered: true,
                })
            }
            Err(err) => {
                match &err {
                    // The driver cannot steer at all, or the turn ended before the write:
                    // the message is clearly not in yet, so it goes to the next turn with
                    // the reason said out loud.
                    CoreError::Unsupported(_) | CoreError::Conflict(_) => {
                        let reason = if matches!(err, CoreError::Unsupported(_)) {
                            QueuedReason::RuntimeNoSteer
                        } else {
                            QueuedReason::NoActiveTurn
                        };
                        tracing::debug!(%message_id, %err, ?reason, "cannot steer; queueing the message");
                        self.store().release_steer(message_id).await?;
                        self.deliver_once(key, envelope, false, client, Some(reason))
                            .await
                            .map_err(Into::into)
                    }
                    // No answer came before the timeout: the CLI may or may not have the
                    // message. It is neither queued nor sent again, and the sender is told
                    // the outcome is unknown, not that it failed
                    // (docs/tasks/DELIVERY-AUDIT.md §3, §4).
                    CoreError::OutcomeUnknown(_) => {
                        tracing::warn!(%message_id, %err, "a steered message may not have arrived");
                        if let Err(err) = self
                            .bus
                            .publish_delivery(
                                EventKind::AgentInputRefused {
                                    id: stored.id,
                                    message_id,
                                    text: envelope.text,
                                    reason: QueuedReason::OutcomeUnknown,
                                },
                                client.map(|id| DeliveryRecord {
                                    client: Some(id),
                                    ..Default::default()
                                }),
                            )
                            .await
                        {
                            // The CLI may already have the message. Never retry a write on a logging error.
                            tracing::error!(%message_id, %err, "cannot persist steer outcome");
                        }
                        Err(SteerFailure::Unknown {
                            message_id,
                            error: err.to_string(),
                        })
                    }
                    // The write failed: nobody can tell whether the CLI saw it, so it is
                    // neither steered nor queued. The sender decides whether to send it
                    // again, and sees the failure.
                    _ => {
                        tracing::warn!(%message_id, %err, "cannot write a steered message");
                        publish(
                            &self.bus,
                            EventKind::AgentInputRefused {
                                id: stored.id,
                                message_id,
                                text: envelope.text,
                                reason: QueuedReason::SteerWriteFailed,
                            },
                        )
                        .await;
                        Err(SteerFailure::Refused {
                            message_id,
                            reason: QueuedReason::SteerWriteFailed,
                            error: err.to_string(),
                        })
                    }
                }
            }
        }
    }

    /// The delivery a repeat of `client` already got, or the first claim on that id.
    async fn claim_client(
        &self,
        agent: AgentId,
        client: Option<MessageId>,
    ) -> Result<ClientClaim, CoreError> {
        let Some(client) = client else {
            return Ok(ClientClaim::First(None));
        };
        loop {
            let mut clients = self.clients.lock().await;
            match clients.get(agent, client) {
                Some(ClientEntry::Done(delivery)) => {
                    return Ok(ClientClaim::Repeat(delivery.clone()));
                }
                Some(ClientEntry::Unknown(message_id)) => {
                    return Ok(ClientClaim::RepeatUnknown(*message_id));
                }
                Some(ClientEntry::Pending(wait)) if wait.has_changed().is_ok() => {
                    // The owner drops its sender on completion *or cancellation*.
                    let mut wait = wait.clone();
                    drop(clients);
                    let _ = wait.changed().await;
                }
                None | Some(ClientEntry::Pending(_)) => {
                    let (owner, wait) = tokio::sync::watch::channel(());
                    clients.pending(agent, client, wait);
                    drop(clients);
                    // Reserve this id before I/O. Other agents and ids remain independent.
                    let receipt = self.store().client_delivery(agent, client).await;
                    let answer = match receipt {
                        Ok(Some(EventKind::AgentInput {
                            message_id,
                            queued,
                            queued_reason,
                            ..
                        })) => {
                            ClientClaim::Repeat(Delivery::new(message_id, queued, queued_reason))
                        }
                        Ok(Some(EventKind::AgentSteered { message_id, .. })) => {
                            ClientClaim::Repeat(Delivery {
                                message_id,
                                queued: false,
                                queued_reason: None,
                                steered: true,
                            })
                        }
                        Ok(Some(EventKind::AgentInputRefused { message_id, .. })) => {
                            ClientClaim::RepeatUnknown(message_id)
                        }
                        Ok(_) => return Ok(ClientClaim::First(Some((client, owner)))),
                        Err(err) => {
                            self.settle_client(agent, Some((client, owner)), Settled::Nothing)
                                .await;
                            return Err(err);
                        }
                    };
                    let settled = match &answer {
                        ClientClaim::Repeat(delivery) => Settled::Delivery(delivery),
                        ClientClaim::RepeatUnknown(id) => Settled::Unknown(*id),
                        ClientClaim::First(_) => unreachable!(),
                    };
                    self.settle_client(agent, Some((client, owner)), settled)
                        .await;
                    return Ok(answer);
                }
            }
        }
    }

    /// Keeps what a client id's first send settled to, or frees the id when nothing was
    /// delivered.
    async fn settle_client(
        &self,
        agent: AgentId,
        claimed: Option<(MessageId, tokio::sync::watch::Sender<()>)>,
        settled: Settled<'_>,
    ) {
        let Some((client, wait)) = claimed else {
            return;
        };
        let mut clients = self.clients.lock().await;
        clients.settle(agent, client, settled);
        drop(clients);
        drop(wait);
    }

    /// Delivers a message ahead of everything waiting and interrupts the running turn, so it
    /// is the next thing the agent reads.
    pub async fn send_now(
        &self,
        key: &AgentKey,
        text: String,
        from: MessageSource,
    ) -> Result<Delivery, CoreError> {
        self.deliver(key, Envelope::new(from, text), true, None, None)
            .await
    }

    /// Delivers `envelope`; with a `client_message_id`, a repeat of the same id gets the
    /// first delivery instead of another turn.
    async fn deliver(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        first: bool,
        client_message_id: Option<MessageId>,
        queued_reason: Option<QueuedReason>,
    ) -> Result<Delivery, CoreError> {
        let stored = self.store().get_agent(key).await?;
        let claimed = match self.claim_client(stored.id, client_message_id).await? {
            ClientClaim::Repeat(delivery) => return Ok(delivery),
            ClientClaim::RepeatUnknown(_) => {
                return Err(CoreError::OutcomeUnknown(UNKNOWN_REPEAT.into()));
            }
            ClientClaim::First(claimed) => claimed,
        };
        // Once claimed, the commit and queue handoff outlive the HTTP request.
        let runtime = self.clone();
        let key = key.clone();
        tokio::spawn(async move {
            let outcome = runtime
                .deliver_once(&key, envelope, first, client_message_id, queued_reason)
                .await;
            let settled = match &outcome {
                Ok(delivery) => Settled::Delivery(delivery),
                Err(_) => Settled::Nothing,
            };
            runtime.settle_client(stored.id, claimed, settled).await;
            outcome
        })
        .await
        .map_err(|e| CoreError::OutcomeUnknown(e.to_string()))?
    }

    async fn deliver_once(
        &self,
        key: &AgentKey,
        envelope: Envelope,
        first: bool,
        client: Option<MessageId>,
        queued_reason: Option<QueuedReason>,
    ) -> Result<Delivery, CoreError> {
        let Envelope {
            id: message_id,
            from,
            text,
            reply_to,
            attachments,
            session_refs,
            session_context,
        } = envelope;
        // A reply joins the thread of the message it answers.
        let (thread, reply_excerpt) = match reply_to {
            Some(parent) => match self.store().find_message(parent).await? {
                Some((thread, text)) => (thread.or(Some(parent)), Some(excerpt(&text))),
                None => (Some(parent), None),
            },
            None => (None, None),
        };
        // Agents outside the hub get their messages when they ask for them.
        let stored = self.store().get_agent(key).await?;
        if stored.archived_at.is_some() {
            return Err(CoreError::Conflict(format!(
                "{} is archived; its conversation has to be restored before it gets messages",
                stored.name
            )));
        }
        let agent = stored;
        let live = if agent.plugin == EXTERNAL_PLUGIN {
            None
        } else {
            self.start(&AgentKey::Id(agent.id)).await?;
            Some(
                self.live
                    .lock()
                    .await
                    .get(&agent.id)
                    .cloned()
                    .filter(|l| !l.inbox.is_closed())
                    .ok_or_else(|| CoreError::Agent(format!("agent {} stopped", agent.name)))?,
            )
        };
        // Gate before the admission lock: recording a notice takes the gate and then this
        // lock, and the other order deadlocks. A person's message carries pending notices.
        let _human_gate = if from == MessageSource::Human {
            Some(self.notice_state.gate(agent.id).await)
        } else {
            None
        };
        // Deciding whether it waits and putting it in line are one step: two concurrent
        // sends cannot both be told they are next (docs/tasks/DELIVERY-AUDIT.md §7, item 8).
        let admission = match &live {
            Some(live) => Some(live.inbox.admit.lock().await),
            None => None,
        };
        if let Some(current) = &live
            && (current.inbox.is_closed()
                || !self
                    .live
                    .lock()
                    .await
                    .get(&agent.id)
                    .is_some_and(|l| l.generation == current.generation))
        {
            return Err(CoreError::Conflict(
                "session replaced during admission".into(),
            ));
        }
        if let Some(current) = &live {
            current.check_images(&attachments, false).await?;
        }
        let interrupted = live.as_ref().and_then(|l| *l.inbox.running.lock().unwrap());
        let carried = if _human_gate.is_some() {
            self.absorb_pending_locked(agent.id, live.as_ref().map(|l| &*l.inbox))
                .await
        } else {
            None
        };
        let (queued, queued_reason) = match &live {
            Some(live) => {
                let (queued, reason) = live.inbox.queue_state();
                (queued, queued_reason.or(reason))
            }
            None => (true, Some(QueuedReason::ExternalAgent)),
        };
        if let Some(message_id) = carried.as_ref().and_then(|c| c.withdrawn) {
            publish(
                &self.bus,
                EventKind::AgentInputWithdrawn {
                    id: agent.id,
                    message_id,
                },
            )
            .await;
        }
        let notices: Vec<String> = carried
            .as_ref()
            .map(|c| c.lines.clone())
            .unwrap_or_default();
        // Published before the message can start a turn, so clients see the input first.
        let input = EventKind::AgentInput {
            id: agent.id,
            message_id,
            text: text.clone(),
            queued,
            from: Some(from),
            reply_to,
            thread,
            reply_excerpt,
            attachments: attachments.clone(),
            session_refs,
            notices,
            queued_reason,
        };
        // What changed since the last message (model, effort, name) is told before it; the
        // conversation shows it as a note of its own (e.g. `agent.model_changed`).
        let notes = self
            .notices
            .lock()
            .await
            .remove(&agent.id)
            .unwrap_or_default();
        let display = text;
        let mut text = if notes.is_empty() {
            display.clone()
        } else {
            let lines: Vec<_> = notes.values().map(String::as_str).collect();
            format!("{}\n\n{display}", lines.join("\n"))
        };
        if let Some(ctx) = &session_context {
            text = if text.trim().is_empty() {
                ctx.clone()
            } else {
                format!("{text}\n\n{ctx}")
            };
        }
        // The notices go after the person's words, as the agent reads them.
        if let Some(carried) = &carried {
            text = format!("{text}\n\n{}", carried.text);
        }
        let record = (from != MessageSource::Notice || client.is_some()).then(|| DeliveryRecord {
            client,
            prompt_override: (text != display).then(|| text.clone()),
            first: first && live.is_some(),
            carried_topics: carried
                .iter()
                .flat_map(|c| c.rows.iter().map(|row| row.topic.clone()))
                .collect(),
        });
        if let Err(err) = self.bus.publish_delivery(input, record).await {
            let mut pending = self.notices.lock().await;
            for (topic, line) in notes {
                pending
                    .entry(agent.id)
                    .or_default()
                    .entry(topic)
                    .or_insert(line);
            }
            drop(pending);
            if let Some(withdrawn) = carried.as_ref().and_then(|c| c.withdrawn) {
                self.release_withdrawn(&agent, withdrawn).await;
            }
            return Err(err);
        }
        let prompt = Prompt { text, attachments };
        if let Some(live) = &live {
            if from == MessageSource::Human {
                live.inbox.from_person.lock().unwrap().insert(message_id);
            }
            live.inbox.push((message_id, prompt), first);
        } else {
            self.external
                .lock()
                .await
                .entry(agent.id)
                .or_default()
                .push((message_id, from, prompt.with_references()));
        }
        if let Some(carried) = &carried {
            self.publish_carried(agent.id, message_id, &carried.rows)
                .await;
        }
        drop(admission);
        drop(_human_gate);
        // The announcement is what clients show as "busy"/"next"; it reads the inbox, so it
        // says `turn` with the messages behind the running turn, or `starting` for the first.
        self.announce_delivery(agent.id).await;
        if first
            && queued
            && let Some(live) = &live
        {
            let _ = Self::interrupt_turn(live, interrupted).await;
        }
        Ok(Delivery::new(message_id, queued, queued_reason))
    }

    /// Moves a message that is still waiting to the front of the line and interrupts the
    /// running turn, so it is the next thing the agent reads. It keeps its id: nothing is
    /// withdrawn and sent again (docs/tasks/DELIVERY-AUDIT.md §2). A message that already
    /// started, or one nobody knows, is a conflict and leaves the queue as it was.
    pub async fn promote(
        &self,
        key: &AgentKey,
        message_id: MessageId,
    ) -> Result<Delivery, CoreError> {
        let agent = self.store().get_agent(key).await?;
        let live = self
            .live
            .lock()
            .await
            .get(&agent.id)
            .cloned()
            .filter(|l| !l.inbox.is_closed());
        let Some(live) = live else {
            return Err(CoreError::Conflict(
                "the message already started, or is unknown".into(),
            ));
        };
        let admission = live.inbox.admit.lock().await;
        let interrupted = *live.inbox.running.lock().unwrap();
        if live.inbox.is_waiting(message_id) {
            self.store().promote_message(message_id).await?;
        }
        let Some(queued) = live.inbox.promote(message_id) else {
            drop(admission);
            return Err(CoreError::Conflict(
                "the message already started, or is unknown".into(),
            ));
        };
        drop(admission);
        if queued {
            let _ = Self::interrupt_turn(&live, interrupted).await;
        }
        let reason = queued.then_some(QueuedReason::TurnRunning);
        Ok(Delivery::new(message_id, queued, reason))
    }

    /// Takes back a message that is still waiting for its turn.
    pub async fn withdraw(&self, key: &AgentKey, message_id: MessageId) -> Result<(), CoreError> {
        let agent = self.store().get_agent(key).await?;
        let _gate = self.notice_state.gate(agent.id).await;
        let live = self.live.lock().await.get(&agent.id).cloned();
        let queue = match live {
            Some(live) => Some(live.inbox.clone()),
            None => self.carried.lock().await.get(&agent.id).cloned(),
        };
        let Some(queue) = queue else {
            return Err(CoreError::Conflict("the message is not waiting".into()));
        };
        let runtime = self.clone();
        tokio::spawn(async move {
            let _gate = _gate;
            let _admit = queue.admit.lock().await;
            if !queue.is_waiting(message_id) {
                return Err(CoreError::Conflict(
                    "the message is not waiting: it already started, or is unknown".into(),
                ));
            }
            runtime
                .bus
                .publish(EventKind::AgentInputWithdrawn {
                    id: agent.id,
                    message_id,
                })
                .await?;
            queue.withdraw(message_id);
            runtime.notice_state.clear_digest_if(agent.id, message_id);
            runtime
                .store()
                .settle_carried_notices(message_id, false)
                .await
        })
        .await
        .map_err(|e| CoreError::OutcomeUnknown(e.to_string()))??;
        self.announce_delivery(agent.id).await;
        Ok(())
    }

    async fn interrupt_turn(live: &Live, target: Option<MessageId>) -> Result<(), CoreError> {
        let _guard = live.inbox.interrupt.lock().await;
        if *live.inbox.running.lock().unwrap() != target {
            return Ok(());
        }
        live.inbox.cancelled.store(true, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(15), live.session.interrupt())
            .await
            .map_err(|_| CoreError::OutcomeUnknown("interrupt not acknowledged".into()))?
    }

    pub async fn cancel(&self, key: &AgentKey) -> Result<(), CoreError> {
        let agent = self.store().get_agent(key).await?;
        let live = self.live.lock().await.get(&agent.id).cloned();
        match live {
            Some(live) => {
                let target = *live.inbox.running.lock().unwrap();
                Self::interrupt_turn(&live, target).await
            }
            None => Err(CoreError::Conflict(format!(
                "agent {} is not running",
                agent.name
            ))),
        }
    }

    /// The slash commands and skills the agent's own CLI reports for its live session
    /// (Claude Code's `system/init`, ACP `available_commands_update`, Codex `skills/list`),
    /// merged with any `[commands]` catalog / skill directories declared in the plugin's
    /// manifest (including hot-reloaded vendor-source overlays). `known` is false when neither
    /// a live session nor the plugin manifest declares commands, and `note` says why.
    pub async fn commands(
        &self,
        key: &AgentKey,
    ) -> Result<crossagents_api_types::AgentCommandsResponse, CoreError> {
        let agent = self.store().get_agent(key).await?;
        let live = self.live.lock().await.get(&agent.id).cloned();
        let live_commands = live.as_ref().and_then(|l| l.session.commands());
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        let declared = self
            .plugins
            .config(&agent.plugin)
            .map(|cfg| cfg.commands)
            .filter(|cfg| !cfg.is_empty())
            .map(|cfg| crossagents_plugins::resolve_commands(&cfg, &agent.cwd, home.as_deref()));

        let (commands, note) = match (live_commands, declared) {
            (Some(live_cmds), Some(decl_cmds)) => (
                crossagents_plugins::merge_command_lists(live_cmds, decl_cmds),
                None,
            ),
            (Some(live_cmds), None) => (live_cmds, None),
            (None, Some(decl_cmds)) => (decl_cmds, None),
            (None, None) if live.is_some() => {
                (Vec::new(), Some("这个驱动不报告自带指令".to_owned()))
            }
            (None, None) => (Vec::new(), Some("还没启动过会话".to_owned())),
        };
        Ok(crossagents_api_types::AgentCommandsResponse {
            known: note.is_none(),
            commands,
            note,
        })
    }

    /// Summarises the running session's history to free context.
    pub async fn compact(&self, key: &AgentKey) -> Result<(), CoreError> {
        let agent = self.store().get_agent(key).await?;
        let live = self.live.lock().await.get(&agent.id).cloned();
        let Some(live) = live else {
            return Err(CoreError::Conflict(format!(
                "agent {} is not running",
                agent.name
            )));
        };
        // A long history takes minutes to summarise; a caller that stops waiting (the GUI's
        // request timeout) must not cancel it halfway and leave the session mid-compaction.
        let session = live.session.clone();
        let control = live.control.clone();
        tokio::spawn(async move {
            let result = session.compact().await;
            if result.is_ok() {
                // The stream rules sent before are no longer in the context.
                let _ = control.send(Control::Compacted);
            }
            result
        })
        .await
        .map_err(|err| CoreError::Agent(format!("compaction stopped: {err}")))?
    }

    #[cfg(test)]
    pub(crate) fn test_model_catalog(
        &self,
    ) -> (
        Arc<crate::accounts::Accounts>,
        Arc<crate::models::ModelChoice>,
    ) {
        self.catalog.clone().unwrap()
    }

    pub(crate) fn with_model_catalog(
        mut self,
        accounts: Arc<crate::accounts::Accounts>,
        choice: Arc<crate::models::ModelChoice>,
    ) -> Self {
        self.catalog = Some((accounts, choice));
        self
    }

    pub(crate) fn model_revision(&self, agent: &Agent) -> Option<String> {
        if is_remote_agent(agent) {
            return None;
        }
        self.plugins
            .model_snapshot(&agent.plugin)
            .map(|s| s.revision.clone())
    }

    // Only explicit new selections may use an alias. The persisted marker keeps
    // the real ID subject to validation even after a rollback to built-in.
    async fn select_model(
        &self,
        agent: &mut Agent,
        effort: Option<&str>,
        input: ModelInput,
    ) -> Result<Option<bool>, CoreError> {
        if is_remote_agent(agent) {
            return Ok(None);
        }
        let saved = input != ModelInput::Requested;
        let scope = crossagents_core::driver::selected_model_account(agent)
            .filter(|_| saved)
            .map(str::to_owned);
        if let Some(account) = &scope {
            if crate::accounts::account_of(agent).is_some_and(|id| id != *account) {
                return Err(CoreError::Conflict(
                    "已保存模型的登录与所选账号不符，请重新选择账号和模型".into(),
                ));
            }
            agent.config["account"] = account.clone().into();
        }
        let (Some((accounts, choice)), Some(snapshot)) =
            (&self.catalog, self.plugins.model_snapshot(&agent.plugin))
        else {
            if scope.is_some() {
                return Err(CoreError::Conflict(
                    "无法确认已保存模型的登录，请重新选择账号和模型".into(),
                ));
            }
            return Ok(None);
        };
        let legacy = snapshot.data.is_none() && !(saved && session_model::verified(agent));
        // The overlay may have been withdrawn since the source selected the
        // login. A recruit's inherited real ID still belongs to that login.
        let inherited =
            saved && (agent.recruiter().is_some() || agent.config.get("spawned_by_run").is_some());
        let marker = &agent.config[crossagents_core::driver::VERIFIED_MODEL];
        let bound =
            (inherited || marker["reset"] == true) && crate::accounts::account_of(agent).is_some();
        if legacy && !bound {
            return Ok(None);
        }
        let Some(requested) = agent.model.as_deref().filter(|m| !m.is_empty()) else {
            return Ok(None);
        };
        // Protocol defaults retain their legacy behavior only when entered
        // literally. A catalog alias may resolve to an actual option with
        // that spelling, including on a later launch or a team switch.
        let exact = input == ModelInput::Resolved
            || inherited
            || (saved && session_model::verified(agent) && marker["id"] == requested);
        if !exact && matches!(requested, "auto" | "default") {
            return Ok(None);
        }
        crate::version_gate::check(agent, &self.plugins).await?;
        let resolved = self.resolve_driver(agent).await?;
        let catalog = crate::models::Catalog {
            accounts,
            choice,
            snapshot: &snapshot,
            driver: resolved.driver.as_ref(),
        };
        if legacy {
            let login = accounts
                .model_login(agent)
                .await
                .map_err(|err| CoreError::Conflict(format!("{err} · 请重新选择账号和模型")))?;
            catalog
                .real_target(login.as_ref(), requested, effort)
                .await?;
            return Ok(None);
        }
        let selected = catalog.select(agent, requested, effort, saved).await?;
        agent.model = Some(selected.model.info.id);
        if !agent.config.is_object() {
            agent.config = serde_json::json!({});
        }
        agent.config[crossagents_core::driver::VERIFIED_MODEL] = serde_json::json!({
            "image": selected.model.image == Some(true),
            "id": agent.model,
            "efforts": selected.model.info.efforts,
        });
        if let Some(account) = scope {
            agent.config[crossagents_core::driver::VERIFIED_MODEL]["selected_account"] =
                account.into();
        }
        if let Some(id) = selected.scope.account {
            agent.config["account"] = id.into();
        }
        Ok(Some(selected.model.image == Some(true)))
    }

    pub(crate) async fn select_new_model(&self, agent: &mut Agent) -> Result<(), CoreError> {
        if let Some(config) = agent.config.as_object_mut() {
            config.remove(crossagents_core::driver::VERIFIED_MODEL);
        }
        let effort = effort_of(agent);
        self.select_model(agent, effort.as_deref(), ModelInput::Requested)
            .await?;
        Ok(())
    }

    pub(crate) async fn validate_saved_model(&self, agent: &mut Agent) -> Result<(), CoreError> {
        let effort = effort_of(agent);
        if agent.model.is_none() {
            self.select_launch_model(&mut agent.clone(), effort.as_deref())
                .await?;
        } else {
            self.select_model(agent, effort.as_deref(), ModelInput::Saved)
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn validate_template(&self, id: AgentId) -> Result<(), CoreError> {
        if !self.is_live(id).await {
            let mut agent = self.store().get_agent(&AgentKey::Id(id)).await?;
            self.validate_saved_model(&mut agent).await?;
        }
        Ok(())
    }

    async fn model_levels(
        &self,
        agent: &Agent,
        driver: &dyn crossagents_core::Driver,
    ) -> Result<Option<Vec<String>>, CoreError> {
        let Some(model) = agent.model.as_deref().filter(|m| !m.is_empty()) else {
            return Ok(None);
        };
        if driver.kind().is_acp() {
            return Ok(None);
        }
        let scoped = if is_remote_agent(agent) {
            let nodes = self.remote_nodes.as_ref().expect("resolved remote driver");
            nodes
                .account_models(
                    agent.node.as_deref().unwrap(),
                    &agent.plugin,
                    crate::accounts::account_of(agent).as_deref(),
                )
                .await?
        } else if let Some(setup) = &self.setup {
            setup.account_models(agent).await?
        } else {
            None
        };
        crate::models::ModelCatalog {
            agent,
            login: scoped.as_deref(),
            pinned: self.plugins.models_pinned(&agent.plugin) && !is_remote_agent(agent),
        }
        .levels(model, Some(driver))
    }

    /// Changes the agent's model and, when `effort` is given, its reasoning effort (empty:
    /// the model's default; kept in `config.effort`, which drivers read at launch). A running
    /// session switches from its next turn when the driver can; otherwise both apply when the
    /// session next starts.
    pub async fn set_model(
        &self,
        key: &AgentKey,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Agent, CoreError> {
        self.set_model_checked(key, ModelChange::Requested(model), effort)
            .await
    }

    // A collaborator already checked visibility. Its real ID may never be
    // interpreted as an alias, even when the publication changed meanwhile.
    pub(crate) async fn set_model_checked(
        &self,
        key: &AgentKey,
        change: ModelChange,
        effort: Option<String>,
    ) -> Result<Agent, CoreError> {
        let id = self.store().get_agent(key).await?.id;
        // The driver override and SQLite write can both outlive a cancelled
        // request. Keep their locks through commit or rollback even if the
        // HTTP client (or a tool caller) stops awaiting the result.
        let runtime = self.clone();
        tokio::spawn(async move { runtime.apply_model_change(id, change, effort).await })
            .await
            .map_err(|err| CoreError::OutcomeUnknown(err.to_string()))?
    }

    async fn apply_model_change(
        &self,
        id: AgentId,
        change: ModelChange,
        effort: Option<String>,
    ) -> Result<Agent, CoreError> {
        let unit = self.unit(id).await;
        let mut stop = unit.stop.subscribe();
        let _guard = unit.lifecycle.lock().await;
        let mut agent = self.store().get_agent(&AgentKey::Id(id)).await?;
        let (from_model, from_effort) = (agent.model.clone(), effort_of(&agent));
        let live = self.live.lock().await.get(&id).cloned();
        let original = agent.clone();
        let before = &original.config;
        if live.is_none() {
            self.bind_codex_reset(&mut agent).await?;
        }
        let confirmed = crate::accounts::account_of(&agent);
        let input = match &change {
            ModelChange::Requested(model) => {
                agent.model = model.clone().filter(|id| !id.is_empty());
                ModelInput::Requested
            }
            ModelChange::Resolved { id, .. } => {
                agent.model = Some(id.clone());
                ModelInput::Resolved
            }
        };
        let mut effort = effort;
        // Validate on the process's account, not a newly inferred sole
        // account. Restore the user's original preference before writing.
        let login = match &live {
            Some(live) if !is_remote_agent(&agent) => live.model.lock().await.login.clone(),
            None if !is_remote_agent(&agent) => confirmed,
            _ => None,
        };
        if let Some(login) = &login {
            if !agent.config.is_object() {
                agent.config = serde_json::json!({});
            }
            agent.config["account"] = login.clone().into();
        }
        let kind = self.driver_kind(&agent).await;
        let codex = kind == Some(crossagents_core::DriverKind::CODEX_NATIVE);
        let reset = codex && agent.model.is_none();
        let local_reset = reset && !is_remote_agent(&agent);
        let level = effort.as_deref().or(from_effort.as_deref());
        let model_image = if local_reset {
            let thread = match &live {
                Some(live) => Some(live.session.session_id().to_owned()),
                None if agent.context_lost().is_none()
                    && agent.config.get(NEW_SESSION).is_none() =>
                {
                    self.store().last_session_id(id).await?
                }
                None => None,
            };
            Some(
                self.select_codex_default(
                    &mut agent,
                    level,
                    live.as_deref()
                        .map_or(CodexDefault::Launch, CodexDefault::Live),
                    thread.as_deref(),
                )
                .await?,
            )
        } else {
            self.select_model(&mut agent, level, input).await?
        };
        if let ModelChange::Resolved { revision, .. } = change
            && revision != self.model_revision(&agent)
        {
            return Err(CoreError::Conflict("模型目录已变化，请重新选择模型".into()));
        }
        if live.is_some()
            && !is_remote_agent(&agent)
            && model_image.is_some()
            && crate::accounts::account_of(&agent) != login
        {
            return Err(CoreError::Conflict(
                "当前会话的登录已变化，请重新选择账号".into(),
            ));
        }
        // None clears the *next launch* preference. Except for Codex it leaves
        // the live model alone, including its attachment and adoption policy.
        let target = agent.model.as_deref().or(reset.then_some(""));
        let retain_binding = live.is_some() && target.is_none();
        // Clearing the launch preference does not switch a running non-Codex
        // driver. Validate an effort change against its actual session ID and
        // original limits, as well as the current catalog (never as an alias).
        let binding = &before[crossagents_core::driver::VERIFIED_MODEL];
        if retain_binding
            && let Some(level) = effort.as_deref().filter(|v| !v.is_empty())
            && !is_remote_agent(&agent)
            && (session_model::verified(&agent)
                || self
                    .plugins
                    .model_snapshot(&agent.plugin)
                    .is_some_and(|s| s.data.is_some()))
        {
            let bound = binding["id"]
                .as_str()
                .filter(|_| {
                    binding["session"].as_str() == live.as_ref().map(|l| l.session.session_id())
                })
                .ok_or_else(|| {
                    CoreError::Conflict("无法确认当前会话模型，请重新选择模型和推理档位".into())
                })?;
            if let Some(allowed) = binding["efforts"].as_array()
                && !allowed.iter().any(|value| value.as_str() == Some(level))
            {
                return Err(CoreError::Conflict(format!(
                    "模型 {bound} 不支持 {level}，请重新选择推理档位"
                )));
            }
            let mut actual = agent.clone();
            actual.model = Some(bound.into());
            self.select_model(&mut actual, Some(level), ModelInput::Saved)
                .await?;
        }
        if model_image.is_none()
            && !retain_binding
            && let Some(config) = agent.config.as_object_mut()
        {
            config.remove(crossagents_core::driver::VERIFIED_MODEL);
        }
        if model_image.is_none()
            && let Ok(resolved) = self.resolve_driver(&agent).await
            && let Some(allowed) = self.model_levels(&agent, resolved.driver.as_ref()).await?
            && let Some(target) = effort
                .as_deref()
                .or(from_effort.as_deref())
                .filter(|s| !s.is_empty())
            && !allowed.iter().any(|a| a.eq_ignore_ascii_case(target))
        {
            effort = Some(String::new());
        }
        if let Some(effort) = &effort {
            if !agent.config.is_object() {
                agent.config = serde_json::json!({});
            }
            let config = agent.config.as_object_mut().expect("config is an object");
            if effort.is_empty() {
                config.remove("effort");
            } else {
                config.insert("effort".into(), effort.clone().into());
            }
        }
        if retain_binding
            && !binding.is_object()
            && !is_remote_agent(&agent)
            && let Some(live) = &live
        {
            // A direct ID from a legacy launch also survives clearing the
            // preference. Preserve it for takeover without verifying it.
            let bound = live.model.lock().await;
            if bound.id.is_some() {
                if !agent.config.is_object() {
                    agent.config = serde_json::json!({});
                }
                agent.config[crossagents_core::driver::VERIFIED_MODEL] =
                    bound.marker(&agent, live.session.session_id());
            }
        }
        let mut switched = None;
        let exact_acp = (model_image.is_some()
            || (retain_binding && session_model::verified(&agent)))
            && kind.as_ref().is_some_and(|k| k.is_acp());
        // An older remote node only understands ordinary model/effort controls.
        let split_controls = !is_remote_agent(&agent)
            && (kind == Some(crossagents_core::DriverKind::CLAUDE_NATIVE)
                || kind == Some(crossagents_core::DriverKind::CODEBUDDY_NATIVE));
        // Admission and dequeue share this gate. After dequeue the driver can
        // still be preparing the prompt (including a node attachment transfer).
        // Refuse conflicting changes until its own TurnStarted acknowledgement.
        let inbox = match &live {
            Some(live) => Some(live.inbox.clone()),
            None => self.carried.lock().await.get(&id).cloned(),
        };
        let mut admission = if let Some(inbox) = &inbox {
            let guard = inbox.admit.lock().await;
            if !retain_binding
                && model_image == Some(false)
                && inbox
                    .waiting
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|(_, prompt)| prompt.attachments.iter().any(|a| a.is_image()))
            {
                return Err(CoreError::Conflict(
                    "队列中有图片，目标模型不支持图片。请等待图片发送或撤回后再切换模型".into(),
                ));
            }
            if !retain_binding && inbox.dispatching.load(Ordering::Acquire) {
                return Err(CoreError::Conflict(
                    "正在向驱动投递消息，请在本轮启动后再切换模型".into(),
                ));
            }
            Some(guard)
        } else {
            None
        };
        let mut next = None;
        let mut pending = false;
        if let Some(live) = &live {
            if target.is_some() || effort.is_some() {
                let mut bound = live.model.lock().await;
                // Both image admission and dequeue consult this same model
                // mutex. Let unrelated sends proceed during the driver RPC.
                drop(admission.take());
                // A runtime host may outlive even the task doing this switch.
                // Record the last known turn and deny images on the next one
                // before the CLI can apply the control. Adoption grants images
                // only for an explicit true. The final settings write replaces
                // this marker, even when reselecting the same model.
                pending = !retain_binding && !bound.remote && live.session.outlives_hub();
                if pending {
                    bound.retain_turn(*live.inbox.running.lock().unwrap());
                    let mut marker = bound.marker(&original, live.session.session_id());
                    marker["image"] = serde_json::Value::Null;
                    self.store().record_session_model(id, &marker).await?;
                }
                // Never abandon a control that the driver may have applied.
                // ACP and Antigravity wait for the prompt's turn/child lock.
                // Interrupt the driver directly: the inbox interrupt lock can
                // be held by dequeue while it waits for our model lock.
                let switched_result = {
                    let switch = async {
                        if exact_acp {
                            live.session
                                .set_model_exact(
                                    target,
                                    effort.as_deref().or(from_effort.as_deref()),
                                )
                                .await
                        } else {
                            live.session.set_model(target, effort.as_deref()).await
                        }
                    };
                    tokio::pin!(switch);
                    let waits_for_prompt =
                        exact_acp || kind == Some(crossagents_core::DriverKind::ANTIGRAVITY_NATIVE);
                    tokio::select! {
                        result = &mut switch => result,
                        _ = stop.changed(), if waits_for_prompt && live.inbox.is_running() => {
                            let _ = live.session.interrupt().await;
                            switch.await
                        }
                    }
                };
                match switched_result {
                    Ok(()) => {
                        if !retain_binding {
                            let mut updated = bound.clone();
                            updated.retain_turn(*live.inbox.running.lock().unwrap());
                            updated.id = agent.model.clone();
                            updated.image = model_image.unwrap_or(true);
                            if !updated.remote
                                && (codex
                                    || model_image.is_some()
                                    || binding.is_object()
                                    || updated.needs_adoption_marker())
                            {
                                let mut marker = updated.marker(&agent, live.session.session_id());
                                if !local_reset
                                    && model_image.is_some()
                                    && before["account"].as_str().is_none()
                                    && let Some(account) = &updated.login
                                {
                                    marker["selected_account"] = account.clone().into();
                                }
                                agent.config[crossagents_core::driver::VERIFIED_MODEL] = marker;
                            }
                            next = Some(updated);
                        }
                        switched = Some((live, bound))
                    }
                    Err(CoreError::Unsupported(_)) if model_image.is_none() && !local_reset => {
                        if binding.is_object() {
                            agent.config[crossagents_core::driver::VERIFIED_MODEL] =
                                binding.clone();
                        }
                    }
                    Err(err @ CoreError::OutcomeUnknown(_)) => {
                        bound.image = false;
                        live.committed_image.store(false, Ordering::Release);
                        return Err(err);
                    }
                    Err(err) => {
                        if pending {
                            self.store().record_session_model(id, binding).await?;
                        }
                        return Err(err);
                    }
                }
            }
        }
        if local_reset {
            agent.model = None;
        }
        if (live.is_some() || local_reset)
            && !is_remote_agent(&agent)
            && let Some(config) = agent.config.as_object_mut()
        {
            match before.get("account") {
                Some(account) => {
                    config.insert("account".into(), account.clone());
                }
                None => {
                    config.remove("account");
                }
            }
        }
        if let Err(err) = self
            .store()
            .update_agent_model_settings(
                id,
                agent.model.as_deref(),
                (pending || effort.is_some() || *before != agent.config).then_some(&agent.config),
            )
            .await
        {
            if let Some((live, mut current)) = switched
                && let Err(rollback) = async {
                    let session = &live.session;
                    let model = if retain_binding {
                        None
                    } else {
                        Some(current.id.as_deref().unwrap_or_default())
                    };
                    let effort = effort
                        .as_ref()
                        .map(|_| from_effort.as_deref().unwrap_or_default());
                    if exact_acp || split_controls {
                        session.restore_model_exact().await
                    } else {
                        session.set_model(model, effort).await
                    }
                }
                .await
            {
                tracing::error!(%id, %rollback, "could not restore the previous live model");
                current.image = false;
                live.committed_image.store(false, Ordering::Release);
                if !live.codex || !live.inbox.is_running() {
                    live.session.shutdown().await;
                }
            } else if pending {
                // Restore permission only after the driver has rolled back.
                self.store().record_session_model(id, binding).await?;
            }
            return Err(err);
        }
        if let (Some((live, mut current)), Some(next)) = (switched, next) {
            *current = next;
            live.committed_image.store(current.image, Ordering::Release);
            if let Some(inbox) = &inbox {
                inbox.notify.notify_one();
            }
        }
        drop(admission);
        publish(
            &self.bus,
            EventKind::AgentUpdated {
                agent: agent.clone(),
            },
        )
        .await;
        let to_effort = effort_of(&agent);
        if (&agent.model, &to_effort) != (&from_model, &from_effort) {
            if agent.plugin != EXTERNAL_PLUGIN {
                let note = switch_note(&from_model, &from_effort, &agent.model, &to_effort);
                self.tell_later(agent.id, "model", note).await;
            }
            publish(
                &self.bus,
                EventKind::AgentModelChanged {
                    id: agent.id,
                    model: agent.model.clone(),
                    effort: to_effort,
                    from_model,
                    from_effort,
                },
            )
            .await;
        }
        Ok(agent)
    }

    /// Hands an agent outside the hub its waiting messages; each counts as read (a turn
    /// that started and ended). A notice wake included here is consumed, so a restart
    /// does not deliver it again.
    pub async fn take_external(&self, id: AgentId) -> Vec<Waiting> {
        let _gate = self.notice_state.gate(id).await;
        let mut messages = Vec::new();
        loop {
            let Some(next) = self
                .external
                .lock()
                .await
                .get(&id)
                .and_then(|q| q.first().cloned())
            else {
                break;
            };
            if let Err(e) = self
                .bus
                .publish(EventKind::AgentTurnStarted {
                    id,
                    message_id: next.0,
                })
                .await
            {
                tracing::error!(%id, %e, "external handoff not committed");
                break;
            }
            self.external.lock().await.get_mut(&id).unwrap().remove(0);
            messages.push(next);
        }
        for (message_id, _, _) in &messages {
            self.notice_state.clear_digest_if(id, *message_id);
            if let Err(err) = self.store().settle_carried_notices(*message_id, true).await {
                tracing::warn!(%id, error = %err, "cannot drop notices an external agent took");
            }
        }
        drop(_gate);
        for (message_id, _, _) in &messages {
            publish(
                &self.bus,
                EventKind::AgentTurnCompleted {
                    id,
                    message_id: *message_id,
                    stop_reason: StopReason::EndTurn,
                },
            )
            .await;
        }
        // What it took has started, so nothing waits on the hub any more; a message that
        // arrived meanwhile still counts.
        self.announce_delivery(id).await;
        messages
    }

    /// Keeps `note` for the agent's next message (a newer note on the same topic replaces it).
    pub async fn tell_later(&self, id: AgentId, topic: &str, note: String) {
        self.notices
            .lock()
            .await
            .entry(id)
            .or_default()
            .insert(topic.to_owned(), note);
    }

    /// Renames the agent (people chose the name). It hears its new name with its next message;
    /// its instructions carry it from its next session.
    pub async fn rename(&self, key: &AgentKey, name: &str) -> Result<Agent, CoreError> {
        self.rename_with_source(key, name, NameSource::Chosen).await
    }

    pub async fn rename_with_source(
        &self,
        key: &AgentKey,
        name: &str,
        source: NameSource,
    ) -> Result<Agent, CoreError> {
        let name = name.trim();
        validate_agent_name(name)?;
        let mut agent = self.store().get_agent(key).await?;
        if agent.name == name && agent.name_source == source {
            return Ok(agent);
        }
        self.store().rename_agent(agent.id, name, source).await?;
        let from = std::mem::replace(&mut agent.name, name.to_owned());
        agent.name_source = source;
        if agent.plugin != EXTERNAL_PLUGIN && from != agent.name {
            let note = format!(
                "[CrossAgents] You have been renamed: you are {} now (was {from}). People and teammates call you {}.",
                agent.name, agent.name
            );
            self.tell_later(agent.id, "name", note).await;
        }
        publish(
            &self.bus,
            EventKind::AgentUpdated {
                agent: agent.clone(),
            },
        )
        .await;
        Ok(agent)
    }

    /// Sets or clears a conversation's title.
    pub async fn set_topic(
        &self,
        key: &AgentKey,
        topic: Option<String>,
    ) -> Result<Agent, CoreError> {
        let topic = topic
            .map(|t| t.trim().chars().take(120).collect::<String>())
            .filter(|t| !t.is_empty());
        let mut agent = self.store().get_agent(key).await?;
        self.store()
            .update_agent_topic(agent.id, topic.as_deref())
            .await?;
        agent.topic = topic;
        publish(
            &self.bus,
            EventKind::AgentUpdated {
                agent: agent.clone(),
            },
        )
        .await;
        Ok(agent)
    }

    /// Archives a conversation (stopping it) or restores it, together with the teammates it
    /// recruited: archived, they are out of the lists and stopped; every transcript stays.
    pub async fn archive(&self, key: &AgentKey, archived: bool) -> Result<Agent, CoreError> {
        let root = self.store().get_agent(key).await?;
        // Archived or restored now: nothing is left to do once its turn ends.
        self.unit(root.id)
            .await
            .archiving
            .swap(false, Ordering::AcqRel);
        let mut ids = vec![root.id];
        let all = self.store().list_agents().await?;
        let mut i = 0;
        while i < ids.len() {
            let parent = ids[i];
            ids.extend(
                all.iter()
                    .filter(|a| a.recruiter() == Some(parent))
                    .map(|a| a.id),
            );
            i += 1;
        }
        // From closing the first queue through the last archive write the
        // group must finish together, even if the requester disconnects.
        let runtime = self.clone();
        tokio::spawn(async move { runtime.apply_archive(root, ids, archived).await })
            .await
            .map_err(|err| CoreError::OutcomeUnknown(err.to_string()))?
    }

    async fn apply_archive(
        &self,
        root: Agent,
        ids: Vec<AgentId>,
        archived: bool,
    ) -> Result<Agent, CoreError> {
        // A busy teammate must veto the whole group before any member is
        // stopped or archived. Keep starts excluded through the archive writes.
        let _stopped = if archived {
            self.stop_sessions(&ids, false).await?
        } else {
            Vec::new()
        };
        let at = archived.then(chrono::Utc::now);
        let mut result = root;
        for id in ids {
            self.store().set_agent_archived(id, at).await?;
            let agent = self.store().get_agent(&AgentKey::Id(id)).await?;
            publish(
                &self.bus,
                EventKind::AgentUpdated {
                    agent: agent.clone(),
                },
            )
            .await;
            if id == result.id {
                result = agent;
            }
        }
        if !archived && let Some(why) = self.cannot_carry_on(&result).await {
            publish(
                &self.bus,
                EventKind::AgentWarning {
                    id: result.id,
                    message: format!(
                        "对话记录恢复了，但{why}：下一条消息会开新会话，不带原来的上下文"
                    ),
                },
            )
            .await;
        }
        Ok(result)
    }

    /// Why the agent's next session will not carry on its last conversation, when it had
    /// one: its driver resumes no session, or the place it could resume in is gone.
    async fn cannot_carry_on(&self, agent: &Agent) -> Option<String> {
        self.store()
            .last_session_id(agent.id)
            .await
            .ok()
            .flatten()?;
        if let Some(why) = agent.context_lost() {
            return Some(why.to_owned());
        }
        let resumes = self.capabilities(agent).await.is_some_and(|c| c.resume);
        (!resumes).then(|| format!("{} 的驱动不能延续会话", agent.name))
    }

    /// The command that carries the session on in its own CLI, in a terminal
    /// (`GET /v1/agents/{key}/resume-command`, [`crate::resume`]). Runs nothing.
    pub async fn resume_command(
        &self,
        key: &AgentKey,
    ) -> Result<crossagents_api_types::ResumeCommandResponse, CoreError> {
        use crate::resume;
        let agent = self.store().get_agent(key).await?;
        if is_remote_agent(&agent) {
            let session_id = self.store().last_session_id(agent.id).await?;
            return Ok(crossagents_api_types::ResumeCommandResponse {
                command: None,
                unavailable: Some(
                    "该会话运行在远程节点上，暂不支持在中心生成本机终端恢复命令".into(),
                ),
                session_id,
                cwd: agent.cwd.display().to_string(),
                shell: String::new(),
                env: Vec::new(),
                notes: Vec::new(),
            });
        }
        let external = agent.plugin == EXTERNAL_PLUGIN;
        let resolved = if external {
            None
        } else {
            // The built-in node wraps this same driver for session traffic. Terminal
            // commands are resolved on the hub machine, after excluding remote agents.
            self.plugins
                .local_driver(&agent.plugin, agent.driver.as_deref())
                .ok()
        };
        let kind = resolved.as_ref().map(|driver| driver.kind());
        let resumes = self.capabilities(&agent).await.is_some_and(|c| c.resume);
        let session_id = self.store().last_session_id(agent.id).await?;
        let command = command_of(&agent);
        let program = match &resolved {
            Some(driver) => driver.terminal_command(command.as_deref()).await,
            None => None,
        };
        let requires_strict_env = resolved.as_ref().is_some_and(|d| d.requires_strict_env());
        // The account's environment, as the session gets it; `resume::build` keeps only the
        // config directory and proxies of it.
        let mut env = match &self.setup {
            Some(setup) if !external && requires_strict_env => setup.environment(&agent).await?,
            Some(setup) if !external => setup.environment(&agent).await.unwrap_or_default(),
            _ => Vec::new(),
        };
        let resume_spec = resolved
            .as_ref()
            .and_then(|driver| driver.terminal_resume_spec(&env));
        let inherit_system_proxy = resume_spec
            .as_ref()
            .is_some_and(|spec| spec.inherit_system_proxy);
        env.extend(resume::proxy_env(inherit_system_proxy));
        let session_file = match (&resume_spec, &session_id) {
            (Some(spec), Some(id)) if spec.session_file_cwd_scoped => {
                resume::resolve_config_dir(spec, &env)
                    .and_then(|dir| resume::find_session_file(&dir, id))
            }
            _ => None,
        };
        let facts = resume::Facts {
            name: agent.name.clone(),
            external,
            kind,
            resume_spec,
            resumes,
            session_id,
            context_lost: agent.context_lost().map(str::to_owned),
            cwd_exists: agent.cwd.is_dir(),
            moved_away: agent.archived_at.is_some() && agent.cwd != agent.home(),
            cwd: agent.cwd.clone(),
            program,
            env,
            live: self.is_live(agent.id).await,
            session_file,
        };
        Ok(resume::build(&facts, resume::Shell::here()))
    }

    /// Drops the [`crossagents_core::CONTEXT_LOST`] mark once a new session has opened.
    async fn forget_lost_context(&self, agent: AgentId) {
        self.forget_mark(agent, crossagents_core::CONTEXT_LOST)
            .await;
    }

    /// Drops one of the agent's session marks (`key` in its config) once a session has opened.
    async fn forget_mark(&self, agent: AgentId, key: &str) {
        let Ok(mut record) = self.store().get_agent(&AgentKey::Id(agent)).await else {
            return;
        };
        if let Some(config) = record.config.as_object_mut() {
            config.remove(key);
        }
        if let Err(err) = self
            .store()
            .update_agent_config(agent, &record.config)
            .await
        {
            tracing::warn!(%agent, key, error = %err, "cannot clear a session mark");
        }
    }

    /// Stops the agent's session. Stopping a stopped agent is fine.
    pub async fn stop(&self, key: &AgentKey) -> Result<(), CoreError> {
        let id = self.store().get_agent(key).await?.id;
        let runtime = self.clone();
        tokio::spawn(async move {
            runtime.stop_sessions(&[id], false).await?;
            Ok(())
        })
        .await
        .map_err(|err| CoreError::OutcomeUnknown(err.to_string()))?
    }

    async fn stop_sessions(
        &self,
        ids: &[AgentId],
        shutting_down: bool,
    ) -> Result<Vec<tokio::sync::OwnedMutexGuard<()>>, CoreError> {
        // Overlapping groups acquire locks in the same order. As for a single
        // stop, the notice gate precedes the lifecycle lock.
        let mut order = ids.to_vec();
        order.sort_unstable();
        order.dedup();
        let mut gates = Vec::new();
        let mut guards = Vec::new();
        for &id in &order {
            let unit = self.unit(id).await;
            if order.len() == 1 {
                // No other member can veto a pending open or ACP interrupt.
                unit.stop.send_replace(());
                gates.push(self.notice_state.gate(id).await);
                guards.push(unit.lifecycle.clone().lock_owned().await);
            } else {
                // A group preflight must never cancel a member's start or
                // model change, nor wait behind a long ACP prompt.
                gates.push(self.notice_state.gate(id).await);
                guards.push(unit.lifecycle.clone().try_lock_owned().map_err(|_| {
                    CoreError::Conflict("队伍中有会话正在切换状态，请稍后再归档".into())
                })?);
            }
        }
        // A sibling can keep the app-server alive after unsubscribe. Resuming
        // a busy thread would merge input into its old turn. Hold the same
        // queue locks as pop_turn until every thread can safely be closed.
        if !shutting_down {
            let sessions = self.live.lock().await;
            let mut idle = Vec::new();
            for live in order
                .iter()
                .filter_map(|id| sessions.get(id))
                .filter(|l| l.codex)
            {
                let waiting = live.inbox.waiting.lock().unwrap();
                if live.inbox.is_running() {
                    let action = if live.inbox.cancelled.load(Ordering::Acquire) {
                        "已请求取消，无需重复操作"
                    } else {
                        "可取消当前轮次或等待其结束"
                    };
                    return Err(CoreError::Conflict(format!(
                        "Codex 轮次尚未结束，已保留排队消息。{action}，待轮次结束后再停止会话"
                    )));
                }
                idle.push((&live.inbox, waiting));
            }
            for (inbox, _waiting) in idle {
                inbox.close();
            }
        }
        for (id, gate) in order.into_iter().zip(gates) {
            self.stop_locked(id, gate).await;
        }
        Ok(guards)
    }

    async fn stop_locked(&self, id: AgentId, gate: tokio::sync::OwnedMutexGuard<()>) {
        // Drop the session cache.
        self.clients.lock().await.forget(id);
        // A renewed session that never opened goes with it, its waiting messages withdrawn.
        self.withdraw_carried(id).await;
        let Some(live) = self.live.lock().await.remove(&id) else {
            // No session: what it does with messages did not change, so nothing is announced.
            set_status(&self.bus, id, AgentStatus::Stopped).await;
            return;
        };
        self.withdraw_waiting(id, &live).await;
        drop(gate);
        let _ = live.session.interrupt().await;
        live.session.shutdown().await;
        let _ = live.control.send(Control::Stopped);
        set_status(&self.bus, id, AgentStatus::Stopped).await;
        self.announce_delivery(id).await;
    }

    /// Ends the agent's session so that its next message opens a new one: how a new round's
    /// lead starts. The conversation stays in the transcript and the event log, under the old
    /// session id. Busy only while a turn runs: messages waiting in the queue are not left
    /// behind, the queue moves to the new session ([`Self::carried`]), ahead of what is sent
    /// after this call. `false` for an agent that runs outside the hub.
    pub async fn renew(&self, key: &AgentKey) -> Result<bool, CoreError> {
        let agent = self.store().get_agent(key).await?;
        // An agent outside the hub keeps its session. An archived one gets no mark either: its
        // next open would start fresh without a handoff, dropping its context on restore.
        if agent.plugin == EXTERNAL_PLUGIN || agent.archived_at.is_some() {
            return Ok(false);
        }
        let lock = self.agent_lock(agent.id).await;
        let _guard = lock.lock().await;
        let live = self.live.lock().await.get(&agent.id).cloned();
        if let Some(live) = &live {
            // Decided under the queue's lock, before any await: a turn that just began keeps
            // its session, and a turn that just ended cannot take the next message any more.
            if !live.inbox.close_if_idle() {
                return Err(CoreError::Busy(format!(
                    "{} is in the middle of a turn",
                    agent.name
                )));
            }
            // What waits is carried before anything else is written, so that a failing mark
            // below cannot lose it. Nothing is withdrawn: nothing is lost.
            let mut carried = self.carried.lock().await;
            match carried.get(&agent.id) {
                Some(queue) => queue.take_from(&live.inbox),
                None => {
                    carried.insert(agent.id, live.inbox.clone());
                }
            }
        }
        // Written before the old session ends: whatever opens the session next starts it fresh.
        let marked = self.mark_new_session(agent.id).await;
        if let Some(live) = live {
            self.live.lock().await.remove(&agent.id);
            let _ = live.session.interrupt().await;
            live.session.shutdown().await;
            let _ = live.control.send(Control::Stopped);
        }
        set_status(&self.bus, agent.id, AgentStatus::Stopped).await;
        self.announce_delivery(agent.id).await;
        marked?;
        Ok(true)
    }

    /// Records that the agent's next session starts fresh ([`NEW_SESSION`]); the open drops
    /// the mark once it has started.
    async fn mark_new_session(&self, id: AgentId) -> Result<(), CoreError> {
        let mut record = self.store().get_agent(&AgentKey::Id(id)).await?;
        if !record.config.is_object() {
            record.config = serde_json::json!({});
        }
        if let Some(config) = record.config.as_object_mut() {
            config.insert(NEW_SESSION.into(), serde_json::json!(true));
        }
        self.store().update_agent_config(id, &record.config).await
    }

    /// Stops every session; used when the hub shuts down.
    pub async fn stop_all(&self) {
        let ids: Vec<AgentId> = self.live.lock().await.keys().copied().collect();
        for id in ids {
            if let Err(err) = self.stop_sessions(&[id], true).await {
                tracing::warn!(%id, error = %err, "cannot stop agent");
            }
        }
    }
}

/// The reasoning effort the agent's config asks for; `None` is the model's default.
fn effort_of(agent: &Agent) -> Option<String> {
    agent
        .config
        .get("effort")
        .and_then(|v| v.as_str())
        .filter(|e| !e.is_empty())
        .map(str::to_owned)
}

/// What the agent is told about a switch, so it does not guess from replies by another model
/// earlier in the conversation.
fn switch_note(
    from_model: &Option<String>,
    from_effort: &Option<String>,
    model: &Option<String>,
    effort: &Option<String>,
) -> String {
    let name = |v: &Option<String>| v.clone().unwrap_or_else(|| "default".into());
    format!(
        "[CrossAgents] From this message on you run on model {} (was {}) with reasoning effort {} (was {}). Earlier replies in this conversation may come from the previous setting.",
        name(model),
        name(from_model),
        name(effort),
        name(from_effort),
    )
}

fn permission_of(agent: &Agent) -> PermissionPolicy {
    agent
        .config
        .get("permission")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default()
}

fn command_of(agent: &Agent) -> Option<Vec<String>> {
    agent
        .config
        .get("command")
        .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
        .filter(|c| !c.is_empty())
}

async fn publish(bus: &EventBus, kind: EventKind) {
    if let Err(err) = bus.publish(kind).await {
        tracing::error!(error = %err, "cannot publish event");
    }
}

/// Publishes what the session's inbox says now, for a session this forwarder owns: what
/// clients show as "busy"/"next" (docs/tasks/DELIVERY-AUDIT.md §8 P1-4).
async fn announce_inbox(bus: &EventBus, id: AgentId, live: &LiveMap, generation: u64) {
    let delivery = live
        .lock()
        .await
        .get(&id)
        .filter(|live| live.generation == generation)
        .map(|live| live.inbox.delivery());
    if let Some(delivery) = delivery {
        publish(bus, EventKind::AgentDeliveryChanged { id, delivery }).await;
    }
}

async fn set_status(bus: &EventBus, id: AgentId, to: AgentStatus) {
    let from = match bus.store().get_agent(&AgentKey::Id(id)).await {
        Ok(agent) => agent.status,
        Err(_) => return, // deleted meanwhile
    };
    if from == to {
        return;
    }
    if let Err(err) = bus.store().update_agent_status(id, to).await {
        tracing::warn!(%id, error = %err, "cannot update agent status");
        return;
    }
    publish(bus, EventKind::AgentStatusChanged { id, from, to }).await;
}

/// Error phrases that specifically indicate a model is unavailable, not a temporary failure.
fn unavailable_model_error(error: &str) -> bool {
    const PHRASES: &[&str] = &[
        "service info not found",
        "model not found",
        "model does not exist",
        "model is not available",
        "model is unavailable",
        "invalid model",
        "unknown model",
        "unsupported model",
    ];
    let lower = error.to_ascii_lowercase();
    if lower
        .split(|c: char| !c.is_ascii_digit())
        .any(|n| n == "429")
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        // An incompatible `--effort` flag (e.g. `agy`: `--model X conflicts with --effort=Y`)
        // is a bad flag combination, not an unavailable model.
        || lower.contains("conflicts with --effort")
        || lower.contains("--effort is not supported")
        || lower.contains("invalid --effort")
        || (lower.contains(" has no ") && lower.contains(" effort"))
    {
        return false;
    }
    PHRASES.iter().any(|phrase| lower.contains(phrase))
}

#[cfg(test)]
pub(crate) async fn test_turn_result(bus: &EventBus, agent: &Agent, success: bool) {
    let target = SessionModel::new(agent, None, true);
    let reason = if success {
        StopReason::EndTurn
    } else {
        StopReason::Error
    };
    learn_model_result(bus, Some(&target), reason, Some("unsupported model")).await;
}

async fn learn_model_result(
    bus: &EventBus,
    target: Option<&SessionModel>,
    reason: StopReason,
    error: Option<&str>,
) {
    // Remote nodes own discovery and rejection state. A legacy node does
    // not provide a scoped ledger, so never project its results locally.
    let Some(target) = target.filter(|t| !t.remote) else {
        return;
    };
    let Some(model) = target.id.as_deref().filter(|m| !m.is_empty()) else {
        return;
    };
    let account = target.login.as_deref().unwrap_or("");
    let result = if reason == StopReason::EndTurn {
        bus.store()
            .clear_unavailable_model(&target.plugin, account, model)
            .await
    } else if reason == StopReason::Error && error.is_some_and(unavailable_model_error) {
        bus.store()
            .record_unavailable_model(&target.plugin, account, model, error.unwrap())
            .await
    } else {
        return;
    };
    if let Err(err) = result {
        tracing::warn!(error = %err, "cannot update model availability");
    }
}

/// Turns session events and turn control into published events, coalescing output text.
#[allow(clippy::too_many_arguments)]
async fn forward_events(
    bus: Arc<EventBus>,
    id: AgentId,
    mut events: mpsc::UnboundedReceiver<SessionEvent>,
    mut control: mpsc::UnboundedReceiver<Control>,
    unit: Arc<AgentUnit>,
    mut running: Option<MessageId>,
    mut turn_model: Option<SessionModel>,
    live: LiveMap,
    generation: u64,
    mut rules: StreamRules,
    notices: Arc<NoticeState>,
    mut witness: Option<crate::cli_runs::Witness>,
) {
    let mut out = Coalescer::default();
    let mut tick = tokio::time::interval(FLUSH_INTERVAL);
    let mut events_open = true;
    let mut turn_error: Option<String> = None;
    loop {
        tokio::select! {
            // Not while a control waits: the prompt of a turn being announced may already
            // be out, and its output must be read after the announcement, not before.
            event = events.recv(), if events_open && control.is_empty() => match event {
                Some(event) => {
                    let _exit_gate=if matches!(event.kind,SessionEventKind::Exited{..}){Some(notices.gate(id).await)}else{None};
                    let _callback=unit.callbacks.lock().await;
                    if live.lock().await.get(&id).is_some_and(|l|l.generation!=generation){return;}
                    if let Some(witness) = witness.as_mut() { witness.observe(&event); }
                    if let SessionEventKind::Error { message } | SessionEventKind::Exited { message, .. } = &event.kind && unavailable_model_error(message) { turn_error = Some(message.clone()); }
                    let reason = if matches!(&event.kind, SessionEventKind::Exited { cause: Some(crossagents_core::ExitCause::Killed), .. }) { StopReason::Cancelled } else { StopReason::Error };
                    if handle_session_event(&bus, id, event, &mut out, &live, generation, running.is_some(), &mut rules, &notices).await {
                        if let Some(message_id) = running.take() {
                            learn_model_result(&bus, turn_model.take().as_ref(), reason, turn_error.as_deref()).await;
                            publish(&bus, EventKind::AgentTurnCompleted { id, message_id, stop_reason: reason }).await;
                        }
                        return;
                    }
                }
                None => events_open = false,
            },
            ctl = control.recv() => {
                if live.lock().await.get(&id).is_some_and(|l| l.generation != generation) {return;}
                // Everything the session emitted before this point is already queued. Not
                // so for a turn being announced: its prompt is out already, so what waits
                // here may be its own output, and reading it now would file it under the
                // turn before.
                if !matches!(ctl, Some(Control::TurnStarted(..))) {
                    while let Ok(event) = events.try_recv() {
                        let _exit_gate=if matches!(event.kind,SessionEventKind::Exited{..}){Some(notices.gate(id).await)}else{None};
                        let _callback=unit.callbacks.lock().await;
                        if live.lock().await.get(&id).is_some_and(|l|l.generation!=generation){return;}
                        if let Some(witness) = witness.as_mut() { witness.observe(&event); }
                        if let SessionEventKind::Error { message } | SessionEventKind::Exited { message, .. } = &event.kind && unavailable_model_error(message) { turn_error = Some(message.clone()); }
                        let reason = if matches!(&event.kind, SessionEventKind::Exited { cause: Some(crossagents_core::ExitCause::Killed), .. }) { StopReason::Cancelled } else { StopReason::Error };
                        if handle_session_event(&bus, id, event, &mut out, &live, generation, running.is_some(), &mut rules, &notices).await {
                            if let Some(message_id) = running.take() {
                                learn_model_result(&bus, turn_model.take().as_ref(), reason, turn_error.as_deref()).await;
                                publish(&bus, EventKind::AgentTurnCompleted { id, message_id, stop_reason: reason }).await;
                            }
                            return;
                        }
                    }
                }
                let _callback=unit.callbacks.lock().await;
                if live.lock().await.get(&id).is_some_and(|l|l.generation!=generation){return;}
                out.flush(&bus, id).await;
                match ctl {
                    Some(Control::TurnStarted(message_id, commit)) => {
                        let Some(session) = live.lock().await.get(&id).filter(|l| l.generation == generation).cloned() else { return };
                        let mut model = session.model.lock().await;
                        if let Err(e) = bus.publish(EventKind::AgentTurnStarted { id, message_id }).await {
                            let _ = commit.send(Err(format!("dispatch rejected before execution: {e}")));
                            continue;
                        }
                        turn_model = Some(model.start_turn(message_id));
                        running = Some(message_id);
                        let _ = commit.send(Ok(()));
                        drop(model);
                        rules.turn_started();
                        set_status(&bus, id, AgentStatus::Running).await;

                        announce_inbox(&bus, id, &live, generation).await;
                    }
                    Some(Control::Compacted) => rules.compacted(),
                    Some(Control::TurnFinished(message_id, result, diff, done)) => {
                        if running == Some(message_id) {
                            running = None;
                        }
                        rules.turn_finished();
                        let stop_reason = match result {
                            Ok(reason) => reason,
                            Err(message) => {
                                if unavailable_model_error(&message) { turn_error = Some(message.clone()); }
                                publish(&bus, EventKind::AgentError { id, message }).await;
                                StopReason::Error
                            }
                        };
                        learn_model_result(&bus, turn_model.take().as_ref(), stop_reason, turn_error.as_deref()).await;
                        turn_error = None;
                        // Read-only turns have nothing to show.
                        if let Some(diff) = diff.filter(|d| !d.is_empty()) {
                            publish(
                                &bus,
                                EventKind::AgentTurnDiff {
                                    id,
                                    diff,
                                    message_id: Some(message_id),
                                    source: Some(DiffSource::Hub),
                                },
                            )
                            .await;
                        }
                        publish(
                            &bus,
                            EventKind::AgentTurnCompleted {
                                id,
                                message_id,
                                stop_reason,
                            },
                        )
                        .await;
                        // Only a session that is still ours and has nothing queued is idle;
                        // a stopped one keeps its status.
                        let idle = live
                            .lock()
                            .await
                            .get(&id)
                            .filter(|l| l.generation == generation)
                            .map(|l| l.inbox.is_idle());
                        if idle == Some(true) {
                            set_status(&bus, id, AgentStatus::Idle).await;
                        }
                        announce_inbox(&bus, id, &live, generation).await;
                        // The next turn may start now (see `Control`).
                        let _ = done.send(());
                    }
                    Some(Control::Stopped) | None => {
                        if let Some(message_id) = running.take() {
                            publish(&bus, EventKind::AgentTurnCompleted { id, message_id, stop_reason: StopReason::Cancelled }).await;
                        }
                        return;
                    }
                    Some(Control::Detached) => return,
                }
            },
            _ = tick.tick() => {
                let _callback=unit.callbacks.lock().await;
                if live.lock().await.get(&id).is_some_and(|l| l.generation == generation) {out.flush(&bus,id).await}
            },
        }
    }
}

/// Returns `true` when the session is gone and forwarding should end.
async fn handle_session_event(
    bus: &Arc<EventBus>,
    id: AgentId,
    event: SessionEvent,
    out: &mut Coalescer,
    live: &LiveMap,
    generation: u64,
    turn_running: bool,
    rules: &mut StreamRules,
    notices: &NoticeState,
) -> bool {
    let Some(current) = live
        .lock()
        .await
        .get(&id)
        .filter(|l| l.generation == generation)
        .cloned()
    else {
        return false;
    };
    let SessionEvent { kind: event, .. } = event;
    match event {
        SessionEventKind::Output { stream, text } => {
            let injections = rules.on_output(&text);
            out.push(bus, id, Stream::Output(stream), text).await;
            if !injections.is_empty() {
                // The output that matched goes out before the rule that answers it.
                out.flush(bus, id).await;
                // Handing the rule in may wait on the driver (a steer is a request, and an
                // interrupt is not always instant), so it runs beside the pump: output keeps
                // flowing while it does (docs/TODO.md §二十五「4 的尾巴」).
                tokio::spawn(inject(
                    bus.clone(),
                    id,
                    live.clone(),
                    generation,
                    injections,
                ));
            }
            return false;
        }
        SessionEventKind::ToolOutput { tool_call_id, text } => {
            out.push(bus, id, Stream::Tool(tool_call_id), text).await;
            return false;
        }
        _ => {}
    }
    out.flush(bus, id).await;
    // What a tool call says, for the stream rules: its name and kind, then its arguments.
    let tool_text = match &event {
        SessionEventKind::ToolCall { title, kind, .. } => {
            Some(format!("{} {title}", kind.as_deref().unwrap_or_default()))
        }
        SessionEventKind::ToolDetail { detail, .. } => Some(format!(
            "{} {}",
            detail.command.as_deref().unwrap_or_default(),
            detail.arguments.as_deref().unwrap_or_default()
        )),
        _ => None,
    };
    let kind = match event {
        SessionEventKind::Output { .. } | SessionEventKind::ToolOutput { .. } => unreachable!(),
        SessionEventKind::Started { session_id } => {
            EventKind::AgentSessionStarted { id, session_id }
        }
        SessionEventKind::ToolCall {
            tool_call_id,
            title,
            kind,
            status,
        } => EventKind::AgentToolCall {
            id,
            tool_call_id,
            title,
            kind,
            status,
        },
        SessionEventKind::ToolCallUpdated {
            tool_call_id,
            title,
            status,
        } => EventKind::AgentToolCallUpdated {
            id,
            tool_call_id,
            title,
            status,
        },
        SessionEventKind::ToolDetail {
            tool_call_id,
            mut detail,
        } => {
            detail.output = detail.output.map(|o| tail(o, DETAIL_OUTPUT_LIMIT));
            EventKind::AgentToolDetail {
                id,
                tool_call_id,
                detail,
            }
        }
        SessionEventKind::Usage {
            used,
            size,
            cost_usd,
            tokens,
        } => EventKind::AgentUsage {
            id,
            used,
            size,
            cost_usd,
            tokens,
        },
        SessionEventKind::TurnDiff { diff, .. } => EventKind::AgentTurnDiff {
            id,
            diff,
            message_id: None,
            source: None,
        },
        SessionEventKind::RateLimits { limits } => EventKind::AgentRateLimits { id, limits },
        SessionEventKind::ContextBreakdown { parts } => EventKind::AgentContext { id, parts },
        SessionEventKind::PermissionRequested { request, decision } => EventKind::AgentPermission {
            id,
            kind: request.kind,
            title: request.title,
            decision,
        },
        SessionEventKind::Warning { message } => EventKind::AgentWarning { id, message },
        SessionEventKind::Error { message } => EventKind::AgentError { id, message },
        SessionEventKind::SteerRead { message_id } => EventKind::AgentSteerRead { id, message_id },
        SessionEventKind::PromptViaFile => EventKind::AgentPromptViaFile { id },
        // The agent compacted its own context: what the rules said is no longer in it, so
        // they may be sent again (docs/tasks/STREAM-RULES.md).
        SessionEventKind::Compacted => {
            rules.compacted();
            return false;
        }
        // This is the driver's acknowledgement, distinct from the hub's
        // durable dispatch commit. No lock needs to span a long turn.
        SessionEventKind::TurnStarted { turn_id } => {
            if turn_running {
                current.inbox.dispatching.store(false, Ordering::Release);
                let running = *current.inbox.running.lock().unwrap();
                if let (Some(message), Some(native)) = (running, turn_id) {
                    current.remember_codex_turn(message, native).await;
                }
            }
            return false;
        }
        SessionEventKind::TurnCompleted { .. } => {
            if let Some(path) = &current.codex_turn_file {
                // Best effort. A left-over record cannot match the next message.
                let _ = tokio::fs::remove_file(path).await;
            }
            return false;
        }
        SessionEventKind::Exited {
            message,
            cause,
            code,
        } => {
            // The process died on its own: forget the session if it is still ours, and take
            // back what was waiting for it (it would never run).
            let mut map = live.lock().await;
            let gone = match map.get(&id) {
                Some(l) if l.generation == generation => map.remove(&id),
                _ => None,
            };
            drop(map);
            if gone.is_none() {
                return true;
            }
            if let Some(gone) = gone {
                // An idle node restart is a normal stop. Do not turn every
                // resumable conversation red when the desktop updates.
                if !turn_running
                    && cause == Some(crossagents_core::ExitCause::Lost)
                    && gone.session.is_invalidated()
                    && gone.inbox.is_idle()
                {
                    set_status(bus, id, AgentStatus::Stopped).await;
                    return true;
                }
                let waiting: Vec<MessageId> = gone
                    .inbox
                    .waiting
                    .lock()
                    .unwrap()
                    .drain(..)
                    .map(|(m, _)| m)
                    .collect();
                for message_id in waiting {
                    notices.clear_digest_if(id, message_id);
                    // A person's message carries notices without being the digest. The
                    // process is gone, so the turn will not finish and release them.
                    if let Err(err) = bus.store().settle_carried_notices(message_id, false).await {
                        tracing::warn!(%message_id, error = %err, "cannot release notices a waiting message carried");
                    }
                    publish(bus, EventKind::AgentInputWithdrawn { id, message_id }).await;
                }
            }
            publish(
                bus,
                EventKind::AgentExited {
                    id,
                    cause,
                    code,
                    message: message.clone(),
                },
            )
            .await;
            publish(bus, EventKind::AgentError { id, message }).await;
            set_status(bus, id, AgentStatus::Error).await;
            return true;
        }
    };
    publish(bus, kind).await;
    if let Some(text) = tool_text {
        let injections = rules.on_tool(&text);
        if !injections.is_empty() {
            tokio::spawn(inject(
                bus.clone(),
                id,
                live.clone(),
                generation,
                injections,
            ));
        }
    }
    false
}

/// Sends stream rules into the session's running turn: steered when the driver can take
/// them in; otherwise the turn is interrupted and the rules run next, ahead of what waits.
/// Only the session that matched is served; a session already replaced gets nothing.
///
/// Runs as its own task: the driver's steer and interrupt are calls that can take seconds
/// (an ACP interrupt may wait on the agent's process), and the event pump must not wait for
/// them.
async fn inject(
    bus: Arc<EventBus>,
    id: AgentId,
    live: LiveMap,
    generation: u64,
    injections: Vec<Injection>,
) {
    if injections.is_empty() {
        return;
    }
    let sessions = live;
    let Some(live) = sessions
        .lock()
        .await
        .get(&id)
        .filter(|l| l.generation == generation)
        .cloned()
    else {
        return;
    };
    if live.inbox.is_closed() {
        return;
    }
    let mut queued = Vec::new();
    for injection in injections {
        let message_id = MessageId::new();
        if live.steer && live.inbox.is_running() {
            let prompt = Prompt {
                text: injection.text.clone(),
                attachments: Vec::new(),
            };
            let result = live.session.steer(message_id, &prompt).await;
            if !sessions
                .lock()
                .await
                .get(&id)
                .is_some_and(|l| l.generation == generation)
            {
                return;
            }
            if matches!(result, Err(CoreError::OutcomeUnknown(_))) {
                continue;
            }
            if result.is_ok() {
                tracing::debug!(rule = %injection.rule, "stream rule steered into the turn");
                publish(
                    &bus,
                    EventKind::AgentSteered {
                        id,
                        message_id,
                        text: injection.text,
                        // A stream rule is the hub's own text; it is counted as a notice.
                        from: Some(MessageSource::Notice),
                        attachments: Vec::new(),
                    },
                )
                .await;
                continue;
            }
        }
        queued.push(injection);
    }
    if queued.is_empty() {
        return;
    }
    // The driver cannot take them into the turn: interrupt it, and run the rules next.
    let text = queued
        .iter()
        .map(|injection| injection.text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let message_id = MessageId::new();
    if live.inbox.is_running() {
        let _ = live.session.interrupt().await;
    }
    let _admit = live.inbox.admit.lock().await;
    if !sessions
        .lock()
        .await
        .get(&id)
        .is_some_and(|l| l.generation == generation)
    {
        return;
    }
    tracing::debug!(
        rules = queued.len(),
        "stream rules interrupt the turn and run next"
    );
    if let Err(err) = bus
        .publish(EventKind::AgentInput {
            id,
            message_id,
            text: text.clone(),
            queued: true,
            from: Some(MessageSource::Notice),
            reply_to: None,
            thread: None,
            reply_excerpt: None,
            attachments: Vec::new(),
            session_refs: Vec::new(),
            notices: Vec::new(),
            queued_reason: Some(QueuedReason::TurnRunning),
        })
        .await
    {
        tracing::warn!(%err,"cannot queue stream rule");
        return;
    }
    live.inbox.push(
        (
            message_id,
            Prompt {
                text,
                attachments: Vec::new(),
            },
        ),
        true,
    );
    // What waits changed: say the new state with it.
    publish(
        &bus,
        EventKind::AgentDeliveryChanged {
            id,
            delivery: live.inbox.delivery(),
        },
    )
    .await;
}

/// The first line of what was said (skipping the `Message from …:` header `agent_send`
/// adds), at most 80 characters.
fn excerpt(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !(l.starts_with("Message from ") && l.ends_with(':')))
        .unwrap_or_default()
        .trim();
    let mut out: String = line.chars().take(80).collect();
    if out.len() < line.len() {
        out.push('…');
    }
    out
}

/// Live output of one tool call kept in the event log; the rest is dropped (the call's
/// detail still carries the tail of it).
const TOOL_OUTPUT_LIMIT: usize = 64 * 1024;
/// Output kept in a tool call's detail.
const DETAIL_OUTPUT_LIMIT: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Stream {
    Output(OutputStream),
    Tool(String),
}

/// Joins streamed text into fewer events.
#[derive(Default)]
struct Coalescer {
    buffer: Option<(Stream, String)>,
    /// Bytes of live output published per tool call.
    tool_bytes: HashMap<String, usize>,
}

impl Coalescer {
    async fn push(&mut self, bus: &EventBus, id: AgentId, stream: Stream, text: String) {
        let text = match &stream {
            Stream::Tool(call) => {
                let used = self.tool_bytes.entry(call.clone()).or_default();
                let room = TOOL_OUTPUT_LIMIT.saturating_sub(*used);
                if room == 0 {
                    return;
                }
                let text = head(text, room);
                *used += text.len();
                text
            }
            Stream::Output(_) => text,
        };
        match &mut self.buffer {
            Some((current, buf)) if *current == stream => buf.push_str(&text),
            _ => {
                self.flush(bus, id).await;
                self.buffer = Some((stream, text));
            }
        }
    }

    async fn flush(&mut self, bus: &EventBus, id: AgentId) {
        let Some((stream, text)) = self.buffer.take() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        let kind = match stream {
            Stream::Output(stream) => EventKind::AgentOutput { id, stream, text },
            Stream::Tool(tool_call_id) => EventKind::AgentToolOutput {
                id,
                tool_call_id,
                text,
            },
        };
        publish(bus, kind).await;
    }
}

/// At most `limit` bytes from the start of `text`, cut at a character boundary.
fn head(mut text: String, limit: usize) -> String {
    if text.len() > limit {
        let mut end = limit;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

/// At most `limit` bytes from the end of `text`, marked when something was cut.
fn tail(text: String, limit: usize) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut start = text.len() - limit;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!(
        "…（前面省略 {start} 字节）
{}",
        &text[start..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossagents_core::DeliveryStore;

    fn queued(inbox: &Inbox) -> usize {
        inbox.waiting.lock().unwrap().len()
    }

    #[test]
    fn a_running_turn_keeps_the_queue_open_and_a_closed_one_hands_out_nothing() {
        let inbox = Inbox::default();
        inbox.push((MessageId::new(), Prompt::text("one")), false);
        assert!(
            inbox.pop_turn(true).is_some(),
            "the first message starts a turn"
        );
        assert!(
            !inbox.close_if_idle(),
            "a running turn keeps the queue open"
        );
        assert!(!inbox.is_closed());
        inbox.finish_turn();
        inbox.push((MessageId::new(), Prompt::text("two")), false);
        assert!(inbox.close_if_idle(), "idle again: the queue closes");
        assert!(inbox.is_closed());
        assert!(
            inbox.pop_turn(true).is_none(),
            "a closed queue starts no turn, so the message is not taken by the old session"
        );
        assert_eq!(
            queued(&inbox),
            1,
            "what waits stays for the session that takes it over"
        );
    }

    #[test]
    fn a_fresh_queue_takes_over_messages_without_reopening_the_old_queue() {
        let old = Inbox::default();
        let new = Inbox::default();
        old.push((MessageId::new(), Prompt::text("waiting")), false);
        assert!(old.close_if_idle());
        new.take_from(&old);
        assert_eq!(queued(&new), 1);
        assert_eq!(queued(&old), 0);
        assert!(old.is_closed());
        assert!(
            new.pop_turn(true).is_some(),
            "the new session starts with the carried message"
        );
    }

    const INCIDENT: &str = "400 model [deepseek-v4.1-flash-sg] service info not found (01a1b1fcef287ba683c3c502e76f1bb3/29fac42c-1b53-4461-8bab-4f8b3c92723f)\nCurrently supported models for your account:\n  - hy4free\n  - hy4std\n  - hy3\n  - hy3-x\n  - deepseek-v4.1-flash\n  - glm-5.3\n  - glm-5.3-flash\n  - glm-5.2\n  - space-bunny\n  - minimax-m3.1-flash\n  - minimax-m2.7\n  - kimi-k3.1-pro\n  - kimi-k3-1\n  - kimi-k2.8-preview\n  - deepseek-v4-pro\n  - step-5-preview\n  - mimo-v2.6-pro\nPlease use --model <model_id> to specify a valid model.";

    #[test]
    fn unavailable_errors_are_distinct_from_rate_limits() {
        for error in [
            INCIDENT,
            "MODEL NOT FOUND",
            "invalid model",
            "unknown model",
            "unsupported model",
        ] {
            assert!(unavailable_model_error(error), "{error}");
        }
        for error in [
            "429 rate limit: model not found",
            "too many requests",
            "500 internal error",
            r#"invalid model selection (--model "gemini-4-neon-xhigh" --effort "medium"): --model gemini-4-neon-xhigh conflicts with --effort=medium"#,
            r#"invalid model selection (--model "gemini-4-neon" --effort "max"): gemini-4-neon has no "max" effort (available: low, medium, high, xhigh)"#,
            r#"invalid model selection (--model "auto" --effort "medium"): --effort is not supported for model "auto""#,
            r#"invalid model selection (--model "gemini-4-neon" --effort "bogus"): invalid --effort "bogus" (valid: low, medium, high, xhigh, max)"#,
        ] {
            assert!(!unavailable_model_error(error), "{error}");
        }
    }

    #[tokio::test]
    async fn learned_failure_refuses_until_a_successful_turn() {
        let store = Arc::new(
            crossagents_store_sqlite::SqliteStore::open_in_memory()
                .await
                .unwrap(),
        );
        let bus = EventBus::new(store.clone());
        let agent: Agent = serde_json::from_value(serde_json::json!({
            "id": AgentId::new(), "name": "Hazel", "plugin": "codebuddy", "driver": null,
            "model": "deepseek-v4.1-flash-sg", "role": "worker", "cwd": ".", "config": {"account": "site"},
            "status": "idle", "created_at": chrono::Utc::now()
        })).unwrap();
        let model = SessionModel::new(&agent, None, true);
        learn_model_result(&bus, Some(&model), StopReason::Error, Some(INCIDENT)).await;
        let reason = crossagents_orchestrator::approval::unusable_for(store.as_ref(), &agent, None)
            .await
            .unwrap()
            .unwrap();
        assert!(reason.contains("service info not found"));
        learn_model_result(&bus, Some(&model), StopReason::EndTurn, None).await;
        assert!(
            crossagents_orchestrator::approval::unusable_for(store.as_ref(), &agent, None)
                .await
                .unwrap()
                .is_none()
        );
    }

    fn delivery(id: MessageId) -> Delivery {
        Delivery::new(id, false, None)
    }

    /// Past the cap the oldest kept delivery goes, the newest stays, and a repeat of an id
    /// still inside the window is still answered with its delivery.
    #[test]
    fn client_history_drops_the_oldest_and_keeps_repeats() {
        let mut log = ClientLog::default();
        let agent = AgentId::new();
        let ids: Vec<MessageId> = (0..CLIENT_HISTORY + 8).map(|_| MessageId::new()).collect();
        for id in &ids {
            log.settle(agent, *id, Settled::Delivery(&delivery(*id)));
        }
        assert!(log.get(agent, ids[0]).is_none(), "the oldest went");
        assert!(log.get(agent, ids[7]).is_none(), "up to the excess went");
        assert!(log.get(agent, ids[8]).is_some(), "the window starts here");
        assert!(
            matches!(log.get(agent, ids[CLIENT_HISTORY + 7]), Some(ClientEntry::Done(d)) if d.message_id == ids[CLIENT_HISTORY + 7]),
            "the newest is kept"
        );
        // A pending send is not dropped, even while finished ones overflow.
        let pending = MessageId::new();
        log.pending(agent, pending, tokio::sync::watch::channel(()).1);
        for _ in 0..8 {
            let id = MessageId::new();
            log.settle(agent, id, Settled::Delivery(&delivery(id)));
        }
        assert!(matches!(
            log.get(agent, pending),
            Some(ClientEntry::Pending(_))
        ));
        // Another agent's history is untouched.
        let other = AgentId::new();
        log.settle(other, ids[0], Settled::Delivery(&delivery(ids[0])));
        assert!(log.get(other, ids[0]).is_some());
        // Forgetting an agent clears just its records.
        log.forget(agent);
        assert!(log.get(agent, pending).is_none());
        assert!(log.get(other, ids[0]).is_some());
    }

    /// A send whose write timed out is remembered as "may have arrived": a repeat must answer
    /// with that, not start over (docs/TODO.md §二十五「2 的尾巴」).
    #[test]
    fn a_timed_out_send_is_answered_unknown_on_a_repeat() {
        let mut log = ClientLog::default();
        let agent = AgentId::new();
        let client = MessageId::new();
        let sent = MessageId::new();
        log.settle(agent, client, Settled::Unknown(sent));
        assert!(
            matches!(log.get(agent, client), Some(ClientEntry::Unknown(id)) if *id == sent),
            "a repeat must not write the message again"
        );
        // A refused send frees the id, so the same one can try again.
        let retried = MessageId::new();
        log.settle(agent, retried, Settled::Nothing);
        assert!(log.get(agent, retried).is_none());
    }

    fn sample(class: NoticeClass, topic: &str, line: &str, secs: i64) -> PendingNotice {
        let at = Utc::now() + ChronoDuration::seconds(secs);
        PendingNotice {
            agent: AgentId::new(),
            topic: topic.into(),
            line: line.into(),
            class,
            first_at: at,
            updated_at: at,
            carried_by: None,
            wake_tries: 0,
        }
    }

    #[test]
    fn a_wake_lists_actions_before_silent_changes() {
        let rows = vec![
            sample(NoticeClass::Silent, "s", "quiet", 1),
            sample(NoticeClass::Batch, "b", "batched", 2),
            sample(NoticeClass::RunDone, "r", "done", 3),
            sample(NoticeClass::Decide, "d", "choose", 4),
            sample(NoticeClass::Unblock, "u", "unblock", 5),
        ];
        let (text, lines) = compose_notices(&rows);
        let handle = text.find("To handle").unwrap();
        let since = text.find("Since last time").unwrap();
        assert!(handle < since, "{text}");
        assert!(text.find("[unblock]").unwrap() < text.find("[decide]").unwrap());
        assert!(text.find("[decide]").unwrap() < text.find("[run_done]").unwrap());
        assert!(text.find("[run_done]").unwrap() < text.find("[batch]").unwrap());
        assert!(text.find("[batch]").unwrap() < text.find("[silent]").unwrap());
        assert_eq!(
            lines,
            vec![
                "unblock".to_owned(),
                "choose".to_owned(),
                "done".to_owned(),
                "batched".to_owned(),
                "quiet".to_owned(),
            ]
        );
    }

    fn external(name: &str) -> Agent {
        Agent {
            node: None,
            id: AgentId::new(),
            name: name.into(),
            name_source: NameSource::Chosen,
            plugin: EXTERNAL_PLUGIN.into(),
            driver: None,
            model: None,
            role: crossagents_core::Role::Worker,
            home: PathBuf::from("."),
            cwd: PathBuf::from("."),
            config: serde_json::json!({}),
            status: AgentStatus::Stopped,
            created_at: Utc::now(),
            profile: Default::default(),
            topic: None,
            archived_at: None,
        }
    }

    async fn harness(name: &str) -> (Arc<crossagents_store_sqlite::SqliteStore>, Runtime, Agent) {
        let store = Arc::new(
            crossagents_store_sqlite::SqliteStore::open_in_memory()
                .await
                .unwrap(),
        );
        let runtime = Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::default(),
        );
        let agent = external(name);
        store.insert_agent(&agent).await.unwrap();
        (store, runtime, agent)
    }

    fn notice_texts(events: &[crossagents_core::Event]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match &event.kind {
                EventKind::AgentInput {
                    from: Some(MessageSource::Notice),
                    text,
                    ..
                } => Some(text.clone()),
                _ => None,
            })
            .collect()
    }

    /// The text of the latest notice wake, including a revision of a message still waiting.
    fn latest_wake(events: &[crossagents_core::Event]) -> Option<String> {
        let mut current: Option<(MessageId, String)> = None;
        for event in events {
            match &event.kind {
                EventKind::AgentInput {
                    from: Some(MessageSource::Notice),
                    message_id,
                    text,
                    ..
                } => current = Some((*message_id, text.clone())),
                EventKind::AgentInputUpdated {
                    message_id, text, ..
                } if current.as_ref().is_some_and(|(id, _)| id == message_id) => {
                    current = Some((*message_id, text.clone()));
                }
                _ => {}
            }
        }
        current.map(|(_, text)| text)
    }

    async fn stamp(
        store: &crossagents_store_sqlite::SqliteStore,
        agent: AgentId,
        topic: &str,
        first_ago: i64,
        updated_ago: i64,
    ) {
        let now = Utc::now();
        crossagents_store_sqlite::sqlx::query(
            "UPDATE pending_notices SET first_at = ?1, updated_at = ?2 WHERE agent = ?3 AND topic = ?4",
        )
        .bind((now - ChronoDuration::seconds(first_ago)).to_rfc3339())
        .bind((now - ChronoDuration::seconds(updated_ago)).to_rfc3339())
        .bind(agent.to_string())
        .bind(topic)
        .execute(store.pool())
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn silent_is_kept_and_unblock_or_decide_wakes_at_once() {
        let (store, runtime, agent) = harness("ada").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "progress", "worker moved", NoticeClass::Silent)
            .await
            .unwrap();
        let events = store.events_since(0, 50).await.unwrap();
        assert!(notice_texts(&events).is_empty(), "silent started a turn");
        assert!(events.iter().any(|event| matches!(
            &event.kind,
            EventKind::NoticeRecorded { class: NoticeClass::Silent, line, .. } if line == "worker moved"
        )));
        assert_eq!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .len(),
            1
        );

        runtime
            .notify(&key, "need", "choose a route", NoticeClass::Decide)
            .await
            .unwrap();
        let events = store.events_since(0, 50).await.unwrap();
        let wakes = notice_texts(&events);
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        let wake = &wakes[0];
        let handle = wake.find("To handle").unwrap();
        let since = wake.find("Since last time").unwrap();
        assert!(handle < since, "{wake}");
        assert!(wake.contains("[decide] choose a route"), "{wake}");
        assert!(wake.contains("[silent] worker moved"), "{wake}");

        let (store, runtime, agent) = harness("bea").await;
        runtime
            .notify(
                &AgentKey::Id(agent.id),
                "down",
                "accepting opens the next task",
                NoticeClass::Unblock,
            )
            .await
            .unwrap();
        runtime
            .notify(
                &AgentKey::Id(agent.id),
                "end",
                "the run ended",
                NoticeClass::RunDone,
            )
            .await
            .unwrap();
        let events = store.events_since(0, 50).await.unwrap();
        assert_eq!(notice_texts(&events).len(), 1, "a second wake was queued");
        let wake = latest_wake(&events).unwrap();
        assert!(wake.contains("[unblock]"), "{wake}");
        assert!(wake.contains("[run_done]"), "{wake}");
        assert!(wake.find("[unblock]").unwrap() < wake.find("[run_done]").unwrap());
    }

    #[tokio::test]
    async fn a_persons_message_carries_pending_notices() {
        let (store, runtime, agent) = harness("cara").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "progress", "still going", NoticeClass::Silent)
            .await
            .unwrap();
        runtime
            .send(&key, "please stop".into(), MessageSource::Human)
            .await
            .unwrap();
        let events = store.events_since(0, 50).await.unwrap();
        assert!(
            notice_texts(&events).is_empty(),
            "the silent notice woke on its own"
        );
        let human = events.iter().find_map(|event| match &event.kind {
            EventKind::AgentInput {
                from: Some(MessageSource::Human),
                text,
                notices,
                ..
            } => Some((text.clone(), notices.clone())),
            _ => None,
        });
        let (text, notices) = human.expect("the person's message");
        assert_eq!(text, "please stop");
        assert!(
            notices.iter().any(|line| line.contains("still going")),
            "{notices:?}"
        );
        assert_eq!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .len(),
            1,
            "a person's message deleted the notice before the turn ended"
        );
        let taken = runtime.take_external(agent.id).await;
        assert_eq!(taken.len(), 1);
        assert!(taken[0].2.contains("please stop"));
        assert!(
            taken[0].2.contains("[silent] still going"),
            "{}",
            taken[0].2
        );
        assert!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn batch_merges_until_quiet_or_the_max_wait() {
        let (store, runtime, agent) = harness("dora").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "a", "first batch", NoticeClass::Batch)
            .await
            .unwrap();
        runtime
            .notify(&key, "b", "second batch", NoticeClass::Batch)
            .await
            .unwrap();
        runtime
            .notify(&key, "s", "aside", NoticeClass::Silent)
            .await
            .unwrap();
        runtime.poll_notice_wakes().await.unwrap();
        assert!(
            notice_texts(&store.events_since(0, 50).await.unwrap()).is_empty(),
            "a fresh batch woke immediately"
        );

        // Latest activity is recent, so the quiet interval has not elapsed, but the batch
        // started long enough ago that the maximum wait has.
        stamp(&store, agent.id, "a", 200, 10).await;
        stamp(&store, agent.id, "b", 190, 10).await;
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 50).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("[batch] first batch"), "{}", wakes[0]);
        assert!(wakes[0].contains("[batch] second batch"), "{}", wakes[0]);
        assert!(wakes[0].contains("[silent] aside"), "{}", wakes[0]);
        assert!(wakes[0].find("To handle").unwrap() < wakes[0].find("Since last time").unwrap());
    }

    #[tokio::test]
    async fn a_batch_waits_out_the_quiet_interval() {
        let (store, runtime, agent) = harness("eden").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "a", "only batch", NoticeClass::Batch)
            .await
            .unwrap();
        // Old enough that quiet would have elapsed, then a fresh update pushes it out,
        // while the original first_at is still inside the maximum wait.
        stamp(&store, agent.id, "a", 100, 10).await;
        runtime.poll_notice_wakes().await.unwrap();
        assert!(notice_texts(&store.events_since(0, 20).await.unwrap()).is_empty());
        stamp(&store, agent.id, "a", 100, 70).await;
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 20).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("only batch"));
    }

    #[tokio::test]
    async fn pending_notices_survive_a_restart() {
        let (store, runtime, agent) = harness("fay").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "s", "kept", NoticeClass::Silent)
            .await
            .unwrap();
        runtime
            .notify(&key, "b", "held", NoticeClass::Batch)
            .await
            .unwrap();
        drop(runtime);
        assert_eq!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .len(),
            2
        );
        stamp(&store, agent.id, "b", 80, 70).await;
        let runtime = Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::default(),
        );
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 50).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("[batch] held"), "{}", wakes[0]);
        assert!(wakes[0].contains("[silent] kept"), "{}", wakes[0]);
    }

    #[tokio::test]
    async fn the_same_topic_replaces_the_line_and_keeps_first_at() {
        let (store, runtime, agent) = harness("gia").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "task", "older", NoticeClass::Batch)
            .await
            .unwrap();
        let first = store.list_pending_notices(Some(agent.id)).await.unwrap()[0].first_at;
        runtime
            .notify(&key, "task", "newer", NoticeClass::Silent)
            .await
            .unwrap();
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].line, "newer");
        assert_eq!(rows[0].class, NoticeClass::Silent);
        assert_eq!(rows[0].first_at, first);
        runtime.poll_notice_wakes().await.unwrap();
        assert!(
            notice_texts(&store.events_since(0, 20).await.unwrap()).is_empty(),
            "replacing a batch with silent woke"
        );
    }

    #[tokio::test]
    async fn slow_notice_does_not_block_other_agents_or_polling() {
        let (store, runtime, slow) = harness("slow").await;
        let other = external("other");
        store.insert_agent(&other).await.unwrap();
        for agent in [&slow, &other] {
            runtime
                .notify(
                    &AgentKey::Id(agent.id),
                    "batch",
                    "waiting",
                    NoticeClass::Silent,
                )
                .await
                .unwrap();
        }
        let gate = runtime.notice_state.gate(slow.id).await;
        let runtime = Arc::new(runtime);
        let poll = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.poll_notice_wakes().await.unwrap() }
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            runtime
                .notify(&AgentKey::Id(other.id), "wake", "now", NoticeClass::Decide)
                .await
                .unwrap();
            assert_eq!(runtime.take_external(other.id).await.len(), 1);
        })
        .await
        .expect("other agent waited for the slow gate");
        assert!(!poll.is_finished());
        drop(gate);
        poll.await.unwrap();
        assert!(runtime.take_external(other.id).await.is_empty());
    }

    #[tokio::test]
    async fn one_agents_failed_delivery_does_not_block_another() {
        let (store, runtime, broken) = harness("broken").await;
        crossagents_store_sqlite::sqlx::query("UPDATE agents SET plugin = 'missing' WHERE id = ?1")
            .bind(broken.id.to_string())
            .execute(store.pool())
            .await
            .unwrap();
        let other = external("other");
        store.insert_agent(&other).await.unwrap();
        let now = Utc::now();
        for (agent, line) in [(broken.id, "broken notice"), (other.id, "other notice")] {
            store
                .upsert_pending_notice(&PendingNotice {
                    agent,
                    topic: "need".into(),
                    line: line.into(),
                    class: NoticeClass::Decide,
                    first_at: now,
                    updated_at: now,
                    carried_by: None,
                    wake_tries: 0,
                })
                .await
                .unwrap();
        }
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 50).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("other notice"), "{}", wakes[0]);
        assert!(!wakes.iter().any(|wake| wake.contains("broken notice")));
        let broken_rows = store.list_pending_notices(Some(broken.id)).await.unwrap();
        assert_eq!(broken_rows.len(), 1);
        assert_eq!(broken_rows[0].wake_tries, 1);
        assert!(broken_rows[0].carried_by.is_none());
    }

    #[tokio::test]
    async fn an_archived_agent_is_not_delivered_and_keeps_the_row() {
        let (store, runtime, agent) = harness("lea").await;
        crossagents_store_sqlite::sqlx::query("UPDATE agents SET archived_at = ?1 WHERE id = ?2")
            .bind(Utc::now().to_rfc3339())
            .bind(agent.id.to_string())
            .execute(store.pool())
            .await
            .unwrap();
        runtime
            .notify(&AgentKey::Id(agent.id), "need", "kept", NoticeClass::Decide)
            .await
            .unwrap();
        runtime.poll_notice_wakes().await.unwrap();
        assert!(
            notice_texts(&store.events_since(0, 20).await.unwrap()).is_empty(),
            "an archived agent was woken"
        );
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].line, "kept");
        assert!(rows[0].carried_by.is_none());
        assert_eq!(rows[0].wake_tries, 0);
    }

    #[tokio::test]
    async fn a_failed_or_interrupted_wake_is_retried_once() {
        let (store, runtime, agent) = harness("ida").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "need", "choose", NoticeClass::Decide)
            .await
            .unwrap();
        let first = runtime.notice_state.digest_message(agent.id).unwrap();
        {
            let mut queues = runtime.external.lock().await;
            queues
                .get_mut(&agent.id)
                .unwrap()
                .retain(|(id, _, _)| *id != first);
        }
        runtime
            .notice_state
            .settle(store.as_ref(), agent.id, first, false)
            .await;
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].wake_tries, 1);
        assert!(rows[0].carried_by.is_none());
        runtime.poll_notice_wakes().await.unwrap();
        assert_eq!(
            notice_texts(&store.events_since(0, 20).await.unwrap()).len(),
            2
        );
        let second = runtime.notice_state.digest_message(agent.id).unwrap();
        {
            let mut queues = runtime.external.lock().await;
            queues
                .get_mut(&agent.id)
                .unwrap()
                .retain(|(id, _, _)| *id != second);
        }
        runtime
            .notice_state
            .settle(store.as_ref(), agent.id, second, false)
            .await;
        runtime.poll_notice_wakes().await.unwrap();
        assert_eq!(
            notice_texts(&store.events_since(0, 20).await.unwrap()).len(),
            2,
            "a third automatic wake was queued"
        );
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows[0].wake_tries, 2);
        runtime
            .notify(&key, "other", "fresh", NoticeClass::Decide)
            .await
            .unwrap();
        let wake = latest_wake(&store.events_since(0, 30).await.unwrap()).unwrap();
        assert!(wake.contains("[decide] choose"), "{wake}");
        assert!(wake.contains("[decide] fresh"), "{wake}");
    }

    #[tokio::test]
    async fn a_withdrawn_wake_is_queued_again() {
        let (store, runtime, agent) = harness("jules").await;
        runtime
            .notify(
                &AgentKey::Id(agent.id),
                "need",
                "still here",
                NoticeClass::Decide,
            )
            .await
            .unwrap();
        let first = runtime.notice_state.digest_message(agent.id).unwrap();
        {
            let mut queues = runtime.external.lock().await;
            queues.get_mut(&agent.id).unwrap().clear();
        }
        runtime.poll_notice_wakes().await.unwrap();
        let second = runtime.notice_state.digest_message(agent.id).unwrap();
        assert_ne!(first, second);
        let wakes = notice_texts(&store.events_since(0, 20).await.unwrap());
        assert_eq!(wakes.len(), 2, "{wakes:?}");
        assert!(wakes[1].contains("still here"), "{}", wakes[1]);
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].carried_by, Some(second));
        assert_eq!(rows[0].wake_tries, 1);
    }

    #[tokio::test]
    async fn notices_are_deleted_only_when_the_turn_is_handed_off() {
        let (store, runtime, agent) = harness("kea").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "need", "first", NoticeClass::Decide)
            .await
            .unwrap();
        let queued = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(queued.len(), 1);
        assert!(queued[0].carried_by.is_some());
        runtime.take_external(agent.id).await;
        assert!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .is_empty()
        );

        runtime
            .notify(&key, "need", "old", NoticeClass::Decide)
            .await
            .unwrap();
        let kept = store.list_pending_notices(Some(agent.id)).await.unwrap()[0].clone();
        store
            .upsert_pending_notice(&PendingNotice {
                line: "replaced".into(),
                updated_at: Utc::now(),
                carried_by: None,
                wake_tries: 0,
                ..kept
            })
            .await
            .unwrap();
        runtime.take_external(agent.id).await;
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(
            rows.len(),
            1,
            "the replacement was deleted with the old wake"
        );
        assert_eq!(rows[0].line, "replaced");
        assert!(rows[0].carried_by.is_none());
    }

    #[tokio::test]
    async fn deleting_an_agent_drops_its_pending_notices() {
        let (store, runtime, agent) = harness("moe").await;
        runtime
            .notify(
                &AgentKey::Id(agent.id),
                "progress",
                "kept until delete",
                NoticeClass::Silent,
            )
            .await
            .unwrap();
        store.delete_agent(agent.id).await.unwrap();
        assert!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .is_empty()
        );
    }

    /// A session whose first prompt does not return until `hold` is notified.
    struct HoldSession {
        entered: std::sync::atomic::AtomicBool,
        hold: tokio::sync::Notify,
    }

    #[async_trait]
    impl DriverSession for HoldSession {
        fn session_id(&self) -> &str {
            "held"
        }

        async fn prompt(&self, _text: &str) -> Result<crossagents_core::TurnOutcome, CoreError> {
            self.entered.store(true, Ordering::SeqCst);
            self.hold.notified().await;
            Ok(crossagents_core::TurnOutcome {
                stop_reason: StopReason::EndTurn,
                turn_id: None,
            })
        }

        async fn interrupt(&self) -> Result<(), CoreError> {
            Ok(())
        }

        async fn shutdown(&self) {}
    }

    /// An in-hub agent whose turn is blocked, so a later message stays waiting.
    async fn busy_agent(
        store: &crossagents_store_sqlite::SqliteStore,
        runtime: &Runtime,
        agent: &Agent,
    ) -> (mpsc::UnboundedSender<SessionEvent>, Arc<HoldSession>) {
        hold_prompt(store, runtime, agent, Prompt::text("busy")).await
    }

    async fn hold_prompt(
        store: &crossagents_store_sqlite::SqliteStore,
        runtime: &Runtime,
        agent: &Agent,
        prompt: Prompt,
    ) -> (mpsc::UnboundedSender<SessionEvent>, Arc<HoldSession>) {
        crossagents_store_sqlite::sqlx::query("UPDATE agents SET plugin = 'local' WHERE id = ?1")
            .bind(agent.id.to_string())
            .execute(store.pool())
            .await
            .unwrap();
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let session = Arc::new(HoldSession {
            entered: std::sync::atomic::AtomicBool::new(false),
            hold: tokio::sync::Notify::new(),
        });
        let generation = runtime.generation.fetch_add(1, Ordering::Relaxed);
        let inbox = runtime
            .install(
                agent.id,
                session.clone(),
                Channels {
                    events: events_rx,
                    control_tx,
                    control_rx,
                    generation,
                },
                None,
                None,
                crossagents_core::DriverKind::ACP_GENERIC,
                Capabilities {
                    attachments: Some(AttachmentSupport::ALL),
                    ..Default::default()
                },
                SessionModel::new(agent, None, true),
            )
            .await;
        inbox.push((MessageId::new(), prompt), false);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !session.entered.load(Ordering::SeqCst) {
            if tokio::time::Instant::now() > deadline {
                panic!("the turn did not start");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        (events_tx, session)
    }

    fn image_prompt(dir: &Path, id: AgentId) -> Prompt {
        let file = crate::attachments::store_file(
            dir,
            id,
            "test.png".into(),
            "image/png".into(),
            b"\x89PNG",
        )
        .unwrap();
        Prompt {
            text: "photo".into(),
            attachments: vec![file],
        }
    }

    #[test]
    fn incompatible_recovered_image_stays_in_place_with_its_attachment() {
        let dir = tempfile::tempdir().unwrap();
        let prompt = image_prompt(dir.path(), AgentId::new());
        let id = MessageId::new();
        let inbox = Inbox::default();
        inbox.push((id, prompt.clone()), false);
        assert!(inbox.pop_turn(false).is_none());
        assert!(inbox.is_waiting(id) && !inbox.is_running());
        let (delivered, original) = inbox.pop_turn(true).unwrap();
        assert_eq!(delivered, id);
        assert_eq!(original.attachments, prompt.attachments);
    }

    #[tokio::test]
    async fn a_retired_dispatcher_cannot_take_or_close_the_renewed_queue() {
        let (store, runtime, agent) = harness("renew-queue").await;
        let (_, session) = busy_agent(&store, &runtime, &agent).await;
        let old = runtime.live.lock().await[&agent.id].clone();
        // Pause the old loop just before dequeue while the first turn settles.
        let pause = old.inbox.image_steer.lock().await;
        let waiting = MessageId::new();
        old.inbox.push((waiting, Prompt::text("carry me")), false);
        session.hold.notify_one();
        tokio::time::timeout(Duration::from_secs(2), async {
            while old.inbox.is_running() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let key = AgentKey::Id(agent.id);
        assert!(runtime.renew(&key).await.unwrap());
        let (_, next) = busy_agent(&store, &runtime, &agent).await;
        let new = runtime.live.lock().await[&agent.id].clone();
        assert!(old.inbox.is_closed() && !old.inbox.has_waiting());
        assert_eq!(*new.inbox.running.lock().unwrap(), Some(waiting));
        drop(pause);
        drop(old);
        assert!(!new.inbox.is_closed());
        runtime.stop(&key).await.unwrap();
        next.hold.notify_one();
    }

    #[tokio::test]
    async fn image_dispatch_blocks_switch_only_until_driver_acknowledgement() {
        let (store, runtime, agent) = harness("image-dispatch").await;
        let key = AgentKey::Id(agent.id);
        let dir = tempfile::tempdir().unwrap();
        let prompt = image_prompt(dir.path(), agent.id);
        let (events, session) = hold_prompt(&store, &runtime, &agent, prompt).await;
        let switch = || runtime.set_model(&key, Some("next".into()), None);
        assert!(
            matches!(switch().await, Err(CoreError::Conflict(reason)) if reason.contains("投递"))
        );
        assert!(store.get_agent(&key).await.unwrap().model.is_none());
        events
            .send(SessionEventKind::TurnStarted { turn_id: None }.into())
            .unwrap();
        let live = runtime.live.lock().await[&agent.id].clone();
        tokio::time::timeout(Duration::from_secs(2), async {
            while live.inbox.dispatching.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
            assert_eq!(switch().await.unwrap().model.as_deref(), Some("next"));
        })
        .await
        .unwrap();
        assert!(live.inbox.is_running());
        session.hold.notify_one();
    }

    async fn person_carries_a_notice(
        store: &crossagents_store_sqlite::SqliteStore,
        runtime: &Runtime,
        agent: &Agent,
    ) -> MessageId {
        let now = Utc::now();
        store
            .upsert_pending_notice(&PendingNotice {
                agent: agent.id,
                topic: "need".into(),
                line: "choose".into(),
                class: NoticeClass::Decide,
                first_at: now,
                updated_at: now,
                carried_by: None,
                wake_tries: 0,
            })
            .await
            .unwrap();
        let delivery = runtime
            .send(
                &AgentKey::Id(agent.id),
                "please look".into(),
                MessageSource::Human,
            )
            .await
            .unwrap();
        assert!(delivery.queued, "the person's message started at once");
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].carried_by, Some(delivery.message_id));
        delivery.message_id
    }

    fn carried_is_free(rows: &[PendingNotice]) {
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].line, "choose");
        assert!(rows[0].carried_by.is_none());
        assert_eq!(rows[0].wake_tries, 1);
    }

    #[tokio::test]
    async fn stopping_releases_the_notices_of_waiting_messages() {
        let (store, runtime, agent) = harness("stop-waiting").await;
        let (_events, _session) = busy_agent(&store, &runtime, &agent).await;
        person_carries_a_notice(&store, &runtime, &agent).await;
        runtime.stop(&AgentKey::Id(agent.id)).await.unwrap();
        carried_is_free(&store.list_pending_notices(Some(agent.id)).await.unwrap());
    }

    #[tokio::test]
    async fn withdrawing_a_persons_message_releases_the_notices_it_carried() {
        let (store, runtime, agent) = harness("niel").await;
        let (_events, _session) = busy_agent(&store, &runtime, &agent).await;
        let message = person_carries_a_notice(&store, &runtime, &agent).await;
        runtime
            .withdraw(&AgentKey::Id(agent.id), message)
            .await
            .unwrap();
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        carried_is_free(&rows);
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 20).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("[decide] choose"), "{}", wakes[0]);
    }

    #[tokio::test]
    async fn a_session_exit_releases_notices_a_waiting_message_carried() {
        let (store, runtime, agent) = harness("orin").await;
        let (events, _session) = busy_agent(&store, &runtime, &agent).await;
        let message = person_carries_a_notice(&store, &runtime, &agent).await;
        events
            .send(
                SessionEventKind::Exited {
                    message: "gone".into(),
                    cause: None,
                    code: None,
                }
                .into(),
            )
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let withdrawn = store
                .events_since(0, 40)
                .await
                .unwrap()
                .iter()
                .any(|event| {
                    matches!(
                        &event.kind,
                        EventKind::AgentInputWithdrawn { message_id, .. } if *message_id == message
                    )
                });
            if withdrawn {
                break;
            }
            if tokio::time::Instant::now() > deadline {
                panic!("the exit did not take the waiting message back");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        carried_is_free(&rows);
        // The process is gone. A new session is what the next start would open, so the
        // poll can hand the wake over.
        let (_events, _again) = busy_agent(&store, &runtime, &agent).await;
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 40).await.unwrap());
        assert_eq!(wakes.len(), 1, "{wakes:?}");
        assert!(wakes[0].contains("[decide] choose"), "{}", wakes[0]);
    }

    #[tokio::test]
    async fn restart_preserves_promotion_priority_and_owner_queue() {
        let (store, runtime, agent) = harness("priority").await;
        let key = AgentKey::Id(agent.id);
        let (_events, _session) = busy_agent(&store, &runtime, &agent).await;
        let mut input = Envelope::new(MessageSource::Human, "first".into());
        input.session_context = Some("hidden".into());
        let first = runtime.send_envelope(&key, input).await.unwrap();
        let second = runtime
            .send_now(&key, "second".into(), MessageSource::Human)
            .await
            .unwrap();
        let third = runtime
            .send_now(&key, "third".into(), MessageSource::Human)
            .await
            .unwrap();
        runtime.promote(&key, first.message_id).await.unwrap();
        let fresh = Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::default(),
        );
        let work = fresh
            .unfinished(0)
            .await
            .unwrap()
            .remove(&agent.id)
            .unwrap();
        let (_events2, _session2) = busy_agent(&store, &fresh, &agent).await;
        fresh.requeue(agent.id, work.waiting).await.unwrap();
        let inbox = fresh.live.lock().await[&agent.id].inbox.clone();
        assert_eq!(inbox.queue_state().1, Some(QueuedReason::OwnerQueueAhead));
        let queue = inbox.waiting.lock().unwrap();
        assert_eq!(
            queue.iter().map(|m| m.0).collect::<Vec<_>>(),
            [first.message_id, third.message_id, second.message_id]
        );
        assert_eq!(queue[0].1.text, "first\n\nhidden");
    }

    #[tokio::test]
    async fn restart_keeps_private_context_notices_and_original_receipt() {
        let (store, runtime, agent) = harness("restart").await;
        let key = AgentKey::Id(agent.id);
        runtime
            .notify(&key, "topic", "pending work", NoticeClass::Decide)
            .await
            .unwrap();
        runtime
            .tell_later(agent.id, "name", "private rename".into())
            .await;
        let mut input = Envelope::new(MessageSource::Human, "visible".into());
        input.session_context = Some("private reference".into());
        let client = MessageId::new();
        let delivery = runtime
            .send_envelope_from(&key, input, Some(client))
            .await
            .unwrap();
        let expected = runtime.external.lock().await[&agent.id].clone();
        assert_eq!(expected.len(), 1);
        for hidden in ["private rename", "private reference", "pending work"] {
            assert!(expected[0].2.contains(hidden));
        }
        let public = serde_json::to_string(&store.events_since(0, 100).await.unwrap()).unwrap();
        assert!(!public.contains("private reference"));
        assert!(!public.contains("private rename"));
        drop(runtime);
        let runtime = Arc::new(Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::default(),
        ));
        assert_eq!(runtime.recover(Some(0)).await.unwrap().requeued, 1);
        runtime.poll_notice_wakes().await.unwrap();
        assert_eq!(runtime.take_external(agent.id).await, expected);
        assert!(
            store
                .list_pending_notices(Some(agent.id))
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store.waiting_prompt(delivery.message_id).await.unwrap(),
            (None, 0)
        );
        let retry = runtime
            .send_envelope_from(
                &key,
                Envelope::new(MessageSource::Human, "retry".into()),
                Some(client),
            )
            .await
            .unwrap();
        assert_eq!(retry, delivery);
        assert!(runtime.take_external(agent.id).await.is_empty());
        assert!(
            runtime.unfinished(0).await.unwrap()[&agent.id]
                .waiting
                .is_empty()
        );
    }

    #[tokio::test]
    async fn cancelled_client_claim_releases_waiters() {
        let (_store, runtime, agent) = harness("cancelled").await;
        let client = Some(MessageId::new());
        let owner = runtime.claim_client(agent.id, client).await.unwrap();
        let mut retry = Box::pin(runtime.claim_client(agent.id, client));
        assert!(futures::poll!(&mut retry).is_pending());
        drop(owner);
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), retry)
                .await
                .unwrap()
                .unwrap(),
            ClientClaim::First(Some(_))
        ));
    }

    #[tokio::test]
    async fn offline_recovery_keeps_one_withdrawable_copy() {
        let (store, runtime, agent) = harness("offline").await;
        let id = agent.id;
        let client = MessageId::new();
        let key = AgentKey::Id(id);
        let send = || Envelope::new(MessageSource::Human, "pending".into());
        let original = runtime
            .send_envelope_from(&key, send(), Some(client))
            .await
            .unwrap();
        crossagents_store_sqlite::sqlx::query(
            "UPDATE agents SET plugin='remote-test',node='mac' WHERE id=?",
        )
        .bind(id.to_string())
        .execute(store.pool())
        .await
        .unwrap();
        let agent = store.get_agent(&key).await.unwrap();
        let fresh = Arc::new(
            Runtime::new(Arc::new(EventBus::new(store)), PluginRegistry::default())
                .with_remote_nodes(Arc::new(crate::remote_nodes::RemoteNodes::new())),
        );
        let recovery = fresh.recover(Some(0)).await.unwrap();
        assert_eq!(
            (
                recovery.planned,
                recovery.waiting_for_node,
                recovery.requeued
            ),
            (1, 1, 0)
        );
        fresh.node_ready("mac").await;
        fresh.node_ready("mac").await;
        assert_eq!(
            fresh
                .send_envelope_from(&key, send(), Some(client))
                .await
                .unwrap(),
            original
        );
        assert_eq!(fresh.delivery_state(&agent).await.queued, 1);
        fresh.withdraw(&key, original.message_id).await.unwrap();
        assert_eq!(fresh.delivery_state(&agent).await.queued, 0);
        assert!(fresh.unfinished(0).await.unwrap()[&id].waiting.is_empty());
    }

    #[tokio::test]
    async fn aborted_request_after_commit_still_hands_off_exactly_once() {
        use crossagents_core::event::{Event, EventSink};
        struct Pause(tokio::sync::Notify, tokio::sync::Notify);
        #[async_trait]
        impl EventSink for Pause {
            async fn handle(&self, e: &Event) {
                if matches!(e.kind, EventKind::AgentInput { .. }) {
                    self.0.notify_one();
                    self.1.notified().await;
                }
            }
        }
        let (store, _, agent) = harness("abort_send").await;
        let sink = Arc::new(Pause(Default::default(), Default::default()));
        let runtime = Arc::new(Runtime::new(
            Arc::new(EventBus::new(store).with_sink(sink.clone())),
            PluginRegistry::default(),
        ));
        let client = MessageId::new();
        let id = agent.id;
        let task = runtime.clone();
        let send = tokio::spawn(async move {
            task.send_envelope_from(
                &AgentKey::Id(id),
                Envelope::new(MessageSource::Human, "original".into()),
                Some(client),
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(3), sink.0.notified())
            .await
            .unwrap();
        send.abort();
        sink.1.notify_one();
        let repeat = runtime
            .send_envelope_from(
                &AgentKey::Id(id),
                Envelope::new(MessageSource::Human, "retry".into()),
                Some(client),
            )
            .await
            .unwrap();
        let taken = runtime.take_external(id).await;
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].0, repeat.message_id);
        assert_eq!(taken[0].2, "original");
    }

    #[tokio::test]
    async fn failed_commit_blocks_actual_driver_and_survives_restart() {
        let (store, runtime, agent) = harness("dispatch_fault").await;
        let id = agent.id;
        let (_, session) = busy_agent(&store, &runtime, &agent).await;
        let mut events = runtime.bus.subscribe();
        crossagents_store_sqlite::sqlx::query("CREATE TRIGGER reject BEFORE INSERT ON events WHEN NEW.type='agent.turn_started' BEGIN SELECT RAISE(ABORT,'fault'); END").execute(store.pool()).await.unwrap();
        let msg = runtime
            .send_envelope(
                &AgentKey::Id(id),
                Envelope::new(MessageSource::Human, "blocked".into()),
            )
            .await
            .unwrap()
            .message_id;
        session.entered.store(false, Ordering::SeqCst);
        session.hold.notify_one();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let EventKind::AgentTurnCompleted {
                    message_id,
                    stop_reason,
                    ..
                } = events.recv().await.unwrap().kind
                    && message_id == msg
                {
                    assert_eq!(stop_reason, StopReason::Error);
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(!session.entered.load(Ordering::SeqCst));
        assert!(runtime.unfinished(0).await.unwrap()[&id].waiting.is_empty());
    }

    #[tokio::test]
    async fn old_generation_exit_cannot_poison_live_agent() {
        let (store, runtime, agent) = harness("old_exit").await;
        let (_, session) = busy_agent(&store, &runtime, &agent).await;
        let id = agent.id;
        let generation = runtime.live.lock().await[&id].generation;
        // TurnStarted acknowledges dispatch before persisting Running. Wait
        // for its callback to finish before comparing the stale exit’s effect.
        drop(runtime.unit(id).await.callbacks.lock().await);
        let before = store.get_agent(&AgentKey::Id(id)).await.unwrap().status;
        assert_eq!(before, AgentStatus::Running);
        assert!(
            !handle_session_event(
                &runtime.bus,
                id,
                SessionEvent::from(SessionEventKind::Exited {
                    cause: None,
                    code: None,
                    message: "stale".into()
                }),
                &mut Coalescer::default(),
                &runtime.live,
                generation + 1,
                false,
                &mut StreamRules::default(),
                &runtime.notice_state
            )
            .await
        );
        assert_eq!(
            store.get_agent(&AgentKey::Id(id)).await.unwrap().status,
            before
        );
        assert!(runtime.is_live(id).await);
        session.hold.notify_one();
    }

    #[tokio::test]
    async fn steer_intent_without_receipt_is_unknown_on_restart() {
        let (store, _, agent) = harness("steer_intent").await;
        let client = MessageId::new();
        let message = MessageId::new();
        store
            .reserve_steer(agent.id, message, Some(client))
            .await
            .unwrap();
        let runtime = Runtime::new(Arc::new(EventBus::new(store)), PluginRegistry::default());
        assert!(
            matches!(runtime.claim_client(agent.id,Some(client)).await.unwrap(),ClientClaim::RepeatUnknown(m) if m==message)
        );
    }

    #[tokio::test]
    async fn lifecycle_is_independent_and_deleted_units_are_released() {
        let (_, runtime, agent) = harness("units").await;
        let unit = runtime.unit(agent.id).await;
        let other = runtime.unit(AgentId::new()).await;
        let _held = unit.lifecycle.lock().await;
        assert!(other.lifecycle.try_lock().is_ok());
        assert!(runtime.unit(agent.id).await.lifecycle.try_lock().is_err());
        runtime.forget_agent(agent.id).await;
        assert!(!runtime.units.lock().await.contains_key(&agent.id));
    }

    #[tokio::test]
    async fn rejected_start_never_dispatches_and_terminal_alone_finishes() {
        let (store, runtime, agent) = harness("reject").await;
        let id = agent.id;
        let msg = runtime
            .send_envelope(
                &AgentKey::Id(id),
                Envelope::new(MessageSource::Human, "once".into()),
            )
            .await
            .unwrap()
            .message_id;
        crossagents_store_sqlite::sqlx::query("CREATE TRIGGER reject BEFORE INSERT ON events WHEN NEW.type='agent.turn_started' BEGIN SELECT RAISE(ABORT,'fault'); END").execute(store.pool()).await.unwrap();
        assert!(runtime.take_external(id).await.is_empty());
        assert_eq!(runtime.unfinished(0).await.unwrap()[&id].waiting.len(), 1);
        runtime
            .bus
            .publish(EventKind::AgentTurnCompleted {
                id,
                message_id: msg,
                stop_reason: StopReason::Error,
            })
            .await
            .unwrap();
        assert!(runtime.unfinished(0).await.unwrap()[&id].waiting.is_empty());
    }

    #[tokio::test]
    async fn all_concurrent_retries_share_one_delivery() {
        let (_, runtime, agent) = harness("retries").await;
        let runtime = Arc::new(runtime);
        let client = MessageId::new();
        let gate = runtime.notice_state.gate(agent.id).await;
        let mut sends = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let runtime = runtime.clone();
            sends.spawn(async move {
                runtime
                    .send_envelope_from(
                        &AgentKey::Id(agent.id),
                        Envelope::new(MessageSource::Human, "once".into()),
                        Some(client),
                    )
                    .await
                    .unwrap()
            });
        }
        tokio::task::yield_now().await;
        drop(gate);
        let deliveries = tokio::time::timeout(Duration::from_secs(3), sends.join_all())
            .await
            .unwrap();
        assert!(deliveries.iter().all(|d| d == &deliveries[0]));
        assert_eq!(runtime.take_external(agent.id).await.len(), 1);
    }

    #[tokio::test]
    async fn a_restart_retries_an_interrupted_turn_once_and_rebuilds_an_unstarted_wake() {
        let (store, runtime, queued) = harness("queued").await;
        runtime
            .notify(
                &AgentKey::Id(queued.id),
                "need",
                "once",
                NoticeClass::Decide,
            )
            .await
            .unwrap();
        let interrupted = external("interrupted");
        store.insert_agent(&interrupted).await.unwrap();
        let now = Utc::now();
        let stored = store
            .upsert_pending_notice(&PendingNotice {
                agent: interrupted.id,
                topic: "hand".into(),
                line: "in hand".into(),
                class: NoticeClass::Decide,
                first_at: now,
                updated_at: now,
                carried_by: None,
                wake_tries: 0,
            })
            .await
            .unwrap();
        let message = MessageId::new();
        store
            .mark_notices_carried(
                interrupted.id,
                &[("hand".into(), stored.updated_at)],
                message,
            )
            .await
            .unwrap();
        publish(
            &runtime.bus,
            EventKind::AgentTurnStarted {
                id: interrupted.id,
                message_id: message,
            },
        )
        .await;
        drop(runtime);
        let runtime = Arc::new(Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::default(),
        ));
        runtime.recover(Some(0)).await.unwrap();
        let queued_rows = store.list_pending_notices(Some(queued.id)).await.unwrap();
        assert_eq!(queued_rows.len(), 1);
        assert!(queued_rows[0].carried_by.is_none());
        assert_eq!(queued_rows[0].wake_tries, 0);
        let interrupted_rows = store
            .list_pending_notices(Some(interrupted.id))
            .await
            .unwrap();
        assert_eq!(interrupted_rows.len(), 1);
        assert_eq!(interrupted_rows[0].line, "in hand");
        assert!(interrupted_rows[0].carried_by.is_none());
        assert_eq!(interrupted_rows[0].wake_tries, 1);
        runtime.poll_notice_wakes().await.unwrap();
        runtime.poll_notice_wakes().await.unwrap();
        let wakes = notice_texts(&store.events_since(0, 40).await.unwrap());
        let once = wakes.iter().filter(|wake| wake.contains("once")).count();
        let handed = wakes.iter().filter(|wake| wake.contains("in hand")).count();
        assert_eq!(once, 2, "{wakes:?}");
        assert_eq!(handed, 1, "{wakes:?}");
    }

    #[tokio::test]
    async fn release_stranded_keeps_a_turn_this_hub_takes_over() {
        let (store, _runtime, agent) = harness("keep").await;
        let now = Utc::now();
        let kept = store
            .upsert_pending_notice(&PendingNotice {
                agent: agent.id,
                topic: "kept".into(),
                line: "still running".into(),
                class: NoticeClass::Decide,
                first_at: now,
                updated_at: now,
                carried_by: None,
                wake_tries: 0,
            })
            .await
            .unwrap();
        let dropped = store
            .upsert_pending_notice(&PendingNotice {
                agent: agent.id,
                topic: "dropped".into(),
                line: "left behind".into(),
                class: NoticeClass::Decide,
                first_at: now,
                updated_at: now,
                carried_by: None,
                wake_tries: 0,
            })
            .await
            .unwrap();
        let running = MessageId::new();
        store
            .mark_notices_carried(agent.id, &[("kept".into(), kept.updated_at)], running)
            .await
            .unwrap();
        store
            .mark_notices_carried(
                agent.id,
                &[("dropped".into(), dropped.updated_at)],
                MessageId::new(),
            )
            .await
            .unwrap();
        store.release_stranded_notices(&[running]).await.unwrap();
        let rows = store.list_pending_notices(Some(agent.id)).await.unwrap();
        let kept_row = rows.iter().find(|row| row.topic == "kept").unwrap();
        let dropped_row = rows.iter().find(|row| row.topic == "dropped").unwrap();
        assert_eq!(kept_row.line, "still running");
        assert_eq!(kept_row.carried_by, Some(running));
        assert_eq!(kept_row.wake_tries, 0);
        assert_eq!(dropped_row.line, "left behind");
        assert!(dropped_row.carried_by.is_none());
        assert_eq!(dropped_row.wake_tries, 0);
    }

    #[tokio::test]
    async fn set_model_forwards_effort_clear_and_drops_incompatible_effort() {
        struct RecordingSession {
            calls: std::sync::Mutex<Vec<(Option<String>, Option<String>)>>,
        }

        #[async_trait::async_trait]
        impl DriverSession for RecordingSession {
            fn session_id(&self) -> &str {
                "rec-1"
            }
            async fn prompt(
                &self,
                _text: &str,
            ) -> Result<crossagents_core::TurnOutcome, CoreError> {
                Ok(crossagents_core::TurnOutcome {
                    stop_reason: StopReason::EndTurn,
                    turn_id: None,
                })
            }
            async fn interrupt(&self) -> Result<(), CoreError> {
                Ok(())
            }
            async fn set_model(
                &self,
                model: Option<&str>,
                effort: Option<&str>,
            ) -> Result<(), CoreError> {
                if model == Some("rejected") {
                    return Err(CoreError::Agent("model rejected".into()));
                }
                self.calls
                    .lock()
                    .unwrap()
                    .push((model.map(str::to_owned), effort.map(str::to_owned)));
                Ok(())
            }
            async fn shutdown(&self) {}
        }

        let store = Arc::new(
            crossagents_store_sqlite::SqliteStore::open_in_memory()
                .await
                .unwrap(),
        );
        let runtime = Runtime::new(
            Arc::new(EventBus::new(store.clone())),
            PluginRegistry::with_config(&Default::default()),
        );
        let agent = Agent {
            node: None,
            id: AgentId::new(),
            name: "Quinn".into(),
            name_source: Default::default(),
            plugin: "antigravity".into(),
            driver: None,
            model: Some("gemini-3.8-flash".into()),
            role: crossagents_core::Role::Worker,
            home: PathBuf::from("."),
            cwd: PathBuf::from("."),
            config: serde_json::json!({ "effort": "medium" }),
            status: AgentStatus::Idle,
            created_at: Utc::now(),
            profile: Default::default(),
            topic: None,
            archived_at: None,
        };
        store.insert_agent(&agent).await.unwrap();
        let session = Arc::new(RecordingSession {
            calls: std::sync::Mutex::new(Vec::new()),
        });
        let (control, _rx) = mpsc::unbounded_channel();
        runtime.live.lock().await.insert(
            agent.id,
            Arc::new(Live {
                generation: 1,
                session: session.clone(),
                inbox: Arc::new(Inbox::default()),
                control,
                attachments: None,
                committed_image: AtomicBool::new(true),
                model: Mutex::new(SessionModel::new(&agent, None, true)),
                steer: false,
                codex: false,
                codex_turn_file: None,
            }),
        );

        let key = AgentKey::Id(agent.id);
        assert!(
            runtime
                .set_model(&key, Some("rejected".into()), Some("high".into()))
                .await
                .is_err()
        );
        let after = store.get_agent(&key).await.unwrap();
        assert_eq!(after.model, agent.model);
        assert_eq!(after.config, agent.config);
        assert!(store.events_since(0, 20).await.unwrap().is_empty());

        // 1. Clearing effort (`Some("")`) removes `config.effort` AND forwards `Some("")` to the live session.
        let cleared = runtime
            .set_model(
                &AgentKey::Id(agent.id),
                Some("gemini-3.8-flash".into()),
                Some(String::new()),
            )
            .await
            .unwrap();
        assert_eq!(effort_of(&cleared), None);

        // 2. Setting effort on a bare model stores and forwards it.
        let set_bare = runtime
            .set_model(
                &AgentKey::Id(agent.id),
                Some("gemini-3.8-flash".into()),
                Some("medium".into()),
            )
            .await
            .unwrap();
        assert_eq!(effort_of(&set_bare).as_deref(), Some("medium"));

        // 3. Switching to an effort-suffixed Antigravity model (`gemini-4-neon-xhigh`) drops the
        //    incompatible `config.effort = "medium"` and forwards `Some("")` to clear it live.
        let switched = runtime
            .set_model(
                &AgentKey::Id(agent.id),
                Some("gemini-4-neon-xhigh".into()),
                None,
            )
            .await
            .unwrap();
        assert_eq!(switched.model.as_deref(), Some("gemini-4-neon-xhigh"));
        assert_eq!(effort_of(&switched), None);

        // 4. Explicitly passing an incompatible effort on `gemini-4-neon-xhigh` also clears it.
        let conflicted = runtime
            .set_model(
                &AgentKey::Id(agent.id),
                Some("gemini-4-neon-xhigh".into()),
                Some("medium".into()),
            )
            .await
            .unwrap();
        assert_eq!(effort_of(&conflicted), None);

        let calls = session.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![
                (Some("gemini-3.8-flash".into()), Some(String::new())),
                (Some("gemini-3.8-flash".into()), Some("medium".into())),
                (Some("gemini-4-neon-xhigh".into()), Some(String::new())),
                (Some("gemini-4-neon-xhigh".into()), Some(String::new())),
            ]
        );
    }
}
