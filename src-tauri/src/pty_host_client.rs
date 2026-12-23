//! GUI-side client for the PTY-host sidecar (Windows named pipe).
//!
//! Design:
//! - Fire-and-forget ops (stdin/resize/close/attach) are pushed onto an
//!   outbound channel and written by a background task, so synchronous Tauri
//!   command / API call sites never block on the pipe.
//! - Request/response ops (spawn→pid, list→sessions, arm→ack) carry a `req` id
//!   and await a oneshot resolved by the inbound reader task.
//! - Inbound `Stdout` is fed into the EXISTING `output_tx` broadcast (and bumps
//!   `output_produced` so the pipeline watchdog heartbeat holds), so every
//!   downstream processor — vt100 parser, history, coalesced emit — is
//!   untouched. `Exit`/`Gap` fire injected callbacks (cleanup+emit / repaint).
//!
//! The client depends on a few concrete pieces (not `AppState`) so it is
//! testable without the Windows `mock_app` crash and avoids an Arc cycle.

// Wired into the launch resolver in plan 060 Task 3 step B.
#[cfg(any(target_os = "macos", all(test, unix)))]
#[allow(dead_code)]
mod bundle_staging;
#[cfg(target_os = "macos")]
mod macos_spawn;
#[cfg(target_os = "macos")]
pub use macos_spawn::HostPermissionIdentity;
mod conn;
mod endpoints;
mod discovery;
mod exe_origin;
mod host_token;
mod end_sessions;
mod unarmed_hold;
pub use host_token::resolve_token_for;
pub use unarmed_hold::connection_holds_unarmed;
pub use endpoints::{current_host_paths, running_generation, HostPaths};
pub use discovery::{discover_hosts, generation_of_endpoint, generation_of_endpoint_in, HostCandidate, HostRole};

use crate::state::ChannelPayload;
use conn::{cancelled, ConnState};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use termflow_pty_protocol::{Control, Data, Frame, Response, SessionMeta, SpawnSpec};
use tokio::sync::broadcast;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::sync::oneshot;

/// Injected dependencies so the client stays decoupled from `AppState`.
#[derive(Clone)]
pub struct PtyHostDeps {
    /// Per-profile credential used to authenticate the first reconnect
    /// lifecycle probe to a held host.
    pub lifecycle_token: String,
    pub output_tx: broadcast::Sender<ChannelPayload>,
    pub output_produced: Arc<AtomicU64>,
    /// Called on child exit: `(process_id, session_key, exit_cwd)`.
    /// Wire to cleanup + terminal:exit.
    ///
    /// Takes BOTH ids because the two are no longer the same string (design 014
    /// §A1) and the exit path needs each for a different map: `process_id` keys
    /// the terminal/screen/cwd state, while `session_key` keys the host's own
    /// ring bookkeeping (`host_stream_offsets`).
    pub on_exit: Arc<dyn Fn(String, String, Option<String>) + Send + Sync>,
    /// Called on an output discontinuity: `(process_id)`. Wire to a repaint nudge.
    pub on_gap: Arc<dyn Fn(String) + Send + Sync>,
    /// pty-host session key → this run's process id.
    ///
    /// The host tags every inbound frame with its OWN session key, but our maps
    /// are keyed by process id. Injected rather than read from `AppState` so this
    /// module stays decoupled (and unit-testable without a Tauri AppHandle).
    pub resolve_process: Arc<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// Called when the pipe closes unexpectedly (sidecar died / connection
    /// lost). Wire to surface a SessionClosedBanner on every host-owned pane.
    pub on_disconnect: Arc<dyn Fn() + Send + Sync>,
    /// tab_id → next expected stdout ring offset (last `Stdout.offset + len`).
    /// Owned by `AppState` so it survives a client generation: after a pipe
    /// drop, the in-place reconnect reattaches each session from this offset
    /// and the ring replays exactly the bytes missed while disconnected.
    pub stream_offsets: Arc<dashmap::DashMap<String, u64>>,
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Response>>>>;

/// Owns one pending-reply entry: dropping it removes `id`, so a request future that is
/// cancelled, times out or fails to enqueue never leaves its waiter in the map.
struct PendingReply {
    id: u64,
    map: PendingMap,
}

impl Drop for PendingReply {
    fn drop(&mut self) {
        if let Ok(mut map) = self.map.lock() {
            map.remove(&self.id);
        }
    }
}

/// How long `HoldMcp` / `ReleaseMcp` wait for the host's answer.
const MCP_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// The definite answers to `HoldMcp`; an unanswered or unsent one is a [`McpSendError`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpHoldOutcome {
    /// The connection did not advertise `CAP_MCP_HOLD`; nothing was written.
    NotCapable,
    Accepted,
    Rejected(String),
}

/// Why a `HoldMcp` has no definite answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpSendError {
    /// The frame was not enqueued: the host cannot have seen it.
    NotSent,
    /// The frame was enqueued and no usable answer came: the host may be holding.
    Ambiguous,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpReleaseOutcome {
    NotCapable,
    Released { was_holding: bool },
}

/// The definite answers to `ClaimMcp`; an unanswered or unsent one is a [`McpSendError`], which
/// the caller treats as no claim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpClaimOutcome {
    /// The connection did not advertise `CAP_MCP_HOLD`; nothing was written.
    NotCapable,
    /// The host's answer: what it is holding, if anything.
    Held(Option<termflow_pty_protocol::McpHeld>),
}

/// Permission replies retain the host's responsibility evidence for adopted hosts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionOutcome<T> {
    NotCapable,
    Reply(T),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionStatus {
    pub accessibility: termflow_pty_protocol::PermissionState,
    pub screen_recording: termflow_pty_protocol::PermissionState,
    pub self_responsible: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionRequest {
    pub kind: termflow_pty_protocol::PermissionKind,
    pub state: termflow_pty_protocol::PermissionState,
    pub self_responsible: Option<bool>,
}

/// Map a pty-host session key to the process id our maps are keyed by.
///
/// Returns `None` for an unknown session, and every caller DROPS that frame.
/// Falling back to the raw session key is precisely what design 014 §A2 exists
/// to remove: it would route a stale session's bytes into whatever map entry
/// happens to share its name — the silent mis-routing that made a tab id and a
/// terminal id indistinguishable in the first place.
///
/// A thin wrapper over the lookup on purpose: it gives the routing rule a name
/// and a test, so the "never fall back" decision is pinned somewhere rather than
/// living implicitly in three call sites.
pub(crate) fn route_inbound(
    session_key: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    lookup(session_key)
}

#[cfg(target_os = "macos")]
pub(crate) fn unix_peer_token(stream: &tokio::net::UnixStream) -> Option<crate::state::permissions::host_identity::AuditToken> {
    macos_spawn::peer_token(stream)
}

/// True when the PTY-host sidecar path is active.
///
/// **Default-on** on every supported OS, in dev and release, so shells are
/// host-owned (and survive an app update / offload) out of the box.
/// `TERMFLOW_PTY_HOST=0` is the kill-switch, `=1` also forces on.
///
/// Unix used to be opt-in (`=1`) pending the packaged sidecar binary and plan
/// 003 RP-8 (installed, signed, failure-injection smoke). The binary half is
/// done — `tauri.pro.conf.json` bundles `binaries/termflow-pty-host` and
/// `publish-macos.sh` fails the build if it is missing from the `.app` — and
/// the exact configuration this flip makes default (Unix, sidecar on) already
/// passed an end-to-end hot-swap on real macOS. RP-8 itself has never run on
/// ANY OS, so leaving Unix off did not buy coverage Windows had; it only meant
/// Settings → Offload/Update refused with "pty-host not connected" on macOS
/// while Windows worked. Flipped on the maintainer's explicit instruction —
/// the same call already recorded for Windows in review 060 row 5, where the
/// in-process fallback is what contains the blast radius. RP-8 remains open and
/// still gates nothing else.
///
/// The automatic in-process fallback still covers a missing/failed sidecar, so
/// enabling it without a built sidecar just falls back.
pub fn enabled() -> bool {
    let env = std::env::var("TERMFLOW_PTY_HOST").ok();
    host_enabled(cfg!(windows), cfg!(unix), env.as_deref())
}

/// Pure decision core for [`enabled`], split out so the matrix is testable.
/// Every supported OS is default-on (opt-out with `=0`); an unsupported target
/// is always off, whatever the env says.
fn host_enabled(is_windows: bool, is_unix: bool, env: Option<&str>) -> bool {
    if is_windows || is_unix {
        return env != Some("0"); // default on; =0 kills, =1 forces on
    }
    false
}

#[cfg(test)]
mod enabled_tests;

#[cfg(test)]
mod raw_session_controls {
    use super::*;
    impl PtyHostClient {
        pub fn close(&self, tab_id: &str) {
            let _ = self.outbound.send(Frame::Ctrl(Control::Close { tab_id: tab_id.to_string() }));
        }
    }
}

/// An answered listing retains the enqueue number that qualifies its evidence.
#[derive(Clone, Debug)]
pub struct SessionListing {
    pub request_no: u64,
    pub sessions: Vec<SessionMeta>,
}

impl std::ops::Deref for SessionListing {
    type Target = [SessionMeta];
    fn deref(&self) -> &Self::Target { &self.sessions }
}

#[derive(Clone)]
struct SessionBinding {
    keys: crate::state::HostKeys,
    channel: crate::elevated_host::HostChannel,
    epoch: u64,
}

#[derive(Clone)]
pub struct PtyHostClient {
    sessions: Arc<Mutex<SessionBinding>>,
    outbound: UnboundedSender<Frame>,
    pending: PendingMap,
    req_ctr: Arc<AtomicU64>,
    /// False if the sidecar had to be spawned WITHOUT `CREATE_BREAKAWAY_FROM_JOB`
    /// (a kill-on-close job denied breakaway) — hot-swap survival is then NOT
    /// guaranteed, so `restart_for_update` must refuse to arm.
    survives_hotswap: Arc<std::sync::atomic::AtomicBool>,
    /// True when the host's discovery record advertised `CAP_ATTACH_ACK`, so
    /// reattach can use the transactional `AttachAcked` (RP-3). A legacy host
    /// (no record) must only ever receive the fire-and-forget `Attach`.
    attach_acks: Arc<std::sync::atomic::AtomicBool>,
    /// True when the connected host advertised `CAP_SHUTDOWN_CONTROL`: it
    /// HOLDS live sessions on a bare disconnect (a crash looks the same on the
    /// wire) and tears down only on an explicit `Control::Shutdown`. The quit
    /// path MUST send that frame to such a host, or Exit leaves the user's
    /// shells running for the host's retention window. A legacy host tears
    /// down on disconnect and would never ack, so it must not be asked.
    shutdown_control: Arc<std::sync::atomic::AtomicBool>,
    /// True when the connected host advertised `CAP_INHERIT_CURSOR`: its bundled ConPTY
    /// can start a child on the row `SpawnSpec::initial_cursor_row` names. A restored
    /// terminal needs that for ConPTY's cursor frame to match the renderer's (see
    /// `state::restore_frame`). False for a legacy host, an elevated host, and one whose
    /// record says no: the restore then keeps the child on row 1 instead.
    inherit_cursor: Arc<std::sync::atomic::AtomicBool>,
    /// True when the connected host's serving process advertised `CAP_MCP_HOLD`, so
    /// `HoldMcp`/`ReleaseMcp` may be sent to it. A legacy host fails to decode those
    /// variants and drops the connection, so the senders refuse without this bit.
    mcp_hold: Arc<std::sync::atomic::AtomicBool>,
    /// True when this host is known to keep its terminals if the app exits without arming
    /// it. Set only from [`connection_holds_unarmed`]; false until then.
    holds_unarmed: Arc<std::sync::atomic::AtomicBool>,
    /// Permission controls are unsafe to send unless this connection advertised them.
    permissions: Arc<std::sync::atomic::AtomicBool>,
    ssh_prompt_registration: Arc<std::sync::atomic::AtomicBool>,
    identity_cache: Arc<crate::state::permissions::host_identity::IdentityCache>,
    peer_token: Arc<Mutex<Option<crate::state::permissions::host_identity::AuditToken>>>,
    /// Lifecycle policy copied from the selected connection plan. This is
    /// deliberately connection-owned so UI consumers never re-read a mutable
    /// discovery record after connecting.
    lifecycle: Arc<HostRetention>,
    /// Cleared by the reader task the moment the pipe closes (just before
    /// on_disconnect fires). Lets `ensure_pty_host` refuse to PUBLISH a client
    /// whose disconnect already ran — otherwise a drop during connection setup
    /// leaves a permanently-dead client installed that nothing will ever null.
    alive: Arc<std::sync::atomic::AtomicBool>,
    lifecycle_token: Arc<String>,
    /// Who ended the connection and when its stream was really released.
    conn: Arc<ConnState>,
    /// Where the host behind this connection runs from; see `exe_in_payload`.
    exe_origin: Arc<exe_origin::ExeOrigin>,
    /// Verified spawn identity for this connection; adopted or unmatched peers
    /// are unknown rather than guessed from a build ID or capability.
    #[cfg(target_os = "macos")]
    permission_identity: Arc<Mutex<Option<(u32, HostPermissionIdentity)>>>,
    #[cfg(test)]
    before_stdout: ReaderHook,
    #[cfg(test)]
    claim_observer: ClaimObserver,
    #[cfg(test)]
    release_observer: ReleaseObserver,
    #[cfg(test)]
    stdout_observer: StdoutObserver,
}

#[cfg(test)]
type ReleaseObserver = Arc<Mutex<Option<Arc<dyn Fn(bool) + Send + Sync>>>>;
#[cfg(test)]
type ReaderHook = Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>;
#[cfg(test)]
type ClaimObserver = Arc<Mutex<Option<Arc<dyn Fn(Option<termflow_pty_protocol::McpHeld>) + Send + Sync>>>>;
#[cfg(test)]
type StdoutObserver = Arc<Mutex<Option<Arc<dyn Fn(&str, &[u8]) + Send + Sync>>>>;

impl PtyHostClient {
    #[cfg(test)]
    pub(crate) fn observe_claim(&self, observer: impl Fn(Option<termflow_pty_protocol::McpHeld>) + Send + Sync + 'static) {
        *self.claim_observer.lock().unwrap() = Some(Arc::new(observer));
    }

    /// Called with `was_holding` when an `McpReleaseAck` arrives on the wire, before the waiting
    /// request is woken: the earliest instant a stop deadline can be measured from.
    #[cfg(test)]
    pub(crate) fn observe_release(&self, observer: impl Fn(bool) + Send + Sync + 'static) {
        *self.release_observer.lock().unwrap() = Some(Arc::new(observer));
    }

    #[cfg(test)]
    pub(crate) fn observe_stdout(&self, observer: impl Fn(&str, &[u8]) + Send + Sync + 'static) {
        *self.stdout_observer.lock().unwrap() = Some(Arc::new(observer));
    }

    pub(crate) fn bind_sessions(&self, keys: &crate::state::HostKeys, channel: crate::elevated_host::HostChannel, epoch: u64) {
        *self.sessions.lock().unwrap() = SessionBinding { keys: keys.clone(), channel, epoch };
        keys.connect(channel, epoch, self.outbound.clone(), self.alive.clone());
    }

    pub(crate) fn session_epoch(&self, channel: crate::elevated_host::HostChannel) -> Option<u64> {
        let binding = self.sessions.lock().unwrap();
        (binding.channel == channel).then_some(binding.epoch)
    }

    pub(crate) fn write_registered(&self, keys: &crate::state::HostKeys, process: &str, channel: crate::elevated_host::HostChannel, key: &str, bytes: &[u8]) -> bool {
        keys.admit_input(process, None, |permit| {
            Ok::<_, String>(crate::pty_manager::input_gate::InputDispatch::Complete(
                self.write_registered_admitted(keys, permit, channel, key, bytes),
            ))
        }).unwrap_or(false)
    }

    pub(crate) fn write_registered_admitted(&self, keys: &crate::state::HostKeys, permit: &crate::pty_manager::input_gate::InputPermit<'_>, channel: crate::elevated_host::HostChannel, key: &str, bytes: &[u8]) -> bool {
        let binding = self.sessions.lock().unwrap().clone();
        binding.channel == channel && permit.admits_host(channel, key, binding.epoch)
            && keys.with_registered_on(permit.process(), channel, key, binding.epoch, || self.enqueue_stdin(permit, key, bytes)).unwrap_or(false)
    }

    pub(crate) fn resize_registered(&self, keys: &crate::state::HostKeys, process: &str, channel: crate::elevated_host::HostChannel, key: &str, cols: u16, rows: u16) -> bool {
        let binding = self.sessions.lock().unwrap().clone();
        binding.channel == channel && keys.with_registered_on(process, channel, key, binding.epoch, || self.resize(key, cols, rows)).unwrap_or(false)
    }

    pub(crate) fn repaint_owned(&self, identity: &crate::state::SessionIdentity, cols: u16, rows: u16) -> bool {
        let binding = self.sessions.lock().unwrap().clone();
        binding.keys.enqueue_session_on(identity, binding.channel, binding.epoch, || {
            self.nudge_repaint(&identity.key, cols, rows);
            true
        })
    }

    pub(crate) fn apply_listing_on(&self, keys: &crate::state::HostKeys, channel: crate::elevated_host::HostChannel, listing: &SessionListing, now: std::time::Instant, unregistered: impl Fn(&str) -> bool) -> bool {
        let binding = self.sessions.lock().unwrap().clone();
        binding.channel == channel && keys.listing_on(channel, binding.epoch, listing, now, unregistered)
    }

    /// Retention advertised for this connected host. `Unknown` covers legacy,
    /// absent, incomplete, and non-contract records; it never implies
    /// indefinite retention.
    pub fn host_retention(&self) -> HostRetention {
        (*self.lifecycle).clone()
    }

    pub fn set_lifecycle(&mut self, lifecycle: HostRetention) {
        self.lifecycle = Arc::new(lifecycle);
    }
    fn next_req(&self) -> Option<u64> {
        self.req_ctr.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1)).ok()
    }

    /// Identity of the host we spawned and matched to this socket's peer PID.
    /// `None` means adopted/unverified; callers must not infer a Helper grant.
    #[cfg(target_os = "macos")]
    pub fn host_permission_identity(&self) -> Option<HostPermissionIdentity> {
        self.permission_identity.lock().unwrap_or_else(|e| e.into_inner())
            .filter(|(pid, _)| Some(*pid) == self.server_pid())
            .map(|(_, identity)| identity)
    }

    /// Whether a hot-swap can be trusted to keep sessions alive (see field doc).
    pub fn survives_hotswap(&self) -> bool {
        self.survives_hotswap.load(Ordering::Acquire)
    }

    /// Mark that the connected host acks `AttachAcked` (set from its discovery
    /// record's `CAP_ATTACH_ACK`; see field doc).
    pub fn set_attach_acks(&self, v: bool) {
        self.attach_acks.store(v, Ordering::Release);
    }

    /// Mark that the connected host holds on disconnect and needs an explicit
    /// `Shutdown` to tear down (`CAP_SHUTDOWN_CONTROL`; see field doc).
    pub fn set_shutdown_control(&self, v: bool) {
        self.shutdown_control.store(v, Ordering::Release);
    }

    /// Mark that the connected host can start a child on a requested cursor row
    /// (`CAP_INHERIT_CURSOR`; see field doc).
    pub fn set_inherit_cursor(&self, v: bool) {
        self.inherit_cursor.store(v, Ordering::Release);
    }

    /// Whether a `Spawn` to this host may carry `initial_cursor_row` (see field doc).
    pub fn inherit_cursor(&self) -> bool {
        self.inherit_cursor.load(Ordering::Acquire)
    }

    /// Mark that the connected host may be sent the MCP-hold frames (`CAP_MCP_HOLD`; see
    /// field doc). Set only through [`connection_mcp_hold`].
    pub fn set_mcp_hold(&self, v: bool) {
        self.mcp_hold.store(v, Ordering::Release);
    }

    /// Whether this connection may be sent `HoldMcp`/`ReleaseMcp` (see field doc).
    pub fn mcp_hold(&self) -> bool {
        self.mcp_hold.load(Ordering::Acquire)
    }

    pub fn set_holds_unarmed(&self, v: bool) {
        self.holds_unarmed.store(v, Ordering::Release);
    }

    /// Whether this host keeps its terminals without an arm (see field doc).
    pub fn holds_unarmed(&self) -> bool {
        self.holds_unarmed.load(Ordering::Acquire)
    }

    pub(crate) fn set_ssh_prompt_registration(&self, supported: bool) {
        self.ssh_prompt_registration.store(supported, Ordering::Release);
    }

    pub(crate) fn ssh_prompt_registration(&self) -> bool {
        self.ssh_prompt_registration.load(Ordering::Acquire)
    }

    pub fn set_permissions(&self, v: bool) {
        self.permissions.store(v, Ordering::Release);
    }

    pub fn permissions(&self) -> bool {
        self.permissions.load(Ordering::Acquire)
    }

    /// The process id serving this connection, asked of the live connection (Windows). `None`
    /// off Windows, and when the lookup failed.
    pub fn server_pid(&self) -> Option<u32> {
        self.exe_origin.server_pid()
    }

    /// Set the peer PID for inbound connections where GUI acts as server.
    pub fn set_peer_pid(&self, pid: u32) {
        if self.server_pid() != Some(pid) {
            self.identity_cache.clear();
            *self.peer_token.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        self.exe_origin.set_server_pid(Some(pid));
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn test_peer_token(&self) -> Option<crate::state::permissions::host_identity::AuditToken> {
        *self.peer_token.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn host_identity_verdict(&self, pid: u32) -> crate::state::permissions::IdentityVerdict {
        use crate::state::permissions::{host_identity::verify_token, IdentityVerdict};
        if !self.is_alive() || self.server_pid() != Some(pid) { return IdentityVerdict::Unverifiable; }
        let token = *self.peer_token.lock().unwrap_or_else(|e| e.into_inner());
        let verdict = self.identity_cache.verify(token.filter(|t| t.pid() == pid), verify_token);
        if self.is_alive() && self.server_pid() == Some(pid) { verdict } else { IdentityVerdict::Unverifiable }
    }

    /// Whether an intentional exit must announce itself to this host.
    pub fn shutdown_control(&self) -> bool {
        self.shutdown_control.load(Ordering::Acquire)
    }

    /// False once the pipe closed (reader task ended). See `alive` field doc.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    /// Close the connection for real, on purpose: both reader and writer drop
    /// their half, so the stream is released and the host sees EOF. Dropping the
    /// client (or `shutdown()`) cannot do that: the two halves share the stream.
    ///
    /// Idempotent across clones. `on_disconnect` does NOT fire for this close.
    /// Requests still waiting are failed and the pending map is emptied.
    /// Returns whether the stream was released within the bound.
    pub async fn close_transport(&self) -> bool {
        log::debug!("[GEN] closing terminal host transport intentionally");
        const BOUND: std::time::Duration = std::time::Duration::from_secs(2);
        if self.conn.begin_close() {
            self.alive.store(false, Ordering::Release);
            self.identity_cache.clear();
            self.conn.cancel();
        }
        self.pending.lock().unwrap().clear();
        let binding = self.sessions.lock().unwrap().clone();
        binding.keys.disconnect(binding.channel, binding.epoch);
        self.conn.halves_released(BOUND).await
    }

    /// Record how the host behind this connection came to be, known when the
    /// connection is made and needing no lookup: whether we started it, and
    /// whether a host we started runs from the bundled source path (the
    /// runtime-dir install failed).
    #[cfg(any(windows, unix))]
    fn note_bundled_fallback(&self, origin: HostConnectionOrigin, sidecar: &std::path::Path) {
        self.exe_origin.set_spawned_here(origin == HostConnectionOrigin::SpawnedHere);
        let runtime_dir = runtime_host_dir();
        self.exe_origin.set_bundled_fallback(exe_origin::spawned_from_bundled_fallback(
            origin == HostConnectionOrigin::SpawnedHere,
            sidecar,
            runtime_dir.as_deref(),
            cfg!(windows),
        ));
    }

    /// Whether this app started the host behind this connection from its own
    /// resolved host binary, so it belongs to the running build by construction.
    pub fn spawned_here(&self) -> bool {
        self.exe_origin.spawned_here()
    }

    /// The generation of a host this app did not start, as far as it can be
    /// shown (see `ExeOrigin::generation`). `None` when it cannot.
    pub fn host_generation(&self) -> Option<String> {
        self.exe_origin.generation(runtime_host_dir().as_deref())
    }

    /// Record the build id the host advertised, from the discovery record read
    /// before connecting.
    pub fn set_advertised_build_id(&self, build_id: Option<String>) {
        self.exe_origin.set_advertised_build_id(build_id);
    }

    /// Say that this connection's host was started here, for a connection with
    /// no real process behind it.
    #[cfg(test)]
    pub(crate) fn inject_spawned_here(&self, spawned: bool) {
        self.exe_origin.set_spawned_here(spawned);
    }

    /// Say what the OS would report as this host's image path, for a connection
    /// with no real process behind it.
    #[cfg(test)]
    pub(crate) fn inject_exe_image(&self, image: Option<std::path::PathBuf>) {
        self.exe_origin.inject_image_lookup(image);
    }

    /// Decide `exe_in_payload`'s answer outright.
    #[cfg(test)]
    pub(crate) fn inject_exe_verdict(&self, verdict: Option<bool>) {
        self.exe_origin.inject_verdict(verdict);
    }

    /// Whether the host behind this connection runs from inside the Velopack
    /// install root, where an update swap kills it. `None` means it could not be
    /// determined, and callers must treat that as unsafe. A host this app spawned
    /// from the bundled source path is inside the payload on every platform;
    /// other hosts are classified on Windows only (elsewhere: `Some(false)`).
    pub fn exe_in_payload(&self) -> Option<bool> {
        let runtime_dir = runtime_host_dir();
        self.exe_origin.in_payload(
            exe_origin::velopack_root().as_deref(),
            runtime_dir.as_deref().and_then(std::path::Path::parent),
        )
    }

    // --- fire-and-forget (sync-callable from command/API sites) ---

    fn enqueue_stdin(&self, _permit: &crate::pty_manager::input_gate::InputPermit<'_>, tab_id: &str, bytes: &[u8]) -> bool {
        self.is_alive() && self.outbound.send(Frame::Data(Data::Stdin {
            tab_id: tab_id.to_string(),
            bytes: bytes.to_vec(),
        })).is_ok()
    }

    // Wire-level fixtures deliberately exercise disconnect/FIFO without a GUI owner. No
    // production raw-stdin compatibility entry point: production needs an admission permit.
    #[cfg(test)]
    pub fn write_stdin(&self, tab_id: &str, bytes: &[u8]) -> bool {
        self.is_alive() && self.outbound.send(Frame::Data(Data::Stdin {
            tab_id: tab_id.to_string(),
            bytes: bytes.to_vec(),
        })).is_ok()
    }

    pub fn resize(&self, tab_id: &str, cols: u16, rows: u16) -> bool {
        self.is_alive() && self.outbound.send(Frame::Ctrl(Control::Resize {
            tab_id: tab_id.to_string(),
            cols,
            rows,
        })).is_ok()
    }

    /// Force a repaint of a host-owned program by nudging the size and
    /// restoring it (the local `repaint_all_terminals` can't — there is no
    /// local master). Used on Gap and on reattach.
    pub fn nudge_repaint(&self, tab_id: &str, cols: u16, rows: u16) {
        let jiggle_rows = rows.saturating_sub(1).max(1);
        self.resize(tab_id, cols, jiggle_rows);
        self.resize(tab_id, cols, rows);
    }

    pub fn attach(&self, tab_id: &str, from_offset: u64) {
        let Some(req) = self.next_req() else { return };
        let _ = self.outbound.send(Frame::Ctrl(Control::Attach {
            req,
            tab_id: tab_id.to_string(),
            from_offset,
        }));
    }

    /// RP-3 transactional reattach: `AttachAcked` + wait for the host's
    /// `AttachAck` when the host advertised the capability; transparently fall
    /// back to the legacy fire-and-forget `Attach` otherwise. Returns whether
    /// the host confirmed the session as re-wired and alive (`None` = legacy
    /// host / no confirmation possible — treated as attached, as before).
    pub async fn attach_confirmed(&self, tab_id: &str, from_offset: u64) -> Option<bool> {
        self.attach_confirmed_inner(tab_id, from_offset, None).await.ok().flatten()
    }

    pub(crate) async fn attach_owned(&self, identity: &crate::state::SessionIdentity, from_offset: u64) -> Result<Option<bool>, String> {
        self.attach_confirmed_inner(&identity.key, from_offset, Some(identity)).await
    }

    async fn attach_confirmed_inner(&self, tab_id: &str, from_offset: u64, identity: Option<&crate::state::SessionIdentity>) -> Result<Option<bool>, String> {
        let binding = self.sessions.lock().unwrap().clone();
        if !self.attach_acks.load(Ordering::Acquire) {
            let req = self.next_req().ok_or("terminal host request identity exhausted")?;
            let enqueue = || self.is_alive() && self.outbound.send(Frame::Ctrl(Control::Attach {
                req, tab_id: tab_id.into(), from_offset,
            })).is_ok();
            let enqueued = if let Some(identity) = identity { binding.keys.enqueue_session_on(identity, binding.channel, binding.epoch, enqueue) }
            else { enqueue() };
            if !enqueued { return Err("host-ownership-pending: attach was not enqueued; retry".into()); }
            return Ok(None);
        }
        let tab = tab_id.to_string();
        match self
            .request_authorized(std::time::Duration::from_secs(10), move |req| Control::AttachAcked {
                req,
                tab_id: tab,
                from_offset,
            }, |enqueue| match identity {
                Some(identity) => binding.keys.enqueue_session_on(identity, binding.channel, binding.epoch, enqueue),
                None => enqueue(),
            })
            .await?
        {
            Some(Response::AttachAck { alive, tail_offset, .. }) => {
                log::info!(
                    "[HOTSWAP] AttachAck for {tab_id}: alive={alive} tail_offset={tail_offset}"
                );
                Ok(Some(alive))
            }
            _ => {
                // Ack-capable host didn't answer in time — the attach itself may
                // still have landed; log and treat like legacy.
                log::warn!("[HOTSWAP] no AttachAck for {tab_id} (timeout); assuming attached");
                Ok(None)
            }
        }
    }

    // --- request/response (async) ---

    async fn request(&self, make: impl FnOnce(u64) -> Control) -> Option<Response> {
        // Bounded wait so a dead sidecar can't hang a caller forever.
        self.request_within(std::time::Duration::from_secs(10), make).await
    }

    /// `request` with an explicit deadline, for callers that cannot afford the
    /// default 10s — notably the quit path, which runs while the user waits for
    /// the window to go away.
    async fn request_within(
        &self,
        timeout: std::time::Duration,
        make: impl FnOnce(u64) -> Control,
    ) -> Option<Response> {
        self.request_authorized(timeout, make, |enqueue| enqueue()).await.ok().flatten()
    }

    async fn request_authorized(
        &self, timeout: std::time::Duration, make: impl FnOnce(u64) -> Control,
        authorize: impl FnOnce(&mut dyn FnMut() -> bool) -> bool,
    ) -> Result<Option<Response>, String> {
        let req = self.next_req().ok_or("terminal host request identity exhausted")?;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(req, tx);
        // The lease removes the entry on every way out, including this future being dropped
        // while it waits: a cancelled request leaves no waiter behind.
        let _lease = PendingReply { id: req, map: self.pending.clone() };
        let frame = Frame::Ctrl(make(req));
        let mut frame = Some(frame);
        // `alive` is cleared before the pending map is drained, so a request that
        // slipped in after the drain sees it here instead of waiting out `timeout`.
        if !authorize(&mut || self.is_alive() && self.outbound.send(frame.take().unwrap()).is_ok()) {
            return Err("host-ownership-pending: terminal host request was not enqueued; retry".into());
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(resp)) => Ok(Some(resp)),
            _ => Ok(None),
        }
    }

    /// Hand the MCP port to this host. Only a connection that advertised `CAP_MCP_HOLD` is sent the
    /// frame (a legacy host drops the connection on an unknown variant), so without the bit this
    /// writes nothing. A reply that never comes is `Ambiguous`, not a refusal: the frame may
    /// already have installed the hold, and only the caller knows what to undo.
    pub async fn hold_mcp(
        &self, token: &str, spec: termflow_pty_protocol::McpHoldSpec,
    ) -> Result<McpHoldOutcome, McpSendError> {
        if !self.mcp_hold() {
            return Ok(McpHoldOutcome::NotCapable);
        }
        let token = token.to_string();
        let reply = self
            .request_authorized(MCP_REQUEST_TIMEOUT, move |req| Control::HoldMcp { req, token, spec }, |enqueue| enqueue())
            .await
            .map_err(|_| McpSendError::NotSent)?;
        match reply {
            Some(Response::McpHoldAck { accepted: true, .. }) => Ok(McpHoldOutcome::Accepted),
            Some(Response::McpHoldAck { accepted: false, reason, .. }) => {
                Ok(McpHoldOutcome::Rejected(reason.unwrap_or_default()))
            }
            _ => Err(McpSendError::Ambiguous),
        }
    }

    /// Announce that this GUI is adopting the host and will take the MCP port back. The host's
    /// answer is what it is holding. Same capability gate as `hold_mcp`: without the bit nothing is
    /// written. A reply that never comes is `Ambiguous`, which the caller treats as no claim.
    pub async fn claim_mcp(&self, token: &str) -> Result<McpClaimOutcome, McpSendError> {
        if !self.mcp_hold() {
            return Ok(McpClaimOutcome::NotCapable);
        }
        let token = token.to_string();
        let reply = self
            .request_authorized(MCP_REQUEST_TIMEOUT, move |req| Control::ClaimMcp { req, token }, |enqueue| enqueue())
            .await
            .map_err(|_| McpSendError::NotSent)?;
        match reply {
            Some(Response::McpClaimAck { held, .. }) => Ok(McpClaimOutcome::Held(held)),
            _ => Err(McpSendError::Ambiguous),
        }
    }

    /// Ask the host to stop holding the port it was handed under `token`.
    pub async fn release_mcp(&self, token: &str) -> Result<McpReleaseOutcome, String> {
        if !self.mcp_hold() {
            return Ok(McpReleaseOutcome::NotCapable);
        }
        let token = token.to_string();
        match self.request_within(MCP_REQUEST_TIMEOUT, move |req| Control::ReleaseMcp { req, token }).await {
            Some(Response::McpReleaseAck { was_holding, .. }) => Ok(McpReleaseOutcome::Released { was_holding }),
            _ => Err("pty-host: no McpReleaseAck".to_string()),
        }
    }

    /// Query the host without ever sending a new control to a legacy connection.
    pub async fn permission_status(&self) -> Result<PermissionOutcome<PermissionStatus>, String> {
        if !self.permissions() { return Ok(PermissionOutcome::NotCapable); }
        let token = self.lifecycle_token.to_string();
        match self.request_within(std::time::Duration::from_secs(35), move |req| Control::PermissionStatus { req, token }).await {
            Some(Response::PermissionStatusReply { accessibility, screen_recording, self_responsible, .. }) =>
                Ok(PermissionOutcome::Reply(PermissionStatus { accessibility, screen_recording, self_responsible })),
            _ => Err("pty-host: no PermissionStatusReply".into()),
        }
    }

    pub async fn request_permission(&self, kind: termflow_pty_protocol::PermissionKind) -> Result<PermissionOutcome<PermissionRequest>, String> {
        if !self.permissions() { return Ok(PermissionOutcome::NotCapable); }
        let token = self.lifecycle_token.to_string();
        match self.request_within(std::time::Duration::from_secs(35), move |req| Control::RequestPermission { req, token, kind }).await {
            Some(Response::PermissionRequested { kind: reply_kind, state, self_responsible, .. }) if reply_kind == kind =>
                Ok(PermissionOutcome::Reply(PermissionRequest { kind: reply_kind, state, self_responsible })),
            _ => Err("pty-host: no matching PermissionRequested".into()),
        }
    }

    /// Spawn a session; returns the child PID on success.
    pub async fn spawn_session(&self, tab_id: &str, spec: &SpawnSpec) -> Result<u32, String> {
        self.spawn_session_inner(tab_id, spec, None).await
    }

    pub(crate) async fn spawn_owned(&self, identity: &crate::state::SessionIdentity, spec: &SpawnSpec) -> Result<u32, String> {
        self.spawn_session_inner(&identity.key, spec, Some(identity)).await
    }

    async fn spawn_session_inner(&self, tab_id: &str, spec: &SpawnSpec, identity: Option<&crate::state::SessionIdentity>) -> Result<u32, String> {
        if spec.env.iter().any(|(key, _)| key == termflow_pty_protocol::ssh_prompt::HOST_REGISTRATION_ENV) {
            crate::pty_manager::ssh_shell::require_host_registration(true, self.ssh_prompt_registration())?;
        }
        let tab = tab_id.to_string();
        let spec = spec.clone();
        let binding = self.sessions.lock().unwrap().clone();
        match self
            .request_authorized(std::time::Duration::from_secs(10), move |req| Control::Spawn {
                req,
                tab_id: tab,
                spec,
            }, |enqueue| match identity {
                Some(identity) => binding.keys.enqueue_session_on(identity, binding.channel, binding.epoch, enqueue),
                None => enqueue(),
            })
            .await?
        {
            Some(Response::Spawned { pid, .. }) => Ok(pid),
            Some(Response::SpawnFailed { error, .. }) => Err(error),
            _ => Err("pty-host: no response to spawn".to_string()),
        }
    }

    /// `None` means the host did NOT answer (timeout / dead pipe) — callers
    /// must never treat that like an authoritative empty list, or a stale
    /// recovery pass would tear down live panes on a transport failure.
    pub async fn list_sessions(&self) -> Option<Vec<SessionMeta>> {
        self.list_sessions_within(std::time::Duration::from_secs(10)).await
    }

    /// `list_sessions` with an explicit deadline. A request that times out is
    /// removed from the pending map, so asking again and again of a host that never
    /// answers does not accumulate entries there; a late reply is discarded.
    pub async fn list_sessions_within(&self, timeout: std::time::Duration) -> Option<Vec<SessionMeta>> {
        self.list_sessions_numbered_within(timeout).await.map(|listing| listing.sessions)
    }

    pub async fn list_sessions_numbered(&self) -> Option<SessionListing> {
        self.list_sessions_numbered_within(std::time::Duration::from_secs(10)).await
    }

    pub async fn list_sessions_numbered_within(&self, timeout: std::time::Duration) -> Option<SessionListing> {
        let req = self.next_req()?;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(req, tx);
        let binding = self.sessions.lock().unwrap().clone();
        let request_no = binding.keys.enqueue_listing_on(binding.channel, binding.epoch, || {
            self.is_alive() && self.outbound.send(Frame::Ctrl(Control::ListSessions {
                req, token: Some(self.lifecycle_token.to_string()),
            })).is_ok()
        });
        let Some(request_no) = request_no else {
            self.pending.lock().unwrap().remove(&req);
            return None;
        };
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Response::SessionList { sessions, .. })) => Some(SessionListing { request_no, sessions }),
            _ => {
                self.pending.lock().unwrap().remove(&req);
                None
            }
        }
    }

    /// Requests sent and not yet answered.
    #[cfg(test)]
    pub(crate) fn pending_requests(&self) -> usize {
        self.pending.lock().unwrap().len()
    }

    /// Arm the hot-swap hold; returns the epoch-ms deadline on ack.
    pub async fn arm_detach(
        &self,
        timeout_secs: u64,
        token: &str,
        purpose: Option<termflow_pty_protocol::ArmDetachPurpose>,
    ) -> Result<u64, String> {
        let token = token.to_string();
        match self
            .request(move |req| Control::ArmDetach {
                req,
                timeout_secs,
                token,
                purpose,
            })
            .await
        {
            Some(Response::ArmAck { deadline_ms, .. }) => {
                log::info!("[HOTSWAP] host armed for detach (ack deadline_ms={deadline_ms})");
                Ok(deadline_ms)
            }
            _ => {
                log::warn!("[HOTSWAP] arm_detach got NO ArmAck");
                Err("pty-host: no ArmAck".to_string())
            }
        }
    }

    /// Release the detach hold. Returns whether the host actually acknowledged.
    ///
    /// The answer matters on the quit path: an unacknowledged disarm is
    /// indistinguishable from a successful one, and getting it wrong means
    /// exiting into a host that Holds — the user's shells and agent CLIs left
    /// running with no window and no tray. Retried once, because a single
    /// dropped request on a flaky pipe should not decide that.
    ///
    /// Each attempt is bounded well under the generic 10s request timeout: this
    /// runs while the user is waiting for the app to close.
    pub async fn disarm(&self) -> bool {
        const ATTEMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1200);
        const ATTEMPTS: usize = 2;

        log::info!("[HOTSWAP] disarming host (update aborted or normal quit)");
        for attempt in 1..=ATTEMPTS {
            if let Some(Response::DisarmAck { .. }) = self
                .request_within(ATTEMPT_TIMEOUT, |req| Control::Disarm { req })
                .await
            {
                return true;
            }
            log::warn!("[HOTSWAP] disarm attempt {attempt}/{ATTEMPTS} got no DisarmAck");
        }
        false
    }

    /// Tell the host this GUI is exiting ON PURPOSE, so the disconnect that
    /// follows tears every session down instead of being held as a crash.
    /// Returns whether the host acknowledged — or `true` when the host does
    /// not distinguish the two (no `CAP_SHUTDOWN_CONTROL`): for it the
    /// disconnect itself is the teardown, and there is nothing to send.
    ///
    /// Same shape as `disarm`: the ack matters because an unacknowledged
    /// Shutdown is indistinguishable from one the host never received, and
    /// exiting on that leaves shells held for the retention window. Bounded
    /// per attempt because the user is waiting for the app to close; the host
    /// only LATCHES on this frame (the kills run after the pipe closes), so a
    /// healthy host answers in milliseconds.
    pub async fn shutdown(&self) -> bool {
        const ATTEMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1200);
        const ATTEMPTS: usize = 2;

        if !self.shutdown_control() {
            return true;
        }
        log::info!("[HOTSWAP] announcing exit to the host (Shutdown)");
        let token = self.lifecycle_token.to_string();
        for attempt in 1..=ATTEMPTS {
            let token = token.clone();
            if let Some(Response::ShutdownAck { .. }) = self
                .request_within(ATTEMPT_TIMEOUT, move |req| Control::Shutdown { req, token })
                .await
            {
                return true;
            }
            log::warn!("[HOTSWAP] shutdown attempt {attempt}/{ATTEMPTS} got no ShutdownAck");
        }
        false
    }

    pub fn lifecycle_token(&self) -> &str {
        &self.lifecycle_token
    }

    /// The token this host knows us by: the connection's own, or `fallback` when it was
    /// made without one.
    pub fn own_token_or<'a>(&'a self, fallback: &'a str) -> &'a str {
        if self.lifecycle_token.is_empty() { fallback } else { &self.lifecycle_token }
    }
}

/// Build a client around already-connected pipe halves. Split out so tests can
/// drive it over an in-memory duplex without a real named pipe.
///
/// The connection ends exactly one way, decided by a compare-exchange from
/// `Live`: `close_transport` (intentional, silent) or a transport failure — the
/// reader's EOF/error or the writer's write error — which fires `on_disconnect`.
/// Either way both tasks drop their half, which is what closes the stream.
#[cfg(any(windows, unix))]
pub fn wire_client<R, W>(rd: R, wr: W, deps: PtyHostDeps) -> PtyHostClient
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use termflow_pty_protocol::{read_frame, write_frame};

    let (outbound, mut out_rx) = unbounded_channel::<Frame>();
    let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
    let req_ctr = Arc::new(AtomicU64::new(1));
    let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let lifecycle_token = Arc::new(deps.lifecycle_token.clone());
    let conn = ConnState::new();
    let sessions = Arc::new(Mutex::new(SessionBinding {
        keys: crate::state::HostKeys::default(), channel: crate::elevated_host::HostChannel::Primary, epoch: 0,
    }));
    // Standalone lifecycle clients also own an exact binding before any request.
    sessions.lock().unwrap().keys.connect(crate::elevated_host::HostChannel::Primary, 0, outbound.clone(), alive.clone());
    let sessions_r = sessions.clone();
    #[cfg(test)]
    let before_stdout: ReaderHook = Arc::default();
    #[cfg(test)]
    let before_stdout_r = before_stdout.clone();
    #[cfg(test)]
    let claim_observer: ClaimObserver = Arc::default();
    #[cfg(test)]
    let claim_observer_r = claim_observer.clone();
    #[cfg(test)]
    let release_observer: ReleaseObserver = Arc::default();
    #[cfg(test)]
    let release_observer_r = release_observer.clone();
    #[cfg(test)]
    let stdout_observer: StdoutObserver = Arc::default();
    #[cfg(test)]
    let stdout_observer_r = stdout_observer.clone();
    let identity_cache = Arc::new(crate::state::permissions::host_identity::IdentityCache::default());
    let end = Arc::new(ConnLoss {
        identity_cache: identity_cache.clone(),
        conn: conn.clone(),
        alive: alive.clone(),
        pending: pending.clone(),
        sessions: sessions.clone(),
        on_disconnect: deps.on_disconnect.clone(),
    });

    // Writer task.
    let mut cancel_w = conn.cancel_rx();
    let half_w = conn.half_guard();
    let end_w = end.clone();
    tokio::spawn(async move {
        let mut wr = wr;
        let mut failed = false;
        loop {
            let next = tokio::select! {
                _ = cancelled(&mut cancel_w) => break,
                f = out_rx.recv() => f,
            };
            let Some(f) = next else { break };
            let wrote = tokio::select! {
                _ = cancelled(&mut cancel_w) => break,
                r = write_frame(&mut wr, &f) => r,
            };
            if wrote.is_err() {
                failed = true;
                break;
            }
        }
        drop(wr);
        drop(half_w);
        if failed {
            // A dead write side is a dead connection: stop the reader too and
            // surface the loss, exactly as a reader EOF would.
            end_w.lost();
        }
    });

    // Reader task.
    let pending_r = pending.clone();
    let mut cancel_r = conn.cancel_rx();
    let half_r = conn.half_guard();
    tokio::spawn(async move {
        let mut rd = rd;
        let mut lost = false;
        loop {
            let next = tokio::select! {
                _ = cancelled(&mut cancel_r) => break,
                f = read_frame(&mut rd) => f,
            };
            match next {
                Ok(Some(Frame::Data(Data::Stdout { tab_id, offset, bytes }))) => {
                    #[cfg(test)]
                    {
                        let observer = stdout_observer_r.lock().unwrap().clone();
                        if let Some(observer) = observer { observer(&tab_id,&bytes); }
                    }
                    // Ring bookkeeping stays in the HOST's id space — it is the
                    // host's own offset, and reattach replays from it.
                    let binding = sessions_r.lock().unwrap().clone();
                    match route_inbound(&tab_id, |k| (deps.resolve_process)(k)) {
                        Some(id) => {
                            #[cfg(test)]
                            {
                                let hook = before_stdout_r.lock().unwrap().clone();
                                if let Some(hook) = hook { hook(); }
                            }
                            binding.keys.publish_frame(binding.channel, &tab_id, binding.epoch, &id, || {
                                deps.stream_offsets.insert(tab_id.clone(), offset + bytes.len() as u64);
                                let _ = deps.output_tx.send(ChannelPayload { id: id.clone(), data: bytes });
                                deps.output_produced.fetch_add(1, Ordering::Relaxed);
                            });
                        }
                        None => log::warn!(
                            "pty-host: dropping Stdout for unknown session {tab_id}"
                        ),
                    }
                }
                Ok(Some(Frame::Data(Data::SshPrompt { tab_id, nonce, sequence, stdin_writes }))) => {
                    if let Some(id) = route_inbound(&tab_id, |k| (deps.resolve_process)(k)) {
                        let binding = sessions_r.lock().unwrap().clone();
                        let proof = crate::pty_manager::ssh_shell::PromptProof::Hosted {
                            channel: binding.channel, key: &tab_id, epoch: binding.epoch, stdin_writes,
                        };
                        let _ = binding.keys.observe_shell_prompt(&id, &nonce, sequence, proof);
                    }
                }
                Ok(Some(Frame::Data(Data::Gap { tab_id, .. }))) => {
                    match route_inbound(&tab_id, |k| (deps.resolve_process)(k)) {
                        Some(id) => (deps.on_gap)(id),
                        None => log::warn!("pty-host: dropping Gap for unknown session {tab_id}"),
                    }
                }
                Ok(Some(Frame::Data(Data::Exit { tab_id, exit_cwd }))) => {
                    // An exit for an unknown session still has cleanup value, but
                    // there is no process-keyed state to clean, so drop it rather
                    // than inventing an id.
                    let process = route_inbound(&tab_id, |k| (deps.resolve_process)(k));
                    let binding = sessions_r.lock().unwrap().clone();
                    binding.keys.observe_exit(binding.channel, binding.epoch, &tab_id);
                    match process {
                        Some(id) => (deps.on_exit)(id, tab_id, exit_cwd),
                        None => log::warn!("pty-host: dropping Exit for unknown session {tab_id}"),
                    }
                }
                Ok(Some(Frame::Resp(resp))) => {
                    #[cfg(test)]
                    if let Response::McpClaimAck { held, .. } = &resp {
                        let observer = claim_observer_r.lock().unwrap().clone();
                        if let Some(observer) = observer { observer(held.clone()); }
                    }
                    #[cfg(test)]
                    if let Response::McpReleaseAck { was_holding, .. } = &resp {
                        let observer = release_observer_r.lock().unwrap().clone();
                        if let Some(observer) = observer { observer(*was_holding); }
                    }
                    let req = resp_req(&resp);
                    if let Some(tx) = pending_r.lock().unwrap().remove(&req) {
                        let _ = tx.send(resp);
                    }
                }
                Ok(Some(_)) => {} // GUI never receives Ctrl / Stdin
                Ok(None) | Err(_) => {
                    lost = true; // pipe closed
                    break;
                }
            }
        }
        drop(rd);
        drop(half_r);
        if lost {
            end.lost();
        }
    });

    PtyHostClient {
        sessions,
        outbound,
        pending,
        req_ctr,
        survives_hotswap: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        attach_acks: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        shutdown_control: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        inherit_cursor: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        mcp_hold: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        holds_unarmed: Arc::default(),
        permissions: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        ssh_prompt_registration: Arc::default(),
        identity_cache,
        peer_token: Arc::default(),
        lifecycle: Arc::new(HostRetention::Unknown),
        alive,
        lifecycle_token,
        conn,
        exe_origin: Arc::default(),
        #[cfg(target_os = "macos")]
        permission_identity: Arc::default(),
        #[cfg(test)]
        before_stdout,
        #[cfg(test)]
        claim_observer,
        #[cfg(test)]
        release_observer,
        #[cfg(test)]
        stdout_observer,
    }
}

/// What to do when the transport fails (as opposed to being closed on purpose).
/// Shared by the reader and the writer; only the one that wins the `Live -> Lost`
/// compare-exchange acts, so `on_disconnect` fires at most once.
#[cfg(any(windows, unix))]
struct ConnLoss {
    identity_cache: Arc<crate::state::permissions::host_identity::IdentityCache>,
    conn: Arc<ConnState>,
    alive: Arc<std::sync::atomic::AtomicBool>,
    pending: PendingMap,
    sessions: Arc<Mutex<SessionBinding>>,
    on_disconnect: Arc<dyn Fn() + Send + Sync>,
}

#[cfg(any(windows, unix))]
impl ConnLoss {
    fn lost(&self) {
        if !self.conn.begin_lost() {
            return; // closed on purpose, or already lost
        }
        // Mark the client dead FIRST (so a concurrent ensure_pty_host can refuse
        // to publish it), stop the other task, fail waiting requests, and only
        // then surface the loss.
        self.alive.store(false, Ordering::Release);
        self.identity_cache.clear();
        self.conn.cancel();
        self.pending.lock().unwrap().clear();
        let binding = self.sessions.lock().unwrap().clone();
        binding.keys.disconnect(binding.channel, binding.epoch);
        (self.on_disconnect)();
    }
}

/// Outcome of trying to reach an already-running host BEFORE ever spawning one.
#[derive(Debug)]
enum OpenOutcome<T> {
    /// Connected to an existing host.
    Connected(T),
    /// No live host reachable and none advertised alive — spawning is safe.
    NoHost,
    /// A discovery record advertises a live host pid, but its endpoint never
    /// opened within the long grace window. Spawning now would mint a DUPLICATE
    /// host and race it for the pipe name (the sleep/wake duplicate-host bug),
    /// so the caller must surface an error instead.
    HostAliveUnreachable,
}

/// Grace window covering the host's disconnect→re-accept cycle (a fresh pipe
/// instance only exists once the host notices the old connection died and
/// accepts again). Retrying open for a moment prevents spawning a duplicate
/// during that window.
const OPEN_GRACE_SHORT: std::time::Duration = std::time::Duration::from_secs(2);
/// Longer window used while a discovery record says the host pid is ALIVE:
/// never give up into a spawn while the survivor exists.
const OPEN_GRACE_LONG: std::time::Duration = std::time::Duration::from_secs(10);
const OPEN_GRACE_STEP: std::time::Duration = std::time::Duration::from_millis(200);

/// Retry `try_open` until it succeeds or a grace window elapses. While
/// `record_pid_alive()` reports a live advertised host the LONG window applies
/// and expiry means `HostAliveUnreachable` (never spawn); otherwise the SHORT
/// window applies and expiry means `NoHost` (spawning is safe). Injected
/// closures keep this testable without a real pipe; `try_open` is async so the
/// Unix socket connect never blocks a worker thread.
async fn open_with_grace<T, TryOpen, Fut, PidAlive>(
    mut try_open: TryOpen,
    mut record_pid_alive: PidAlive,
    short_window: std::time::Duration,
    long_window: std::time::Duration,
    step: std::time::Duration,
) -> OpenOutcome<T>
where
    TryOpen: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::io::Result<T>>,
    PidAlive: FnMut() -> bool,
{
    let start = tokio::time::Instant::now();
    loop {
        if let Ok(c) = try_open().await {
            return OpenOutcome::Connected(c);
        }
        let elapsed = start.elapsed();
        if record_pid_alive() {
            if elapsed >= long_window {
                return OpenOutcome::HostAliveUnreachable;
            }
        } else if elapsed >= short_window {
            return OpenOutcome::NoHost;
        }
        tokio::time::sleep(step).await;
    }
}

/// Probe for "the advertised host pid is a live `termflow-pty-host` process"
/// (name check guards against pid reuse). Throttled to one real OS query per
/// second — the grace loop ticks every 200ms and a per-tick sysinfo refresh
/// would be wasted work on an async worker thread (review 007 F-4). The
/// `System` is reused across probes.
fn live_host_probe(record_pid: Option<u32>) -> impl FnMut() -> bool {
    use sysinfo::{Pid, ProcessesToUpdate, System};
    let mut sys = System::new();
    let mut last_check: Option<std::time::Instant> = None;
    let mut last_alive = false;
    move || {
        let Some(pid) = record_pid else { return false };
        let now = std::time::Instant::now();
        let stale = last_check
            .map(|t| now.duration_since(t) >= std::time::Duration::from_secs(1))
            .unwrap_or(true);
        if stale {
            last_check = Some(now);
            let target = Pid::from_u32(pid);
            sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
            // Linux truncates comm names to 15 chars (TASK_COMM_LEN), so the
            // full "termflow-pty-host" literal would false-negative there and
            // silently disable the duplicate-spawn guard — match the truncated
            // prefix, and accept a full exe-path basename match as well.
            last_alive = sys
                .process(target)
                .map(|p| {
                    host_image_matches(p.name(), p.exe())
                })
                .unwrap_or(false);
        }
        last_alive
    }
}

fn host_image_matches(name: &std::ffi::OsStr, exe: Option<&std::path::Path>) -> bool {
    name.to_string_lossy().starts_with("termflow-pty-ho")
        || exe.and_then(|p| p.file_name())
            .is_some_and(|n| n.to_string_lossy().starts_with("termflow-pty-host"))
}

/// Connect to the sidecar's pipe, spawning it (detached, breaking away from any
/// kill-on-close job) if it isn't already running. `record_pid` is the pid a
/// discovery record advertised (None = no record): while that pid is alive a
/// failed open retries instead of spawning, so a surviving host's re-accept
/// window can never race us into a duplicate host.
#[cfg(windows)]
pub async fn connect_or_spawn(
    sidecar: &std::path::Path,
    build_id: Option<&str>,
    pipe: &str,
    token: &str,
    record_pid: Option<u32>,
    deps: PtyHostDeps,
) -> std::io::Result<(PtyHostClient, HostConnectionOrigin)> {
    use std::time::Duration;
    use tokio::net::windows::named_pipe::ClientOptions;

    let mut survives = true;
    let outcome = open_with_grace(
        || std::future::ready(ClientOptions::new().open(pipe)),
        live_host_probe(record_pid),
        OPEN_GRACE_SHORT,
        OPEN_GRACE_LONG,
        OPEN_GRACE_STEP,
    )
    .await;
    let (conn, origin) = match outcome {
        OpenOutcome::Connected(c) => {
            // An already-running host (possibly spawned by a PREVIOUS app
            // version — this is the update-survival adoption path).
            log::info!("[HOTSWAP] adopted already-running pty-host on {pipe}");
            (c, HostConnectionOrigin::Adopted)
        }
        OpenOutcome::HostAliveUnreachable => {
            log::warn!(
                "[HOTSWAP] pty-host pid {:?} is alive but {pipe} never opened; \
                 REFUSING to spawn a duplicate host",
                record_pid
            );
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "a running pty-host is unreachable; not spawning a duplicate",
            ));
        }
        OpenOutcome::NoHost => {
            // No sidecar yet → spawn it, then retry-connect with backoff.
            log::info!("[HOTSWAP] no pty-host on {pipe}; spawning {}", sidecar.display());
            let paths = current_host_paths();
            survives = spawn_sidecar_detached(sidecar, build_id, pipe, token,
                paths.record.as_deref(), paths.log.as_deref())?;
            let mut conn = None;
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(150)).await;
                if let Ok(c) = ClientOptions::new().open(pipe) {
                    conn = Some(c);
                    break;
                }
            }
            (conn.ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "pty-host sidecar did not open its pipe",
                )
            })?, HostConnectionOrigin::SpawnedHere)
        }
    };
    let client = wire_pipe_client(conn, deps);
    client
        .survives_hotswap
        .store(survives, std::sync::atomic::Ordering::Release);
    client.note_bundled_fallback(origin, sidecar);
    Ok((client, origin))
}

/// Wire a client over an opened pipe and record which process serves it. Every
/// Windows connection goes through here, so a host adopted without being started
/// (an older one left running) still has its origin found. Asked of the live
/// connection, not a record: a record-less legacy host still has a pipe.
#[cfg(windows)]
pub(crate) fn wire_pipe_client(
    conn: tokio::net::windows::named_pipe::NamedPipeClient,
    deps: PtyHostDeps,
) -> PtyHostClient {
    use std::os::windows::io::AsRawHandle;
    let server_pid = exe_origin::server_pid_of_pipe(conn.as_raw_handle());
    let (rd, wr) = tokio::io::split(conn);
    let client = wire_client(rd, wr, deps);
    client.exe_origin.set_server_pid(server_pid);
    client
}

/// Spawn the sidecar detached from the GUI's lifetime. Returns whether it broke
/// away from a job (i.e. whether hot-swap survival can be trusted). Falls back
/// to spawning WITHOUT breakaway (still runs, but won't survive a kill-on-close
/// job) rather than failing outright.
#[cfg(windows)]
fn spawn_sidecar_detached(
    sidecar: &std::path::Path,
    build_id: Option<&str>,
    pipe: &str,
    token: &str,
    record: Option<&std::path::Path>,
    log_path: Option<&std::path::Path>,
) -> std::io::Result<bool> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    // NOTE: deliberately NOT CREATE_NEW_PROCESS_GROUP. Microsoft documents that
    // flag as "CTRL+C signals will be disabled for all processes within the new
    // process group", and that group is every DESCENDANT of the root. Since the
    // host spawns all hosted shells, that made every shell — and every child
    // under it (bun/node/vite/...) — inherit "ignore Ctrl+C", so a raw \x03 hit
    // ConPTY but conhost never raised CTRL_C_EVENT and no foreground program
    // could be interrupted. (An idle PowerShell prompt still LOOKED fine because
    // PSReadLine aborts the input line off the keypress itself, no signal
    // involved.) DETACHED_PROCESS already gives us console detachment and
    // CREATE_BREAKAWAY_FROM_JOB the job independence hot-swap survival needs, so
    // the process-group flag bought nothing here and cost Ctrl+C entirely.

    // Run with CWD set to the host's own (update-stable) dir, never inheriting a
    // CWD inside the app payload — Velopack treats a process whose CWD is inside
    // the swapped `current\` tree as an update blocker it may kill (design §10.1).
    let workdir = sidecar.parent().map(std::path::Path::to_path_buf);
    // Capture the sidecar's diagnostics. These previously went to Stdio::null(),
    // which made the host completely undiagnosable from the app side — every
    // warning it prints (failed job breakaway, serve errors, a failed CTRL+C
    // restore) vanished. Point them at a per-channel log file in the same
    // update-stable dir instead; truncated on each spawn, so it stays small.
    // Only lifecycle/error lines are written here — never session I/O.
    let base = move || {
        let mut c = Command::new(sidecar);
        c.env("TERMFLOW_PTY_PIPE", pipe)
            .env("TERMFLOW_PTY_TOKEN", token)
            .stdin(Stdio::null());
        if let Some(build_id) = build_id {
            c.env("TERMFLOW_PTY_BUILD_ID", build_id);
        }
        match log_path.and_then(|p| std::fs::File::create(p).ok()) {
            Some(f) => {
                c.stdout(f.try_clone().expect("clone log file handle"));
                c.stderr(f);
            }
            None => {
                c.stdout(Stdio::null());
                c.stderr(Stdio::null());
            }
        }
        // RP-2: tell the host where to advertise itself (discovery record).
        if let Some(rp) = record {
            c.env("TERMFLOW_PTY_RECORD", rp);
        }
        if let Some(ref wd) = workdir {
            c.current_dir(wd);
        }
        c
    };

    // Prefer breaking away from any kill-on-close job so the sidecar outlives
    // the GUI. If the job denies breakaway, CreateProcess fails with that flag;
    // fall back to a non-broken-away spawn and report survival as unavailable.
    match base()
        .creation_flags(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
    {
        Ok(child) => {
            unarmed_hold::note_started_here(child.id());
            log::info!("[HOTSWAP] pty-host spawned WITH job breakaway (update-survivable)");
            Ok(true)
        }
        Err(_) => {
            let child = base()
                .creation_flags(DETACHED_PROCESS)
                .spawn()?;
            unarmed_hold::note_started_here(child.id());
            log::warn!(
                "pty-host: spawned WITHOUT job breakaway; hot-swap survival not guaranteed"
            );
            Ok(false)
        }
    }
}

/// Capture kernel evidence before splitting any outbound host socket.
#[cfg(unix)]
pub(crate) fn wire_unix_host_client(conn: tokio::net::UnixStream, deps: PtyHostDeps) -> PtyHostClient {
    #[cfg(target_os = "macos")]
    let (peer_pid, peer_token) = (macos_spawn::peer_pid(&conn), macos_spawn::peer_token(&conn));
    #[cfg(target_os = "linux")]
    let peer_pid = conn.peer_cred().ok().and_then(|cred| cred.pid()).and_then(|pid| u32::try_from(pid).ok());
    let (rd, wr) = tokio::io::split(conn);
    let client = wire_client(rd, wr, deps);
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    client.exe_origin.set_server_pid(peer_pid);
    #[cfg(target_os = "macos")]
    {
        *client.peer_token.lock().unwrap_or_else(|e| e.into_inner()) = peer_token;
    }
    client
}

/// Connect to the sidecar's Unix socket, spawning it (detached into its own
/// session via `setsid`) if it isn't already running. Mirrors the Windows path:
/// grace-window try-connect (never duplicating a live advertised host) → spawn
/// + retry-connect with backoff.
#[cfg(unix)]
pub async fn connect_or_spawn(
    sidecar: &std::path::Path,
    build_id: Option<&str>,
    pipe: &str, // socket path on Unix
    token: &str,
    record_pid: Option<u32>,
    deps: PtyHostDeps,
) -> std::io::Result<(PtyHostClient, HostConnectionOrigin)> {
    use std::time::Duration;
    use tokio::net::UnixStream;

    #[cfg(not(target_os = "macos"))]
    let mut survives = true;
    #[cfg(target_os = "macos")]
    let survives = true;
    #[cfg(target_os = "macos")]
    let mut spawned = None;
    let outcome = open_with_grace(
        || UnixStream::connect(pipe),
        live_host_probe(record_pid),
        OPEN_GRACE_SHORT,
        OPEN_GRACE_LONG,
        OPEN_GRACE_STEP,
    )
    .await;
    let (conn, origin) = match outcome {
        OpenOutcome::Connected(c) => {
            // An already-running host (possibly spawned by a PREVIOUS app
            // version — this is the update-survival adoption path).
            log::info!("[HOTSWAP] adopted already-running pty-host on {pipe}");
            (c, HostConnectionOrigin::Adopted)
        }
        OpenOutcome::HostAliveUnreachable => {
            log::warn!(
                "[HOTSWAP] pty-host pid {:?} is alive but {pipe} never opened; \
                 REFUSING to spawn a duplicate host",
                record_pid
            );
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "a running pty-host is unreachable; not spawning a duplicate",
            ));
        }
        OpenOutcome::NoHost => {
            // No sidecar yet → spawn it, then retry-connect with backoff.
            log::info!("[HOTSWAP] no pty-host on {pipe}; spawning {}", sidecar.display());
            let paths = current_host_paths();
            #[cfg(target_os = "macos")]
            {
                let started = macos_spawn::spawn_sidecar_detached(sidecar, build_id, pipe, token,
                    paths.record.as_deref(), paths.log.as_deref())?;
                unarmed_hold::note_started_here(started.pid);
                spawned = Some(started);
            }
            #[cfg(not(target_os = "macos"))]
            {
                survives = spawn_sidecar_detached(sidecar, build_id, pipe, token,
                    paths.record.as_deref(), paths.log.as_deref())?;
            }
            let mut conn = None;
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(150)).await;
                if let Ok(c) = UnixStream::connect(pipe).await {
                    conn = Some(c);
                    break;
                }
            }
            (conn.ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "pty-host sidecar did not open its socket",
                )
            })?, HostConnectionOrigin::SpawnedHere)
        }
    };
    let client = wire_unix_host_client(conn, deps);
    #[cfg(target_os = "macos")]
    {
        let peer_pid = client.server_pid();
        let permission_identity = macos_spawn::identity_for_peer(spawned, peer_pid);
        *client.permission_identity.lock().unwrap_or_else(|e| e.into_inner()) = peer_pid.zip(permission_identity);
    }
    client
        .survives_hotswap
        .store(survives, std::sync::atomic::Ordering::Release);
    client.note_bundled_fallback(origin, sidecar);
    Ok((client, origin))
}

/// Spawn the sidecar detached into its own session so a GUI exit (or a `SIGHUP`
/// to the GUI's process group) cannot reach it. Returns whether detachment is
/// trusted for hot-swap. On Unix there is no job-object trap: a successful spawn
/// implies a successful `setsid`, so survival is trusted (and the sidecar
/// re-verifies via `assert_survivable` and refuses to arm if it somehow isn't a
/// session leader).
#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_sidecar_detached(
    sidecar: &std::path::Path,
    build_id: Option<&str>,
    pipe: &str,
    token: &str,
    record: Option<&std::path::Path>,
    log_path: Option<&std::path::Path>,
) -> std::io::Result<bool> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    // Run with CWD set to the host's own (update-stable) dir, never inheriting a
    // CWD inside the app payload — a Velopack swap of the payload must not
    // disrupt the running host (design §10.1).
    let workdir = sidecar.parent().map(std::path::Path::to_path_buf);
    if log_path.is_some() {
        endpoints::ensure_socket_parent(pipe)?;
    }
    let mut c = Command::new(sidecar);
    c.env("TERMFLOW_PTY_PIPE", pipe)
        .env("TERMFLOW_PTY_TOKEN", token)
        .stdin(Stdio::null());
    match log_path.and_then(|p| std::fs::File::create(p).ok()) {
        Some(f) => { c.stdout(f.try_clone()?); c.stderr(f); }
        None => { c.stdout(Stdio::null()); c.stderr(Stdio::null()); }
    }
    if let Some(build_id) = build_id {
        c.env("TERMFLOW_PTY_BUILD_ID", build_id);
    }
    // RP-2: tell the host where to advertise itself (discovery record).
    if let Some(rp) = record {
        c.env("TERMFLOW_PTY_RECORD", rp);
    }
    if let Some(ref wd) = workdir {
        c.current_dir(wd);
    }
    // Only `setsid` runs in pre_exec — it is async-signal-safe (dual-review H2).
    // We deliberately do NOT touch signal dispositions here; exec resets them,
    // so the sidecar and its future PTY children start with defaults (no
    // inherited SIGHUP-ignore). If setsid fails the child aborts before exec and
    // `spawn()` returns the error, so the caller falls back to in-process.
    unsafe {
        c.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = c.spawn()?;
    unarmed_hold::note_started_here(child.id());
    Ok(true)
}

/// Stub for exotic targets that are neither Windows nor Unix. `enabled()` is
/// always false there, so this is never reached at runtime.
#[cfg(not(any(windows, unix)))]
pub async fn connect_or_spawn(
    _sidecar: &std::path::Path,
    _build_id: Option<&str>,
    _pipe: &str,
    _token: &str,
    _record_pid: Option<u32>,
    _deps: PtyHostDeps,
) -> std::io::Result<(PtyHostClient, HostConnectionOrigin)> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "pty-host sidecar is unsupported on this target",
    ))
}

/// Windows named-pipe name for an identity. Pure, so the naming invariant is
/// testable without touching the environment. `id.key()` is `"rel"` for the
/// default identity, so today's name is reproduced byte for byte.
#[cfg(all(windows, test))]
fn pipe_for(user: &str, id: &crate::profile::ProfileIdentity) -> String {
    endpoints::qualified_pipe_for(user, id, None)
}

/// Per-user, per-identity endpoint so two users — or two profiles — on one
/// machine never collide. On Windows this is a named-pipe name; on Unix a socket
/// path in the user's runtime dir. The GUI passes this to the sidecar via
/// `TERMFLOW_PTY_PIPE`, so both agree by construction (the sidecar creates the
/// socket's parent dir on bind).
pub fn resolve_pipe() -> String {
    current_host_paths().endpoint
}

/// Per-user runtime directory for the Unix socket, mirroring the sidecar's
/// `socket_unix::runtime_dir`: `$XDG_RUNTIME_DIR/termflow` (Linux), else
/// `$TMPDIR/termflow` (macOS), else `/tmp/termflow-<user>`. The sidecar creates
/// and 0700-secures it on bind.
#[cfg(unix)]
fn unix_runtime_dir() -> String {
    if let Some(d) = std::env::var_os("XDG_RUNTIME_DIR") {
        if !d.is_empty() {
            return format!("{}/termflow", d.to_string_lossy().trim_end_matches('/'));
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(d) = std::env::var_os("TMPDIR") {
        if !d.is_empty() {
            return format!("{}/termflow", d.to_string_lossy().trim_end_matches('/'));
        }
    }
    let user = std::env::var("USER").unwrap_or_else(|_| "user".to_string());
    format!("/tmp/termflow-{user}")
}

fn token_from_env() -> Option<String> {
    std::env::var("TERMFLOW_PTY_TOKEN").ok().filter(|t| !t.is_empty())
}

/// A launch token shared by all app instances (persisted to a per-user temp
/// file) so a hot-swapped instance can still arm the SAME running sidecar.
/// Created on first use. Same trust scope as the owner-only pipe.
///
/// Only the seed for a host's own token: see [`resolve_token_for`], which a connection to
/// a host must use.
pub fn resolve_token() -> String {
    if let Some(token) = token_from_env() {
        return token;
    }
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".to_string());
    let path = std::env::temp_dir().join(format!("termflow-pty-host-{user}.token"));
    // The token authorizes ArmDetach (control of the sidecar), so it must never
    // be world-readable on a shared /tmp. Tighten an existing file to 0600 first
    // (upgrade from a pre-hardening version); no-op if absent.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let t = existing.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    let token = uuid::Uuid::new_v4().to_string();
    write_token_owner_only(&path, &token);
    token
}

/// Persist the launch token owner-only. On Unix create it `0600` so no other
/// user can read the `ArmDetach` secret; on Windows `temp_dir()` is already a
/// per-user location, so a plain write suffices.
fn write_token_owner_only(path: &std::path::Path, token: &str) {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        match std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
        {
            Ok(mut f) => {
                let _ = f.write_all(token.as_bytes());
            }
            Err(_) => {
                let _ = std::fs::write(path, token); // best-effort fallback
            }
        }
    }
    #[cfg(windows)]
    {
        let _ = std::fs::write(path, token);
    }
}

/// Host binary filename for the current platform.
fn host_binary_name() -> &'static str {
    if cfg!(windows) {
        "termflow-pty-host.exe"
    } else {
        "termflow-pty-host"
    }
}

/// The per-user, **update-stable** runtime dir the host is installed into and
/// executed from — deliberately OUTSIDE anything an installer or updater ever
/// touches. Keyed by the app identifier (`app.termflow.desktop`, the same dir
/// Tauri uses for logs/app-data), NOT the Velopack install root:
///
/// C1 (design 003 §10.1, proven live in the 0.1.0→0.1.1 RP-0 run): Velopack's
/// `Update.exe apply --root %LOCALAPPDATA%\TermFlow` kills every process running
/// from under the install ROOT before swapping — not just `current\`. The
/// previous `%LOCALAPPDATA%\TermFlow\host\…` location was inside that kill zone,
/// so an armed host died with the update anyway. `Setup.exe` likewise renames
/// the whole root (rollback), which a running host inside it blocks.
///
/// Old copies under the previous location are simply orphaned (the Windows
/// uninstaller removes the root; dev/mac copies are a few MB) — the stable pipe
/// name means a still-running old-dir host keeps working regardless.
/// Qualified by the full profile identity so dev/release — and two profiles, and
/// a normal instance beside an elevated one — never collide.
///
/// Scoping the pipe alone was NOT enough (plan 011 rev 1's blocking bug):
/// `ensure_pty_host_inner` reads the record here and, on `ConnectPlan::Bootstrap`,
/// substitutes the record's advertised endpoint for the computed pipe
/// (`state.rs:712-729`) — so an unscoped record redirected profile B straight
/// onto profile A's host.
pub fn runtime_host_dir() -> Option<std::path::PathBuf> {
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME")
            .map(|h| std::path::PathBuf::from(h).join("Library").join("Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|h| std::path::PathBuf::from(h).join(".local").join("share"))
            })
    }?;
    Some(record_dir_for(&base, crate::profile::current()))
}

/// Pure form of [`runtime_host_dir`], so the identity-scoping invariant can be
/// asserted without an environment.
fn record_dir_for(
    base: &std::path::Path,
    id: &crate::profile::ProfileIdentity,
) -> std::path::PathBuf {
    base.join("app.termflow.desktop").join("host").join(id.key())
}

/// Tests for the quit-path disarm contract. `disarm` is the last thing that
/// stands between a user-confirmed Exit and a host that Holds instead of tearing
/// down, so "did it actually land?" has to be answerable — a fire-and-forget
/// disarm that silently lost its request looks exactly like a successful one.
#[cfg(test)]
mod disarm_tests;

#[cfg(test)]
mod runtime_dir_tests;

#[cfg(test)]
mod discovery_tests;

#[cfg(test)]
pub(crate) mod conn_tests;
#[cfg(test)]
mod counter_tests;
#[cfg(test)]
mod sink_tests;

#[cfg(test)]
mod exe_origin_tests;

#[cfg(test)]
mod real_host_tests;
#[cfg(test)]
#[path = "pty_host_client/real_process_tests.rs"]
pub(crate) mod real_process;

#[cfg(test)]
pub(crate) mod test_dirs;

/// Where the running host advertises itself (RP-2 discovery). Lives in the
/// update-stable runtime dir (per-user + per-identity, matching the pipe name's
/// scope) so it survives updates alongside the host itself. Absent file ⇒
/// legacy host or none running.
///
/// The sidecar never computes this path — the GUI passes it as
/// `TERMFLOW_PTY_RECORD`, so scoping it here scopes the writer too.
pub fn record_path() -> Option<std::path::PathBuf> {
    current_host_paths().record
}

/// SHA-256 of a file's bytes.
fn sha256_file(path: &std::path::Path) -> std::io::Result<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path)?;
    let mut h = Sha256::new();
    h.update(&bytes);
    Ok(h.finalize().into())
}

/// First 8 bytes of a digest as hex (16 chars) — enough to key the install dir.
fn hex16(digest: &[u8; 32]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(16);
    for b in &digest[..8] {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Files of the modern-ConPTY pair (plan 049) staged under `<dir>/conpty/`.
#[cfg(windows)]
const CONPTY_FILES: [&str; 2] = [
    termflow_pty_protocol::conpty::DLL,
    termflow_pty_protocol::conpty::HOST,
];
#[cfg(not(windows))]
const CONPTY_FILES: [&str; 0] = [];

/// Where the shipped ConPTY pair lives for this app (Windows only).
fn bundled_conpty_source() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    {
        if termflow_pty_protocol::conpty::disabled() {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        return termflow_pty_protocol::conpty::bundled_source(exe.parent()?);
    }
    #[cfg(not(windows))]
    None
}

/// Digest keying the install dir: the host alone, or — when a ConPTY pair ships —
/// host + `conpty.dll` + `OpenConsole.exe`, so a ConPTY bump gets a fresh dir.
fn install_key(
    host: &[u8; 32],
    conpty_src: Option<&std::path::Path>,
) -> std::io::Result<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let Some(dir) = conpty_src else { return Ok(*host) };
    let mut h = Sha256::new();
    h.update(host);
    for f in CONPTY_FILES {
        h.update(sha256_file(&dir.join(f))?);
    }
    Ok(h.finalize().into())
}

/// True when `<dir>/conpty/` holds exactly the pair from `src_dir`.
fn conpty_staged_intact(dir: &std::path::Path, src_dir: &std::path::Path) -> bool {
    CONPTY_FILES.iter().all(|f| {
        match (sha256_file(&src_dir.join(f)), sha256_file(&dir.join("conpty").join(f))) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    })
}

/// Stage the ConPTY pair into `<dir>/conpty/` as a unit: copy into a private
/// `conpty.staging-*` sibling, verify every hash, then publish with ONE directory
/// rename, so a reader never sees half a pair. The published directory is never
/// deleted in place: a running host may have `conpty.dll` mapped, and a racing
/// stager may just have published it. A damaged leftover is renamed aside (which
/// fails harmlessly while it is in use); the loader independently refuses any
/// `conpty/` that is not exactly the pinned pair, so a failure here degrades to
/// the bundled pair or inbox ConPTY rather than loading something untrusted.
fn stage_conpty_into(dir: &std::path::Path, src_dir: &std::path::Path) -> std::io::Result<()> {
    if conpty_staged_intact(dir, src_dir) {
        return Ok(());
    }
    let staging = dir.join(format!("conpty.staging-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging)?;
    let result = (|| {
        for f in CONPTY_FILES {
            std::fs::copy(src_dir.join(f), staging.join(f))?;
            if sha256_file(&src_dir.join(f))? != sha256_file(&staging.join(f))? {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "pty-host: staged ConPTY file hash did not match source",
                ));
            }
        }
        let final_dir = dir.join("conpty");
        if final_dir.exists() && !conpty_staged_intact(dir, src_dir) {
            let stale = dir.join(format!("conpty.stale-{}", uuid::Uuid::new_v4()));
            std::fs::rename(&final_dir, &stale)?;
            let _ = std::fs::remove_dir_all(&stale);
        }
        match std::fs::rename(&staging, &final_dir) {
            Ok(()) => Ok(()),
            // Lost a race: another instance published first. Fine if it is the pair.
            Err(_) if conpty_staged_intact(dir, src_dir) => Ok(()),
            Err(e) => Err(e),
        }
    })();
    let _ = std::fs::remove_dir_all(&staging); // no-op after a successful rename
    result
}

/// Install the host binary into `base/<hash>/<name>`, idempotently and
/// atomically, verifying the copy's hash matches the source. Returns the
/// installed path. Split out (base as a param) so it is unit-testable without
/// touching the real per-user runtime dir.
fn install_host_into(
    src: &std::path::Path,
    base: &std::path::Path,
) -> std::io::Result<std::path::PathBuf> {
    install_host_with_conpty(src, base, bundled_conpty_source().as_deref())
}

fn install_host_with_conpty(
    src: &std::path::Path,
    base: &std::path::Path,
    conpty_src: Option<&std::path::Path>,
) -> std::io::Result<std::path::PathBuf> {
    let digest = sha256_file(src)?;
    let dir = base.join(hex16(&install_key(&digest, conpty_src)?));
    let name = host_binary_name();
    let dest = dir.join(name);

    // Idempotent: an intact prior copy (matching hash) is reused as-is.
    if dest.exists() {
        if let Ok(d) = sha256_file(&dest) {
            if d == digest {
                if let Some(c) = conpty_src {
                    if let Err(e) = stage_conpty_into(&dir, c) {
                        log::warn!("pty-host: could not stage ConPTY ({e}); the host will use the bundled pair or inbox ConPTY");
                    }
                }
                return Ok(dest);
            }
        }
    }

    std::fs::create_dir_all(&dir)?;
    // Copy to a temp name in the SAME dir, then rename over — so a reader never
    // sees a half-written binary, and a locked/running old copy doesn't block us.
    let tmp = dir.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    std::fs::copy(src, &tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&tmp)?.permissions();
        perms.set_mode(0o700); // owner rwx only
        std::fs::set_permissions(&tmp, perms)?;
    }
    // Integrity: verify the copy before publishing it.
    if sha256_file(&tmp)? != digest {
        let _ = std::fs::remove_file(&tmp);
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "pty-host: installed copy hash did not match source",
        ));
    }
    // Stage the ConPTY pair BEFORE the host becomes visible: the host's presence
    // is the idempotence marker, so a crash here re-stages next launch. A failure
    // is non-fatal — the host falls back to inbox ConPTY.
    if let Some(c) = conpty_src {
        if let Err(e) = stage_conpty_into(&dir, c) {
            log::warn!("pty-host: could not stage ConPTY ({e}); the host will use the bundled pair or inbox ConPTY");
        }
    }
    // TODO(RP-9/signing): in release, Authenticode/codesign-verify `dest` here
    // before it is ever executed. In dev the bundled host is unsigned.
    std::fs::rename(&tmp, &dest)?;
    Ok(dest)
}

/// Resolve the host path to run: locate the bundled/dev host, then install it
/// into the update-stable runtime dir and return THAT path. On any install
/// failure, fall back to the bundled path so terminals still work (they just
/// won't survive an update that swaps the payload).
pub fn resolve_host_path() -> Option<std::path::PathBuf> {
    resolve_host_launch().map(|launch| launch.path)
}

/// The exact descriptor used for both the host hash and `Command::new`.  The
/// full digest is retained: the runtime directory uses only its first 8 bytes.
/// A hash failure or missing source has no descriptor and callers must not
/// claim that a host is current.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostLaunch {
    pub path: std::path::PathBuf,
    pub build_id: Option<String>,
    /// Install-directory identity includes the host and the staged ConPTY pair.
    /// Bundled fallback has no stable generation.
    pub generation: Option<String>,
}

pub fn resolve_host_launch() -> Option<HostLaunch> {
    let src = resolve_bundled_host_path()?;
    #[cfg(target_os = "macos")]
    let launch = resolve_macos_launch(src, runtime_host_dir().as_deref())?;
    #[cfg(not(target_os = "macos"))]
    let launch = resolve_launch_from(src, runtime_host_dir().as_deref());
    endpoints::pin_current_paths(launch.generation.as_deref());
    endpoints::pin_current_generation(launch.generation.as_deref());
    Some(launch)
}

#[cfg(any(not(target_os = "macos"), debug_assertions, test))]
fn resolve_launch_from(src: std::path::PathBuf, base: Option<&std::path::Path>) -> HostLaunch {
    let mut generation = None;
    let path = match base {
        Some(base) => match install_host_into(&src, base) {
            Ok(dest) => {
                generation = dest.parent().and_then(|p| p.file_name())
                    .map(|g| g.to_string_lossy().into_owned());
                dest
            }
            Err(e) => {
                log::warn!(
                    "pty-host: could not install host into runtime dir ({e}); \
                     running from bundled path (won't survive a payload swap)"
                );
                src
            }
        },
        None => {
            log::warn!("pty-host: no per-user runtime dir; running from bundled path");
            src
        }
    };
    let build_id = sha256_file(&path).map(|digest| hex_full(&digest)).map_err(|e| {
        log::warn!(
            "pty-host: could not read build identity for {} ({e}); adopting or launching unverified",
            path.display()
        );
        e
    }).ok();
    HostLaunch { path, build_id, generation }
}

#[cfg(target_os = "macos")]
fn resolve_macos_launch(src: std::path::PathBuf, base: Option<&std::path::Path>) -> Option<HostLaunch> {
    let bundle = src.parent().and_then(|p| p.parent()).and_then(|p| p.parent())
        .filter(|p| p.file_name() == Some(std::ffi::OsStr::new("TermFlow Host.app")));
    match bundle {
        Some(bundle) => resolve_bundle_launch(&src, bundle, base, bundle_staging::validate_source, bundle_staging::install_host_bundle_into),
        None => {
            #[cfg(debug_assertions)]
            {
                log::warn!("[HOTSWAP] debug bare host override: bundle validation skipped");
                Some(resolve_launch_from(src, base))
            }
            #[cfg(not(debug_assertions))]
            { None }
        }
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn resolve_bundle_launch(
    src: &std::path::Path,
    bundle: &std::path::Path,
    base: Option<&std::path::Path>,
    validate: impl Fn(&std::path::Path) -> std::io::Result<String>,
    install: impl Fn(&std::path::Path, &std::path::Path) -> std::io::Result<bundle_staging::StagedHost>,
) -> Option<HostLaunch> {
    // Never fall back to a source which has not itself passed the full check.
    let build_id = match validate(bundle) {
        Ok(id) => id,
        Err(e) => { log::warn!("[HOTSWAP] helper rejected: {e}"); return None; }
    };
    if let Some(base) = base {
        match install(bundle, base) {
            Ok(staged) => return Some(HostLaunch { path: staged.exe, build_id: Some(staged.build_id), generation: Some(staged.generation) }),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                log::warn!("[HOTSWAP] helper validation failed: {e}");
                return None;
            }
            Err(e) => log::warn!("[HOTSWAP] staging I/O failed ({e}); validating bundled fallback"),
        }
    }
    // The source may have changed during staging; verify again before using it.
    let current_id = validate(bundle).ok()?;
    if current_id != build_id { return None; }
    log::warn!("[HOTSWAP] running bundled helper; host cannot survive payload replacement");
    Some(HostLaunch { path: src.to_path_buf(), build_id: Some(current_id), generation: None })
}

fn hex_full(digest: &[u8; 32]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(64);
    for b in digest { let _ = write!(s, "{b:02x}"); }
    s
}

/// What to do with a (possibly running) host, decided from its discovery record
/// BEFORE touching the wire — so a new app never speaks an incompatible protocol
/// at a legacy host and never force-kills sessions it can't control (C3/C4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectPlan {
    /// No record → a legacy (v1) host may be on the well-known endpoint, or none
    /// is running. Speak v1 directly (no bootstrap); spawn a host if none.
    LegacyOrNone,
    /// Compatible new host: connect `endpoint`, do the bootstrap handshake, speak
    /// the negotiated frame `version`.
    Bootstrap {
        endpoint: String,
        version: u16,
        instance_id: u128,
        host_caps: u32,
        lifecycle: HostRetention,
    },
    /// A new host is running but shares NO protocol version with us. Do NOT
    /// force-kill its sessions — coexist read-only / banner (design §10.3/§10.4).
    Incompatible { instance_id: u128 },
}

/// Provenance established by the connect-or-spawn operation, not by discovery.
/// A record names a possible endpoint but cannot attest which process accepted
/// the pipe connection; only this process's successful spawn is confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostConnectionOrigin { SpawnedHere, Adopted }

impl ConnectPlan {
    pub fn retention_for(&self, origin: HostConnectionOrigin) -> HostRetention {
        match origin {
            HostConnectionOrigin::Adopted => HostRetention::Unknown,
            HostConnectionOrigin::SpawnedHere => match self {
                ConnectPlan::Bootstrap { lifecycle, .. } => lifecycle.clone(),
                ConnectPlan::LegacyOrNone | ConnectPlan::Incompatible { .. } => HostRetention::Unknown,
            },
        }
    }
}

/// Three-state lifecycle exposure for app consumers. This is not a capability
/// bit: a bounded policy carries its active retention duration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostRetention {
    Unknown,
    Indefinite,
    Bounded { active_secs: u64 },
}

/// Hash handling for a discovered host.  A mismatched or legacy-unknown host is
/// deliberately adopted when its protocol/capabilities allow it; terminating
/// live terminals to enforce freshness would be the worse failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostBuildDisposition { Current, Stale { observed: String, expected: String }, Unknown }

/// The "close these terminals" warning for a host this connection ADOPTED.
/// A host spawned here is this build's own sidecar, so there is nothing to
/// warn about — judging it by the pre-spawn record (absent) said "no build
/// identity" on every fresh start.
pub fn adopted_host_build_warning(
    origin: HostConnectionOrigin,
    record: Option<&termflow_pty_protocol::HostRecord>,
    expected: Option<&str>,
) -> Option<String> {
    if origin == HostConnectionOrigin::SpawnedHere {
        return None;
    }
    match host_build_disposition(record, expected) {
        HostBuildDisposition::Current => None,
        HostBuildDisposition::Stale { observed, expected } => Some(format!(
            "[HOTSWAP] adopting stale pty-host build {observed} (expected {expected}); close these terminals, then restart TermFlow"
        )),
        HostBuildDisposition::Unknown => Some(
            "[HOTSWAP] adopting pty-host with no build identity; close these terminals, then restart TermFlow".to_string(),
        ),
    }
}

/// The error for a host THIS connection launched whose own record lacks a bit every host of this
/// build advertises: the sidecar beside the app is an older binary than the app (a build that
/// refreshed the app but not its sidecars). Its build id is the launched file's own hash, so
/// `adopted_host_build_warning` can never see this. A record that does not name the serving
/// process says nothing about it, so no error then.
pub fn spawned_host_capability_error(
    origin: HostConnectionOrigin,
    record: Option<&termflow_pty_protocol::HostRecord>,
    server_pid: Option<u32>,
) -> Option<String> {
    if origin != HostConnectionOrigin::SpawnedHere {
        return None;
    }
    let record = record.filter(|r| server_pid == Some(r.pid))?;
    let missing = termflow_pty_protocol::bootstrap::HOST_BASE_CAPABILITIES & !record.capabilities;
    (missing != 0).then(|| format!(
        "[HOTSWAP] the bundled pty-host is older than this app: it lacks capability bits {missing:#x} \
         (advertises {:#x}), so features that need them (SSH) are refused; reinstall or rebuild TermFlow \
         so the host sidecar beside the app matches it",
        record.capabilities
    ))
}

pub fn host_build_disposition(record: Option<&termflow_pty_protocol::HostRecord>, expected: Option<&str>) -> HostBuildDisposition {
    match (record.and_then(|r| r.build_id.as_deref()), expected) {
        (_, None) => HostBuildDisposition::Unknown,
        (Some(observed), Some(expected)) if observed == expected => HostBuildDisposition::Current,
        (Some(observed), Some(expected)) => HostBuildDisposition::Stale { observed: observed.into(), expected: expected.into() },
        (None, Some(_)) => HostBuildDisposition::Unknown,
    }
}

fn advertised_retention(rec: &termflow_pty_protocol::HostRecord) -> HostRetention {
    if rec.capabilities & termflow_pty_protocol::CAP_LIFECYCLE_CONTRACT == 0 {
        return HostRetention::Unknown;
    }
    match rec.lifecycle.as_ref() {
        Some(termflow_pty_protocol::LifecycleContract {
            version: 1,
            retention: termflow_pty_protocol::RetentionPolicy::Indefinite,
        }) => HostRetention::Indefinite,
        Some(termflow_pty_protocol::LifecycleContract {
            version: 1,
            retention: termflow_pty_protocol::RetentionPolicy::Bounded { active_secs },
        }) => HostRetention::Bounded {
            active_secs: *active_secs,
        },
        _ => HostRetention::Unknown,
    }
}

/// Whether a host's discovery record advertises capability `bit`. No record (a legacy host, or
/// none) is a "no": a frame it was never built to decode must not be sent to it.
pub fn host_advertises(record: Option<&termflow_pty_protocol::HostRecord>, bit: u32) -> bool {
    record.is_some_and(|r| r.capabilities & bit != 0)
}

/// [`host_advertises`] for a record that must belong to the process serving the connection: the
/// connection reports a server pid and the record repeats it. A readable record of a host that is
/// gone (its replacement could not publish its own) names another pid and says nothing about this
/// host; a connection whose server pid is unknown cannot vouch for any record.
pub fn host_advertises_served_by(
    record: Option<&termflow_pty_protocol::HostRecord>,
    server_pid: Option<u32>,
    bit: u32,
) -> bool {
    record.is_some_and(|r| server_pid == Some(r.pid)) && host_advertises(record, bit)
}

/// The discovery record the host writes before it serves, read now.
pub(crate) fn read_advertised_record() -> Option<termflow_pty_protocol::HostRecord> {
    record_path().and_then(|p| termflow_pty_protocol::read_record(&p).ok().flatten())
}

/// [`host_advertises_served_by`] for a host THIS connection just launched. The plan was made from
/// the record read BEFORE the launch, which for a fresh host is no record at all (or a dead
/// host's); the host writes its own record before it serves, so by the time the connection is up
/// the file normally holds the answer, and `server_pid` says whether it does.
pub fn spawned_host_advertises(server_pid: Option<u32>, bit: u32) -> bool {
    host_advertises_served_by(read_advertised_record().as_ref(), server_pid, bit)
}

/// An ADOPTED host's verdict for a capability bit: the selected record's (`planned`), unless the
/// connection shows the record names a different process than the one serving it (both pids known
/// and different). An unknown pid on either side leaves the record's verdict as it was. Every
/// adoption asks it: the primary connect (through [`connected_host_advertises`]) and the frozen
/// connect.
pub fn adopted_host_advertises(planned: bool, record_pid: Option<u32>, server_pid: Option<u32>) -> bool {
    planned && !matches!((record_pid, server_pid), (Some(record), Some(server)) if record != server)
}

/// Whether the host a connection ended up on advertises a capability bit.
///
/// A host THIS process launched is judged by the record that names the process serving the
/// connection and by nothing else (`spawned`, called only then; see [`spawned_host_advertises`]).
/// The plan's flags came from the record read BEFORE the launch; when a live host died between that
/// read and the launch, that record is the DEAD host's, and its positive bit must not carry over to
/// a replacement that may not honour it. An ADOPTED host keeps `planned` (see
/// [`adopted_host_advertises`]).
pub fn connected_host_advertises(
    origin: HostConnectionOrigin,
    planned: bool,
    spawned: impl FnOnce() -> bool,
) -> bool {
    match origin {
        HostConnectionOrigin::SpawnedHere => spawned(),
        HostConnectionOrigin::Adopted => planned,
    }
}

/// The one installer of a connection's `CAP_MCP_HOLD` bit, used by both connection sites
/// (`connect_current`, `connect_frozen`). `planned` is the plan's flag (the record read before
/// connecting); `candidate_pid` the pid that record advertised; `server_pid` the process the
/// connection reports; `spawned_record` re-reads the record, called only for a host launched
/// here. A host without the bit is never sent an MCP frame, and no other setter form exists.
pub fn connection_mcp_hold(
    origin: HostConnectionOrigin,
    planned: bool,
    candidate_pid: Option<u32>,
    server_pid: Option<u32>,
    spawned_record: impl FnOnce() -> Option<termflow_pty_protocol::HostRecord>,
) -> bool {
    connection_capability(origin, planned, candidate_pid, server_pid, termflow_pty_protocol::CAP_MCP_HOLD, spawned_record)
}

/// Resolve a connection capability using the selected record for adoption and the
/// serving process's freshly advertised record for a spawn.
pub fn connection_capability(
    origin: HostConnectionOrigin,
    planned: bool,
    candidate_pid: Option<u32>,
    server_pid: Option<u32>,
    capability: u32,
    spawned_record: impl FnOnce() -> Option<termflow_pty_protocol::HostRecord>,
) -> bool {
    connected_host_advertises(
        origin,
        adopted_host_advertises(planned, candidate_pid, server_pid),
        || host_advertises_served_by(spawned_record().as_ref(), server_pid, capability),
    )
}

/// Whether a host's discovery record advertises `CAP_INHERIT_CURSOR`. No record (a legacy
/// host, or none) is a "no": it cannot be asked for a row it was never built to honour.
pub fn host_inherits_cursor(record: Option<&termflow_pty_protocol::HostRecord>) -> bool {
    host_advertises(record, termflow_pty_protocol::CAP_INHERIT_CURSOR)
}

/// [`host_inherits_cursor`] for a record that must belong to the process serving the
/// connection (see [`host_advertises_served_by`]).
pub fn host_inherits_cursor_served_by(
    record: Option<&termflow_pty_protocol::HostRecord>,
    server_pid: Option<u32>,
) -> bool {
    host_advertises_served_by(record, server_pid, termflow_pty_protocol::CAP_INHERIT_CURSOR)
}

/// [`host_inherits_cursor_served_by`] for a host THIS connection just launched (see
/// [`spawned_host_advertises`]).
pub fn spawned_host_inherits_cursor(server_pid: Option<u32>) -> bool {
    spawned_host_advertises(server_pid, termflow_pty_protocol::CAP_INHERIT_CURSOR)
}

/// An ADOPTED host's cursor verdict (see [`adopted_host_advertises`]). Every adoption asks it: the
/// primary connect (through [`connected_host_inherits_cursor`]) and the frozen connect.
pub fn adopted_host_inherits_cursor(planned: bool, record_pid: Option<u32>, server_pid: Option<u32>) -> bool {
    adopted_host_advertises(planned, record_pid, server_pid)
}

/// Whether the host a connection ended up on can be asked for a cursor row (see
/// [`connected_host_advertises`]): a host THIS process launched is judged by its own record
/// (`spawned`, called only then), an ADOPTED host keeps `planned`.
pub fn connected_host_inherits_cursor(
    origin: HostConnectionOrigin,
    planned: bool,
    spawned: impl FnOnce() -> bool,
) -> bool {
    connected_host_advertises(origin, planned, spawned)
}

/// Decide how to connect from an already-read discovery record.
pub fn plan_connection(record: Option<termflow_pty_protocol::HostRecord>) -> ConnectPlan {
    match record {
        None => ConnectPlan::LegacyOrNone,
        Some(rec) => match termflow_pty_protocol::negotiate(
            (
                termflow_pty_protocol::PROTOCOL_MIN,
                termflow_pty_protocol::PROTOCOL_MAX,
            ),
            (rec.proto_min, rec.proto_max),
        ) {
            Some(version) => {
                let lifecycle = advertised_retention(&rec);
                ConnectPlan::Bootstrap {
                    endpoint: rec.endpoint,
                    version,
                    instance_id: rec.instance_id,
                    host_caps: rec.capabilities,
                    lifecycle,
                }
            }
            None => ConnectPlan::Incompatible {
                instance_id: rec.instance_id,
            },
        },
    }
}

/// Locate the *bundled* sidecar binary (the source to install from), in
/// priority order:
/// 1. `TERMFLOW_PTY_HOST_BIN` explicit override — **debug builds only**.
/// 2. Next to the app executable (release / staged).
/// 3. Dev build locations under `pty-host/target/{release,debug}` resolved
///    both relative to the exe (`src-tauri/target/debug/…`) and to the cwd —
///    so `bun run dev` finds it with no env var once the sidecar is built.
///
/// The override is gated to `cfg!(debug_assertions)` because this resolver is
/// shared with `elevated_host::launch` (plan 045): a release build must never
/// let a same-user, persistently-set env var (e.g. `HKCU\Environment`) pick
/// which binary gets run, since for the elevated caller that binary is about
/// to be silently UAC-elevated to High integrity — the UAC dialog gives the
/// user no way to notice a substitution. A debug build's own `cfg!` gate is
/// the whole mitigation; there is no runtime check that could substitute for
/// it here without also breaking the dev workflow the override exists for.
/// Check the release helper without staging, pinning endpoints, or starting a host.
/// Debug builds remain unresolved at cold boot, since they may use bare overrides.
#[cfg(target_os = "macos")]
pub(crate) fn release_helper_unavailable() -> bool {
    if cfg!(debug_assertions) { return false; }
    let Some(exe) = resolve_bundled_host_path() else { return true; };
    let Some(bundle) = exe.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) else { return true; };
    bundle_staging::validate_source(bundle).is_err()
}

pub fn resolve_bundled_host_path() -> Option<std::path::PathBuf> {
    let name = if cfg!(windows) {
        "termflow-pty-host.exe"
    } else {
        "termflow-pty-host"
    };

    // 1. Explicit override, debug builds only — see the doc comment above.
    if cfg!(debug_assertions) {
        if let Ok(p) = std::env::var("TERMFLOW_PTY_HOST_BIN") {
            let pb = std::path::PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }

    #[cfg(target_os = "macos")]
    let helper = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| {
        dir.join("..").join("Helpers").join("TermFlow Host.app").join("Contents/MacOS/termflow-pty-host")
    }));
    #[cfg(target_os = "macos")]
    if !cfg!(debug_assertions) {
        return select_macos_host(helper, false, Vec::new());
    }

    let mut candidates: Vec<std::path::PathBuf> = Vec::new();

    // 2. Next to the app exe (release / staged) and 3a. dev, relative to the exe
    //    (exe is typically at src-tauri/target/{debug,release}/).
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(name)); // staged next to app
            // src-tauri/target/<profile>/ -> ../../pty-host/target/{release,debug}/
            for profile in ["release", "debug"] {
                candidates.push(
                    dir.join("..")
                        .join("..")
                        .join("pty-host")
                        .join("target")
                        .join(profile)
                        .join(name),
                );
            }
        }
    }

    // 3b. Dev, relative to the working directory (repo root or src-tauri).
    if let Ok(cwd) = std::env::current_dir() {
        for base in [
            cwd.join("src-tauri").join("pty-host"),
            cwd.join("pty-host"),
        ] {
            for profile in ["release", "debug"] {
                candidates.push(base.join("target").join(profile).join(name));
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        select_macos_host(helper, true, candidates)
    }
    #[cfg(not(target_os = "macos"))]
    candidates.into_iter().find(|p| p.exists())
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn select_macos_host(helper: Option<std::path::PathBuf>, debug: bool, candidates: Vec<std::path::PathBuf>) -> Option<std::path::PathBuf> {
    helper.filter(|p| p.exists()).or_else(|| {
        if debug { candidates.into_iter().find(|p| p.exists()) } else { None }
    })
}

#[cfg(test)]
mod plan_tests;

#[cfg(test)]
mod mcp_hold_tests;
#[cfg(test)]
mod permission_tests;

#[cfg(test)]
mod install_tests;

#[cfg(test)]
mod grace_tests;

#[cfg(test)]
mod resolve_bundled_host_tests;

fn resp_req(r: &Response) -> u64 {
    match r {
        Response::Spawned { req, .. }
        | Response::SpawnFailed { req, .. }
        | Response::SessionList { req, .. }
        | Response::ArmAck { req, .. }
        | Response::DisarmAck { req }
        | Response::ShutdownAck { req }
        | Response::AttachAck { req, .. }
        | Response::McpHoldAck { req, .. }
        | Response::McpClaimAck { req, .. }
        | Response::McpReleaseAck { req, .. }
        | Response::PermissionStatusReply { req, .. }
        | Response::PermissionRequested { req, .. } => *req,
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use termflow_pty_protocol::{read_frame, write_frame};

    fn deps() -> (
        PtyHostDeps,
        broadcast::Receiver<ChannelPayload>,
        Arc<AtomicU64>,
    ) {
        let (tx, rx) = broadcast::channel(256);
        let produced = Arc::new(AtomicU64::new(0));
        let deps = PtyHostDeps {
            lifecycle_token: "tok".into(),
            output_tx: tx,
            output_produced: produced.clone(),
            on_exit: Arc::new(|_, _, _| {}),
            on_gap: Arc::new(|_| {}),
            on_disconnect: Arc::new(|| {}),
            stream_offsets: Arc::new(dashmap::DashMap::new()),
            // Identity mapping: these tests predate the id split and assert the
            // pipe/framing behaviour, not the routing. A resolver that knows every
            // session keeps them measuring what they were written to measure.
            resolve_process: Arc::new(|k: &str| Some(k.to_string())),
        };
        (deps, rx, produced)
    }

    /// The MCP-hold replies are demultiplexed by `req` like every other reply.
    /// Windows-only: this module is `cfg(all(test, windows))`.
    #[test]
    fn resp_req_correlates_mcp_replies() {
        assert_eq!(
            resp_req(&Response::McpHoldAck { req: 41, accepted: false, reason: Some("no".into()) }),
            41
        );
        assert_eq!(resp_req(&Response::McpClaimAck { req: 42, held: None }), 42);
        assert_eq!(resp_req(&Response::McpReleaseAck { req: 43, was_holding: true }), 43);
        // An existing variant still correlates (the arms were extended, not replaced).
        assert_eq!(resp_req(&Response::DisarmAck { req: 44 }), 44);
    }

    /// Design 014 §A3: the host speaks its own id space and every inbound frame
    /// is translated before it reaches our maps.
    #[test]
    fn route_inbound_maps_a_session_key_to_its_process_id() {
        let got = route_inbound("tb-legacy01", |k| {
            (k == "tb-legacy01").then(|| "pc-live0001".to_string())
        });
        assert_eq!(got.as_deref(), Some("pc-live0001"));
    }

    /// The "never fall back" rule. Echoing the session key back would route a
    /// stale session's bytes into whatever map entry shares its name — the exact
    /// silent mis-routing design 014 exists to remove.
    #[test]
    fn route_inbound_drops_an_unknown_session_rather_than_echoing_it() {
        assert_eq!(route_inbound("tb-ghost001", |_| None), None);
    }

    /// Holds for every terminal created on this build, which is why introducing
    /// the translation is a no-op until the ids actually diverge.
    #[test]
    fn route_inbound_is_identity_while_session_key_equals_process_id() {
        let got = route_inbound("pc-same0001", |k| Some(k.to_string()));
        assert_eq!(got.as_deref(), Some("pc-same0001"));
    }

    /// A migrated terminal: the host still calls it `tb-old`, our maps call it
    /// `pc-new`. Bytes must land on the process id.
    #[test]
    fn route_inbound_translates_a_migrated_sessions_legacy_key() {
        let got = route_inbound("tb-old00001", |k| {
            (k == "tb-old00001").then(|| "pc-new00001".to_string())
        });
        assert_eq!(got.as_deref(), Some("pc-new00001"), "a migrated session must still route");
    }

    #[tokio::test]
    async fn stdout_frames_reach_output_tx_and_bump_watchdog() {
        // Wire the client to one end of a duplex; feed Stdout from the other.
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        let (crd, cwr) = tokio::io::split(client_side);
        let (mut srd, mut swr) = tokio::io::split(server_side);

        let (deps, mut rx, produced) = deps();
        let offsets = deps.stream_offsets.clone();
        let client = wire_client(crd, cwr, deps);
        let keys = crate::state::HostKeys::default();
        let channel = crate::elevated_host::HostChannel::Primary;
        client.bind_sessions(&keys, channel, 1);
        let (stage, _) = keys.stage(channel, "t1", crate::state::StageMode::Spawn).unwrap();
        assert!(keys.publish(&stage, "t1", 1));
        assert!(keys.complete(&stage, "t1"));

        // Server pushes a Stdout frame to the client.
        write_frame(
            &mut swr,
            &Frame::Data(Data::Stdout {
                tab_id: "t1".into(),
                offset: 100,
                bytes: b"hello".to_vec(),
            }),
        )
        .await
        .unwrap();

        let payload = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(payload.id, "t1");
        assert_eq!(payload.data, b"hello");
        assert!(produced.load(Ordering::Relaxed) >= 1);
        // The reader must record the NEXT expected ring offset (offset + len) so
        // an in-place reconnect can reattach without replaying or losing bytes.
        assert_eq!(offsets.get("t1").map(|v| *v), Some(105));
        let _ = (&mut srd,); // keep server read half alive
    }

    #[tokio::test]
    async fn attach_confirmed_uses_ack_when_capable_and_legacy_otherwise() {
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        let (crd, cwr) = tokio::io::split(client_side);
        let (mut srd, mut swr) = tokio::io::split(server_side);

        let (deps, _rx, _p) = deps();
        let client = wire_client(crd, cwr, deps);

        // Legacy (acks off, the default): fire-and-forget Attach, returns None.
        let legacy = client.attach_confirmed("t-legacy", 0).await;
        assert_eq!(legacy, None, "no-cap host ⇒ legacy fire-and-forget");
        match read_frame(&mut srd).await {
            Ok(Some(Frame::Ctrl(Control::Attach { tab_id, .. }))) => {
                assert_eq!(tab_id, "t-legacy");
            }
            other => panic!("expected legacy Attach on the wire, got {other:?}"),
        }

        // Capable host: AttachAcked goes out, AttachAck resolves the call.
        client.set_attach_acks(true);
        let server = tokio::spawn(async move {
            if let Ok(Some(Frame::Ctrl(Control::AttachAcked { req, tab_id, .. }))) =
                read_frame(&mut srd).await
            {
                write_frame(
                    &mut swr,
                    &Frame::Resp(Response::AttachAck {
                        req,
                        tab_id,
                        alive: true,
                        tail_offset: 42,
                    }),
                )
                .await
                .unwrap();
            }
        });
        let confirmed = client.attach_confirmed("t-ack", 0).await;
        assert_eq!(confirmed, Some(true), "capable host ⇒ confirmed alive");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn spawn_request_resolves_on_spawned_response() {
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        let (crd, cwr) = tokio::io::split(client_side);
        let (mut srd, mut swr) = tokio::io::split(server_side);

        let (deps, _rx, _p) = deps();
        let client = wire_client(crd, cwr, deps);

        // Server: read the Spawn control, reply Spawned with its req id.
        let server = tokio::spawn(async move {
            if let Ok(Some(Frame::Ctrl(Control::Spawn { req, tab_id, .. }))) =
                read_frame(&mut srd).await
            {
                write_frame(
                    &mut swr,
                    &Frame::Resp(Response::Spawned {
                        req,
                        tab_id,
                        pid: 4321,
                    }),
                )
                .await
                .unwrap();
            }
        });

        let spec = SpawnSpec {
            shell: "cmd.exe".into(),
            args: vec![],
            env: vec![],
            env_remove: vec![],
            cwd: None,
            cols: 80,
            rows: 24,
            initial_cursor_row: None,
        };
        let pid = client.spawn_session("t1", &spec).await.unwrap();
        assert_eq!(pid, 4321);
        server.await.unwrap();
    }
}
