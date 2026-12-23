import { paneIncarnations, acceptsTransferNotice, describePanes, type PaneCapture } from './services/paneIncarnations';
import { captureWorkspace, isCurrentWorkspace } from './services/workspaceReplacement';
import React, { useEffect, useRef, useState } from 'react';
import { hydrateSsh } from './services/sshHydration';
import { refenceSshMetricsOnSystemResume } from './services/sshMetricsWatch';
import { installInputBroadcast } from './services/inputBroadcast';
import { BroadcastOverlay } from './components/Broadcast/BroadcastOverlay';
import { listen } from '@tauri-apps/api/event';
import { useDispatch, useSelector } from 'react-redux';
import { TitleBar } from './components/TitleBar';
import { TerminalContainer } from './components/TerminalContainer';
import { PaneDragProvider } from './components/Panes/dnd/PaneDragController';
import { isDetachWindow, reconstructDetachedWindow, applyReattachByToken } from './components/Panes/dnd/detach';
import { LayoutManager } from './components/LayoutManager';
import { GlobalDialog } from './components/UI/GlobalDialog';
import { SshConnectionsDialogHost } from './components/Ssh/AllSshConnectionsDialog';
import { ConfirmDialog } from './components/UI/ConfirmDialog';
import { ToastContainer } from './components/UI/ToastContainer';
import { GlobalPeerRequests } from './components/GlobalPeerRequests';
import { GlobalHostNotices } from './components/GlobalHostNotices';
import { EulaAcceptModal } from './components/EulaAcceptModal';
import { GlobalAutomationEditor } from './components/Automation/GlobalAutomationEditor';
import {
  setShellProfiles,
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
  setTabSizingMode,
  setFixedTabWidth,
  setActivateTabOnApiCreate,
  setDefaultEditor,
  setSmartCtrlC,
  setEnhancedKeyboard,
  setKittyGraphics,
  setSixelGraphics,
  setCommandSuggestions,
  setCanvasWheelMode,
  setCanvasBusyCue,
  setTabRunningCue,
  setColorSchema,
  setNonFocusedPaneOpacity,
  setAgentColorSchemes,
  setSnippets,
  setSnippetsViewMode,
  setSnippetsSortMode,
  isValidSnippet,
  isSnippetsViewMode,
  isSnippetSortMode,
  setCustomKeybindings,
  setKeepRunningInBackground,
  setExemptLoopbackFromProxy,
  setNotifySoundEnabled,
  setNotifyToastEnabled,
  setNotifyOsEnabled,
  hydrateEulaAcceptedVersion,
  TERMINAL_FONT_WEIGHTS,
} from './store/slices/settingsSlice';
import type { TerminalFontWeight } from './store/slices/settingsSlice';
import { isCanvasBusyCue } from './components/Canvas/canvasBusyCue';
import { isTabRunningCue } from './components/Tabs/tabRunningCue';
import { openSettingsTab, installSettingsRouting } from './services/openSettings';
import { SHORTCUT_ACTIONS, findConflict } from './services/shortcutActions';
import { applyEffectiveThemes, applyActivePaneBackground } from './store/terminalTheme';
import { refreshGlyphAtlases } from '@termflow/terminal-core';
import { addTabTree, setActiveTabId } from './store/slices/panesSlice';
import { addTab, markTabExited, flagTabActivity, setActiveTab } from './store/slices/tabsSlice';
import { RootState, store } from './store';
import { terminalTitleColor } from './store/titleColor';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getAllTerminalIds, resolveExitedTabId, resolveProcessExitClose } from './store/slices/paneTreeOps';
import { closeEventFor } from './components/Canvas/canvasClose';
import { resolveActivityTabId, type ExternalActivityDetail } from './services/externalActivity';
import { buildApiCreatedTab, buildApiFallbackPane, resolveApiCreateIds, runApiCreateMode0, runRecoveredSessions, type RecoveredSession } from './services/apiCreatedTab';
import { recoveryCollector, terminalsIn } from './services/recoveredTabs';
import { runningActivityTracker } from './services/RunningActivityTracker';
import { notificationService } from './services/NotificationService';
import { resolveActivation } from './services/notificationRouting';
import { agentSchemeTracker } from './services/AgentSchemeTracker';
import { inputHandler } from './services/InputHandler';
import { commandHistoryService } from './services/commandHistoryService';
import { StateManager } from './services/StateManager';
import { resolvePostRestoreAction } from './services/postRestoreAction';
import { terminalService } from './services/TerminalService';
import { refreshLiveCwds, setCwdSnapshotByProcessId } from './services/cwdSnapshot';
import './styles/App.css';
import { generateId } from './utils/id';
import { addTabRootedAt } from './services/folderTab';
import { noteUserSplitOf } from './services/paneActions';

// config.json is hand-editable, so hydration validates against the known
// weight set rather than trusting the string straight into xterm's option.
const FONT_WEIGHT_VALUES: ReadonlySet<string> = new Set(TERMINAL_FONT_WEIGHTS.map((w) => w.value));
const isTerminalFontWeight = (v: unknown): v is TerminalFontWeight =>
  typeof v === 'string' && FONT_WEIGHT_VALUES.has(v);

const App: React.FC = () => {
  const dispatch = useDispatch();
  const tabs = useSelector((state: RootState) => state.tabs.tabs);
  const shellProfiles = useSelector((state: RootState) => state.settings.shellProfiles);
  const defaultProfile = useSelector((state: RootState) => state.settings.defaultProfile);
  // Single chokepoint: broadcast each tab's EFFECTIVE color schema (its own
  // override, or the global default) to that tab's open terminal panes —
  // Settings selection, a per-tab override, revert-on-discard, or boot
  // hydration all converge here. Select a derived STRING (not the tabs array)
  // so this effect — which mutates real xterm instances — fires only when a
  // schema actually changes, not on every unrelated tab-state mutation
  // (isRunning/activityTick/hasUnseenOutput churn during heavy output).
  const schemaSignature = useSelector((state: RootState) =>
    state.settings.colorSchemaId + '||' +
    state.tabs.activeTabId + '||' +
    state.tabs.tabs.map((t) => t.id + ':' + (t.colorSchemaId ?? '')).join('|') + '||' +
    // A per-agent mapping edit must re-apply; the live agent DETECTION churn is
    // driven separately by AgentSchemeTracker (not this signature).
    JSON.stringify(state.settings.agentColorSchemes)
  );
  useEffect(() => {
    const st = store.getState();
    const trees = st.panes.treesByTabId;
    // Route every terminal through the shared resolver so a per-pane agent
    // override (from AgentSchemeTracker) is honored and not clobbered by the
    // tab/global re-apply.
    const agentFor = (id: string) => agentSchemeTracker.getAgentForTerminal(id);
    for (const tab of st.tabs.tabs) {
      applyEffectiveThemes(getAllTerminalIds(trees[tab.id] ?? null), st, agentFor);
    }
    // Wrapper/scrollbar slack background (.terminal-display, painted outside
    // xterm's own canvas) follows the ACTIVE pane's effective schema.
    applyActivePaneBackground(st, agentFor);
  }, [schemaSignature]);

  // Whether the "quit the app?" confirmation dialog is showing.
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [closeQuitsApp, setCloseQuitsApp] = useState(true);
  // When the last cwd refresh STARTED, to throttle the visibilitychange trigger
  // (see handleVisibilityChange). A ref, not state: it must not re-render.
  const lastCwdRefreshAt = useRef(0);
  const sshHydration = useRef<ReturnType<typeof hydrateSsh> | null>(null);

  // The native window close is intercepted in Rust (prevent_close) and forwarded
  // as `app:close-requested`; show an in-app confirm before actually closing. The
  // confirm wording (and Rust's behavior) differ for the main or last window (quit
  // the app, every window included) vs a secondary window (close just that window).
  useEffect(() => {
    const handleCloseRequested = async () => {
      try {
        const quits = await window.electronAPI?.closeQuitsApp?.();
        setCloseQuitsApp(quits ?? true);
      } catch {
        setCloseQuitsApp(true);
      }
      setShowCloseConfirm(true);
    };
    window.addEventListener('app:close-requested', handleCloseRequested);
    return () => window.removeEventListener('app:close-requested', handleCloseRequested);
  }, []);

  // Tray "Peers…" menu item (Plan 010): open (or focus) the Settings tab on the
  // Peers section. Bridged from the Rust tray event by tauri-bridge.
  useEffect(() => {
    const handleTrayOpenPeers = () => openSettingsTab('peers');
    window.addEventListener('tray:open-peers', handleTrayOpenPeers);
    return () => window.removeEventListener('tray:open-peers', handleTrayOpenPeers);
  }, []);

  // Multi-window: Settings only ever opens in the current main window (see
  // openSettings.ts) — this window needs to be listening for that broadcast in
  // case IT is the target, whether or not the user ever opens Settings from here.
  useEffect(() => {
    installSettingsRouting();
  }, []);

  // Multi-window settings sync: a value changed on the Settings page (font,
  // color schema, ...) persists via the same merge_config path regardless of
  // which window Settings is open in, but each window has its OWN Redux store —
  // without this, every OTHER window's terminals kept the config they booted
  // with until closed and reopened. `updates` is exactly the partial object the
  // originating window sent to merge_config; applyConfigSettings is written to
  // tolerate a partial config (every field individually guarded).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        unlisten = await listen('config:changed', (event: any) => {
          const updates = event?.payload;
          if (updates && typeof updates === 'object') {
            applyConfigSettings(updates);
            // Shell profiles + default profile are deliberately NOT part of
            // applyConfigSettings: at BOOT that function runs concurrently with
            // initializeShellProfiles (Promise.all above), which re-queries LIVE
            // system profiles and merges saved cwd overrides in — dispatching the
            // raw saved snapshot here too would race it and could overwrite the
            // correctly-merged list with a stale one. Cross-window sync has no such
            // race (initializeShellProfiles only ever runs once, at boot), so it's
            // safe to apply here, just not by folding it into the shared function.
            if (Array.isArray(updates.shellProfiles)) {
              dispatch(setShellProfiles(updates.shellProfiles));
            }
            if (typeof updates.defaultProfile === 'string' && updates.defaultProfile) {
              dispatch(setDefaultProfile(updates.defaultProfile));
            }
          }
        });
      } catch {
        // Not under Tauri — no cross-window config sync available.
      }
    })();
    return () => unlisten?.();
  }, []);

  // A tab dragged from another window onto THIS one: the backend hit-tests the
  // drop and emits `tab-drag:reattach` here; take the payload and add it as a tab.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const myLabel = getCurrentWindow().label;
        // Broadcast event: act only if THIS window is the intended target.
        unlisten = await listen('tab-drag:reattach', (event: any) => {
          const p = event?.payload;
          if (!p || typeof p !== 'object') return;
          if (p.target !== myLabel || typeof p.token !== 'string') return;
          void acceptsTransferNotice(p).then(matches => {
            if (matches) return applyReattachByToken(p.token);
            return undefined;
          }).catch(error => console.error('Tab transfer failed', error));
        });
      } catch {
        // Not under Tauri — cross-window reattach unavailable.
      }
    })();
    return () => unlisten?.();
  }, []);

  // Keep the OS window title in sync with the active tab and refresh the native
  // Window menu. Select the derived STRING (not the tabs array) so this effect
  // — an IPC call — fires only when the title actually changes, not on every
  // tab-state mutation (e.g. per-command OSC title updates re-rendering tabs).
  const activeTitle = useSelector((state: RootState) => {
    const t = state.tabs.tabs.find((x) => x.isActive) || state.tabs.tabs[0];
    return t?.title || 'Auto Terminal';
  });
  useEffect(() => {
    (async () => {
      try {
        // One call sets the native title AND rebuilds the Window menu from the
        // recorded title, so the menu never reads a stale/uncommitted title.
        await window.electronAPI?.setWindowTitle?.(activeTitle);
      } catch {
        // Not under Tauri.
      }
    })();
  }, [activeTitle]);

  // Spec 045 §3.3b: warm every running terminal's cwd BEFORE saving. saveState()
  // is synchronous through to localStorage.setItem (it also runs from
  // `beforeunload`, which cannot await), so the map has to be populated ahead of
  // it. A terminal still running at quit never fires an exit event, so this is
  // the only path that can capture its directory.
  //
  // `timeoutMs` bounds the refresh: a stale directory is a far better outcome than
  // a save that appears to hang. The save runs either way.
  const saveStateWithCwds = async (timeoutMs?: number): Promise<void> => {
    try {
      const st = store.getState();
      const ids = new Set<string>();
      const walk = (node: any): void => {
        if (!node) return;
        if (node.terminalId) ids.add(node.terminalId);
        node.children?.forEach(walk);
      };
      Object.values(st.panes.treesByTabId || {}).forEach(walk);
      lastCwdRefreshAt.current = Date.now();
      const refresh = refreshLiveCwds([...ids]);
      await (timeoutMs === undefined
        ? refresh
        : Promise.race([refresh, new Promise(resolve => setTimeout(resolve, timeoutMs))]));
    } catch (err) {
      console.warn('App: cwd refresh failed; saving with the previous values', err);
    }
    StateManager.saveState();
  };

  useEffect(() => {
    // Own the SSH listener synchronously, including teardown while getConfig is pending.
    const ssh = hydrateSsh(window.electronAPI?.ssh, store.dispatch);
    sshHydration.current = ssh;
    initializeApp(ssh.ready);

    // Save state when window is about to close
    const handleBeforeUnload = () => {
      StateManager.saveState();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    // Auto-save state every 30 seconds
    const autoSaveInterval = setInterval(() => {
      void saveStateWithCwds();
    }, 30000);

    // Save state when visibility changes (e.g., switching apps).
    //
    // Throttled: every refresh costs a full process-table scan for any terminal
    // without an OSC-reported cwd (cmd/WSL/bash/zsh — i.e. every terminal on
    // Linux), and alt-tabbing fires this event as fast as the user can switch.
    // Unthrottled that is a burst of scans per second, for a directory that
    // cannot meaningfully have changed between them. The window matches the
    // autosave tick's granularity: anything newer than this is already warm, and
    // the worst case is a save carrying directories a few seconds old — which is
    // exactly what the 30s autosave already persists.
    const CWD_REFRESH_THROTTLE_MS = 5000;
    const handleVisibilityChange = () => {
      if (!document.hidden) return;
      if (Date.now() - lastCwdRefreshAt.current < CWD_REFRESH_THROTTLE_MS) {
        // Still save — only the (expensive) cwd warm-up is skipped.
        StateManager.saveState();
        return;
      }
      void saveStateWithCwds();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Quit handshake (plan 018 Task 8). A programmatic exit fires no
    // CloseRequested and therefore no `beforeunload`, so without this the
    // backend would tear the process down before this window ever persisted.
    // Each window now owns data only IT can write, so an unflushed window loses
    // its tabs outright. Ack afterwards so the backend can stop waiting; the
    // ack is sent even if the save throws, because a quit that hangs is worse
    // than one stale window.
    let flushAlive = true;
    let unlistenFlush: (() => void) | undefined;
    listen('app:flush-session', () => {
      void (async () => {
        try {
          await saveStateWithCwds(500);
        } catch (e) {
          console.warn('App: flush-session save failed; acking anyway', e);
        }
        try {
          await window.electronAPI?.flushSessionAck?.();
        } catch {
          /* backend already gone */
        }
      })();
    })
      .then(fn => { if (flushAlive) unlistenFlush = fn; else fn(); })
      .catch(() => { /* not a tauri window / event API unavailable */ });

    // OS session switch (RDP↔console connect / unlock) repaints every TUI at once —
    // a synchronized ConPTY burst that would falsely ring the unseen bell on every
    // tab when you return to the machine. The DOM visibilitychange event does NOT
    // fire on a session connect/disconnect, so the backend (session_notify.rs)
    // detects it and emits `session:reconnect`; arm the same burst suppression the
    // visibility path uses.
    //
    // A session switch also tears the GPU device down, so repair the WebGL glyph
    // atlases here too (see the `system:resume` listener below for why).
    let sessionAlive = true;
    let unlistenSession: (() => void) | undefined;
    listen('session:reconnect', () => {
      runningActivityTracker.notifyReconnectBurst();
      notificationService.notifyReconnectBurst();
      refreshGlyphAtlases();
    })
      .then(fn => { if (sessionAlive) unlistenSession = fn; else fn(); })
      .catch(() => { /* not a tauri window / event API unavailable */ });

    // Resume from standby (session_notify.rs, WM_POWERBROADCAST). A suspend resets the
    // GPU device and discards the WebGL glyph-atlas TEXTURE while leaving xterm's
    // CPU-side atlas — and its version counter — untouched, so xterm never re-uploads
    // it: panes wake up painting the right background colour with no text at all, and
    // no amount of output fixes it (only a never-before-seen glyph bumps the version).
    // Force the re-upload. Standby does not reliably raise a session change — an
    // unlocked machine emits none — so this needs its own signal.
    let resumeAlive = true;
    let unlistenResume: (() => void) | undefined;
    listen('system:resume', () => {
      if (!resumeAlive) return;
      refenceSshMetricsOnSystemResume();
      refreshGlyphAtlases();
    })
      .then(fn => { if (resumeAlive) unlistenResume = fn; else fn(); })
      .catch(() => { /* not a tauri window / event API unavailable */ });

    // True click routing: each platform's native activator (native_notify.rs) emits this
    // on click, carrying the originating window label + tabId — focus that window and
    // open that tab. This is the ONLY path allowed to switch tabs for a notification: an
    // explicit click on the toast is the user asking to go there. Merely returning to the
    // app (clicking the window, alt-tab) must never move them off the tab they are working
    // in, so there is deliberately no focus-regain fallback.
    //
    // resolveActivation separates "not addressed to this window" (do nothing) from "ours
    // but the tab is gone" (raise the window, navigate nowhere) — the second must still
    // focus, and must never reach setActiveTab, which does not validate its payload.
    let activatedAlive = true;
    let unlistenActivated: (() => void) | undefined;
    listen<{ windowLabel: string; tabId: string }>('notification:activated', (e) => {
      let label: string;
      try {
        label = getCurrentWindow().label;
      } catch {
        return; /* non-tauri */
      }
      const decision = resolveActivation(e.payload, label, store.getState().tabs.tabs);
      if (decision.kind === 'ignore') return;

      getCurrentWindow().setFocus().catch(() => {});
      if (decision.kind === 'focus-only') {
        console.warn(`[NOTIFY] activation ignored (${decision.reason}): tab ${e.payload.tabId}`);
        return;
      }
      console.info(`[NOTIFY] activation routed to tab ${decision.tabId}`);
      store.dispatch(setActiveTab(decision.tabId));
    })
      .then(fn => { if (activatedAlive) unlistenActivated = fn; else fn(); })
      .catch(() => { /* not a tauri window / event API unavailable */ });

    // Stream 4: keep the per-terminal cwd snapshot fresh on every `cd` (backend emits
    // `terminal:cwd` from OSC 9;9/7) so command-history recording/ranking uses the
    // current directory, not the last 30s-autosave value. Keyed by backend processId.
    let cwdFeedAlive = true;
    let unlistenCwd: (() => void) | undefined;
    listen<{ id: string; cwd: string }>('terminal:cwd', (e) =>
      setCwdSnapshotByProcessId(e.payload.id, e.payload.cwd))
      .then(fn => { if (cwdFeedAlive) unlistenCwd = fn; else fn(); })
      .catch(() => { /* not a tauri window / event API unavailable */ });

    return () => {
      // Save state before cleanup
      StateManager.saveState();

      // Cleanup IPC listeners
      sshHydration.current?.stop();
      sshHydration.current = null;
      cleanupIPCListeners();
      inputHandler.destroy();

      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushAlive = false;
      if (unlistenFlush) unlistenFlush();
      sessionAlive = false;
      if (unlistenSession) unlistenSession();
      resumeAlive = false;
      if (unlistenResume) unlistenResume();
      cwdFeedAlive = false;
      if (unlistenCwd) unlistenCwd();
      activatedAlive = false;
      if (unlistenActivated) unlistenActivated();
      clearInterval(autoSaveInterval);
    };
  }, []);

  const initializeApp = async (sshReady: Promise<void>) => {
    console.log('Initializing app...');

    // Fetch config exactly once; every consumer below reads this same snapshot
    // (config.json is unchanging during boot). Replaces three separate getConfig()
    // round-trips (restoreLastSession check, loadConfigSettings, initializeShellProfiles).
    let config: any = null;
    try {
      config = (await window.electronAPI?.getConfig?.()) ?? null;
    } catch (error) {
      console.error('Failed to load config:', error);
    }

    // Backlog 011: warm the command-history index (non-blocking), and re-sync it
    // whenever this window regains focus — commands recorded in ANOTHER window
    // land in SQLite but not in this window's in-memory index.
    void commandHistoryService.hydrate();
    window.addEventListener('focus', () => {
      void commandHistoryService.hydrate();
    });

    // loadConfigSettings and initializeShellProfiles are independent (neither reads
    // Redux state the other writes), so run them concurrently. Both consume the
    // single config snapshot fetched above.
    console.log('Initializing shell profiles...');
    await Promise.all([
      loadConfigSettings(config),
      initializeShellProfiles(config),
      sshReady,
    ]);

    // Detached windows reconstruct a handed-off tab/pane (reattaching to the
    // existing live PTYs) instead of restoring the session or creating a default
    // tab. Fall through to normal init only if there was no payload to consume.
    if (isDetachWindow()) {
      const reconstructed = await reconstructDetachedWindow();
      if (reconstructed) {
        setupIPCListeners();
        inputHandler.enable();
        return;
      }
    }

    // A fresh "New Window" (File > New Window, or an "Open in TermFlow" folder
    // window) carries ?newWindow=1. That used to mean "skip session restore".
    // It no longer does (plan 018): each window now has its OWN session key, so
    // a brand-new window simply has nothing saved under its id — restoreState
    // returns false and the decision table below opens a default tab, rooted at
    // ?path= when the window was opened for a folder.
    //
    // Returning early here was actively harmful once keys became per-window: the
    // save hooks in the mount effect are registered for EVERY window regardless,
    // so a window that skipped restore still saved — meaning a restored session
    // could be replaced by the default tab of a window that never read it.
    const bootParams = new URLSearchParams(window.location.search);
    const newWindowPath = bootParams.has('newWindow')
      ? bootParams.get('path') ?? undefined
      : undefined;

    // Check if we should restore last session (reuse the config fetched above)
    const shouldRestore = config?.restoreLastSession !== false; // Default to true
    console.log('Restore last session:', shouldRestore);

    // Cold "Open in TermFlow" launch (no instance was running): the backend stashed the
    // requested folder as a pending path. Take it once so it opens on this main window.
    let pendingOpenPath: string | undefined;
    try {
      pendingOpenPath = (await window.electronAPI?.takePendingOpenPath?.()) ?? undefined;
    } catch (error) {
      console.error('Failed to read pending open path:', error);
    }
    // A window opened FOR a folder carries it in its own URL; the backend's
    // one-shot pending path only ever applies to a cold launch.
    pendingOpenPath = pendingOpenPath ?? newWindowPath;

    // Try to restore state if enabled
    let restored = false;
    if (shouldRestore) {
      restored = await StateManager.restoreState(dispatch);
    }
    console.log('State restored:', restored);

    // Set up IPC listeners and the input handler BEFORE the post-restore tab
    // action, preserving the order these previously ran in (the tab action used
    // to fire from a setTimeout, deferred past these two synchronous calls).
    setupIPCListeners();
    inputHandler.enable();

    // Decide what to do post-restore (see postRestoreAction.ts for the
    // decision table and its unit tests).
    const postRestoreAction = resolvePostRestoreAction({
      restored,
      pendingOpenPath,
      tabCount: store.getState().tabs.tabs.length,
    });
    console.log('Post-restore action:', postRestoreAction);
    if (postRestoreAction === 'createDefaultTab') {
      createDefaultTabIfNeeded(pendingOpenPath);
    } else if (postRestoreAction === 'openFolderTab') {
      openFolderTab(pendingOpenPath!);
    }

    // StateManager has finished restoring this window's complete persisted pane
    // tree. Report completion so Rust can release this window from the sweep.
    try {
      await paneIncarnations.send({ kind: 'settle' });
    } catch (error) {
      console.warn('Failed to report host restore completion:', error);
    }
  };

  /**
   * Dispatch every settings field present in `config` into this window's store.
   * Every field is individually guarded (`if (config.x !== undefined)` or
   * equivalent), so a PARTIAL object — not just the full boot-time config — is
   * safe to pass: only the keys present in it are touched. This is what makes it
   * reusable both at boot (full config) and for the `config:changed` cross-window
   * broadcast below (just the keys one window's Settings edit changed).
   *
   * Deliberately excludes EULA-acceptance hydration, which `loadConfigSettings`
   * does separately and UNCONDITIONALLY (`null` when the key is absent, on
   * purpose — that's what triggers the first-run modal at boot). Doing that here
   * too would reset every OTHER window's EULA state to "not accepted" on every
   * unrelated settings change (e.g. changing font size) that happens not to
   * carry `eulaAcceptedVersion` in its partial update.
   */
  const applyConfigSettings = (config: any) => {
    try {
      if (config) {
        // Apply theme settings
        if (config.theme) {
          dispatch(updateTheme(config.theme));
        }

        // Apply other settings
        if (config.fontSize) {
          dispatch(setFontSize(config.fontSize));
        }
        if (config.fontFamily) {
          dispatch(setFontFamily(config.fontFamily));
        }
        // config.json is hand-editable, so validate against the known weight set
        // rather than trusting the string straight into xterm's option.
        if (isTerminalFontWeight(config.fontWeight)) {
          dispatch(setFontWeight(config.fontWeight));
        }
        if (isTerminalFontWeight(config.fontWeightBold)) {
          dispatch(setFontWeightBold(config.fontWeightBold));
        }
        if (config.cursorStyle) {
          dispatch(setCursorStyle(config.cursorStyle));
        }
        if (config.cursorBlink !== undefined) {
          dispatch(setCursorBlink(config.cursorBlink));
        }
        if (config.scrollback) {
          dispatch(setScrollback(config.scrollback));
        }
        if (config.closeTabOnProcessExit !== undefined) {
          dispatch(setCloseTabOnProcessExit(config.closeTabOnProcessExit));
        }
        if (config.tabSizingMode === 'shrink' || config.tabSizingMode === 'scroll' || config.tabSizingMode === 'fixed') {
          dispatch(setTabSizingMode(config.tabSizingMode));
        }
        if (config.fixedTabWidth) {
          dispatch(setFixedTabWidth(config.fixedTabWidth));
        }
        if (typeof config.colorSchemaId === 'string') {
          dispatch(setColorSchema(config.colorSchemaId));
        }
        if (typeof config.nonFocusedPaneOpacity === 'number') {
          dispatch(setNonFocusedPaneOpacity(config.nonFocusedPaneOpacity));
        }
        if (config.agentColorSchemes && typeof config.agentColorSchemes === 'object') {
          dispatch(setAgentColorSchemes(config.agentColorSchemes));
        }
        if (Array.isArray(config.snippets)) {
          // Hand-editable config.json — validate each entry rather than trusting the
          // array wholesale, so one malformed record doesn't drop every snippet.
          dispatch(setSnippets(
            config.snippets.filter(isValidSnippet).map((s: any) => ({
              ...s,
              // `Number.isFinite`, not `typeof === 'number'` (D-05): a hand-edited
              // config.json with `createdAt: NaN`/`Infinity` is `typeof 'number'` but
              // serializes to `null` and breaks snippetSearch.ts's sort comparator.
              createdAt: Number.isFinite(s.createdAt) ? s.createdAt : Date.now(),
            }))
          ));
        }
        if (isSnippetsViewMode(config.snippetsViewMode)) {
          dispatch(setSnippetsViewMode(config.snippetsViewMode));
        }
        if (isSnippetSortMode(config.snippetsSortMode)) {
          dispatch(setSnippetsSortMode(config.snippetsSortMode));
        }
        if (config.customKeybindings && typeof config.customKeybindings === 'object') {
          // Drop any actionId not in the current registry (stale config from a
          // removed feature, or a hand-edited file) so it doesn't persist
          // forever in config and in the Shortcuts category's dirty-tracking
          // snapshot even though the UI can never surface or clear it.
          //
          // Also require a string value: config.json is untrusted external
          // input (hand-editable) — a corrupted/malformed entry (null, a
          // number, a nested object) reaching canonicalizeCombo's
          // .toLowerCase() would crash the renderer on startup.
          //
          // Also re-run full conflict validation (reserved combos AND
          // duplicates among the customizable actions themselves — found in
          // final PR review, first partially by codex [reserved-only], then
          // completed by the internal review workflow [duplicates]): the
          // normal recording UI always runs findConflict before saving, so
          // this can only happen via a hand-edited config file, but if it
          // did, applyKeybindingOverrides would silently let the later
          // action (in SHORTCUT_ACTIONS order) win the shared shortcuts Map
          // entry, leaving the other permanently unbound with the Settings
          // UI still showing BOTH rows as if actively bound — no error
          // surfaced anywhere. Accept entries in registry order, dropping
          // any that collide with an already-accepted one.
          const knownIds = new Set(SHORTCUT_ACTIONS.map(a => a.id));
          const candidate = Object.fromEntries(
            Object.entries(config.customKeybindings as Record<string, unknown>)
              .filter(([id, val]) => knownIds.has(id) && typeof val === 'string')
          ) as Record<string, string>;
          const accepted: Record<string, string> = {};
          for (const action of SHORTCUT_ACTIONS) {
            const combo = candidate[action.id];
            if (combo === undefined) continue;
            if (findConflict(action.id, combo, accepted)) continue; // reserved or duplicate — drop
            accepted[action.id] = combo;
          }
          dispatch(setCustomKeybindings(accepted));
        }
        if (config.activateTabOnApiCreate !== undefined) {
          dispatch(setActivateTabOnApiCreate(config.activateTabOnApiCreate));
        }
        if (config.defaultEditor !== undefined) {
          dispatch(setDefaultEditor(config.defaultEditor));
        }
        if (config.smartCtrlC !== undefined) {
          dispatch(setSmartCtrlC(config.smartCtrlC));
        }
        if (config.enhancedKeyboard !== undefined) {
          dispatch(setEnhancedKeyboard(config.enhancedKeyboard));
        }
        if (config.kittyGraphics !== undefined) {
          dispatch(setKittyGraphics(config.kittyGraphics));
        }
        if (config.sixelGraphics !== undefined) {
          dispatch(setSixelGraphics(config.sixelGraphics));
        }
        if (config.commandSuggestions !== undefined) {
          dispatch(setCommandSuggestions(config.commandSuggestions));
        }
        // Validated against the union rather than trusted, unlike the booleans above: this one
        // decides what the wheel DOES, so a hand-edited or stale value would leave the canvas in
        // a mode no gesture matches — a wheel that silently does nothing, with a Settings
        // dropdown showing no option selected to explain it.
        if (config.canvasWheelMode === 'zoom' || config.canvasWheelMode === 'scroll') {
          dispatch(setCanvasWheelMode(config.canvasWheelMode));
        }
        // Validated for the same reason, and by the union's OWN predicate rather than a
        // restated `=== 'sweep' || === 'dot'` here: a restatement is what silently stops
        // accepting a third cue on the day one is added. A bad value would otherwise leave
        // every node with no cue at all and a dropdown showing nothing selected.
        if (isCanvasBusyCue(config.canvasBusyCue)) {
          dispatch(setCanvasBusyCue(config.canvasBusyCue));
        }
        if (isTabRunningCue(config.tabRunningCue)) {
          dispatch(setTabRunningCue(config.tabRunningCue));
        }
        if (config.keepRunningInBackground !== undefined) {
          dispatch(setKeepRunningInBackground(config.keepRunningInBackground));
        }
        if (config.exemptLoopbackFromProxy !== undefined) {
          dispatch(setExemptLoopbackFromProxy(config.exemptLoopbackFromProxy));
        }
        // Notification preferences (Stream 1) — all opt-in, default off.
        if (config.notifySoundEnabled !== undefined) {
          dispatch(setNotifySoundEnabled(config.notifySoundEnabled));
        }
        if (config.notifyToastEnabled !== undefined) {
          dispatch(setNotifyToastEnabled(config.notifyToastEnabled));
        }
        if (config.notifyOsEnabled !== undefined) {
          dispatch(setNotifyOsEnabled(config.notifyOsEnabled));
        }

        // Note: defaultProfile will be set after shell profiles are loaded
      }
    } catch (error) {
      console.error('Failed to load config settings:', error);
    }
  };

  // Boot-only: apply the full config, then hydrate EULA acceptance UNCONDITIONALLY
  // (null when the key is absent — that's what triggers the first-run modal). Kept
  // out of applyConfigSettings so a later partial config:changed broadcast can't
  // reset an already-accepted EULA in every other window (see its doc comment).
  const loadConfigSettings = async (config: any) => {
    applyConfigSettings(config);
    if (config) {
      dispatch(hydrateEulaAcceptedVersion(
        typeof config.eulaAcceptedVersion === 'string' ? config.eulaAcceptedVersion : null,
      ));
    }
  };

  const initializeShellProfiles = async (config: any) => {
    try {
      // Get actual shell profiles from the system
      if (window.electronAPI) {
        let profiles = await window.electronAPI.getShellProfiles();

        // Check for saved profile overrides (like CWD) in the already-loaded config
        try {
          const savedProfiles = config?.shellProfiles as any[];

          if (savedProfiles && Array.isArray(savedProfiles)) {
            // Merge saved overrides into system profiles
            profiles = profiles.map(p => {
              const saved = savedProfiles.find(sp => sp.id === p.id);
              if (saved) {
                // Keep system path/args, but use saved CWD/name if changed
                return { ...p, cwd: saved.cwd };
              }
              return p;
            });

            // Also append any custom profiles that might be in config but not system detected?
            // For now, let's stick to overrides of detected shells to avoid duplicates
          }
        } catch (err) {
          console.warn('Failed to load saved profile settings:', err);
        }

        dispatch(setShellProfiles(profiles));

        // Load saved default profile from config
        const savedDefaultProfile = await window.electronAPI.getDefaultProfile();
        if (savedDefaultProfile && profiles.some(p => p.id === savedDefaultProfile)) {
          dispatch(setDefaultProfile(savedDefaultProfile));
        }
      } else {
        // Fallback mock profiles if electronAPI not available
        dispatch(setShellProfiles([
          { id: 'cmd', name: 'Command Prompt', path: 'cmd.exe', args: [], env: {} },
          { id: 'powershell', name: 'PowerShell', path: 'powershell.exe', args: [], env: {} },
          { id: 'bash', name: 'Git Bash', path: 'bash.exe', args: [], env: {} },
        ]));
      }
    } catch (error) {
      console.error('Failed to get shell profiles:', error);
    }
  };

  const createDefaultTabIfNeeded = (folderPath?: string) => {
    console.log('Checking if default tab needed...');
    // Read tabs AND profiles FRESH from the store: this runs from the mount effect's
    // first-render closure (deps []), where `shellProfiles` is still the initial [] —
    // profiles are dispatched later during init, so the closure value is stale.
    const freshState = store.getState();
    const currentTabs = freshState.tabs.tabs || [];
    const freshProfiles = freshState.settings.shellProfiles;
    const freshDefaultProfile = freshState.settings.defaultProfile;
    console.log('Current tabs:', currentTabs.length, 'Shell profiles:', freshProfiles.length);

    if (currentTabs.length === 0 && freshProfiles.length > 0) {
      const defaultShell = freshProfiles.find(p => p.id === freshDefaultProfile) || freshProfiles[0];
      console.log('Creating default tab with shell:', defaultShell);

      const generateUniqueTabName = (baseName: string): string => {
        const existingNames = currentTabs.map((tab: any) => tab.title);
        let counter = 1;
        let uniqueName = baseName;

        while (existingNames.includes(uniqueName)) {
          uniqueName = `${baseName} ${counter}`;
          counter++;
        }

        return uniqueName;
      };

      const uniqueTitle = generateUniqueTabName(defaultShell.name);

      const newTab = {
        id: generateId('tb'),
        title: uniqueTitle,
        shellType: defaultShell.id,
        icon: '🖥️',
      };

      console.log('Dispatching addTab with:', newTab);
      if (folderPath) addTabRootedAt(dispatch, newTab, folderPath);
      else dispatch(addTab(newTab));
    }
  };

  // "Open in TermFlow" when a session was restored (cold launch with an existing session):
  // add the requested folder as a NEW tab rather than replacing anything.
  const openFolderTab = (folderPath: string) => {
    // Fresh read (see createDefaultTabIfNeeded): the closure's shellProfiles is stale.
    const freshState = store.getState();
    const freshProfiles = freshState.settings.shellProfiles;
    const defaultShell = freshProfiles.find(p => p.id === freshState.settings.defaultProfile) || freshProfiles[0];
    if (!defaultShell) return;
    const newTab = {
      id: generateId('tb'),
      title: defaultShell.name,
      shellType: defaultShell.id,
      icon: '🖥️',
    };
    addTabRootedAt(dispatch, newTab, folderPath);
  };

  const handleExternalActivity = (event: CustomEvent) => {
    const detail = (event.detail || {}) as ExternalActivityDetail;
    const state = store.getState();
    const tabId = resolveActivityTabId(
      detail,
      state.panes.treesByTabId,
      new Set(state.tabs.tabs.map(t => t.id)),
    );
    if (tabId) {
      dispatch(flagTabActivity({ tabId }));
    }
  };

  const setupIPCListeners = () => {
    // Listen for menu commands
    window.addEventListener('menu:newTab', handleNewTab);
    window.addEventListener('menu:closeTab', handleCloseTab);
    window.addEventListener('menu:splitHorizontal', handleSplitHorizontal);
    window.addEventListener('menu:splitVertical', handleSplitVertical);
    window.addEventListener('menu:clearTerminal', handleClearTerminal);
    window.addEventListener('menu:clearScrollback', handleClearScrollback);
    window.addEventListener('menu:runCommand', handleRunCommand);
    window.addEventListener('menu:find', handleFind);
    window.addEventListener('menu:preferences', handlePreferences);

    // Listen for API terminal creation
    window.addEventListener('api:createTerminalTab', handleAPICreateTerminalTab as any);
    // Flash a tab when an external MCP/API call interacts with one of its terminals
    window.addEventListener('terminal:external-activity', handleExternalActivity as any);
    // Drive the per-tab "running" sweep from the live output stream.
    runningActivityTracker.start();
    // Fire sound/toast/OS notifications off the tracker's activity:bell events.
    notificationService.start();
    // Poll each pane's foreground agent and apply per-agent color schemes.
    agentSchemeTracker.start();

    // Listen for UI state requests
    window.addEventListener('ui:requestTabsData', handleRequestTabsData);
    // React to terminal process exits (close or mark the tab per user setting)
    window.addEventListener('pty:exit', handleTerminalProcessExit);
    // Stop the WebView's native page zoom for the zoom shortcuts/gestures. The
    // actual zoom is done per-surface (terminal panes + the Settings screen). We
    // run in capture without stopPropagation, so the surface handlers still fire.
    window.addEventListener('keydown', handleBlockNativeZoom, true);
    window.addEventListener('wheel', handleBlockNativeZoomWheel, { passive: false, capture: true });
    // Block webview reload (Ctrl+R / Ctrl+Shift+R / F5) — capture phase so it runs
    // before the page would reload.
    window.addEventListener('keydown', handleSuppressReload, true);
  };

  const cleanupIPCListeners = () => {
    window.removeEventListener('menu:newTab', handleNewTab);
    window.removeEventListener('menu:closeTab', handleCloseTab);
    window.removeEventListener('menu:splitHorizontal', handleSplitHorizontal);
    window.removeEventListener('menu:splitVertical', handleSplitVertical);
    window.removeEventListener('menu:clearTerminal', handleClearTerminal);
    window.removeEventListener('menu:clearScrollback', handleClearScrollback);
    window.removeEventListener('menu:runCommand', handleRunCommand);
    window.removeEventListener('menu:find', handleFind);
    window.removeEventListener('menu:preferences', handlePreferences);

    // Remove API listener
    window.removeEventListener('api:createTerminalTab', handleAPICreateTerminalTab as any);
    window.removeEventListener('terminal:external-activity', handleExternalActivity as any);
    runningActivityTracker.stop();
    notificationService.stop();
    agentSchemeTracker.stop();
    window.removeEventListener('ui:requestTabsData', handleRequestTabsData);
    window.removeEventListener('pty:exit', handleTerminalProcessExit);

    window.removeEventListener('keydown', handleBlockNativeZoom, true);
    window.removeEventListener('wheel', handleBlockNativeZoomWheel, true);
    window.removeEventListener('keydown', handleSuppressReload, true);
  };

  // Reloading the webview re-spawns every terminal and orphans the live PTYs (the
  // Rust backend keeps them running), so the backend accumulates duplicate
  // terminals on each reload. Block the browser reload shortcuts. We only
  // preventDefault (never stopPropagation), so the session-closed banner's own
  // Ctrl+R restart — and the shell's Ctrl+R reverse-search — still receive the key.
  const handleSuppressReload = (e: KeyboardEvent) => {
    const isReload =
      e.key === 'F5' ||
      ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R'));
    if (isReload) {
      e.preventDefault();
    }
  };

  // Zoom is per-surface now (each terminal pane and the Settings screen own their
  // own zoom level — see useSurfaceZoom / TerminalEngine.onZoom). These two
  // handlers ONLY suppress the WebView's native page zoom so the per-surface
  // handlers are the single source of truth. OS-aware: Cmd on macOS, Ctrl else.
  const isMacPlatform = typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac');

  const handleBlockNativeZoom = (e: KeyboardEvent) => {
    const mod = isMacPlatform ? e.metaKey : e.ctrlKey;
    if (!mod) return;
    if (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '_' || e.key === '0') {
      e.preventDefault();
    }
  };

  const handleBlockNativeZoomWheel = (e: WheelEvent) => {
    const mod = isMacPlatform ? e.metaKey : e.ctrlKey;
    if (mod) e.preventDefault();
  };

  const handleNewTab = () => {
    const shells = shellProfiles;
    if (shells.length === 0) return;

    // For now, use the first shell. Later we'll add a selector
    const defaultShell = shells[0];
    const newTab = {
      id: generateId('tb'),
      title: `Terminal ${tabs.length + 1}`,
      shellType: defaultShell.id,
      icon: '🖥️',
    };

    dispatch(addTab(newTab));
  };

  const handleCloseTab = () => {
    const activeTab = tabs.find(tab => tab.isActive);
    if (activeTab) {
      console.log('Close tab requested via menu for:', activeTab.id);
      window.dispatchEvent(new CustomEvent('ui:requestTabClose', { detail: { tabId: activeTab.id } }));
    }
  };

  // When a terminal process exits (Ctrl-D, crash, or an agent/API close call),
  // decide what happens to its UI tab based on the user's setting:
  //   - closeTabOnProcessExit = true  -> close the exited pane automatically; in a
  //     single-pane tab (or once every pane has ended) that closes the tab
  //   - closeTabOnProcessExit = false -> keep the tab, marked terminated, so the
  //     user can review what an agent did while they were away.
  const handleTerminalProcessExit = (event: Event) => {
    const detail = (event as CustomEvent).detail || {};
    const terminalId: string | undefined = detail.terminalId;
    const exitCode: number | null = typeof detail.exitCode === 'number' ? detail.exitCode : null;
    if (!terminalId) return;

    const state = (window as any).__REDUX_STORE__?.getState();
    // A split-pane terminal's exit is surfaced inline by the "[Process exited]"
    // banner the TerminalDisplay listener writes; here we decide the tab-level
    // affordance. Every pane — root or split — is resolved via its tree by
    // findTabIdByTerminalId. `resolveExitedTabId` still carries a `tabIds.includes`
    // fast path for the era when a renderer-created root's leaf WAS its tab id;
    // design 014 makes that unreachable, and it is kept only because several of
    // its tests drive it with an empty tree map (harmless — it can return a wrong
    // tab only if a terminal id and a tab id collide, which they no longer can).
    // For the mark path, the tab only counts as exited once EVERY terminal in its
    // tree has no live process — a lone sibling exiting leaves a multi-pane tab
    // running, but the LAST pane to exit (root or not) must still trigger the
    // tab-level mark, which a "root-pane-only" check would miss.
    const tabIds: string[] = state?.tabs?.tabs?.map((t: any) => t.id) ?? [];
    const treesByTabId = state?.panes?.treesByTabId ?? {};
    const isAlive = (id: string) => !!terminalService.getProcessIdForTerminal(id);

    if (state?.settings?.closeTabOnProcessExit) {
      // Close what exited: the pane alone in a multi-pane tab, the tab when it was
      // the last pane. Forced (no confirm dialog) — the process is already gone, so
      // "running processes will be terminated" would be wrong. Both events go to the
      // owning surface (PaneManager / TabManager), which runs the full teardown.
      const close = resolveProcessExitClose(treesByTabId, tabIds, terminalId, isAlive);
      if (!close) return;
      console.log(`Process for ${close.kind} ${close.kind === 'pane' ? close.paneId : close.tabId} exited; auto-closing.`);
      const { type, detail } = closeEventFor({
        kind: close.kind,
        targetId: close.kind === 'pane' ? close.paneId : close.tabId,
        confirm: false,
      });
      window.dispatchEvent(new CustomEvent(type, { detail }));
      return;
    }

    const tabId = resolveExitedTabId(treesByTabId, tabIds, terminalId, isAlive);
    if (!tabId) return;

    const tab = state?.tabs?.tabs?.find((t: any) => t.id === tabId);
    if (!tab) return;

    if (!tab.exited) {
      console.log(`Process for tab ${tabId} exited; keeping tab open for review.`);
      dispatch(markTabExited({ tabId, exitCode }));
    }
  };

  const handleSplitHorizontal = async () => {
    const { splitPane } = await import('./store/slices/panesSlice');
    const state = (window as any).__REDUX_STORE__?.getState();
    const activePaneId = state?.panes?.activePaneId;
    if (activePaneId) {
      noteUserSplitOf(activePaneId);
      dispatch(splitPane({ paneId: activePaneId, direction: 'horizontal' }));
    }
  };

  const handleSplitVertical = async () => {
    const { splitPane } = await import('./store/slices/panesSlice');
    const state = (window as any).__REDUX_STORE__?.getState();
    const activePaneId = state?.panes?.activePaneId;
    if (activePaneId) {
      noteUserSplitOf(activePaneId);
      dispatch(splitPane({ paneId: activePaneId, direction: 'vertical' }));
    }
  };

  const handleClearTerminal = () => {
    // Clear current terminal - this will be implemented with terminal instance access
    console.log('Clear terminal requested - implementation pending');
  };

  const handleClearScrollback = () => {
    // Clear terminal scrollback buffer - this will be implemented with terminal instance access
    console.log('Clear scrollback requested - implementation pending');
  };

  const handleRunCommand = () => {
    // Open command palette - Ctrl+Shift+R
    console.log('Run command requested - command palette not yet implemented');
    // TODO: Open command palette component when implemented
  };

  const handleFind = () => {
    // Open find in terminal - Ctrl+F
    console.log('Find requested - implementation pending');
    // TODO: Focus terminal search when implemented
  };

  const handlePreferences = () => {
    // Open preferences/settings
    console.log('Preferences requested - implementation pending');
    // TODO: Open settings modal when implemented
  };

  const collectRecovered = useRef(recoveryCollector<RecoveredSession>((sessions) => {
    if (paneIncarnations.ended) return;
    const { tabs, panes, settings } = store.getState();
    // The backend repeats itself until a session is attached; one already on its way is not a second one.
    const shown = new Set(Object.values(panes.treesByTabId).flatMap(terminalsIn).map(pane => pane.sessionKey));
    const waiting = sessions.filter(session => !shown.has(session.sessionKey));
    if (waiting.length === 0) return;
    if (!(window as any).tabPanes) (window as any).tabPanes = {};
    runRecoveredSessions(waiting, {
      dispatch: store.dispatch,
      storage: localStorage,
      generateId,
      defaultProfile: settings.defaultProfile,
      registerExistingTerminal: () => { /* a recovered session is attached by its pane */ },
      tabPanes: (window as any).tabPanes,
      tabExists: id => tabs.tabs.some(tab => tab.id === id),
      activateOnApiCreate: !!settings.activateTabOnApiCreate,
      tabCount: tabs.tabs.length,
      addTab,
      addTabTree,
      setActiveTab,
      setActiveTabId,
      titleColorForTerminal: () => undefined,
      notifyTabCreated: payload => window.electronAPI?.sendToMain('api:terminalTabCreated', { ...payload, success: true }),
    });
  })).current;

  const handleAPICreateTerminalTab = async (event: CustomEvent) => {
    try {
      const options = event.detail as {
        name: string; profile: string; tabId?: string; paneId?: string;
        direction?: 'horizontal' | 'vertical'; terminalId?: string;
        // P0-A (Task 5's emit): the unambiguous ids. `terminalId`/`tabId` above
        // are the legacy pair this event has always carried.
        processId?: string; rendererTerminalId?: string; owningTabId?: string;
        // A live pty-host session which has no app tab. Mode 0 creates a pane
        // for it, whose normal createTerminal call consumes this pending key.
        sessionKey?: string;
        elevated?: boolean;
        // plan/013 Task 20 — the terminal whose agent asked for this spawn. PLACEMENT ONLY:
        // the edge itself was already written by the backend before this event was emitted.
        parentTerminalId?: string;
        // Mirrored by the caller's renderer so cross-window tab creation can inherit a colour
        // without looking for the caller leaf in this window's pane tree.
        parentTitleColor?: string | null;
      };
      console.log('API: Creating terminal tab', options);


      const { name, profile, paneId, direction } = options;
      const { processId, leafId, owningTabId } = resolveApiCreateIds(options);
      const tabId = owningTabId;
      const terminalId = processId;
      const workspace = captureWorkspace();
      const originalTree = tabId ? store.getState().panes.treesByTabId[tabId] : undefined;
      let installed: { leaf: string; paneId: string; pi?: PaneCapture } | undefined;
      const current = () => isCurrentWorkspace(workspace) && !paneIncarnations.ended
        && (installed ? (!paneIncarnations.enabled || paneIncarnations.isCurrent(installed.leaf, installed.paneId, installed.pi))
          : !tabId || store.getState().panes.treesByTabId[tabId] === originalTree);
      const captureInstalled = (owner: string, leaf?: string) => {
        const pane = describePanes(store.getState().panes.treesByTabId[owner] ?? null).find(p => p.leaf === leaf);
        if (pane) installed = { leaf: pane.leaf, paneId: pane.paneId, pi: paneIncarnations.capture(pane.leaf, pane.paneId) };
      };

      // Fan the new node out from its caller, BEFORE the pane exists.
      //
      // The ordering is deliberate: `buildCanvasModel` reads `canvas.nodes` for a stored rect
      // and seeds a position only when there is none, so writing the geometry first means the
      // pane arrives and finds its place already chosen. Doing it afterwards would race the
      // seeding and produce a visible jump from a seeded slot to the arc.
      if (options.parentTerminalId && leafId) {
        const { planAgentPlacement } = await import('./components/Canvas/agentSpawnPlacement');
        const { buildCanvasModel } = await import('./components/Canvas/canvasSelectors');
        const { setNodeGeom, setEdges } = await import('./store/slices/canvasSlice');
        if (!current()) return;
        const state = store.getState();
        const plan = planAgentPlacement(
          buildCanvasModel(state),
          state.canvas.edges,
          options.parentTerminalId,
          leafId,
        );
        if (plan) dispatch(setNodeGeom({ id: plan.terminalId, rect: plan.rect }));

        // Refresh the edge mirror. `canvas.edges` is only filled by `fetchGraph()` when
        // Canvas Mode MOUNTS (Task 18), so without this the wire the backend just wrote does
        // not appear until the user toggles the canvas off and on — which is precisely the
        // thing Task 20's acceptance check says must not be necessary.
        const { fetchGraph } = await import('./services/canvasGraph');
        void fetchGraph().then((graph) => { if (graph && current()) dispatch(setEdges(graph.edges)); });
      }

      // `store` is the file-scoped Redux store import (the same instance as
      // window.__REDUX_STORE__) — always defined, so no local alias/shadow.
      if (!current()) return;
      const activateOnApiCreate = !!store.getState()?.settings?.activateTabOnApiCreate;
      const tabCount = store.getState()?.tabs?.tabs?.length ?? 0;

      const tabExists = (id?: string) =>
        !!(window as any).__REDUX_STORE__?.getState()?.tabs?.tabs?.find((t: any) => t.id === id);

      // Read live, not captured, so a caller in THIS window that was recoloured
      // between the agent's request and this event contributes its new colour
      // rather than one snapshotted earlier.
      //
      // Two cases this does NOT cover, both by design. A cross-window caller is
      // not in this store at all, so the transported `parentTitleColor` decides
      // and may be one mirror round-trip stale. And a caller CLEARED inside that
      // same window reads as "no colour", which is indistinguishable here from
      // "not my window", so a not-yet-cleared payload can still win. Inheritance
      // is a one-time copy either way: the new tab keeps whatever it is given.
      const titleColorForTerminal = (id?: string) => terminalTitleColor(store.getState(), id);
      // Colour a SPLIT pane must wear to match the agent that asked for it. Omitted when the
      // tab already wears that colour (the pane falls back to it) so no redundant pane-level
      // colour is pinned; omitted when there is no caller colour so the split target's applies.
      const splitTitleColor = (splitTabId?: string): string | undefined => {
        const c = titleColorForTerminal(options.parentTerminalId) || options.parentTitleColor || undefined;
        if (!c) return undefined;
        const tabColor = store.getState().tabs.tabs.find((t: any) => t.id === splitTabId)?.titleColor;
        return c === tabColor ? undefined : c;
      };

      if (options.sessionKey && !paneId && !tabId) {
        collectRecovered(options);
        return;
      }

      if (terminalId && !paneId && (!tabId || !tabExists(tabId))) {
        // Mode 0: Create a NEW tab for a backend-spawned terminal that has no
        // open UI tab yet (e.g. an agent created it via the API). The backend now
        // ALWAYS sends a generated tb- id, so we must also create the tab when
        // that id matches no open tab — not only when tabId is absent. (Splits,
        // which carry a paneId, are handled by Mode 1.)
        console.log(`API: Creating new tab for backend terminal ${terminalId} (tabId ${tabId || 'none'})`);

        const terminalService = (window as any).terminalService;
        if (!(window as any).tabPanes) (window as any).tabPanes = {};
        const { setActiveTab } = await import('./store/slices/tabsSlice');
        const { addTabTree, setActiveTabId } = await import('./store/slices/panesSlice');

        if (!current()) return;
        runApiCreateMode0(options, {
          dispatch,
          generateId,
          defaultProfile,
          registerExistingTerminal: (leaf, proc) => terminalService?.registerExistingTerminal(leaf, proc),
          tabPanes: (window as any).tabPanes,
          tabExists,
          activateOnApiCreate,
          tabCount,
          addTab,
          addTabTree,
          setActiveTab,
          setActiveTabId,
          titleColorForTerminal,
          notifyTabCreated: ({ terminalId: notifiedTerminalId, tabId: notifiedTabId, name: notifiedName }) => {
            if (window.electronAPI) {
              window.electronAPI.sendToMain('api:terminalTabCreated', {
                terminalId: notifiedTerminalId,
                tabId: notifiedTabId,
                name: notifiedName,
                success: true,
              });
            }
          },
        });
        return;
      }

      if (tabId && paneId) {
        // Mode 1: Split an existing pane in a specific tab
        // `terminalId` here is the resolved backend PROCESS id (see the
        // resolveApiCreateIds destructure above) — used, not the block-scoped
        // `processId` this branch later re-derives from the split's own pane
        // tree, to avoid shadowing it.
        console.log(`API: Splitting pane ${paneId} in tab ${tabId} with leaf ${leafId} / process ${terminalId}`);

        // Bind the backend PTY to the LEAF id, not to itself. Before P0-A this
        // was `registerExistingTerminal(terminalId, terminalId)` with a `pc-*`
        // value on both sides, so the pane tree carried a process id as its
        // leaf — which StateManager.sanitizeLayoutData then rewrote to a fresh
        // `tm-*` on the next restore, orphaning the binding (design 011 §6).
        // TerminalPane's mount effect checks `getProcessId(terminalId)` FIRST
        // (TerminalPane.tsx:174-176), so this binding is what stops it spawning
        // a second PTY on top of the API-created one.
        if (leafId && terminalId) {
          const terminalService = (window as any).terminalService;
          terminalService?.registerExistingTerminal(leafId, terminalId);
        }

        // Get the pane tree before the split to find existing terminal IDs.
        // Read from the authoritative per-tab Redux store (not the legacy
        // window.tabPanes mirror, which can be stale) — otherwise the post-split
        // findNewestTerminal() could mis-identify a pre-existing terminal as the
        // new one and report the wrong id/processId in api:terminalTabCreated.
        const paneTreeBefore = store?.getState()?.panes?.treesByTabId?.[tabId] ?? null;
        const existingTerminalIds = new Set<string>();
        const collectTerminalIds = (node: any) => {
          if (!node) return;
          if (node.type === 'terminal' && node.terminalId) {
            existingTerminalIds.add(node.terminalId);
          }
          if (node.children) {
            node.children.forEach(collectTerminalIds);
          }
        };
        collectTerminalIds(paneTreeBefore);

        // Add the pane to the target tab directly — never activate it.
        const { splitPaneInTab } = await import('./store/slices/panesSlice');
        if (!current()) return;
        dispatch(splitPaneInTab({
          tabId: tabId,
          paneId: paneId,
          direction: direction || 'vertical', // Default to vertical if not specified
          shellType: profile || defaultProfile || 'cmd',
          name: name,
          terminalId: leafId, // the tm- leaf the backend minted
          apiCreated: true, // plan 048 — Canvas Mode's Main only filter
          titleColor: splitTitleColor(tabId),
        }));

        captureInstalled(tabId, leafId);
        // The new terminal will be created automatically by TerminalPane
        // Wait for it to be created
        await new Promise(resolve => setTimeout(resolve, 1000));

        if (!current()) return;
        // Find the newly created terminal. Read the updated tree for THIS tab
        // from the authoritative per-tab store, and keep window.tabPanes in sync.
        const paneTree = store?.getState()?.panes?.treesByTabId?.[tabId] ?? null;
        if (paneTree) {
          if (!(window as any).tabPanes) (window as any).tabPanes = {};
          (window as any).tabPanes[tabId] = paneTree;
        }

        // A concurrent split is not the subject of this request.
        const newestTerminalId = installed?.leaf;
        const newestPaneId = installed?.paneId;

        const terminalService = (window as any).terminalService;
        let processId = newestTerminalId ? terminalService?.getProcessId(newestTerminalId) : null;

        // 2 seconds. This used to be 20 retries for a `tm-`/`pane-terminal-` leaf
        // and 5 for anything else, on the theory that only a split pane had to be
        // spawned before its process existed. Design 014 mints a `tm-` leaf for
        // EVERY pane, so the short budget became unreachable — every terminal is
        // now spawned by the pane that carries it.
        const maxRetries = 20;
        const retryDelay = 100;

        if (!processId && newestTerminalId) {
          console.log(`API Mode 1: Process not ready for ${newestTerminalId}, waiting up to ${maxRetries * retryDelay}ms...`);
          for (let i = 0; i < maxRetries; i++) {
            await new Promise(resolve => setTimeout(resolve, retryDelay));
            processId = terminalService?.getProcessId(newestTerminalId);
            if (processId) {
              console.log(`API Mode 1: Found process ID ${processId} on retry ${i + 1} after ${(i + 1) * retryDelay}ms`);
              break;
            }
          }
        }

        // Send confirmation back - only include process ID if we actually have one
        if (current() && window.electronAPI) {
          const response: any = {
            terminalId: newestTerminalId || 'unknown',
            tabId: tabId,
            paneId: newestPaneId || paneId,
            name: name,
            success: true
          };

          // Only include processId if we actually found one
          if (processId) {
            response.processId = processId;
            console.log(`API Mode 1: Sending response with process ID: ${processId}`);
          } else {
            console.log(`API Mode 1: WARNING - No process ID found for terminal ${newestTerminalId}`);
          }

          window.electronAPI.sendToMain('api:terminalTabCreated', response);
        }

      } else if (tabId && !paneId) {
        // Mode 2: Find a pane in the tab to split
        console.log(`API: Creating terminal in tab ${tabId} (finding suitable pane)`);

        // Get the tab info first (store = file-scoped Redux import, always defined)
        const state = store.getState();
        const tab = state.tabs.tabs.find((t: any) => t.id === tabId);

        if (!tab) {
          throw new Error(`Tab ${tabId} not found`);
        }

        // The backend already spawned the process; register it so the new pane
        // reuses it (identity map: pane terminalId === LEAF, bound to the
        // backend process) instead of spawning a second, orphaned terminal.
        // `terminalId` here is the resolved process id (see the
        // resolveApiCreateIds destructure above), used rather than the
        // block-scoped `processId` this branch later re-derives, to avoid
        // shadowing it.
        if (leafId && terminalId) {
          (window as any).terminalService?.registerExistingTerminal(leafId, terminalId);
        }

        // Inspect THIS tab's tree from the authoritative per-tab store (not the
        // active-tab mirror) so we never need to activate it.
        const currentState = store.getState();
        const currentPaneTree = currentState.panes.treesByTabId?.[tabId] ?? null;

        console.log('API: Current tab pane tree:', JSON.stringify(currentPaneTree, null, 2));

        // Check if we have a pane tree with actual terminals
        let hasValidPaneTree = false;
        const checkForTerminals = (node: any): boolean => {
          if (!node) return false;
          if (node.type === 'terminal' && node.terminalId) return true;
          if (node.children) {
            return node.children.some((child: any) => checkForTerminals(child));
          }
          return false;
        };

        if (currentPaneTree) {
          hasValidPaneTree = checkForTerminals(currentPaneTree);
        }

        if (!currentPaneTree || !hasValidPaneTree) {
          // No pane tree or no terminals - create a new terminal instead of splitting
          console.log('API: No valid pane tree found, creating new terminal in tab');

          // Seed a single terminal in THIS tab without activating it.
          const { splitPaneInTab } = await import('./store/slices/panesSlice');
          const newTerminalId = leafId || generateId('tm');
          if (!current()) return;
          dispatch(splitPaneInTab({
            tabId: tabId,
            direction: direction || 'vertical',
            shellType: profile || tab.shellType || defaultProfile || 'cmd',
            name: name || tab.title,
            terminalId: newTerminalId,
            apiCreated: true, // plan 048
            titleColor: splitTitleColor(tabId),
          }));

          captureInstalled(tabId, newTerminalId);
          // Mirror to the legacy window map for persistence/readers.
          const seededTree = store?.getState()?.panes?.treesByTabId?.[tabId] ?? null;
          if (seededTree) {
            if (!(window as any).tabPanes) (window as any).tabPanes = {};
            (window as any).tabPanes[tabId] = seededTree;
          }
          const newPaneId = installed?.paneId;

          console.log('API: Created new terminal in empty tab:', (window as any).tabPanes?.[tabId]);

          // Wait for terminal to be created
          await new Promise(resolve => setTimeout(resolve, 1000));

          // Get the terminal service and wait for process
          const terminalService = (window as any).terminalService;
          let processId = terminalService?.getProcessId(newTerminalId);

          // Wait for process with extended timeout
          const maxRetries = 20; // 2 seconds
          const retryDelay = 100;

          if (!processId) {
            console.log(`API: Waiting for process for new terminal ${newTerminalId}...`);
            for (let i = 0; i < maxRetries; i++) {
              await new Promise(resolve => setTimeout(resolve, retryDelay));
              processId = terminalService?.getProcessId(newTerminalId);
              if (processId) {
                console.log(`API: Found process ID ${processId} after ${(i + 1) * retryDelay}ms`);
                break;
              }
            }
          }

          // Send response
          if (current() && window.electronAPI) {
            const response: any = {
              terminalId: newTerminalId,
              tabId: tabId,
              paneId: newPaneId,
              name: name,
              success: true
            };

            if (processId) {
              response.processId = processId;
              console.log(`API: Sending response with process ID: ${processId}`);
            } else {
              console.log(`API: WARNING - No process ID found for terminal ${newTerminalId}`);
            }

            window.electronAPI.sendToMain('api:terminalTabCreated', response);
          }

          return; // Exit early, we're done
        }

        // Use the current pane tree from Redux
        let paneTree = currentPaneTree;

        // Auto-distribution logic when no direction specified
        let autoDirection: 'horizontal' | 'vertical' = direction || 'vertical';
        if (!direction) {
          // Count terminals and analyze tree structure
          const analyzeTree = (node: any): { terminalCount: number; maxDepth: number; structure: any } => {
            if (node.type === 'terminal') {
              return { terminalCount: 1, maxDepth: 0, structure: { type: 'terminal' } };
            }

            if (node.type === 'split' && node.children) {
              let totalTerminals = 0;
              let maxChildDepth = 0;
              const childStructures: any[] = [];

              for (const child of node.children) {
                const childAnalysis = analyzeTree(child);
                totalTerminals += childAnalysis.terminalCount;
                maxChildDepth = Math.max(maxChildDepth, childAnalysis.maxDepth);
                childStructures.push(childAnalysis);
              }

              return {
                terminalCount: totalTerminals,
                maxDepth: maxChildDepth + 1,
                structure: {
                  type: 'split',
                  direction: node.direction,
                  children: childStructures
                }
              };
            }

            return { terminalCount: 0, maxDepth: 0, structure: {} };
          };

          const treeAnalysis = analyzeTree(paneTree);
          console.log(`API: Tree analysis - Terminals: ${treeAnalysis.terminalCount}, Max depth: ${treeAnalysis.maxDepth}`);

          // Smart auto-distribution algorithm
          if (treeAnalysis.terminalCount === 1) {
            // First split is always vertical (side by side)
            autoDirection = 'vertical';
          } else if (treeAnalysis.terminalCount === 2) {
            // Third terminal: check current structure
            if (paneTree.type === 'split' && paneTree.direction === 'vertical') {
              // We have 2 terminals side by side, split one horizontally
              autoDirection = 'horizontal';
            } else {
              autoDirection = 'vertical';
            }
          } else {
            // For 4+ terminals, alternate to create balanced layout
            // Count splits at each level to determine best direction
            let verticalSplits = 0;
            let horizontalSplits = 0;

            const countSplits = (node: any) => {
              if (node.type === 'split') {
                if (node.direction === 'vertical') verticalSplits++;
                else horizontalSplits++;

                if (node.children) {
                  node.children.forEach((child: any) => countSplits(child));
                }
              }
            };

            countSplits(paneTree);

            // Balance the splits - prefer the direction with fewer splits
            autoDirection = verticalSplits > horizontalSplits ? 'horizontal' : 'vertical';

            console.log(`API: Split counts - Vertical: ${verticalSplits}, Horizontal: ${horizontalSplits}`);
          }

          console.log(`API: Auto-distribution selected: ${autoDirection} split`);
        }

        // Find the best pane to split for even distribution
        const findBestPaneToSplit = (node: any, path: string[] = []): { paneId: string; score: number; path: string[] } | null => {
          if (node.type === 'terminal') {
            // Score based on path depth - prefer shallower terminals for more even distribution
            return { paneId: node.id, score: path.length, path };
          }

          if (node.type === 'split' && node.children) {
            let bestCandidate: { paneId: string; score: number; path: string[] } | null = null;

            for (let i = 0; i < node.children.length; i++) {
              const childPath = [...path, `${node.direction}-${i}`];
              const candidate = findBestPaneToSplit(node.children[i], childPath);

              if (candidate) {
                if (!bestCandidate || candidate.score < bestCandidate.score) {
                  bestCandidate = candidate;
                }
              }
            }

            return bestCandidate;
          }

          return null;
        };

        const bestPane = findBestPaneToSplit(paneTree);
        if (!bestPane) {
          throw new Error('No terminal pane found in tab');
        }

        const targetPaneId = bestPane.paneId;
        console.log(`API: Selected pane ${targetPaneId} for ${autoDirection} split (depth: ${bestPane.score})`);

        // Collect existing terminal ids from THIS tab's tree before the split.
        const existingTerminalIds = new Set<string>();
        const collectTerminalIds = (node: any) => {
          if (!node) return;
          if (node.type === 'terminal' && node.terminalId) {
            existingTerminalIds.add(node.terminalId);
          }
          if (node.children) {
            node.children.forEach(collectTerminalIds);
          }
        };
        collectTerminalIds(store.getState().panes.treesByTabId?.[tabId] ?? null);

        // Split that pane in the target tab — never activate it.
        const { splitPaneInTab } = await import('./store/slices/panesSlice');
        if (!current()) return;
        dispatch(splitPaneInTab({
          tabId: tabId,
          paneId: targetPaneId,
          direction: autoDirection,
          shellType: profile || defaultProfile || 'cmd',
          name: name,
          terminalId: leafId, // the leaf the backend minted for this pane
          apiCreated: true, // plan 048
          titleColor: splitTitleColor(tabId),
        }));

        captureInstalled(tabId, leafId);
        console.log('API: Dispatched splitPaneInTab action');

        // Wait for the pane tree to update in Redux
        await new Promise(resolve => setTimeout(resolve, 100));

        if (!current()) return;
        // Read the updated tree for THIS tab (source of truth) and mirror it.
        const updatedTree = store.getState().panes.treesByTabId?.[tabId] ?? null;
        if (updatedTree) {
          if (!(window as any).tabPanes) (window as any).tabPanes = {};
          (window as any).tabPanes[tabId] = updatedTree;
          console.log('API: Updated tabPanes with per-tab Redux state');
        }

        // Force a re-read of the updated pane tree
        const updatedTabPanes = (window as any).tabPanes || {};
        console.log('API: Updated pane tree from tabPanes:', JSON.stringify(updatedTabPanes[tabId], null, 2));

        // Wait for terminal creation with smart polling
        console.log('API: Waiting for terminal to be created...');

        const expectedTerminalId = installed?.leaf;

        // Poll for the terminal to be created (max 2 seconds)
        const terminalSvc = (window as any).terminalService;
        let terminalReady = false;
        for (let i = 0; i < 20; i++) {  // 20 * 100ms = 2 seconds max
          if (expectedTerminalId && terminalSvc?.getProcessId(expectedTerminalId)) {
            console.log(`API: Terminal ${expectedTerminalId} is ready after ${(i + 1) * 100}ms`);
            terminalReady = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (!terminalReady) {
          console.log('API: Terminal not ready after 2 seconds, continuing anyway');
        }

        // Re-read THIS tab's pane tree from Redux after waiting.
        const finalPaneTree = store.getState().panes.treesByTabId?.[tabId] ?? null;
        console.log('API: Final tab pane tree after wait:', JSON.stringify(finalPaneTree, null, 2));

        // Also check tabPanes
        const finalTabPanes = (window as any).tabPanes || {};
        console.log('API: Final tabPanes tree after wait:', JSON.stringify(finalTabPanes[tabId], null, 2));

        // Check terminal service for all terminals
        const terminalServiceState = (window as any).terminalService;
        if (terminalServiceState) {
          console.log('API: Terminal service terminals:', Object.keys(terminalServiceState.terminals || {}));
        }

        const newestTerminalId = installed?.leaf;
        const newestPaneId = installed?.paneId;

        console.log('API: Found newest terminal:', newestTerminalId, 'in pane:', newestPaneId);

        const terminalService = (window as any).terminalService;
        console.log('API: Terminal service available:', !!terminalService);
        if (terminalService) {
          console.log('API: Terminal service terminals:', Object.keys(terminalService.terminals || {}));
        }

        // Try to get process ID (wait longer for pane terminals)
        let processId = newestTerminalId ? terminalService?.getProcessId(newestTerminalId) : null;

        // 2 seconds. This used to be 20 retries for a `tm-`/`pane-terminal-` leaf
        // and 5 for anything else, on the theory that only a split pane had to be
        // spawned before its process existed. Design 014 mints a `tm-` leaf for
        // EVERY pane, so the short budget became unreachable — every terminal is
        // now spawned by the pane that carries it.
        const maxRetries = 20;
        const retryDelay = 100;

        if (!processId && newestTerminalId) {
          console.log(`API: Process not ready for ${newestTerminalId}, waiting up to ${maxRetries * retryDelay}ms...`);
          for (let i = 0; i < maxRetries; i++) {
            await new Promise(resolve => setTimeout(resolve, retryDelay));
            processId = terminalService?.getProcessId(newestTerminalId);
            if (processId) {
              console.log(`API: Found process ID ${processId} on retry ${i + 1} after ${(i + 1) * retryDelay}ms`);
              break;
            }
            // Also check if the terminal exists in the terminal service
            if (i % 5 === 4) {
              console.log(`API: Still waiting for terminal ${newestTerminalId} to be created... (${(i + 1) * retryDelay}ms elapsed)`);
              if (terminalService && terminalService.terminals) {
                console.log('API: Current terminals in service:', Object.keys(terminalService.terminals));
              }
            }
          }
        }

        console.log('API: Looking for process ID for terminal:', newestTerminalId);
        console.log('API: Terminal process ID:', processId);

        // Send response - only include process ID if we actually have one
        if (current() && window.electronAPI) {
          const response: any = {
            terminalId: newestTerminalId || 'unknown',
            tabId: tabId,
            paneId: newestPaneId || targetPaneId,
            name: name,
            success: true
          };

          // Only include processId if we actually found one
          if (processId) {
            response.processId = processId;
            console.log(`API: Sending response with process ID: ${processId}`);
          } else {
            console.log(`API: WARNING - No process ID found for terminal ${newestTerminalId}, response will trigger fallback logic`);
          }

          window.electronAPI.sendToMain('api:terminalTabCreated', response);
        }

      } else {
        // Mode 3: Create a new tab (original behavior — no backend-spawned terminal).
        console.log('API: Creating new tab with terminal');

        // Generate unique tab ID
        const newTabId = generateId('tb');

        // Create new tab
        const newTab = buildApiCreatedTab({
          targetTabId: newTabId,
          name,
          profile,
          defaultProfile,
          fallbackTitle: 'API Terminal',
          shellTypeFallback: 'cmd',
          // Same inheritance as Mode 0 — this branch mints a tab too, so
          // leaving it out would make the colour depend on which mode the
          // backend happened to take.
          titleColor: titleColorForTerminal(options.parentTerminalId) || options.parentTitleColor || undefined,
        });

        // Store the pane tree for this tab
        if (!(window as any).tabPanes) {
          (window as any).tabPanes = {};
        }

        const newPaneId = generateId('pn');
        const paneTree = buildApiFallbackPane(newPaneId, newTabId, name, profile || defaultProfile || 'cmd');

        // Seed the authoritative per-tab tree and add the tab. Default: do NOT
        // steal focus (same rule as Mode 0). Activate only when the user opted in
        // or there is no tab at all.
        const { setActiveTab } = await import('./store/slices/tabsSlice');
        const { addTabTree, setActiveTabId } = await import('./store/slices/panesSlice');
        if (!current()) return;
        (window as any).tabPanes[newTabId] = paneTree;
        const shouldActivate = activateOnApiCreate || tabCount === 0;
        dispatch(addTab({ ...newTab, isActive: shouldActivate }));
        dispatch(addTabTree({ tabId: newTabId, tree: paneTree }));
        if (shouldActivate) {
          dispatch(setActiveTab(newTabId));
          dispatch(setActiveTabId(newTabId));
        }

        captureInstalled(newTabId, newTabId);
        // Wait for terminal to be created
        await new Promise(resolve => setTimeout(resolve, 500));

        // Get the process ID
        const terminalService = (window as any).terminalService;
        const processId = terminalService?.getProcessId(newTabId);

        // Send confirmation back to main process
        if (current() && window.electronAPI) {
          window.electronAPI.sendToMain('api:terminalTabCreated', {
            terminalId: newTabId,
            processId: processId || null,
            tabId: newTabId,
            paneId: newPaneId,
            name: name,
            success: true
          });
        }
      }
    } catch (error: any) {
      console.error('Failed to create API terminal tab:', error);
      if (window.electronAPI) {
        window.electronAPI.sendToMain('api:terminalTabCreated', {
          error: error.message,
          success: false
        });
      }
    }
  };

  const handleRequestTabsData = () => {
    try {
      console.log('UI: Gathering tabs data for API');

      // Get tabs from Redux store
      const store = (window as any).__REDUX_STORE__;
      if (!store) {
        throw new Error('Redux store not found');
      }

      const state = store.getState();
      const currentTabs = state.tabs.tabs || [];
      const tabPanes = (window as any).tabPanes || {};

      console.log('Found tabs:', currentTabs.length, 'Tab panes:', Object.keys(tabPanes).length);

      // Function to extract pane info
      const extractPaneInfo = (node: any): any => {
        if (!node) return null;

        if (node.type === 'terminal') {
          return {
            id: node.id,
            type: 'terminal',
            terminalId: node.terminalId,
            name: node.name || 'Terminal'
          };
        } else if (node.type === 'split') {
          return {
            id: node.id,
            type: 'split',
            direction: node.direction,
            children: node.children ? node.children.map(extractPaneInfo) : []
          };
        }
        return null;
      };

      // Build tab information with pane structure
      const tabsData = currentTabs.map((tab: any) => {
        const paneTree = tabPanes[tab.id];

        return {
          id: tab.id,
          title: tab.title,
          shellType: tab.shellType,
          isActive: tab.isActive,
          panes: paneTree ? extractPaneInfo(paneTree) : null
        };
      });

      console.log('Sending tabs data:', tabsData);

      // Send the data back to main process
      if (window.electronAPI) {
        window.electronAPI.sendToMain('ui:tabsData', tabsData);
      }
    } catch (error: any) {
      console.error('Failed to gather tabs data:', error);
      if (window.electronAPI) {
        window.electronAPI.sendToMain('ui:tabsData', { error: error.message });
      }
    }
  };

  useEffect(() => installInputBroadcast(store), []);

  return (
    <div className="app">
      <SshConnectionsDialogHost>
        <PaneDragProvider>
          <TitleBar />
          <BroadcastOverlay />
          <div className="app-body">
            {/* Canvas Mode used to be a sibling overlay here. It is now a tab, rendered
                by TerminalContainer alongside every other tab — see services/openCanvas.ts
                and backlog/007 §4. */}
            <TerminalContainer />
          </div>
        </PaneDragProvider>
      </SshConnectionsDialogHost>
      <LayoutManager />
      <GlobalDialog />
      <ToastContainer />
      {/* App-level incoming-pairing consent dialog — reachable even when Settings
          is closed (the tray/background scenario peering targets). */}
      <GlobalPeerRequests />
      <GlobalHostNotices />

      {/* First-run EULA acceptance gate (renders only until accepted). */}
      <EulaAcceptModal />

      {/* The automation editor's second home, for the pane context menu and Canvas Mode
          (`plan/028` item D). Renders nothing until one of them asks for a rule. */}
      <GlobalAutomationEditor />

      <ConfirmDialog
        isOpen={showCloseConfirm}
        title={closeQuitsApp ? 'Quit Auto Terminal' : 'Close Window'}
        message={closeQuitsApp
          ? 'Are you sure you want to quit? Every window closes, and all open terminals and running processes will be terminated.'
          : 'Close this window? Its terminals and running processes will be terminated. Other windows stay open.'}
        onConfirm={async () => {
          setShowCloseConfirm(false);
          // Persist state before this window closes (or the app exits).
          // Unlike `beforeunload` (which cannot await), this is a plain onClick
          // handler, so it can safely await the cwd refresh before saving —
          // capturing fresh directories instead of relying on the last 30s
          // autosave tick.
          //
          // BOUNDED, though: the dialog is already gone by this point, so the
          // user is staring at an app that has visibly accepted "Quit" while we
          // wait on a process scan. Past this budget we save what we have — a
          // stale directory is a far better outcome than a quit that looks hung.
          await saveStateWithCwds(500);
          // Rust decides: destroy just this window, or exit if it's the main or last one.
          window.electronAPI?.confirmCloseApp?.();
        }}
        onCancel={() => setShowCloseConfirm(false)}
        destructive
        confirmText={closeQuitsApp ? 'Quit' : 'Close Window'}
        confirmMnemonic={closeQuitsApp ? 'Q' : 'C'}
        cancelText="Cancel"
        cancelMnemonic="A"
      />
    </div>
  );
};

export default App;
