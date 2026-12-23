// The automation event payloads live beside their event-name constants in
// `services/automationEvents.ts` — a `.d.ts` cannot hold runtime values, and the whole
// point of those constants is that they are imported rather than spelled inline. The
// runtime payload is also what `get_automation_runtime` returns, so it is needed here.
import type { SshAPI, SshMetricsAPI } from './ssh';
// SSH IPC census: ssh_session_open, ssh_session_state, ssh_session_close, ssh_session_reconnect, ssh_session_submit_secret, ssh_session_trust_host, ssh_test_connection, ssh_test_state, ssh_test_close, ssh_test_submit_secret, ssh_test_trust_host
// SSH file IPC census: ssh_fs_list, ssh_fs_stat, ssh_fs_mkdir, ssh_fs_create, ssh_fs_rename, ssh_fs_delete, ssh_fs_chmod, ssh_fs_chown,
// ssh_fs_download, ssh_fs_open, ssh_fs_open_with, ssh_fs_insert_path, ssh_fs_edit_stop, ssh_fs_edit_list
import type { AutomationStatePayload } from '../services/automationEvents';

// Faithful styled snapshot of a terminal's current visible screen, used for
// reconnect/hydration. Shared by the Tauri and browser bridges.
export interface TerminalSnapshot {
  snapshot: string;
  rows: number;
  cols: number;
  // Restore replay only (see terminal-core's TerminalSnapshot): the snapshot is a previous
  // session's scrollback, not the screen, and `anchorRow` is where the cursor must end up.
  prefixOnly?: boolean;
  anchorRow?: number;
}

export interface NetworkConfig {
  apiPort: number;
  mcpPort: number;
  exposeOnNetwork: boolean;
  authToken: string;
}

/**
 * The ports this instance actually serves on. They differ from the configured
 * ones when a sibling profile held them first. `null` means "not serving".
 * Never submit these on save — that would turn a one-off fallback into the
 * user's stored setting.
 */
export interface EffectiveEndpoints {
  apiPort: number | null;
  mcpPort: number | null;
}

// Velopack update availability (mirrors the Rust UpdateStatus enum).
export type UpdateStatus =
  | { state: 'notInstalled' }
  | { state: 'upToDate' }
  | { state: 'available'; version: string; markerMode: import('../api/tauri-bridge').UpdateMarkerMode }
  | { state: 'unavailable' };

export interface NetworkInterfaceInfo {
  name: string;
  label: string;
  ip: string;
}

// --- Peering (termflow-fabric sidecar; Plan 010) ---

/** Access level granted to a peer for a terminal. `None` (used only as a
 *  `peerSetGrant` argument) means "revoke the grant". */
export type GrantLevel = 'View' | 'Control';

/** One known peer device as reported by the fabric control API. */
export interface PeerInfo {
  deviceId: string;
  name: string;
  addresses: string[];
  online: boolean;
  lastSeen: number | null;
  grants: Record<string, GrantLevel>;
  /** OS captured at pairing (canonical "windows" | "macos" | "linux", or other). */
  os?: string;
  /** Per-peer consent to create-and-run NEW fleet terminals here (default false). */
  fleetExec: boolean;
}

/** A short-lived pairing code this machine offers to a peer. */
export interface PairingCode {
  code: string;
  expiresInSecs: number;
}

/** An incoming pairing request awaiting the local user's Accept/Decline. */
export interface PeerRequestInfo {
  deviceId: string;
  name: string;
  addr: string;
}

/** Result of `fabricStatus`: `installed:false` when the fabric binary is absent
 *  (the whole peering feature degrades gracefully), plus any health fields.
 *  `peerPort` is the inbound listener remote peers dial (the port to open on a
 *  firewall); present only when installed. */
export interface FabricStatus {
  installed: boolean;
  peerPort?: number;
  [key: string]: unknown;
}

/**
 * Whether the host serving a terminal belongs to the running build. `previous` also covers a
 * host whose generation cannot be shown, so it is never read as `current` by default.
 */
export type HostGeneration = 'current' | 'previous';

/**
 * One live terminal process as reported by `GET /api/processes`.
 * `id` is the backend processId (matches TerminalService `process.id`, NOT the
 * UI terminalId stored on pane nodes). `currentApp.name` is the foreground
 * process — the shell's own name (pwsh/bash/…) when the terminal is idle.
 */
export interface ActiveProcess {
  id: string;
  pid: number;
  shell: string;
  name: string;
  currentApp: { pid: number; name: string };
  /** Friendly coding-agent label (codex/claude/gemini/…) derived from the
   *  foreground process's command line, or null when none is recognized. */
  agent?: string | null;
  /** Absolute path of the foreground agent's executable, for icon extraction.
   *  Null when there's no agent or the OS won't report the path. */
  agentExe?: string | null;
  /** Source of the most recent PTY write: user keystrokes vs API/MCP. */
  lastInputSource?: 'user' | 'api' | null;
  /** Epoch ms of the most recent PTY write. */
  lastInputAt?: number | null;
  createdAt?: string | number;
  isAlive: boolean;
}

/** Stream 4: one (command, directory) usage row for cwd-relevant suggestion ranking. */
export interface DirUsageRow {
  command: string;
  dir: string;
  useCount: number;
  lastUsedAt: number;
}

export type PermissionKind = 'accessibility' | 'screenRecording';
export type PermState = 'granted' | 'notGranted' | 'unsupported' | 'unknown';
export interface PermissionView {
  epoch: number;
  target: 'host' | 'hostLegacy' | 'app' | 'unresolved';
  subject: { pid?: number; generation?: string; bundleId?: string };
  accessibility: PermState;
  screenRecording: PermState;
  otherHosts: { pid: number; generation?: string; reason: 'legacy' | 'differentIdentity' | 'appAttributed' | 'unverified' }[];
  appSessions: boolean;
  error?: string | null;
}

export type ExpectedPermissionSubject = PermissionView['subject'] & { target: PermissionView['target'] };

export interface ElectronAPI extends SshAPI, SshMetricsAPI {
  pickFile?: (title?: string) => Promise<string | null>;
  ssh?: import('./ssh').SshBridgeApi & import('./ssh').SshLaunchApi;
  // Terminal output history
  getTerminalOutput: (terminalId: string, lines?: number, offset?: number) => Promise<{
    totalLines: number;
    offset: number;
    raw: string;
  }>;

  // Faithful styled snapshot of the current visible screen, for reconnect/hydration
  getTerminalSnapshot?: (terminalId: string, cols?: number, rows?: number) => Promise<TerminalSnapshot>;

  // Full rendered scrollback (not just the current visible screen) from the
  // backend's authoritative vt100 parser — used to repair a live view clipped by
  // a client-side ED3 scrollback wipe (e.g. codex on a resize).
  getTerminalFullScrollback?: (terminalId: string) => Promise<{ blob: string; rows: number; cols: number }>;

  // The current visible screen as PLAIN text (GET /api/terminals/:id/screen), rendered
  // from the same backend vt100 parser the two calls above use. `getTerminalSnapshot`
  // returns a STYLED blob built to be replayed into an xterm instance; stripping escapes
  // back out of it is not the same thing (the formatted form encodes runs of blanks as
  // cursor ops, so stripping collapses column alignment — see api_server.rs's
  // `plain_screen_text_keeps_alignment_that_escape_stripping_destroys`). Callers that want
  // text to read or match against want this one. `screen` is the whole viewport in one
  // string; `rows`/`cols` are the size it was rendered at. Optional like its neighbours
  // above: callers guard with `?.` instead of assuming the host implements it.
  getTerminalScreenText?: (terminalId: string) => Promise<{ screen: string; rows: number; cols: number }>;

  // Lightweight PTY-size fetch for dimension auto-heal (no snapshot render).
  getTerminalSize?: (id: string) => Promise<{ cols: number; rows: number }>;

  // Live foreground-process info for every terminal (GET /api/processes). Used to
  // list the real running processes in the close-tab confirm. Optional: not every
  // bridge/environment implements it, so callers must guard with `?.`.
  getActiveProcesses?: () => Promise<ActiveProcess[]>;

  // Terminal management
  createTerminal: (profile?: string, name?: string, cwd?: string, tabId?: string, cols?: number, rows?: number, owningTabId?: string, sessionKey?: string, elevated?: boolean, sshLaunchConnectionId?: string) => Promise<string>;
  /**
   * Windows: make the calling window the owner of this shell's ConPTY
   * pseudo-console window, so console-app dialogs parented to
   * `GetConsoleWindow()` (e.g. the `az login` WAM prompt) surface in front of
   * TermFlow instead of behind it. Optional — desktop bridges only.
   */
  adoptConsoleWindow?: (processId: string) => Promise<void>;
  /**
   * Re-point a live terminal's owning tab after its pane was moved into another
   * tab (same-window drag, cross-window drop, detached-window boot). Keyed by
   * the renderer LEAF, since that is what the pane tree holds. Optional — only
   * bridges backed by a real terminal registry implement it.
   */
  setTerminalOwningTab?: (rendererTerminalId: string, owningTabId: string) => Promise<void>;
  /** Push the tab/pane title this window shows for a terminal down to the backend, keyed by the
   *  durable `tm-` LEAF. Writes `Terminal.display_label`, never `Terminal.name` — `name` is on the
   *  wire in `/api/terminals` and is what MCP's `get_terminal_detail` returns, so changing what it
   *  HOLDS would change what agents see. See services/terminalLabelSync.ts (plan 028 §4.2). */
  setTerminalDisplayLabel?: (rendererTerminalId: string, label: string) => Promise<void>;
  /** Mirror the owning tab's user-set title colour for cross-window API/MCP spawns. */
  setTerminalTitleColor?: (rendererTerminalId: string, titleColor: string) => Promise<void>;
  // P0a active-window routing: which window receives API/MCP-created terminals.
  // Optional — only the Tauri bridge implements it (browser bridge is single-window).
  getActiveWindow?: () => Promise<string>;
  setActiveWindow?: (label: string) => Promise<void>;
  // Multi-window Settings routing (Tauri bridge only): open/activate Settings in
  // the current main window and focus it. See services/openSettings.ts.
  openSettingsInMainWindow?: (category?: string, detail?: string) => Promise<void>;
  closeTerminal: (id: string) => Promise<void>;
  /** Delete persisted terminal scrollback for every renderer id NOT in keepIds (startup orphan sweep). */
  pruneTerminalHistory: (keepIds: string[]) => Promise<void>;
  writeToTerminal: (id: string, data: string) => Promise<void>;
  resizeTerminal: (id: string, cols: number, rows: number) => Promise<void>;
  updateTerminalName: (id: string, name: string) => Promise<boolean>;

  // Best-effort live CWD of a terminal's foreground process (null if unavailable).
  getTerminalCwd?: (processId: string) => Promise<string | null>;
  /** Batched `getTerminalCwd`, keyed by process id. One process scan for all of
   *  them — see the `get_terminal_cwds` command for why that matters. */
  getTerminalCwds?: (processIds: string[]) => Promise<Record<string, string | null>>;
  /** Which terminals run on a host older than this build, by renderer leaf id. Changes are
   *  announced by the `terminal:generations` event; see `services/hostGeneration.ts`. */
  getTerminalGenerations?: () => Promise<Record<string, HostGeneration>>;
  /** Backlog 011 + design 006: drain the reattach prompt-gate seed for a terminal
   *  id — `{promptHook, atPrompt}` once if it was reattached after a core-restart
   *  hot-swap, else `null`. Lets the renderer re-seed the command-suggest gate the
   *  hot-swap reattach path (not reconcile) is responsible for; `atPrompt` arms it
   *  when the shell sits at a bare prompt (zero children, sampled at drain). */
  takeReattachPromptHook?: (id: string) => Promise<{ promptHook: boolean; atPrompt: boolean } | null>;
  /** Design 006 pre-mount probe (non-consuming, by backend process id): would the
   *  command-suggest gate arm right now? Sampled by the pane immediately before
   *  the engine mounts on the reconcile path (a fetch-time answer would be stale). */
  probeReattachPromptGate?: (processId: string) => Promise<{ promptHook: boolean; atPrompt: boolean } | null>;

  // Backlog 003 follow-up: resolve a relative path the terminal printed to actual
  // file(s) on disk — direct join (shell cwd, then foreground-process cwd), else a
  // bounded descendant search. Returns 0 / 1 / many absolute paths (picker for many).
  resolveTerminalPath?: (processId: string, rel: string) => Promise<string[]>;

  // Backlog 003: open a detected URL / file / file-in-editor from terminal output.
  openExternal?: (url: string) => Promise<void>;
  openDevtools?: () => Promise<void>;
  openPath?: (path: string) => Promise<void>;
  openInEditor?: (editor: string, path: string, line?: number, col?: number) => Promise<void>;

  // Settings: native "Browse…" picker for the Default editor executable.
  // Resolves to the chosen path, or null if the user cancelled the dialog.
  pickExecutablePath?: (title?: string) => Promise<string | null>;

  // Snippets import/export (plan/029 §8). Two narrow, purpose-built commands rather
  // than a general read/write pair — see the note on the Rust side (commands.rs).
  // Both dialog wrappers resolve to null when the user dismisses the dialog, which
  // callers must treat as a normal outcome, not a failure.
  pickSnippetsExportPath?: () => Promise<string | null>;
  pickSnippetsImportPath?: () => Promise<string | null>;
  exportSnippetsFile?: (path: string, json: string) => Promise<void>;
  importSnippetsFile?: (path: string) => Promise<string>;

  // PTY communication
  sendToPty: (processId: string, data: string) => void;
  resizePty: (processId: string, cols: number, rows: number) => void;

  // Event listeners
  onTerminalData: (callback: (id: string, data: string) => void) => void;
  // `cwd`: the shell's last directory, captured backend-side before cleanup
  // (spec 045 §3.3). Absent when the backend could not determine one.
  onTerminalExit: (callback: (id: string, code: number, cwd?: string | null) => void) => void;

  // System info
  getShellProfiles: () => Promise<any[]>;
  addShellProfile?: (profile: { name: string; path: string; args: string[]; cwd?: string }) => Promise<any>;
  deleteShellProfile?: (id: string) => Promise<void>;
  getExecutableIcon?: (path: string) => Promise<string>;
  getSystemInfo: () => Promise<any>;

  // Config operations
  getConfig: () => Promise<any>;
  updateConfig: (updates: any) => Promise<any>;
  getConfigValue: (key: string) => Promise<any>;
  setConfigValue: (key: string, value: any) => Promise<boolean>;
  // Read a bundled legal document (EULA/privacy/licenses/notices) by filename.
  readLegalDocument?: (name: string) => Promise<string>;
  // Open a bundled legal document directly in the OS-native text editor, bypassing
  // IPC + DOM entirely — used for THIRD-PARTY-NOTICES.txt, which is too large (~7MB)
  // to read into a JS string and render inline without crashing the panel.
  openLegalDocument?: (name: string) => Promise<void>;
  // Backlog 011: global command history for the suggestion popup.
  addCommandHistory: (command: string) => Promise<void>;
  loadCommandHistory: (limit?: number) => Promise<string[]>;
  deleteCommandHistory: (command: string) => Promise<void>;
  // Stream 4: per-directory command usage for cwd-relevant suggestion ranking.
  addCommandDirUsage: (command: string, dir: string) => Promise<void>;
  loadCommandDirUsage: (cwd: string) => Promise<DirUsageRow[]>;
  // Stream 5: "Open in TermFlow" folder context menu.
  takePendingOpenPath: () => Promise<string | null>;
  installFileManagerIntegration: () => Promise<void>;
  uninstallFileManagerIntegration: () => Promise<void>;
  isFileManagerIntegrationInstalled: () => Promise<boolean>;
  getDefaultProfile: () => Promise<string>;
  setDefaultProfile: (profileId: string) => Promise<boolean>;
  getTheme: () => Promise<any>;
  setTheme: (theme: any) => Promise<boolean>;

  // API operations
  generateAPIToken: (clientId: string, permissions?: string[]) => Promise<string>;
  getAPIConfig: () => Promise<{
    jwtSecret: string;
    apiPort: number;
    wsPort: number;
    corsOrigins: string[];
    autoStart: boolean;
  }>;

  // UI state operations for API
  getActiveTabAndPane: () => Promise<{ tabId: string | null; paneId: string | null; tabTitle: string | null }>;
  createTerminalInTab: (tabId: string, paneId: string, profile: string, name: string) => Promise<any>;
  getTabs: () => Promise<any[]>;

  // Send messages to main process
  sendToMain: (channel: string, data: any) => void;

  // Connection health check
  checkConnectionHealth: () => Promise<Array<{name: string; url: string; healthy: boolean; active_clients?: number; conflict?: boolean}>>;

  // Network settings (ports, expose-on-network, access token)
  getNetworkConfig?: () => Promise<NetworkConfig>;
  getEffectiveEndpoints?: () => Promise<EffectiveEndpoints>;
  setNetworkConfig?: (apiPort: number, mcpPort: number, exposeOnNetwork: boolean) => Promise<NetworkConfig>;
  rotateAuthToken?: () => Promise<NetworkConfig>;
  listNetworkInterfaces?: () => Promise<NetworkInterfaceInfo[]>;
  /** Stop server(s). target: 'all' | 'api' | 'mcp' (default 'all'). */
  stopServers?: (target?: 'all' | 'api' | 'mcp') => Promise<void>;
  /** (Re)start server(s). target: 'all' | 'api' | 'mcp' (default 'all'). */
  startServers?: (target?: 'all' | 'api' | 'mcp') => Promise<void>;
  /** Arm the PTY host to keep terminals alive, then close the app so the exe can
   *  be rebuilt (hot-swap "offload"). Never resolves on success (the process
   *  exits); rejects with the refusal reason if hot-swap isn't possible. */
  restartForUpdate?: () => Promise<void>;
  /** Retention of the PTY host currently connected to this app instance. */
  connectedHostRetention?: () => Promise<import('../api/tauri-bridge').ConnectedHostRetention>;
  /** Preflight: resolves if an offload would keep all terminals alive, rejects
   *  with the reason if it would currently be refused. */
  hotswapAvailable?: () => Promise<void>;
  macosPermissionStatus?: () => Promise<PermissionView>;
  requestMacosPermission?: (kind: PermissionKind, expected?: ExpectedPermissionSubject) => Promise<PermissionView>;
  openMacosPermissionPane?: (kind: PermissionKind) => Promise<void>;
  /** Move persisted scrollback between renderer leaves (design 014 migration). */
  renameTerminalHistory?: (from: string, to: string) => Promise<void>;
  /** Preflight for a Velopack update: ours PLUS every sibling, because the
   *  apply kills every process under the install root. Separate from
   *  hotswapAvailable because the two verdicts genuinely differ (design 014 B4).
   *  Resolves with the mode the update would run in (`full` closes every
   *  terminal, with the reasons); rejects with the reason when it cannot run. */
  updateAvailable?: (
    markerMode?: import('../api/tauri-bridge').UpdateMarkerMode,
  ) => Promise<import('../api/tauri-bridge').UpdateAvailability>;
  /** Check for a Velopack update. `unavailable` = no updater in this build. */
  checkForUpdates?: () => Promise<UpdateStatus>;
  /** Download + apply a Velopack update. An update that must close the terminals
   *  resolves `needsConfirmation` until called again with the `confirm` made from
   *  that answer; `started` means the app is exiting. */
  updateAndRestart?: (
    confirm?: import('../api/tauri-bridge').UpdateConfirmToken,
  ) => Promise<import('../api/tauri-bridge').UpdateRestart>;
  /** The running app's version (from the Tauri config at build time). */
  getAppVersion?: () => Promise<string>;

  // Quit the app after the user confirms the in-app close dialog (Tauri only)
  confirmCloseApp?: () => Promise<void>;
  /** Whether closing this window quits the app (it is the main or the last one). */
  closeQuitsApp?: () => Promise<boolean>;
  /** Plan 018: report that this window has persisted its session (quit handshake). */
  flushSessionAck?: () => Promise<void>;
  /** Plan 018: every window id the backend registry currently holds. */
  listWindowSessionIds?: () => Promise<string[]>;

  // Detach / cross-window pane transfers (Tauri only)
  createDetachedWindow?: (token: string, x?: number, y?: number) => Promise<string>;
  createNewWindow?: () => Promise<string>;
  getWindowLabel?: () => string;

  // Canvas connection graph (plan/013 Tasks 17-18). One transport method rather than five
  // named ones: the ONLY thing the two bridge implementations disagree about is the base URL
  // and the bearer token, and that is exactly what this owns. The five typed calls live in
  // `services/canvasGraph.ts`, where their shapes can be read as a set.
  //
  // `path` is relative to `/api` (e.g. `/canvas/graph`). Resolves to the parsed JSON body, or
  // null for a 204. Rejects on a non-2xx so a caller can tell "no edges" from "no answer".
  canvasApiRequest?: (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
  beginGlobalPaneDrag?: (token: string) => Promise<void>;
  claimGlobalPaneDrag?: (token: string) => Promise<any | null>;
  resolveOrphanGlobalDrag?: (token: string) => Promise<boolean>;
  cancelGlobalPaneDrag?: (token: string) => Promise<void>;

  // Tab tear-off preview window (Tauri only)
  showDragPreview?: (title: string, color: string | undefined, x: number, y: number) => Promise<void>;
  moveDragPreview?: (x: number, y: number) => Promise<void>;
  hideDragPreview?: () => Promise<void>;
  // Cross-window tab drop (Tauri only)
  resolveTabDrop?: (token: string, x: number, y: number) => Promise<boolean>;
  // Rebuild the native Window menu (Tauri only)
  refreshWindowMenu?: () => Promise<void>;
  // Set this window's display title (active tab) and rebuild the Window menu (Tauri only)
  setWindowTitle?: (title: string) => Promise<void>;
  // Destroy the current window (Tauri only)
  closeCurrentWindow?: () => Promise<void>;
  // Quit the whole app (Tauri only) — used by the first-run EULA "Decline".
  quitApp?: () => Promise<void>;

  // Peering (termflow-fabric sidecar; Plan 010). All optional — only the Tauri
  // bridge proxies the fabric control API; the browser host returns "not
  // installed" shapes, so callers must guard with `?.`.
  peersList?: () => Promise<PeerInfo[]>;
  pendingApprovalsList?: () => Promise<PeerRequestInfo[]>;
  pairingCodeCreate?: () => Promise<PairingCode>;
  peerAdd?: (address: string, code: string) => Promise<void>;
  peerApprove?: (deviceId: string, accept: boolean) => Promise<void>;
  peerRevoke?: (deviceId: string) => Promise<void>;
  peerSetGrant?: (deviceId: string, terminalId: string, level: GrantLevel | 'None') => Promise<void>;
  peerSetFleetExec?: (deviceId: string, enabled: boolean) => Promise<void>;
  setAcceptPeers?: (enabled: boolean) => Promise<void>;
  fabricStatus?: () => Promise<FabricStatus>;

  // Background mode (Plan 010): persist "keep running in background" and mirror it
  // into the Rust AppState atomic that the window-close/exit guard reads. Tauri-only
  // (the browser host is a no-op).
  setKeepRunningInBackground?: (enabled: boolean) => Promise<void>;
  // Plan 047: loopback proxy exemption for spawned shells. Optional for the same reason.
  setExemptLoopbackFromProxy?: (enabled: boolean) => Promise<void>;

  // Terminal Automations (Plan 028) — the fifteen commands of `automation_commands.rs`.
  // The first twelve are in the order that file declares them; the three id-only writers
  // that replaced a whole-rule `saveAutomation` — `addAutomationTarget`,
  // `removeAutomationTarget`, `setAutomationVerbose` — are listed last here as the newest
  // of them. All optional and all Tauri-only: the store is
  // SQLite in the desktop process, so the browser host throws rather than pretending.
  // `origin` is the window label, carried so a `saved` log line can name which window
  // made the change (§3.5, GUI 19) — never for concurrency control.
  listAutomations?: () => Promise<AutomationRule[]>;
  getAutomationRuntime?: () => Promise<AutomationStatePayload>;
  loadAutomationLog?: (
    ruleId: string | null,
    newestFirst: boolean,
    limit: number,
  ) => Promise<AutomationLogEntry[]>;
  listWatchableTerminals?: (
    ruleId: string | null,
    includeIds: string[] | null,
    criteria: AutomationCriterion[],
  ) => Promise<WatchableTerminal[]>;
  previewAutomationTargets?: (
    rule: AutomationRule,
    terminals: WatchableTerminal[],
  ) => Promise<AutomationTargetPreview>;
  dryRunAutomation?: (rule: AutomationRule, terminalId: string) => Promise<DryRunReport>;
  saveAutomation?: (rule: AutomationRule, origin: string) => Promise<AutomationSaveResult>;
  deleteAutomation?: (id: string, origin: string) => Promise<boolean>;
  duplicateAutomation?: (id: string, origin: string) => Promise<AutomationRule>;
  setAutomationEnabled?: (id: string, enabled: boolean, origin: string) => Promise<void>;
  resetAutomation?: (id: string, origin: string) => Promise<void>;
  /** `terminalId: null` re-arms every pair this rule watches. */
  rearmAutomation?: (ruleId: string, terminalId: string | null) => Promise<void>;
  /**
   * Pin one more terminal onto an existing rule's target list, without going through a
   * full `saveAutomation` of the whole rule — so a caller holding only an id (a menu on a
   * pane, say) never has to read, mutate and write back a rule it does not otherwise own.
   *
   * The boolean is the OUTCOME, not a success flag, and the two arms are not "written" and
   * "not written". `true` = **the rule is still there and it now watches that terminal** —
   * which covers an id it was already watching, a case that writes nothing at all and is
   * deliberately reported as success, because it is what the click asked for and because
   * re-stamping the row would re-arm the rule for a gesture that changed nothing. `false`
   * = the rule id no longer names a rule — deleted from another window between the moment
   * the caller learned the id and this write — so nothing was written and nothing is
   * broken. Callers must branch on it (typically: tell the user, and drop the stale entry
   * from whatever list they were showing); a rejection means a real IPC or store failure.
   */
  addAutomationTarget?: (ruleId: string, terminalId: string, origin: string) => Promise<boolean>;
  /**
   * `addAutomationTarget`'s mirror: unpin terminals from an existing rule, by id.
   *
   * Here for the same reason and reading the same way. `true` = the rule is still there and
   * it does not watch those terminals — which covers ids it was not watching anyway, since
   * the caller's list of "pinned but missing" terminals can be a commit behind the store.
   * `false` = the rule is gone and nothing was written. A rejection is a real failure, and
   * one of them is ordinary: forgetting the LAST pinned terminal of an enabled rule leaves
   * it with nothing to watch, which the store's save gate refuses by design.
   *
   * A list rather than one id because the button is: a row forgets every pinned terminal
   * the runtime currently calls missing, in one write.
   */
  removeAutomationTarget?: (
    ruleId: string,
    terminalIds: string[],
    origin: string,
  ) => Promise<boolean>;
  /**
   * Move a rule's *Log every check* deadline — a wall-clock ms, or `null` to switch it off.
   *
   * A deadline and not a flag: verbose logging writes thousands of rows a day per terminal
   * and would evict everything worth keeping from a 200-entry log, so it expires on its own.
   *
   * `true` = the rule is still there and its deadline is now this. `false` = the rule is
   * gone and nothing was written. Same reason as its two siblings: sending the whole rule
   * back through `saveAutomation` to change this one column re-INSERTED rules deleted in
   * another window and reverted concurrent edits to every other column.
   */
  setAutomationVerbose?: (
    ruleId: string,
    verboseUntil: number | null,
    origin: string,
  ) => Promise<boolean>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

// --- Terminal Automations (Plan 028) ---
//
// The mirror of `src-tauri/src/automation_store.rs`. THE STORE'S SERDE NAMES ARE THE AUTHORITY:
// `draftFromRule`/`ruleFromDraft` in the editor is the only place these and the editor's draft meet,
// and a round-trip test asserts draft -> wire -> row -> wire -> draft is identity for all six
// templates. The boundary audit found a draft whose `runMode` was silently defaulted onto a column
// called `runsOnce`, which would have saved successfully and produced a rule that does nothing.
//
// The event names and their payloads are in `services/automationEvents.ts`, not here: a `.d.ts` cannot
// hold runtime values, and the whole point of those constants is that they are imported rather than
// spelled inline.

export type AutomationCriterion =
  | 'commandContains'
  | 'tabNameContains'
  | 'workingFolderUnder'
  | 'terminalIdIs'
  | 'allTerminals';

export type AutomationTargetMode = 'pinned' | 'rule';

/** `newOutput` = the last 200 lines. `onScreen` = the visible rows only. */
export type AutomationReadMode = 'newOutput' | 'onScreen';

export type AutomationCadence = 'onOutput' | 'timer';

export type AutomationParsePreset = 'percentage' | 'number' | 'errorCode' | 'exactWords' | 'custom';

/** `brackets` = capture group 1 (or a group named `value`). `whole` = group 0. */
export type AutomationKeep = 'brackets' | 'whole';

/**
 * **What the pattern finds** — a reading that persists, or an event that happened. It selects the
 * rule's READ DEPTH (and so its re-arm story), never the comparison: the per-clause `AutomationTest`
 * answers that. Plan 032 §5.2 — the two cannot be derived from each other, because
 * `API error 529 … retry in 60s` is an *event* that contains a *number*.
 *
 * Stored, not inferred from whether `op` is set: that must not turn on a data-entry accident.
 *
 * The Rust/TS/UI name moved from `CondKind`; **the wire values did not**. `'number'` is a reading and
 * `'text'` is an event, so a v1 rule still loads and an older build still decodes a v2 one.
 */
export type AutomationFinds = 'number' | 'text';

export type AutomationCompareOp = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';

/**
 * Which captured token a clause reads — the same token vocabulary as the message (§4.3).
 * `'whole'` = `$0`; `{ group: n }` = `$n`; `{ named: s }` = `${s}`.
 *
 * Externally tagged, exactly as serde writes Rust's `Source`.
 */
export type AutomationSource = 'whole' | { group: number } | { named: string };

/** The text comparators, in the order the operator drop-down draws them. */
export type AutomationTextOp =
  | 'is'
  | 'isNot'
  | 'contains'
  | 'notContains'
  | 'matches'
  | 'isEmpty'
  | 'isNotEmpty';

/**
 * How one clause compares its token. **The clause's type IS the operator's** — there is no separate
 * type control that could contradict it (§5.9).
 *
 * **A numeric clause's `value` is nullable, and `null` means "nothing entered yet".** It is what
 * `CondPanel` writes the moment a row is switched from a text operator to a numeric one, or a
 * number is half-typed, and §8 names that state directly (`cond.clauseNeedsValue`: *"a numeric
 * clause with no threshold"*). `NaN` cannot stand in for it: it has no JSON spelling, `invoke`
 * turns it into `null` on the wire anyway, and Rust's `Option<f64>` is what receives it.
 */
export type AutomationTest =
  | { number: { op: AutomationCompareOp; value: number | null } }
  | { text: { op: AutomationTextOp; value: string } };

/** One comparison: a token, and what to ask of it. Plan §5.3. */
export interface AutomationClause {
  source: AutomationSource;
  test: AutomationTest;
}

/** One join for the whole list, not mixed precedence (§5.7). `'and'` is the default. */
export type AutomationJoin = 'and' | 'or';

/** Q2: a recipient's arm state does not change — re-arm belongs to the observation. */
export type AutomationSendTo = 'matched' | 'all';

export interface AutomationMonitorStep {
  read: AutomationReadMode;
  cadence: AutomationCadence;
  /** Only meaningful for `cadence: 'timer'`. */
  everyMs: number;
  /**
   * Drop the logical line the cursor sits on, so a command still being TYPED cannot fire the rule.
   *
   * **Optional, and absent when off** — the backend omits it, so a rule that never ticks the box
   * keeps a blob an older build reads byte for byte. Only the cursor's own line goes: a TUI's
   * status line sits BELOW the input box and is usually the very text such a rule watches for.
   */
  skipTypedLine?: boolean;
}

export interface AutomationParseStep {
  preset: AutomationParsePreset;
  /** `exactWords` only: what the user typed, before regex-escaping into `find`. */
  literal?: string | null;
  find: string;
  keep: AutomationKeep;
}

export interface AutomationCondStep {
  /** The wire name stays `kind`; only the Rust/TS/UI name moved. See `AutomationFinds`. */
  kind: AutomationFinds;
  /**
   * In order. **Absent or empty means "fire when the pattern matches"** — exactly today's event
   * rule (§5.4). Absent on every rule written before this field existed, and the backend omits it
   * when empty so such a rule's blob stays byte-identical to v1.
   */
  clauses?: AutomationClause[];
  /** Absent means `'and'` — omitted by the backend when it is the default, for the same reason. */
  join?: AutomationJoin;
  /** v1 only: read at load, folded into `clauses`, never written again. */
  op?: AutomationCompareOp | null;
  /** v1 only: read at load, folded into `clauses`, never written again. */
  threshold?: number | null;
}

export interface AutomationActionStep {
  masked?: boolean;
  messageCipher?: string;
  message: string;
  sendTo: AutomationSendTo;
  /**
   * The mockup's `action.enter`. `false` leaves the text in the composer unsubmitted — which the
   * *Answer a confirmation* template requires: it types `1` and must NOT press Enter.
   */
  submit: boolean;
  /** Q1's hybrid. `'default'` rather than route A's own `'copilot'`, which navigates history in a shell. */
  cliType: string;
  /** Replace $1/$2/${name} in `message` with the pattern's captures. Off for every rule
   *  written before this field existed — see plan 032 §4.2. */
  substitute?: boolean;
}

export type AutomationWebhookProvider = 'discord' | 'teams' | 'slack' | 'custom';

export interface AutomationWebhookStep {
  provider: AutomationWebhookProvider;
  /** Secret credential: carried over persistence and IPC, never rendered, logged, errored, or exported. */
  url: string;
  /** Plain message for preset providers; raw request body for `custom`. */
  body: string;
  substitute?: boolean;
}

/**
 * Optional fifth step — "Wait" in every user-facing string. **Never write the bare word "Timer" in
 * UI copy** — `AutomationCadence`'s `'timer'` already means the monitor's poll interval, a
 * different thing entirely. `AutomationTimerStep`/`AutomationTimerMode` mirror the Rust names
 * (spec §3.1) and are fine as identifiers; the constraint is on strings a user reads.
 *
 * `afterMatch` parks a send for `delayMs` (§6.2), and `dailyAt` schedules it (§6.3). This type
 * records the persisted schema for those implemented modes.
 */
export type AutomationTimerMode =
  | { afterMatch: { delayMs: number } }
  | { dailyAt: { minuteOfDay: number; days: number } };

export interface AutomationTimerStep {
  mode: AutomationTimerMode;
}

/** The four steps, stored whole as JSON in `automation_rules.graph`. Targeting is columns, not blob. */
export interface AutomationGraph {
  /**
   * Absent on a **schedule rule** (plan 032 §3.1, §6.3) — one that fires at a wall-clock time and
   * reads nothing at all. The first three steps are the rule's INPUT and travel together: a rule
   * either has all three or none.
   *
   * Targeting is unaffected: `targetMode`, `criterion`, `criterionValue`, `followNew` and
   * `targetIds` are columns on the rule, not fields of the monitor step, so a schedule rule still
   * has its terminals.
   *
   * The backend omits the key entirely rather than sending `null` — an absent step must not decode
   * as a present-but-empty one on an older build.
   */
  monitor?: AutomationMonitorStep;
  /** Absent on a schedule rule: there is no pattern, which is not the same as a blank one. */
  parse?: AutomationParseStep;
  /** Absent on a schedule rule: nothing was read, so there is nothing to compare. */
  cond?: AutomationCondStep;
  /** Absent on every rule saved before this milestone and on every rule that does not use it. */
  timer?: AutomationTimerStep;
  /** Optional terminal destination. Absence must stay absence: an empty action can submit Enter. */
  action?: AutomationActionStep;
  /** Optional webhook destination. Its URL is a secret and must never be used as display text. */
  webhook?: AutomationWebhookStep;
  /**
   * Where the editor's four cards sit on its canvas. View state, and the engine never reads it —
   * it rides in the rule so that ONE save writes the whole document. Absent on any rule written
   * before the field existed; `draftFromRule` falls back to the default arrangement.
   */
  layout?: Record<string, { x: number; y: number }>;
}

export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  /** R6: a single-run rule that has fired never evaluates again, enforced in memory the moment it does. */
  runsOnce: boolean;

  targetMode: AutomationTargetMode;
  criterion: AutomationCriterion;
  criterionValue: string;
  /** `false` freezes the matched set, so a terminal the user excluded cannot join later. */
  followNew: boolean;
  /** Durable `tm-` leaves. Never `pc-` process ids, which are per-run. */
  targetIds: string[];
  /** Rule-mode terminal ids removed after the criterion resolves. */
  excludedIds?: string[];
  /** An optional rule-mode selector whose matches are removed from the watched set. */
  excludeCriterion?: AutomationCriterion | null;
  /** The optional selector's value; `allTerminals` deliberately leaves it blank. */
  excludeCriterionValue?: string;

  completedAt?: number | null;
  verboseUntil?: number | null;
  /** Explicit, because a duplicate must land directly under its original. */
  sortOrder: number;
  schemaVersion: number;

  graph: AutomationGraph;
  createdAt: number;
  updatedAt: number;
}

export type AutomationLogKind =
  | 'sent'
  | 'held'
  | 'reArmed'
  | 'noMatch'
  | 'failed'
  | 'enabled'
  | 'disabled'
  | 'saved'
  | 'testRun'
  | 'check';

export interface AutomationLogEntry {
  id: number;
  ruleId: string;
  terminalId?: string | null;
  /**
   * A SNAPSHOT written with the entry, never a display-time lookup (R17). The
   * `failed - the terminal closed` line is written after the terminal is gone, so a lookup returns
   * nothing for exactly the line the feature uses to prove itself — and a rename would rewrite history.
   */
  terminalName?: string | null;
  kind: AutomationLogKind;
  detail: string;
  at: number;
}

/**
 * One step of a dry run, as the editor's Test panel draws it. Mirrors
 * `automation_engine::dry::StepTrace`.
 */
export interface DryRunStep {
  /**
   * `monitor` | `parse` | `cond` | `timer` | `action` | `webhook` — **not always all five, and not one fixed
   * count.** A plain rule (no wait step) reports the original four, in the graph's order. A DELAY
   * rule (`timer.mode.afterMatch`) inserts `timer` between `cond` and `action`, five steps. A
   * SCHEDULE rule (`timer.mode.dailyAt`) has no `monitor`, `parse` or `cond` at all — it reads
   * nothing (plan 032 §6.3) — so its report carries only `timer` and `action`.
   *
   * This corrects an earlier version of this doc comment that said "always all four, always in the
   * graph's order": that was already only true for a rule with no wait step, and plan 032 §6–§7 is
   * what made it stop being true for the other two shapes.
   */
  kind: 'monitor' | 'parse' | 'cond' | 'timer' | 'action' | 'webhook';
  /**
   * `skipped` is a step that never ran because an earlier one failed. It is not a pass and must
   * not be drawn as one.
   *
   * `unknown` is `Truth::Unknown` — the step DID run and could not be answered. A clause can reach
   * it on a perfectly successful match: a numeric clause on a non-numeric token, a group that did
   * not participate, a `matches` clause whose own pattern will not compile (plan 032 §5.5). It is
   * neither a pass nor a failure, and it is not `skipped`, whose words are *"not reached"*.
   */
  status: 'ok' | 'failed' | 'skipped' | 'unknown';
  detail: string;
}

/**
 * What one dry run found. `unreadable` is its own verdict rather than a *would not fire*: the rule
 * was never judged at all, and telling a user their pattern does not match when nothing was read
 * sends them off to edit a pattern that is fine.
 */
export interface DryRunReport {
  verdict: 'would-fire' | 'would-not-fire' | 'unreadable';
  terminalId: string;
  /** Resolved through `label_at`, exactly as a log row's is. Never invented (§2.8). */
  terminalName?: string | null;
  steps: DryRunStep[];
}

/**
 * What a save produced. **`id` is the authority**, because a save can MINT one.
 *
 * A draft the editor has never saved carries `id: ''`, and `save_rule` INSERTs the id verbatim — so
 * `save_automation` mints one and hands it back. The editor must adopt it: without that, its next
 * Save mints a second id and one draft becomes two rows.
 */
export interface AutomationSaveResult {
  id: string;
  /** The `updatedAt` the row held before this write, or `null` when this was an insert. */
  previousUpdatedAt: number | null;
}

/**
 * One row of the §04 picker.
 *
 * **The field names are `automation::roster::WatchableTerminal`'s serde output, verbatim** — §7.7's
 * rule that the store's names are the authority, applied to a return type rather than an argument.
 *
 * This mirror originally read `{ id, label, folder, alive, busy }`, taken from §7.8's prose row model
 * rather than from the struct M2 actually built. Three of the five were wrong: `id` is `terminalId`,
 * `folder` is `cwd`, and **`busy` does not exist at all**. Nothing type-checked it — `invoke<T>` is an
 * unchecked assertion — so the picker drew blank id chips and blank folders, ticking a row pushed
 * `undefined` into `targetIds`, the "N open" bar always said zero, and ▶ Test always answered *"no
 * terminal is open to test against"*. M4's review verified all eleven commands' ARGUMENTS
 * argument-by-argument and never their return shapes; this is that gap, at the one command whose
 * return the renderer reads field by field.
 *
 * `alive: false` rows still carry `label` and `cwd` from the rule's own snapshot — that is the entire
 * reason `automation_targets` keeps one, and the mockup draws the dead row with its name and folder.
 */
export interface WatchableTerminal {
  /** The durable `tm-` leaf. The same string the rule stores, the log shows and the MCP tools use. */
  terminalId: string;
  /** The `pc-` process id of the run it is currently attached to, or null when it is not open. */
  processId?: string | null;
  label?: string | null;
  shell?: string | null;
  pid?: number | null;
  /** The working folder, from OSC or the process snapshot. `folder` in §7.8's prose. */
  cwd?: string | null;
  /** The tab/pane label that `Tab name contains` resolves against. */
  displayLabel?: string | null;
  /** The foreground process chain that `Command contains` resolves against. */
  commandLines?: string[];
  alive: boolean;
}

/** The backend-owned target resolution the editor renders; every field is an id list, never a count. */
export interface AutomationTargetPreview {
  matched: string[];
  excluded: string[];
  watching: string[];
}
