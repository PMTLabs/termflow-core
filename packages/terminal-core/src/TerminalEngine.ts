import { Terminal } from '@xterm/xterm';
import { describe, emitBroadcast, hasBroadcastSink, isDeliveringBroadcast, subscribeUserInput, withBroadcastPaste, queueBroadcastTargetWrite, type KeyDescriptor } from './broadcast';
import type { FontWeight } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { SearchAddon } from '@xterm/addon-search';
import type { ISearchOptions } from '@xterm/addon-search';
import { KeyboardProtocolState, encodeKey } from './keyboardProtocol';
import { Win32InputModeState, encodeWin32Key, scanWin32ModeSequences } from './win32InputMode';
import { wrapRestoreReplay } from './restoreReplay';
import { HeuristicCapture, decideSuggestKey } from './commandCapture';
import type { SuggestPopupState } from './commandCapture';
import {
  EndedRegionTracker,
  registerEndedRegionTracker,
  unregisterEndedRegionTracker,
} from './endedRegions';

import type {
  TerminalBridge,
  TerminalEngineOptions,
  TerminalSearchOptions,
  TerminalSearchResult,
  ContextMenuActions,
  TerminalLinkHit,
  PromptMarkKind,
  PromptMarkState,
} from './types';
import { terminalCache, HYDRATION_BUFFER_CAP_BYTES, flushTerminalLiveWrites, syncWindowOptions } from './cache';
import { KittyGraphicsController } from './kittyGraphics';
import { SixelGraphicsController } from './sixelGraphics';
import {
  SIXEL_COLOR_REGISTERS,
  SIXEL_DA1_REPLY,
  SIXEL_MAX_DIMENSION_PX,
} from './sixelGraphics/constants';
import { wireScrollbarArrows } from './scrollbarArrows';
import type { TerminalCacheEntry } from './cache';
import { shouldBlockColorOsc, COLOR_OSC_CODES } from './colorGuard';
import {
  cleanupTerminalCache,
  enforceCacheCap,
  resetTerminalRendering,
  disableWebGLGlobally,
  enableWebGLGlobally,
} from './cache';
import {
  loadWebGLAddon,
  isWebGLGloballyDisabled,
} from './webgl';
import { disposeOrphanedWebGLAddon, webglAllowedAtCreation } from './renderPolicy';

// Platform-native default font stacks. Cross-platform correctness matters here:
// each OS must resolve to ITS OWN crisp system monospace, not another platform's
// font or a coarse generic. Every stack leads with `ui-monospace` (the OS system
// monospace — SF Mono on macOS, Cascadia/Consolas on Windows) then names that
// platform's guaranteed fonts explicitly as a hard guarantee. The prior single
// stack led with fonts absent from a stock macOS install (MesloLGS NF, Cascadia
// Code, Consolas) and fell through to Courier New / generic monospace, which
// WKWebView renders coarsely (the "not smooth on macOS" report). MesloLGS NF
// stays in each chain (not first) so an installed Nerd font still supplies
// powerline/prompt glyphs via per-glyph fallback while the system font handles
// normal text. Pure (platform passed in) so it is unit-testable.
export function defaultFontFamily(isMac: boolean, isWindows: boolean): string {
  if (isMac) {
    // SF Mono / Menlo / Monaco all ship with macOS; Menlo is the guaranteed catch.
    return 'ui-monospace, "SF Mono", Menlo, Monaco, "MesloLGS NF", monospace';
  }
  if (isWindows) {
    // Consolas ships with every Windows; Cascadia Mono/Code come with Windows Terminal.
    return 'ui-monospace, Consolas, "Cascadia Mono", "Cascadia Code", "MesloLGS NF", "Courier New", monospace';
  }
  // Linux / other: common libre monospace faces, then generic.
  return 'ui-monospace, "DejaVu Sans Mono", "Liberation Mono", "JetBrains Mono", "MesloLGS NF", monospace';
}

// Full 16-color theme — copied byte-for-byte from TerminalDisplay.tsx:301-322.
// Exported so hosts (e.g. the monitor) can reuse the exact main-app ANSI palette
// for color parity while overriding only background/cursor for their own cohesion.
export const DEFAULT_THEME: Record<string, string> = {
  background: '#000000',
  foreground: '#f2f2f2',
  cursor: '#ffffff',
  cursorAccent: '#000000',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#959595',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#ffffff',
};

const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 32;
const DEFAULT_FONT_SIZE = 14;

// Match-highlight colors for the search addon. #RRGGBB only (the addon forbids
// alpha). matchOverviewRuler / activeMatchColorOverviewRuler are required fields.
const SEARCH_DECORATIONS = {
  matchBackground: '#515c0a',
  matchBorder: '#c2c20a',
  matchOverviewRuler: '#c2c20a',
  activeMatchBackground: '#9e6a03',
  activeMatchBorder: '#ffb454',
  activeMatchColorOverviewRuler: '#ffb454',
};

// xterm disables the legacy "windows wrapping heuristic" once it knows the PTY is a
// ConPTY on build >= 21376 (the build that gained proper VT passthrough/reflow). That
// heuristic — "a line whose last cell is non-whitespace is a soft-wrapped continuation"
// — falsely marks full-width TUI lines (codex/ratatui borders + backgrounds fill the
// last column) as wrapped, breaking borders, the input background, and the cursor.
// When the host can't supply the real OS build, assume a modern ConPTY so the heuristic
// stays OFF (this app targets modern Windows). 22000 = Windows 11 21H2 RTM (>= 21376).
const FALLBACK_WINDOWS_BUILD = 22000;

// Mirror-mode (web monitor) drift-correction: only reconcile against the backend
// snapshot once live output has been quiet for this long, so resync() never
// repaints mid-stream.
const RESYNC_SETTLE_MS = 700;

// Coalesce backend PTY resizes during a window drag. xterm resizes visually on
// every fit (immediate), but each BACKEND resize makes the PTY repaint at the new
// size — on Windows ConPTY that repaint is appended into xterm, so a drag that
// fires dozens of resizes duplicates on-screen lines (the banner/prompt appear
// many times). Debouncing sends only the FINAL size once the drag settles.
const BACKEND_RESIZE_DEBOUNCE_MS = 120;

// Cap how long the initial measuring fit waits for the real terminal font. A
// missing/slow font must never block terminal creation; after this we fit with
// whatever metrics are available and let the watchdog/ResizeObserver correct later.
const FONT_READY_TIMEOUT_MS = 1500;

// Layer 2: idle UI-authoritative dimension watchdog.
const HEAL_INTERVAL_MS = 1000;          // idle watchdog cadence (matches mirror cadence)
const HEAL_SETTLE_MS = RESYNC_SETTLE_MS; // reuse the 700ms output-quiet gate
const HEAL_MAX_CONSECUTIVE_MISMATCH = 5; // give up re-pushing if the backend never converges
// Suppression window applied after a repaint-inducing event (e.g. backend pipeline jiggle).
// Task 7 sets TerminalEngine.suppressHealUntil = Date.now() + REPAINT_SETTLE_MS.
const REPAINT_SETTLE_MS = 600;

// Minimum gap between live in-place search refreshes (the onWriteParsed →
// refreshSearch path). refreshSearch re-searches the whole scrollback to keep the
// N-of-M counter + highlights fresh; firing it on every parsed write would burn
// CPU during heavy streaming (build logs, cat of a big file). Throttling to one
// refresh per interval keeps the counter moving DURING a stream without
// per-chunk re-searches.
const SEARCH_REFRESH_INTERVAL_MS = 250;

// Debounce-coalesce live PTY output into one xterm write per burst. A TUI redraw can
// arrive as several chunks AND span more than one "frame": codex draws (leaving the
// cursor parked mid-screen) and then sends a SEPARATE cursor-reposition frame. Writing
// each chunk — or flushing on a fixed clock that can cut between the redraw and the
// reposition — lets xterm paint the intermediate cursor position (the "flash", seen e.g.
// on held backspace). Debouncing on idle keeps the whole burst together so only the
// final cursor renders, like a native terminal. The MAX cap bounds latency so a
// continuous stream (cat a big file) still flushes smoothly instead of stalling.
// IDLE must sit ABOVE xterm's own ~16ms paint-coalescing (else it splits frames xterm
// would have grouped) yet BELOW the key-repeat interval (~33ms, so held-key bursts stay
// separate and each flushes on its own trailing reposition). 24ms hits that band.
const LIVE_WRITE_IDLE_MS = 24;
const LIVE_WRITE_MAX_MS = 64;
// Typing echo. For ECHO_WINDOW_MS after the user's own input the idle wait drops to
// ECHO_IDLE_MS: the full 24 ms was half of the key-to-screen time (52 ms to 32 ms
// without it, measured 2026-11-28). A frame split into chunks stays together: codex
// 0.172 spaces them about 1.5 ms apart and wraps them in synchronized output
// (DEC 2026), which xterm paints only once the frame has closed. The window is wide
// enough for an echo that takes 100-200 ms to come back on a loaded machine.
const ECHO_IDLE_MS = 4;
const ECHO_WINDOW_MS = 300;

// ED3 resize-wipe repair: how long after OUR OWN background-reactivation
// convergence resize a CSI-3J is treated as codex's resize-triggered wipe (vs. an
// unrelated user/app clear). Generous enough to cover the resize round-trip +
// codex noticing SIGWINCH and repainting; narrow enough that an unrelated `clear`
// run seconds later is never misattributed.
const ED3_EXPECT_WINDOW_MS = 1500;

// How long after a relocation a backend resize is still attributable to that
// relocation, and therefore worth stamping convergenceResizeAt for (design 012
// §6.2). Comfortably covers "observe() initial callback next frame -> fit() ->
// onResize -> 120ms debounce"; short enough that an unrelated `clear` is very
// unlikely to fall inside it. A TUNED constant, not a derived one (§15.3).
const RELOCATION_CONVERGENCE_ARM_MS = 500;

/** What `TerminalEngine.relocateTo` did (design 012 §5). */
export type RelocationResult = 'relocated' | 'aborted';

/**
 * Everything `relocateTo` must be able to put back if it fails partway.
 *
 * `abortRelocation`'s contract is "nothing changed", and it is enforced by
 * restoring from this snapshot rather than by unwinding step by step. Two fields
 * R2 mutates are DELIBERATELY not restored: `resizeEpoch` (a monotonic generation
 * counter — rolling it back would resurrect a decision the bump correctly
 * invalidated) and any `fitTimer` R3 armed (design 012 §5.1 point 2 — leaving it
 * running is provably safe, and the FT rule forbids cancelling it).
 */
interface RelocationSnapshot {
  /** The container the element is still in if R6 throws. */
  container: HTMLElement | null;
  /** Restored so an aborted relocation can never leave the hidden-pane SIGWINCH
   *  park disabled — reviews 093 B2 / 094 B4, the highest-priority regression. */
  surfaceDisplayed: boolean;
  /** Restored so an aborted canvas -> pane move cannot re-wire the CANVAS host
   *  with pane chrome — review 094 B5. */
  paneChrome: boolean;
  /** Restored so an abort cannot leave a <=500ms arm on an engine that never
   *  moved — review 096. */
  convergenceArmUntil: number;
  /** True once R4/R5 have torn the old wiring down, so an abort at R0's
   *  precondition check does not re-wire a container that was never unwired
   *  (which would double-register the four listeners). */
  rewired: boolean;
}

// Backlog 011: window after a suggestion accept during which Enter keydowns are
// swallowed. Covers OS key auto-repeat (~30ms interval after a ~500ms delay)
// without noticeably delaying a deliberate follow-up Enter.
const ACCEPT_ENTER_GUARD_MS = 300;

const clampFontSize = (px: number): number =>
  Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, px));

// First family token of a CSS font-family list (keeps quotes), e.g. '"MesloLGS NF"'.
function firstFontFamily(family: string): string {
  return (family.split(',')[0] ?? family).trim();
}

// Deterministic fallback cache-key counter for engines constructed without a
// cacheKey (no cross-mount reuse). Real callers always pass cacheKey, so this
// has no production effect — it just avoids a non-deterministic random key.
let anonCacheKeySeq = 0;

/**
 * Decide what Ctrl+C should do (backlog 005). 'copy' when smart routing is on AND
 * there is a selection; otherwise 'sigint' (the classic interrupt). Pure so it is
 * unit-testable without an xterm instance.
 */
export function decideCtrlC(hasSelection: boolean, smartEnabled: boolean): 'copy' | 'sigint' {
  return smartEnabled && hasSelection ? 'copy' : 'sigint';
}

/**
 * Choose the text a copy gesture should act on. The live xterm selection wins when
 * present. Otherwise — and ONLY while an app holds mouse tracking on — fall back to
 * the selection we retained during the drag: under mouse tracking xterm clears the
 * live selection on the very pty input (a mouse move, or the right-click that opens
 * the context menu) that precedes the copy, so by copy time the live selection is
 * already empty. In a normal shell the live selection is authoritative, so a retained
 * value is ignored (it would otherwise leave Copy stale-enabled after the user moved
 * on). Pure so it is unit-testable without an xterm instance.
 */
export function pickCopyText(live: string, retained: string, mouseTrackingActive: boolean): string {
  if (live) return live;
  return mouseTrackingActive ? retained : '';
}

// "Selection mode" support. Under a mouse-tracking CLI (Claude/Copilot) xterm forwards
// mouse drags to the app instead of selecting, and Shift+drag does NOT force a local
// selection in the Tauri WebView (the Shift modifier never reaches xterm's mousedown).
// So we SUSPEND the app's mouse capture: writing these DECRSTs to xterm flips
// areMouseEventsActive off, which re-enables xterm's SelectionService — then a plain
// drag selects locally. Resets every tracking + encoding variant; resetting one that
// wasn't set is a harmless no-op.
export const MOUSE_DISABLE_SEQ =
  '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l';

/**
 * Re-enable the mouse tracking that was active before selection mode suspended it,
 * with SGR(1006) encoding (the modern default these CLIs use). Best-effort restore
 * keyed off `term.modes.mouseTrackingMode`. Pure so it is unit-testable.
 */
export function mouseModeEnableSeq(mode: 'none' | 'x10' | 'vt200' | 'drag' | 'any'): string {
  const track =
    mode === 'any' ? '\x1b[?1003h' :
    mode === 'drag' ? '\x1b[?1002h' :
    mode === 'vt200' ? '\x1b[?1000h' :
    mode === 'x10' ? '\x1b[?9h' : '';
  return track ? `${track}\x1b[?1006h` : '';
}

// Backlog 005 refinement: mashing Ctrl+C means "interrupt", even with a selection.
// When this many presses land within the window, force SIGINT (override smart-copy).
export const CTRL_C_BURST_WINDOW_MS = 2000;
export const CTRL_C_BURST_COUNT = 3;

/**
 * True when at least `count` Ctrl+C presses fall within `windowMs` ending at `now`
 * — a burst the user means as "interrupt", which overrides smart-copy. Pure so it
 * is unit-testable without an xterm instance.
 */
export function isCtrlCBurst(
  timestamps: number[],
  now: number,
  windowMs = CTRL_C_BURST_WINDOW_MS,
  count = CTRL_C_BURST_COUNT,
): boolean {
  return timestamps.filter((t) => now - t < windowMs).length >= count;
}

// Known POSIX/readline-style shell profile ids (see compute_available_shells in
// src-tauri/src/pty_manager.rs): 'bash', 'zsh', 'fish', 'cygwin', 'git-bash', and
// any 'wsl'/'wsl-<distro>' id. A WHITELIST, not "everything except cmd/powershell/
// pwsh" — this app also uses ambiguous placeholder shellType values ('default',
// set e.g. by StateManager.resetToDefaultLayout and TerminalPane's fallback chain
// before shell profiles finish loading; 'settings') that do NOT mean "an
// unrecognized POSIX shell". 'default' in particular very often resolves to a
// real PowerShell session (PowerShell 7 is pushed first with is_default:true in
// compute_available_shells), so defaulting unknown ids to POSIX would misfire the
// shim into PowerShell. Unrecognized/ambiguous ids simply don't get the shim,
// same as before this feature existed.
const POSIX_SHELL_RE = /^(bash|zsh|fish|sh|cygwin|git-bash|wsl(-.*)?)$/i;

/**
 * True for shells that read raw VT bytes via their own readline-style line editor
 * (bash, zsh, Git Bash, WSL) — the shells the word-delete shim below targets.
 * False for native Windows console apps (cmd.exe, PowerShell/pwsh), which already
 * get correct word-delete via Win32-Input-Mode + their own native keybindings
 * (PSReadLine's BackwardKillWord/KillWord) and must NOT be shimmed — sending raw
 * ESC-prefixed bytes there would be read as literal Escape + character keystrokes
 * instead of a chord — and false for anything unrecognized (safer default: an
 * unresolved/ambiguous shellType is far more likely to be a disguised Windows
 * console shell in this app than a genuine unlisted POSIX one). Pure so it is
 * unit-testable.
 */
export function isPosixShell(shellType: string | undefined): boolean {
  return !!shellType && POSIX_SHELL_RE.test(shellType);
}

/**
 * Decide the byte sequence for Ctrl+Backspace/Ctrl+Delete word-delete on a plain
 * POSIX/readline shell prompt. A VT-byte shell (bash, zsh) can't distinguish
 * Ctrl+Backspace from a literal Ctrl+H — both encode to the same byte (0x08), a
 * documented ConPTY/terminal limitation — so without this shim it just backspaces
 * one character instead of a word. Win32-Input-Mode and the Kitty protocol already
 * relay these chords with full modifier fidelity to shells that read them natively
 * (PSReadLine, Kitty-protocol TUIs), so this only fires when neither applies.
 * Sequences match readline's own defaults (`M-DEL`/`M-d`) and the same word-boundary
 * semantics as the existing Alt+Arrow word-nav shim (`M-b`/`M-f`) — not unix-word-
 * rubout's whitespace-only boundary. Pure so it is unit-testable without an xterm
 * instance.
 */
export function decideWordDeleteShim(
  key: string,
  mods: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean },
  isNormalBuffer: boolean,
  protocolActive: boolean,
  shellType: string | undefined,
): string | null {
  if (!isNormalBuffer || protocolActive) return null;
  if (!mods.ctrlKey || mods.altKey || mods.shiftKey || mods.metaKey) return null;
  if (!isPosixShell(shellType)) return null;
  if (key === 'Backspace') return '\x1b\x7f'; // Meta+Backspace -> readline backward-kill-word
  if (key === 'Delete') return '\x1bd'; // Meta+d -> readline kill-word
  return null;
}

export interface PathLinkMatch {
  /** 0-based start index within the line string. */
  start: number;
  /** 0-based end index (exclusive). */
  end: number;
  /** The file path WITHOUT the :line:col suffix. */
  path: string;
  line?: number;
  col?: number;
}

// Bounded, ReDoS-safe matcher for file paths in terminal output (backlog 003).
// Six alternatives, each with an optional :line(:col) suffix:
//   1. Windows-abs: C:\foo\bar OR C:/foo/bar (tools/agent logs print either
//      separator). The `(?<![A-Za-z])` guard keeps a URL scheme's single letter
//      before `://` (the `p` in `http://`) from being read as a `p:` drive.
//   2. Anchored relative: ./foo, ../foo, .\foo (either separator) — the leading
//      dot-slash signals user intent, so no file extension is required.
//   3. Home-relative: ~/foo or ~\foo — the `~` is the shell's home-dir shorthand.
//      Without this branch, POSIX-abs below still matches starting at the `/`
//      (its lookbehind doesn't exclude `~`), silently dropping the `~` and
//      turning `~/.config/x` into `/.config/x` — a filesystem-root path that
//      404s instead of resolving under the user's home directory.
//   4. POSIX-abs: /foo/bar — but only at a real boundary. The `(?<![\w.:/\\-])`
//      lookbehind stops the `/` *inside* `origin/develop` (or `http://host/p`)
//      from starting a bogus absolute-path match.
//   5. Bare relative: seg/seg/…/name.ext. The final segment MUST be a strict
//      `name.ext` (dot-separated word groups, no consecutive dots) so git refs
//      (feature/audit-x, origin/develop) AND range expressions (a...b) — none of
//      which form a real filename — are NOT mistaken for files. Folder-only paths
//      need the anchored form (./folder) to be detected.
//   6. Verb-prefixed bare relative: `name.ext` with NO separator, admitted only when an
//      agent-CLI file verb introduces it — `Update(015-x.html)`, `read(app.tsx)`, `Read foo.ts`,
//      `ReadFile: a.md`, `Edited main.rs`. The verb sits in a positive lookbehind, so the match
//      (and with it the underline, the hit-test and Copy Path) covers only the filename. Two
//      forms, both derived from FILE_VERBS below so they cannot drift apart: `Verb(` admits every
//      verb (tool syntax is unambiguous); `Verb ` / `Verb: ` drops PROSE_STARTERS. The ASCII `\b`
//      before the verb keeps `Unread foo.ts` out. The final extension starts with a letter, so
//      `v1.2.3` is not a file — at the cost of digit-first extensions such as `.7z` after a
//      verb. The trailing lookahead makes the token END there: not followed by a word char, a
//      separator, or a dot-run that leads to one — so `Read(archive.tar.7z)` does not link
//      `archive.tar` and `Read foo.ts..bar` does not link `foo.ts`, while `read config.json.`
//      and `Edited a.rs...` still link. The row form stays ambiguous for prose such as
//      `Remove example.com from the hosts file` (accepted: the cost is a "File not found" toast).
// Negated/anchored char classes keep branches 1-5 free of unbounded backtracking. Branch 6's
// lookbehind is evaluated at every scan position, so its separator is bounded (`{1,8}` — nine
// spaces do not link) and its tail is right-anchored.

// Verbs an agent CLI prints in front of a file it touched. ONE list; the two branch-6 forms are
// derived from it, so a verb added here is admitted by both (minus PROSE_STARTERS for the row form).
const FILE_VERBS = [
  'Read', 'Write', 'Edit', 'Update', 'Create', 'Delete', 'Remove', 'MultiEdit', 'NotebookEdit',
  'ReadFile', 'WriteFile', 'Open', 'View',
  'Edited', 'Created', 'Deleted', 'Removed', 'Updated', 'Wrote',
];
// Imperatives that open ordinary prose too often to trust without `Verb(` tool syntax:
// `Open example.com in your browser`, `Create Node.js project`, `View ...`.
const PROSE_STARTERS = new Set(['Open', 'View', 'Create']);
/** `ReadFile` → `[Rr]ead[Ff]ile`: each capital may also be lower-case (opencode prints `edit(`). */
const verbAlternation = (verbs: string[]): string =>
  verbs.map((v) => v.replace(/[A-Z]/g, (c) => `[${c}${c.toLowerCase()}]`)).join('|');
const VERB_PAREN = `\\b(?:${verbAlternation(FILE_VERBS)})\\(`;
const VERB_ROW = `\\b(?:${verbAlternation(FILE_VERBS.filter((v) => !PROSE_STARTERS.has(v)))}):?[ \\t]{1,8}`;

const PATH_RE = new RegExp(
  '(?:' +
    // Branches 1-5, kept as a literal so their escaping is exactly what the notes above describe.
    /(?<![A-Za-z])[A-Za-z]:[\\/][^\s:*?"<>|]+|\.{1,2}[\\/][^\s:*?"<>|]+|(?<![\w.:/\\~-])~[\\/][^\s:*?"<>|]+|(?<![\w.:/\\-])\/[^\s:*?"<>|]+|[\w.-]+(?:[\\/][\w.-]+)*[\\/][\w-]+(?:\.[\w-]+)+/.source +
    // Branch 6.
    `|(?<=${VERB_PAREN}|${VERB_ROW})[\\w-]+(?:\\.[\\w-]+)*\\.[A-Za-z][\\w-]*(?![\\w\\\\/-]|\\.+[\\w\\\\/-])` +
    ')(?::(\\d+)(?::(\\d+))?)?',
  'g',
);

// Strip trailing punctuation that terminals / markdown / tool logs place right
// AFTER a path but that isn't part of it — e.g. the `)` in `Write(C:\a\b.md)` or
// a sentence-final `.`/`,`. Closing brackets are only stripped when UNBALANCED
// within the path itself, so a genuine `dir/file(1).txt` keeps its parens.
function trimPathTrailing(path: string): string {
  let end = path.length;
  for (;;) {
    const ch = path[end - 1];
    if (ch === undefined) break;
    if ('.,;!?"\'`'.includes(ch)) {
      end--;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      const body = path.slice(0, end);
      const opens = body.split(open).length - 1;
      const closes = body.split(ch).length - 1;
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return path.slice(0, end);
}

/**
 * What counts as a URL — for the UNDERLINE and for "Copy Link" alike (Tam, 2026-08-21).
 *
 * **This is `WebLinksAddon`'s own default pattern, and it is exported so the addon is handed
 * THIS object rather than falling back to its private copy** (`ILinkProviderOptions.urlRegex`,
 * see `mount()`). That is the whole point of it living here.
 *
 * The alternative was to write a second URL regex for the context menu to hit-test with, and
 * that second regex is a defect generator: every shape the two disagree about is either a link
 * xterm underlines with no Copy Link on it, or a Copy Link offered over text that is not drawn
 * as a link at all. Neither is discoverable — you have to right-click the one exotic URL that
 * falls in the gap. Passing one regex to both removes the gap by construction instead of
 * pinning it with a test table that can only ever sample it.
 *
 * **MUST NOT be global**, and that is a hard requirement rather than hygiene. `LinkComputer`
 * re-derives its own scanner as `new RegExp(source, (flags || '') + 'g')` — so a `/g` here
 * produces the flag string `'gg'`, and `new RegExp(x, 'gg')` throws
 * `SyntaxError: Invalid flags`. Every link computation on every hover would throw, and URL
 * detection would stop working entirely. `findUrlLinks` therefore clones it per scan rather
 * than making this object global.
 *
 * The good news from the same line: because the addon CLONES, it never touches our `lastIndex`,
 * so sharing one object between the addon and `getLinkAt` is safe in the other direction too.
 */
export const URL_RE = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/;

/** Where a URL sits in one stitched logical line. Mirrors `PathLinkMatch`'s shape. */
export interface UrlLinkMatch {
  start: number;
  /** Exclusive, like `PathLinkMatch.end`. */
  end: number;
  url: string;
}

/**
 * Every URL in one logical line of terminal text.
 *
 * Its own global clone of `URL_RE` per call: the shared object must stay non-global (see above),
 * and a module-level global copy would carry `lastIndex` between calls exactly as badly.
 */
export function findUrlLinks(text: string): UrlLinkMatch[] {
  const re = new RegExp(URL_RE.source, 'g');
  const out: UrlLinkMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length, url: m[0] });
    // A zero-length match would spin here forever. The pattern cannot produce one — it requires
    // a scheme — but `lastIndex` advancing is the invariant this loop rests on, so it is made
    // explicit rather than inferred.
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

/**
 * Which link, if any, covers character `idx` of a stitched logical line.
 *
 * **URLs are tested before paths, and that ordering is load-bearing.**
 * `https://example.com/a/b.txt` satisfies both matchers — `findPathLinks` claims a fragment of
 * it — so testing paths first would offer "Copy Path" over a piece of every link in the
 * terminal, putting a meaningless string on the clipboard. The scheme is what decides which
 * kind of thing this is.
 *
 * Pure, and exported, so the decision is tested against text and an index rather than through a
 * mounted terminal — see `getLinkAt`, which is the glue that produces the index.
 */
export function linkAtIndex(text: string, idx: number): TerminalLinkHit | null {
  for (const u of findUrlLinks(text)) {
    if (idx >= u.start && idx < u.end) return { kind: 'url', text: u.url };
  }
  for (const p of findPathLinks(text)) {
    if (idx >= p.start && idx < p.end) return { kind: 'path', text: p.path };
  }
  return null;
}

/** The slice of xterm's `IBufferCell` this module needs. */
interface LinkableCell {
  getChars(): string;
  getWidth(): number;
}

/** The slice of xterm's `IBufferLine` the cell→string mapping needs. */
export interface CellAddressableLine {
  getCell(x: number): LinkableCell | undefined;
}

/**
 * A CELL column as an index into that row's `translateToString()` output.
 *
 * **These are two different coordinate spaces, and conflating them is a real defect rather than
 * a rounding error.** A double-width character — CJK, most emoji, many box-drawing glyphs —
 * occupies TWO cells but contributes ONE index to the string; a surrogate-pair emoji occupies two
 * cells and contributes TWO. So on any line containing one, cell index and string index drift
 * apart and every hit-test after it is wrong. Concretely, on `你好 https://a.test` the URL starts
 * at cell 5 and string index 3: right-clicking the URL's first character reads a character three
 * places into it, and right-clicking 好 — cell 3 — reads index 3, which is inside the URL, so the
 * menu offers "Copy Link" for a click on a Chinese character.
 *
 * xterm has the same problem in reverse and solves it the same way (`LinkComputer._mapStrIdx`
 * walks cells accumulating `getChars().length`); this is that walk, in the other direction.
 *
 * A cell of width 0 is the RIGHT HALF of the wide cell before it, so a click there resolves to
 * that character's index rather than to the next one — clicking either half of 好 means 好.
 */
export function cellToStringIndex(line: CellAddressableLine, col: number): number {
  // Back up out of a continuation cell first, so both halves of a wide glyph agree.
  let c = col;
  while (c > 0 && line.getCell(c)?.getWidth() === 0) c -= 1;

  let idx = 0;
  for (let i = 0; i < c; i += 1) {
    const cell = line.getCell(i);
    if (!cell) break;
    if (cell.getWidth() === 0) continue;
    // A blank cell reports `''` but `translateToString` writes a space for it, so it still
    // advances the string by one. `|| 1` is that space, not a guess.
    idx += cell.getChars().length || 1;
  }
  return idx;
}

/**
 * A row-local STRING index as a CELL column — the inverse walk of `cellToStringIndex`.
 *
 * Needed because `wrappedBufferRange` produces xterm buffer coordinates, and xterm draws a link
 * range in CELLS. It used to hand the stitched string offset straight through as `x`, which is
 * the same conflation `cellToStringIndex` exists to prevent, only in the other direction: on a
 * row with a wide glyph ahead of the match, the underline and its click hitbox were drawn one
 * cell to the LEFT per preceding wide glyph.
 *
 * Mirrors `translateToString`'s own walk so the two agree by construction — a cell of width 0
 * contributes nothing to the string, and every other cell advances it by
 * `getChars().length || 1` (the `|| 1` is the space a blank cell renders as, not a guess).
 * After each glyph the width-0 continuation cells are swallowed, so the NEXT string index maps
 * to the next real glyph's LEFT cell rather than to the right half of the one before it — the
 * exact pairing that makes `stringIndexToCell(cellToStringIndex(line, c)) === c` for every cell
 * that starts a character.
 *
 * Two edges, both deliberate and both pinned by tests:
 *  - An index that lands INSIDE a surrogate pair has no cell of its own; the cell after the pair
 *    is returned, because there is no smaller answer that is a real cell boundary.
 *  - Past the end of the line the walk runs out of cells and falls back to one cell per
 *    remaining character, which is what `translateToString` would have produced for the blanks.
 */
export function stringIndexToCell(line: CellAddressableLine, idx: number): number {
  let col = 0;
  let at = 0;
  while (at < idx) {
    const cell = line.getCell(col);
    if (!cell) break;
    at += cell.getChars().length || 1;
    col += 1;
    while (line.getCell(col)?.getWidth() === 0) col += 1;
  }
  return at < idx ? col + (idx - at) : col;
}

/** What `pointToCell` needs to know about the rendered terminal element. */
export interface RenderedTerminalBox {
  /** `getBoundingClientRect()` — POST-transform, in viewport pixels. */
  rect: { left: number; top: number; width: number; height: number };
  /** Layout size — PRE-transform. The ratio of the two is the CSS scale in effect. */
  offsetWidth: number;
  offsetHeight: number;
  /** One cell, in untransformed CSS pixels, from xterm's render service. */
  cell: { width: number; height: number };
  cols: number;
  rows: number;
}

/**
 * A viewport point as a terminal cell, or `null` when the point is outside the grid.
 *
 * **The scale reconciliation is the whole reason this is not two divisions.**
 * `getBoundingClientRect()` reports post-transform pixels while `cell` is in untransformed CSS
 * pixels, so on the canvas overlay — where `.canvas-surface` carries a `scale()` — the two are
 * in different units and a naive division hit-tests the wrong cell by the scale factor. Dividing
 * by the MEASURED ratio handles any transform rather than the one case we happen to know about,
 * and is exactly a no-op at scale 1, which is every ordinary pane.
 */
export function pointToCell(
  clientX: number,
  clientY: number,
  box: RenderedTerminalBox,
): { col: number; row: number } | null {
  const { rect, cell } = box;
  if (!(cell.width > 0) || !(cell.height > 0)) return null;
  /**
   * An element that occupies no space contains no point, so there is no cell to report.
   *
   * Checked explicitly because the scale fallback below hides it: a hidden terminal measures 0
   * in `offsetWidth` AND in `rect.width`, `offsetWidth > 0` is false, the fallback substitutes a
   * scale of 1, and the arithmetic then happily divides the click's own coordinates by the cell
   * size and returns a plausible cell inside a box with no pixels. The grid bounds below cannot
   * catch it — the fabricated cell is a perfectly legal column and row. Found by its own test.
   */
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  // `> 0` guards rather than a bare `||`, so a NaN ratio (from a zero-size layout box) is
  // rejected instead of propagating into `Math.floor`.
  const scaleX = box.offsetWidth > 0 ? rect.width / box.offsetWidth : 1;
  const scaleY = box.offsetHeight > 0 ? rect.height / box.offsetHeight : 1;
  if (!(scaleX > 0) || !(scaleY > 0)) return null;

  const col = Math.floor((clientX - rect.left) / (cell.width * scaleX));
  const row = Math.floor((clientY - rect.top) / (cell.height * scaleY));
  if (col < 0 || col >= box.cols || row < 0 || row >= box.rows) return null;
  return { col, row };
}

/** Find file-path links (with optional :line:col) in one line of terminal text. */
export function findPathLinks(text: string): PathLinkMatch[] {
  const out: PathLinkMatch[] = [];
  PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_RE.exec(text)) !== null) {
    const whole = m[0];
    const line = m[1] ? parseInt(m[1], 10) : undefined;
    const col = m[2] ? parseInt(m[2], 10) : undefined;
    // Strip the :line:col suffix from the path body.
    let pathLen = whole.length;
    if (m[1]) {
      const suffix = ':' + m[1] + (m[2] ? ':' + m[2] : '');
      pathLen = whole.length - suffix.length;
    }
    // Trim trailing wrapper/sentence punctuation only when there's no :line:col
    // suffix — a suffix already terminates the match before any such char.
    const rawPath = whole.slice(0, pathLen);
    const path = m[1] ? rawPath : trimPathTrailing(rawPath);
    out.push({ start: m.index, end: m.index + path.length, path, line, col });
  }
  return out;
}

// A logical line can span many buffer rows when it soft-wraps. Cap how many rows
// get stitched together per hover so a pathological single line (e.g. `cat` of a
// minified file) can't turn every provideLinks call into a huge walk.
const MAX_WRAPPED_LINK_ROWS = 64;

export interface WrappedLineInfo {
  /** 0-based buffer row where the logical line starts. */
  firstRow: number;
  /** The logical line with wrapped continuation rows joined. */
  text: string;
  /** rowStarts[i] = index in `text` where buffer row (firstRow + i) begins. */
  rowStarts: number[];
  /** rowIndents[i] = leading blank cells of buffer row (firstRow + i) dropped before
   *  concatenation. 0 for row 0 and for every soft-wrapped row. Because only literal
   *  ' ' cells (width 1, one char each) are ever dropped, this count is identical in
   *  cell space and in row-local string space — which is what lets one number serve
   *  both mapping directions. */
  rowIndents: number[];
}

interface LinkableBufferLine {
  isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
  /** Cell-level access. Row fullness (G1 below) is a question about CELLS: characters and
   *  cells stop agreeing the moment the row holds a wide glyph, so `translateToString()[cols-1]`
   *  answers a different question. `line.length - 1` is no substitute either — xterm's own
   *  typings warn `length` may exceed `cols` after a resize. */
  getCell(x: number): LinkableCell | undefined;
}

/**
 * A continuation head that is ROOTED — it starts a path from a filesystem anchor rather than
 * continuing one. Used only by guard G5.
 *
 * `/`, `\`, `./`, `../`, `~/` and `C:` are the five shapes that can only ever BEGIN a path, which
 * is what an indented listing's rows do. The tail of a wrapped path never begins with one: the
 * break falls inside a segment, so the continuation starts with segment characters.
 *
 * Deliberately NOT "the head parses as a complete `PATH_RE` match" (what G5 asked until review
 * round 1). That test is width-dependent to the point of uselessness: `PATH_RE`'s bare-relative
 * branch matches any `seg/…/name.ext`, so for the plan's own headline path the head parses whole
 * at every break outside the final segment's stem, and the join fired at only ~38% of the
 * possible break positions — the SAME path linked or not depending on the terminal's width.
 * Rooted-only takes that to ~79% (see the sweep test, which pins every position).
 */
const ROOTED_HEAD_RE = /^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[A-Za-z]:)/;

/**
 * Does a path segment read as a FINISHED filename? Used only by guard G7.
 *
 * Applied to the LAST segment of row N's trailing token, never to the whole token: `webpack` in
 * `webpack/config.js` is not an extension, and `config.js` is.
 *
 * The trailing `[^A-Za-z0-9]*` is the whole subtlety, and it was found by review. Anchoring the
 * extension at `$` asks "does this token END in `.ext`", when the question is "is this token
 * FINISHED" — and a printer routinely puts one more character after the extension. `config.js.`
 * at a sentence end and `config.js-` both slipped past a `$`-anchored test, and both FUSE when
 * joined: `webpack/config.js.` + `v5.91.0` stitches to `webpack/config.js.v5.91.0`, one wrong
 * link where a correct one used to be. Trailing punctuation that TERMINATES a match on both
 * sides — `"`, `)`, `,` — is not in this class and was measured not to be: the join adds text
 * the matcher cannot reach, so the original link survives byte-identical.
 */
const FINISHED_SEGMENT_RE = /\.[A-Za-z0-9_]{1,8}[^A-Za-z0-9]*$/;

/**
 * Does row N's trailing token end in a `:line` / `:line:col` reference? Also guard G7.
 *
 * A diagnostic reference is finished the same way a filename is, and it fuses in its own way:
 * `Button.tsx:42` followed by an indented head that starts with a digit stitches to
 * `Button.tsx:425`, silently moving the line number. Nothing legitimate is lost by refusing —
 * a real wrap landing right after `:42` leaves the head starting `:`, which G2 already rejects.
 * A wrap landing INSIDE the digits is refused too; that is a genuine miss, and it is listed with
 * the others below rather than left to be rediscovered.
 */
const LINE_REFERENCE_TAIL_RE = /:\d+$/;

/**
 * How many cells short of the right edge a row may still end and be read as "ran out of
 * columns" by guard G1. Used only there.
 *
 * An app that lays its text out in a box NARROWER than the terminal hard-wraps at the box edge,
 * not the grid edge, so the row it left behind is never full. Measured on Claude Code 2.1 by
 * replaying real ConPTY captures through xterm at 80, 100 and 120 columns: its tool-result
 * block (`⎿  …`) is 5 cells narrower than the terminal at every width, its prompt echo 1 cell
 * narrower, while its prose and `Tool(…)` rows fill the grid. That block is where every
 * reported miss lived — a
 * screenshot path in a Bash result, a `Reading 1 file…` path — and under a full-row-only G1
 * none of them could ever join. 8 covers the measured 5 with room for a margin that moves,
 * without reaching the rows word-wrap leaves behind (see G1 for what bounds the other side).
 */
const HARD_WRAP_EDGE_SLACK = 8;

/**
 * The cell column of the last cell in row `line` that holds content, looking no further left
 * than `cols - 1 - HARD_WRAP_EDGE_SLACK`; `-1` when every cell in that window is blank.
 *
 * "Content" is any cell whose characters are not whitespace, PLUS a width-0 cell: that is the
 * right half of a double-width glyph, which reports `''` for the same reason a blank does and
 * means the opposite. An absent cell is a row shorter than the grid, i.e. blank. A PAINTED space
 * (`' '`) is blank too: a path contains no whitespace, so a wrap never breaks across one.
 */
function lastContentCell(line: LinkableBufferLine, cols: number): number {
  for (let x = cols - 1; x >= Math.max(0, cols - 1 - HARD_WRAP_EDGE_SLACK); x--) {
    const cell = line.getCell(x);
    if (!cell) continue;
    if (cell.getWidth() === 0 || cell.getChars().trim() !== '') return x;
  }
  return -1;
}

/**
 * Does buffer row `prev` HARD-wrap into row `next`, and if so how many leading blanks of `next`
 * are the app's hanging indent? Returns the indent length, or `null` for "these are two
 * independent lines".
 *
 * A hard wrap is not xterm's soft wrap: the application emitted a newline and indented the
 * continuation itself, so `next.isWrapped` is FALSE and real whitespace was inserted. Nothing
 * marks it, so it has to be inferred, and inferring wrongly fabricates a link out of two
 * unrelated rows. The guards are the inference, each one rejecting a shape that measurably
 * occurs in real tool output (`git status`, cargo diagnostics, pytest asserts, `ls -R`,
 * wrapped URLs). Each is pinned by a test that fails if that single guard is deleted.
 *
 * **G3 — "row `prev` alone already holds a PATH_RE match ending exactly at the row end" — is
 * deliberately NOT one of them, and that exclusion is the single most important decision here.**
 * G3 is FALSE for the bare-relative form of the real failing case (`docs/plan/027-canvas-sea` +
 * `    rch.md`), which is the commonest shape in agent and tool output, because the fragment on
 * row `prev` has no trailing `name.ext` for `PATH_RE`'s last branch to anchor on. Requiring G3
 * would fix four path shapes and leave the fifth — the frequent one — broken. Reviewers ask
 * about it every time; the answer is the truth table below, not a re-argument.
 *
 * Truth table, re-derived against the guards as they now stand (`R*` must join, `F*` must not):
 *
 * | case                                                  | G1 | G2 | G4 | G5 | G6 | G7 | join |
 * |-------------------------------------------------------|----|----|----|----|----|----|------|
 * | R1 win-abs `…\D--sources-work-rephlo\mem` + `ory\…`    | T  | T  | T  | T  | T  | T  |  ✔   |
 * | R2 bare-relative `docs/plan/027-canvas-sea` + `rch.md` | T  | T  | T  | T  | T  | T  |  ✔   |
 * | R3 posix-abs `/srv/app/util` + `s.ts`                  | T  | T  | T  | T  | T  | T  |  ✔   |
 * | R4 hard-wrapped URL `…/a/very/lo` + `ng/path/f.html`   | T  | T  | T  | T  | T  | T  |  ✔   |
 * | R5 Claude Code result `⎿  shot C:\…\sc` + `ratchpad\…`| T* | T  | T  | T  | T  | T  |  ✔   |
 * | F3 `git status` two `modified:` rows                   | T  | T  | F  | —  | —  | —  |  ✘   |
 * | F4 cargo `--> src/main.rs:12:5`                        | T  | T  | F  | —  | —  | —  |  ✘   |
 * | F9 pytest `assert 1 == 2`                              | T  | T  | F  | —  | —  | —  |  ✘   |
 * | F10 indented listing `/etc/app` + `/etc/app/main.conf` | T  | T  | T  | F  | —  | —  |  ✘   |
 * | F2 `ls -R` heading ending in `/`                       | T  | T  | T  | T  | F  | —  |  ✘   |
 * | F11 `built with webpack/config.js` + `v5.91.0 warn`    | T  | T  | T  | T  | T  | F  |  ✘   |
 * | F12 prose `…under the tests` (5 short) + `src/x.ts`     | F* | —  | —  | —  | —  | —  |  ✘   |
 *
 * R5 is the reported case (a Bash-result screenshot path, replayed from a real capture at 120
 * columns): row `prev` is 115 cells because Claude Code's result block is 5 narrower than the
 * grid, so the first G1 — "row is FULL" — refused it at every width. `T*` is G1's second tier:
 * within HARD_WRAP_EDGE_SLACK of the edge AND the trailing token holds a separator. F12 is the
 * shape that tier must keep out — word-wrapped prose ends near the edge as a matter of course,
 * and the next row of an agent's answer is often an indented path — and it fails on the
 * separator half of the test. The same prose row exactly FULL still joins (F12 with `F*`→`T`):
 * that is the residue class below, unchanged.
 *
 * R4 moved from ✘ to ✔ when G5 narrowed to "rooted", and that is a fix rather than residue: a
 * URL really was hard-wrapped, so reconstructing it is what the user asked for. It is offered by
 * right-click but not underlined on hover, because `WebLinksAddon` does its own soft-wrap-only
 * walk (plan 027 §3.6).
 *
 * **Known residue, accepted rather than hidden.** A full row — or, since G1's second tier, a
 * row within HARD_WRAP_EDGE_SLACK of the edge — whose trailing token is path-shaped but carries
 * NO extension, followed by an indented path, still joins: `/var/log/app` +
 * `    src/index.ts` becomes `/var/log/appsrc/index.ts`. When that token was already a working
 * link, the join REPLACES it — the underline covers a path that does not exist, and Copy Path
 * yields the wrong string. G7 rejects the members whose trailing token reads as FINISHED — it
 * carries an extension, with or without one trailing punctuation character, or a `:line`
 * reference. The members it cannot reject are the ones whose token is genuinely
 * indistinguishable from a wrapped fragment: `/var/log/app` is a complete path AND a plausible
 * prefix of a longer one, and telling them apart needs the excluded G3.
 *
 * That sentence used to read "G7 removes the common half of this class (a printed filename
 * almost always ends in an extension)". Review showed the parenthesis was doing the work and was
 * wrong: `$`-anchored, G7 did not see `config.js.` or `config.js-`, both of which fuse. The
 * lesson is kept here because the wording is the kind that reads as verified — a claim about how
 * often a shape occurs, standing in for a claim about what the code tests.
 *
 * **Break positions this guard set still misses** on a genuinely wrapped path (all pinned, by
 * index, in the `sweeps every wrap position` test — 22 of 103 for the plan's headline path):
 *  - the wrap lands exactly BEFORE a separator, so the head is rooted (G5);
 *  - exactly AFTER a separator, so row `prev` ends at one (G6 — indistinguishable from `ls -R`);
 *  - inside a dot-led segment such as `.claude`, so row `prev` looks like a finished filename
 *    (G7), or after the final `.` so the head holds no `.`/`/`/`\` at all (G4);
 *  - immediately after a drive letter, where the head starts `:` (G2);
 *  - inside the digits of a `:line` reference, so row `prev` ends `…:4` and reads as a finished
 *    diagnostic (G7). Landing just AFTER the digits is not a miss — G2 refuses the `:`-led head
 *    first — so this costs only the positions strictly inside the number.
 * The count above is for the headline path, which carries no `:line`; a path that does has that
 * many more. The LIST is the durable part, not the number.
 * Each is a guard doing its job on a shape it cannot tell apart from a false positive. They are
 * recorded so the next reader recognises them instead of re-discovering them as bugs.
 */
function hardWrapIndent(
  prev: LinkableBufferLine,
  next: LinkableBufferLine,
  cols: number,
): number | null {
  // G1 — row `prev` RAN OUT OF COLUMNS. A hard wrap happens because the text hit the edge of
  // whatever box the app laid it out in, so a row with room left in it ended for some other
  // reason and continues nothing. This is also what keeps a painted TUI screen out: an
  // alt-screen row is padded with blanks to the right edge, so almost every one of them fails
  // here — which is why no `buffer.type === 'alternate'` bail-out is needed, and why adding one
  // would delete the fix for ratatui/codex output.
  //
  // "The edge" is NOT always the grid edge, and reading it that way is the defect this guard
  // shipped with: an Ink app lays its blocks out narrower than the terminal (Claude Code's
  // tool-result block by 5 cells — see HARD_WRAP_EDGE_SLACK for the measurement), so the row it
  // hard-wrapped was never full and a full-row test refused every one of them. Two tiers, then:
  //  - the row is FULL (content in the last cell): accepted as before, no further question;
  //  - the row ends within HARD_WRAP_EDGE_SLACK of the edge: accepted only if its trailing
  //    token already holds a path separator (checked below, once `tail` exists). Word-wrap
  //    leaves prose rows anywhere in the last word-length of cells, and a prose row followed
  //    by an indented path is common in agent output; requiring the tail to be a demonstrable
  //    path fragment — not merely a word — keeps that shape out. A break inside a path's FIRST
  //    segment (`doc` + `s/plan/x.md`) is therefore a miss on a narrow-box row; it never was
  //    reachable on such rows, and it still joins on a full one.
  // What `lastContentCell` counts as content, and why a painted `' '` is not, is documented on
  // it. Both `G6` and `G7` below read `tail`, which is sliced from the right-TRIMMED row text:
  // on a narrow-box row the unwritten cells beyond the content would otherwise put a run of
  // blanks at the end, leaving the slice EMPTY and both guards testing `''` vacuously — the
  // same failure a painted space at the edge used to cause.
  const contentEnd = lastContentCell(prev, cols);
  if (contentEnd < 0) return null;
  const nearEdgeOnly = contentEnd < cols - 1;

  const nextText = next.translateToString(false);

  // G2 — row `next` opens with a hanging indent, and what follows it could start a path. Only
  // literal ' ' is counted (never \t or any other blank), because this one number is also used
  // as a CELL count when mapping coordinates back, and only a space is guaranteed to be one
  // cell wide and one character long.
  let indent = 0;
  while (nextText[indent] === ' ') indent += 1;
  if (indent === 0) return null;
  const head = nextText.slice(indent).split(' ')[0];
  if (!/^[A-Za-z0-9_.~/\\-]/.test(head)) return null;

  // G4 — the continuation head looks like part of a path rather than prose. Without it, any two
  // rows where the second is indented join: `git status`'s consecutive `modified:` lines, a
  // cargo `--> src/main.rs:12:5` under its error, a pytest `assert 1 == 2`.
  if (!/[./\\]/.test(head)) return null;

  // G5 — the head is not ROOTED. A head anchored at `/`, `\`, `./`, `../`, `~/` or a drive letter
  // STARTS a path, which is what the rows of an indented listing do; the tail of a wrapped path
  // breaks inside a segment and can never begin that way. A bare-relative head is deliberately
  // allowed through — see ROOTED_HEAD_RE for why the stricter "parses as a whole path" form of
  // this guard made the join depend on the terminal's width.
  if (ROOTED_HEAD_RE.test(head)) return null;

  // G6 — row `prev` does not end at a separator. A path that ends in `/` or `\` is complete as
  // written (an `ls -R` directory heading); joining the next row's filename onto it invents a
  // path nobody printed.
  const prevText = prev.translateToString(true);
  const tail = prevText.slice(prevText.lastIndexOf(' ') + 1);
  // G1, second tier (see above): a row that stopped short of the grid edge is trusted only when
  // what it stopped in is visibly a path — a token that already crossed a separator.
  if (nearEdgeOnly && !/[\\/]/.test(tail)) return null;
  if (tail.endsWith('/') || tail.endsWith('\\')) return null;

  // G7 — row `prev` does not already end in a FINISHED reference. A token that carries an
  // extension, or a `:line`/`:line:col`, is complete as written, exactly like G6's separator
  // case, so the row filled the grid by coincidence rather than by running out of room.
  // Appending to it does not just add a spurious link, it DESTROYS a correct one:
  // `built with webpack/config.js` (a full row) + `  v5.91.0 warn` stitches to
  // `webpack/config.jsv5.91.0`, so the link that opened the right file now opens nothing and
  // Copy Path returns a path that does not exist.
  //
  // "Finished" is asked of the token, not of its last character — see the two patterns' notes.
  // A `$`-anchored extension test answers a narrower question and let `config.js.` and
  // `config.js-` through, which fuse.
  if (LINE_REFERENCE_TAIL_RE.test(tail)) return null;
  const seg = tail.slice(Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\')) + 1);
  if (FINISHED_SEGMENT_RE.test(seg)) return null;

  return indent;
}

/**
 * Stitch the full logical line containing buffer row `row` (0-based). A row with
 * `isWrapped` continues the PREVIOUS row (real xterm semantics), so walk back to
 * the line start, then join forward across continuations. Interior rows keep
 * trailing spaces (they are real characters of the logical line); only the final
 * row is right-trimmed. Returns null for a missing row or a line over the cap.
 *
 * Also joins a HARD-wrapped continuation — a row the application itself indented after a
 * newline, where `isWrapped` is false — when `hardWrapIndent` accepts the pair. The indent is
 * DROPPED rather than kept: every `PATH_RE` branch stops at the first space, so a join that
 * preserved it would still hand the matcher a truncated path and change nothing.
 *
 * `cols` is REQUIRED and deliberately not defaulted (`default-parameter-hides-a-dropped-
 * argument`): row fullness cannot be asked without it, and a call site that forgot it would go
 * on compiling while silently keeping the old soft-wrap-only behaviour on that one surface.
 */
export function collectWrappedLine(
  buffer: { getLine(n: number): LinkableBufferLine | undefined },
  row: number,
  cols: number,
  maxRows = MAX_WRAPPED_LINK_ROWS,
): WrappedLineInfo | null {
  if (!buffer.getLine(row)) return null;
  let first = row;
  let guard = maxRows;
  // The backward walk applies the SAME guards as the forward one, symmetrically — otherwise
  // hovering the continuation row of a hard-wrapped path would find only its tail, and the same
  // path would be a link from one row and not from the other.
  for (;;) {
    if (first <= 0) break;
    const cur = buffer.getLine(first);
    if (!cur) break;
    const prev = buffer.getLine(first - 1);
    const continues = cur.isWrapped
      || (!!prev && hardWrapIndent(prev, cur, cols) !== null);
    if (!continues) break;
    if (--guard <= 0) return null;
    first--;
  }
  const rowStarts: number[] = [];
  const rowIndents: number[] = [];
  let text = '';
  // Leading blanks to drop from the row about to be appended. Decided by the PREVIOUS
  // iteration, because "is this a hard-wrapped continuation" is a question about the pair.
  let indent = 0;
  for (let r = first; r - first < maxRows; r++) {
    const line = buffer.getLine(r);
    if (!line) break; // a line shouldn't vanish mid-walk, but stop cleanly
    rowStarts.push(text.length);
    rowIndents.push(indent);
    const next = buffer.getLine(r + 1);
    if (next?.isWrapped) {
      text += line.translateToString(false).slice(indent);
      indent = 0;
      continue;
    }
    const hard = next ? hardWrapIndent(line, next, cols) : null;
    if (hard !== null) {
      // Right-TRIMMED, unlike the soft-wrap branch above: a hard-wrapped row that stopped short
      // of the grid (G1's second tier) has unwritten cells after its content, which
      // `translateToString(false)` renders as spaces — and a run of spaces inside the join hands
      // the matcher a path that ends at the row edge, exactly the truncation the join exists to
      // undo. A path contains no whitespace, so nothing real is lost.
      text += line.translateToString(true).slice(indent);
      indent = hard;
      continue;
    }
    text += line.translateToString(true).slice(indent);
    return { firstRow: first, text, rowStarts, rowIndents };
  }
  return null; // hit the cap (or a hole) before the logical line ended
}

/**
 * Map a [start, endExclusive) character range in a stitched logical line back to
 * xterm 1-based buffer coordinates (range end is inclusive of the last cell).
 * Equals the old single-row mapping (`{x: start+1}` / `{x: end}`) when the line
 * occupies one row and holds no wide glyph.
 *
 * Two corrections live in `rowLocal`/`cellOf`, and both are needed:
 *
 *  - `+ rowIndents[r]`, because a hard-wrapped row's leading blanks were dropped from `text`
 *    but are still drawn on screen, so a stitched offset is that many characters short of where
 *    the glyph actually sits. NOT folded into `rowStarts`: the `while (r > 0 && …)` scan below
 *    depends on `rowStarts` staying a monotonic map of stitched indices.
 *  - `stringIndexToCell`, because `x` is a CELL column and the sum so far is a string index.
 *    Without it the range is drawn one cell left per preceding wide glyph — the defect class in
 *    `cell-column-is-not-a-string-index`, which was sitting inside this function.
 *
 * **`start` and `end` apply their `+1` in different places, and that asymmetry is the point.**
 * `start` maps the first character's index and adds one to make the column 1-based. `end` must
 * report the LAST cell the final character occupies, so it maps the index AFTER the match — the
 * 0-based cell where the next character begins is exactly the 1-based cell where this one ends —
 * and adds nothing afterwards. Mapping `endExclusive - 1` and adding one outside is what it did
 * before, and it over-extends by a cell whenever the match ends in a surrogate pair:
 * `stringIndexToCell` documents that an index inside a pair resolves to the cell AFTER the pair,
 * and `endExclusive - 1` is the LOW surrogate. On `see /tmp/a/😀` the range then covered one cell
 * of unrelated text, which xterm underlines and accepts a Ctrl+click on.
 *
 * The ROW is still chosen from `endExclusive - 1`, deliberately: `endExclusive` belongs to the
 * next row whenever a match ends exactly at a row boundary, and the range would run off onto it.
 *
 * The `buffer` is a PARAMETER rather than a field on `WrappedLineInfo` on purpose: xterm
 * recycles buffer lines as output scrolls, so an `info` that held line objects would be a
 * snapshot that silently starts mapping through rows that have since been overwritten. Taking
 * the buffer here means the cells are read at the moment the range is asked for. A row whose
 * line has gone falls back to treating the string index as the column, which is exactly the
 * pre-existing behaviour and is correct for every row without a wide glyph.
 */
export function wrappedBufferRange(
  info: WrappedLineInfo,
  buffer: { getLine(n: number): CellAddressableLine | undefined },
  start: number,
  endExclusive: number,
): { start: { x: number; y: number }; end: { x: number; y: number } } {
  const rowOf = (idx: number): number => {
    let r = info.rowStarts.length - 1;
    while (r > 0 && info.rowStarts[r] > idx) r--;
    return r;
  };
  const rowLocal = (idx: number, r: number): number =>
    idx - info.rowStarts[r] + (info.rowIndents[r] ?? 0);
  const cellOf = (r: number, inRow: number): number => {
    const line = buffer.getLine(info.firstRow + r);
    return line ? stringIndexToCell(line, inRow) : inRow;
  };
  const sr = rowOf(start);
  const er = rowOf(endExclusive - 1);
  const last = rowLocal(endExclusive - 1, er);
  return {
    start: { x: cellOf(sr, rowLocal(start, sr)) + 1, y: info.firstRow + sr + 1 },
    end: { x: cellOf(er, last + 1), y: info.firstRow + er + 1 },
  };
}

/**
 * Ctrl+F on Windows/Linux, Cmd+F on macOS. Plain Ctrl+F is NOT search on macOS.
 *
 * ONE implementation, exported, because there are two homes for this shortcut: the engine's own
 * pane-container listener below, and the canvas overlay's element-bound hotkey (the overlay is
 * chromeless, so the engine wires no listener there at all). A second copy in the renderer is
 * precisely the `two-implementations-one-fix` shape — the two would be fixed apart, and the
 * macOS branch is the half that would rot, because nobody developing on Windows can see it.
 *
 * Shift/Alt are excluded so `Ctrl+Shift+F` and friends pass through to the PTY untouched.
 * `code` is checked alongside `key` so a non-Latin keyboard layout, where `key` is not `'f'`,
 * still opens search on the physical F key.
 */
export function isFindShortcut(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>,
  isMac: boolean,
): boolean {
  const modifier = isMac ? e.metaKey : e.ctrlKey;
  if (!modifier || e.shiftKey || e.altKey) return false;
  return e.key === 'f' || e.key === 'F' || e.code === 'KeyF';
}

/**
 * Framework-agnostic terminal engine. Owns xterm construction, addon wiring,
 * fit/resize handling, keyboard handling and the cross-mount instance cache.
 *
 * This is a behavior-for-behavior port of the construction / mount-reattach /
 * lifecycle / keyboard portions of the legacy renderer `TerminalDisplay.tsx`.
 *
 * NOTE (scope): `attach()` wires the cache-lifetime output-delivery subscription
 * (bridge.onData/onExit) and snapshot hydration (spec §17 R1). Those subscriptions
 * live on the cache ENTRY and are disposed only by cleanupTerminalCache()/dispose(),
 * never by unmount() — preserving background-tab output delivery.
 */
export class TerminalEngine {
  private readonly bridge: TerminalBridge;
  private readonly opts: TerminalEngineOptions;
  private readonly cacheKey: string;

  // The backend processId this engine writes input/resize to. Set by attach().
  private attachedProcessId: string | null = null;

  private container: HTMLElement | null = null;
  private term: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private searchAddon: SearchAddon | null = null;
  /** Marks the scrollback an ended program produced. All region logic lives in
   *  the tracker; this class only forwards events and owns its lifetime. */
  private endedRegions: EndedRegionTracker | undefined;
  // Enhanced keyboard protocol state (Kitty + modifyOtherKeys); see keyboardProtocol.ts.
  private kbState = new KeyboardProtocolState();
  // Win32-Input-Mode (ConPTY-offered, Windows-only); see win32InputMode.ts.
  private win32State = new Win32InputModeState();
  private enhancedKbEnabled(): boolean {
    return this.opts.enhancedKeyboard ? this.opts.enhancedKeyboard() : true;
  }
  private protocolActive(): boolean {
    return (
      this.enhancedKbEnabled() &&
      (this.kbState.activeFlags() !== 0 || this.kbState.snapshot().modifyOtherKeys >= 1)
    );
  }
  // Deliberately orthogonal to protocolActive() (see design 043 "Why full-session
  // activation"): ConPTY offers Win32-Input-Mode for every Windows session, not
  // just TUIs, so folding this into protocolActive() would silently disable the
  // command-suggest popup (suggestionsAllowed() requires !protocolActive() at a
  // plain shell prompt) on every Windows machine.
  private win32InputModeActive(): boolean {
    return this.isWindowsPlatform() && this.enhancedKbEnabled() && this.win32State.isActive();
  }
  // Backlog 011 — command capture + suggest popup interception state.
  private capture: HeuristicCapture | null = null;
  private suggestState: SuggestPopupState = 'closed';
  private lastEmittedInput = '';
  // When a mark is invalidated while typed input may still be pending on the
  // line (Ctrl+L redraw, resize reflow, self-heal), a re-mark would sit
  // MID-command and Enter would store a tail fragment ("atus"). Skip capturing
  // until the next submit instead — a clean miss beats storing garbage.
  private suppressUntilSubmit = false;
  // Backlog 011 prompt gate. `promptOscSeen`: this terminal's shell emits
  // prompt-render OSCs (pty_manager's injected pwsh hook emits OSC 9;9 at every
  // prompt render; unix shells OSC 7). Once seen, capture marks are planted ONLY
  // while `promptArmed` — a prompt has rendered since the last submit. While an
  // agent CLI / REPL (claude, codex, gemini, bare python) owns the pty, no shell
  // prompt renders, so its input can never reach history or open the popup.
  // This is the load-bearing suppression on Windows, where terminal-mode
  // sniffing fails: ConPTY asserts DECSET 1004 for EVERY session, and codex
  // asserts no discriminating mode at all at its composer.
  private promptOscSeen = false;
  private promptArmed = false;
  // Mirror every promptOscSeen/promptArmed change into the cache entry immediately
  // (not just at unmount) — a cross-window detach reads this cache entry mid-session,
  // before this engine ever unmounts, and needs the CURRENT gate, not a stale one.
  private setPromptGate(seen: boolean, armed: boolean): void {
    this.promptOscSeen = seen;
    this.promptArmed = armed;
    const entry = terminalCache.get(this.cacheKey);
    if (entry) entry.promptGate = { seen, armed };
  }
  // Who rendered the latest prompt mark. 'local' until a host (ssh) mark arrives;
  // mirrored into the cache entry so a remount keeps knowing the host signalled.
  private lastPromptMarkKind: PromptMarkKind = 'local';
  private promptMarkListeners = new Set<(state: PromptMarkState) => void>();
  private notifyPromptMark(): void {
    const state: PromptMarkState = { seen: this.promptOscSeen, kind: this.lastPromptMarkKind };
    for (const listener of [...this.promptMarkListeners]) listener(state);
  }
  /**
   * Subscribe to prompt-gate knowledge a host UI needs (the remote-hook chip).
   * Fires once immediately with the current state so a subscriber created after
   * the last mark is not left blind, then on every prompt mark and whenever the
   * gate is restored or reset. Returns a disposer.
   */
  onPromptMark(listener: (state: PromptMarkState) => void): () => void {
    this.promptMarkListeners.add(listener);
    listener({ seen: this.promptOscSeen, kind: this.lastPromptMarkKind });
    return () => { this.promptMarkListeners.delete(listener); };
  }
  // Keys typed while disarmed may be shell type-ahead that PSReadLine echoes at
  // the NEXT prompt render; a mark planted after that echo would sit mid-line
  // and Enter would capture a tail fragment. Arming skips one command instead
  // (clean-miss rule). Cleared by Enter/Ctrl+C, which flush the pending line.
  private sawInputWhileDisarmed = false;
  // Set on suggestion accept; swallows the keydown auto-repeat tail of the
  // accept gesture so holding (Shift+)Enter can't insert AND run the command.
  private lastAcceptAt = 0;
  // The active search query + options, so onWriteParsed can re-run it in place.
  private activeSearch: { query: string; opts: TerminalSearchOptions } | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Pending post-activation/font-change fit timer; cleared on re-schedule and
  // unmount so a fit can't fire against a torn-down or re-created mount.
  private fitTimer: ReturnType<typeof setTimeout> | null = null;

  // Host-reported pane visibility (setActive). Background tabs hide via
  // `visibility:hidden`, so layout/observers keep running — this flag is the
  // only reliable "hidden" signal. While false, observer/font refits and the
  // dimension heal are DEFERRED (no xterm resize, no backend SIGWINCH): ratatui
  // CLIs (codex) answer any SIGWINCH with ESC[2J ESC[3J + a capped transcript
  // re-emit, which silently wipes a hidden tab's accumulated scrollback. The
  // setActive(true) 50ms fit is the single flush point. Defaults true so hosts
  // that never call setActive (mirror/grid) keep today's behavior.
  private paneActive = true;

  // Host-reported SURFACE visibility, orthogonal to paneActive above. True while
  // this terminal's rendered surface is displayed somewhere other than its pane —
  // a Canvas Mode node (design 012 D15). A background tab's terminal shown on
  // canvas has paneActive === false but is GENUINELY VISIBLE, so every geometry
  // path must run. Written ONLY by setSurfaceDisplayed, whose only caller in this
  // design is relocateTo (R3, §5.4) — putting the transition inside the operation
  // is what makes an aborted relocation incapable of leaving eligibility raised
  // (reviews 093 B2 / 094 B4).
  private surfaceDisplayed = false;

  // Debounce for backend PTY resizes (see BACKEND_RESIZE_DEBOUNCE_MS). xterm's
  // own resize is immediate; only the bridge.resize() call is coalesced. Cleared
  // on unmount so it can't fire against a torn-down mount.
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingResize: { cols: number; rows: number } | null = null;
  // Was `pendingResize` measured while the engine was INELIGIBLE? Decides whether
  // unmount()'s force bypass may send it (see flushBackendResize). Set per scheduled
  // value: the engine is ineligible at teardown in both the shipped force case and
  // the parked one, so only the value's own provenance separates them.
  private pendingResizeMeasuredWhileIneligible = false;
  // True while a bridge.resize() round-trip is outstanding (set by flushBackendResize
  // and the hydrate pre-resize, cleared when it settles). The heal skips while set —
  // flushBackendResize nulls pendingResize BEFORE awaiting, so pendingResize alone
  // leaves a gap where a heal tick could schedule a racing second resize.
  private resizeInFlight = false;

  // Layer 2: idle dimension heal watchdog.
  private healing = false;
  private healTimer: ReturnType<typeof setInterval> | null = null;
  private healMismatchCount = 0;
  // Watchdog event-listener teardown — owned by startHealWatchdog/stopHealWatchdog,
  // NOT pushed to this.disposables (remount-safe: start is idempotent via stop first).
  private healKick: (() => void) | null = null;
  private healFontKickTimer: ReturnType<typeof setTimeout> | null = null;
  // Bumped on every scheduleBackendResize so a heal that began before a resize can
  // detect the change after its await and abort.
  private resizeEpoch = 0;
  // Epoch ms until which a backend resize is attributable to a relocation. Set by
  // relocateTo's R2 to Date.now() + RELOCATION_CONVERGENCE_ARM_MS, consumed at most
  // ONCE by stampConvergenceIfArmed, and restored from the R0 snapshot on every
  // abort path — otherwise an aborted relocation would leave a <=500ms arm on an
  // engine that never moved, and an unrelated resize would open a spurious 1500ms
  // ED3 repair window: exactly the misattribution :2386-2388 exists to avoid
  // (design 012 §5.1, review 096).
  private convergenceArmUntil = 0;
  // Global suppression after a backend pipeline-healed jiggle (which resizes EVERY
  // terminal's PTY). Static so one event quiets all engines.
  static suppressHealUntil = 0;

  // Throttle timer for the live search refresh (see SEARCH_REFRESH_INTERVAL_MS).
  // Cleared on unmount so a refresh can't fire against a torn-down mount.
  private searchRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  // Last match count from the addon. Lets refreshSearch tell "user dismissed an
  // existing match" (count>0 but selection cleared → stop re-forcing it) apart
  // from "no match yet" (count===0 → keep live-searching so a match that scrolls
  // into view from new output still gets highlighted).
  private lastSearchResultCount = 0;

  // Mirror mode only: user zoom multiplier on top of fit-to-pane. 1 = fit (whole
  // terminal visible); >1 = zoomed in (pane scrolls to the rest). Ctrl +/-/0.
  private userZoom = 1;

  // Windows detection for the ConPTY 1004-noise exemption; sniffed when the
  // host doesn't pass isWindows, matching the isMac pattern.
  private isWindowsPlatform(): boolean {
    return (
      this.opts.isWindows ??
      (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Win'))
    );
  }

  private isMacPlatform(): boolean {
    return (
      this.opts.isMac ??
      (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac'))
    );
  }

  // Resolved font family: an explicit host override, else this platform's native
  // default stack (defaultFontFamily). isMac wins over isWindows so a mac never
  // gets the Windows stack. Used both to configure xterm and to prime the
  // font-ready fit below.
  private resolvedFontFamily(): string {
    return (
      this.opts.fontFamily ?? defaultFontFamily(this.isMacPlatform(), this.isWindowsPlatform())
    );
  }

  // Backlog 003: a detected link only opens on modifier+click (Ctrl on Win/Linux,
  // Cmd on macOS) so a plain click still selects text. macOS is sniffed when isMac
  // isn't passed, matching the zoom-modifier logic.
  private hasOpenModifier(event: MouseEvent): boolean {
    const isMac =
      this.opts.isMac ??
      (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac'));
    return isMac ? event.metaKey : event.ctrlKey;
  }

  // Backlog 005 refinement: wall-clock timestamps of recent Ctrl+C keydowns, used
  // to detect a rapid burst (3 within 2s) that forces SIGINT over smart-copy.
  private ctrlCTimestamps: number[] = [];

  // Last non-empty selection captured WHILE an app held mouse tracking. Under mouse
  // tracking xterm wipes the live selection on any pty input — including the very
  // mouse move / right-click that precedes a copy — so the live selection is gone by
  // the time the context menu runs. We snapshot it during the drag (onSelectionChange)
  // and serve copy from it via pickCopyText(). Only consulted while mouse tracking is
  // active, so normal-shell copy behavior is byte-identical to before.
  private retainedSelection = '';
  // Triple-review finding (docs/review/051): keys whose keydown was already
  // claimed by an earlier UI shortcut in attachCustomKeyEventHandler (zoom, the
  // post-accept repeat guard, popup navigation). Their matching keyup must not
  // reach the Kitty/Win32 encoders below — unlike xterm's legacy default (a
  // no-op on keyup), those encoders DO forward keyup as a release record when
  // their protocol's event-reporting is active, so an unclaimed keyup would
  // leak an unmatched release to the app for a press it was never shown. Ctrl+C's
  // keyup is a deliberate, documented exception (see the smart-routing block
  // below), so it's intentionally not tracked here.
  private uiClaimedKeydownKeys = new Set<string>();

  // "Selection mode" (user-toggled): true while we've suspended the app's mouse capture
  // so a plain drag selects locally. savedMouseMode is the tracking mode to restore when
  // the user turns it back off. See setSelectionMode / MOUSE_DISABLE_SEQ.
  private selectionModeOn = false;
  private savedMouseMode: 'none' | 'x10' | 'vt200' | 'drag' | 'any' = 'none';

  // LOCAL disposables — re-created on every mount(), torn down by unmount().
  // These hold the xterm event subscriptions (onData/onResize/onTitleChange),
  // the click-to-focus listener and the capture-phase zoom listener. They do
  // NOT include the cache-lifetime bridge subs (those are Task 4 / R1, disposed
  // only by dispose()/cleanupTerminalCache).
  private disposables: Array<() => void> = [];
  private pendingKey: KeyDescriptor | null = null;
  private lastKeydown: KeyDescriptor | null = null;
  private pendingUserInput = false;
  private inPointerEvent = false;
  private inNativePaste = false;

  private emitKeyBroadcast(data: string): void {
    const key = this.pendingKey;
    this.pendingKey = null;
    // The keystroke is broadcast; a trailing keypress must not restore it again.
    this.lastKeydown = null;
    if (key) emitBroadcast(this.cacheKey, { kind: 'key', key, srcBytes: data });
  }

  // CONTAINER-LOCAL disposables — the four DOM listeners bound to the container
  // argument (click-to-focus, zoom keydown, Ctrl/Cmd+F, modifier+wheel). Split
  // out of `disposables` above so relocateTo() can tear down the OLD container's
  // bindings while every xterm/addon subscription — bound to the surviving
  // `Terminal` — stays live (design 012 D6). Mirrored onto the cache entry by
  // reference, exactly like `disposables`.
  private containerDisposables: Array<() => void> = [];
  // The chrome mode of the container this engine is currently wired to.
  // `true` = the container sits inside the TerminalDisplay subtree that renders
  // the pane's chrome (search bar, context menu, suggest popup). mount() always
  // wires with `true`, so this initializer matches today's behaviour for the
  // window before mount() runs (design 012 §5.8). Read by the suggest gate
  // (§5.11) and restored from the R0 snapshot on an aborted relocation (§5.1).
  private paneChromeActive = true;

  constructor(bridge: TerminalBridge, opts: TerminalEngineOptions = {}) {
    this.bridge = bridge;
    this.opts = opts;
    // Without a cacheKey there is no cross-mount reuse; key off a deterministic
    // sequence so the cache map still works (every mount creates a fresh entry).
    this.cacheKey = opts.cacheKey ?? `__anon_${++anonCacheKeySeq}`;
    // Establish visibility BEFORE mount()/attach() — the host mounts a background
    // tab before its setActive effect fires (see the `active` option / paneActive).
    this.paneActive = opts.active ?? true;
  }

  /**
   * Wire everything that binds to the CURRENT container: the four DOM listeners
   * and the ResizeObserver. Called by `mount()` and by `relocateTo()` (design
   * 012 §5.8), so the two paths cannot drift.
   *
   * The four listeners bind to the `container` PARAMETER, so they are inherently
   * tied to whichever container was passed. The observer's normal-branch fit body
   * reads `this.container` (not the parameter) — which relocateTo's R6 has
   * already updated by the time it calls this — and only `observe(container)`
   * uses the parameter. Both are correct after R6, and both are wrong if this
   * wiring is duplicated between the two call sites instead of shared. That is
   * why this helper is mandatory rather than stylistic (review 089).
   *
   * NOT a straight cut of :1785-1927: `autoFocus` and the rAF settle-fit sit
   * BETWEEN the wheel listener and the observer and stay in mount(), so a single
   * call placed at mount()'s old :1785 moves the observer's creation ahead of
   * those two. Immaterial — `observe()` delivers its initial callback
   * asynchronously, so nothing observes the reorder (design 012 §5.8).
   *
   * `o.paneChrome` gates the two affordances that belong to a PANE and not to a
   * chromeless canvas host (design 012 D16): click-to-focus and Ctrl/Cmd+F. Zoom
   * (keys and wheel) is wired in BOTH modes — 010:376 keeps it as "existing
   * behaviour, unchanged".
   */
  private wireContainerLocals(
    container: HTMLElement,
    boundTerm: Terminal,
    fit: FitAddon | undefined,
    o: { paneChrome: boolean },
  ): void {
    // --- Click-to-focus (source 535-542) ---
    // Pane hosts only. design 012 D16 / 010:377-378 reserve a single click on a
    // canvas node for node SELECTION; focusing is 010's double-click, after the
    // fly-to-z=1 (010:223-225), and Canvas Mode calls the engine's public focus()
    // itself. NOTE this omission is a SECONDARY measure only: xterm binds its own
    // "always on" mousedown to term.element (CoreBrowserTerminal bindMouse), which
    // TRAVELS WITH THE ELEMENT, so the actual guarantee comes from the host giving
    // term.element no pointer events while unfocused (design 012 D19 / §4.4 row 8).
    if (o.paneChrome) {
      const clickHandler = () => {
        boundTerm.focus();
      };
      container.addEventListener('click', clickHandler);
      this.containerDisposables.push(() => {
        container.removeEventListener('click', clickHandler);
      });
    }

    // --- Capture-phase zoom listener (source 544-582) ---
    // Dual path: this fires in the CAPTURE phase and stopsPropagation, so the
    // custom key handler does NOT also fire -> exactly +1 per keypress.
    // OS-aware modifier: Cmd on macOS, Ctrl elsewhere.
    // Both locals must live HERE: the keydown handler AND the wheel handler close
    // over zoomModifier, and the Ctrl/Cmd+F handler closes over isMac.
    const isMac =
      this.opts.isMac ??
      (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac'));
    const zoomModifier = (event: KeyboardEvent | WheelEvent): boolean =>
      isMac ? event.metaKey : event.ctrlKey;

    const zoomHandler = (event: KeyboardEvent) => {
      if (!zoomModifier(event)) return;
      const key = event.key;
      const code = event.code;

      if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') {
        event.preventDefault();
        event.stopPropagation();
        this.handleZoom('in');
        return;
      }
      if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') {
        event.preventDefault();
        event.stopPropagation();
        this.handleZoom('out');
        return;
      }
      if (key === '0' || code === 'Digit0' || code === 'Numpad0') {
        event.preventDefault();
        event.stopPropagation();
        this.handleZoom('reset');
        return;
      }
    };
    container.addEventListener('keydown', zoomHandler, true);
    this.containerDisposables.push(() => {
      container.removeEventListener('keydown', zoomHandler, true);
    });

    // Ctrl+F (Win/Linux) / Cmd+F (macOS) opens the host search overlay. Intercept in
    // the CAPTURE phase so we preventDefault the browser's native find-in-page dialog
    // before it opens, and only while THIS pane is focused (the listener is on the
    // pane container). Shift/Alt excluded so Ctrl+Shift+F etc. pass through.
    //
    // Pane hosts only (design 012 §8 / D16), and `plan/027` narrowed what that now means.
    // The original reason — a chromeless host would open a bar that renders in the OFF-SCREEN
    // pane and steals focus there — no longer applies to the Canvas OVERLAY, which draws the
    // real bar itself from `surfaceChrome`. It still applies to every other chromeless host,
    // including an ordinary (non-overlay) canvas node, which draws no chrome at all.
    //
    // The gate stays here rather than moving, because this listener cannot tell those two apart:
    // `paneChrome` is fixed at wire time and the overlay is chosen later. The overlay's own
    // Ctrl+F is bound on its wrapper by the renderer's `useSearchHotkey`, which knows. Both call
    // the same `isFindShortcut` below. Unwired, xterm forwards ^F to the PTY as a normal key.
    if (o.paneChrome) {
      const searchKeyHandler = (event: KeyboardEvent) => {
        // The predicate is shared with the canvas overlay's hotkey (`isFindShortcut`), so the
        // two surfaces cannot disagree about what "the find shortcut" is.
        if (!isFindShortcut(event, isMac)) return;
        event.preventDefault();
        event.stopPropagation();
        this.opts.onOpenSearch?.();
      };
      container.addEventListener('keydown', searchKeyHandler, true);
      this.containerDisposables.push(() => {
        container.removeEventListener('keydown', searchKeyHandler, true);
      });
    }

    // --- Modifier + mouse-wheel zoom (capture, non-passive so preventDefault
    // actually blocks the WebView's native page zoom + xterm scrollback). Routes
    // through the same handleZoom path as the keys. ---
    const wheelZoomHandler = (event: WheelEvent) => {
      if (!zoomModifier(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY < 0) this.handleZoom('in');
      else if (event.deltaY > 0) this.handleZoom('out');
    };
    container.addEventListener('wheel', wheelZoomHandler, { passive: false, capture: true });
    this.containerDisposables.push(() => {
      container.removeEventListener('wheel', wheelZoomHandler, true);
    });

    // --- ResizeObserver: rAF-debounced fit (source 598-621) ---
    // NOT a containerDisposable (design 012 D7): `this.resizeObserver` is its
    // single owner, disconnected explicitly by mount(), unmount() and relocateTo.
    if (typeof ResizeObserver === 'function') {
      if (this.opts.mirror) {
        // Mirror: the GRID stays pinned to the backend; on pane resize we only
        // re-fit the FONT (zoom-to-fit) so the whole terminal stays visible. Works
        // per-pane, so grid view fits every cell independently.
        const ro = new ResizeObserver(() => {
          if (typeof requestAnimationFrame !== 'function') {
            this.applyMirrorFit();
            return;
          }
          requestAnimationFrame(() => this.applyMirrorFit());
        });
        ro.observe(container);
        this.resizeObserver = ro;
      } else {
        const resizeObserver = new ResizeObserver(() => {
          if (typeof requestAnimationFrame !== 'function') return;
          requestAnimationFrame(() => {
            // Hidden pane (background tab): don't follow layout changes — no
            // xterm resize, no backend SIGWINCH (codex ED3 wipe). The
            // setActive(true) fit flushes the final geometry on activation.
            if (!this.geometryEligible()) return;
            const el = this.container;
            if (el && el.offsetWidth > 50 && el.offsetHeight > 50) {
              try {
                const dims = fit?.proposeDimensions();
                // Diagnostics (source TerminalDisplay.tsx:606-609): observer-driven fit.
                this.opts.onDiag?.(
                  () => `[TERM-DIAG] ResizeObserver | xterm=${this.term?.cols}x${this.term?.rows}`,
                );
                if (dims && dims.cols > 10 && dims.rows > 5) {
                  fit?.fit();
                }
              } catch (error) {
                console.warn('terminal-core/engine: Failed to fit terminal:', error);
              }
            }
          });
        });
        resizeObserver.observe(container);
        this.resizeObserver = resizeObserver;
      }
    }

    // Last: record the chrome mode this engine is now wired for. An aborted
    // relocation restores it from the R0 snapshot (design 012 §5.1 / review 094 B5).
    this.paneChromeActive = o.paneChrome;
  }

  // ---------------------------------------------------------------------------
  /**
   * Remove any OTHER cached terminal's render element from `container` once this
   * mount has attached its own (design 012 §14 criterion 7 — external review 103
   * finding 2).
   *
   * CALL IT ONLY FROM BELOW `beginMountWiring()`, and from nowhere else (review
   * 134). This is the one mutation in `mount()` that touches state belonging to a
   * DIFFERENT engine, so `this.container = previousContainer` — the restoration
   * every abort path performs — cannot undo it, and it deliberately records nothing
   * that would let it be undone. Run before the commit point, as it was, it made
   * every refusal destructive: it blanked engine A's pane, A went on believing it
   * was mounted and visible, and B's caller saw only `false`.
   *
   * Running it after the commit point is not merely safe but strictly better
   * ordered. Ours is in the container first, the foreign element leaves in the same
   * synchronous block, and nothing can observe the instant both were present:
   * ResizeObserver delivers at end-of-frame and MutationObserver on a microtask, so
   * neither can interleave. The end state is identical to the pre-commit ordering.
   *
   * The one real behavioural difference is on the CREATE path, where `term.open()`
   * now runs with the foreign element still in the container. It changes nothing:
   * open() sizes the terminal from `options.rows`/`cols`, not from the host, and the
   * host box is parent-driven anyway (`.terminal-display` is `width/height: 100%`,
   * non-flex), so it does not respond to how many `.xterm` children it transiently
   * holds — which is also the box `FitAddon` measures, and the fit runs after the
   * eviction regardless.
   *
   * `mount()` is append-only and `unmount()` deliberately leaves `term.element` in
   * the DOM, because the cache still owns the live Terminal and a later mount
   * reattaches it (see the closing comment of unmount()). Both are correct on their
   * own. Together they leak whenever a pane node is REUSED for a different terminal
   * id: `TerminalPane` renders an unkeyed `TerminalDisplay`, so changing
   * `terminalId` in place keeps the same DOM node, and engine A's surface is still
   * sitting in it when engine B appends its own. The pane then hosts both — both
   * full-height, with A still painting through its cache-lifetime bridge
   * subscription while its input wiring is gone.
   *
   * It also pins A's cache entry: `enforceCacheCap` skips any entry whose element
   * is still `isConnected` (`cache.ts:142`), so a connected orphan is never evicted
   * and holds its Terminal, scrollback and two bridge subscriptions forever.
   *
   * Keyed on ELEMENT IDENTITY via the cache, not on a `.xterm` class sweep: the
   * only nodes we may remove are ones we can positively identify as some other
   * engine's surface. Anything else in the container — overlays, the WebGL scratch
   * canvas, future chrome — is none of this method's business.
   *
   * Removing is safe and non-destructive. The element stays owned by its cache
   * entry, and A's own `mount()` reattaches it with `container.appendChild`, which
   * works just as well from a detached node.
   *
   * NOTE this is not a P0-B defect — the bare mount/unmount/mount sequence
   * reproduces it with no canvas involved, which is why the repair belongs here
   * rather than in the relocation cleanup that made it reachable.
   */
  private detachForeignSurfaces(container: HTMLElement, ours: HTMLElement | null): void {
    for (const [key, entry] of terminalCache) {
      if (key === this.cacheKey) continue;
      const element = entry.terminal.element;
      if (element && element !== ours && element.parentElement === container) {
        element.remove();
      }
    }
  }

  /**
   * The COMMIT POINT of `mount()` (review 129 MEDIUM 1). Everything it touches is
   * this engine's OWN wiring, and every caller of it has already cleared its path's
   * one fatal step — so from here on the mount will complete and a `false` return
   * is no longer possible.
   *
   * It must not run any earlier than that. Disconnecting the observer and replacing
   * the two disposer arrays used to be the FIRST thing mount() did, ahead of the
   * surface move; a refused move then left the previous pane's ResizeObserver
   * permanently disconnected and the engine holding two empty arrays, so `unmount()`
   * could no longer remove the container listeners it had wired — while the return
   * value claimed nothing had happened.
   *
   * The observer disconnect is still LOAD-BEARING here: a mount() without a prior
   * unmount() (legit pattern: pane moved to a new container) would otherwise strand
   * the old ResizeObserver, which keeps firing fit() against the abandoned
   * container forever.
   */
  private beginMountWiring(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.disposables = [];
    this.containerDisposables = [];
  }

  /**
   * Run a set of disposers, isolating each failure (review 129 MEDIUM 3).
   *
   * The reattach sweeps run functions this engine did not write — the PREVIOUS
   * mount's, off the cache entry — and one of them throwing used to escape mount()
   * entirely. By then the surface had already moved but `this.term`, the listeners,
   * the observer and the React cleanup were not yet in place, so the throw
   * reconstructed exactly the half-mounted state the reordered block exists to
   * eliminate, in a method whose boolean callers do not catch.
   *
   * A teardown that fails is a leak; a teardown that fails and also prevents the
   * new mount from being wired is an unusable pane. Isolate, log, continue.
   */
  private static runDisposers(list: Array<() => void>, what: string): void {
    for (const dispose of list) {
      try {
        dispose();
      } catch (e) {
        console.warn(`terminal-core/engine: a ${what} disposer threw; continuing:`, e);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // mount — create-or-reattach the xterm instance into `container`.
  // Ports TerminalDisplay.tsx:242-630 (minus the hydration effect / Task 4).
  //
  // RETURNS whether the engine is mounted. `false` means the mount was REFUSED:
  // THIS CALL wired nothing and left the engine exactly as it was before the call
  // (review 129). Two shapes follow from that one rule:
  //
  //   - the PRODUCTION shape — a fresh TerminalEngine per React mount, so the
  //     engine was never mounted and stays that way: `this.term` is unassigned, and
  //     `attach()` and the `terminal` getter must not be called (the getter throws
  //     "terminal accessed before mount()"). A caller that ignores the result turns
  //     a refused mount into that throw, which is exactly what review 124/126
  //     found: `mount(): void` gave the caller no way to tell (review 126).
  //   - an ALREADY-MOUNTED engine being moved to a new container (the documented
  //     mount()-without-unmount() path): it stays mounted, wired and observed where
  //     it already was. `this.term` is still assigned and still valid — the earlier
  //     "false means this.term is unassigned" wording was false for this shape
  //     (review 129 MEDIUM 1) and the engine really was half-dismantled to match it.
  //
  // Either way the cache entry is left intact, so a later mount() can reattach it.
  //
  // The mechanism is `beginMountWiring()`: every mutation of this engine's own
  // WIRING happens at or after that commit point, and the commit point is placed
  // after the single fatal step of each path (the surface move for a reattach,
  // `term.open()` for a create).
  //
  // Exactly ONE thing changes before it: `this.container`, which every abort
  // restores. It is unconditional rather than a rule with a list of exceptions —
  // that list was found incomplete three separate times, so each remaining
  // pre-commit mutation was MOVED below the commit point instead of documented:
  //   - the cached terminal's font sync, which reverted a live zoom on a refusal
  //     (review 132);
  //   - the protocol-state adoption (`kbState` / `win32State`) (review 132);
  //   - `detachForeignSurfaces()`, which evicted ANOTHER engine's live surface and
  //     was the one mutation `this.container`'s restoration could never have
  //     covered (review 134).
  // Nothing may be added above `beginMountWiring()` that a refusal cannot undo.
  // ---------------------------------------------------------------------------
  mount(container: HTMLElement): boolean {
    // Restored by every abort path below, so a refused mount leaves this engine
    // pointing where it did before rather than at a container it never wired
    // (review 126).
    const previousContainer = this.container;
    this.container = container;

    let cached = terminalCache.get(this.cacheKey);

    let term: Terminal | undefined;
    let fit: FitAddon | undefined;
    let search: SearchAddon | undefined;
    // Set only when the reattach fit below actually ran. That fit is the one whose
    // onResize event is orphaned (no listener is wired yet), so it is the only one
    // whose size must be re-delivered to the backend at the end of mount().
    let didReattachFit = false;
    // Set when the reattach fit THREW. A fit can throw after it has already
    // resized xterm (a synchronous render/resize subscriber failing), so the
    // mount-end backend reconciliation must run for this case too — see the
    // catch below and the reconciliation at the end of mount().
    let reattachFitThrew = false;

    const fontSize = this.opts.fontSize ?? DEFAULT_FONT_SIZE;

    // --- Reattach path (TerminalDisplay.tsx:251-289) ---
    if (cached && cached.terminal.element) {
      term = cached.terminal;
      fit = cached.fitAddon;
      search = cached.searchAddon;

      // Validate the whole entry BEFORE the fatal move (review 132 MEDIUM 2). A
      // malformed entry — a render element but no fitAddon/searchAddon, e.g. one
      // written by a skewed runtime — used to reach the tail guard at the end of
      // mount(), which refuses AFTER the commit point: the surface had already been
      // moved, the old observer disconnected, the disposer arrays emptied and both
      // cached sweeps consumed, and the refusal restored only `this.container`.
      // Static typing makes this state abnormal, but the code handles it as a
      // refusal, so the refusal must honor REFUSAL's contract like every other one.
      if (!fit || !search) {
        console.warn(
          'terminal-core/engine: cached entry is missing its fit/search addon; ' +
            'refusing the reattach before moving the surface (review 132).',
        );
        this.container = previousContainer;
        return false;
      }

      const existingElement = term.element;
      if (!existingElement) {
        // UNREACHABLE: this whole branch is gated on `cached.terminal.element`
        // being truthy, and `term` is that same object. It survives only because
        // TypeScript cannot narrow across the assignment.
        //
        // It used to delete the entry and fall through to create, which is the
        // exact ORPHAN leak the move failure below documents —
        // disposeOrphanedWebGLAddon would find nothing to dispose and the outgoing
        // context would be live, unreachable and uncounted. Kept as an ABORT rather
        // than deleted outright so that if a future refactor ever makes it
        // reachable, it fails safe in the same direction instead of silently
        // re-opening the leak.
        console.warn(
          'terminal-core/engine: reattach found no render element despite a cached ' +
            'entry; aborting the mount rather than rebuilding (review 124).',
        );
        this.container = previousContainer;
        return false;
      }

      // MOVE FIRST, before destroying any of the previous mount's wiring
      // (review 126). The move is the one fatal step: if appendChild throws — a
      // host supplying a descendant of the terminal surface as the new container
      // raises HierarchyRequestError — the surface never left its old container
      // and there is nothing to continue with, so we abort.
      //
      // Doing it first is what makes that abort HONEST. Ordered the other way,
      // the abort left an entry whose two disposable sets had already been run —
      // the old container's focus/search listeners gone, the local handlers gone —
      // while the comment claimed the entry stayed "exactly as it was" and mount()
      // returned void, so no caller could tell. Now nothing has been torn down
      // when we bail, and the only engine-local state to undo is `this.container`.
      try {
        container.appendChild(existingElement);
      } catch (e) {
        // ABORT the mount; do NOT delete-and-recreate (review 120 HIGH). Deleting
        // the entry here fell through to the create branch, whose
        // disposeOrphanedWebGLAddon() then looked this id up in terminalCache,
        // found nothing, and could not dispose the outgoing addon — a live GPU
        // context reachable from nothing and counted by nothing, so the creation
        // gate could allocate beyond the real budget (design/013 §5.2 ORPHAN). It
        // also threw away the terminal's scrollback for what is usually a
        // transient layout failure.
        //
        // The cache entry really is untouched now, so a later mount() can reattach
        // it — and the `false` return tells the caller not to attach() or read
        // `engine.terminal`, whose getter throws before a successful mount.
        console.warn('terminal-core/engine: Could not reattach terminal, aborting mount:', e);
        this.container = previousContainer;
        return false;
      }

      // The move succeeded, so the mount is committed: from here on nothing can
      // refuse, and this engine's own wiring may be replaced (review 129).
      this.beginMountWiring();

      // Only NOW evict any other engine's surface from this container (review 134).
      // Ours is already in place, the foreign one leaves in the same synchronous
      // block, and no observer can run between the two — see detachForeignSurfaces.
      this.detachForeignSurfaces(container, existingElement);

      // Keep font size in sync when reusing. BELOW the commit point (review 132
      // MEDIUM 1): this mutates the CACHED, VISIBLE terminal, and it reads
      // `opts.fontSize`, which `setFontSize()` never updates — so run before the
      // move it reverted a live 20px zoom to the engine's original 14px on a
      // terminal that then refused to move at all. Still ahead of the fit below,
      // whose cell metrics depend on it.
      if (fontSize) {
        term.options.fontSize = fontSize;
      }

      // Only now dispose the previous mount's local event handlers, before
      // re-wiring. Guarded per disposer — see runDisposers.
      TerminalEngine.runDisposers(cached.disposables, 'cached local');
      // …and the previous CONTAINER's listeners (design 012 §5.5 site 4).
      // LOAD-BEARING: without this a remount leaves the old container's four
      // listeners attached to the abandoned node, still focusing this terminal
      // and still opening its search bar from a pane that is no longer on screen.
      //
      // These arrays are EMPTY when the previous mount ended in unmount(), which
      // consumes them by splicing the shared array rather than reassigning its own
      // reference — otherwise this sweep ran every already-run disposer a second
      // time (review 129 MEDIUM 3).
      TerminalEngine.runDisposers(cached.containerDisposables, 'cached container');

      // A FIT failure is NOT fatal — the surface has already moved, and aborting
      // there left a half-mounted engine (review 124 HIGH): `this.term` unassigned,
      // no listeners, no observer, no watchdog, and a caller that went on to
      // attach() and read `engine.terminal`.
      try {
        // A hidden reparent (for example, adding/removing the SSH pane shell)
        // must preserve the cached grid until the activation fit measures it.
        if (this.geometryEligible()) {
          fit.fit();
          didReattachFit = true;
        }
      } catch (fitError) {
        // Carry on and finish the mount, and reconcile the backend with whatever
        // grid xterm is ACTUALLY on at the end of mount().
        //
        // a7fb3a3 called `this.armActivationFit()` here and its message claimed
        // geometry was deferred to that armed fit. That claim was FALSE (review
        // 126): `this.fitAddon` is not assigned until the wiring below, so on the
        // production path — a fresh TerminalEngine per React mount, as the
        // enhanced-keyboard note above records — armActivationFit() hit its own
        // null guard and armed nothing.
        //
        // Arming it correctly would still not be enough. fit() can throw AFTER it
        // has resized xterm (a synchronous render/resize subscriber failing), and
        // any later fit is then a no-op that emits no resize event, while the
        // mutating fit's own event was orphaned — the previous mount's listener is
        // disposed above and the new one is not wired yet. So the fix is the
        // reconciliation at the end of mount(), which sends xterm's real
        // dimensions and is deduped against lastSentSize, making it a no-op when
        // the fit failed before changing anything.
        reattachFitThrew = true;
        console.warn(
          'terminal-core/engine: reattach fit failed; continuing the mount and ' +
            'reconciling the backend with xterm\'s current size at mount end ' +
            '(review 126):',
          fitError,
        );
      }
    }

    // --- Create path (TerminalDisplay.tsx:291-419) ---
    if (!cached || !cached.terminal.element) {
      const isWindows =
        this.opts.isWindows ??
        (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Win'));

      // xterm ConPTY compatibility (replaces the deprecated/removed `windowsMode`).
      // portable-pty's NativePtySystem is ConPTY on Windows, so the backend is always
      // 'conpty'; pairing it with the real build number lets xterm disable the legacy
      // wrapping heuristic on modern builds (>= 21376) — the fix for codex/ratatui — while
      // still keeping ConPTY scrollback-on-resize handling (which only needs backend set).
      const wb = this.opts.windowsBuildNumber;
      const windowsPty: { backend: 'conpty'; buildNumber: number } | undefined = isWindows
        ? { backend: 'conpty', buildNumber: wb && wb > 0 ? wb : FALLBACK_WINDOWS_BUILD }
        : undefined;

      term = new Terminal({
        fontFamily: this.resolvedFontFamily(),
        fontSize,
        lineHeight: this.opts.lineHeight ?? 1.1,
        theme: this.opts.theme ?? DEFAULT_THEME,
        // Cursor: block on macOS (matching Terminal.app/iTerm2's default box
        // cursor, per user request), slim bar elsewhere (the Windows-Terminal
        // look requested earlier). Note the DECSCUSR interplay: TUIs like codex
        // re-send ESC[0 q on every keystroke, which restarts xterm's blink phase —
        // the cursor stays solid while typing and resumes blinking when idle. That
        // matches Windows Terminal's own behavior, so it's accepted rather than
        // avoided. ESC[0 q falls back to these options, so codex inherits them too.
        cursorBlink: true,
        cursorStyle: this.isMacPlatform() ? 'block' : 'bar',
        // macOS Option-as-Meta (e.g. Option+P -> ESC p). Host opts in; no-op elsewhere.
        macOptionIsMeta: this.opts.macOptionIsMeta ?? false,
        scrollback: this.opts.scrollback ?? 10000,
        // Native OSC 8 hyperlinks (as opposed to WebLinksAddon's plain-text URL
        // regex matches below) bypass addon link providers entirely and go
        // through xterm's own built-in OscLinkProvider. Without a linkHandler,
        // its default fallback calls the browser `confirm()` API, which Tauri's
        // dialog permissions block — the link then silently does nothing on
        // click (console: "dialog.confirm not allowed"). Route it through the
        // same modifier-gated openExternal path as WebLinksAddon (below) so a
        // real OSC 8 link and a regex-detected one behave identically.
        // allowNonHttpProtocols left unset (falsy): only http(s) URIs activate,
        // matching the Rust-side open_external guard (belt and suspenders).
        linkHandler: {
          activate: (event, uri) => {
            if (this.hasOpenModifier(event)) this.opts.openExternal?.(uri);
          },
        },
        // LOAD-BEARING: required for unicode.activeVersion='11' (wide-char/emoji).
        allowProposedApi: true,
        // convertEol MUST be false for a real PTY (see source comment 327-332).
        convertEol: false,
        allowTransparency: false,
        letterSpacing: 0,
        fontWeight: this.opts.fontWeight ?? 'normal',
        fontWeightBold: this.opts.fontWeightBold ?? 'bold',
        drawBoldTextInBrightColors: true,
        // Shell/tool prompts routinely paint a background color (e.g. the stock
        // Debian/Ubuntu zsh prompt's `%K{blue}%n@%m%k`) against whatever the active
        // color schema's plain foreground happens to be, with no idea what schema is
        // in use. Several bundled schemas (Nord, Solarized, One Dark, Monokai, …)
        // pair a light-ish "blue" with a similarly light foreground, making that text
        // unreadable. Rather than hand-tuning every schema's palette (which trades
        // this bug for making "blue" nearly invisible as normal foreground text),
        // let xterm dynamically darken/lighten the foreground only when the actual
        // rendered pair falls below the target contrast ratio.
        //
        // MUST stay modest. xterm forces ANY cell whose contrast can't reach the
        // target up to pure white/black — killing its hue. On a not-quite-black
        // background the max achievable contrast is capped (e.g. Sunset #3B2C35
        // tops out at 13.1:1, Nord at 12.5:1), so a high value like 14 makes EVERY
        // colored cell unreachable and collapses the whole palette to white. 4.5
        // (WCAG AA) is reachable by every color on every bundled scheme, so it only
        // gently lifts the few low-contrast pairs and never desaturates the palette.
        //
        // This is NOT the dim-text lever. xterm halves this target for SGR-dim text
        // (`minimumContrastRatio / (isDim() ? 2 : 1)`), so pushing it up to brighten
        // dim output would wreck colors long before it helped. Dim-text legibility
        // instead comes from each scheme's brightened `foreground` (dim renders as a
        // fixed 50% blend of foreground toward background, landing ~4.2-4.8:1 on the
        // dark schemes on its own). See docs/guides/001-terminal-color-contrast.md.
        minimumContrastRatio: 4.5,
        // Plan 073 (F5, F8) / Plan 074: enable CSI 14 t / CSI 16 t pixel & cell-size queries
        // on non-mirror terminals when either Kitty or Sixel is enabled.
        windowOptions:
          !this.opts.mirror &&
          ((typeof this.opts.kittyGraphics === 'function'
            ? this.opts.kittyGraphics()
            : (this.opts.kittyGraphics ?? true)) ||
            (typeof this.opts.sixelGraphics === 'function'
              ? this.opts.sixelGraphics()
              : (this.opts.sixelGraphics ?? true)))
            ? { getWinSizePixels: true, getCellSizePixels: true }
            : {},
        ...(windowsPty ? { windowsPty } : {}),
      });

      // Addons in order: Fit -> WebLinks -> Unicode11, then activate v11.
      fit = new FitAddon();
      // Pass a handler so URLs open via the host (Tauri shell), NOT the default
      // window.open() which is a no-op in the Tauri WebView. Gate on the modifier
      // (Ctrl on Win/Linux, Cmd on macOS) so a plain click only selects text.
      // `urlRegex: URL_RE` hands the addon the SAME pattern `getLinkAt` hit-tests with, so what
      // the terminal underlines and what "Copy Link" offers cannot drift apart. It is the
      // addon's own default value, so this changes nothing about which URLs are detected — it
      // changes WHERE the answer lives. See `URL_RE`.
      const webLinks = new WebLinksAddon((event, uri) => {
        if (this.hasOpenModifier(event)) this.opts.openExternal?.(uri);
      }, { urlRegex: URL_RE });
      const unicode11 = new Unicode11Addon();
      const searchAddon = new SearchAddon();

      term.loadAddon(fit);
      term.loadAddon(webLinks);
      term.loadAddon(unicode11);
      term.loadAddon(searchAddon);
      term.unicode.activeVersion = '11';
      search = searchAddon;

      // Open into the DOM (required before WebGL addon).
      try {
        term.open(container);
      } catch (error) {
        console.error('terminal-core/engine: Error opening terminal:', error);
        // Nothing was wired and no entry was stored, so this is a refusal like the
        // reattach ones above (review 126) — but a refusal is only clean if the
        // half-built object goes away with it (review 129 MEDIUM 2).
        //
        // open() can append its render element and initialize part of xterm's
        // browser services before a later step throws. This Terminal never reached
        // `terminalCache`, so `detachForeignSurfaces` — which is keyed on cache
        // entries — can NEVER find it: a retry would open a second surface into the
        // same pane and the dead one would sit there beside it for the life of the
        // pane, holding its addon registrations.
        //
        // `term.dispose()` disposes the four addons loaded above with it (xterm
        // owns them once loaded), so they need no separate teardown. Each step is
        // isolated: the object is already in a failed state, and one failing step
        // must not skip the other.
        const orphanElement = term.element;
        try {
          term.dispose();
        } catch (e) {
          console.warn('terminal-core/engine: disposing the unopened terminal threw:', e);
        }
        try {
          orphanElement?.remove();
        } catch (e) {
          console.warn('terminal-core/engine: removing the unopened render element threw:', e);
        }
        this.container = previousContainer;
        return false;
      }

      // open() succeeded, so the mount is committed — same rule as the reattach
      // path's move above (review 129).
      this.beginMountWiring();

      // …and the same post-commit eviction as the reattach path (review 134).
      // `term.element` is the surface open() just appended.
      this.detachForeignSurfaces(container, term.element ?? null);

      // Backlog 003 (protocol-state-lost-while-unmounted): register the
      // STATE-MUTATING Kitty/Win32-Input-Mode CSI/OSC handlers ONCE per cache
      // entry (Terminal creation), not per mount. These observe one-shot
      // handshakes (ConPTY's ?9001h, an app's Kitty flag push) that fire exactly
      // once per PTY session — if delivered while this pane is a
      // cached-but-unmounted background tab, a per-mount registration (torn down
      // in unmount()) would miss them forever. See
      // docs/superpowers/specs/2026-07-24-protocol-state-and-resize-wipe-fixes-design.md.
      //
      // Handlers close directly over `this.kbState`/`this.win32State` — the SAME
      // object references every later mount adopts via `this.kbState =
      // cached.kbState` (below) and writes back via `kbState: this.kbState`
      // (mount-end entry replace). Those objects are mutated in place
      // (enable/disable/pushFlags/reset — never replaced), so capturing the
      // reference once here is permanently correct; no per-call cache lookup
      // is needed.
      const protocolDisposables: Array<() => void> = [];
      if (term.parser) {
        const protocolCsiParam = (params: (number | number[])[], i: number, dflt: number): number => {
          const v = params[i];
          const n = Array.isArray(v) ? v[0] : v;
          return typeof n === 'number' && n >= 0 ? n : dflt;
        };
        const registerProtocolCsi = (
          id: { prefix?: string; final: string },
          fn: (params: (number | number[])[]) => boolean,
        ) => {
          const d = term!.parser.registerCsiHandler(id, (params) => {
            if (!this.enhancedKbEnabled()) return false; // legacy: ignore (xterm ignores too)
            return fn(params as (number | number[])[]);
          });
          protocolDisposables.push(() => d.dispose());
        };
        registerProtocolCsi({ prefix: '>', final: 'u' }, (p) => { this.kbState.pushFlags(protocolCsiParam(p, 0, 0)); return true; });
        registerProtocolCsi({ prefix: '<', final: 'u' }, (p) => { this.kbState.popFlags(protocolCsiParam(p, 0, 1)); return true; });
        registerProtocolCsi({ prefix: '=', final: 'u' }, (p) => { this.kbState.setFlags(protocolCsiParam(p, 0, 0), protocolCsiParam(p, 1, 1)); return true; });
        registerProtocolCsi({ prefix: '>', final: 'm' }, (p) => {
          if (protocolCsiParam(p, 0, -1) === 4) { this.kbState.setModifyOtherKeys(protocolCsiParam(p, 1, 0)); return true; }
          // Param-less `CSI > m` resets ALL XTMODKEYS resources incl. modifyOtherKeys
          // (a common TUI exit path) — without this the level would stay stuck after
          // the app is gone, suppressing command suggestions forever.
          if (p.length === 0) { this.kbState.setModifyOtherKeys(0); return false; }
          return false; // not modifyOtherKeys -> let xterm handle
        });
        // DECSTR soft reset (`CSI ! p`): full keyboard-protocol reset + Sixel DECSDM reset.
        const cacheKeyForProto = this.cacheKey;
        const decstr = term.parser.registerCsiHandler(
          { intermediates: '!', final: 'p' },
          () => {
            this.kbState.reset();
            if (this.isWindowsPlatform()) this.win32State.disable();
            terminalCache.get(cacheKeyForProto)?.sixelGraphics?.setScrollingDisabled(false);
            return false; // observe only — xterm performs its own soft reset
          },
        );
        protocolDisposables.push(() => decstr.dispose());
        // Kitty spec: the alt screen's flag stack is empty on entry and does not
        // survive exit. Observe DECSET/DECRST 1049/1047/47 (alt-screen switches)
        // and clear the alt stack so a crashed TUI can't leak flags.
        const isAltScreenParam = (params: (number | number[])[]): boolean =>
          params.some((v) => {
            const n = Array.isArray(v) ? v[0] : v;
            return n === 1049 || n === 1047 || n === 47;
          });
        // Win32-Input-Mode (Windows-only): ConPTY sends CSI ?9001h unconditionally at
        // the start of every session (confirmed live on a plain pwsh tab) — folded
        // into the same ?h/?l handler as the alt-screen check above, gated on
        // isWindowsPlatform() so win32State can never flip on off-Windows even if a
        // stray ?9001h somehow appeared in a byte stream. See design 043 / plan 044.
        const isWin32InputModeParam = (params: (number | number[])[]): boolean =>
          params.some((v) => (Array.isArray(v) ? v[0] : v) === 9001);
        const isDecsdmParam = (params: (number | number[])[]): boolean =>
          params.some((v) => (Array.isArray(v) ? v[0] : v) === 80);
        const altEnter = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
          if (isAltScreenParam(params as (number | number[])[])) this.kbState.clearAltStack();
          if (this.isWindowsPlatform() && isWin32InputModeParam(params as (number | number[])[])) {
            this.win32State.enable();
          }
          if (isDecsdmParam(params as (number | number[])[])) {
            terminalCache.get(cacheKeyForProto)?.sixelGraphics?.setScrollingDisabled(true);
          }
          return false; // observe only — xterm handles the actual mode switch
        });
        const altExit = term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
          if (isAltScreenParam(params as (number | number[])[])) this.kbState.clearAltStack();
          if (this.isWindowsPlatform() && isWin32InputModeParam(params as (number | number[])[])) {
            this.win32State.disable();
          }
          if (isDecsdmParam(params as (number | number[])[])) {
            terminalCache.get(cacheKeyForProto)?.sixelGraphics?.setScrollingDisabled(false);
          }
          return false;
        });
        // Plan 073 (F3) / Plan 074: full reset (RIS, `ESC c`) clears Kitty & Sixel state
        // even when arriving on an unmounted/background terminal.
        const ris = term.parser.registerEscHandler({ final: 'c' }, () => {
          const cur = terminalCache.get(cacheKeyForProto);
          cur?.kittyGraphics?.reset();
          cur?.sixelGraphics?.reset();
          return false;
        });
        // Plan 074: cache-lifetime DA1 (`CSI c`), XTSMGRAPHICS (`CSI ? S`), ED (`CSI J`),
        // and Sixel DCS (`DCS P1;P2;P3 q ... ST`) handlers. Capture `cacheKeyForProto` only
        // (never `this`) and emit replies via `cur.broadcastRawWrite` (no new bridge.write).
        const sendSixelReply = (reply: string): void => {
          const cur = terminalCache.get(cacheKeyForProto);
          if (!cur?.processId || !cur.broadcastRawWrite) return;
          Promise.resolve(cur.broadcastRawWrite(cur.processId, reply)).catch((e: unknown) => {
            console.warn('terminal-core/engine: Failed to send Sixel reply:', e);
          });
        };
        const da1 = term.parser.registerCsiHandler({ final: 'c' }, (params) => {
          const p0 = protocolCsiParam(params as (number | number[])[], 0, 0);
          if (p0 > 0) return false;
          const cur = terminalCache.get(cacheKeyForProto);
          if (!cur || cur.isMirror || cur.kittyOwnerMounted !== true || !cur.processId) {
            return true; // suppress replies on mirrors and detached owners
          }
          if (cur.sixelGraphics?.isEnabled) {
            sendSixelReply(SIXEL_DA1_REPLY);
            return true;
          }
          return false; // delegate to xterm default ESC[?1;2c
        });
        const xtsmgraphics = term.parser.registerCsiHandler({ prefix: '?', final: 'S' }, (params) => {
          const cur = terminalCache.get(cacheKeyForProto);
          if (!cur || cur.isMirror || cur.kittyOwnerMounted !== true || !cur.processId) {
            return true;
          }
          if (!cur.sixelGraphics?.isEnabled) return false;
          const pi = protocolCsiParam(params as (number | number[])[], 0, 0);
          const pa = protocolCsiParam(params as (number | number[])[], 1, 0);
          if (pa !== 1) return false;
          if (pi === 1) {
            sendSixelReply(`\x1b[?1;0;${SIXEL_COLOR_REGISTERS}S`);
            return true;
          }
          if (pi === 2) {
            const cell = (cur.terminal as unknown as {
              _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number; height?: number } } } } };
            })?._core?._renderService?.dimensions?.css?.cell;
            const cw = cell?.width && cell.width > 0 ? cell.width : 9;
            const ch = cell?.height && cell.height > 0 ? cell.height : 18;
            const w = Math.min(SIXEL_MAX_DIMENSION_PX, Math.max(1, Math.floor((cur.terminal?.cols ?? 80) * cw)));
            const h = Math.min(SIXEL_MAX_DIMENSION_PX, Math.max(1, Math.floor((cur.terminal?.rows ?? 24) * ch)));
            sendSixelReply(`\x1b[?2;0;${w};${h}S`);
            return true;
          }
          return false;
        });
        const sixelEd = term.parser.registerCsiHandler({ final: 'J' }, (params) => {
          const mode = protocolCsiParam(params as (number | number[])[], 0, 0);
          if (mode === 2 || mode === 3) {
            terminalCache.get(cacheKeyForProto)?.sixelGraphics?.handleEd(mode);
          }
          return false; // observe only — xterm handles erase
        });
        const sixelDcs =
          typeof term.parser?.registerDcsHandler === 'function'
            ? term.parser.registerDcsHandler({ final: 'q' }, (data, params) => {
                const cur = terminalCache.get(cacheKeyForProto);
                if (!cur?.sixelGraphics) return false;
                return cur.sixelGraphics.handleDcs(data, params as (number | number[])[]);
              })
            : null;
        // Plan 073 (F7) / Plan 074: cache-lifetime onBufferChange so alt-screen exit in a
        // backgrounded tab still purges alternate-screen placements.
        const kittyBufferChange =
          typeof term.buffer?.onBufferChange === 'function'
            ? term.buffer.onBufferChange((buf) => {
                const cur = terminalCache.get(cacheKeyForProto);
                const kind = buf.type === 'alternate' ? 'alternate' : 'normal';
                cur?.kittyGraphics?.onBufferChange(kind);
                cur?.sixelGraphics?.onBufferChange(kind);
              })
            : null;
        protocolDisposables.push(
          () => altEnter.dispose(),
          () => altExit.dispose(),
          () => ris.dispose(),
          () => da1.dispose(),
          () => xtsmgraphics.dispose(),
          () => sixelEd.dispose(),
          () => sixelDcs?.dispose(),
          () => kittyBufferChange?.dispose(),
        );
      }

      // CRITICAL: fit IMMEDIATELY after open to get the correct size BEFORE data.
      // NOTE: backend resize is DEFERRED to attach() — here we only size xterm
      // locally; the term.onResize handler (wired below) forwards to
      // bridge.resize once attachedProcessId is set.
      // Mirror mode skips this entirely — hydrate() will size the xterm to the
      // backend's reported dimensions, so a container-fit here would only flash
      // the wrong size and fire a spurious resize.
      if (!this.opts.mirror) {
        try {
          if (container.offsetWidth > 50) {
            fit.fit();
            const dims = fit.proposeDimensions();
            if (dims && dims.cols > 10) {
              // local-only: xterm already sized by fit.fit().
            } else {
              term.resize(80, 24);
            }
          } else {
            // Container too small or hidden — background init fallback.
            term.resize(80, 24);
          }
        } catch (error) {
          console.warn('terminal-core/engine: Error during initial fit:', error);
          term.resize(80, 24);
        }
      }

      // design/013 §5.2 ORPHAN: this branch REPLACES the cache entry below, so any
      // addon on the outgoing entry would keep its GPU context while becoming
      // unreachable — and invisible to the budget. Dispose it before we construct
      // ours. No-op on a first mount, and on the reattach path, which never gets
      // here. This must stay BEFORE webglAllowedAtCreation(): the slot it frees is
      // one the new terminal is entitled to, and reversing the two makes a remount
      // under a full budget silently drop to the DOM renderer.
      // It returns false when the outgoing addon's dispose() threw, i.e. the context
      // may still be held (review 120). Then we allocate NOTHING here: the new
      // terminal opens on the DOM renderer rather than adding a context on top of one
      // we could not free.
      //
      // Review 124 HIGH: refusing to allocate is NOT on its own what keeps the count
      // honest, and the earlier claim that it was ("can never increase", "under-states
      // only by contexts we already failed to free") was wrong. The entry replacement
      // below makes the retained addon unreachable, so a bare retention loses one
      // context from the count per failure, unbounded — the cache cap and the budget
      // bound only what is IN the cache. disposeOrphanedWebGLAddon now moves such an
      // addon into the module-level quarantine, which countActiveWebGLAddons()
      // includes; the count therefore stays exact across this replacement, and the
      // budget below sees the wedged context as still spent.
      const orphanReleased = disposeOrphanedWebGLAddon(this.cacheKey);
      // Plan 073 (F3) / Plan 074: dispose any outgoing Kitty & Sixel controllers when replacing a cache entry.
      try {
        cached?.kittyGraphics?.dispose();
      } catch (e) {
        console.warn('terminal-core/engine: Error disposing outgoing kittyGraphics:', e);
      }
      try {
        cached?.sixelGraphics?.dispose();
      } catch (e) {
        console.warn('terminal-core/engine: Error disposing outgoing sixelGraphics:', e);
      }

      // Load WebGL addon AFTER open (respects the global-disabled flag), and only
      // if the canvas budget has room — design/013 §5.1. Without this gate a
      // terminal created during a canvas session opens on the GPU regardless of
      // the budget, and the reconciler cannot un-spend a context it never approved.
      // Outside a canvas session no budget is armed and this is always true.
      const webglAddon =
        orphanReleased && webglAllowedAtCreation() ? loadWebGLAddon(term, this.cacheKey) : null;

      // Plan 073 (F16): cache-entry-owned Kitty Graphics controller closes over
      // `cacheKey` only (reads `cur.isMirror` and `cur.broadcastRawWrite` off the live
      // cache entry at call time — zero stale-engine `this` references).
      const cacheKey = this.cacheKey;
      const kittyOpt = this.opts.kittyGraphics;
      const kittyEnabled = typeof kittyOpt === 'function' ? kittyOpt() : kittyOpt ?? true;
      const kittyController = new KittyGraphicsController({
        enabled: kittyEnabled,
        canReply: () => {
          const cur = terminalCache.get(cacheKey);
          return !!cur && !cur.isMirror && cur.kittyOwnerMounted === true && !!cur.processId;
        },
        onReply: (reply) => {
          const cur = terminalCache.get(cacheKey);
          if (!cur?.processId || !cur.broadcastRawWrite) return;
          Promise.resolve(cur.broadcastRawWrite(cur.processId, reply)).catch((e: unknown) => {
            console.warn('terminal-core/engine: Failed to send Kitty reply:', e);
          });
        },
      });

      const sixelOpt = this.opts.sixelGraphics;
      const sixelEnabled = typeof sixelOpt === 'function' ? sixelOpt() : sixelOpt ?? true;
      const sixelController = new SixelGraphicsController({
        enabled: sixelEnabled,
      });

      // Store a fresh cache entry. Preserve Task-4 fields' shape.
      terminalCache.set(this.cacheKey, {
        terminal: term,
        processId: cached?.processId,
        kittyGraphics: kittyController,
        sixelGraphics: sixelController,
        kittyOwnerMounted: true,
        isMirror: !!this.opts.mirror,
        fitAddon: fit,
        searchAddon,
        webglAddon,
        useWebGL: webglAddon !== null,
        hydrating: false,
        pendingOutput: [],
        pendingOutputBytes: 0,
        disposables: [],
        containerDisposables: [],
        hydrationGeneration: 0,
        protocolDisposables,
        edRepairGeneration: 0,
      });

      // Additional delayed settle-fit (R7 timing: 100ms after open). Skipped in
      // mirror mode (backend size is authoritative, not the container's).
      if (!this.opts.mirror) {
        const settleTimer = setTimeout(() => {
          try {
            fit?.fit();
          } catch (error) {
            console.warn('terminal-core/engine: Error fitting terminal:', error);
          }
        }, 100);
        this.disposables.push(() => clearTimeout(settleTimer));

        // Root-cause fix A: re-fit once the real font is loaded so the AUTHORITATIVE
        // size (and the PTY size derived from it) uses true cell metrics, not the
        // fallback font's wider cell. Guarded so it can't fit a torn-down mount.
        void this.ensureFontReady().then(() => {
          if (!this.container) return;
          try { fit?.fit(); } catch (e) {
            console.warn('terminal-core/engine: font-ready re-fit failed:', e);
          }
        });
      }
    }

    // UNREACHABLE, and TypeScript narrowing only (review 132 MEDIUM 2). Both paths
    // above now guarantee all three before their commit point: the reattach path
    // validates the cached entry ahead of the move, and the create path assigns all
    // three (or refuses in the `term.open()` catch). It THROWS rather than returning
    // `false` because it sits past both commit points, where a `false` return would
    // be exactly the post-commit half-mount REFUSAL forbids — a throw at least does
    // not lie to the caller about what happened.
    if (!term || !fit || !search) {
      throw new Error(
        'terminal-core/engine: unreachable — mount() reached its commit point ' +
          'without a terminal/fit/search addon',
      );
    }

    this.term = term;
    this.fitAddon = fit;
    this.searchAddon = search;

    // Adopt enhanced-keyboard-protocol state from a prior mount on this same
    // cacheKey (review 046/047: TerminalEngine is a fresh JS object per React
    // mount, so without this a remount permanently loses Kitty/Win32-Input-Mode
    // state the underlying PTY session already negotiated — ConPTY sends
    // ?9001h exactly once per session, it never repeats).
    //
    // BELOW both commit points (review 132 MEDIUM 1). It used to run at the top of
    // mount(), which made it a second pre-commit mutation a refusal did not undo,
    // and the contract had to be documented with exceptions instead of holding. It
    // is safe here: nothing between the old position and this line reads either
    // object, `kbState.getScreen` is (re)assigned further down, and the create
    // path's CSI handlers read `this.kbState`/`this.win32State` at CALL time — no
    // byte can be parsed between their registration and this line.
    if (cached?.kbState) this.kbState = cached.kbState;
    // …or, with no prior mount in THIS window because the pane arrived by
    // cross-window detach, seed from the state the source window carried over
    // (see initialKeyboardProtocol). Restored IN PLACE, honouring the
    // mutate-never-replace rule the create path's handlers rely on. First-ever-
    // mount fallback only — adopted state is first-hand and wins.
    else if (this.opts.initialKeyboardProtocol) this.kbState.restore(this.opts.initialKeyboardProtocol);
    if (cached?.win32State) this.win32State = cached.win32State;
    // …and when there is NO prior mount to adopt from because the whole renderer
    // restarted (hot-swap update / webview reload) while the PTY session lived
    // on, seed it from the host instead: that session's ?9001h is long gone from
    // every stream we can still read (see initialWin32InputMode). Strictly a
    // first-ever-mount fallback — the adopted state above is first-hand and wins.
    else if (this.opts.initialWin32InputMode && this.isWindowsPlatform()) {
      this.win32State.enable();
    }

    // --- Event wiring (TerminalDisplay.tsx:425-510) ---
    // Capture into locals so the closures don't depend on `this.term` being
    // non-null at call time.
    const boundTerm = term;

    // Marks the scrollback an ended program produced (per-mount, like the
    // subscriptions below). Constructed before the OSC handlers that feed it, and
    // registered so a scheme change can repaint it without a React re-render.
    // Debounce resize handling: a window drag fires dozens of onResize events, each
    // rebuilding every region's per-row decorations — coalesce to the gesture's end.
    this.endedRegions = new EndedRegionTracker(boundTerm, { debounceMs: 100 });
    registerEndedRegionTracker(this.cacheKey, this.endedRegions);

    // Backlog 011: heuristic command capture (per-mount, like the subscriptions).
    // Restore a mark saved by a previous unmount — the cached Terminal's buffer
    // survives tab switches, so mid-typed input keeps its prompt-start position.
    this.capture = new HeuristicCapture(boundTerm, {
      onCommandSubmitted: (cmd) => this.opts.onCommandSubmitted?.(cmd),
    });
    const prevMark = terminalCache.get(this.cacheKey)?.captureMark;
    if (prevMark) this.capture.restoreMark(prevMark);
    // Restore the prompt gate too — a remount mid-CLI-session must not forget
    // that no prompt has rendered (or agent-CLI input would be captured again).
    // A brand-new cache entry (first mount of this cacheKey in THIS window, e.g.
    // after a cross-window detach/reattach) has no promptGate yet — opts.initialPromptGate
    // carries the source window's live gate through the detach handoff instead.
    const prevGate = terminalCache.get(this.cacheKey)?.promptGate ?? this.opts.initialPromptGate;
    if (prevGate) {
      // Route through setPromptGate (not a direct field assignment) so the cache
      // entry actually receives the restored gate too — attach()'s cache-entry
      // rebuild right after this reads the cache, not these instance fields, and
      // would otherwise re-persist a stale/null promptGate for the next hop.
      this.setPromptGate(prevGate.seen, prevGate.armed);
    }
    // The mark kind rides the cache entry beside the gate. A cross-window detach
    // carries only the gate, so the kind falls back to 'local' there and
    // corrects itself at the next prompt mark.
    this.lastPromptMarkKind = terminalCache.get(this.cacheKey)?.lastPromptMarkKind ?? 'local';
    // A listener subscribed before this mount only holds the pre-restore defaults.
    this.notifyPromptMark();

    const inputSubscription = subscribeUserInput(boundTerm, () => { this.pendingUserInput = true; });
    if (inputSubscription) this.disposables.push(() => inputSubscription.dispose());
    else this.opts.onDiag?.(() => '[TERM-DIAG] broadcast unavailable: xterm user-input hook missing');
    let pointerHeld = false;
    const pointerGuard = (event: Event) => {
      const inside = boundTerm.element?.contains(event.target as Node) ?? false;
      if (event.type === 'mousemove' && (event as MouseEvent).buttons === 0) pointerHeld = false;
      if (!inside && !pointerHeld) return;
      if (event.type === 'mousedown') pointerHeld = true;
      this.inPointerEvent = true;
      if (event.type === 'mouseup') pointerHeld = false;
      queueMicrotask(() => { this.inPointerEvent = false; });
    };
    for (const name of ['mousedown', 'mousemove', 'mouseup', 'wheel']) {
      window.addEventListener(name, pointerGuard, true);
      this.disposables.push(() => window.removeEventListener(name, pointerGuard, true));
    }
    // Bubble phase and window-only: a capture listener would also see the element
    // blur that xterm's own mousedown focus() fires, clearing the guard just before
    // xterm sends that press's mouse report.
    const resetPointer = (event: Event) => {
      if (event.target !== window) return;
      pointerHeld = false;
      this.inPointerEvent = false;
    };
    window.addEventListener('blur', resetPointer);
    this.disposables.push(() => window.removeEventListener('blur', resetPointer));
    const nativePaste = (event: ClipboardEvent) => {
      // xterm still owns the event (including empty/file paste). Suppress its
      // onData copy even if it brackets empty text; never cancel the DOM event.
      this.inNativePaste = true;
      queueMicrotask(() => { this.inNativePaste = false; });
      const text = event.clipboardData?.getData('text/plain');
      if (!text || !this.attachedProcessId || !terminalCache.get(this.cacheKey)?.processId) return;
      emitBroadcast(this.cacheKey, { kind: 'paste', text });
    };
    boundTerm.element?.addEventListener('paste', nativePaste, true);
    this.disposables.push(() => boundTerm.element?.removeEventListener('paste', nativePaste, true));

    const dataDisposable = boundTerm.onData((data) => {
      const user = this.pendingUserInput;
      this.pendingUserInput = false;
      // Stamp the most-recent user-input time so the alt-screen heal never reset()s
      // the buffer mid-keystroke (Task 6: RESYNC_SETTLE_MS input-quiet gate).
      const _e = terminalCache.get(this.cacheKey);
      if (_e) {
        _e.lastInputAt = Date.now();
        // Only the user's own input has an echo to hurry; xterm's replies to the
        // app's queries and pointer reports arrive here too.
        if (user && !this.inPointerEvent) _e.echoInputAt = _e.lastInputAt;
      }
      // Diagnostics (source TerminalDisplay.tsx:427-429): user input + cursor state.
      this.opts.onDiag?.(() => {
        const buf = boundTerm.buffer.active;
        return `[TERM-DIAG] onData ${JSON.stringify(data)} | xterm=${boundTerm.cols}x${boundTerm.rows} cursor=(${buf.cursorX},${buf.cursorY})`;
      });
      // Backlog 011: command capture reads the pre-echo cursor, so route BEFORE
      // the write reaches the PTY.
      this.routeCaptureData(data);
      if (this.attachedProcessId) {
        // Fire-and-forget: swallow rejection (e.g. PTY already exited) so it
        // never surfaces as an uncaught promise rejection.
        Promise.resolve(isDeliveringBroadcast()
          ? queueBroadcastTargetWrite(this.bridge.write.bind(this.bridge), this.attachedProcessId, data, this.cacheKey)
          : this.bridge.write(this.attachedProcessId, data)).catch((e: unknown) => {
          this.opts.onDiag?.(() => `[TERM-DIAG] write after exit ignored: ${e}`);
        });
        if (user && !this.inPointerEvent && !this.inNativePaste && !terminalCache.get(this.cacheKey)?.inBroadcastPaste) {
          if (this.pendingKey) this.emitKeyBroadcast(data);
          else emitBroadcast(this.cacheKey, { kind: 'text', data });
        }
      }
    });

    const resizeDisposable = boundTerm.onResize(({ cols, rows }) => {
      // Diagnostics (source TerminalDisplay.tsx:435): xterm-reported resize.
      this.opts.onDiag?.(() => `[TERM-DIAG] xterm.onResize -> ${cols}x${rows}`);
      // A COLUMN widen leaves region markers stale (reflow-larger fires no
      // CircularList events) so the tracker re-anchors them from logical lines; a
      // ROW-only (vertical) resize must still repaint so the wash tracks the new
      // viewport height (without rows here it would drift above the live prompt).
      this.endedRegions?.onResize(cols, rows);
      const resizeEntry = terminalCache.get(this.cacheKey);
      resizeEntry?.kittyGraphics?.onResize(cols, rows);
      resizeEntry?.sixelGraphics?.onResize(cols, rows);
      // Backlog 011: reflow shifts absolute buffer rows, making the capture mark
      // untranslatable. Drop the capture (clean miss) and close the popup rather
      // than risk recording a fragment or anchoring the popup to a stale cell.
      if (this.capture?.hasMark()) {
        this.capture.cancel();
        this.suppressUntilSubmit = true;
        this.emitInputLine('');
      }
      // Debounce the backend resize: a window drag fires many of these, and each
      // backend resize repaints the PTY (duplicating lines on Windows ConPTY).
      this.scheduleBackendResize(cols, rows);
    });

    const titleDisposable = boundTerm.onTitleChange((title) => {
      this.opts.onTitleChange?.(title);
    });

    // Live search refresh (backlog 006): when the search bar is open (activeSearch
    // set), re-run the query in place after each parsed write so the N-of-M counter
    // and highlights track new output without moving the selected match. Cheap when
    // no search is active (refreshSearch early-returns). Per-mount, disposed on unmount.
    const writeParsedDisposable = boundTerm.onWriteParsed(() => {
      this.scheduleSearchRefresh();
      // Backlog 011: the shell's echo just landed — refresh the captured input line.
      this.refreshInputLine();
    });

    // Backlog 011: a viewport scrolled AWAY from the bottom detaches the popup
    // from its prompt row — dismiss it (the next echo re-opens it with a fresh
    // anchor). xterm's onScroll also fires on ordinary output-driven buffer
    // scroll, where the viewport stays pinned to the bottom (viewportY == baseY)
    // and the popup stays correctly anchored — do NOT dismiss for those.
    const scrollDisposable = boundTerm.onScroll(() => {
      const scrollEntry = terminalCache.get(this.cacheKey);
      scrollEntry?.kittyGraphics?.onScroll();
      scrollEntry?.sixelGraphics?.onScroll();
      if (this.suggestState === 'closed') return;
      const buf = boundTerm.buffer.active;
      if (buf.viewportY >= buf.baseY) return;
      this.emitInputLine('');
    });

    // Plan 073 (F5, F7) / Plan 074: attach Kitty & Sixel overlays to the live mounted
    // terminal, refresh shared windowOptions, and reconcile buffer type on remount.
    const mountEntry = terminalCache.get(this.cacheKey);
    if (mountEntry && (mountEntry.kittyGraphics || mountEntry.sixelGraphics)) {
      mountEntry.kittyOwnerMounted = true;
      mountEntry.kittyDetached = false;
      mountEntry.isMirror = !!this.opts.mirror;
      if (mountEntry.kittyGraphics) {
        const opt = this.opts.kittyGraphics;
        const enabledNow = opt !== undefined ? (typeof opt === 'function' ? opt() : opt) : mountEntry.kittyGraphics.isEnabled;
        mountEntry.kittyGraphics.setEnabled(enabledNow);
      }
      if (mountEntry.sixelGraphics) {
        const sixelOptNow = this.opts.sixelGraphics;
        const sixelEnabledNow =
          sixelOptNow !== undefined
            ? (typeof sixelOptNow === 'function' ? sixelOptNow() : sixelOptNow)
            : mountEntry.sixelGraphics.isEnabled;
        mountEntry.sixelGraphics.setEnabled(sixelEnabledNow);
      }
      syncWindowOptions(mountEntry);
      if (boundTerm.buffer?.active) {
        const kind = boundTerm.buffer.active.type === 'alternate' ? 'alternate' : 'normal';
        mountEntry.kittyGraphics?.onBufferChange(kind);
        mountEntry.sixelGraphics?.onBufferChange(kind);
      }
      mountEntry.kittyGraphics?.attach(boundTerm);
      mountEntry.sixelGraphics?.attach(boundTerm);
    }
    const kittyRenderDisposable =
      typeof boundTerm.onRender === 'function'
        ? boundTerm.onRender(() => {
            const renderEntry = terminalCache.get(this.cacheKey);
            renderEntry?.kittyGraphics?.onRender();
            renderEntry?.sixelGraphics?.onRender();
          })
        : null;

    // Scrollbar ▲/▼ buttons (plan 046): the patched xterm scrollbar dispatches a bubbling
    // event from inside term.element; this turns each one into scrollLines(±1). It lives in
    // `disposables`, NOT `containerDisposables`: the listener is on term.element, which is
    // the unit that MOVES on relocateTo() (design 012 D6), so it must survive a relocation
    // and die only with the mount. Re-added on every mount() because beginMountWiring()
    // resets `disposables` and unmount() runs them — one listener per live mount.
    const scrollbarArrowsDispose = wireScrollbarArrows(boundTerm);

    // Track the live match count so refreshSearch can distinguish "user dismissed
    // an existing match" from "no match yet" (see lastSearchResultCount).
    const searchResultsDisposable = search.onDidChangeResults((e) => {
      this.lastSearchResultCount = e.resultCount;
    });

    // Retain the selection while an app holds mouse tracking. There xterm clears the
    // live selection on the next pty input (mouse move, or the right-click that opens
    // the context menu), so we snapshot it here — during/at the end of the drag, while
    // it is still alive — and the context-menu copy reads it via pickCopyText(). In a
    // normal shell the live selection persists, so we skip retaining (keeps Copy from
    // staying stale-enabled after the user moves on).
    const selectionDisposable = boundTerm.onSelectionChange(() => {
      if (boundTerm.modes.mouseTrackingMode === 'none') return;
      const sel = boundTerm.getSelection();
      if (sel) this.retainedSelection = sel;
    });

    // --- Enhanced keyboard protocols (Kitty + modifyOtherKeys) ---
    // Track the active screen buffer (Kitty keeps independent main/alt stacks),
    // then register parser handlers for the enable/disable/query sequences. They
    // no-op when the kill-switch is off, so behavior stays byte-identical to legacy.
    this.kbState.getScreen = () =>
      boundTerm.buffer.active.type === 'alternate' ? 'alt' : 'main';
    const registerCsi = (
      id: { prefix?: string; final: string },
      fn: (params: (number | number[])[]) => boolean,
    ) => {
      if (!boundTerm.parser) return; // defensive: degrade if no parser (state tracking off)
      const d = boundTerm.parser.registerCsiHandler(id, (params) => {
        if (!this.enhancedKbEnabled()) return false; // legacy: ignore (xterm ignores too)
        return fn(params as (number | number[])[]);
      });
      this.disposables.push(() => d.dispose());
    };
    // Kitty >u/<u/=u (push/pop/set flags), >m (modifyOtherKeys), DECSTR, and the
    // Win32-Input-Mode 9001 check on ?h/?l all moved to cache-lifetime (backlog
    // 003) — registered once at Terminal creation in the mount() create-branch
    // above, not here. Only the query-response handler (needs a live
    // bridge/attachedProcessId, and a missed query is recoverable, not a
    // permanently-stuck state) stays per-mount.
    registerCsi({ prefix: '?', final: 'u' }, () => {
      if (this.attachedProcessId) {
        Promise.resolve(this.bridge.write(this.attachedProcessId, this.kbState.queryResponse()))
          .catch((e: unknown) => this.opts.onDiag?.(() => `[TERM-DIAG] kb query write ignored: ${e}`));
      }
      return true;
    });
    if (boundTerm.parser) {
      // Prompt-render heal (backlog 011): the shell emits OSC 9;9 (PowerShell —
      // injected by pty_manager for cwd tracking) or OSC 7 (unix shells) every
      // time it renders a prompt; a TUI never renders the shell prompt. If
      // Kitty/modifyOtherKeys state is still set when a prompt renders, the app
      // exited without cleaning up (claude/copilot exit paths vary) — reset so
      // enhanced-key encoding and command suggestions return to plain-prompt
      // behavior. Observe-only: cwd parsing stays in the Rust pipeline.
      const promptOscHeal = (kind: PromptMarkKind, source: string): boolean => {
        // Every rendered prompt closes one command's span and opens the next —
        // the boundary the ended-region marks are anchored to. Recorded first,
        // so it is independent of whether the heal branches below fire.
        this.endedRegions?.onPrompt();
        if (this.kbState.activeFlags() !== 0 || this.kbState.snapshot().modifyOtherKeys !== 0) {
          this.kbState.reset();
        }
        // A killed CLI can leave focus-event reporting (DECSET 1004) stuck on,
        // which would suppress suggestions forever. A prompt render proves the
        // app is gone — flip the mode off inside xterm (local state only; the
        // DECRST is not forwarded to the pty).
        if (boundTerm.modes.sendFocusMode) boundTerm.write('\x1b[?1004l');
        // Prompt gate: a prompt rendered, so typed input belongs to the shell
        // again. Keys seen while disarmed may be type-ahead that echoes at THIS
        // prompt — skip one command rather than risk a mid-line mark fragment.
        const wasArmed = this.promptArmed;
        this.setPromptGate(true, true);
        if (!wasArmed) {
          if (this.sawInputWhileDisarmed) {
            this.sawInputWhileDisarmed = false;
            this.suppressUntilSubmit = true;
          }
        }
        this.lastPromptMarkKind = kind;
        const markEntry = terminalCache.get(this.cacheKey);
        if (markEntry) markEntry.lastPromptMarkKind = kind;
        this.opts.onDiag?.(() => `[TERM-DIAG] prompt mark source=${source} kind=${kind} rearmed=${!wasArmed}`);
        this.notifyPromptMark();
        return false;
      };
      const osc9 = boundTerm.parser.registerOscHandler(9, (data: string) => {
        // OSC 9 is overloaded (9;9=cwd, 9;4=progress, notifications): only the
        // cwd form is a prompt signal — progress can be emitted by a LIVE TUI.
        if (data.startsWith('9;')) return promptOscHeal('local', 'osc9;9');
        return false;
      });
      const osc7 = boundTerm.parser.registerOscHandler(7, () => promptOscHeal('host', 'osc7'));
      // OSC 133 (semantic prompt): only the prompt-start mark `A` / `A;…` is a
      // prompt render. B/C/D mark the command's own start, output and end, and a
      // TUI may emit those mid-run — they must not re-arm the gate. Unlike OSC 7
      // and 9;9 the backend never reads 133, so a remote host can send it without
      // overwriting the tab's cwd with a remote path.
      const osc133 = boundTerm.parser.registerOscHandler(133, (data: string) => {
        if (data === 'A' || data.startsWith('A;')) return promptOscHeal('host', `osc133 payload=${JSON.stringify(data.slice(0, 32))}`);
        this.opts.onDiag?.(() => `[TERM-DIAG] osc133 ignored payload=${JSON.stringify(data.slice(0, 32))} (not a prompt start)`);
        return false;
      });
      this.disposables.push(() => osc9.dispose(), () => osc7.dispose(), () => osc133.dispose());

      // Agent color-scheme guard: while a pane has an assigned agent color
      // (cache.agentColorLocked), swallow the program's own color-control OSCs so
      // our applied theme wins the race deterministically — an agent (e.g. Copilot)
      // that sets its palette/fg/bg shortly after launch would otherwise clobber it.
      // These custom handlers run before xterm's built-ins; returning true blocks
      // the default color change. Queries (`?`) pass through (shouldBlockColorOsc).
      for (const code of COLOR_OSC_CODES) {
        const colorGuard = boundTerm.parser.registerOscHandler(code, (data: string) =>
          shouldBlockColorOsc(terminalCache.get(this.cacheKey)?.agentColorLocked ?? false, data),
        );
        this.disposables.push(() => colorGuard.dispose());
      }

      // ED3 resize-wipe repair: detect codex's resize-triggered ESC[3J (erase
      // scrollback) and repair the live view from the backend's authoritative
      // (2J/3J-immune, for already-scrolled history) scrollback. Per-mount is
      // fine here — this is a repeating detector, not one-shot state: a wipe on
      // a pane nobody is looking at doesn't need repairing until that pane is
      // viewed again, at which point flushDeferredResizeOnActivation will have
      // just re-stamped convergenceResizeAt and the freshly-mounted handler
      // observes the corresponding ED3. See docs/superpowers/specs/
      // 2026-07-24-protocol-state-and-resize-wipe-fixes-design.md.
      const ed3 = boundTerm.parser.registerCsiHandler({ final: 'J' }, (params) => {
        const isED3 = (params as (number | number[])[]).some(
          (v) => (Array.isArray(v) ? v[0] : v) === 3,
        );
        if (!isED3) return false;
        const entry = terminalCache.get(this.cacheKey);
        if (!entry) return false;
        const withinWindow =
          entry.convergenceResizeAt != null &&
          Date.now() - entry.convergenceResizeAt < ED3_EXPECT_WINDOW_MS;
        if (!withinWindow) return false;
        void this.scheduleEd3Repair();
        return false; // observe only — never block xterm's own erase handling
      });
      this.disposables.push(() => ed3.dispose());
    }

    // --- Keyboard: attachCustomKeyEventHandler (R7 + source 445-504) ---
    boundTerm.attachCustomKeyEventHandler((event) => {
      // Every key event starts with no pending descriptor, so a keypress that does
      // not match (dead key, composition) can never inherit the keydown's key.
      this.pendingKey = null;
      if (event.type !== 'keypress') this.lastKeydown = null;
      if (inputSubscription && hasBroadcastSink() && !isDeliveringBroadcast() && !event.isComposing) {
        if (event.type === 'keypress') {
          // Uppercase/AltGr input may arrive after keydown's microtask expires.
          // Consumed once, and expires like keydown's capture if xterm's keypress
          // then emits nothing.
          const last = this.lastKeydown;
          this.lastKeydown = null;
          if (last && event.key === last.key) {
            this.pendingKey = last;
            queueMicrotask(() => { if (this.pendingKey === last) this.pendingKey = null; });
          }
        } else if (event.type === 'keydown' || event.type === 'keyup') {
          const key = describe(event);
          this.pendingKey = key;
          if (event.type === 'keydown') this.lastKeydown = key;
          queueMicrotask(() => { if (this.pendingKey === key) this.pendingKey = null; });
        }
      }
      if (event.type === 'keydown') {
        const isModifier = ['Control', 'Shift', 'Alt', 'Meta'].includes(event.key);
        if (!isModifier) {
          this.retainedSelection = '';
          // The enhanced keyboard protocols write from this handler without going
          // through onData, so their echo is marked here.
          const entry = terminalCache.get(this.cacheKey);
          if (entry) entry.echoInputAt = Date.now();
        }
      }
      // Suppress the matching keyup for a keydown a UI shortcut already claimed
      // below (see uiClaimedKeydownKeys) — must run before the Kitty/Win32
      // encoder blocks, which unlike xterm's legacy default DO forward keyup.
      if (event.type === 'keyup' && this.uiClaimedKeydownKeys.has(event.key)) {
        this.uiClaimedKeydownKeys.delete(event.key);
        event.preventDefault();
        event.stopPropagation();
        return false;
      }
      // Zoom shortcuts — xterm can swallow these, so handle directly.
      if (event.ctrlKey && event.type === 'keydown') {
        if (event.key === '=' || event.key === '+' || event.code === 'NumpadAdd') {
          event.preventDefault();
          event.stopPropagation();
          this.uiClaimedKeydownKeys.add(event.key);
          this.handleZoom('in');
          return false;
        }
        if (
          event.key === '-' ||
          event.key === '_' ||
          event.code === 'Minus' ||
          event.code === 'NumpadSubtract'
        ) {
          event.preventDefault();
          event.stopPropagation();
          this.uiClaimedKeydownKeys.add(event.key);
          this.handleZoom('out');
          return false;
        }
        if (event.key === '0' || event.code === 'Digit0' || event.code === 'Numpad0') {
          event.preventDefault();
          event.stopPropagation();
          this.uiClaimedKeydownKeys.add(event.key);
          this.handleZoom('reset');
          return false;
        }
      }

      // Backlog 011: swallow the keydown auto-repeat tail of a suggestion accept.
      // The first (Shift+)Enter accepts and synchronously closes the popup; a
      // held key's repeat would then fall through to the LF shim / xterm's Enter
      // and RUN the just-inserted command the user only asked to insert.
      if (
        event.type === 'keydown' &&
        event.key === 'Enter' &&
        Date.now() - this.lastAcceptAt < ACCEPT_ENTER_GUARD_MS
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.uiClaimedKeydownKeys.add(event.key);
        return false;
      }

      // Command-suggest popup (backlog 011): while the popup is open, a small key
      // set drives it INSTEAD of the shell. Must run before the Shift+Enter LF
      // shim and the enhanced-key encoder so navigation never leaks to the PTY.
      // suggestionsAllowed() is defense-in-depth — the popup should already be
      // closed when a protocol/alt-screen activates.
      if (
        this.suggestState !== 'closed' &&
        event.type === 'keydown' &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        this.suggestionsAllowed()
      ) {
        const action = decideSuggestKey(this.suggestState, event.key, event.shiftKey);
        if (action) {
          event.preventDefault();
          event.stopPropagation();
          this.uiClaimedKeydownKeys.add(event.key);
          this.opts.onSuggestAction?.(action);
          return false;
        }
      }

      // Scroll keys: at a plain prompt on the normal buffer, plain PageUp/PageDown
      // scroll the viewport by a page and End jumps back to the live bottom when
      // scrolled up (at the bottom End still reaches the shell as end-of-line).
      // Gated off the alternate screen (vim/less own these keys) and off active
      // keyboard protocols (the app owns them — e.g. Claude Code's input editor
      // uses End). Must run BEFORE the Kitty/Win32 encoder blocks: on Windows the
      // Win32-Input-Mode encoder would otherwise consume the keydown and forward
      // it to the PTY, where PSReadLine's ScrollDisplay* actions cannot move an
      // xterm viewport — which is exactly why these keys did nothing before.
      if (
        event.type === 'keydown' &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.metaKey &&
        (event.key === 'PageUp' || event.key === 'PageDown' || event.key === 'End') &&
        boundTerm.buffer.active.type === 'normal' &&
        !this.protocolActive()
      ) {
        const buf = boundTerm.buffer.active;
        const scrolledUp = buf.viewportY < buf.baseY;
        // The uiClaimedKeydownKeys check keeps a held End claimed across auto-
        // repeat: the first press scrolls to the bottom synchronously, so repeat
        // keydowns see scrolledUp=false and would otherwise fall through to the
        // Kitty/Win32 encoders — while the eventual keyup stays swallowed by the
        // claim, leaving the PTY with presses and no release (review 053 F1).
        if (event.key !== 'End' || scrolledUp || this.uiClaimedKeydownKeys.has(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          this.uiClaimedKeydownKeys.add(event.key);
          if (event.key === 'End') {
            boundTerm.scrollToBottom();
          } else {
            boundTerm.scrollPages(event.key === 'PageUp' ? -1 : 1);
          }
          return false;
        }
      }

      // Shift+Enter → soft newline. Emit LF (0x0A) instead of the CR (0x0D) xterm
      // would otherwise send: Claude Code inserts a newline on LF (a bare CR submits),
      // and Gemini CLI's universal newline is Ctrl+J — which IS LF — so one sequence
      // covers both. In a plain shell the tty still treats LF as accept-line, so the
      // line submits exactly like Enter (no regression).
      if (
        event.type === 'keydown' &&
        event.key === 'Enter' &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        // When a protocol is active, fall through so the encoder sends the real
        // (distinguishable) Shift+Enter the app expects, instead of the LF shim.
        !this.protocolActive() &&
        !this.win32InputModeActive()
      ) {
        event.preventDefault();
        event.stopPropagation();
        // Backlog 011: the LF shim bypasses onData, so feed the capture directly —
        // at a plain prompt Shift+Enter submits the line exactly like Enter.
        this.routeCaptureData('\n');
        if (this.attachedProcessId) {
          Promise.resolve(this.bridge.write(this.attachedProcessId, '\n')).catch((e: unknown) => {
            this.opts.onDiag?.(() => `[TERM-DIAG] write after exit ignored: ${e}`);
          });
          this.emitKeyBroadcast('\n');
        }
        return false;
      }

      // Copy with Ctrl+Shift+C.
      if (event.ctrlKey && event.shiftKey && event.key === 'C') {
        const selection = boundTerm.getSelection();
        if (selection) {
          this.writeClipboard(selection);
        }
        this.retainedSelection = '';
        return false;
      }

      // Paste with Ctrl+Shift+V.
      if (event.ctrlKey && event.shiftKey && event.key === 'V') {
        this.readClipboard()
          .then((text) => {
            if (!text) return;
            if (this.opts.onPaste) {
              this.opts.onPaste(text);
            } else {
              this.paste(text);
            }
          })
          .catch((err) => {
            console.error('terminal-core/engine: Failed to read clipboard:', err);
          });
        return false;
      }

      // Ctrl+C (no shift): smart routing (backlog 005). When enabled AND text is
      // selected, copy the selection (and clear it) instead of sending SIGINT;
      // otherwise fall through (return true) so xterm emits 0x03 as before.
      // Refinement: 3 presses within 2s = "interrupt" — force SIGINT even with a
      // selection, so mashing Ctrl+C always kills the process (Win/Linux escape hatch).
      if (event.ctrlKey && !event.shiftKey && event.key === 'c' && event.type === 'keydown') {
        // keyup/keypress of Ctrl+C fall through to the encoder below so a flag-2
        // release event is still emitted; the burst/copy logic stays keydown-only.
        const now = Date.now();
        this.ctrlCTimestamps.push(now);
        // Keep only presses within the burst window (bounds memory + defines the burst).
        this.ctrlCTimestamps = this.ctrlCTimestamps.filter((t) => now - t < CTRL_C_BURST_WINDOW_MS);
        const burst = isCtrlCBurst(this.ctrlCTimestamps, now);
        if (!burst && decideCtrlC(boundTerm.hasSelection(), this.opts.smartCopy?.() ?? false) === 'copy') {
          this.writeClipboard(boundTerm.getSelection());
          boundTerm.clearSelection();
          this.retainedSelection = '';
          this.opts.onCopy?.();
          return false;
        }
        // Send path. Ctrl+C-as-interrupt always uses the raw \x03 byte, bypassing
        // the Win32-Input-Mode encoder below: ConPTY offers that protocol for
        // every Windows session (not because the foreground app asked to read
        // raw keys itself, unlike Kitty), and its encoded CSI record does not
        // reliably reach the hosted console's own CTRL_C_EVENT generation.
        // Regression confirmed live: bun/PowerShell dev servers stopped
        // responding to a single Ctrl+C once Win32-Input-Mode started
        // intercepting it, while the raw-\x03 burst escape hatch still worked.
        // When a real enhanced-keyboard protocol (Kitty/modifyOtherKeys) is
        // active, still fall through so the app gets its expected
        // protocol-encoded Ctrl+C.
        if (burst || !this.protocolActive()) {
          // Claim so the matching keyup doesn't independently leak a stray
          // Win32-encoded release record with no preceding press (same hazard
          // uiClaimedKeydownKeys already guards against for other shortcuts).
          this.uiClaimedKeydownKeys.add(event.key);
          return true;
        }
      }

      // macOS: Cmd+Left/Cmd+Right = jump to start/end of line. macOS keyboards have
      // no physical Home/End key, so every native macOS terminal (Terminal.app,
      // iTerm2) treats Cmd+Arrow as that OS-wide text-editing convention; xterm.js
      // only reads e.key, so it never sees this and just moves the cursor one
      // column.
      //
      // At a plain shell prompt (normal buffer, no enhanced keyboard protocol),
      // sending the legacy Home/End VT sequence (\x1b[H / \x1b[F) does NOT work
      // out of the box: bash's readline binds it via terminfo, but zsh's ZLE does
      // NOT bind khome/kend by default (verified live — a vanilla zsh answers with
      // a bell, i.e. "unbound key"), so most macOS users would see this silently
      // fail. Ctrl+A / Ctrl+E (beginning-of-line / end-of-line) are readline/ZLE's
      // actual built-in emacs-keymap defaults, needing zero shell configuration —
      // this is also exactly what Terminal.app/iTerm2 send for Cmd+Left/Right.
      //
      // Full-screen TUIs (vim/less on the alternate screen, or any app that has
      // negotiated Kitty/modifyOtherKeys) DO understand the real Home/End
      // sequence — vim reads khome/kend from terminfo directly, and an enhanced-
      // protocol app (e.g. Claude Code's input editor, which already relies on a
      // literal End keypress — see the scroll-key block above) expects the actual
      // functional key, not Ctrl+A/E. So only the plain-prompt case gets the
      // Ctrl+A/E shim; everything else gets the real Home/End sequence.
      if (
        event.type === 'keydown' &&
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
        (this.opts.isMac ??
          (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac')))
      ) {
        event.preventDefault();
        event.stopPropagation();
        const home = event.key === 'ArrowLeft';
        const plainPrompt = boundTerm.buffer.active.type === 'normal' && !this.protocolActive();
        const seq = plainPrompt
          ? home
            ? '\x01'
            : '\x05'
          : boundTerm.modes.applicationCursorKeysMode
            ? home
              ? '\x1bOH'
              : '\x1bOF'
            : home
              ? '\x1b[H'
              : '\x1b[F';
        // Bypasses onData like the Shift+Enter/Win32 shims above — route into
        // capture first (routeCaptureData treats ESC-prefixed sequences and
        // Ctrl+A/E as non-marking, matching how a literal Home/End keypress —
        // or Ctrl+A/E typed directly — is already handled).
        this.routeCaptureData(seq);
        if (this.attachedProcessId) {
          Promise.resolve(this.bridge.write(this.attachedProcessId, seq)).catch((e: unknown) => {
            this.opts.onDiag?.(() => `[TERM-DIAG] cmd-arrow home/end write ignored: ${e}`);
          });
          this.emitKeyBroadcast(seq);
        }
        return false;
      }

      // macOS: Option+Left/Option+Right = move by word, at a plain shell prompt.
      // A TUI with an enhanced keyboard protocol active already gets this via the
      // Kitty/modifyOtherKeys encoder below (CSI 1;3D / CSI 1;3C) and interprets
      // it itself — this branch is deliberately gated off while a protocol is
      // active so that path is untouched. At a PLAIN prompt (no protocol), the
      // key falls through to xterm's own legacy default, which emits that same
      // CSI 1;3 form — but bash/zsh's default readline bindings don't recognize
      // it without extra .inputrc config. `ESC b` / `ESC f` (Meta+b / Meta+f) is
      // readline's actual built-in default for backward-word/forward-word (the
      // same convention Terminal.app/iTerm2 use), so send that instead.
      if (
        event.type === 'keydown' &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
        !this.protocolActive() &&
        (this.opts.isMac ??
          (typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac')))
      ) {
        event.preventDefault();
        event.stopPropagation();
        const seq = event.key === 'ArrowLeft' ? '\x1bb' : '\x1bf';
        this.routeCaptureData(seq);
        if (this.attachedProcessId) {
          Promise.resolve(this.bridge.write(this.attachedProcessId, seq)).catch((e: unknown) => {
            this.opts.onDiag?.(() => `[TERM-DIAG] option-arrow word-nav write ignored: ${e}`);
          });
          this.emitKeyBroadcast(seq);
        }
        return false;
      }

      // Ctrl+Backspace / Ctrl+Delete word-delete, at a plain POSIX/readline shell
      // prompt (bash, zsh, Git Bash, WSL). A VT-byte shell can't distinguish
      // Ctrl+Backspace from a literal Ctrl+H (both are 0x08) — a documented ConPTY/
      // terminal limitation — so without this it just backspaces one character.
      // Win32-Input-Mode (PowerShell/cmd) and the Kitty protocol (TUIs) already
      // relay these chords with full modifier fidelity to shells that read them
      // natively, so decideWordDeleteShim only returns non-null for the shells
      // that can't use either path.
      if (event.type === 'keydown') {
        const shimSeq = decideWordDeleteShim(
          event.key,
          { ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, metaKey: event.metaKey },
          boundTerm.buffer.active.type === 'normal',
          this.protocolActive(),
          this.opts.shellType?.(),
        );
        if (shimSeq !== null) {
          event.preventDefault();
          event.stopPropagation();
          // Win32-Input-Mode stays active for the whole Windows session regardless
          // of shellType (ConPTY announces it once, session-wide) — without this
          // claim, the matching keyup would fall through to that encoder below and
          // leak a stray Kd=0 release record to a shell that never asked for one.
          this.uiClaimedKeydownKeys.add(event.key);
          this.routeCaptureData(shimSeq);
          if (this.attachedProcessId) {
            Promise.resolve(this.bridge.write(this.attachedProcessId, shimSeq)).catch((e: unknown) => {
              this.opts.onDiag?.(() => `[TERM-DIAG] word-delete shim write ignored: ${e}`);
            });
            this.emitKeyBroadcast(shimSeq);
          }
          return false;
        }
      }

      // Enhanced keyboard protocols: encode the key ourselves when an app has
      // enabled Kitty/modifyOtherKeys and suppress xterm's legacy emission.
      // encodeKey returns null for plain text / IME / unhandled keys -> xterm path.
      if (this.enhancedKbEnabled()) {
        const seq = encodeKey(event, this.kbState.snapshot());
        if (seq !== null) {
          event.preventDefault();
          event.stopPropagation();
          if (this.attachedProcessId) {
            Promise.resolve(this.bridge.write(this.attachedProcessId, seq)).catch((e: unknown) => {
              this.opts.onDiag?.(() => `[TERM-DIAG] kb write ignored: ${e}`);
            });
            this.emitKeyBroadcast(seq);
          }
          return false;
        }
      }

      // Win32-Input-Mode: ConPTY offers this for every Windows session (not just
      // TUIs), so once active it becomes the default encoding for this pane.
      // Internal workflow review (docs/review/052) caught a real regression here:
      // gating on win32InputModeActive() alone is not enough. Kitty's encodeKey
      // deliberately returns null (not "encode nothing", but "defer to legacy")
      // for bare/unmodified letters, digits, Enter/Tab/Backspace, and functional
      // keys even while Kitty is active — the block above only wins when it
      // returns a real sequence. Without the explicit !this.protocolActive()
      // check, this block would hijack every one of those "deferred to legacy"
      // keys into a Win32-Input-Mode record instead, breaking basic typing for
      // any Windows console app that pushes ANY Kitty flag. Verified live via a
      // reproduction test before this fix landed (handled=false, a bare 'a'
      // encoded as a Win32 record) and after (handled=true, true legacy
      // passthrough, matching the Shift+Enter shim's established pattern).
      if (this.win32InputModeActive() && !this.protocolActive()) {
        const seq = encodeWin32Key(event, true);
        if (seq !== null) {
          event.preventDefault();
          event.stopPropagation();
          // Review 046/047: this write bypasses onData, the only other path that
          // feeds command-suggest capture — route BEFORE the write reaches the
          // PTY, same ordering rule as the existing onData path and the
          // Shift+Enter LF-shim.
          const captureSentinel = this.win32CaptureSentinel(event);
          if (captureSentinel !== null) this.routeCaptureData(captureSentinel);
          if (this.attachedProcessId) {
            Promise.resolve(this.bridge.write(this.attachedProcessId, seq)).catch((e: unknown) => {
              this.opts.onDiag?.(() => `[TERM-DIAG] win32 kb write ignored: ${e}`);
            });
            this.emitKeyBroadcast(seq);
          }
          return false;
        }
      }

      return true;
    });

    // File-path links (backlog 003). Registered per-mount (like the onData/onResize
    // subs above) so the CURRENT engine owns the provider — its `this.opts.openPath`
    // reflects the live host callbacks/processId, and it's disposed on unmount and
    // re-registered on remount. (The cached Terminal would otherwise keep a provider
    // bound to a stale engine instance after a tab switch.)
    const pathLinkDisposable = boundTerm.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        // Wrapped-line aware: a long path that soft-wraps continues on further
        // buffer rows (isWrapped), so stitch the full logical line before
        // matching — a single row would only ever see the path's first fragment.
        // `cols` is what lets the stitch also join a HARD wrap (the app's own newline plus a
        // hanging indent), which needs to know whether the row it is leaving was full.
        const info = collectWrappedLine(
          boundTerm.buffer.active, bufferLineNumber - 1, boundTerm.cols,
        );
        if (!info) { callback(undefined); return; }
        const matches = findPathLinks(info.text);
        if (matches.length === 0) { callback(undefined); return; }
        callback(matches.map((mt) => ({
          // Map string offsets back to 1-based buffer coords; the range may span
          // several rows (end is inclusive of the last cell).
          range: wrappedBufferRange(info, boundTerm.buffer.active, mt.start, mt.end),
          text: mt.path,
          activate: (event) => {
            // Require the modifier (Ctrl on Win/Linux, Cmd on macOS); a plain click
            // only selects text. Custom link providers fire on plain click otherwise.
            // Pass the click coords so the host can anchor a multi-candidate picker.
            if (this.hasOpenModifier(event)) {
              this.opts.openPath?.(mt.path, mt.line, mt.col, event.clientX, event.clientY);
            }
          },
        })));
      },
    });

    this.disposables.push(
      () => dataDisposable.dispose(),
      () => resizeDisposable.dispose(),
      () => titleDisposable.dispose(),
      () => writeParsedDisposable.dispose(),
      () => scrollDisposable.dispose(),
      () => kittyRenderDisposable?.dispose(),
      scrollbarArrowsDispose,
      () => searchResultsDisposable.dispose(),
      () => selectionDisposable.dispose(),
      () => pathLinkDisposable.dispose(),
    );

    // --- Refresh the cache entry with current term/fit + new local disposables.
    // Preserve WebGL + Task-4 fields from any existing entry (source 520-533).
    const existingCache = terminalCache.get(this.cacheKey);
    // delete-then-set moves this key to the END of the Map's insertion order —
    // that order IS the LRU order enforceCacheCap() evicts from.
    terminalCache.delete(this.cacheKey);
    terminalCache.set(this.cacheKey, {
      // Spread the existing entry FIRST so any field TerminalCacheEntry declares
      // that isn't explicitly re-listed below survives this rebuild by default.
      // Without this, agentColorLocked/lastSnapshot/lastDataAt/lastInputAt were
      // silently dropped on every remount (never listed here even though the
      // type declares them) — see terminal-cache-drops-fields-on-mount. Explicit
      // keys AFTER the spread still win where this rebuild must overwrite/reset
      // a field (terminal, fitAddon, disposables, kbState, win32State, ...).
      ...existingCache,
      terminal: term,
      processId: existingCache?.processId,
      fitAddon: fit,
      searchAddon: search,
      webglAddon: existingCache?.webglAddon ?? null,
      useWebGL: existingCache?.useWebGL ?? false,
      hydrating: existingCache?.hydrating ?? false,
      pendingOutput: existingCache?.pendingOutput ?? [],
      pendingOutputBytes: existingCache?.pendingOutputBytes ?? 0,
      lastHydratedProcessId: existingCache?.lastHydratedProcessId,
      // The last size actually dispatched to the backend MUST survive the entry
      // swap: it is the dedup key for the mount-end backend-size reconcile below
      // (and for hydrate's :1962 sync). Dropping it made every remount look like
      // "never sent", which would fire a redundant ConPTY resize on every tab
      // switch — exactly the repaint storm 035 warns about.
      lastSentSize: existingCache?.lastSentSize,
      disposables: this.disposables,
      // Explicit AFTER the `...existingCache` spread at :1758 on purpose: the
      // spread would otherwise carry the PREVIOUS mount's already-run array
      // forward, and relocateTo's R4 — which disposes off the ENTRY's reference,
      // not the engine's — would then dispose the wrong one (design 012 §5.5
      // site 6). What is stored is the ARRAY REFERENCE; the container wiring
      // below mutates it. Do not "fix" this by copying the array.
      containerDisposables: this.containerDisposables,
      dataDisposable: existingCache?.dataDisposable,
      exitDisposable: existingCache?.exitDisposable,
      hydrationGeneration: existingCache?.hydrationGeneration ?? 0,
      // Carry the coalesce buffer/timer across the entry swap so a remount mid-output
      // doesn't strand buffered live chunks (the timer re-gets the entry by key).
      liveWriteBuf: existingCache?.liveWriteBuf,
      liveWriteTimer: existingCache?.liveWriteTimer,
      liveWriteFirstAt: existingCache?.liveWriteFirstAt,
      // Backlog 011: mark survives the entry swap (live capture owns it now).
      captureMark: existingCache?.captureMark ?? null,
      promptGate: existingCache?.promptGate ?? null,
      lastPromptMarkKind: existingCache?.lastPromptMarkKind,
      // Enhanced keyboard protocol state — see the adoption comment at the top
      // of mount(). Writing `this.kbState`/`this.win32State` back here (rather
      // than existingCache's) is correct in both cases: if we adopted the cached
      // instance above, this is a no-op re-write of the same object; if this is
      // a genuinely fresh terminal, it seeds the cache with the fresh instance.
      getBroadcastOptions: () => ({
        shellType: this.opts.shellType?.(), enhancedKeyboard: this.enhancedKbEnabled(),
        macOptionIsMeta: this.opts.macOptionIsMeta ?? false,
        isMac: this.opts.isMac ?? /Mac/.test(globalThis.navigator?.platform ?? ''),
        isWindows: this.isWindowsPlatform(),
      }),
      disarmBroadcastPrompt: () => {
        this.setPromptGate(this.promptOscSeen, false);
        this.sawInputWhileDisarmed = false;
        this.capture?.cancel();
        this.emitInputLine('');
      },
      broadcastAvailable: !!inputSubscription,
      broadcastWrite: true,
      broadcastRawWrite: this.bridge.write.bind(this.bridge),
      kbState: this.kbState,
      win32State: this.win32State,
      // Backlog 003: the cache-lifetime protocol handler disposers, created once
      // at Terminal creation — never re-created on remount, so carry the same
      // array reference forward every time this entry gets replaced.
      protocolDisposables: existingCache?.protocolDisposables,
      // ED3 resize-wipe repair: carried forward like hydrationGeneration — a plain
      // reattach must not reset an in-progress repair's generation out from under
      // it. The actual "was this repair invalidated" guarantee comes from
      // unmount() cancelling ed3RepairTimer, not from this number changing here.
      convergenceResizeAt: existingCache?.convergenceResizeAt,
      edRepairGeneration: existingCache?.edRepairGeneration ?? 0,
    });
    enforceCacheCap();

    // design 012 §5.8: one definition of "everything bound to the container",
    // shared with relocateTo(). mount() always wires pane chrome — that preserves
    // today's behaviour byte-for-byte.
    this.wireContainerLocals(container, boundTerm, fit, { paneChrome: true });

    // Focus the terminal (source 589). Gated by autoFocus (default true) so grid
    // panes that aren't selected don't steal focus from each other on mount.
    // Click-to-focus (above) is unaffected.
    if (this.opts.autoFocus !== false) {
      boundTerm.focus();
    }

    // rAF settle-fit after DOM updates (source 592-596). A cached mount
    // that is still hidden settles on activation instead.
    if (!this.opts.mirror && typeof requestAnimationFrame === 'function') {
      const reattached = !!cached?.terminal.element;
      const rafId = requestAnimationFrame(() => {
        try {
          if (this.container && (!reattached || this.geometryEligible())) fit?.fit();
        } catch (e) {
          console.warn('terminal-core/engine: rAF settle-fit failed:', e);
        }
      });
      this.disposables.push(() => cancelAnimationFrame(rafId));
    }

    // Reconcile the BACKEND size with the size xterm already adopted on REATTACH.
    //
    // The reattach fit (:655) runs BEFORE the onResize listener above is wired
    // (:895) — the previous mount's was disposed at :648 — so its resize event is
    // ORPHANED and scheduleBackendResize() never runs. That is the pane-collapse
    // reflow bug: the survivor's xterm is correct but the PTY keeps the old width,
    // so the shell wraps output to stale dims. No later fit can recover it
    // (FitAddon.fit() no-ops once xterm already matches), and a same-pid attach()
    // can't either (hydrate() early-returns at :1885).
    //
    // Scoped to the REATTACH path on purpose: the CREATE path's backend sizing is
    // deliberately owned by hydrate(), not by any fit here — see :768-771
    // ("backend resize is DEFERRED to attach()"). hydrate() cannot early-return on
    // the create path because the fresh cache entry stored above (:799) omits
    // lastHydratedProcessId, so its early-return check (:1885) never matches and
    // hydrate() always runs its own resize logic there. The create path therefore
    // has no orphaned event to reconcile; only reattach's fit runs before any
    // listener is wired.
    //
    // Deliver the size that fit ALREADY computed — no second fit — through the
    // existing 120ms debounce. Deduped against lastSentSize (carried across the
    // entry swap above), so an unchanged-size remount (a plain tab switch) sends
    // nothing. The !resizeInFlight && !pendingResize guard is copied verbatim from
    // hydrate()'s (:2005), where it prevents a genuine Task-4 fix D double-send
    // race because that `this` is the SAME engine instance that set those fields
    // earlier in its own lifecycle. Here, mount() runs on a freshly constructed
    // per-React-mount engine, so both fields (:487, :492) are still their initial
    // false — the guard is vacuous at this call site. Kept anyway: harmless, and
    // correct insurance if this logic is ever moved somewhere the fields could
    // already be set.
    //
    // Ordering-safe: mount() runs before attach(), but flushBackendResize() reads
    // attachedProcessId at call time (:2166) and the debounce fires after attach().
    // `reattachFitThrew` is included for the same reason (review 126): a fit that
    // mutated xterm and then threw leaves exactly the orphaned-event state above,
    // and no later fit re-emits it because xterm already matches. The lastSentSize
    // dedup below makes this free when the fit failed before mutating anything —
    // the size is unchanged, so nothing is sent.
    if ((didReattachFit || reattachFitThrew) && !this.opts.mirror
        && boundTerm.cols > 0 && boundTerm.rows > 0
        && !this.resizeInFlight && !this.pendingResize) {
      const sent = terminalCache.get(this.cacheKey)?.lastSentSize;
      if (!sent || sent.cols !== boundTerm.cols || sent.rows !== boundTerm.rows) {
        this.scheduleBackendResize(boundTerm.cols, boundTerm.rows);
      }
    }

    // Start the idle dimension heal watchdog (non-mirror only; idempotent).
    this.startHealWatchdog();

    // The engine is fully wired: `this.term` is assigned, listeners and the
    // observer are attached, and `engine.terminal` is safe to read (review 126).
    return true;
  }

  // ---------------------------------------------------------------------------
  // attach — spec §17 R1 (the keystone correctness task).
  //
  // Wires CACHE-LIFETIME output delivery (bridge.onData/onExit) and runs snapshot
  // hydration. The subscriptions are stored on the cache ENTRY (entry.dataDisposable
  // / entry.exitDisposable), NOT in the engine's local `disposables` array, so they
  // survive unmount() and are torn down ONLY by cleanupTerminalCache()/dispose().
  // This reproduces the legacy single module-level pty:data listener that delivered
  // output to every cached terminal regardless of React lifecycle — so inactive but
  // still-mounted background tabs keep receiving output.
  //
  // Ports TerminalDisplay.tsx:36-63 (live write/exit) + 646-740 (hydration).
  // ---------------------------------------------------------------------------
  attach(processId: string): void {
    // Backlog 011: a different backend process means a fresh prompt — a mark
    // from the previous shell must never leak into the new one's capture. After
    // a remount `attachedProcessId` is null, so fall back to the cache entry's
    // recorded pid (mount() restores the cached mark before attach() runs).
    const suggestCacheEntry = terminalCache.get(this.cacheKey);
    const prevProcessId = this.attachedProcessId ?? suggestCacheEntry?.processId;
    if (prevProcessId && prevProcessId !== processId) {
      this.capture?.cancel();
      if (suggestCacheEntry) {
        suggestCacheEntry.captureMark = null;
        // Plan 073 (F22) / Plan 074: reset Kitty & Sixel state whenever attach() targets a new processId.
        suggestCacheEntry.kittyGraphics?.reset();
        suggestCacheEntry.sixelGraphics?.reset();
      }
      this.suggestState = 'closed';
      this.lastEmittedInput = '';
      this.suppressUntilSubmit = false; // new shell -> fresh prompt, capture may resume
      // New shell: its own prompt hook re-proves itself (fresh gate state).
      this.setPromptGate(false, false);
      this.sawInputWhileDisarmed = false;
      this.lastPromptMarkKind = 'local';
      if (suggestCacheEntry) suggestCacheEntry.lastPromptMarkKind = 'local';
      this.notifyPromptMark();
      // Review 046/047: a new processId is a new PTY session with its own
      // independent protocol handshake — carrying over the old session's
      // Kitty/Win32-Input-Mode state would be wrong (stale flags, or a
      // Win32-Input-Mode flag the new session hasn't actually reasserted yet).
      // Safe now that mount() persists this state across remounts (Task 3):
      // without this reset, that persistence would leak state across processes.
      this.kbState.reset();
      if (this.isWindowsPlatform()) this.win32State.disable();
    }
    const entry = terminalCache.get(this.cacheKey);
    if (!entry) {
      // attach() before mount() — nothing to deliver into. Record the id so a
      // later mount path / input routing can still target the backend.
      this.attachedProcessId = processId;
      return;
    }

    // --- Idempotency (R1 #4) ----------------------------------------------------
    // If we're already fully wired to THIS processId (subscribed + hydrated), and
    // attach() is called again, it's a no-op: don't re-subscribe, don't re-hydrate.
    const alreadySubscribed = entry.dataDisposable != null;
    if (
      alreadySubscribed &&
      this.attachedProcessId === processId &&
      entry.lastHydratedProcessId === processId
    ) {
      return;
    }

    // In-flight no-op: a fresh hydration to THIS SAME processId is already running
    // (hydrating === true and we're already targeting it). Re-running would fire a
    // redundant pre-hydration resize + getSnapshot whose result is thrown away by
    // the generation-guard. The common trigger is the wrapper's [terminalId] and
    // [processId] effects both calling attach(processId) on first mount. Skip it.
    // Guarded by attachedProcessId === processId so a re-target (different pid)
    // still falls through to dispose+resubscribe+rehydrate, and the legitimate
    // first attach (attachedProcessId undefined) is never skipped.
    if (this.attachedProcessId === processId && entry.hydrating) {
      return;
    }

    // If the processId changed since the prior attach (detach / re-target), dispose
    // the previous cache-lifetime subscriptions before re-subscribing, and clear the
    // hydration marker so we re-hydrate against the new process.
    if (alreadySubscribed && entry.processId !== processId) {
      this.selectionModeOn = false;
      this.savedMouseMode = 'none';
      entry.kittyGraphics?.reset();
      entry.sixelGraphics?.reset();
      try {
        entry.dataDisposable?.dispose();
      } catch (e) {
        console.warn('terminal-core/engine: Error disposing prior data sub:', e);
      }
      try {
        entry.exitDisposable?.dispose();
      } catch (e) {
        console.warn('terminal-core/engine: Error disposing prior exit sub:', e);
      }
      entry.dataDisposable = undefined;
      entry.exitDisposable = undefined;
      entry.lastHydratedProcessId = undefined;
    }

    this.attachedProcessId = processId;
    entry.processId = processId;

    // --- Subscribe BEFORE hydrating (R1 #5) ------------------------------------
    // Set hydrating=true FIRST (synchronously) so any chunk that arrives the instant
    // we subscribe — or mid-hydration — buffers into pendingOutput instead of racing
    // the snapshot. Only subscribe if not already subscribed (idempotent re-attach to
    // the SAME processId after a re-hydrate path won't double-subscribe).
    const needsSubscribe = entry.dataDisposable == null;
    if (needsSubscribe) {
      entry.hydrating = true;

      // R1 #2/#3/#7: re-`get` the entry AT CALL TIME — the mount-reuse path replaces
      // the entry OBJECT, so a captured reference would write to a stale terminal.
      const dataDisposable = this.bridge.onData(processId, (data) => {
        const current = terminalCache.get(this.cacheKey);
        if (!current) return;
        // Stamp the arrival time so mirror-mode resync() can wait for output to
        // settle before reconciling (entry-level, so it's correct even though
        // this subscription out-lives the engine that created it — R1).
        current.lastDataAt = Date.now();
        // Diagnostics (source TerminalDisplay.tsx:41): raw incoming bytes, capped.
        this.opts.onDiag?.(
          () => `[TERM-OUT] (${data.length}b) ${JSON.stringify(data.slice(0, 1500))}`,
        );
        if (current.hydrating) {
          current.pendingOutput.push(data);
          current.pendingOutputBytes += data.length;
          // Tail-keep cap — O(1) per chunk via the running total.
          while (
            current.pendingOutputBytes > HYDRATION_BUFFER_CAP_BYTES &&
            current.pendingOutput.length > 1
          ) {
            current.pendingOutputBytes -= current.pendingOutput.shift()!.length;
          }
        } else {
          // Debounce-coalesce: buffer and (re)arm a short idle timer so a whole redraw
          // burst — including a trailing cursor-reposition frame — flushes as ONE write
          // (no intermediate cursor flash). Capped at LIVE_WRITE_MAX_MS from the first
          // buffered chunk so a continuous stream never stalls. See flushLiveWrites.
          current.liveWriteBuf = (current.liveWriteBuf ?? '') + data;
          const now = Date.now();
          if (current.liveWriteFirstAt == null) current.liveWriteFirstAt = now;
          if (current.liveWriteTimer != null) clearTimeout(current.liveWriteTimer);
          const echoing = current.echoInputAt != null && now - current.echoInputAt < ECHO_WINDOW_MS;
          const delay = Math.max(
            0,
            Math.min(
              echoing ? ECHO_IDLE_MS : LIVE_WRITE_IDLE_MS,
              LIVE_WRITE_MAX_MS - (now - current.liveWriteFirstAt),
            ),
          );
          current.liveWriteTimer = setTimeout(() => this.flushLiveWrites(), delay);
        }
      });

      // R1 #3: exit banner exactly once (each engine subscribes once).
      const exitDisposable = this.bridge.onExit(processId, (code) => {
        const current = terminalCache.get(this.cacheKey);
        if (!current) return;
        // Flush any buffered live output FIRST so the exit banner lands after it.
        this.flushLiveWrites();
        current.terminal.write(`\r\n[Process exited with code ${code}]\r\n`);
      });

      entry.dataDisposable = dataDisposable;
      entry.exitDisposable = exitDisposable;
    } else {
      // Re-attaching to the same processId where subscriptions survived but we still
      // need to (re)hydrate: ensure the buffer gate is up before hydration runs.
      entry.hydrating = true;
    }

    // --- Hydration (R1 #6) — port TerminalDisplay.tsx:646-740 -------------------
    void this.hydrate(processId);
  }

  // Snapshot hydration coroutine. Kept hydrating=true through its awaits so live
  // chunks buffer; drops/drains pendingOutput at the very end. Guards against a
  // re-attach mid-hydration via a per-call `cancelled` flag (mirrors source 660/684)
  // PLUS the `entry.hydrating` gate. Always re-`get`s the entry at the synchronous
  // commit points so the mount-reuse swap can't strand writes on a stale terminal.
  private async hydrate(processId: string): Promise<void> {
    const startEntry = terminalCache.get(this.cacheKey);
    if (!startEntry) return;

    // R1 #6 guard: already hydrated for this processId → skip (clear the gate we set).
    if (startEntry.lastHydratedProcessId === processId) {
      startEntry.hydrating = false;
      return;
    }

    // Bump the ENTRY's generation: any in-flight run (from this engine or a
    // previous instance on the same cacheKey) is now cancelled. Note: "cancelled"
    // means the stale run will skip its COMMIT — side effects it already fired
    // (e.g. its pre-hydration bridge.resize) are not rolled back.
    const myGeneration = startEntry.hydrationGeneration + 1;
    startEntry.hydrationGeneration = myGeneration;
    // Re-get at call time: the mount-refresh path swaps the entry OBJECT (carrying
    // hydrationGeneration forward), and the delete-and-recreate path resets it to 0
    // — either way a stale run's myGeneration no longer matches, which is exactly
    // the cancellation we want.
    const cancelled = () =>
      (terminalCache.get(this.cacheKey)?.hydrationGeneration ?? -1) !== myGeneration;

    const terminal = startEntry.terminal;
    const cols = terminal.cols;
    const rows = terminal.rows;

    try {
      // Pre-align the backend's authoritative screen to our viewport BEFORE
      // snapshotting (REQUIRED — source 668-676). Ignore errors like the source.
      // Mirror mode MUST NOT resize the shared PTY (another client owns it); it
      // adopts the backend's size from the snapshot response below instead.
      if (!this.opts.mirror && cols > 0 && rows > 0) {
        this.resizeInFlight = true;
        try {
          await this.bridge.resize(processId, cols, rows);
          const e = terminalCache.get(this.cacheKey);
          if (e) e.lastSentSize = { cols, rows };
          // design 012 §6.2 / H2: the ONE direct sender that bypasses
          // scheduleBackendResize. A relocation landing while this hydration was
          // still awaiting must not SIGWINCH a ratatui PTY with no repair armed.
          this.stampConvergenceIfArmed();
        } catch (e) {
          console.warn(
            `terminal-core/engine: pre-hydration resize failed for ${this.cacheKey}:`,
            e,
          );
        } finally {
          this.resizeInFlight = false;
        }
        // Size-aware: drop the pending debounced resize ONLY if it's a redundant
        // duplicate of what we just sent; if a refit scheduled a DIFFERENT size
        // during the await, flush THAT instead of discarding it (root-cause fix B).
        this.reconcilePendingBackendResize(cols, rows);
      }

      let snapshot = '';
      let snapCols = 0;
      let snapRows = 0;
      // A restore's replay (previous-session scrollback only), and where its cursor must end up.
      let prefixOnly = false;
      let anchorRow: number | undefined;
      if (typeof this.bridge.getSnapshot === 'function') {
        const result = await this.bridge.getSnapshot(processId, cols, rows);
        snapshot = result?.snapshot || '';
        snapCols = result?.cols ?? 0;
        snapRows = result?.rows ?? 0;
        prefixOnly = result?.prefixOnly === true;
        anchorRow = typeof result?.anchorRow === 'number' ? result.anchorRow : undefined;
      }

      if (cancelled()) {
        return;
      }

      // SYNCHRONOUS commit (no awaits) so no live chunk interleaves. Re-`get` the
      // entry — the mount-reuse path may have swapped the entry object.
      const entry = terminalCache.get(this.cacheKey);
      if (!entry) return;
      const term = entry.terminal;

      if (snapshot) {
        // Mirror mode: size the xterm to the backend's reported dimensions so the
        // snapshot — and the live output that follows, which is laid out for that
        // same geometry — renders with the exact column/row alignment the backend
        // intended (no wrapping or cut-off from a size mismatch).
        if (
          this.opts.mirror &&
          snapCols > 0 &&
          snapRows > 0 &&
          (term.cols !== snapCols || term.rows !== snapRows)
        ) {
          term.resize(snapCols, snapRows);
        }
        // Authoritative cumulative screen — replace any pre-hydration paint and DROP
        // buffered chunks (already reflected in the snapshot); re-applying would dupe.
        // "Already reflected" is true for screen CONTENT only: one-shot protocol
        // handshakes are mode side-effects a snapshot never reproduces, and these
        // dropped bytes never transit the xterm parser, so the CSI handler can't
        // see them. ConPTY sends ?9001h (Win32-Input-Mode) exactly once, as the
        // FIRST chunk of every Windows session — it reliably lands in this dropped
        // window, and losing it sticks the whole session on legacy encoding (live
        // bug: every fresh Windows tab lost the handshake). Apply it before the drop.
        // (A prefix-only snapshot keeps its buffered bytes and writes them below, through the
        // parser, so its handler sees the handshake itself.)
        if (!prefixOnly && this.isWindowsPlatform()) {
          const verdict = scanWin32ModeSequences(entry.pendingOutput.join(''));
          if (verdict === 'enable') this.win32State.enable();
          else if (verdict === 'disable') this.win32State.disable();
        }
        term.reset();
        entry.kittyGraphics?.reset();
        entry.sixelGraphics?.reset();
        // A restore's replay is placed so the cursor ends on the row ConPTY thinks the prompt is
        // on (`anchorRow`); without one it is written as it comes, as before.
        this.writeHydratedScreen(
          term,
          prefixOnly && anchorRow !== undefined ? wrapRestoreReplay(snapshot, anchorRow, term.rows) : snapshot,
        );
        const pendingText = prefixOnly ? entry.pendingOutput.join('') : '';
        entry.pendingOutput = [];
        entry.pendingOutputBytes = 0;
        // A prefix-only snapshot is NOT the screen, so what the shell printed while we were
        // hydrating (its first prompt, ConPTY's startup positioning) is not reflected in it:
        // write it after the replay, in order, instead of dropping it as a snapshot would.
        // Not handled: the hydration buffer is tail-capped (HYDRATION_BUFFER_CAP_BYTES). A screen
        // snapshot covers whatever the cap evicted; a prefix-only one does not, so if the shell
        // printed more than the cap before this point only the tail survives. That takes millions
        // of characters inside one snapshot round trip, so it is left unrepaired rather than
        // guessed at; a repair would need an authoritative resync that this path does not have.
        if (pendingText) {
          if (entry.kittyGraphics) entry.kittyGraphics.processOutput(pendingText, term);
          else term.write(pendingText);
        }
        // Record what we painted so mirror resync() can diff against it.
        entry.lastSnapshot = snapshot;
        // Zoom-to-fit the freshly-sized grid into the pane.
        this.applyMirrorFit();
      } else {
        // Empty snapshot (brand-new terminal w/ no captured output): do NOT reset —
        // that would blank live output — keep what's painted and FLUSH the buffer.
        const pendingText = entry.pendingOutput.join('');
        entry.pendingOutput = [];
        entry.pendingOutputBytes = 0;
        if (pendingText) {
          if (entry.kittyGraphics) entry.kittyGraphics.processOutput(pendingText, term);
          else term.write(pendingText);
        }
      }
      entry.lastHydratedProcessId = processId;
      // A refit during the getSnapshot await may have changed our size after the
      // pre-hydration resize; if so, push the CURRENT size (deduped against
      // lastSentSize so an unchanged size never triggers a redundant ConPTY repaint).
      // Guard: skip when a resize is already in-flight or pending — the flush from
      // reconcilePendingBackendResize already covers this case and stamping
      // lastSentSize happens async in .then(), so a missing stamp here would otherwise
      // trigger a duplicate resize (the double-send race, Task 4 fix D).
      if (!this.opts.mirror && term.cols > 0 && term.rows > 0 && !this.resizeInFlight && !this.pendingResize) {
        const sent = entry.lastSentSize;
        if (!sent || sent.cols !== term.cols || sent.rows !== term.rows) {
          this.scheduleBackendResize(term.cols, term.rows);
        }
      }
    } catch (error) {
      // Snapshot failed → degrade to plain-text history replay (source 708-729).
      // hydrating is still true here, so live chunks keep buffering and are flushed
      // (appended) afterwards.
      console.warn(
        `terminal-core/engine: Snapshot hydration failed for ${this.cacheKey}, falling back to history replay:`,
        error,
      );
      let historyText = '';
      try {
        if (typeof this.bridge.getHistory === 'function') {
          const history = await this.bridge.getHistory(processId, 1000, 0);
          historyText = history.raw;
        }
      } catch (fallbackError) {
        console.warn(
          `terminal-core/engine: History fallback also failed for ${this.cacheKey}:`,
          fallbackError,
        );
      }

      if (cancelled()) {
        return;
      }

      const entry = terminalCache.get(this.cacheKey);
      if (!entry) return;
      const term = entry.terminal;

      if (historyText) {
        term.reset();
        entry.kittyGraphics?.reset();
        entry.sixelGraphics?.reset();
        this.writeHydratedScreen(term, historyText);
      }
      const pendingText = entry.pendingOutput.join('');
      entry.pendingOutput = [];
      entry.pendingOutputBytes = 0;
      // Mirror source 727-729: only append pending that isn't already a suffix of raw.
      if (pendingText && !historyText.endsWith(pendingText)) {
        if (entry.kittyGraphics) entry.kittyGraphics.processOutput(pendingText, term);
        else term.write(pendingText);
      }
      entry.lastHydratedProcessId = processId;
    } finally {
      // Lower the gate only if this run is still the current one — a newer attach()
      // owns the gate now and will lower it itself.
      if (!cancelled()) {
        const entry = terminalCache.get(this.cacheKey);
        if (entry) {
          entry.hydrating = false;
        }
        // Anchor the first ended-program span HERE: hydration has just replayed
        // the backend's SNAPSHOT (a rendered screen — OSC sequences are consumed
        // by the backend's parser and are NOT in it), so the prompt already on
        // screen never reached our OSC handler. Without an anchor, a program
        // launched from that prompt is detected with no span to attach to and its
        // output is never marked. Everything below this line is new output, which
        // is the best boundary available when no prompt was observed.
        this.endedRegions?.openSpanHere();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // lifecycle
  // ---------------------------------------------------------------------------
  setActive(active: boolean): void {
    this.paneActive = active;
    // Deactivation: cancel any armed fit so it can't resize a now-hidden pane
    // (e.g. an activation fit scheduled 50ms before a quick tab switch away).
    //
    // THE ONE CANCEL the FT rule permits (design 012 §5.3 / D10), and only while
    // the surface is NOT displayed elsewhere: hiding the TAB must never kill the
    // settle fit a canvas display armed. A tab hide is not a move — nothing is
    // racing to replace this timer — which is exactly why setSurfaceDisplayed
    // (always part of a move) must NOT mirror it.
    if (!active) {
      if (!this.surfaceDisplayed && this.fitTimer) {
        clearTimeout(this.fitTimer);
        this.fitTimer = null;
      }
      return;
    }
    // Re-fit on activation with a 50ms settle (source 228-240 / R7). Unconditional
    // even when surfaceDisplayed already made us eligible: that asymmetry with
    // setSurfaceDisplayed(true) is DELIBERATE (design 012 §7.2). This is shipped
    // tab-switch behaviour exercised on every activation; narrowing it to save one
    // no-op FitAddon.fit() would change a hot, well-tested path for no benefit.
    // Do not "fix" it.
    this.armActivationFit();
  }

  /**
   * xterm parses `write` asynchronously.  A freshly mounted terminal can otherwise
   * finish hydration with the backend screen in its write queue but no render pass
   * requested for the newly attached canvas (most visibly after a renderer reload
   * or GPU surface recreation).  Refresh only after the parser has committed the
   * screen, so the first visible frame is the authoritative snapshot/history.
   */
  private writeHydratedScreen(term: Terminal, screen: string): void {
    term.write(screen, () => {
      try {
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch (error) {
        // A terminal can be disposed while its queued write is being parsed. The
        // screen contents are still valid; simply leave its next mount to redraw.
        console.debug('terminal-core/engine: hydration repaint skipped', error);
      }
    });
  }

  /**
   * Arm the 50ms settle fit and the deferred-resize flush that follows it —
   * the body of the old setActive(true) branch, MINUS its `active` test, so it
   * can also be driven by setSurfaceDisplayed (design 012 §7.2).
   */
  private armActivationFit(): void {
    if (!this.fitAddon) return;
    if (this.fitTimer) clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => {
      this.fitTimer = null;
      try {
        this.fitAddon?.fit();
      } catch (error) {
        console.warn('terminal-core/engine: Failed to fit terminal on activation:', error);
      }
      // Deliver geometry deferred while hidden (parked pending, or a stale
      // backend size the no-op fit above didn't correct). MUST run after fit().
      this.flushDeferredResizeOnActivation();
    }, 50);
  }

  /**
   * Host tells the engine its surface is (or is no longer) displayed somewhere
   * other than its pane — a Canvas Mode node (design 012 D15).
   *
   * Public because design/010 and design/013 need the concept, but in THIS design
   * `relocateTo` is its only caller: the transition lives inside the operation so
   * that every abort path can restore it from the R0 snapshot (§5.4).
   *
   * It NEVER touches focus, and it never leaves the engine with NO pending fit —
   * in either direction (the FT rule, design 012 §5.3 / D10 / §7.2 rows 4/4a). On
   * the return trip R3 lowers eligibility BEFORE R6 moves the element and BEFORE
   * R7 re-arms the observer, whose initial callback is gated on geometryEligible()
   * — so on a BACKGROUND pane nothing in `relocateTo` would otherwise measure the
   * pane, and this method owns the only fit that will.
   */
  setSurfaceDisplayed(displayed: boolean): void {
    const wasEligible = this.geometryEligible();
    this.surfaceDisplayed = displayed;
    // A false->true ELIGIBILITY transition arms the settle fit — identical
    // semantics to setActive(true), minus focus. Already eligible => record and
    // return; a second settle fit is churn.
    if (displayed && !wasEligible) {
      this.armActivationFit();
      return;
    }
    // §7.2 row 4a — the return leg onto a BACKGROUND pane (external review 103
    // finding 1). Eligibility is now false, so R7's observer callback is skipped
    // and no other geometry path in relocateTo will run: this arm is the whole
    // repair. Rev 6 recorded and returned here, on the strength of §7.3's claim
    // that "the surviving fitTimer" fills the gap. That claim only holds if the
    // canvas visit was SHORTER THAN 50ms — the outbound timer nulls itself when it
    // fires, so after any real visit there is nothing left to survive, and xterm
    // stayed at the canvas node's grid until the tab was next activated.
    //
    // armActivationFit() clears-and-replaces rather than dropping, so the FT rule
    // still holds as stated: the fit is preserved, rescheduled to fire 50ms from
    // HERE — i.e. after R6's synchronous move, so it measures the pane, which is
    // strictly better than a timer armed before the outbound leg.
    //
    // This does NOT breach the hidden-pane SIGWINCH park (§6.2): the fit resizes
    // xterm only, and the backend resize it provokes hits flushBackendResize's
    // ineligibility check and parks. The PTY still learns the size on the next
    // activation, via the flush this same timer's callback performs. Narrow to an
    // inactive pane on purpose — with paneActive true, R7's observer already fits.
    if (!displayed && !this.paneActive) this.armActivationFit();
  }

  /**
   * "Is this terminal's geometry live?" — the single predicate the six sites in
   * design 012 §7.1 gate on, replacing a bare `this.paneActive` read at each:
   * the ResizeObserver rAF callback, flushDeferredResizeOnActivation, setFontSize,
   * flushBackendResize's park, and healOnce (entry + post-await recheck).
   *
   * Leaving any of them on the old flag alone silently breaks a canvas-displayed
   * background tab: the observer ignores its resize, the parked flush never fires,
   * a font change never refits, the PTY never learns its size, and the dimension
   * heal aborts AFTER paying for getSize().
   */
  private geometryEligible(): boolean {
    return this.paneActive || this.surfaceDisplayed;
  }

  // Called by the setActive(true) settle fit. The fit() above re-measures the
  // container; if it changed, xterm.onResize already armed a fresh backend resize.
  // If it did NOT change (fit no-op) the backend can still be stale — because a
  // resize was PARKED by flushBackendResize while hidden, or a hidden hydration
  // deferred its size — so reconcile the PTY to xterm's real size exactly once.
  private flushDeferredResizeOnActivation(): void {
    if (this.opts.mirror || !this.geometryEligible()) return;
    const term = this.term;
    if (!term || term.cols <= 0 || term.rows <= 0 || this.resizeInFlight) return;
    // ED3 resize-wipe repair: this function only ever runs as part of the
    // setActive(true) activation flow (single call site above), so entering
    // either branch below means a background pane's PTY size is genuinely
    // converging right now — stamp it so a CSI-3J arriving shortly after can be
    // attributed to OUR resize, not an unrelated clear (e.g. a plain `clear`).
    // Narrower than stamping unconditionally on every activation: a reactivation
    // that resizes nothing never stamps, so it can't misattribute an unrelated
    // wipe days later.
    if (this.pendingResize) {
      // A size is pending (freshly armed by the fit's onResize just above — it
      // synchronously calls scheduleBackendResize on a real dimension change —
      // or parked at deactivation with its timer cleared). Either way this IS
      // the convergence resize; stamp regardless of whether the debounce timer
      // still needs (re)arming.
      this.stampConvergenceResize();
      if (!this.resizeTimer) {
        this.resizeTimer = setTimeout(() => this.flushBackendResize(), BACKEND_RESIZE_DEBOUNCE_MS);
      }
      return;
    }
    const sent = terminalCache.get(this.cacheKey)?.lastSentSize;
    if (!sent || sent.cols !== term.cols || sent.rows !== term.rows) {
      this.stampConvergenceResize();
      this.scheduleBackendResize(term.cols, term.rows);
    }
  }

  /**
   * Mark "this terminal's PTY size is converging RIGHT NOW", so a CSI-3J arriving
   * within ED3_EXPECT_WINDOW_MS can be attributed to OUR resize rather than to an
   * unrelated clear. Extracted from flushDeferredResizeOnActivation's local
   * closure so relocation can reuse it (design 012 §6.2); the two call sites there
   * (:2399, :2407) are unchanged in behaviour.
   */
  private stampConvergenceResize(): void {
    const e = terminalCache.get(this.cacheKey);
    if (e) e.convergenceResizeAt = Date.now();
  }

  /**
   * Stamp only if a relocation armed the window, and consume the arm.
   *
   * Called from the two places a size can reach the PTY (design 012 §6.2):
   *   - scheduleBackendResize — the debounced choke point, and the route the
   *     relocation path itself takes (onResize at :1119);
   *   - hydrate()'s direct pre-hydration resize at :2181, the ONE sender that
   *     bypasses the debounce. A hydrate() started by an earlier attach() can
   *     still be awaiting when a relocation lands, and its SIGWINCH would then hit
   *     a ratatui PTY inside the arm window with no repair armed (review 093 B5).
   *
   * Armed rather than unconditional so an unchanged-geometry relocation — which
   * produces no resize at all — never stamps, preserving the property the comment
   * at :2386-2388 protects. If some OTHER caller fires inside the window (a heal
   * at :2657, a hydrate reconcile at :2274), that is still a genuine PTY resize
   * converging immediately after a relocation, so attributing a following ED3 to
   * it is correct rather than a misattribution.
   */
  private stampConvergenceIfArmed(): void {
    if (Date.now() >= this.convergenceArmUntil) return;
    this.convergenceArmUntil = 0;
    this.stampConvergenceResize();
  }

  // ED3 resize-wipe repair: debounce on output idle (so codex's post-ED3 re-emit
  // burst finishes) before repainting from the backend's authoritative full
  // scrollback. Full reset+rewrite, not a splice — no alignment/duplication risk,
  // mirrors hydrate()'s reattach mechanism.
  private ed3RepairTimer: ReturnType<typeof setTimeout> | null = null;
  private async scheduleEd3Repair(): Promise<void> {
    const entry = terminalCache.get(this.cacheKey);
    if (!entry) return;
    const myGeneration = ++entry.edRepairGeneration;
    if (this.ed3RepairTimer) clearTimeout(this.ed3RepairTimer);
    this.ed3RepairTimer = setTimeout(() => {
      this.ed3RepairTimer = null;
      void this.runEd3Repair(myGeneration);
    }, RESYNC_SETTLE_MS);
  }

  private async runEd3Repair(myGeneration: number): Promise<void> {
    const entry = terminalCache.get(this.cacheKey);
    if (!entry || entry.edRepairGeneration !== myGeneration) return;
    // this.container is nulled by unmount() (review 27/agy): unmount() only
    // clears ed3RepairTimer if it's still armed at that moment, but a re-arm
    // BELOW creates a brand-new timer that unmount() — having already run —
    // can never see or cancel. Bail whenever this engine instance is no longer
    // mounted, at every checkpoint, so a re-arm can't outlive it.
    if (!this.container) return;
    // Output must be quiet before committing — mirrors reconcileSnapshot's own
    // settle-gate (the sibling "repaint from an authoritative snapshot" path,
    // reused here to avoid clobbering codex's still-streaming post-ED3 re-emit
    // with an older fetch). Re-arm on the SAME generation rather than dropping
    // the repair, so a long re-emit burst still gets healed once it quiets.
    if (this.isEd3OutputUnsettled(entry)) {
      this.ed3RepairTimer = setTimeout(() => {
        this.ed3RepairTimer = null;
        void this.runEd3Repair(myGeneration);
      }, RESYNC_SETTLE_MS);
      return;
    }
    if (typeof this.bridge.getFullScrollback !== 'function' || !this.attachedProcessId) return;
    // Capture BOTH before the fetch starts (review 27/codex): the fetch reads a
    // clone of the backend's live parser taken at request time, then renders
    // off the lock — output that lands in that render/network window may not
    // be reflected in the response. Re-validate both are UNCHANGED after the
    // await, not just "recent enough": a fetch slower than RESYNC_SETTLE_MS
    // could otherwise let output that arrived mid-fetch look "settled" purely
    // because enough wall-clock time passed since it landed by the time we
    // check again.
    const processId = this.attachedProcessId;
    const preFetchLastDataAt = entry.lastDataAt;
    let result: { blob: string; rows: number; cols: number };
    try {
      result = await this.bridge.getFullScrollback(processId);
    } catch (e) {
      this.opts.onDiag?.(() => `[TERM-DIAG] ED3 repair fetch failed: ${e}`);
      return;
    }
    const current = terminalCache.get(this.cacheKey);
    if (!current || current.edRepairGeneration !== myGeneration) return;
    // Re-validate after the await: still mounted (unmount() may have run during
    // the fetch — review 27/agy), still attached to the SAME process (attach()
    // may have retargeted to a new PTY session mid-fetch — the fetched blob
    // would belong to a session that no longer exists in this pane; same
    // re-check reconcileSnapshot does for its own snapshot fetch), and no live
    // chunk arrived during the fetch (else defer so we don't clobber it) —
    // checked both as "unchanged since we started" (closes the gap above) and
    // "recent enough" (also catches output landing just after the fetch
    // resolved but before we get here).
    if (!this.container) return;
    if (this.attachedProcessId !== processId) return;
    if (current.lastDataAt !== preFetchLastDataAt || this.isEd3OutputUnsettled(current)) {
      this.ed3RepairTimer = setTimeout(() => {
        this.ed3RepairTimer = null;
        void this.runEd3Repair(myGeneration);
      }, RESYNC_SETTLE_MS);
      return;
    }
    if (!result?.blob) return;
    current.terminal.reset();
    current.kittyGraphics?.reset();
    current.sixelGraphics?.reset();
    current.terminal.write(result.blob);
    this.opts.onDiag?.(
      () => `[TERM-DIAG] ED3 repair repainted ${result.blob.length}b from backend snapshot`,
    );
  }

  private isEd3OutputUnsettled(entry: TerminalCacheEntry): boolean {
    return !!entry.lastDataAt && Date.now() - entry.lastDataAt < RESYNC_SETTLE_MS;
  }

  setTheme(theme: Record<string, string>): void {
    if (!this.term) return;
    this.term.options.theme = theme;
  }

  // Same shape as setTheme: a plain xterm option write, no re-fit needed since
  // weight doesn't change monospace glyph advance width.
  setFontWeight(weight: FontWeight, weightBold: FontWeight): void {
    if (!this.term) return;
    this.term.options.fontWeight = weight;
    this.term.options.fontWeightBold = weightBold;
  }

  setFontSize(px: number): void {
    if (!this.term) return;
    this.term.options.fontSize = px;
    // Hidden pane: apply the render option but defer the geometry refit to the
    // setActive(true) fit — a refit here would SIGWINCH a background PTY.
    if (!this.geometryEligible()) return;
    // Re-fit after font size change with a 50ms settle (source 217-225 / R7).
    //
    // This MUST be `armActivationFit`, not a bespoke fit-only timer (external
    // review 103, finding 3). The two timers share one `fitTimer` slot, so
    // whichever is armed second replaces the first — and before this change the
    // font timer replaced it with a callback that fits but never calls
    // `flushDeferredResizeOnActivation()`. That is a strand:
    //
    //   hidden pane parks a resize (pendingResize set, resizeTimer null)
    //   -> relocateTo(canvas) raises eligibility and arms the ONLY callback that
    //      will ever flush that parked value
    //   -> a font change inside those 50ms replaces it with the fit-only timer
    //   -> if the new fit proposes the same grid, xterm emits no onResize, so
    //      nothing reschedules — and `healOnce` refuses to run while
    //      `pendingResize` is set, so the PTY stays stale indefinitely.
    //
    // Note this path is reachable at all only because §7.1 row 3 widened this
    // gate from `paneActive` to `geometryEligible()`: on develop the early
    // return above fired for a hidden pane and the timers could never collide.
    // Arming the richer callback costs nothing — `flushDeferredResizeOnActivation`
    // early-returns when there is nothing parked.
    this.armActivationFit();
  }

  focus(): void {
    this.term?.focus();
  }

  fit(): void {
    this.fitAddon?.fit();
  }

  // Resolve once the real terminal font is loaded (so the authoritative fit measures
  // true cell width, not a wider fallback → wrong column count), or after a hard
  // timeout so a slow/missing font never blocks creation. Root-cause fix A.
  private ensureFontReady(): Promise<void> {
    if (typeof document === 'undefined' || !document.fonts) return Promise.resolve();
    const px = this.opts.fontSize ?? DEFAULT_FONT_SIZE;
    const fam = firstFontFamily(this.resolvedFontFamily());
    const ready = Promise.all([
      document.fonts.ready,
      Promise.resolve(document.fonts.load(`${px}px ${fam}`)).catch(() => undefined),
    ]).then(() => undefined);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, FONT_READY_TIMEOUT_MS));
    return Promise.race([ready, timeout]);
  }

  // Flush the coalesced live-output buffer to xterm in a single write (see
  // LIVE_WRITE_COALESCE_MS). Re-`get`s the entry by cacheKey so it's correct even
  // after a mount-reuse entry swap and even though the onData sub out-lives this engine.
  private flushLiveWrites(): void {
    flushTerminalLiveWrites(this.cacheKey);
  }

  // Coalesce rapid xterm resizes into a single backend PTY resize at the final
  // size (see BACKEND_RESIZE_DEBOUNCE_MS).
  private scheduleBackendResize(cols: number, rows: number): void {
    // design 012 §6.2 / H2: if a relocation armed the window, this resize IS the
    // convergence resize — stamp it so the ED3 detector at :1261-1274 opens its
    // 1500ms repair window and a codex/ratatui scrollback wipe is repaired rather
    // than lost. No-op when nothing armed it.
    this.stampConvergenceIfArmed();
    this.resizeEpoch++;
    this.pendingResize = { cols, rows };
    // Provenance, for unmount()'s force bypass (external review 105). Recorded per
    // scheduled value, because it is the VALUE's history that decides whether
    // teardown may send it — not the engine's state at teardown time, which is
    // ineligible in both cases.
    this.pendingResizeMeasuredWhileIneligible = !this.geometryEligible();
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => this.flushBackendResize(), BACKEND_RESIZE_DEBOUNCE_MS);
  }

  // Send the pending backend resize NOW. Called by the debounce timer, and also on
  // unmount so a drag interrupted by a tab switch / pane move doesn't leave the PTY
  // at a stale size (remount won't re-fit when xterm is already the right size, so
  // the PTY would wrap output at the old width). Reads attachedProcessId at call
  // time so a resize scheduled before attach lands on the right (current) process.
  //
  // Backend-resize CHOKE POINT for hidden panes: a SIGWINCH to a hidden ratatui CLI
  // (codex) triggers its ESC[2J ESC[3J redraw, wiping the tab's scrollback. While the
  // pane is inactive we PARK the pending geometry here instead of sending it — the
  // setActive(true) activation reconcile flushes it. `force` (unmount teardown)
  // bypasses the park so the PTY still ends at the correct final size.
  //
  // …but ONLY for geometry that was MEASURED while eligible (external review 105).
  // The shipped force case is an interrupted in-flight resize: the pane was visible,
  // a real resize was measured and debounced, and the pane was hidden and torn down
  // before the 120 ms elapsed — teardown must still deliver it, which is what the
  // pane-collapse fix relies on. That value was always allowed to be sent; only the
  // timing was interrupted.
  //
  // Geometry measured while INELIGIBLE is the opposite case. The park is not a delay
  // there, it is a refusal: §6.2 says this engine may not SIGWINCH its PTY at all
  // right now. Forcing such a value out at teardown is strictly worse than dropping
  // it, because the ED3 detector that repairs a wipe is a PER-MOUNT disposable
  // (disposed a few lines below this call) while the data subscription that receives
  // the wipe is CACHE-LIFETIME — so the PTY's ESC[2J ESC[3J answer lands
  // asynchronously, after the only thing that could repair it is gone.
  //
  // Dropping it costs nothing: the geometry is not lost, because the next mount's
  // reattach fit re-measures the same container and re-sends it — with the detector
  // armed. Same SIGWINCH, same final size, delivered where it can be repaired.
  private flushBackendResize(force = false): void {
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    // Park: keep pendingResize (do NOT null it) so activation can deliver it.
    if (!this.geometryEligible() && !(force && !this.pendingResizeMeasuredWhileIneligible)) return;
    const pending = this.pendingResize;
    this.pendingResize = null;
    if (!pending || !this.attachedProcessId) return;
    this.resizeInFlight = true;
    const pid = this.attachedProcessId;
    Promise.resolve(this.bridge.resize(pid, pending.cols, pending.rows))
      .then(() => {
        const e = terminalCache.get(this.cacheKey);
        if (e) e.lastSentSize = { cols: pending.cols, rows: pending.rows };
      })
      .catch((e: unknown) => {
        this.opts.onDiag?.(() => `[TERM-DIAG] resize flush ignored: ${e}`);
      })
      .finally(() => { this.resizeInFlight = false; });
  }

  // Lightweight backend-size fetch for the dimension heal. Prefers bridge.getSize
  // (cheap stored-value read); falls back to getSnapshot meta when not present.
  private async getBackendSize(pid: string): Promise<{ cols: number; rows: number } | null> {
    try {
      if (typeof this.bridge.getSize === 'function') return await this.bridge.getSize(pid);
      if (typeof this.bridge.getSnapshot === 'function') {
        const s = await this.bridge.getSnapshot(pid, this.term?.cols ?? 0, this.term?.rows ?? 0);
        return { cols: s?.cols ?? 0, rows: s?.rows ?? 0 };
      }
    } catch { /* transient — next tick retries */ }
    return null;
  }

  // Idle, UI-authoritative dimension heal (+ optional alt-screen state reconcile).
  // Settle-gated; resizes ONLY on a real getSize≠xterm mismatch, via the existing
  // 120ms debounce. The boot desync is fixed by Tasks 3-4; this is the safety net.
  private async healOnce(): Promise<void> {
    const term = this.term;
    const pid = this.attachedProcessId;
    if (!term || !pid || this.opts.mirror) return;
    const entry = terminalCache.get(this.cacheKey);
    if (!entry || entry.terminal !== term) return;           // own the cache entry
    if (entry.hydrating || this.healing || this.pendingResize || this.resizeInFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    // Doc 035's "pane visible" intent, actually enforced: background tabs hide
    // via `visibility:hidden` (offsetParent stays non-null), so the offsetParent
    // check below never catches them — the host's setActive signal does. A heal
    // resize against a hidden codex pane wipes its scrollback (ED3 re-emit).
    if (!this.geometryEligible()) return;
    const c = this.container;
    if (!c || c.offsetParent === null || c.offsetWidth <= 50) return; // pane visible
    if (Date.now() < TerminalEngine.suppressHealUntil) return;        // post-jiggle
    if (entry.lastDataAt && Date.now() - entry.lastDataAt < HEAL_SETTLE_MS) return; // settled

    this.healing = true;
    const epochBefore = this.resizeEpoch;
    const uiCols = term.cols, uiRows = term.rows;
    try {
      const size = await this.getBackendSize(pid);
      if (!size || size.cols <= 0 || size.rows <= 0) return;
      // Re-validate after the await.
      if (!this.geometryEligible()) return; // pane hidden while getSize was in flight
      if (this.attachedProcessId !== pid) return;
      const e2 = terminalCache.get(this.cacheKey);
      if (!e2 || e2.terminal !== term || e2.hydrating) return;
      if (this.pendingResize || this.resizeInFlight) return;
      if (this.resizeEpoch !== epochBefore) return;        // a resize happened during await
      if (term.cols !== uiCols || term.rows !== uiRows) return; // size changed during await
      if (size.cols !== uiCols || size.rows !== uiRows) {
        if (this.healMismatchCount >= HEAL_MAX_CONSECUTIVE_MISMATCH) return; // avoid hot loop
        this.healMismatchCount++;
        this.scheduleBackendResize(uiCols, uiRows);          // existing 120ms debounce
        return;                                              // screen heal waits for dims to agree
      }
      this.healMismatchCount = 0;
      await this.maybeHealScreenState(pid, entry);           // Task 6 (no-op until enabled)
    } catch { /* swallow */ }
    finally { this.healing = false; }
  }

  // Alt-screen state reconcile (Layer 3). Opt-in: healScreenState must be true.
  // Repaints the VISIBLE alt-screen from the backend snapshot when settled + input-quiet
  // + dims already agree + snapshot changed. Never touches the main/scrollback buffer.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private async maybeHealScreenState(_pid: string, _entry: ReturnType<typeof terminalCache.get>): Promise<void> {
    if (!this.opts.healScreenState) return;
    await this.reconcileSnapshot('normal');
  }

  // Start the per-engine idle heal watchdog. Idempotent (calls stopHealWatchdog first,
  // which removes any previously registered listeners). Non-mirror only; started in
  // mount(), torn down in unmount(). Remount-safe: the listeners are owned by
  // healKick/healFontKickTimer, NOT this.disposables, so a mount()-without-unmount()
  // (pane moved to a new container) never orphans old listeners.
  // Only starts when bridge.getSize is available — the heal is a no-op without it,
  // and skipping the interval avoids runAllTimersAsync infinite loops in unit tests.
  private startHealWatchdog(): void {
    if (this.opts.mirror) return;
    if (typeof this.bridge.getSize !== 'function') return;
    this.stopHealWatchdog(); // idempotent: removes old listeners before re-registering
    this.healTimer = setInterval(() => { void this.healOnce(); }, HEAL_INTERVAL_MS);
    this.healKick = () => { void this.healOnce(); };
    window.addEventListener('focus', this.healKick);
    document.addEventListener('visibilitychange', this.healKick);
    // One-shot boot kick once the font is ready (the highest-value moment).
    // Capture the current kick so a double-mount that clears healKick (via
    // stopHealWatchdog) won't re-arm a timer for the superseded watchdog.
    const kick = this.healKick;
    void this.ensureFontReady().then(() => {
      if (this.healKick !== kick) return; // a remount superseded this watchdog
      this.healFontKickTimer = setTimeout(() => {
        this.healFontKickTimer = null;
        this.healKick?.();
      }, 150);
    });
  }

  // Stop the idle heal watchdog: clear interval, remove event listeners, cancel
  // the font-ready kick timer. All state is owned here (not in this.disposables)
  // so this is safe to call at any time, including before a remount.
  private stopHealWatchdog(): void {
    if (this.healTimer) { clearInterval(this.healTimer); this.healTimer = null; }
    if (this.healKick) {
      window.removeEventListener('focus', this.healKick);
      document.removeEventListener('visibilitychange', this.healKick);
      this.healKick = null;
    }
    if (this.healFontKickTimer !== null) {
      clearTimeout(this.healFontKickTimer);
      this.healFontKickTimer = null;
    }
  }

  // Drop a pending debounced resize without sending it. Used after hydration's
  // synchronous pre-hydration resize already synced the PTY to the current size:
  // letting the debounced one fire would be a redundant ConPTY repaint right after
  // the snapshot was applied, which can re-duplicate the just-restored screen.
  private cancelPendingBackendResize(): void {
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.pendingResize = null;
  }

  // Hydrate's pre-resize already synced the PTY to (expectedCols,expectedRows).
  // Drop a pending debounced resize ONLY when it equals that size (redundant repaint);
  // if it differs — e.g. a font-load refit scheduled the corrected size during the
  // await — flush it so the correction is never lost.
  private reconcilePendingBackendResize(expectedCols: number, expectedRows: number): void {
    const pending = this.pendingResize;
    if (!pending) return;
    if (pending.cols === expectedCols && pending.rows === expectedRows) {
      this.cancelPendingBackendResize();
    } else {
      this.flushBackendResize();
    }
  }

  // Paste text into this terminal THROUGH xterm so it gets bracketed-paste markers
  // (when the foreground app enabled DECSET 2004) and CRLF/LF → CR normalization.
  // xterm emits the result via onData → bridge.write(attachedProcessId). Routing
  // raw clipboard text straight to the PTY (the previous behavior) skipped the
  // markers, so multi-line pastes were submitted line-by-line by CLIs.
  /** The renderer's detection saw a non-shell program in this terminal. Tolerant
   *  by design: the 2s poll is a good yes/no predicate over a span, even though
   *  it is far too coarse to place a boundary. */
  markProgramActive(): void {
    this.endedRegions?.markProgramActive();
  }

  /** Colours for the ended-program marks, pre-blended by the renderer against the
   *  pane's scheme background — xterm's decoration colours take no alpha. */
  setEndedRegionColors(wash: string | undefined, rail: string | undefined): void {
    this.endedRegions?.setColors(wash, rail);
  }

  paste(text: string): void {
    if (!this.term) return;
    if (this.attachedProcessId) withBroadcastPaste(this.cacheKey, text, () => this.term!.paste(text));
    else this.term.paste(text);
  }

  // --- Backlog 011: command capture + suggest popup -------------------------

  /** Capture/popup allowed only at a plain shell prompt. */
  private suggestionsAllowed(): boolean {
    if (!this.term) return false;
    if (this.opts.broadcastActive?.()) return false;
    if (this.term.buffer.active.type === 'alternate') return false;
    if (this.protocolActive()) return false;
    // An app holding mouse tracking (copilot/opencode) owns the terminal even
    // without alt-screen or a keyboard protocol — a plain prompt never tracks the
    // mouse. This also self-clears on app exit (apps DECRST their mouse modes).
    if (this.term.modes.mouseTrackingMode !== 'none') return false;
    // Focus-event reporting (DECSET 1004) marks an interactive app on macOS/
    // Linux (claude enables it in unrecognized terminals where it enables
    // nothing else). On Windows it discriminates NOTHING: ConPTY asserts 1004
    // for EVERY session (a plain `cmd /c ping` gets ?1004h at ~74ms), so
    // honoring it there would kill suggestions at plain prompts. Windows agent
    // CLIs are covered by the prompt gate (routeCaptureData).
    if (!this.isWindowsPlatform() && this.term.modes.sendFocusMode) return false;
    return this.opts.commandSuggestions?.() ?? true;
  }

  // Set of DOM `key` values that must NOT plant a capture mark under
  // Win32-Input-Mode — mirrors routeCaptureData's existing ESC-sequence
  // exclusion for functional/nav keys in legacy mode (see its `beginsInput`
  // check below), since those keys never reach routeCaptureData as marking
  // input today.
  private static readonly WIN32_CAPTURE_NONMARKING = new Set([
    'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete',
    'Escape', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
    'Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock',
  ]);

  /** The legacy sentinel byte(s) to feed routeCaptureData() for this key, under
   *  Win32-Input-Mode — never written to the PTY, only used so command-suggest
   *  keeps tracking input the same way it does in legacy mode (review 046/047:
   *  the Win32 write bypasses onData, the only other path that calls
   *  routeCaptureData). Returns null to skip the call entirely (matches legacy's
   *  "ESC sequence that isn't Up/Down/paste -> no mark" behavior). Shift+Enter
   *  deliberately does NOT return '\r' here: under Win32-Input-Mode it's a
   *  genuine newline-insert (PowerShell/PSReadLine), not submit, so capture must
   *  not treat it as line-end either. */
  private win32CaptureSentinel(e: KeyboardEvent): string | null {
    if (e.type !== 'keydown') return null;
    if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.shiftKey) return '\r';
    if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c') return '\x03';
    if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'l') return '\x0c';
    if (e.key === 'ArrowUp' && !e.ctrlKey && !e.altKey && !e.shiftKey) return '\x1b[A';
    if (e.key === 'ArrowDown' && !e.ctrlKey && !e.altKey && !e.shiftKey) return '\x1b[B';
    if (TerminalEngine.WIN32_CAPTURE_NONMARKING.has(e.key)) return null;
    return [...e.key].length === 1 ? e.key : '\x08'; // Tab/Backspace/other -> any non-empty, non-special marker
  }

  /** Route typed input (pre-echo) into the capture heuristic. */
  private routeCaptureData(data: string): void {
    // Submitting consumes the shell prompt even when capture/suggestions are disabled.
    if (/[\r\n]/.test(data)) {
      this.setPromptGate(this.promptOscSeen, false);
      this.sawInputWhileDisarmed = false;
    }
    const capture = this.capture;
    if (!capture || data.length === 0) return;
    if (!this.suggestionsAllowed()) {
      capture.cancel();
      this.emitInputLine('');
      return;
    }
    if (data === '\r' || data === '\n') {
      // Prompt gate: Enter consumes the prompt (and flushes any pending line);
      // the next prompt render (OSC 9;9 / OSC 7) re-arms.
      this.setPromptGate(this.promptOscSeen, false);
      this.sawInputWhileDisarmed = false;
      if (this.suppressUntilSubmit) {
        // The mark was invalidated mid-line (Ctrl+L / resize / self-heal): this
        // command can't be read reliably — skip it, then resume cleanly.
        this.suppressUntilSubmit = false;
        capture.cancel();
      } else {
        capture.submit();
      }
      this.emitInputLine('');
      return;
    }
    if (data.includes('\r') || data.includes('\n')) {
      // Multi-line / immediate-execute paste: the echo hasn't landed yet, so the
      // line can't be read reliably — documented v1 limitation (OSC 133 upgrade
      // path). Cancel so no stale mark corrupts the next capture.
      this.setPromptGate(this.promptOscSeen, false);
      this.sawInputWhileDisarmed = false;
      capture.cancel();
      this.emitInputLine('');
      return;
    }
    if (data === '\x03') {
      // Ctrl+C abandons the line — a fresh empty prompt follows, so capture can
      // resume immediately. It also discards any disarmed type-ahead.
      capture.cancel();
      this.suppressUntilSubmit = false;
      this.sawInputWhileDisarmed = false;
      this.emitInputLine('');
      return;
    }
    if (data === '\x0c') {
      // Ctrl+L clears the screen but readline redraws the prompt WITH any
      // pending input — a re-mark would land mid-command, so skip this one.
      // (Bare ESC deliberately does NOT cancel: vi-mode command mode keeps the
      // line, and popup dismissal is handled by the key interception.)
      //
      // Only when input is actually pending. With nothing on the line (no earlier
      // suppression, no disarmed type-ahead, no text after the mark) the redraw
      // carries nothing, and suppressing would turn suggestions off for the whole
      // next command - the usual "Ctrl+L, then start typing" flow.
      let inputPending = this.suppressUntilSubmit || this.sawInputWhileDisarmed;
      if (!inputPending && capture.hasMark()) {
        // A mark outlives the text it was planted for: type "cd", backspace it away, and the
        // mark is still there over an EMPTY line. Existence is not pending input - read what
        // is actually on the line. `null` (mark no longer readable) stays conservative.
        const onLine = capture.getCurrentInput(true);
        inputPending = onLine === null || onLine.length > 0;
      }
      capture.cancel();
      if (inputPending) this.suppressUntilSubmit = true;
      this.emitInputLine('');
      return;
    }
    if (data.startsWith('\x1b')) {
      // Multi-byte ESC sequences (F-keys, Ctrl+Arrow word-nav, Home/End) are
      // never typed text — planting a mark for them risks a stale mark at an
      // untouched prompt. Exceptions that DO begin input: bracketed paste and
      // Up/Down history recall (the shell echoes the recalled command).
      const beginsInput =
        data.startsWith('\x1b[200~') ||
        data === '\x1b[A' ||
        data === '\x1b[B' ||
        data === '\x1bOA' ||
        data === '\x1bOB';
      if (!beginsInput) return;
    }
    // Prompt gate: in a shell that emits prompt-render OSCs, input arriving
    // with NO prompt rendered since the last submit is being read by an app
    // (agent CLI, REPL) — never mark it, so it can't reach history or open the
    // popup. Hookless shells (cmd, remote ssh) never set promptOscSeen and keep
    // the ungated heuristic.
    if (this.promptOscSeen && !this.promptArmed) {
      this.sawInputWhileDisarmed = true;
      return;
    }
    // Any other input marks where prompt input begins: printable chars, Up/Down
    // recall, Tab (completion), backspace, bracketed-paste chunks. The pre-echo
    // cursor sits at the prompt end, so the mark is correct for all of them.
    // noteUserKey is a no-op when a mark already exists. While suppressed
    // (invalidated mark, input possibly still on the line) never re-mark — the
    // cursor sits mid-command and Enter would store a fragment.
    if (!this.suppressUntilSubmit) capture.noteUserKey();
  }

  /** After the shell echoes, read the current input line and notify the host. */
  private refreshInputLine(): void {
    const capture = this.capture;
    if (!capture?.hasMark()) return;
    if (!this.suggestionsAllowed()) {
      capture.cancel();
      this.emitInputLine('');
      return;
    }
    // untilCursor: live filtering matches what's left of the cursor, so mid-line
    // edits don't filter on stale text right of the cursor.
    const text = capture.getCurrentInput(true);
    if (text === null) {
      // Invalid mark (screen cleared / prompt redrawn / cursor above the mark):
      // self-heal, and skip capturing until the next submit — typed input may
      // still be pending on the redrawn line, so a re-mark would sit mid-command
      // and Enter would store a tail fragment.
      capture.cancel();
      this.suppressUntilSubmit = true;
      this.emitInputLine('');
      return;
    }
    this.emitInputLine(text);
  }

  private emitInputLine(text: string): void {
    // design 012 §5.11 / §8.1: on a chromeless host (a Canvas Mode node) the
    // engine emits NOTHING, so useCommandSuggest never re-opens the popup, so
    // suggestState never leaves 'closed', so the interception at :1346 never
    // claims Up/Down/Tab/Enter. True by construction rather than by a one-shot
    // close (review 093 B3). The capture heuristic itself keeps running — only
    // the emission to the host stops (§5.12).
    if (!this.paneChromeActive) return;
    if (text === this.lastEmittedInput) return;
    this.lastEmittedInput = text;
    this.opts.onInputLineChanged?.(text);
  }

  /** Host tells the engine the popup's current state (drives key interception). */
  setSuggestPopupState(state: SuggestPopupState): void {
    // Belt-and-braces for any future caller (design 012 §5.11): the popup cannot
    // exist on a chromeless host, so it must not be able to claim keys there.
    this.suggestState = this.paneChromeActive ? state : 'closed';
  }

  /**
   * Declare whether SOME host is currently rendering this terminal's chrome
   * (`plan/020` §5) — without relocating, which is the whole point.
   *
   * The flag above is set by `relocateTo({ paneChrome })`, i.e. by WHERE the
   * surface went. That was a sound proxy while the pane was the only surface
   * that drew chrome: a canvas node is a bare host, so nothing could draw the
   * popup, so emitting the input line would have claimed Up/Down/Tab/Enter for
   * a popup rendered inside the OFF-SCREEN pane — the exact failure
   * `engine.suggest-gate.test.ts` pins.
   *
   * The Canvas overlay breaks the proxy: it is the same host, at 1:1, and it
   * DOES render the popup (from `surfaceChrome`). Opening it moves nothing —
   * `plan/017` decision C makes an overlay a node with a bigger world rect, no
   * second host, no relocation, no fit — so there is no relocation to carry the
   * change and the host has to say so directly.
   *
   * The gate itself is unchanged, and so is its meaning: "is anyone drawing the
   * popup". Only the answer is now allowed to come from somewhere other than
   * the last relocation. A later `relocateTo` overwrites this from its own
   * argument, which is correct — leaving the canvas ends the overlay too, and
   * the caller re-asserts.
   *
   * Turning it OFF closes the popup, for the same reason `relocateTo` does at
   * R10: the state must not outlive the surface that was showing it.
   */
  setChromeHostActive(active: boolean): void {
    if (this.paneChromeActive === active) return;
    this.paneChromeActive = active;
    if (!active) this.suggestState = 'closed';
    // Emission is deduped against the last line sent. A host that comes back
    // must be able to receive the line it missed, or the popup stays shut until
    // the user edits the input — which reads as "suggestions are broken here".
    this.lastEmittedInput = '';
  }

  /** Insert a history command at the prompt: move the cursor to the end of the
   *  typed input (Right × suffix, covering mid-line cursors), erase the WHOLE
   *  input with DELs, then write the command. Shell-agnostic; does NOT run it. */
  insertCommand(command: string): void {
    if (!this.attachedProcessId || !this.term || this.opts.broadcastActive?.()) return;
    const total = Array.from(this.capture?.getCurrentInput() ?? '').length;
    const before = this.capture?.charsBeforeCursor(this.term.cols) ?? 0;
    const suffix = Math.max(0, total - before);
    const payload = '\x1b[C'.repeat(suffix) + '\x7f'.repeat(total) + command;
    // Pre-set the dedupe to the inserted command: its echo must NOT re-emit
    // onInputLineChanged (which would instantly reopen the just-closed popup
    // with the other commands this one prefixes).
    this.lastEmittedInput = command;
    // Swallow the accept gesture's keydown auto-repeat tail (see key handler).
    this.lastAcceptAt = Date.now();
    Promise.resolve(this.bridge.write(this.attachedProcessId, payload)).catch((e: unknown) => {
      this.opts.onDiag?.(() => `[TERM-DIAG] insertCommand write ignored: ${e}`);
    });
  }

  /**
   * The link under a viewport point, for the right-click menu's Copy Link / Copy Path
   * (Tam, 2026-08-21). `null` when the point is not on one.
   *
   * **Why the host cannot answer this itself.** xterm resolves links through registered
   * `ILinkProvider`s on HOVER and exposes no "what is at this cell" query, so a menu built
   * outside the engine has nothing to ask. What it does have is the two matchers the providers
   * already use — `URL_RE` (shared with `WebLinksAddon`, see its note) and `findPathLinks` — so
   * this re-runs exactly them at the clicked cell. The answer is the same one the underline was
   * drawn from, not a second opinion about it.
   *
   * **URLs win over paths.** `https://host/a/b.txt` satisfies both matchers, and the scheme is
   * decisive about which it is; testing paths first would offer "Copy Path" for the tail of
   * every link.
   *
   * NOT covered: an OSC 8 hyperlink whose display text differs from its URI. Those bypass
   * addon providers entirely for xterm's built-in `OscLinkProvider`, and the URI is held in the
   * cell's extended attributes, which have no public accessor. Right-clicking one offers Copy
   * Link only when its VISIBLE text is itself a URL. A real gap, recorded rather than papered
   * over — the alternative is reaching into `_core` for buffer internals, which is a much
   * bigger promise to keep across xterm upgrades than the render dimensions below.
   */
  getLinkAt(clientX: number, clientY: number): TerminalLinkHit | null {
    const term = this.term;
    const el = term?.element;
    if (!term || !el) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cell = (term as any)._core?._renderService?.dimensions?.css?.cell;
    const cw: unknown = cell?.width;
    const ch: unknown = cell?.height;
    if (typeof cw !== 'number' || typeof ch !== 'number') return null;

    const at = pointToCell(clientX, clientY, {
      rect: el.getBoundingClientRect(),
      offsetWidth: el.offsetWidth,
      offsetHeight: el.offsetHeight,
      cell: { width: cw, height: ch },
      cols: term.cols,
      rows: term.rows,
    });
    if (!at) return null;

    const buf = term.buffer.active;
    // The buffer row under the pointer. The viewport is a WINDOW onto the scrollback, so the
    // scroll offset has to be added — without it every hit-test is wrong the moment you scroll
    // up, which is exactly when you go looking for a link in old output.
    const bufferRow = buf.viewportY + at.row;
    const info = collectWrappedLine(buf, bufferRow, term.cols);
    if (!info) return null;

    // Where the pointer's CELL lands in the STITCHED line. Three corrections, and all are
    // needed:
    //
    //  - `rowStart`, because the stitch concatenates rows — the column alone would hit-test the
    //    FIRST row of a wrapped line whichever row you actually clicked.
    //  - `cellToStringIndex`, because a column is not a string offset once the row holds a
    //    double-width glyph. See its note: on a line with CJK ahead of a URL, adding the raw
    //    column offers Copy Link for a click on a Chinese character.
    //  - `- rowIndent`, because a hard-wrapped row's hanging indent was dropped from the
    //    stitched text but is still on screen, so every column on that row is that many
    //    characters ahead of its stitched offset.
    const r = bufferRow - info.firstRow;
    const rowStart = info.rowStarts[r];
    const rowIndent = info.rowIndents[r];
    const line = buf.getLine(bufferRow);
    if (rowStart === undefined || rowIndent === undefined || !line) return null;

    const inRow = cellToStringIndex(line, at.col);
    // Inside the dropped indent there is nothing to hit: those cells are blank, xterm draws no
    // glyph on them, and clamping to the first real character would offer "Copy Path" for a
    // right-click on whitespace.
    if (inRow < rowIndent) return null;
    // Nor past the row's content: a hard-wrapped row that stopped short of the grid (G1's second
    // tier) has blank cells after its last character, and the stitched text does not carry them.
    // Unclamped, a click on that blank run lands on the NEXT row's first characters — the head of
    // the very path the join reconstructed — and offers Copy Path for a right-click on nothing.
    const idx = rowStart + (inRow - rowIndent);
    const nextStart = info.rowStarts[r + 1];
    if (nextStart !== undefined && idx >= nextStart) return null;

    return linkAtIndex(info.text, idx);
  }

  /**
   * Put a link on the clipboard — the Copy Link / Copy Path menu items.
   *
   * Goes through the same `writeClipboard` the Copy item uses, so it prefers the host's native
   * writer (Tauri) over `navigator.clipboard` and does not raise the WebView's permission popup.
   * A menu item that wrote the clipboard its own way would be the one place in the app that
   * popped a prompt.
   */
  copyLink(text: string): void {
    if (text) this.writeClipboard(text);
  }

  /** Cursor position in px relative to the terminal container, for anchoring the
   *  popup. null when unmounted, when render dimensions are unavailable, or when
   *  the cursor row is scrolled out of view (host falls back to a corner anchor). */
  getCursorPixelPosition(): { left: number; top: number; cellHeight: number } | null {
    const term = this.term;
    if (!term || !this.container) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cell = (term as any)._core?._renderService?.dimensions?.css?.cell;
    const cw: unknown = cell?.width;
    const ch: unknown = cell?.height;
    if (typeof cw !== 'number' || typeof ch !== 'number' || cw <= 0 || ch <= 0) return null;
    const buf = term.buffer.active;
    // cursorY is relative to baseY (the bottom page), NOT the scrolled viewport.
    const visibleRow = buf.baseY + buf.cursorY - buf.viewportY;
    if (visibleRow < 0 || visibleRow > term.rows - 1) return null;
    return { left: buf.cursorX * cw, top: visibleRow * ch, cellHeight: ch };
  }

  // ---------------------------------------------------------------------------
  // resync — MIRROR MODE drift-correction (web monitor). No-op otherwise.
  //
  // A monitor hydrates a FLATTENED snapshot into the normal buffer, so live
  // deltas that depend on prior terminal STATE — alt-screen enter/exit (copilot,
  // vim), full clears, cursor-relative redraws — can drift the view away from the
  // backend (e.g. "exit copilot in the desktop app, monitor still shows its old
  // paint"). This reconciles against the backend's authoritative snapshot, but
  // ONLY when output has SETTLED (no live chunk for RESYNC_SETTLE_MS, so it never
  // repaints mid-stream) AND the snapshot actually CHANGED since the last paint
  // (diff-skip, so an idle screen never flickers). Host drives it on a timer.
  // ---------------------------------------------------------------------------
  async resync(): Promise<void> {
    return this.reconcileSnapshot('mirror');
  }

  // Shared snapshot drift-correction. mode='mirror' adopts the backend's size and
  // applies the mirror fit (web monitor). mode='normal' repaints the VISIBLE
  // alt-screen only, preserves the UI size, and never touches the main buffer.
  private async reconcileSnapshot(mode: 'mirror' | 'normal'): Promise<void> {
    if (mode === 'mirror' && !this.opts.mirror) return;
    if (!this.attachedProcessId) return;
    if (typeof this.bridge.getSnapshot !== 'function') return;
    const processId = this.attachedProcessId;
    const entry = terminalCache.get(this.cacheKey);
    // Skip while an initial hydration runs, while unmounted, or mid-stream.
    if (!entry || entry.hydrating || !this.container) return;
    if (entry.lastDataAt && Date.now() - entry.lastDataAt < RESYNC_SETTLE_MS) return;

    const term = entry.terminal;
    if (mode === 'normal') {
      // Alt-screen only (no scrollback to lose), and the user must be input-quiet
      // (we are about to reset() the buffer).
      if (term.buffer.active.type !== 'alternate') return;
      if (entry.lastInputAt && Date.now() - entry.lastInputAt < RESYNC_SETTLE_MS) return;
    }

    let result;
    try {
      result = await this.bridge.getSnapshot(processId, term.cols, term.rows);
    } catch {
      return; // transient — the next tick retries
    }

    // Re-validate after the await: still attached + mounted + not hydrating, and
    // no live chunk arrived during the fetch (else defer so we don't clobber it).
    const cur = terminalCache.get(this.cacheKey);
    if (!cur || cur.hydrating || !this.container || this.attachedProcessId !== processId) {
      return;
    }
    if (cur.lastDataAt && Date.now() - cur.lastDataAt < RESYNC_SETTLE_MS) return;
    if (mode === 'normal') {
      const t0 = cur.terminal;
      if (t0.buffer.active.type !== 'alternate') return;
      if (cur.lastInputAt && Date.now() - cur.lastInputAt < RESYNC_SETTLE_MS) return;
    }

    const snapshot = result?.snapshot || '';
    if (!snapshot || snapshot === cur.lastSnapshot) return; // unchanged → no repaint

    const t = cur.terminal;
    if (mode === 'mirror') {
      if (
        result.cols > 0 &&
        result.rows > 0 &&
        (t.cols !== result.cols || t.rows !== result.rows)
      ) {
        t.resize(result.cols, result.rows);
      }
    } else {
      // normal: only repaint when dimensions already agree (dimension heal first).
      if (result.cols > 0 && result.rows > 0 && (t.cols !== result.cols || t.rows !== result.rows)) return;
    }
    t.reset();
    cur.kittyGraphics?.reset();
    cur.sixelGraphics?.reset();
    t.write(snapshot);
    cur.lastSnapshot = snapshot;
    if (mode === 'mirror') this.applyMirrorFit();
  }

  // ---------------------------------------------------------------------------
  // MIRROR fit-to-pane + user zoom. The grid stays pinned to the backend; we only
  // scale the FONT so the whole grid fits the pane (userZoom = 1), or larger when
  // the user has zoomed in (userZoom > 1) — at which point the host's scrollable
  // pane reveals the overflow. Font-scaling (not CSS transform) keeps text crisp,
  // selection accurate, and the scroll area matching the visual size. Works the
  // same for every pane in grid view (each pane is its own engine). No-op off mirror.
  // ---------------------------------------------------------------------------
  applyMirrorFit(): void {
    if (!this.opts.mirror || !this.term || !this.fitAddon || !this.container) return;
    const term = this.term;
    const cols = term.cols;
    const rows = term.rows;
    if (cols <= 0 || rows <= 0) return;
    if (this.container.clientWidth <= 0 || this.container.clientHeight <= 0) return;

    let proposed;
    try {
      proposed = this.fitAddon.proposeDimensions();
    } catch {
      return;
    }
    if (!proposed || !proposed.cols || !proposed.rows) return;

    // `proposed` = cols/rows that fit the pane AT THE CURRENT FONT, so the font that
    // makes the backend grid exactly fill the pane is current * min(fitCol, fitRow).
    // Derived from the live measurement each call, so it both shrinks and grows back.
    const current = (term.options.fontSize as number) || DEFAULT_FONT_SIZE;
    const base = this.opts.fontSize ?? DEFAULT_FONT_SIZE;
    const fitFactor = Math.min(proposed.cols / cols, proposed.rows / rows);
    // Cap the fit at the base font — never enlarge a small terminal past normal size.
    const fitFont = Math.min(base, current * fitFactor);
    const target = Math.max(
      FONT_SIZE_MIN,
      Math.min(FONT_SIZE_MAX, Math.round(fitFont * this.userZoom)),
    );
    if (target !== current) {
      // Only the font changes — cols/rows stay pinned to the backend grid.
      term.options.fontSize = target;
    }
  }

  // Ctrl/Cmd +/-/0 (and modifier+wheel) routing.
  //  1. If the host provides onZoom, it owns the zoom level (the desktop app's
  //     per-surface zoom) — we just report the direction and let it feed back a
  //     new effective font size. The font-size *number* setting is untouched.
  //  2. Else in mirror mode this adjusts the fit zoom (pane scrolls past fit).
  //  3. Else it falls back to the legacy onFontSizeChange (font-size) behavior.
  private handleZoom(direction: 'in' | 'out' | 'reset'): void {
    if (this.opts.onZoom) {
      this.opts.onZoom(direction);
      return;
    }
    if (this.opts.mirror) {
      if (direction === 'reset') {
        this.userZoom = 1;
      } else {
        const step = direction === 'in' ? 1.15 : 1 / 1.15;
        this.userZoom = Math.max(0.5, Math.min(4, this.userZoom * step));
      }
      this.applyMirrorFit();
      return;
    }
    const current = (this.term?.options.fontSize as number) || DEFAULT_FONT_SIZE;
    if (direction === 'reset') {
      this.opts.onFontSizeChange?.(DEFAULT_FONT_SIZE);
    } else {
      this.opts.onFontSizeChange?.(clampFontSize(current + (direction === 'in' ? 1 : -1)));
    }
  }

  clear(): void {
    this.term?.clear();
    const clearEntry = terminalCache.get(this.cacheKey);
    clearEntry?.kittyGraphics?.reset();
    clearEntry?.sixelGraphics?.reset();
  }

  // True when the viewport is pinned to the live tail — same check the End-key
  // handler and refreshSearch use internally. true (not false) before mount, so
  // a host UI's "scroll to bottom" button defaults to hidden rather than shown.
  isScrolledToBottom(): boolean {
    if (!this.term) return true;
    const buf = this.term.buffer.active;
    return buf.viewportY >= buf.baseY;
  }

  // Jumps the viewport back to the live tail. Deliberately does not also focus
  // the terminal — callers (a mouse-clicked button) compose that explicitly,
  // e.g. `engine.scrollToBottom(); engine.focus();`.
  scrollToBottom(): void {
    this.term?.scrollToBottom();
  }

  getSelection(): string {
    return this.term?.getSelection() ?? '';
  }

  // True while an app holds mouse tracking on (Claude/Copilot etc.). There xterm
  // forwards mouse drags to the app instead of selecting AND wipes any selection on
  // the next pty input, which is why copy needs the retained-selection fallback.
  private mouseTrackingActive(): boolean {
    return !!this.term && this.term.modes.mouseTrackingMode !== 'none';
  }

  // The text a copy gesture should act on: the live selection, or — under mouse
  // tracking — the selection retained during the drag (see retainedSelection).
  private effectiveSelection(): string {
    return pickCopyText(this.getSelection(), this.retainedSelection, this.mouseTrackingActive());
  }

  // Whether the context menu's Copy item should be enabled. Unlike getSelection(),
  // this stays true under mouse tracking after xterm has cleared the live selection,
  // so right-click → Copy works on the text the user selected with Shift+drag.
  hasCopyableSelection(): boolean {
    return this.effectiveSelection().length > 0;
  }

  // The text counterpart to hasCopyableSelection(). Context-menu callers must use this
  // instead of getSelection(): under mouse-tracking apps xterm clears the live selection
  // on right-click, while effectiveSelection preserves the Shift-drag text for Copy and
  // for actions, such as snippet creation, that need the selected content itself.
  getCopyableSelection(): string {
    return this.effectiveSelection();
  }

  // True while an app holds mouse tracking — the menu uses this to offer selection mode.
  isMouseTrackingActive(): boolean {
    return this.mouseTrackingActive();
  }

  // Lazy reconcile: if an app re-enabled mouse tracking while we believed we were
  // pausing it, our pause was overridden — drop the stale latch so the menu reflects
  // reality and a later toggle re-pauses cleanly. Called on read and before toggling.
  private reconcileSelectionMode(): void {
    if (this.selectionModeOn && this.term && this.term.modes.mouseTrackingMode !== 'none') {
      this.selectionModeOn = false;
      this.savedMouseMode = 'none';
    }
  }

  isSelectionMode(): boolean {
    this.reconcileSelectionMode();
    return this.selectionModeOn;
  }

  /**
   * Toggle "selection mode": suspend the app's mouse capture so a plain drag selects
   * text locally (otherwise mouse-tracking CLIs like Claude/Copilot grab the drag and
   * Shift+drag doesn't force a local selection in the WebView). Restores the app's
   * tracking when turned off. The restore re-asserts the saved mode, which clears the
   * live selection (xterm clears on the protocol change) — by design the user copies
   * BEFORE turning it off. See MOUSE_DISABLE_SEQ / mouseModeEnableSeq.
   */
  setSelectionMode(on: boolean): void {
    if (!this.term) return;
    this.reconcileSelectionMode();
    if (on === this.selectionModeOn) return;
    if (on) {
      this.savedMouseMode = this.term.modes.mouseTrackingMode;
      if (this.savedMouseMode !== 'none') this.term.write(MOUSE_DISABLE_SEQ);
    } else if (this.savedMouseMode !== 'none') {
      this.term.write(mouseModeEnableSeq(this.savedMouseMode));
    }
    this.selectionModeOn = on;
  }

  // ---------------------------------------------------------------------------
  // unmount — remove from DOM + run LOCAL disposables only.
  // DO NOT dispose the terminal (preserved via cacheKey for history).
  // DO NOT dispose the cache-lifetime data/exit subs (those are Task 4 / R1).
  // ---------------------------------------------------------------------------
  unmount(): void {
    if (this.selectionModeOn) {
      this.setSelectionMode(false);
    }
    this.retainedSelection = '';
    // Backlog 011: capture is per-mount (bound to the mounted Terminal), but the
    // mark outlives it in the cache entry — mid-typed input survives a tab switch.
    // (promptGate is kept in sync continuously by setPromptGate, not just here.)
    const suggestEntry = terminalCache.get(this.cacheKey);
    if (suggestEntry) {
      suggestEntry.captureMark = this.capture?.getMark() ?? null;
      // Plan 073 (F4, F5): mute Kitty & CSI replies and detach overlay DOM while unmounted.
      suggestEntry.kittyOwnerMounted = false;
      if (suggestEntry.terminal?.options) {
        suggestEntry.terminal.options.windowOptions = {};
      }
      suggestEntry.kittyGraphics?.detach();
      suggestEntry.sixelGraphics?.detach();
    }
    this.capture = null;
    this.suggestState = 'closed';
    this.lastEmittedInput = '';
    this.suppressUntilSubmit = false;

    if (this.fitTimer) {
      clearTimeout(this.fitTimer);
      this.fitTimer = null;
    }
    // ED3 resize-wipe repair: a new TerminalEngine is a fresh JS object per React
    // mount (see the mount() adoption comment), so a scheduled-but-not-fired
    // repair from THIS instance would otherwise keep running via its own timer
    // after this instance is abandoned — repainting the cache-shared Terminal
    // using a stale this.attachedProcessId while a NEW mount may be actively
    // displaying it. Cancel it here, matching fitTimer's teardown just above; if
    // the pane is reactivated with a real size change, a fresh detection fires.
    if (this.ed3RepairTimer) {
      clearTimeout(this.ed3RepairTimer);
      this.ed3RepairTimer = null;
    }
    // Flush (don't drop) any pending backend resize so the PTY isn't left at a
    // stale size when a drag is interrupted by this unmount (tab switch / pane move).
    //
    // `force` bypasses the hidden-pane park ONLY for geometry that was measured
    // while the engine was eligible — the interrupted-mid-debounce case this line
    // exists for. Geometry the park REFUSED (measured while ineligible) stays
    // parked and is dropped here; the next mount re-measures and re-sends it with
    // the ED3 detector armed. See flushBackendResize for why that distinction is
    // load-bearing rather than cautious (external review 105).
    this.flushBackendResize(true);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.stopHealWatchdog();
    // SPLICE, don't just reassign (review 129 MEDIUM 3). The cache entry stores the
    // ARRAY REFERENCE (`disposables: this.disposables` at the mount-end entry
    // rebuild), so reassigning `this.disposables` to a fresh array left the entry
    // pointing at the populated original. mount()'s reattach sweeps read the ENTRY,
    // so a tab switch away and back ran every one of these functions a SECOND time
    // — and a dependency whose disposer is not idempotent threw out of mount().
    // `splice(0)` empties the shared array in place AND hands back what to run, so
    // the entry is already empty before the first disposer is invoked.
    const broadcastEntry = terminalCache.get(this.cacheKey);
    if (broadcastEntry) {
      broadcastEntry.broadcastWrite = false;
      broadcastEntry.disarmBroadcastPrompt = undefined;
      // Freeze the live getters so the cache stops pinning this unmounted engine.
      const frozenOptions = broadcastEntry.getBroadcastOptions?.();
      broadcastEntry.getBroadcastOptions = frozenOptions ? () => frozenOptions : undefined;
    }
    this.pendingKey = null;
    this.lastKeydown = null;
    this.inNativePaste = false;
    this.pendingUserInput = false;
    const localDisposers = this.disposables.splice(0);
    this.disposables = [];
    // design 012 §5.5 site 7: the container listeners are a separate array now.
    const containerDisposers = this.containerDisposables.splice(0);
    this.containerDisposables = [];
    // Guarded per disposer, like the reattach sweeps (review 132 MEDIUM 3). An
    // unguarded `forEach` let the FIRST thrower skip every later local disposer,
    // both container disposers, and the rest of this teardown — and because the
    // arrays were spliced empty in place above, the cache entry no longer holds the
    // skipped functions, so no later reattach can retry them. They would leak for
    // the life of the session.
    TerminalEngine.runDisposers(localDisposers, 'unmount local');
    TerminalEngine.runDisposers(containerDisposers, 'unmount container');
    this.container = null;
    // Clear the active query AND its decorations. The SearchAddon lives on the
    // cached terminal, so highlights drawn before this unmount would otherwise stay
    // stranded on screen after a remount (tab switch back) — the bar reopens closed,
    // so nothing would clear them. clearSearch() nulls activeSearch + clearDecorations.
    this.clearSearch();
    // Same reasoning as the search highlights above: the decorations live on the
    // CACHED terminal, so they would stay stranded after a remount. Disposed HERE
    // (in unmount), never inside clearSearch — a Ctrl+F clear must not wipe them.
    this.endedRegions?.dispose();
    this.endedRegions = undefined;
    unregisterEndedRegionTracker(this.cacheKey);
    // Intentionally keep this.term / this.fitAddon references — the cache still
    // owns the live instance, and a later mount() reattaches it.
  }

  // ---------------------------------------------------------------------------
  // relocateTo — design 012 §5. Move this terminal's RENDERED SURFACE to a new
  // container without ending the session.
  //
  // It is NOT mount() (design 012 D2). mount() does eight things relocation must
  // not do (§5.0): construct a second EndedRegionTracker (which would leak the
  // live one's onRender subscription, debounce timer and rail layer), construct a
  // second HeuristicCapture (which would restore a stale mark), re-apply
  // opts.fontSize (reverting every zoom since engine creation), focus
  // unconditionally (stealing focus for a background pane), rebuild the cache
  // entry (breaking design/013's identity keying), call enforceCacheCap(), call
  // startHealWatchdog(), and — worst of all — fall through to the CREATE branch on
  // any thrown error (:757-767), producing a brand-new blank Terminal with the
  // entire scrollback gone, silently. That is hazard H1.
  //
  // The mechanism is one synchronous `container.appendChild(this.term.element)`
  // (D1). Per the DOM spec that is remove-then-insert inside ONE synchronous
  // algorithm; spike 004 Q2 measured that no observer of any kind ever sees
  // `isConnected === false`. No portal, anywhere.
  // ---------------------------------------------------------------------------
  relocateTo(container: HTMLElement, opts?: { paneChrome?: boolean }): RelocationResult {
    // --- R0: normalise, preconditions, restore snapshot (§5.1) ---
    // Normalised ONCE, here. Every later step reads THIS local, never
    // `opts.paneChrome` — which is undefined on the documented call
    // `relocateTo(container)` (reviews 098 C1 + 096).
    const paneChrome = opts?.paneChrome ?? false;

    // Placed BEFORE the identity no-op deliberately: a mirror engine must never
    // reach any part of this operation, including the free path. Grid-view mirrors
    // are not canvas nodes (design 012 §12), and applyMirrorFit's container reads
    // (:3066, :3071) are dismissed by this line rather than merely documented.
    if (this.opts.mirror) {
      console.error('terminal-core/engine: relocateTo is not supported for mirror engines');
      return 'aborted';
    }

    // The identity no-op. LOAD-BEARING: both §4.2.2 cleanups call
    // relocateTo(pane, { paneChrome: true }) unconditionally, and this is what
    // makes the redundant one free. It must perform NO work at all — no dispose,
    // no re-wire, no observer churn, no epoch bump, no convergenceArmUntil write,
    // no eligibility change (§13 T2b).
    if (container === this.container) return 'relocated';

    const term = this.term;
    const entry = terminalCache.get(this.cacheKey);
    const snap: RelocationSnapshot = {
      container: this.container,
      surfaceDisplayed: this.surfaceDisplayed,
      paneChrome: this.paneChromeActive,
      convergenceArmUntil: this.convergenceArmUntil,
      rewired: false,
    };

    // This precondition exists specifically to avoid mount()'s reattach catch-all
    // (:757-763), which terminalCache.delete()s and falls into the create branch
    // (:767). H1.
    if (!term || !entry || entry.terminal !== term || !term.element) {
      return this.abortRelocation(
        `relocateTo: preconditions failed for ${this.cacheKey} ` +
          `(term=${!!term} entry=${!!entry} owned=${entry?.terminal === term} ` +
          `element=${!!term?.element})`,
        snap,
      );
    }
    const element = term.element;

    // --- R1: capture focus ownership (§5.2) ---
    // Sampled HERE, before anything moves, while everything is still attached.
    // Spike 004 Q3 measured that the move blurs synchronously — `blur` and
    // `focusout` fire as part of it and document.activeElement is already false on
    // the next synchronous line — so this must be read first.
    const hadFocus =
      typeof document !== 'undefined' && !!element.contains(document.activeElement);

    // --- R2: invalidate in-flight geometry work, arm the convergence stamp,
    //         cancel NOTHING (§5.3) ---
    // resizeEpoch is already this engine's "geometry intent changed" generation
    // (sole writer scheduleBackendResize at :2566, sole readers healOnce at :2641
    // and :2652). Reuse before reinvent: do NOT add a second counter. The risk it
    // covers is a DUPLICATE backend resize — healOnce decided to resize by
    // comparing the backend size against dims measured before the move, and the
    // relocation's own fit is about to supersede that decision (H6).
    this.resizeEpoch++;
    // Arm the ED3 repair window (§6.2 / H2): the resize this move is about to
    // cause reaches the PTY through :1119 -> scheduleBackendResize, which stamps
    // convergenceResizeAt only while this arm is live. Without the stamp a
    // ratatui/codex PTY answers the SIGWINCH with ESC[2J ESC[3J and the scrollback
    // is wiped with no repair armed — silent data loss.
    this.convergenceArmUntil = Date.now() + RELOCATION_CONVERGENCE_ARM_MS;

    // --- R3: raise (or lower) surface eligibility (§5.4) ---
    // INSIDE the operation, not in the renderer: that is what makes an aborted
    // relocation incapable of leaving eligibility raised (reviews 093 B2 / 094 B4).
    // Rev 4 had the renderer do this one line before and one line after, and an
    // abort then left surfaceDisplayed === true for the life of the engine —
    // permanently un-gating flushBackendResize's park (:2589), the observer fit and
    // both healOnce gates, so a hidden ratatui/codex pane gets SIGWINCH'd and its
    // scrollback wiped.
    //
    // ORDERING IS LOAD-BEARING: eligibility must already be true when R7 arms the
    // new ResizeObserver, because that observer's initial callback is gated on
    // geometryEligible(). On the return trip a BACKGROUND pane does get a gap —
    // R7's callback is skipped — and the fitTimer the FT rule preserves (§5.3) is
    // what fills it. Raising eligibility on the way home instead would defeat the
    // hidden-pane SIGWINCH park §6.2 exists to arm.
    //
    // Under the FT rule this call can never leave the engine with NO pending fit,
    // in either direction: outbound it arms one (§7.2 row 2), on the return leg onto
    // a background pane it arms one (row 4a), and on the return leg onto a visible
    // pane eligibility never drops so R7's observer fits on its own.
    this.setSurfaceDisplayed(!paneChrome);

    // --- R4: dispose the PREVIOUS container's disposables (§5.5) ---
    // Off the CACHE ENTRY's reference, not this.containerDisposables — exactly
    // what mount()'s reattach branch already does at :742. Imitate, do not invent.
    // Double-dispose is a pre-existing tolerated pattern here (unmount() runs the
    // disposers but never clears the entry's reference, so cleanupTerminalCache
    // runs them again), so every disposer already survives a second call.
    entry.containerDisposables.forEach((d) => d());
    this.containerDisposables = [];
    entry.containerDisposables = this.containerDisposables;   // share the reference

    // --- R5: disconnect the ResizeObserver (§5.6) ---
    // The same two lines mount() runs at :695-696 and unmount() at :3255-3258.
    // Per D7 this is its ONLY owner, so this is a real step, not a re-run of R4.
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    // Set HERE, at the end of the teardown pair, so "the old wiring is fully down"
    // is the literal precondition for the abort re-wire, and so the re-wire cannot
    // double-register (this.resizeObserver is already null).
    snap.rewired = true;

    // --- R6: move the xterm element (§5.7) ---
    // The catch is not theatre: appendChild throws HierarchyRequestError if
    // `container` is inside term.element — reachable if a canvas node ever
    // registers a host that is a descendant of the terminal. appendChild leaves
    // the tree unchanged when it throws, so the element is still in snap.container.
    try {
      container.appendChild(element);
    } catch (e) {
      return this.abortRelocation(`relocateTo: appendChild failed: ${e}`, snap);
    }
    this.container = container;

    // --- R7: re-wire the container locals, record the chrome mode (§5.8) ---
    // The four listeners bind to the `container` parameter; the observer's fit body
    // reads this.container, which R6 has just updated. Both correct only because
    // the wiring is SHARED with mount() rather than duplicated.
    this.wireContainerLocals(container, term, this.fitAddon ?? undefined, { paneChrome });

    // --- R8: re-target the ended-region rail (§5.9) ---
    // MUST run after R6: wrapper resolution walks UP from term.element. Reuses
    // this.endedRegions untouched — same instance, same regions, same open span,
    // same colours, same single onRender subscription. Moving the memoised layer
    // carries every child region.railEl with it in one DOM operation.
    this.endedRegions?.retargetRail();
    // Plan 073 (F10) / Plan 074: re-ensure overlay containers & re-measure after relocating term.element.
    const syncEntry = terminalCache.get(this.cacheKey);
    syncEntry?.kittyGraphics?.syncContainer();
    syncEntry?.sixelGraphics?.syncContainer();

    // --- R9: restore focus (§5.10) ---
    // Conditional on R1's sample, so a background pane relocated onto canvas
    // cannot steal focus. Same synchronous task as the move: spike 004 Q3 measured
    // exactly one focus/focusin pair and nothing arriving late.
    if (hadFocus) term.focus();

    // --- R10: chrome-mode side effects — the suggest gate (§5.11) ---
    // R7 has already set this.paneChromeActive from the same normalised local.
    // Stops the key interception at :1346 dead: with the popup unable to open, no
    // key is ever claimed (§8.1).
    if (!this.paneChromeActive) this.suggestState = 'closed';
    // UNCONDITIONAL, in both directions: the dedup at :2930 must not swallow the
    // first input line emitted after the return trip.
    this.lastEmittedInput = '';

    // --- R11: the in-progress capture mark — do nothing (§5.12) ---
    // HeuristicCapture holds `private mark` and a `readonly term`
    // (commandCapture.ts:58-65): zero DOM references, no listeners, no timers.
    // Nothing binds it to a container, so it is reused outright. The cache's
    // captureMark — written only by unmount() at :3226-3229 — goes stale during a
    // relocated session, which is harmless: nothing reads it until the next real
    // mount() (:1063), which is always preceded by the unmount() that refreshes it.
    // NOTE what §6 makes of this: a geometry-CHANGING relocation runs the live
    // onResize handler, which cancels the mark and sets suppressUntilSubmit
    // (:1112-1116). That is the existing, correct reflow behaviour — an absolute
    // row/col mark is untranslatable after reflow — and relocation must not defeat
    // it. Under §6.5's rate contract it happens exactly twice per terminal per
    // canvas session, which is why RC1 matters: without it, this fires per pan tick.

    return 'relocated';
  }

  /**
   * Undo a partial relocation and report it. Aborting CHANGES NOTHING: the
   * terminal has not moved and is still fully wired in its current, live
   * container, with its eligibility, chrome mode and convergence arm exactly as
   * they were (design 012 §5.1).
   *
   * `surfaceDisplayed` is restored by DIRECT FIELD WRITE, not through
   * setSurfaceDisplayed(): restoring a snapshot must be a state assignment, not a
   * transition. Going through the setter would run the transition table, and on an
   * aborted return trip (snapshot true, current false) that means arming a FRESH
   * 50ms fit on an engine that never moved. Harmless but wrong — arming a timer is
   * a change.
   */
  private abortRelocation(reason: string, snap: RelocationSnapshot): RelocationResult {
    this.surfaceDisplayed = snap.surfaceDisplayed;
    this.paneChromeActive = snap.paneChrome;
    this.convergenceArmUntil = snap.convergenceArmUntil;
    // Only re-wire if the wiring was actually removed, and re-wire with the
    // RECORDED chrome mode, not a literal `true`: on an aborted canvas -> pane
    // move snap.container IS the canvas host, and pane chrome there would install
    // Ctrl/Cmd+F on it (review 094 B5). `this.container` is untouched on every
    // abort path — R6 assigns it only after a successful appendChild — so there is
    // nothing to restore there.
    if (snap.rewired && snap.container && this.term) {
      this.wireContainerLocals(
        snap.container,
        this.term,
        this.fitAddon ?? undefined,
        { paneChrome: snap.paneChrome },
      );
    }
    console.error(`terminal-core/engine: ${reason}`);
    this.opts.onDiag?.(() => `[TERM-DIAG] ${reason}`);
    return 'aborted';
  }

  // ---------------------------------------------------------------------------
  // dispose — full teardown incl. cache removal (disposes EVERYTHING, including
  // Task 4's cache-lifetime subscriptions, via cleanupTerminalCache).
  // ---------------------------------------------------------------------------
  dispose(): void {
    this.unmount();
    cleanupTerminalCache(this.cacheKey);
    this.term = null;
    this.fitAddon = null;
    this.attachedProcessId = null;
  }

  // ---------------------------------------------------------------------------
  // context menu actions (R8: diagnostics toggle stays in the main-app wrapper)
  // ---------------------------------------------------------------------------
  getContextMenuActions(): ContextMenuActions {
    return {
      copy: () => {
        const selection = this.effectiveSelection();
        if (selection) this.writeClipboard(selection);
        this.retainedSelection = '';
      },
      paste: () => {
        void this.readClipboard()
          .then((text) => {
            if (!text) return;
            if (this.opts.onPaste) {
              this.opts.onPaste(text);
            } else {
              this.paste(text);
            }
          })
          .catch((err) => {
            console.error('terminal-core/engine: Failed to paste:', err);
          });
      },
      clear: () => {
        this.term?.clear();
        const menuClearEntry = terminalCache.get(this.cacheKey);
        menuClearEntry?.kittyGraphics?.reset();
        menuClearEntry?.sixelGraphics?.reset();
      },
      selectAll: () => {
        this.term?.selectAll();
      },
      resetRendering: () => {
        resetTerminalRendering(this.cacheKey);
      },
      toggleWebGL: () => {
        if (isWebGLGloballyDisabled()) {
          enableWebGLGlobally();
        } else {
          disableWebGLGlobally();
        }
      },
    };
  }

  // Passthrough to webgl.ts (spec §17 R8) — lets the wrapper render the right
  // "Enable/Disable WebGL" menu label.
  isWebGLGloballyDisabled(): boolean {
    return isWebGLGloballyDisabled();
  }

  // Escape hatch — the wrapper occasionally needs the raw Terminal.
  get terminal(): Terminal {
    if (!this.term) {
      throw new Error('terminal-core/engine: terminal accessed before mount()');
    }
    return this.term;
  }

  // ---------------------------------------------------------------------------
  // Search (backlog 006). Thin wrappers over @xterm/addon-search so the host
  // never imports the addon. All calls pass SEARCH_DECORATIONS, which both draws
  // the highlights AND enables the onDidChangeResults event used for "N of M".
  // ---------------------------------------------------------------------------
  private toSearchOptions(
    opts: TerminalSearchOptions,
    incremental: boolean,
  ): ISearchOptions {
    return {
      caseSensitive: opts.caseSensitive ?? false,
      wholeWord: opts.wholeWord ?? false,
      regex: opts.regex ?? false,
      incremental,
      decorations: SEARCH_DECORATIONS,
    };
  }

  // Search forward. `incremental` true = as-you-type (extend current match, don't
  // advance); false = "Next" (advance to the following match). Empty query clears.
  searchNext(query: string, opts: TerminalSearchOptions, incremental = false): boolean {
    if (!this.searchAddon) return false;
    if (!query) {
      this.clearSearch();
      return false;
    }
    this.activeSearch = { query, opts };
    return this.searchAddon.findNext(query, this.toSearchOptions(opts, incremental));
  }

  // Search backward ("Previous"). Empty query clears. (addon: incremental is
  // ignored by findPrevious, so it is always false here.)
  searchPrevious(query: string, opts: TerminalSearchOptions): boolean {
    if (!this.searchAddon) return false;
    if (!query) {
      this.clearSearch();
      return false;
    }
    this.activeSearch = { query, opts };
    return this.searchAddon.findPrevious(query, this.toSearchOptions(opts, false));
  }

  // Clear all highlights + selection and forget the active query. Also cancels any
  // pending debounced refresh so it can't fire after the search (or mount) is gone.
  clearSearch(): void {
    if (this.searchRefreshTimer) {
      clearTimeout(this.searchRefreshTimer);
      this.searchRefreshTimer = null;
    }
    this.activeSearch = null;
    this.lastSearchResultCount = 0;
    this.searchAddon?.clearDecorations();
  }

  // Coalesce the live refresh: onWriteParsed fires per parsed chunk, so during
  // heavy streaming we throttle to one refreshSearch per interval instead of
  // re-searching the whole scrollback on every write. Cheap no-op when no search
  // is active, so we don't arm a timer for the common (no-search) case.
  //
  // THROTTLE, not trailing-debounce: restarting the timer on every write means a
  // stream that never pauses for SEARCH_REFRESH_INTERVAL_MS (an agent printing
  // continuously) starves the refresh, and the counter freezes until it stops.
  private scheduleSearchRefresh(): void {
    if (!this.activeSearch) return;
    if (this.searchRefreshTimer) return;
    this.searchRefreshTimer = setTimeout(() => {
      this.searchRefreshTimer = null;
      this.refreshSearch();
    }, SEARCH_REFRESH_INTERVAL_MS);
  }

  // Re-run the active query in place (incremental) — driven by onWriteParsed so
  // live output keeps the counter/highlights fresh without moving the selection.
  // No-op when no search is active.
  //
  // This must NOT be findNext. In @xterm/addon-search 0.16 `incremental` is
  // ignored: a findNext for the term it already has cached starts from the END of
  // the current selection, i.e. it ADVANCES to the next match. Used as a refresh
  // it walked the selection one match per tick while output streamed (the "jumps
  // incorrectly" symptom), and because the addon only recounts when the term
  // changes, the "N of M" was never recomputed either — so row indices in its
  // result list also went stale once the scrollback trimmed.
  //
  // Instead, mirror the addon's own onWriteParsed refresh (debounced, hence starved
  // by a stream that never goes quiet): forget the cached term, then findPrevious.
  // With a changed cached term, findPrevious re-highlights and recounts, and
  // "expands the selection to the right" — re-selecting the SAME match. The addon
  // clears the term through a private method; the only public call with that effect
  // is clearDecorations(), which is why it is used here (it also drops the
  // highlights, which findPrevious rebuilds synchronously in the same call).
  // `noScroll` (an internal option, absent from the typings) keeps the viewport
  // where it is, so only an explicit Next/Prev ever moves it.
  //
  // With NO selection (count was 0), findPrevious searches from the bottom, so the
  // match that first appears is the NEWEST one (counter "N of N", not "1 of N").
  refreshSearch(): void {
    if (!this.activeSearch || !this.searchAddon || !this.term) return;
    // If the user dismissed an EXISTING match (had results, then cleared the
    // selection by clicking in the terminal), don't re-force it on live output —
    // respect that they moved on. But when there's no match yet (count === 0),
    // keep refreshing so a match that scrolls into view from new output still
    // gets highlighted. A fresh type / Next / Prev re-arms via searchNext.
    if (this.lastSearchResultCount > 0 && !this.term.hasSelection()) return;
    const { query, opts } = this.activeSearch;
    this.searchAddon.clearDecorations();
    (
      this.searchAddon as unknown as {
        findPrevious(t: string, o: ISearchOptions, internal: { noScroll: boolean }): boolean;
      }
    ).findPrevious(query, this.toSearchOptions(opts, true), { noScroll: true });
  }

  // Subscribe to result-count changes (the "N of M" feed). Forwards the addon's
  // onDidChangeResults. Returns a disposable; safe to call after mount().
  onSearchResults(cb: (r: TerminalSearchResult) => void): { dispose(): void } {
    if (!this.searchAddon) return { dispose() {} };
    return this.searchAddon.onDidChangeResults((e) =>
      cb({ resultIndex: e.resultIndex, resultCount: e.resultCount }),
    );
  }

  // Subscribe to at-bottom/scrolled-away-from-bottom transitions, for a host UI's
  // "scroll to bottom" button. Forwards xterm's own onScroll directly (same
  // delegation pattern as onSearchResults above) rather than maintaining a
  // separate callback registry. Safe to call after mount(); a no-op disposable
  // before mount (no term to subscribe to).
  onScrollPosition(cb: (atBottom: boolean) => void): { dispose(): void } {
    if (!this.term) return { dispose() {} };
    return this.term.onScroll(() => {
      const buf = this.term!.buffer.active;
      cb(buf.viewportY >= buf.baseY);
    });
  }

  // ---------------------------------------------------------------------------
  // clipboard helpers — defensive so non-browser hosts (and jsdom) don't throw.
  // ---------------------------------------------------------------------------
  private writeClipboard(text: string): void {
    // Prefer the host-injected native writer (Tauri) to avoid the WebView popup.
    if (this.opts.writeClipboard) {
      this.opts.writeClipboard(text);
      return;
    }
    const clip =
      typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clip?.writeText) {
      clip.writeText(text).catch((err) => {
        console.error('terminal-core/engine: Failed to copy selection:', err);
      });
    }
  }

  private async readClipboard(): Promise<string> {
    // Prefer the host-injected native reader (Tauri) to avoid the WebView popup.
    if (this.opts.readClipboard) {
      return this.opts.readClipboard();
    }
    const clip =
      typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clip?.readText) {
      return clip.readText();
    }
    return '';
  }
}
