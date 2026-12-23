/**
 * Pure, unit-testable helper for building the Tab fields used when the API/MCP
 * layer creates a new tab (see App.tsx handleAPICreateTerminalTab, Mode 0 and
 * Mode 3 — the two branches that create a brand-new tab from an API/MCP call).
 *
 * Kept free of React/Redux so the titleIsCustom decision can be tested in
 * isolation (see __tests__/apiCreatedTab.test.ts).
 */

import { paneIncarnations } from './paneIncarnations';
import { markProvisionalRecovery } from './provisionalRecovery';
import { rebuildTabs, terminalsIn } from './recoveredTabs';
import type { KeyValueStore } from './sessionKeepSet';

export interface ApiCreatedTabOptions {
  targetTabId: string;
  name?: string;
  profile?: string;
  defaultProfile?: string;
  /** Title used when no name is supplied. Defaults to `Terminal (${profile || 'default'})` (Mode 0's convention). */
  fallbackTitle?: string;
  /** shellType fallback when neither profile nor defaultProfile is set. Defaults to 'default' (Mode 0's convention; Mode 3 uses 'cmd'). */
  shellTypeFallback?: string;
  /**
   * Colour inherited from the tab of the terminal whose agent asked for this
   * one. Undefined whenever there is no caller to inherit from — see
   * `runApiCreateMode0`.
   */
  titleColor?: string;
}

export interface ApiCreatedTabFields {
  id: string;
  title: string;
  shellType: string;
  icon: string;
  titleIsCustom?: true;
  titleColor?: string;
  elevated?: true;
}

/**
 * An explicitly-supplied `name` must pin the title (titleIsCustom: true) so
 * the tab's first OSC dynamic-title event from the shell doesn't silently
 * overwrite the caller-supplied name. An empty-string name is treated the
 * same as "not supplied" (falls through to the fallback title), matching the
 * pre-existing `name || fallback` convention this replaces.
 */
export function buildApiCreatedTab(options: ApiCreatedTabOptions): ApiCreatedTabFields {
  const { targetTabId, name, profile, defaultProfile, fallbackTitle, shellTypeFallback = 'default', titleColor } = options;

  const tab: ApiCreatedTabFields = {
    id: targetTabId,
    title: name || fallbackTitle || `Terminal (${profile || 'default'})`,
    shellType: profile || defaultProfile || shellTypeFallback,
    icon: '🖥️',
  };

  if (name) {
    tab.titleIsCustom = true;
  }

  // Assigned only when there IS a colour, matching how the reducers represent
  // an uncoloured tab: `setTabTitleColor` and `updateTabMeta` DELETE the field
  // rather than assigning undefined. Persistence would not tell the two apart
  // (`durableTab` copies the field unconditionally and JSON drops undefined),
  // but an own key is still visible to spreads and `in` checks, so keeping one
  // representation is worth the two lines.
  if (titleColor) {
    tab.titleColor = titleColor;
  }

  return tab;
}

/** The three ids an `api:createTerminalTab` event can carry. */
export interface ApiCreateIds {
  /** Backend PTY id (`pc-*`) to bind the pane to. */
  processId?: string;
  /**
   * Renderer pane-tree leaf. Always `tm-*` since design 014 — tab root, split
   * pane and API-created terminal alike; the leaf never carries its tab's id.
   * Root/solo/split comes only from the pane tree, never from the prefix.
   */
  leafId?: string;
  /** The tab that owns the leaf (`tb-*`). */
  owningTabId?: string;
}

/**
 * Disambiguate the event payload. `terminalId` on THIS event has always been the
 * backend PROCESS id (api_server.rs `create_terminal` emit), unlike a REST
 * response where it is the leaf — which is exactly why P0-A added the explicit
 * `processId` / `rendererTerminalId` / `owningTabId` keys. The legacy keys are
 * still read so an event from an older backend does not crash — but review 099
 * T2-F3 found that "keeps working" was too strong a claim for a legacy SPLIT
 * event: see the leafId fallback below for the corrected (degraded, not
 * regressed) behaviour.
 */
export function resolveApiCreateIds(detail: {
  terminalId?: string;
  tabId?: string;
  processId?: string;
  rendererTerminalId?: string;
  owningTabId?: string;
}): ApiCreateIds {
  const owningTabId = detail.owningTabId ?? detail.tabId;
  const processId = detail.processId ?? detail.terminalId;
  return {
    processId,
    // Before P0-A no leaf was sent. Every consumer of `leafId` (App.tsx Mode 1
    // and Mode 2) is minting a NEW sibling pane in a tab that already has an
    // occupied root pane — and falling back to `owningTabId` would hand that new
    // pane a TAB id as its leaf. Pre-014 that collided with the root's own leaf
    // (App.tsx rebinds it in TerminalService and inserts a second pane-tree node
    // carrying it, corrupting both the root's PTY mapping and the tree's identity
    // uniqueness — review 099 T2-F3); post-014 it instead plants a `tb-` in the
    // one id space design 014 cleared of them. Both are wrong. Fall back to the
    // unique `processId` instead: this reproduces the exact pre-P0-A behaviour, where
    // a process id briefly doubles as a leaf until StateManager.sanitizeLayoutData
    // remaps it to a fresh `tm-*` on the next restore (design 011 §6) — a known,
    // already-handled degradation, not a fresh collision. `owningTabId` remains
    // the final fallback only for the no-ids-at-all case.
    leafId: detail.rendererTerminalId ?? processId ?? owningTabId,
    owningTabId,
  };
}

/**
 * Dependencies `runApiCreateMode0` needs from its caller, injected so the
 * function is unit-testable without mounting `App.tsx` or its IPC/store
 * plumbing. Production (`App.tsx handleAPICreateTerminalTab`) supplies real
 * store/terminalService bindings; tests supply a real Redux store's dispatch
 * plus lightweight fakes for the rest.
 */
export interface ApiCreateMode0Deps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatch: (action: any) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  generateId: (prefix: any) => string;
  defaultProfile?: string;
  /** Bind the backend PTY to the pane's leaf id — same role as
   *  `terminalService.registerExistingTerminal`. */
  registerExistingTerminal: (leafId: string, processId: string) => void;
  /** The module-scoped `window.tabPanes` map (or a test double for it). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tabPanes: Record<string, any>;
  /** True if a tab with this id already exists in the store. */
  tabExists: (id: string) => boolean;
  activateOnApiCreate: boolean;
  tabCount: number;
  /** Fired once the UI tab is ready — mirrors the `api:terminalTabCreated`
   *  IPC notify. Optional so tests that don't care can omit it. */
  notifyTabCreated?: (payload: { terminalId?: string; tabId: string; name?: string }) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addTab: (tab: any) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addTabTree: (payload: { tabId: string; tree: any }) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setActiveTab: (tabId: string) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setActiveTabId: (tabId: string) => any;
  /**
   * "What colour does the tab owning this terminal wear" — production passes
   * `store/titleColor.ts`'s `terminalTitleColor` bound to the live store. Which
   * terminal to ask about is decided HERE rather than by the caller, so the
   * choice is covered by this function's tests.
   *
   * REQUIRED deliberately. The one hop these tests cannot reach is App.tsx
   * handing this resolver over; an optional dep would let that wiring be
   * dropped with the whole suite still green, which is precisely how Mode 0
   * came to have no colour in the first place. Required makes the omission a
   * typecheck failure. Return undefined for "no colour", never omit the dep.
   */
  titleColorForTerminal: (terminalId?: string) => string | undefined;
}

/** The renderer-only Mode 3 fallback: a fresh local leaf, not the caller's pane. */
export function buildApiFallbackPane(paneId: string, tabId: string, name: string | undefined, shellType: string) {
  return {
    id: paneId, type: 'terminal' as const, terminalId: tabId,
    name: name || 'API Terminal', shellType, apiCreated: true as const,
  };
}

export interface ApiCreateMode0Result {
  targetTabId: string;
  /** The leaf the pane tree's root node ends up carrying — always a `tm-*`,
   *  never the tab's own id (design 014 §A1). */
  leafId?: string;
  paneTree: {
    id: string;
    type: 'terminal';
    terminalId?: string;
    name?: string;
    shellType?: string;
    sessionKey?: string;
    elevated?: true;
    apiCreated?: true;
  };
}

/**
 * Mode 0 of `api:createTerminalTab`: create a brand-new UI tab for a
 * backend-spawned terminal that has no open UI tab yet (e.g. an agent created
 * it via the API/MCP). Extracted from `App.tsx handleAPICreateTerminalTab` so
 * it can be exercised directly by a test that drives the REAL code path
 * (review 109 MEDIUM) instead of hand-assembling the tree/registration the
 * production ordering is supposed to produce.
 *
 * Mirrors `App.tsx` exactly: seed the window `tabPanes` map AND dispatch
 * `addTabTree` in the SAME synchronous block as `addTab`, before returning —
 * that ordering is what keeps `TerminalContainer`'s default-seed effect from
 * ever replacing this tab's `tm-*` leaf with a seed of its own.
 */
export function runApiCreateMode0(
  detail: {
    name?: string;
    profile?: string;
    processId?: string;
    terminalId?: string;
    rendererTerminalId?: string;
    owningTabId?: string;
    tabId?: string;
    /** A pending pty-host session to adopt rather than a process already registered here. */
    sessionKey?: string;
    elevated?: boolean;
    /**
     * The terminal whose agent asked for this spawn (`getCallerId()` in the MCP
     * sidecar, resolved to a renderer leaf by the backend). Absent when the tool
     * was called with `connectToCaller: false`, or by a REST client that is not
     * a terminal at all.
     */
    parentTerminalId?: string;
    /** The caller tab's mirrored colour, for a target window that does not hold the caller leaf. */
    parentTitleColor?: string | null;
  },
  deps: ApiCreateMode0Deps,
): ApiCreateMode0Result {
  const { name, profile } = detail;
  const { processId: terminalId, leafId, owningTabId } = resolveApiCreateIds(detail);
  const tabId = owningTabId;

  const targetTabId = tabId || deps.generateId('tb');

  // Bind the backend PTY to the LEAF id (the `tm-*` the pane tree below is
  // given), not to the tab id — must match the pane tree's terminalId or
  // TerminalPane's mount effect finds no registered process and spawns a
  // duplicate PTY.
  if (!detail.sessionKey && leafId && terminalId) {
    deps.registerExistingTerminal(leafId, terminalId);
  }

  // A brand-new tab has no colour of its own, so the group it belongs to can
  // only come from the terminal that asked for it. Whole-tab detach already
  // carries the colour across windows for the same reason: being spawned
  // elsewhere should not change which group a terminal reads as.
  const titleColor = deps.titleColorForTerminal(detail.parentTerminalId) || detail.parentTitleColor || undefined;

  const elevatedRecovery = !!detail.sessionKey && detail.elevated === true;
  const newTab = buildApiCreatedTab({ targetTabId, name, profile, defaultProfile: deps.defaultProfile, titleColor });
  if (elevatedRecovery) newTab.elevated = true;

  const paneTree: ApiCreateMode0Result['paneTree'] = {
    id: deps.generateId('pn'),
    type: 'terminal',
    terminalId: leafId,
    name: name || 'Terminal',
    shellType: profile || deps.defaultProfile || 'default',
    sessionKey: detail.sessionKey,
  };
  if (elevatedRecovery) paneTree.elevated = true;
  // Prepare before the tab is renderable, including exact-key recovery panes.
  if (leafId) paneIncarnations.prepare([{ paneId: paneTree.id, leaf: leafId, restore: !!detail.sessionKey, override: detail.sessionKey }]);

  // plan 048 — an API/MCP spawn, unless this is `surface_host_orphans` adopting a session whose
  // tab was lost: that is RECOVERY of a terminal of unknown origin, which reads as main.
  if (!detail.sessionKey) paneTree.apiCreated = true;

  // Only surface_host_orphans produces this event shape. Persisted/migrated
  // panes may also carry sessionKey, so record the event provenance separately.
  if (detail.sessionKey && leafId) {
    markProvisionalRecovery(leafId);
  }

  // Seed the window map (API/persistence) BEFORE the tab enters the `tabs`
  // slice below. The authoritative Redux tree (`addTabTree`) is dispatched
  // AFTER `addTab`, not before — TerminalContainer only ever observes both
  // in the same synchronous turn, so no render sees the tab without a tree.
  deps.tabPanes[targetTabId] = paneTree;

  const shouldActivate = (!elevatedRecovery && deps.activateOnApiCreate) || deps.tabCount === 0;
  deps.dispatch(deps.addTab({ ...newTab, isActive: shouldActivate }));
  deps.dispatch(deps.addTabTree({ tabId: targetTabId, tree: paneTree }));
  if (shouldActivate) {
    deps.dispatch(deps.setActiveTab(targetTabId));
    deps.dispatch(deps.setActiveTabId(targetTabId));
  }

  deps.notifyTabCreated?.({ terminalId, tabId: targetTabId, name });

  return { targetTabId, leafId, paneTree };
}

export type RecoveredSession = Parameters<typeof runApiCreateMode0>[0];

/**
 * Show the live pty-host sessions no pane claims. Those a saved session remembers come
 * back in the tabs and splits they were in; any other gets a tab of its own (Mode 0).
 */
export function runRecoveredSessions(
  details: RecoveredSession[],
  deps: ApiCreateMode0Deps & { storage: KeyValueStore },
): void {
  const byLeaf = new Map(details.map(detail => [resolveApiCreateIds(detail).leafId!, detail]));
  const { rebuilt, unknown } = rebuildTabs(
    [...byLeaf].map(([terminalId, d]) => ({ terminalId, sessionKey: d.sessionKey!, elevated: d.elevated === true })),
    deps.storage,
    { tabExists: deps.tabExists, generateId: deps.generateId },
  );
  let { tabCount } = deps;
  for (const { tab, tree } of rebuilt) {
    // The same order as Mode 0, for the same reasons.
    const panes = terminalsIn(tree);
    paneIncarnations.prepare(panes.map(p => ({ paneId: p.id, leaf: p.terminalId!, restore: true, override: p.sessionKey })));
    panes.forEach(p => markProvisionalRecovery(p.terminalId!));
    deps.tabPanes[tab.id] = tree;
    const first = tabCount++ === 0;
    deps.dispatch(deps.addTab({ ...tab, isActive: first }));
    deps.dispatch(deps.addTabTree({ tabId: tab.id, tree }));
    if (first) {
      deps.dispatch(deps.setActiveTab(tab.id));
      deps.dispatch(deps.setActiveTabId(tab.id));
    }
    panes.forEach(p => deps.notifyTabCreated?.({ terminalId: p.terminalId, tabId: tab.id, name: p.name }));
  }
  for (const { terminalId } of unknown) runApiCreateMode0(byLeaf.get(terminalId)!, { ...deps, tabCount: tabCount++ });
}
