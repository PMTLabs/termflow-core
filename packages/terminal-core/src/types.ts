import type { FontWeight, Terminal } from '@xterm/xterm';

export interface TerminalSnapshot {
  snapshot: string;
  rows: number;
  cols: number;
  /**
   * The snapshot is NOT the terminal's screen but only a restored session's previous scrollback
   * (plus the "session restored" divider). Whatever the new shell printed since it started is
   * not in it, so output the engine buffered while hydrating must be kept and written after it
   * instead of being discarded as "already reflected in the snapshot".
   */
  prefixOnly?: boolean;
  /**
   * 1-based row the cursor must be on after the replay: the row ConPTY believes the shell's prompt
   * is on. Absent = leave the cursor where the replay ended. See `restoreReplay.ts`.
   */
  anchorRow?: number;
}
export interface Disposable { dispose(): void }

// Backlog 011 prompt gate (see TerminalEngine's promptOscSeen/promptArmed doc
// comment). Shared shape for the cache entry, engine options, and the
// cross-window detach handoff — one type, not a repeated inline literal.
export interface PromptGate { seen: boolean; armed: boolean }

// Who rendered the most recent prompt mark: the local hooked shell (OSC 9;9) or
// the host on the far side of an ssh (OSC 133;A, OSC 7). Order-based, so a mark
// that lands before the renderer notices the ssh process is still counted.
export type PromptMarkKind = 'local' | 'host';
export interface PromptMarkState { seen: boolean; kind: PromptMarkKind }

// VS Code-style search modifiers. Map 1:1 onto @xterm/addon-search ISearchOptions.
export interface TerminalSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

// Emitted by the engine's onSearchResults so the host can render "N of M".
// resultIndex is zero-based; resultCount is 0 when there are no matches.
export interface TerminalSearchResult {
  resultIndex: number;
  resultCount: number;
}

export interface TerminalBridge {
  onData(processId: string, cb: (data: string) => void): Disposable;
  onExit(processId: string, cb: (exitCode: number) => void): Disposable;
  write(processId: string, data: string): void | Promise<void>;
  resize(processId: string, cols: number, rows: number): void | Promise<void>;
  getSnapshot?(processId: string, cols: number, rows: number): Promise<TerminalSnapshot>;
  // Fix (ED3 resize-wipe repair): full rendered scrollback from the backend's
  // authoritative vt100 parser (survives 2J/3J for already-scrolled history,
  // unlike the live xterm view). Optional: engines skip repair silently when a
  // bridge doesn't implement it.
  getFullScrollback?(processId: string): Promise<{ blob: string; rows: number; cols: number }>;
  getHistory?(processId: string, lines: number, offset: number): Promise<{ raw: string }>;
  // Lightweight backend-size fetch for the dimension auto-heal. Reads the stored
  // PTY size only (no snapshot render). Optional: engines fall back to getSnapshot
  // meta when a bridge doesn't implement it.
  getSize?(processId: string): Promise<{ cols: number; rows: number }>;
}

export interface TerminalEngineOptions {
  broadcastActive?: () => boolean;
  theme?: Record<string, string>;
  fontFamily?: string;
  fontSize?: number;       // default 14
  fontWeight?: FontWeight;      // regular-text weight, default 'normal'
  fontWeightBold?: FontWeight;  // SGR-bold text weight, default 'bold'
  lineHeight?: number;     // default 1.1
  scrollback?: number;     // default 10000
  enableWebGL?: boolean;   // default false
  // Also gates the ConPTY 1004-noise exemption: Windows ConPTY asserts DECSET
  // 1004 (focus reporting) for EVERY session, so sendFocusMode discriminates
  // nothing there and must not suppress command suggestions. When omitted, the
  // engine sniffs navigator.platform.
  isWindows?: boolean;
  // Windows OS build number (e.g. 26200), used for xterm's `windowsPty.buildNumber`
  // so ConPTY's wrapping/reflow heuristics match the real backend. On builds >= 21376
  // xterm disables the legacy "last non-whitespace cell => wrapped line" heuristic that
  // corrupts full-width TUIs (codex/ratatui). Host should pass the real value; when
  // omitted/0 the engine assumes a modern ConPTY (see FALLBACK_WINDOWS_BUILD).
  windowsBuildNumber?: number;
  cacheKey?: string;       // terminalId — cross-mount reuse
  // Initial pane visibility, mirroring setActive(). Default true. The host MUST
  // pass the tab's active state here (not rely on a post-mount setActive call):
  // it mounts+attaches+hydrates a background tab BEFORE its setActive effect runs,
  // so without this the engine would fit/heal/SIGWINCH a CSS-hidden pane during
  // that window — wiping a ratatui CLI's (codex) scrollback via its ESC[3J redraw.
  active?: boolean;        // default true
  // When false, mount() does NOT focus the terminal (click-to-focus still works).
  // Default true preserves the main app's focus-on-mount. Set false for grid
  // panes that aren't the selected one, so they don't steal focus from each other.
  autoFocus?: boolean;     // default true
  // Viewer/mirror mode (default false). For a SECONDARY viewer of a PTY that is
  // owned and sized by another client (e.g. the web monitor watching a terminal
  // the desktop app drives). When true the engine:
  //   - never fits the xterm to its container (no initial/settle/rAF fit, no
  //     ResizeObserver) — the backend's size is authoritative, not the pane's;
  //   - skips the pre-hydration bridge.resize (must not reflow the shared PTY);
  //   - resizes the xterm to the snapshot's reported cols/rows before writing,
  //     so its layout matches the backend exactly (no wrap/cut-off).
  // The host should also make bridge.resize a no-op (defense in depth).
  mirror?: boolean;        // default false
  // macOS: treat the Option key as Meta, so Option+<key> sends an ESC-prefixed
  // (Meta) sequence — e.g. Option+P -> "\x1bp" — instead of composing a special
  // character (π). This is xterm's `macOptionIsMeta`: the exact "Option as Meta"
  // behavior terminal apps (Claude Code, readline M-… bindings, emacs) expect.
  // Default false (xterm default); no effect off macOS.
  macOptionIsMeta?: boolean; // default false
  // macOS uses Cmd (metaKey) as the zoom modifier instead of Ctrl. When omitted,
  // the engine sniffs navigator.platform. Affects the Ctrl/Cmd +/-/0 keys and
  // Ctrl/Cmd+wheel zoom gestures only.
  isMac?: boolean;
  // Live getter for the tab's shell profile id (e.g. 'cmd', 'powershell', 'bash',
  // 'git-bash', 'wsl-ubuntu'). Read on every keypress (like smartCopy/
  // enhancedKeyboard below) rather than captured once — the engine mounts once per
  // terminalId and never remounts on a shellType change alone, but the resolved
  // value CAN change after mount: a settings-driven fallback resolves once shell
  // profiles finish loading, and a restart-in-place can carry a different profile.
  // Used only to decide whether Ctrl+Backspace/Ctrl+Delete's word-delete shim
  // should fire (see decideWordDeleteShim/isPosixShell in TerminalEngine.ts).
  shellType?(): string | undefined;
  // Per-surface zoom hook. When provided, Ctrl/Cmd +/-/0 and Ctrl/Cmd+wheel route
  // here (the host owns the zoom level — e.g. the desktop app's per-pane zoom)
  // INSTEAD of mutating the font size via onFontSizeChange. Omit it (the web
  // monitor) to keep the legacy mirror/font-size zoom behavior.
  onZoom?(direction: 'in' | 'out' | 'reset'): void;
  onFontSizeChange?(px: number): void;
  onTitleChange?(title: string): void;
  onPaste?(text: string): void;
  // Optional native clipboard injection. When provided (e.g. the Tauri app passing
  // its native clipboard), the engine uses these for context-menu copy/paste and
  // Ctrl+Shift+C/V instead of navigator.clipboard — which prompts the WebView
  // "wants to see clipboard" permission popup. Web hosts (the monitor) omit them
  // and fall back to navigator.clipboard.
  readClipboard?(): Promise<string>;
  writeClipboard?(text: string): void;
  // Backlog 005: live getter for whether smart Ctrl+C routing is enabled (read on
  // every Ctrl+C so the toggle takes effect without a remount). Host gates platform.
  smartCopy?(): boolean;
  // Plan 073: enable Kitty Graphics Protocol rendering (default true).
  kittyGraphics?: boolean | (() => boolean);
  // Plan 074: enable Sixel Graphics Protocol rendering & DA1 attribute 4 (default true).
  sixelGraphics?: boolean | (() => boolean);
  // Called after a smart-copy so the host can show a transient "Copied" indicator.
  onCopy?(): void;
  // Backlog 003: open a clicked web link / file path. Injected by the host because
  // terminal-core has no Tauri/IPC access. openPath receives the raw matched path
  // (host resolves relative paths against the terminal cwd) + optional line/col.
  openExternal?(url: string): void;
  // x/y are the click's viewport coordinates so the host can position a picker
  // there when a relative path resolves to multiple candidate files on disk.
  openPath?(path: string, line?: number, col?: number, x?: number, y?: number): void;
  // Diagnostics sink. The engine passes a thunk so the (potentially expensive)
  // message is only built when the host has diagnostics enabled — matches the
  // main app's `termDiag(() => string)` signature. Zero cost when omitted/off.
  onDiag?(build: () => string): void;
  // Fired when Ctrl+F (Win/Linux) / Cmd+F (macOS) is pressed while this pane is
  // focused. The host opens its search overlay in response. The engine has already
  // called preventDefault() so the browser's native find dialog never opens.
  onOpenSearch?(): void;
  // Opt-in alt-screen state reconcile (Layer 3). Default false. When true, a
  // settle-gated + input-quiet + drift-triggered reconcile repaints the VISIBLE
  // alt-screen from the backend snapshot (never the main buffer / scrollback).
  healScreenState?: boolean;
  // Enhanced keyboard protocols (Kitty + modifyOtherKeys). Read live each keypress
  // so the Settings toggle takes effect without remount. Default: enabled.
  enhancedKeyboard?: () => boolean;
  // Backlog 011 — command history suggestions. Live getter (no remount) for the
  // Settings toggle; when it returns false, capture and popup are fully disabled.
  commandSuggestions?: () => boolean;
  // Prompt-gate state carried across a cross-window detach/reattach, whose
  // fresh terminalCache entry (a separate window's JS heap) has no promptGate of
  // its own yet. Only consulted on this cacheKey's first-ever mount in this
  // window (a cache entry with its own promptGate always wins).
  initialPromptGate?: PromptGate | null;
  // Windows: seed Win32-Input-Mode as ACTIVE on this cacheKey's first-ever mount,
  // for a pane REATTACHING to a PTY session that outlived this renderer (app
  // update via PTY-host hot-swap, or a webview reload). ConPTY asserts ?9001h
  // once, as the first chunk of a session, and nothing replays it: the hydration
  // snapshot reproduces screen CONTENT only, and the persisted scrollback is
  // parser-rendered rows. Without the seed the pane sends legacy bytes to a
  // ConPTY that expects records and Escape never arrives. Ignored off-Windows,
  // and a cache entry with its own tracked state always wins (that's first-hand
  // knowledge); self-heals from any later ?9001l / DECSTR.
  initialWin32InputMode?: boolean;
  // Enhanced-keyboard-protocol (Kitty / modifyOtherKeys) state carried across a
  // cross-window detach/reattach — the sibling of initialPromptGate. An app pushes
  // its Kitty flags once per session and never repeats them, and the live state
  // object exists only in the SOURCE window's heap, so the destination's fresh
  // terminalCache entry would otherwise start empty and send legacy bytes to a TUI
  // that negotiated CSI u. Only consulted on this cacheKey's first-ever mount in
  // this window (a cache entry with its own tracked state always wins).
  initialKeyboardProtocol?: import('./keyboardProtocol').KeyboardProtocolStateData | null;
  // Current prompt input changed (shell echo applied). '' means "no input /
  // submitted / suppressed" — the host closes the popup on it.
  onInputLineChanged?(text: string): void;
  // A command was submitted with Enter at a plain prompt (already redacted).
  onCommandSubmitted?(command: string): void;
  // A popup-navigation key was intercepted while the popup is open. The host
  // owns the popup state and calls engine.setSuggestPopupState in response.
  onSuggestAction?(action: import('./commandCapture').SuggestAction): void;
}

// NOTE (spec §17 R8): NO `toggleDiagnostics` here — diagnostics stays in the main-app wrapper.
export interface ContextMenuActions {
  copy(): void; paste(): void; clear(): void; selectAll(): void;
  resetRendering(): void; toggleWebGL(): void;
}

/**
 * A link found under the pointer — `TerminalEngine.getLinkAt` (Tam, 2026-08-21).
 *
 * `kind` exists so the menu can LABEL it correctly: "Copy Link" for a URL and "Copy Path" for a
 * detected file path are different promises, and one item covering both would name whichever
 * the person who wrote it had in mind that day.
 */
export interface TerminalLinkHit {
  kind: 'url' | 'path';
  /** The link itself — the URL, or the path WITHOUT any `:line:col` suffix. */
  text: string;
}

export type { Terminal };
