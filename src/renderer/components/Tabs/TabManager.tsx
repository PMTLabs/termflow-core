import { paneIncarnations, describePanes } from '../../services/paneIncarnations';
import { captureWorkspace, isCurrentWorkspace } from '../../services/workspaceReplacement';
import React, { useCallback, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { store, RootState, AppDispatch } from '../../store';
import { removeTab, setActiveTab, reorderTabs } from '../../store/slices/tabsSlice';
import { setShowLayoutManager } from '../../store/slices/layoutsSlice';
import { NewTabDropdown } from '../NewTabDropdown';
import { cleanupTerminalCache } from '../Terminal/TerminalDisplay';
import { TabContextMenu } from './TabContextMenu';
import { TabRenamePopup } from './TabRenamePopup';
import { terminalService } from '../../services/TerminalService';
import { ConfirmDialog } from '../UI/ConfirmDialog';
import { BellIcon } from '../UI/BellIcon';
import { CloseSummary } from './CloseSummary';
import {
  computeAffectedTabs,
  filterMeaningfulProcesses,
  collectTabCloseTerminalIds,
} from '../../services/closeTabs';
import type { CloseKind } from '../../services/closeTabs';
import { findLeaf, getAllTerminalIds, getSelectedPaneId } from '../../store/slices/paneTreeOps';
import { AutomationArmedForTerminals } from '../Automation/AutomationArmedBadge';
import { CanvasHiddenForTerminals } from '../Canvas/CanvasHiddenBadge';
import { PreviousHostForTerminals } from './HostGenerationMarker';
import { resolveTabProcessIds } from '../../services/tabProcessIds';
import { renameTab } from '../../services/renameTab';
import { clearCwdSnapshot } from '../../services/cwdSnapshot';
import { forgetRemoteHint } from '../Terminal/remoteSuggestHint';
import { clearSessionClosed } from '../../store/slices/sessionExitSlice';
import { runSettingsGuard } from '../../services/settingsNavGuard';
import { isVirtualTab, SETTINGS_SHELL_TYPE } from '../../services/tabKinds';
import { dropTabAcrossWindows, detachTabToNewWindow, captureDetachGesture } from '../Panes/dnd/detach';
import { ShellProfileIcon } from '../Terminal/ShellProfileIcon';
import { SshTabStatusIcon } from '../Ssh/SshTabStatusIcon';
import { titleColorStyle, useTabEffectiveTitleColors } from '../../store/titleColor';
import './TabManager.css';

/** A pending tab-close awaiting confirmation (single tab or a bulk set). */
interface PendingClose {
  kind: CloseKind;
  /** Affected tab ids, in display order. */
  tabIds: string[];
  /** Clicked tab's title (used in the single-close message). */
  anchorTitle: string;
  /** tabId -> title, captured at request time so a later tab change can't blank one. */
  titlesById: Record<string, string>;
  workspace: object;
  trees: Record<string, unknown>;
}

/**
 * Tab drag is pointer-based, NOT HTML5 drag. On macOS WKWebView, HTML5 drag
 * events report screenX/screenY as 0 and never deliver `dragend` to us, so we
 * cannot tell where a tab was dropped in screen space — which broke
 * "drag a tab out -> new window". Pointer events don't have that problem: while
 * a mouse button is held, macOS captures the pointer to the source window, so
 * `pointermove`/`pointerup` keep firing on this window with correct screen
 * coordinates even when the cursor is outside the window bounds.
 */

/**
 * True when a viewport (client) point lies outside this window's content area.
 * We use client coordinates, not screen coordinates: this WKWebView zeroes the
 * screen coords on pointer events, but client coords are reliable — while the
 * mouse button is held, macOS captures the pointer to this window and reports
 * client coords that go negative / past innerWidth|innerHeight once the cursor
 * leaves the window.
 */
function pointOutsideViewport(clientX: number, clientY: number): boolean {
  return clientX < 0 || clientY < 0 || clientX > window.innerWidth || clientY > window.innerHeight;
}

const DRAG_THRESHOLD_PX = 5;

/**
 * Vertical distance the pointer must clear the tab strip by before a release
 * counts as "pulled the tab out" — matching the Chrome/Firefox convention of
 * detaching a tab dragged below (or above) the strip, not only one dragged
 * past the whole OS window's edge. A small tolerance keeps ordinary in-strip
 * reordering (which wiggles a few px vertically) from accidentally detaching.
 */
const STRIP_DETACH_LIFT_PX = 24;

/** True when a client point has been pulled clearly out of the tab strip's rect. */
function pointOutsideStrip(rect: { top: number; bottom: number } | null, clientY: number): boolean {
  if (!rect) return false;
  return clientY < rect.top - STRIP_DETACH_LIFT_PX || clientY > rect.bottom + STRIP_DETACH_LIFT_PX;
}

interface TabDragHandlers {
  tabId: string;
  tabTitle: string;
  /** The tab's colour, so both drag previews — the DOM ghost and the real OS preview window —
   *  show the title as the tab strip shows it. */
  tabTitleColor?: string;
  onDragStateChange: (dragging: boolean) => void;
  /** Move the dragged tab to sit where the tab currently under the pointer is. */
  requestReorder: (draggedId: string, targetId: string) => void;
}

/**
 * DOM fallback preview (browser / non-Tauri): a window-shaped card that follows
 * the cursor. It cannot leave the window bounds — that's why the Tauri path uses
 * a real OS preview window instead (see beginTabDrag).
 */
function makeTabGhost(title: string, titleColor?: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'tab-drag-ghost';
  const bar = document.createElement('div');
  bar.className = 'tab-drag-ghost__bar';
  bar.textContent = title;
  // Imperative DOM rather than React here, so the shared `titleColorStyle` helper does not
  // apply — but the rule it encodes does: set nothing at all when the tab has no colour, so
  // the stylesheet keeps deciding.
  if (titleColor) bar.style.color = titleColor;
  const body = document.createElement('div');
  body.className = 'tab-drag-ghost__body';
  el.appendChild(bar);
  el.appendChild(body);
  document.body.appendChild(el);
  return el;
}

/**
 * Begin a pointer-based tab drag. Tracks movement on the window (so it keeps
 * receiving events when the cursor leaves the tab strip or the window), reorders
 * live as the pointer passes over other tabs, and on release detaches the tab to
 * a new window if the release point is outside this window.
 *
 * The drag preview is a real OS window (`show/move/hide_drag_preview`) so it stays
 * visible after the cursor leaves the source window — across monitors. When the
 * Tauri bridge isn't present, it falls back to an in-window DOM ghost.
 */
function beginTabDrag(e: React.PointerEvent, h: TabDragHandlers): void {
  if (e.button !== 0) return;
  const gesture = captureDetachGesture(h.tabId, store.getState().panes.treesByTabId[h.tabId] ?? null);
  const current = gesture.current;
  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;
  let ghost: HTMLElement | null = null;
  // Captured once at press time — the strip's height doesn't change mid-drag.
  const stripRect = (e.currentTarget as HTMLElement).closest('.tab-manager')?.getBoundingClientRect() ?? null;

  const api = window.electronAPI;
  // The native preview is a whole separate transparent/always-on-top Tauri window,
  // created on the fly while the pointer drag is in flight. On Linux (tao + GTK)
  // that races tao's window bookkeeping and aborts the process with a `.unwrap()`
  // panic in its Linux event-loop impl — so fall back to the DOM ghost there,
  // the same path already used when the Tauri bridge isn't present at all.
  const isLinux = navigator.userAgent.toLowerCase().includes('linux');
  const useNativePreview = !isLinux && !!api?.showDragPreview;
  let lastClientX = startX;
  let lastClientY = startY;
  let movePending = false;
  let rafId = 0;
  // Block the browser's text/icon selection sweep across the chrome. Installed
  // immediately on press (the selection starts on the first move, BEFORE the
  // drag threshold), removed on release.
  const preventSelect = (ev: Event) => ev.preventDefault();
  document.addEventListener('selectstart', preventSelect, true);
  window.getSelection?.()?.removeAllRanges?.();
  const scheduleNativeMove = () => {
    if (movePending) return;
    movePending = true;
    rafId = window.requestAnimationFrame(() => {
      if (!current()) { cleanup(); return; }
      // The gate reopens when the call COMPLETES, not when it is dispatched.
      // Each nudge crosses into the backend and waits on the main thread, so
      // clearing the flag first queues one more every frame however far behind
      // the main thread has fallen — unbounded work with no backpressure. With
      // one in flight at a time the preview lags instead of the queue growing.
      void Promise.resolve(api?.moveDragPreview?.(lastClientX, lastClientY))
        .finally(() => { movePending = false; });
    });
  };

  const cleanup = () => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('selectstart', preventSelect, true);
    document.body.classList.remove('tab-dragging');
    if (rafId) window.cancelAnimationFrame(rafId);
    if (dragging && useNativePreview) void api?.hideDragPreview?.();
    ghost?.remove();
    if (dragging) h.onDragStateChange(false);
    unsubscribe();
  };
  const onMove = (ev: PointerEvent) => {
    if (!current()) { cleanup(); return; }
    lastClientX = ev.clientX;
    lastClientY = ev.clientY;
    if (!dragging) {
      if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
      dragging = true;
      document.body.classList.add('tab-dragging');
      window.getSelection?.()?.removeAllRanges?.();
      h.onDragStateChange(true);
      if (useNativePreview) void api?.showDragPreview?.(h.tabTitle, h.tabTitleColor, ev.clientX, ev.clientY);
      else ghost = makeTabGhost(h.tabTitle, h.tabTitleColor);
    }
    if (useNativePreview) {
      // The OS preview window follows the real cursor (resolved in the backend);
      // throttle the nudge to one IPC call per animation frame.
      scheduleNativeMove();
    } else if (ghost) {
      // DOM ghost: move directly (no React re-render), cursor over its title bar.
      ghost.style.transform = `translate(${ev.clientX - 40}px, ${ev.clientY - 14}px)`;
    }
    const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
    const targetTab = el?.closest('[data-tab-target]') as HTMLElement | null;
    const targetId = targetTab?.getAttribute('data-tab-target');
    if (targetId && targetId !== h.tabId) {
      h.requestReorder(h.tabId, targetId);
    }
  };

  const onUp = (ev: PointerEvent) => {
    cleanup();
    if (!dragging || !current()) return;
    if (pointOutsideViewport(ev.clientX, ev.clientY)) {
      // Released outside this window: reattach into whichever window is under the
      // drop point, or open a new window if none. CLIENT coords are converted to
      // a physical screen point in the backend (source window origin + scale).
      void dropTabAcrossWindows({
        tabId: h.tabId,
        tabTitle: h.tabTitle,
        clientX: ev.clientX,
        clientY: ev.clientY,
        gesture,
      });
    } else if (pointOutsideStrip(stripRect, ev.clientY) && store.getState().tabs.tabs.length > 1) {
      // Pulled out of the tab strip but released inside this same window (e.g.
      // dropped over the terminal pane below it). There's no other window under
      // the cursor to hit-test against, so detach straight to a new one — same
      // as the pointless-relocate guard in dropTabAcrossWindows, the last
      // remaining tab is skipped rather than just reopening this window.
      void detachTabToNewWindow({
        tabId: h.tabId,
        tabTitle: h.tabTitle,
        cursor: { x: ev.clientX, y: ev.clientY },
        gesture,
      });
    }
  };

  const unsubscribe = store.subscribe(() => { if (!current()) cleanup(); });
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
}

interface TabItemProps {
  tab: {
    id: string;
    title: string;
    icon?: string;
    shellType: string;
    isActive: boolean;
    isDirty?: boolean;
    processId?: number;
    exited?: boolean;
    hasBackgroundActivity?: boolean;
    activityTick?: number;
    isRunning?: boolean;
    hasUnseenOutput?: boolean;
    titleColor?: string;
    notifyMuted?: boolean;
    elevated?: boolean;
  };
  requestReorder: (draggedId: string, targetId: string) => void;
  /** Whether the context-menu "Move to New Window" is offered (only with >1 tab;
      a single tab can still be dragged onto ANOTHER window). */
  canDetach: boolean;
  onClose: (id: string) => void;
  /** Browser-style close action (single/right/left/others) → confirm flow. */
  onCloseKind: (id: string, kind: CloseKind) => void;
  onSelect: (id: string) => void;
  onEditTitle: (id: string, title: string) => void;
  /** Position of THIS tab's context menu if it's the one currently open, else
      null. Lifted to TabManager so only one tab's menu can be open at a time
      — local per-item state let right-clicking another tab open a second
      menu without closing the first. */
  contextMenuPos: { x: number; y: number } | null;
  onOpenContextMenu: (x: number, y: number) => void;
  onCloseContextMenu: () => void;
  /** Position of THIS tab's rename popup if it's the one currently open, else
      null. Lifted to TabManager for the same reason as contextMenuPos — only
      one tab's rename popup should ever be open at a time. */
  renamePos: { x: number; y: number } | null;
  onOpenRename: (x: number, y: number) => void;
  onCloseRename: () => void;
}

const TabItem: React.FC<TabItemProps> = ({
  tab,
  requestReorder,
  canDetach,
  onClose,
  onCloseKind,
  onSelect,
  onEditTitle,
  contextMenuPos,
  onOpenContextMenu,
  onCloseContextMenu,
  renamePos,
  onOpenRename,
  onCloseRename,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = React.useState(false);

  const handlePointerDown = (e: React.PointerEvent) => {
    // Always draggable — even the last tab can be dragged onto another window
    // (which then closes this now-empty window). Ignore presses on the close button.
    if ((e.target as HTMLElement).closest('.tab-close')) return;
    beginTabDrag(e, {
      tabId: tab.id,
      tabTitle: tab.title,
      tabTitleColor: tab.titleColor,
      onDragStateChange: setIsDragging,
      requestReorder,
    });
  };

  const opacity = isDragging ? 0.5 : 1;

  const handleDoubleClick = (e?: React.MouseEvent) => {
    // Don't let the dblclick bubble to the title bar (which would maximize the window).
    e?.stopPropagation();
    // Anchor near the tab itself (just below its bottom-left corner) rather
    // than the cursor position — consistent placement regardless of where
    // inside the tab the double-click landed.
    const rect = ref.current?.getBoundingClientRect();
    const x = rect ? rect.left : (e?.clientX ?? 0);
    const y = rect ? rect.bottom + 4 : (e?.clientY ?? 0);
    onOpenRename(x, y);
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    onClose(tab.id);
  };

  // Middle-click closes the tab. Closing happens on the middle button's RELEASE over the tab it was
  // pressed on, not on `auxclick`: the tab strip scrolls horizontally, and a middle press there starts
  // the browser's autoscroll, which swallows the `auxclick`. The press is also cancelled so autoscroll
  // never starts.
  const middlePressed = useRef(false);
  const handleMiddleDown = (e: React.MouseEvent) => {
    if (e.button !== 1) return;
    e.preventDefault();
    middlePressed.current = true;
  };
  const handleMiddleUp = (e: React.MouseEvent) => {
    if (e.button !== 1 || !middlePressed.current) return;
    middlePressed.current = false;
    e.preventDefault();
    e.stopPropagation();
    onClose(tab.id);
  };
  const handleAuxClick = (e: React.MouseEvent) => {
    // Close is handled on mouseup; just keep the default (e.g. link open/paste) from running.
    if (e.button === 1) { e.preventDefault(); e.stopPropagation(); }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onOpenContextMenu(e.clientX, e.clientY);
  };

  // Get process IDs from terminal service. Review 109 H3 / re-review 111
  // finding 3: a tab's process is registered under its real `tm-*` leaf, never
  // `tab.id` — that is true of EVERY tab since design 014, not just API-created
  // ones — and once a tab is SPLIT there are several live leaves. Resolve every
  // leaf the tab's tree declares (`tab.id` is used only when the tab has no
  // tree at all, where it now matches nothing; see collectTabCloseTerminalIds).
  const tabTree = useSelector((state: RootState) => state.panes.treesByTabId[tab.id] ?? null);
  const processIds = resolveTabProcessIds(tabTree, tab.id);

  /**
   * How many automation rules are armed on terminals in THIS tab (`plan/028` item D).
   *
   * Read here rather than threaded through `TabItemProps`, for the reason `isCanvasHere` below
   * gives: this component already subscribes for its pane tree, and the value is per-tab.
   *
   * A COUNT, not the entries. `automation:state` is emitted up to once a second for as long as
   * anything is live, and `useSyncExternalStore` compares with `Object.is` — so a rule ticking from
   * *armed* to *just fired* returns the same number and re-renders no tab at all. The rules' names
   * belong on the pane, which has room to print one; a tab holding four terminals would be naming
   * one of several arbitrarily.
   *
   * Keyed on the tab's own tm- leaves, which is the same id space the automation runtime pins its
   * pairs by (`App.tsx` mints `terminalId: leafId`) — item D needs no translation anywhere.
   */
  const tabTerminalIds = getAllTerminalIds(tabTree);

  /**
   * Canvas Mode's "you are here" marker (design 010 D9, §5.1).
   *
   * Read here rather than threaded through `TabItemProps` because this component already
   * subscribes for its pane tree, and the value is per-tab: passing it down would mean the
   * parent re-rendering the whole strip on every pan.
   *
   * **Added to `active`, never replacing it.** The original plan had this take over the active
   * highlight, which was right when the canvas was an overlay hiding some other tab. It is a
   * tab now, so the active tab genuinely IS the canvas — moving the highlight off it would
   * render the one tab filling the screen as inactive.
   *
   * Selects a boolean, not the id, so a pan between two OTHER groups does not re-render
   * every tab in the strip.
   *
   * **Rendered as a LABELLED ICON, not a CSS rail** — see `.tab-canvas-here`. It first shipped
   * as a 2px accent line along the bottom of the tab, and Tam's reaction on the first live run
   * was "why does the first non-canvas tab have a border?" — the marker was visible and
   * meaningless, which is worse than absent. This file had already written that lesson down
   * (the reduced-motion note above `.tab-item.tab-running::after`: a static accent line "read
   * as a stray border, not a 'running' signal") and every other per-tab status here — exited,
   * background activity, unseen output, muted — is an icon carrying its own `title`. This one
   * now is too.
   */
  const isCanvasHere = useSelector((state: RootState) => state.canvas.nearestGroupId === tab.id);
  const tabTitleColors = useTabEffectiveTitleColors(tab.id);
  const iconTerminalId = useSelector((state: RootState) => {
    const { treesByTabId, activePaneByTabId, activeTabId, activePaneId, maximizedPaneByTabId } = state.panes;
    const tree = treesByTabId[tab.id] ?? null;
    const maximized = maximizedPaneByTabId[tab.id];
    const focused = activeTabId === tab.id && activePaneId ? findLeaf(tree, activePaneId) : null;
    const paneId = getSelectedPaneId(treesByTabId, activePaneByTabId, tab.id);
    const pane = (maximized ? findLeaf(tree, maximized) : null) ?? focused ?? (paneId ? findLeaf(tree, paneId) : null);
    return pane?.ssh ? pane.terminalId : undefined;
  });

  return (
    <>
      <div
        ref={ref}
        className={`tab-item ${tab.isActive ? 'active' : ''} ${isDragging ? 'dragging' : ''} ${tab.exited ? 'exited' : ''} ${tab.hasBackgroundActivity && !tab.isActive ? 'has-activity' : ''} ${tab.isRunning ? 'tab-running' : ''} ${tab.hasUnseenOutput && !tab.isActive ? 'has-unseen' : ''}`}
        style={{ opacity }}
        // Stop the press from reaching the title bar's Tauri drag region so
        // clicking/dragging a tab doesn't drag or maximize the window.
        onMouseDown={(e) => { handleMiddleDown(e); e.stopPropagation(); }}
        onMouseUp={handleMiddleUp}
        onMouseLeave={() => { middlePressed.current = false; }}
        onPointerDown={handlePointerDown}
        onClick={() => onSelect(tab.id)}
        onAuxClick={handleAuxClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        data-tab-target={tab.id}
        title={tab.title}
      >
        <SshTabStatusIcon terminalId={iconTerminalId} exited={tab.exited} fallback={tab.exited
          ? <span className="tab-exited-icon" title="Process exited — kept open for review">⊘</span>
          : <ShellProfileIcon shellType={tab.shellType} emoji={tab.icon} />} />
        {/* Plan 045: distinct from the window-title "[Administrator]" suffix (profile.rs)
            — that decorates a whole-instance elevation, this decorates one tab. */}
        {tab.elevated && (
          <span className="tab-admin-badge" title="Running as Administrator">🛡️</span>
        )}
        {/* A standing property of the tab, like the admin badge, and in the same leading group for
            the same reason: the trailing badges sit under the absolutely positioned close button,
            which would hide this one and take its clicks. Clears once the shell is replaced on the
            current host. */}
        <PreviousHostForTerminals terminalIds={tabTerminalIds} />
        <span
          key={tab.activityTick ?? 0}
          className="tab-title"
          style={titleColorStyle(tabTitleColors)}
        >
          {tab.title}
        </span>
        {isCanvasHere && (
          <span className="tab-canvas-here" title="Canvas Mode is centred on this tab's group">◎</span>
        )}
        {tab.hasBackgroundActivity && !tab.isActive && (
          <span className="tab-activity-dot" title="Background activity from an external (MCP/API) call">●</span>
        )}
        {tab.hasUnseenOutput && !tab.isActive && (
          <span className="tab-unseen-bell" title="New output you haven't seen yet">🔔</span>
        )}
        {/* Before the muted bell and after the unseen one: this is a property of the tab that
            holds whether or not anything has happened, so it sits with the other standing states
            rather than among the event receipts. */}
        <AutomationArmedForTerminals terminalIds={tabTerminalIds} />
        <span style={{ '--canvas-hidden-size': '11px' } as React.CSSProperties}>
          <CanvasHiddenForTerminals terminalIds={tabTerminalIds} />
        </span>
        {tab.notifyMuted && (
          <span className="tab-muted-icon" title="Notifications muted for this tab">
            <BellIcon muted />
          </span>
        )}
        {tab.isDirty && <span className="tab-dirty">●</span>}
        <button
          className="tab-close"
          onClick={handleClose}
          aria-label={`Close ${tab.title}`}
        >
          ×
        </button>
      </div>
      {contextMenuPos && (
        <TabContextMenu
          x={contextMenuPos.x}
          y={contextMenuPos.y}
          tabId={tab.id}
          tabTitle={tab.title}
          processIds={processIds}
          canDetach={canDetach}
          onCloseKind={onCloseKind}
          onClose={onCloseContextMenu}
        />
      )}
      {renamePos && (
        <TabRenamePopup
          x={renamePos.x}
          y={renamePos.y}
          initialTitle={tab.title}
          titleColor={tab.titleColor}
          onSubmit={(title) => onEditTitle(tab.id, title)}
          onClose={onCloseRename}
        />
      )}
    </>
  );
};

interface TabManagerProps {
  onNewTab?: () => void;
}

export const TabManager: React.FC<TabManagerProps> = () => {
  const dispatch = useDispatch<AppDispatch>();
  // Pending close (single or bulk) awaiting confirmation.
  const [pendingClose, setPendingClose] = React.useState<PendingClose | null>(null);
  // tabId -> meaningful (non-shell) foreground process names for the confirm.
  const [processInfo, setProcessInfo] = React.useState<Map<string, string[]>>(new Map());
  // True once getActiveProcesses() resolved and was mapped; false while in-flight
  // or after a failure, in which case the confirm shows a generic message.
  const [processLoaded, setProcessLoaded] = React.useState(false);
  // Bumped on every new/cancelled/confirmed close so a stale getActiveProcesses()
  // resolve never writes into a newer or already-dismissed confirm.
  const closeReqSeq = useRef(0);
  // Which tab's right-click context menu is open (single shared slot, not
  // per-TabItem state) — opening one for any tab implicitly closes any other.
  const [openTabContextMenu, setOpenTabContextMenu] = React.useState<{ tabId: string; x: number; y: number } | null>(null);
  // Which tab's rename popup is open (single shared slot, same reasoning as
  // openTabContextMenu above).
  const [openTabRename, setOpenTabRename] = React.useState<{ tabId: string; x: number; y: number } | null>(null);

  const { tabs } = useSelector((state: RootState) => {
    console.log('TabManager: Redux state tabs:', state.tabs.tabs.map(t => ({ id: t.id, title: t.title })));
    return state.tabs;
  });
  const tabSizingMode = useSelector((state: RootState) => state.settings.tabSizingMode);
  const fixedTabWidth = useSelector((state: RootState) => state.settings.fixedTabWidth);
  // Read once for the strip and applied as `data-running-cue` on `.tabs-list`; the CSS picks
  // the cue from there, so no tab carries its own subscription.
  const tabRunningCue = useSelector((state: RootState) => state.settings.tabRunningCue);
  const tabsArray = [...tabs]; // Convert to array for indexing

  // Horizontal scrolling of the tab strip (only used in 'scroll' mode). We track
  // whether either edge can scroll so the arrow buttons can hide/disable when
  // there's nothing more to reveal.
  const tabsListRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = React.useState(false);
  const [canScrollRight, setCanScrollRight] = React.useState(false);

  const updateScrollState = useCallback(() => {
    const el = tabsListRef.current;
    if (!el) return;
    // 1px slack absorbs sub-pixel rounding so the right arrow doesn't linger
    // enabled when already scrolled fully to the end.
    setCanScrollLeft(el.scrollLeft > 0);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  // Keep the arrow enabled-state in sync with content width, container width and
  // scroll position. Runs whenever the tab set or sizing mode changes.
  React.useEffect(() => {
    const el = tabsListRef.current;
    if (!el) return;
    updateScrollState();
    const ro = new ResizeObserver(updateScrollState);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateScrollState, tabSizingMode, fixedTabWidth, tabs]);

  const scrollByTabs = useCallback((direction: -1 | 1) => {
    const el = tabsListRef.current;
    if (!el) return;
    // Scroll by ~75% of the visible width so a click reveals a fresh batch of
    // tabs while keeping one for context.
    el.scrollBy({ left: direction * el.clientWidth * 0.75, behavior: 'smooth' });
  }, []);

  // Translate vertical wheel movement into horizontal tab-strip scrolling so a
  // plain mouse wheel reaches off-screen tabs (only meaningful in 'scroll'/'fixed' mode).
  const handleTabsWheel = useCallback((e: React.WheelEvent) => {
    if (tabSizingMode !== 'scroll' && tabSizingMode !== 'fixed') return;
    const el = tabsListRef.current;
    if (!el) return;
    const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (delta === 0) return;
    el.scrollLeft += delta;
    updateScrollState();
  }, [tabSizingMode, updateScrollState]);

  // Tear down one tab's terminals and remove it from Redux. No confirm-state side
  // effects, so it is safe to call in a loop for a bulk close.
  const closeOneTab = useCallback((id: string) => {
    console.log(`TabManager: Starting close process for tab ${id}`);

    // Get the pane tree for this tab to find all terminals
    const tabPanes = (window as any).tabPanes;
    const paneTree = tabPanes ? tabPanes[id] : null;

    // The terminals this tab still owns — the tree when we have one, else the
    // tab-id fallback. Deliberately NOT "tree + tab id": a pane dragged into
    // another tab (or window) takes its terminal with it while this tab keeps
    // its id. See collectTabCloseTerminalIds — including the residual risk it
    // documents for the no-tree fallback, which since design 014 applies to
    // every tab rather than only API-created ones (no root leaf is the tab's
    // own id any more). Believed unreachable: the tree is seeded synchronously
    // before a tab is closable, per App.tsx / TerminalContainer.tsx.
    for (const terminalId of new Set(collectTabCloseTerminalIds(paneTree ?? null, id))) {
      console.log(`TabManager: Closing terminal ${terminalId} of tab ${id}`);
      const panes = describePanes(paneTree ?? null).filter(pane => pane.leaf === terminalId);
      const captures = panes.map(pane => paneIncarnations.captureClose(terminalId, pane.paneId))
        .filter((pi): pi is NonNullable<typeof pi> => !!pi);
      const pi = captures.length > 1 ? captures : captures[0] ?? paneIncarnations.captureClose(terminalId);
      terminalService.closeTerminal(terminalId, pi).catch((error) => {
        // Non-fatal (process may already be gone) but never silent: a failed
        // backend close with a removed tab = invisible orphaned PTY.
        console.warn(`TabManager: closeTerminal(${terminalId}) failed:`, error);
      });
      // Spec 045 §3.3: the terminal is gone for good — drop its directory, as
      // PaneManager.performClose does for a single pane. Without this, closing a
      // whole tab leaked its panes' entries for the rest of the session.
      clearCwdSnapshot(terminalId);
      forgetRemoteHint(terminalId); // plan 061 chip dismissal, same lifetime
      // The xterm cache is keyed by terminalId (cacheKey === terminalId), so it
      // must be disposed per terminal — doing it once for the tab id both missed
      // the extra panes of a split tab and hit a moved-away pane.
      cleanupTerminalCache(terminalId);
      // ...and its session-closed record, for the same reason both of the above are here
      // (`plan/024` Req 4). Closing a tab used to leak one entry per exited pane for the rest
      // of the session, and a recycled id would have inherited a dead shell's exit code.
      dispatch(clearSessionClosed({ terminalId }));
    }

    // NOT `delete tabPanes[id]` here. store/index.ts's mirror subscription is upsert-only by
    // design — "deletions stay in the existing TerminalContainer cleanup path, which also
    // dispatches removeTabTree" — and that path detects a closed tab by diffing `tabPanes`
    // against the live tab list. Deleting the entry here first removes the only signal that
    // effect has, so `removeTabTree` never fires and `panes.treesByTabId` keeps this tab's tree
    // forever. Canvas geometry prunes straight from `treesByTabId` (`plan/013` Task 22), so an
    // overlay left open on this tab's terminal then never clears: `overlayId` still names a
    // "live" node, and the toolbar/minimap — both gated on `!overlayId` — stay hidden.

    // Remove tab from Redux state (UI update)
    dispatch(removeTab(id));
    console.log(`TabManager: Removed tab ${id} from Redux state`);
  }, [dispatch]);

  // Immediate single-tab close (no confirm) — used by ui:forceTabClose.
  const handleCloseTab = useCallback((id: string) => {
    closeOneTab(id);
    setPendingClose(null);
  }, [closeOneTab]);

  // Fetch live foreground processes and map them to the affected tabs, filtering
  // out bare shells. Guarded by `seq` so a resolve after the confirm was closed or
  // replaced is ignored. Never throws into the caller — closing is not blocked.
  const resolveProcesses = useCallback(async (tabIds: string[], seq: number) => {
    try {
      const api = window.electronAPI;
      if (!api?.getActiveProcesses) return; // no bridge → keep the generic message
      const procs = await api.getActiveProcesses();
      if (closeReqSeq.current !== seq) return; // stale: confirm closed/replaced
      const nameByProcessId = new Map<string, string>();
      for (const p of procs) {
        if (p?.id) nameByProcessId.set(p.id, p.currentApp?.name ?? '');
      }
      // Resolve strictly within THIS window's tabs (their own pane trees), so a
      // process from another window's tab can never leak into the list.
      const treesByTabId = store.getState().panes.treesByTabId;
      const map = new Map<string, string[]>();
      for (const tabId of tabIds) {
        const termIds = getAllTerminalIds(treesByTabId[tabId] ?? null);
        const names: string[] = [];
        for (const termId of termIds) {
          // Pane nodes hold the UI terminalId; /api/processes is keyed by the
          // backend processId. TerminalService bridges the two — if a terminal
          // isn't registered yet, we simply can't name it (generic fallback).
          const processId = terminalService.getProcessIdForTerminal(termId);
          if (!processId) continue;
          const name = nameByProcessId.get(processId);
          if (name) names.push(name);
        }
        map.set(tabId, filterMeaningfulProcesses(names));
      }
      if (closeReqSeq.current !== seq) return;
      setProcessInfo(map);
      setProcessLoaded(true);
    } catch (err) {
      console.warn('TabManager: getActiveProcesses failed; using generic close message', err);
    }
  }, []);

  // Open the confirm for a close action. Computes the affected tabs, then fetches
  // their real running processes in the background.
  const handleCloseRequestKind = useCallback((tabId: string, kind: CloseKind) => {
    // Settings and Canvas are process-less tabs: neither can kill anything, so neither
    // must ever show the process-confirmation dialog — it would list nothing. Settings
    // additionally routes through its own unsaved-changes guard (Save/Discard/Cancel);
    // the canvas has no such state, so it just closes. Single-tab close only — a batch
    // close (others/right/left) that happens to include one of them falls through.
    if (kind === 'single') {
      const target = store.getState().tabs.tabs.find((t) => t.id === tabId);
      if (isVirtualTab(target?.shellType)) {
        if (target?.shellType === SETTINGS_SHELL_TYPE && runSettingsGuard(() => closeOneTab(tabId))) return;
        closeOneTab(tabId);
        return;
      }
    }
    const orderedTabs = store.getState().tabs.tabs;
    const tabIds = computeAffectedTabs(orderedTabs.map((t) => t.id), tabId, kind);
    if (tabIds.length === 0) return;
    const anchorTitle = orderedTabs.find((t) => t.id === tabId)?.title || 'this tab';
    const titlesById: Record<string, string> = {};
    for (const t of orderedTabs) titlesById[t.id] = t.title;
    const seq = closeReqSeq.current + 1;
    closeReqSeq.current = seq;
    setProcessInfo(new Map());
    setProcessLoaded(false);
    const trees = Object.fromEntries(tabIds.map(id => [id, store.getState().panes.treesByTabId[id]]));
    setPendingClose({ kind, tabIds, anchorTitle, titlesById, workspace: captureWorkspace(), trees });
    void resolveProcesses(tabIds, seq);
  }, [resolveProcesses, closeOneTab]);

  // Single-tab confirm path — preserved for the close button, Ctrl/Cmd+W and the
  // ui:requestTabClose event.
  const handleCloseRequest = useCallback((id: string) => {
    // Skip the confirmation when the session already closed cleanly (exit 0):
    // nothing is running, so there is nothing to warn about. `tab.exited` is
    // only ever set once EVERY pane in the tab's tree has no live process (see
    // resolveExitedTabId), so this applies equally to a multi-pane tab whose
    // panes have all already closed — not just single-pane tabs.
    const tab = store.getState().tabs.tabs.find(t => t.id === id);
    if (tab?.exited && tab.exitCode === 0) {
      closeOneTab(id);
      return;
    }
    // Settings handling (clean → close now, dirty → unsaved-changes guard) lives
    // in handleCloseRequestKind so every single-close entry point shares it.
    handleCloseRequestKind(id, 'single');
  }, [handleCloseRequestKind, closeOneTab]);

  const handleConfirmClose = useCallback(() => {
    if (pendingClose && isCurrentWorkspace(pendingClose.workspace)) pendingClose.tabIds.forEach(id => {
      if (store.getState().panes.treesByTabId[id] === pendingClose.trees[id]) closeOneTab(id);
    });
    setPendingClose(null);
    setProcessInfo(new Map());
    setProcessLoaded(false);
    closeReqSeq.current += 1; // invalidate any in-flight process fetch
  }, [pendingClose, closeOneTab]);

  const handleCancelClose = useCallback(() => {
    setPendingClose(null);
    setProcessInfo(new Map());
    setProcessLoaded(false);
    closeReqSeq.current += 1;
  }, []);

  const handleSelectTab = useCallback((id: string) => {
    console.log('TabManager: Selecting tab', id);
    const activeId = store.getState().tabs.tabs.find((t) => t.isActive)?.id;
    const proceed = () => dispatch(setActiveTab(id));
    // Only consult the guard when actually leaving the current (settings) tab.
    if (id !== activeId && runSettingsGuard(proceed)) return;
    proceed();
  }, [dispatch]);

  // The store title, the backend name of every live leaf process, and the save all live in
  // `renameTab` now — Canvas Mode renames the same tabs from its group menu and its sidebar, and
  // a second inline copy of that chain is a second chance to drop one of the three.
  const handleEditTitle = useCallback(async (id: string, title: string) => {
    console.log(`TabManager: handleEditTitle - id: ${id}, new title: "${title}"`);
    await renameTab(id, title);
  }, []);

  // Keep the latest tab order in a ref so the pointer-drag reorder callback
  // (created once) always resolves indices against the current order.
  const tabsRef = useRef(tabsArray);
  tabsRef.current = tabsArray;

  const requestReorder = useCallback((draggedId: string, targetId: string) => {
    const current = tabsRef.current;
    const from = current.findIndex(t => t.id === draggedId);
    const to = current.findIndex(t => t.id === targetId);
    if (from === -1 || to === -1 || from === to) return;
    dispatch(reorderTabs({ fromIndex: from, toIndex: to }));
  }, [dispatch]);

  const handleOpenLayoutManager = useCallback(() => {
    dispatch(setShowLayoutManager(true));
  }, [dispatch]);

  // There is deliberately NO keydown listener here, and re-adding one would re-open a
  // shipped bug. This component used to carry its own hard-coded Ctrl+W and Ctrl+1-9 on a
  // BUBBLE-phase window listener, duplicating two bindings `InputHandler` already owns.
  //
  // That made Close Tab impossible to rebind. `InputHandler.handleKeyEvent` returns false
  // WITHOUT stopPropagation when nothing matches, so the moment a user moved Close Tab off
  // Ctrl+W in Settings, this copy behind it claimed the key instead — Ctrl+W kept closing
  // tabs and the customization UI had no idea a second binding existed. It also fired in
  // places `InputHandler` deliberately declines, like a focused Settings text field.
  //
  // Nothing was lost by deleting it: `InputHandler.handleCloseTab` never removed a tab
  // itself, it dispatches `ui:requestTabClose` — which lands on `handleExternalCloseRequest`
  // below, the same confirm-and-close flow this listener used to call directly. Shortcuts
  // belong to `shortcutActions.ts` + `InputHandler`; this component owns the strip, not keys.

  // Listen for external close requests (e.g. from main menu) — these prompt for
  // confirmation. Also listen for force-close requests (e.g. a terminal whose
  // process already exited), which close immediately without a confirm dialog.
  React.useEffect(() => {
    const handleExternalCloseRequest = (e: any) => {
      const tabId = e.detail?.tabId;
      if (tabId) {
        handleCloseRequest(tabId);
      }
    };
    const handleForceCloseRequest = (e: any) => {
      const tabId = e.detail?.tabId;
      if (tabId) {
        handleCloseTab(tabId);
      }
    };

    window.addEventListener('ui:requestTabClose', handleExternalCloseRequest);
    window.addEventListener('ui:forceTabClose', handleForceCloseRequest);
    return () => {
      window.removeEventListener('ui:requestTabClose', handleExternalCloseRequest);
      window.removeEventListener('ui:forceTabClose', handleForceCloseRequest);
    };
  }, [handleCloseRequest, handleCloseTab]);

  // Smart close confirm (single or bulk), listing the real running processes.
  let closeConfirm: React.ReactNode = null;
  if (pendingClose) {
    const n = pendingClose.tabIds.length;
    const titleByKind: Record<CloseKind, string> = {
      single: 'Close Tab',
      right: 'Close Tabs to the Right',
      left: 'Close Tabs to the Left',
      others: 'Close Other Tabs',
    };
    const confirmText =
      pendingClose.kind === 'single' ? 'Close Tab' : `Close ${n} ${n === 1 ? 'Tab' : 'Tabs'}`;
    closeConfirm = (
      <ConfirmDialog
        isOpen
        destructive
        title={titleByKind[pendingClose.kind]}
        confirmText={confirmText}
        confirmMnemonic="C"
        cancelText="Cancel"
        cancelMnemonic="A"
        message={
          <CloseSummary
            kind={pendingClose.kind}
            tabIds={pendingClose.tabIds}
            anchorTitle={pendingClose.anchorTitle}
            titlesById={pendingClose.titlesById}
            processInfo={processInfo}
            loaded={processLoaded}
          />
        }
        onConfirm={handleConfirmClose}
        onCancel={handleCancelClose}
      />
    );
  }

  return (
    <>
      <div className="tab-manager">
        <div
          className="tabs-container"
          data-tauri-drag-region
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest('.tab-item, .tab-actions, .tab-scroll-button')) return;
            e.preventDefault();
            const targetTabId = tabsArray.find((t) => t.isActive)?.id ?? tabsArray[0]?.id;
            if (targetTabId) {
              setOpenTabContextMenu({ tabId: targetTabId, x: e.clientX, y: e.clientY });
            }
          }}
        >
          {(tabSizingMode === 'scroll' || tabSizingMode === 'fixed') && canScrollLeft && (
            <button
              className="tab-scroll-button left"
              onClick={() => scrollByTabs(-1)}
              onMouseDown={(e) => e.stopPropagation()}
              title="Scroll tabs left"
              aria-label="Scroll tabs left"
            >
              ‹
            </button>
          )}
          <div
            ref={tabsListRef}
            className={`tabs-list ${tabSizingMode}`}
            style={tabSizingMode === 'fixed' ? { '--fixed-tab-width': `${fixedTabWidth}px` } as React.CSSProperties : undefined}
            data-tauri-drag-region
            data-running-cue={tabRunningCue}
            onWheel={handleTabsWheel}
            onScroll={updateScrollState}
          >
            {tabsArray.map((tab) => (
              <TabItem
                key={tab.id}
                tab={tab}
                requestReorder={requestReorder}
                canDetach={tabsArray.length > 1}
                onClose={handleCloseRequest}
                onCloseKind={handleCloseRequestKind}
                onSelect={handleSelectTab}
                onEditTitle={handleEditTitle}
                contextMenuPos={openTabContextMenu?.tabId === tab.id ? { x: openTabContextMenu.x, y: openTabContextMenu.y } : null}
                onOpenContextMenu={(x, y) => setOpenTabContextMenu({ tabId: tab.id, x, y })}
                onCloseContextMenu={() => setOpenTabContextMenu(null)}
                renamePos={openTabRename?.tabId === tab.id ? { x: openTabRename.x, y: openTabRename.y } : null}
                onOpenRename={(x, y) => setOpenTabRename({ tabId: tab.id, x, y })}
                onCloseRename={() => setOpenTabRename(null)}
              />
            ))}
          </div>
          {(tabSizingMode === 'scroll' || tabSizingMode === 'fixed') && canScrollRight && (
            <button
              className="tab-scroll-button right"
              onClick={() => scrollByTabs(1)}
              onMouseDown={(e) => e.stopPropagation()}
              title="Scroll tabs right"
              aria-label="Scroll tabs right"
            >
              ›
            </button>
          )}
          <div className="tab-actions">
            <button
              className="layout-manager-button"
              onClick={handleOpenLayoutManager}
              title="Manage Layouts"
              aria-label="Manage Layouts"
            >
              📁
            </button>
            <NewTabDropdown />
          </div>
        </div>
      </div>
      {closeConfirm}
    </>
  );
};
