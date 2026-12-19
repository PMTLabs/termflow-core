export * from './broadcast';
export { TerminalEngine, DEFAULT_THEME } from './TerminalEngine';
export type { RelocationResult } from './TerminalEngine';
/** The URL matcher shared by `WebLinksAddon` and `getLinkAt`, and the two line scanners built
 *  on it — exported so their tests assert the real patterns rather than copies. */
export {
  URL_RE, findUrlLinks, findPathLinks, linkAtIndex, pointToCell, cellToStringIndex,
} from './TerminalEngine';
export type { UrlLinkMatch, RenderedTerminalBox, CellAddressableLine } from './TerminalEngine';
/** The find-shortcut predicate, exported for the CANVAS OVERLAY — where the engine wires no
 *  listener at all (chromeless host), so the overlay binds its own and must ask the same
 *  question the engine asks. A second copy in the renderer is the whole defect this export
 *  exists to prevent. */
export { isFindShortcut } from './TerminalEngine';
export {
  terminalCache,
  pasteToTerminal,
  cleanupTerminalCache,
  resetTerminalRendering,
  disableWebGLGlobally,
  enableWebGLGlobally,
  refreshGlyphAtlases,
  applyColorSchemaGlobally,
  applyColorSchemaToTerminals,
  setAgentColorLock,
  getTerminalScreenFingerprint,
  areTerminalScreenFingerprintsEqual,
  hasTerminalPendingWrites,
  flushTerminalLiveWrites,
  drainTerminalWrites,
  setKittyGraphicsGlobally,
  setSixelGraphicsGlobally,
  syncWindowOptions,
} from './cache';
export { KittyGraphicsController } from './kittyGraphics';
export type { KittyGraphicsControllerOptions, KittyControlParams, KittyPlacement, KittyStoredImage } from './kittyGraphics';
export { SixelGraphicsController } from './sixelGraphics';
export type { SixelGraphicsControllerOptions, SixelPlacement, SixelStoredImage } from './sixelGraphics';
export type { TerminalScreenFingerprint } from './cache';
export { shouldBlockColorOsc, COLOR_OSC_CODES } from './colorGuard';
export { isWebGLGloballyDisabled } from './webgl';
export { redactSecrets } from './redactSecrets';
/** Scrollbar ▲/▼ buttons (plan 046): the patched xterm scrollbar emits this event; the engine
 *  wires it per mount, and any OTHER host that opens its own `Terminal` (PlaybackViewer) must
 *  wire it too or its arrows are inert. */
export { wireScrollbarArrows, SCROLLBAR_ARROW_EVENT } from './scrollbarArrows';
export type { ScrollbarArrowTerminal } from './scrollbarArrows';
export {
  HeuristicCapture,
  decideSuggestKey,
} from './commandCapture';
export type {
  SuggestAction,
  SuggestPopupState,
  CommandBoundaryTracker,
} from './commandCapture';
export type {
  TerminalBridge,
  TerminalEngineOptions,
  TerminalSnapshot,
  TerminalSearchOptions,
  TerminalSearchResult,
  Disposable,
  ContextMenuActions,
  TerminalLinkHit,
  PromptGate,
  PromptMarkKind,
  PromptMarkState,
} from './types';
export type { KeyboardProtocolStateData } from './keyboardProtocol';
export {
  EndedRegionTracker,
  setEndedRegionColorsFor,
  registerEndedRegionTracker,
  unregisterEndedRegionTracker,
} from './endedRegions';

// design/013 (P0-C) — the render-policy surface Canvas Mode consumes.
export {
  setTerminalRenderPolicy,
  getTerminalRenderPolicy,
  countActiveWebGLAddons,
  setCanvasWebGLBudget,
  releaseCanvasWebGLBudget,
  getCanvasWebGLBudget,
  webglAllowedAtCreation,
  disposeOrphanedWebGLAddon,
  // Quarantine diagnostics (design/013 D4, review 124). Exported so a diagnostic
  // surface can report contexts we failed to free — an under-count here is the
  // one direction the WebGL budget must never fail in, so it must be observable.
  getQuarantinedWebGLAddonCount,
  hasLayoutBox,
  fitIfLaidOut,
  // The browser's per-renderer WebGL ceiling. Exported so a diagnostic can report how
  // close this window is to it — going over does not error, it evicts the oldest context.
  MAX_WEBGL_PER_RENDERER,
} from './renderPolicy';
export type { RenderPolicy } from './renderPolicy';
export {
  reconcileRenderPolicies,
  snapshotRenderPolicies,
  restoreRenderPolicies,
} from './renderPolicyReconciler';
export type { RenderPolicySnapshot, ReconcileInput, ReconcileResult } from './renderPolicyReconciler';
