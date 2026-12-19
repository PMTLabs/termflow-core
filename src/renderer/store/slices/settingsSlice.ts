import { createSlice, current, isDraft, PayloadAction } from '@reduxjs/toolkit';
import { setKittyGraphicsGlobally, setSixelGraphicsGlobally } from '@termflow/terminal-core';
import { DEFAULT_COLOR_SCHEMA_ID } from '../colorSchemas';
import { EULA_ACCEPTED_KEY } from '../../legal';
// Type-only, and imported rather than restated: the modes are the gesture rule's vocabulary, and
// a second copy of the union here would let the two drift into a setting the canvas cannot read.
import type { CanvasWheelMode } from '../../components/Canvas/canvasGestures';
// Same arrangement, same reason: the cue names are the node renderer's vocabulary, and a
// second copy here would let the setting drift into a value the canvas cannot render.
import type { CanvasBusyCue } from '../../components/Canvas/canvasBusyCue';
import type { TabRunningCue } from '../../components/Tabs/tabRunningCue';

export interface ShellProfile {
  id: string;
  name: string;
  path: string;
  args: string[];
  env: Record<string, string>;
  icon?: string;
  cwd?: string;
  is_wsl?: boolean;
  /** User-defined in Settings (stored in profiles.json), so it can be removed. */
  is_custom?: boolean;
}

export interface Theme {
  name: string;
  backgroundColor: string;
  foregroundColor: string;
  cursorColor: string;
  selectionBackground: string;
  colors: string[]; // 16 ANSI colors
}

// Subset of xterm.js's FontWeight union exposed to the user. CSS defines
// 'normal' === 400 and 'bold' === 700 numerically, so the numeric ladder alone
// covers every value the engine used to hard-code — no separate 'normal'/'bold'
// aliases needed, which would otherwise show as confusing duplicate options.
export type TerminalFontWeight = '300' | '400' | '500' | '600' | '700' | '800' | '900';

// One saved, reusable piece of terminal input (plan/029). `text` is inserted verbatim
// (paste, never appends Enter). `folder` is a plain string on the item, not a separate
// entity (D6) — one level only (D7); absent/'' is unfiled.
export interface Snippet {
  id: string;
  /** Menu row. Blank → truncated first line of `text`. */
  label?: string;
  text: string;
  folder?: string;
  tags?: string[];
  createdAt: number;
  /** Epoch ms of the last edit that changed this snippet itself. */
  updatedAt?: number;
  /** Number of terminal insertions; absent records are old records with zero uses. */
  usageCount?: number;
  /** Epoch ms of the most recent terminal insertion; absent means never used. */
  lastUsedAt?: number;
}

/**
 * Validates a hand-editable config.json entry before it reaches the store (plan/029 link 8).
 * Requires `id`/`text` as strings; `label`/`folder` are string-or-absent; `tags` an array of
 * strings or absent. `createdAt` is intentionally NOT checked here — a missing/invalid one is
 * defaulted by the caller rather than rejecting an otherwise-good record.
 */
export function isValidSnippet(x: unknown): x is Snippet {
  if (!x || typeof x !== 'object') return false;
  const s = x as Record<string, unknown>;
  if (typeof s.id !== 'string' || typeof s.text !== 'string') return false;
  if (s.label !== undefined && typeof s.label !== 'string') return false;
  if (s.folder !== undefined && typeof s.folder !== 'string') return false;
  if (s.tags !== undefined) {
    if (!Array.isArray(s.tags) || !s.tags.every((t) => typeof t === 'string')) return false;
  }
  return true;
}

/**
 * How the Snippets flyout arranges its rows when nothing has been typed (plan/029 §4.3).
 *
 *  - `'flat'` (DEFAULT) — every snippet as one row, its folder shown as a `📁 name` chip.
 *  - `'folders'` — one row per folder, its snippets in a nested panel, unfiled ones flat.
 *
 * Flat is the default because it is the arrangement that needs no decisions from the user:
 * every snippet is one click away whether or not they have ever filed anything, and a
 * library with no folders at all — which is what a new one is — looks identical in both
 * modes anyway. Folders are the opt-in for a library that has outgrown one list.
 *
 * Only the BROWSE list is affected. A non-empty query already flattens across folders in
 * both modes, so this is not a search setting and must never be consulted on that path.
 */
export type SnippetsViewMode = 'folders' | 'flat';

export function isSnippetsViewMode(x: unknown): x is SnippetsViewMode {
  return x === 'folders' || x === 'flat';
}

/** How both snippet surfaces order their browse list: this is a snippet preference, not a surface preference. */
export type SnippetSortMode = 'lastUsed' | 'usageCount' | 'created' | 'updated' | 'name';

export function isSnippetSortMode(x: unknown): x is SnippetSortMode {
  return x === 'lastUsed' || x === 'usageCount' || x === 'created' || x === 'updated' || x === 'name';
}

export const TERMINAL_FONT_WEIGHTS: ReadonlyArray<{ value: TerminalFontWeight; label: string }> = [
  { value: '300', label: 'Light (300)' },
  { value: '400', label: 'Normal (400)' },
  { value: '500', label: 'Medium (500)' },
  { value: '600', label: 'Semibold (600)' },
  { value: '700', label: 'Bold (700)' },
  { value: '800', label: 'Extra Bold (800)' },
  { value: '900', label: 'Black (900)' },
];

interface SettingsState {
  shellProfiles: ShellProfile[];
  defaultProfile: string;
  theme: Theme;
  fontSize: number;
  fontFamily: string;
  // Weight of regular terminal text. Default '400' (CSS 'normal').
  fontWeight: TerminalFontWeight;
  // Weight of SGR-bold terminal text (prompts, `ls`/git highlighting, etc).
  // Default '700' (CSS 'bold') — the usual source of a terminal reading as "too bold".
  fontWeightBold: TerminalFontWeight;
  cursorStyle: 'block' | 'underline' | 'bar';
  cursorBlink: boolean;
  scrollback: number;
  // When a terminal's process exits (Ctrl-D, crash, or an agent/API close call),
  // automatically close its UI tab. When false (default), the tab stays open and
  // is marked as terminated so the user can review what happened later.
  closeTabOnProcessExit: boolean;
  // Backlog 005: when true (default), pressing Ctrl+C while text is selected copies
  // the selection (and clears it) instead of sending SIGINT. macOS is unaffected
  // (Cmd+C copies there); the smart branch is gated to non-mac at the call site.
  smartCtrlC: boolean;
  // When true (default), send Kitty keyboard protocol / modifyOtherKeys key
  // encodings so modern TUIs (Antigravity, codex, claude) receive keys correctly.
  // Off reverts to legacy encoding. Read live each keypress (no remount needed).
  enhancedKeyboard: boolean;
  kittyGraphics: boolean;
  sixelGraphics: boolean;
  // Backlog 003: optional editor command for opening clicked file paths (e.g. "code").
  // Empty → open files with the OS default association.
  defaultEditor: string;
  // How the tab strip behaves when tabs overflow the title bar width:
  //  - 'shrink': compress all tabs so they always stay visible.
  //  - 'scroll': keep tabs at full width and scroll the strip (mouse wheel +
  //    left/right arrow buttons) to reach off-screen tabs.
  //  - 'fixed' (default): give every tab the same width (fixedTabWidth) and
  //    scroll the strip once tabs overflow, same scroll affordance as 'scroll'.
  tabSizingMode: 'shrink' | 'scroll' | 'fixed';
  // Tab width in px used only when tabSizingMode is 'fixed'. Clamped 60-300.
  fixedTabWidth: number;
  // When true, a terminal opened by the MCP tool or HTTP API activates (focuses)
  // its new tab. When false (default), the new tab appears in the background so an
  // agent's terminal does not interrupt the tab the user is working in. Splits
  // opened via API/MCP never change focus regardless of this flag.
  activateTabOnApiCreate: boolean;
  // Selected terminal ANSI color schema id (see store/colorSchemas.ts). Applied
  // live to every open terminal and to new tabs.
  colorSchemaId: string;
  // Opacity (0-100%) applied to a tab's non-focused panes so the focused pane
  // stands out. 100 = no dimming. Only visible when a tab has more than one
  // pane (a solo pane is always the focused one, so it's never dimmed).
  nonFocusedPaneOpacity: number;
  // Per-coding-agent color schema overrides: agent label (codex/claude/…) →
  // colorSchemaId. Highest-priority override — while a mapped agent runs in a
  // pane, that pane adopts this scheme over its tab/global schema. Global and
  // persisted; see docs/plan/007-agent-color-schemes-plan.md.
  agentColorSchemes: Record<string, string>;
  // Saved reusable terminal inputs (plan/029), shown in the context menu's Snippets flyout
  // and the Settings "Snippets" panel. Persisted via config.json (`settings.snippets`),
  // applies live — no Save button for this category.
  snippets: Snippet[];
  // How the Snippets flyout groups its BROWSE list (see SnippetsViewMode). Persisted
  // rather than kept in component state: the flyout is rebuilt from scratch on every
  // open, so anything held locally would silently reset to the default each time.
  snippetsViewMode: SnippetsViewMode;
  snippetsSortMode: SnippetSortMode;
  // Backlog 011: command history suggestion popup (capture + popup). Default on.
  // Independent of scrollback history persistence (backlog 009).
  commandSuggestions: boolean;
  // What the mouse wheel does in Canvas Mode (see CanvasWheelMode for the full rule):
  //  - 'zoom' (default): the wheel zooms the canvas, and Ctrl/Cmd+wheel passes through to the
  //    terminal under the pointer, where it zooms that terminal's font.
  //  - 'scroll': the wheel scrolls the canvas and Ctrl/Cmd+wheel zooms it. Font zoom keeps the
  //    chord inside the terminal that holds the keyboard, so editing one is unaffected.
  // Canvas Mode only — a wheel in a normal pane is untouched by this setting either way.
  canvasWheelMode: CanvasWheelMode;
  // How a canvas NODE reports that a process inside it is producing output (plan/023):
  //  - 'pulse' (default): the header band, bright/dim once a second — matches the tab strip's
  //    default. Like the sweep, it survives the chip tier.
  //  - 'sweep': a gradient band steps across the node header, 5 moves a second.
  //  - 'dot': a small status light in the title area — muted when idle, accent-coloured and
  //    blinking when busy. Nothing renders at the chip tier.
  // Canvas Mode only, and NODES only — the sidebar's row icon blinks either way.
  canvasBusyCue: CanvasBusyCue;
  // How a tab in the strip shows that its process is producing output (see tabRunningCue.ts):
  // 'pulse' (default, bright/dim once a second), 'animated' (a stepped sweep), 'static' (the
  // band, parked), or 'off'.
  tabRunningCue: TabRunningCue;
  // Sparse map of shortcutActions.ts actionId -> user-chosen combo string.
  // Absent key = use that action's registry default. See
  // docs/041-keyboard-shortcuts-customization-design.md.
  customKeybindings: Record<string, string>;
  // Plan 010 (peering): when true, closing the last window hides the app to the
  // system tray and keeps the process alive so peering keeps running in the
  // background; when false (default), closing the last window exits the app.
  // Persisted + mirrored into the Rust AppState via setKeepRunningInBackground.
  keepRunningInBackground: boolean;
  // Plan 047: when true (default), a shell spawned while HTTP_PROXY/HTTPS_PROXY is set
  // gets NO_PROXY with localhost appended, so an agent inside it reaches the MCP
  // server directly instead of through a corporate web gateway. Persisted + mirrored
  // into the Rust AppState via setExemptLoopbackFromProxy; applies to new terminals.
  exemptLoopbackFromProxy: boolean;
  // Launch TermFlow automatically at OS login (Windows Run key, macOS LaunchAgent,
  // Linux autostart .desktop) via tauri-plugin-autostart. NOT persisted to config.json
  // — the OS registration is the source of truth; this field mirrors isEnabled() for
  // the toggle UI and is hydrated from the plugin on the Settings page.
  launchAtLogin: boolean;
  // Notifications (Stream 1) — all opt-in (default off), independently configurable.
  // In-app SOUND chime when a background tab rings the unseen-activity bell.
  notifySoundEnabled: boolean;
  // In-app TOAST when a background tab rings the bell.
  notifyToastEnabled: boolean;
  // OS/native notification when a background tab rings the bell AND no app window is
  // focused (the focus check is done app-wide in the backend).
  notifyOsEnabled: boolean;
  // "Open in TermFlow" file-manager (Explorer/Nautilus/KDE) folder context-menu entry.
  // OS-owned (registry / desktop files); this mirrors is_installed for the toggle UI,
  // NOT persisted to config.json. macOS is bundle-provided.
  fileManagerIntegration: boolean;
  // EULA acceptance: the EULA version the user last accepted (persisted to config.json).
  // `null` = never accepted → the first-run acceptance modal shows. When it differs from
  // CURRENT_EULA_VERSION (a material EULA change), the modal re-appears.
  eulaAcceptedVersion: string | null;
  // False until config.json has been read at boot, so the acceptance modal doesn't flash
  // before we know whether the user already accepted.
  eulaHydrated: boolean;
}

const defaultTheme: Theme = {
  name: 'Dark',
  backgroundColor: '#141414',
  foregroundColor: '#cccccc',
  cursorColor: '#ffffff',
  selectionBackground: '#3a3d41',
  colors: [
    '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
    '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff'
  ],
};

const initialState: SettingsState = {
  shellProfiles: [],
  defaultProfile: '',
  theme: defaultTheme,
  fontSize: 14,
  fontFamily: 'Consolas, "Courier New", monospace',
  fontWeight: '400',
  fontWeightBold: '700',
  cursorStyle: 'block',
  cursorBlink: true,
  scrollback: 1000,
  closeTabOnProcessExit: false,
  smartCtrlC: true,
  enhancedKeyboard: true,
  kittyGraphics: true,
  sixelGraphics: true,
  defaultEditor: '',
  tabSizingMode: 'fixed',
  fixedTabWidth: 150,
  activateTabOnApiCreate: false,
  colorSchemaId: DEFAULT_COLOR_SCHEMA_ID,
  nonFocusedPaneOpacity: 50,
  agentColorSchemes: {},
  snippets: [],
  snippetsViewMode: 'flat',
  snippetsSortMode: 'lastUsed',
  commandSuggestions: true,
  canvasWheelMode: 'zoom',
  canvasBusyCue: 'pulse',
  tabRunningCue: 'pulse',
  customKeybindings: {},
  keepRunningInBackground: false,
  exemptLoopbackFromProxy: true,
  launchAtLogin: false,
  notifySoundEnabled: false,
  notifyToastEnabled: false,
  notifyOsEnabled: false,
  fileManagerIntegration: false,
  eulaAcceptedVersion: null,
  eulaHydrated: false,
};

/** Optional fields on a Snippet — the only ones an update may CLEAR. */
const CLEARABLE_SNIPPET_KEYS = ['label', 'folder', 'tags'] as const;

/**
 * Persist the snippets collection from inside a reducer.
 *
 * `current()` takes a DEEP plain snapshot; a shallow `map(s => ({ ...s }))` does not.
 * The shallow form copies `s.tags` BY REFERENCE, and that reference is a child Immer
 * draft whose proxy Immer revokes the moment the reducer returns. `setConfigValue`
 * serialises asynchronously, so by the time it reads `tags` it throws
 * "Cannot perform 'get' on a proxy that has been revoked" — and `updateConfig`
 * swallows that, so nothing ever reaches config.json.
 *
 * Measured, not inferred (round-1 review D-01): with one snippet carrying `tags` — an
 * EMPTY array is enough — updateSnippet, renameSnippetFolder and removeSnippet each
 * produced an unstringifiable snapshot. Snippets with no `tags` key were unaffected,
 * which is exactly why the shallow version looked correct in every test whose fixture
 * omitted tags. And because the whole array is one payload, a single tagged snippet
 * takes every untagged one down with it.
 *
 * `addSnippet` happened to be safe (a pushed action payload is never drafted), which is
 * why this must live in one helper rather than be judged per reducer.
 */
function persistSnippets(snippets: Snippet[]): void {
  if (!window.electronAPI) return;
  window.electronAPI.setConfigValue('snippets', isDraft(snippets) ? current(snippets) : snippets);
}

const settingsSlice = createSlice({
  name: 'settings',
  initialState,
  reducers: {
    setShellProfiles: (state, action: PayloadAction<ShellProfile[]>) => {
      state.shellProfiles = action.payload;

      // Set default profile if not set
      if (!state.defaultProfile && action.payload.length > 0) {
        state.defaultProfile = action.payload[0].id;
      }
    },

    updateShellProfile: (state, action: PayloadAction<{ id: string; changes: Partial<ShellProfile> }>) => {
      const { id, changes } = action.payload;
      const profileIndex = state.shellProfiles.findIndex(p => p.id === id);
      if (profileIndex !== -1) {
        state.shellProfiles[profileIndex] = { ...state.shellProfiles[profileIndex], ...changes };
        // TODO: Save to backend if needed, though shell profiles are usually system-detected. 
        // We might want to save *overrides* in a local config file.
      }
    },

    setDefaultProfile: (state, action: PayloadAction<string>) => {
      state.defaultProfile = action.payload;
      // Also save to config file
      if (window.electronAPI) {
        window.electronAPI.setDefaultProfile(action.payload);
      }
    },

    updateTheme: (state, action: PayloadAction<Partial<Theme>>) => {
      state.theme = { ...state.theme, ...action.payload };
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setTheme(state.theme);
      }
    },

    setFontSize: (state, action: PayloadAction<number>) => {
      state.fontSize = Math.max(8, Math.min(32, action.payload));
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('fontSize', state.fontSize);
      }
    },

    setFontFamily: (state, action: PayloadAction<string>) => {
      state.fontFamily = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('fontFamily', state.fontFamily);
      }
    },

    setFontWeight: (state, action: PayloadAction<TerminalFontWeight>) => {
      state.fontWeight = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('fontWeight', state.fontWeight);
      }
    },

    setFontWeightBold: (state, action: PayloadAction<TerminalFontWeight>) => {
      state.fontWeightBold = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('fontWeightBold', state.fontWeightBold);
      }
    },

    setCursorStyle: (state, action: PayloadAction<'block' | 'underline' | 'bar'>) => {
      state.cursorStyle = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('cursorStyle', state.cursorStyle);
      }
    },

    setCursorBlink: (state, action: PayloadAction<boolean>) => {
      state.cursorBlink = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('cursorBlink', state.cursorBlink);
      }
    },

    setScrollback: (state, action: PayloadAction<number>) => {
      state.scrollback = Math.max(100, Math.min(10000, action.payload));
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('scrollback', state.scrollback);
      }
    },

    setCloseTabOnProcessExit: (state, action: PayloadAction<boolean>) => {
      state.closeTabOnProcessExit = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('closeTabOnProcessExit', state.closeTabOnProcessExit);
      }
    },

    setSmartCtrlC: (state, action: PayloadAction<boolean>) => {
      state.smartCtrlC = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('smartCtrlC', state.smartCtrlC);
      }
    },

    setEnhancedKeyboard: (state, action: PayloadAction<boolean>) => {
      state.enhancedKeyboard = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('enhancedKeyboard', state.enhancedKeyboard);
      }
    },

    setKittyGraphics: (state, action: PayloadAction<boolean>) => {
      state.kittyGraphics = action.payload;
      // Plan 073 (F9): live-push across all cached terminals immediately.
      setKittyGraphicsGlobally(state.kittyGraphics);
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('kittyGraphics', state.kittyGraphics);
      }
    },

    setSixelGraphics: (state, action: PayloadAction<boolean>) => {
      state.sixelGraphics = action.payload;
      // Plan 074: live-push across all cached terminals immediately.
      setSixelGraphicsGlobally(state.sixelGraphics);
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('sixelGraphics', state.sixelGraphics);
      }
    },

    setDefaultEditor: (state, action: PayloadAction<string>) => {
      state.defaultEditor = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('defaultEditor', state.defaultEditor);
      }
    },

    setTabSizingMode: (state, action: PayloadAction<'shrink' | 'scroll' | 'fixed'>) => {
      state.tabSizingMode = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('tabSizingMode', state.tabSizingMode);
      }
    },

    setFixedTabWidth: (state, action: PayloadAction<number>) => {
      state.fixedTabWidth = Math.max(60, Math.min(300, action.payload));
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('fixedTabWidth', state.fixedTabWidth);
      }
    },

    setActivateTabOnApiCreate: (state, action: PayloadAction<boolean>) => {
      state.activateTabOnApiCreate = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('activateTabOnApiCreate', state.activateTabOnApiCreate);
      }
    },

    setColorSchema: (state, action: PayloadAction<string>) => {
      state.colorSchemaId = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('colorSchemaId', state.colorSchemaId);
      }
    },

    setNonFocusedPaneOpacity: (state, action: PayloadAction<number>) => {
      state.nonFocusedPaneOpacity = Math.max(0, Math.min(100, action.payload));
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('nonFocusedPaneOpacity', state.nonFocusedPaneOpacity);
      }
    },

    setCommandSuggestions: (state, action: PayloadAction<boolean>) => {
      state.commandSuggestions = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('commandSuggestions', state.commandSuggestions);
      }
    },

    setCanvasWheelMode: (state, action: PayloadAction<CanvasWheelMode>) => {
      state.canvasWheelMode = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('canvasWheelMode', state.canvasWheelMode);
      }
    },

    setCanvasBusyCue: (state, action: PayloadAction<CanvasBusyCue>) => {
      state.canvasBusyCue = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('canvasBusyCue', state.canvasBusyCue);
      }
    },

    setTabRunningCue: (state, action: PayloadAction<TabRunningCue>) => {
      state.tabRunningCue = action.payload;
      // Save to config file
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('tabRunningCue', state.tabRunningCue);
      }
    },

    // Bulk-replace the whole agent→schema map. Persists like the other setters
    // (used on config load — re-persisting the loaded value is idempotent, same
    // as setColorSchema/setFontSize — and on Settings "Discard Changes" revert).
    setAgentColorSchemes: (state, action: PayloadAction<Record<string, string>>) => {
      state.agentColorSchemes = action.payload;
      if (window.electronAPI) {
        // Snapshot to a plain object — `state.agentColorSchemes` is a live Immer
        // draft that is revoked once this reducer returns, and setConfigValue's
        // async JSON.stringify would then throw "proxy has been revoked" (silently
        // swallowed by updateConfig → the map never persisted, lost on restart).
        window.electronAPI.setConfigValue('agentColorSchemes', { ...state.agentColorSchemes });
      }
    },

    setAgentColorScheme: (state, action: PayloadAction<{ agent: string; colorSchemaId: string }>) => {
      state.agentColorSchemes[action.payload.agent] = action.payload.colorSchemaId;
      if (window.electronAPI) {
        // Snapshot to a plain object — `state.agentColorSchemes` is a live Immer
        // draft that is revoked once this reducer returns, and setConfigValue's
        // async JSON.stringify would then throw "proxy has been revoked" (silently
        // swallowed by updateConfig → the map never persisted, lost on restart).
        window.electronAPI.setConfigValue('agentColorSchemes', { ...state.agentColorSchemes });
      }
    },

    removeAgentColorScheme: (state, action: PayloadAction<{ agent: string }>) => {
      delete state.agentColorSchemes[action.payload.agent];
      if (window.electronAPI) {
        // Snapshot to a plain object — `state.agentColorSchemes` is a live Immer
        // draft that is revoked once this reducer returns, and setConfigValue's
        // async JSON.stringify would then throw "proxy has been revoked" (silently
        // swallowed by updateConfig → the map never persisted, lost on restart).
        window.electronAPI.setConfigValue('agentColorSchemes', { ...state.agentColorSchemes });
      }
    },

    setSnippetsViewMode: (state, action: PayloadAction<SnippetsViewMode>) => {
      state.snippetsViewMode = action.payload;
      // Not routed through `persistSnippets` — that helper exists for the `snippets`
      // ARRAY, whose Immer draft has to be unwrapped before it can be stringified. A
      // string has no such hazard, and reusing the helper would imply one.
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('snippetsViewMode', state.snippetsViewMode);
      }
    },

    setSnippetsSortMode: (state, action: PayloadAction<SnippetSortMode>) => {
      state.snippetsSortMode = action.payload;
      // Like the view mode above, this scalar has none of the nested Immer-draft hazard
      // `persistSnippets` exists to solve for the snippets array.
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('snippetsSortMode', state.snippetsSortMode);
      }
    },

    // Bulk-replace the whole snippets list (hydration, import, D9).
    setSnippets: (state, action: PayloadAction<Snippet[]>) => {
      state.snippets = action.payload;
      persistSnippets(state.snippets);
    },

    addSnippet: (state, action: PayloadAction<Snippet>) => {
      state.snippets.push(action.payload);
      persistSnippets(state.snippets);
    },

    // Merges `patch` into the matching record; no-op on an unknown id.
    updateSnippet: (state, action: PayloadAction<{ id: string; patch: Partial<Snippet> }>) => {
      const target = state.snippets.find((s) => s.id === action.payload.id);
      if (!target) return;
      // An explicit `undefined` in the patch means CLEAR THIS FIELD, not "leave it
      // alone" — that distinction is the whole of review finding D-04, where a user
      // could not remove a label, unfile a snippet or drop its tags. Object.assign
      // cannot express it: it writes `undefined` in, leaving a key that is present in
      // memory and absent once serialised. Deleting keeps the two identical.
      // Only the optional fields are clearable; a stray `undefined` for `id`, `text`
      // or `createdAt` is ignored rather than corrupting the record.
      const rec = target as unknown as Record<string, unknown>;
      for (const [k, v] of Object.entries(action.payload.patch)) {
        if (v !== undefined) rec[k] = v;
        else if ((CLEARABLE_SNIPPET_KEYS as readonly string[]).includes(k)) delete rec[k];
      }
      target.updatedAt = Date.now();
      persistSnippets(state.snippets);
    },

    recordSnippetUse: (state, action: PayloadAction<string>) => {
      const target = state.snippets.find((s) => s.id === action.payload);
      if (!target) return;
      target.usageCount = (target.usageCount ?? 0) + 1;
      target.lastUsedAt = Date.now();
      persistSnippets(state.snippets);
    },

    removeSnippet: (state, action: PayloadAction<string>) => {
      state.snippets = state.snippets.filter((s) => s.id !== action.payload);
      persistSnippets(state.snippets);
    },

    // Bulk rename: every snippet whose folder === `from` moves to `to`. `to === ''`
    // unfiles them (consequence of D6 — folder is just a repeated string on the item).
    renameSnippetFolder: (state, action: PayloadAction<{ from: string; to: string }>) => {
      const { from, to } = action.payload;
      for (const s of state.snippets) {
        if (s.folder === from) {
          if (to === '') delete s.folder;
          else s.folder = to;
        }
      }
      persistSnippets(state.snippets);
    },

    // Bulk-replace the whole keybindings map. Used on config-load hydration
    // (App.tsx) and as the discard-revert target from the Shortcuts settings
    // category's dirty-tracking baseline.
    setCustomKeybindings: (state, action: PayloadAction<Record<string, string>>) => {
      state.customKeybindings = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('customKeybindings', { ...state.customKeybindings });
      }
    },

    setCustomKeybinding: (state, action: PayloadAction<{ actionId: string; combo: string }>) => {
      state.customKeybindings[action.payload.actionId] = action.payload.combo;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('customKeybindings', { ...state.customKeybindings });
      }
    },

    resetCustomKeybinding: (state, action: PayloadAction<string>) => {
      delete state.customKeybindings[action.payload];
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('customKeybindings', { ...state.customKeybindings });
      }
    },

    // Plan 010: toggle "keep running in background". The Rust command persists the
    // value to the shared config file AND mirrors it into the AppState atomic the
    // window-close/exit guard reads, so we do NOT also call setConfigValue here
    // (single persistence path). Optional bridge method — a no-op in the browser host.
    setKeepRunningInBackground: (state, action: PayloadAction<boolean>) => {
      state.keepRunningInBackground = action.payload;
      window.electronAPI?.setKeepRunningInBackground?.(action.payload);
    },

    // Plan 047: same single-persistence shape as setKeepRunningInBackground — the
    // Rust command writes the config file AND the atomic the spawn paths read.
    setExemptLoopbackFromProxy: (state, action: PayloadAction<boolean>) => {
      state.exemptLoopbackFromProxy = action.payload;
      window.electronAPI?.setExemptLoopbackFromProxy?.(action.payload);
    },

    // Launch-at-login: mirror the OS registration state into the store for the toggle
    // UI. NOT persisted via setConfigValue — tauri-plugin-autostart's enable()/disable()
    // owns the actual OS registration; this is only the reflected value.
    setLaunchAtLogin: (state, action: PayloadAction<boolean>) => {
      state.launchAtLogin = action.payload;
    },

    // Notification preferences (Stream 1) — persisted to config.json like other toggles.
    setNotifySoundEnabled: (state, action: PayloadAction<boolean>) => {
      state.notifySoundEnabled = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('notifySoundEnabled', state.notifySoundEnabled);
      }
    },
    setNotifyToastEnabled: (state, action: PayloadAction<boolean>) => {
      state.notifyToastEnabled = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('notifyToastEnabled', state.notifyToastEnabled);
      }
    },
    setNotifyOsEnabled: (state, action: PayloadAction<boolean>) => {
      state.notifyOsEnabled = action.payload;
      if (window.electronAPI) {
        window.electronAPI.setConfigValue('notifyOsEnabled', state.notifyOsEnabled);
      }
    },

    // "Open in TermFlow" integration: mirror the OS registration state (registry /
    // desktop files) into the store for the toggle. NOT persisted — install/uninstall
    // commands own the actual state; this is the reflected value.
    setFileManagerIntegration: (state, action: PayloadAction<boolean>) => {
      state.fileManagerIntegration = action.payload;
    },

    // Record EULA acceptance and persist it to config.json (survives restarts).
    setEulaAcceptedVersion: (state, action: PayloadAction<string>) => {
      state.eulaAcceptedVersion = action.payload;
      window.electronAPI?.setConfigValue?.(EULA_ACCEPTED_KEY, action.payload);
    },

    // Load-time hydration from config.json — set state WITHOUT re-persisting.
    hydrateEulaAcceptedVersion: (state, action: PayloadAction<string | null>) => {
      state.eulaAcceptedVersion = action.payload;
      state.eulaHydrated = true;
    },
  },
});

export const {
  setShellProfiles,
  updateShellProfile,
  setDefaultProfile,
  updateTheme,
  setFontSize,
  setFontFamily,
  setFontWeight,
  setFontWeightBold,
  setCursorStyle,
  setCursorBlink,
  setScrollback,
  setCloseTabOnProcessExit,
  setSmartCtrlC,
  setEnhancedKeyboard,
  setKittyGraphics,
  setSixelGraphics,
  setDefaultEditor,
  setTabSizingMode,
  setFixedTabWidth,
  setActivateTabOnApiCreate,
  setColorSchema,
  setNonFocusedPaneOpacity,
  setCommandSuggestions,
  setCanvasWheelMode,
  setCanvasBusyCue,
  setTabRunningCue,
  setAgentColorSchemes,
  setAgentColorScheme,
  removeAgentColorScheme,
  setSnippets,
  setSnippetsViewMode,
  setSnippetsSortMode,
  addSnippet,
  updateSnippet,
  recordSnippetUse,
  removeSnippet,
  renameSnippetFolder,
  setCustomKeybindings,
  setCustomKeybinding,
  resetCustomKeybinding,
  setKeepRunningInBackground,
  setExemptLoopbackFromProxy,
  setLaunchAtLogin,
  setNotifySoundEnabled,
  setNotifyToastEnabled,
  setNotifyOsEnabled,
  setFileManagerIntegration,
  setEulaAcceptedVersion,
  hydrateEulaAcceptedVersion,
} = settingsSlice.actions;

export default settingsSlice.reducer;
