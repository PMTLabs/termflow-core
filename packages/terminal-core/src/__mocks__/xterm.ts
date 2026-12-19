// Fake @xterm/xterm for jsdom unit tests — real xterm touches canvas/DOM internals
// that jsdom can't provide. This mock captures the engine's wiring (onData/onResize/
// onTitleChange/attachCustomKeyEventHandler) and records writes so tests can assert
// behavior without faking anything into a no-op that hides bugs.

type Dataable = (data: string) => void;
type Resizable = (size: { cols: number; rows: number }) => void;
type Titleable = (title: string) => void;
type KeyHandler = (event: KeyboardEvent) => boolean;

interface Disposable {
  dispose(): void;
}

function makeDisposable(remove: () => void): Disposable {
  return { dispose: remove };
}

export class Terminal {
  rows = 24;
  cols = 80;
  // Real xterm initialises `options` from the constructor arg; the engine reads
  // these back (e.g. options.fontSize, options.allowProposedApi) so we keep them.
  options: Record<string, unknown>;

  // Set by open() so the create-or-reattach path can detect a live element.
  element: HTMLElement | undefined;

  unicode = { activeVersion: '6' as string };

  buffer = {
    active: {
      cursorX: 0,
      cursorY: 0,
      // Viewport position within the scrollback. viewportY >= baseY means the
      // viewport is pinned to the bottom (following live output). Tests set these
      // to exercise refreshSearch's scroll-preservation.
      viewportY: 0,
      baseY: 0,
      // Buffer type: 'normal' (main/scrollback) or 'alternate' (alt-screen, e.g. vim/less).
      // The alt-screen state heal (Task 6) checks this before reset()ing.
      type: 'normal' as 'normal' | 'alternate',
      // Settable line content so capture/suggest tests can simulate shell echo.
      __lines: [] as Array<{ text: string; isWrapped: boolean } | undefined>,
      // Total addressable rows (scrollback + screen). Real xterm exposes
      // buffer.active.length; the logical-line math walks [0, length).
      get length(): number {
        return this.__lines.length;
      },
      getLine(
        n: number,
      ):
        | {
            isWrapped: boolean;
            translateToString(trim?: boolean, startCol?: number, endCol?: number): string;
          }
        | undefined {
        const entry = this.__lines[n];
        if (entry === undefined) return undefined;
        return {
          isWrapped: entry.isWrapped,
          translateToString: (trim?: boolean, startCol?: number, endCol?: number) => {
            let t = entry.text.slice(startCol ?? 0, endCol);
            if (trim) t = t.replace(/\s+$/, '');
            return t;
          },
        };
      },
    },
  };

  // Scroll calls recorded so tests can assert refreshSearch restores the viewport
  // instead of letting the search addon yank it to the active match.
  scrollToBottomCount = 0;
  scrollToLineCalls: number[] = [];
  scrollPagesCalls: number[] = [];
  scrollLinesCalls: number[] = [];

  scrollToBottom(): void {
    this.scrollToBottomCount++;
    // Mirror real xterm: bottom == baseY. Lets tests assert the viewport was
    // genuinely restored after findNext moved it, not just that this was called.
    this.buffer.active.viewportY = this.buffer.active.baseY;
  }

  scrollToLine(line: number): void {
    this.scrollToLineCalls.push(line);
    this.buffer.active.viewportY = line;
  }

  scrollLines(amount: number): void {
    this.scrollLinesCalls.push(amount);
    // Mirror real xterm: move by whole rows, clamped to the buffer.
    this.buffer.active.viewportY = Math.max(
      0,
      Math.min(this.buffer.active.baseY, this.buffer.active.viewportY + amount),
    );
  }

  scrollPages(pageCount: number): void {
    this.scrollPagesCalls.push(pageCount);
    // Mirror real xterm: move by a viewport height per page, clamped to the buffer.
    this.buffer.active.viewportY = Math.max(
      0,
      Math.min(this.buffer.active.baseY, this.buffer.active.viewportY + pageCount * this.rows),
    );
  }

  // Captured callbacks — tests drive these to simulate real xterm events.
  dataCallbacks: Dataable[] = [];
  resizeCallbacks: Resizable[] = [];
  titleCallbacks: Titleable[] = [];
  writeParsedCallbacks: Array<() => void> = [];
  selectionChangeCallbacks: Array<() => void> = [];
  keyHandler: KeyHandler | null = null;

  // CSI handlers registered by the enhanced-keyboard wiring (Kitty/modifyOtherKeys/Sixel).
  // Stored as a LIFO-chaining callable keyed by `${prefix ?? ''}${final}` so existing tests
  // can call `term.csiHandlers[k](params)` directly while multiple handlers stack faithfully.
  csiHandlers: Record<string, (params: (number | number[])[]) => boolean> = {};
  private csiHandlerLists: Record<string, Array<(params: (number | number[])[]) => boolean>> = {};
  // DCS handlers (plan 074 Sixel), keyed by `${intermediates ?? ''}${final}`.
  dcsHandlers: Record<string, (data: string, params: (number | number[])[]) => boolean> = {};
  // OSC handlers (backlog 011 prompt-render heal), keyed by identifier.
  oscHandlers: Record<number, (data: string) => boolean> = {};
  // ESC handlers (plan 073 RIS reset), keyed by final char.
  escHandlers: Record<string, () => boolean> = {};
  parser = {
    registerCsiHandler: (
      id: { prefix?: string; final: string },
      cb: (params: (number | number[])[]) => boolean,
    ): Disposable => {
      const k = `${id.prefix ?? ''}${id.final}`;
      const list = (this.csiHandlerLists[k] ??= []);
      list.push(cb);
      this.csiHandlers[k] = (params: (number | number[])[]) => {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i](params)) return true;
        }
        return false;
      };
      return makeDisposable(() => {
        const idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) {
          delete this.csiHandlerLists[k];
          delete this.csiHandlers[k];
        }
      });
    },
    registerDcsHandler: (
      id: { prefix?: string; intermediates?: string; final: string },
      cb: (data: string, params: (number | number[])[]) => boolean,
    ): Disposable => {
      const k = `${id.prefix ?? ''}${id.intermediates ?? ''}${id.final}`;
      this.dcsHandlers[k] = cb;
      return makeDisposable(() => {
        delete this.dcsHandlers[k];
      });
    },
    registerOscHandler: (ident: number, cb: (data: string) => boolean): Disposable => {
      this.oscHandlers[ident] = cb;
      return makeDisposable(() => {
        delete this.oscHandlers[ident];
      });
    },
    registerEscHandler: (
      id: { intermediates?: string; final: string },
      cb: () => boolean,
    ): Disposable => {
      const k = `${id.intermediates ?? ''}${id.final}`;
      this.escHandlers[k] = cb;
      return makeDisposable(() => {
        delete this.escHandlers[k];
      });
    },
  };

  // Recorded side effects.
  written: string[] = [];
  pasted: string[] = [];
  private userInputCallbacks: Array<() => void> = [];
  _core = { coreService: {
    onUserInput: (cb: () => void) => {
      this.userInputCallbacks.push(cb);
      return makeDisposable(() => { this.userInputCallbacks = this.userInputCallbacks.filter(fn => fn !== cb); });
    },
    triggerDataEvent: (data: string, user = false) => {
      if (user) this.userInputCallbacks.forEach(cb => cb());
      this.dataCallbacks.forEach(cb => cb(data));
    },
  } };
  emitReply(data: string): void { this._core.coreService.triggerDataEvent(data, false); }
  bracketedPasteMode = false;
  applicationCursorKeysMode = false;
  loadedAddons: unknown[] = [];
  resetCount = 0;
  clearCount = 0;
  refreshCalls: Array<[number, number]> = [];
  selectAllCount = 0;
  focusCount = 0;
  selection = '';
  // Real xterm exposes term.modes.mouseTrackingMode; the engine reads it to decide
  // whether to retain a selection for the context-menu copy fallback. Tests set this.
  mouseTrackingMode: 'none' | 'x10' | 'vt200' | 'drag' | 'any' = 'none';
  // Real xterm exposes term.modes.sendFocusMode (DECSET/DECRST 1004); the engine
  // reads it as a suggestions-suppression signal.
  sendFocusMode = false;

  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
  }

  loadAddon(addon: unknown): void {
    this.loadedAddons.push(addon);

    // FAITHFUL TO xterm 6.0.0's AddonManager (pre-review `138`). The real
    // implementation REPLACES the addon instance's own `.dispose` with a wrapper and
    // latches `isDisposed` BEFORE invoking the original:
    //
    //   loadAddon(e,t){const i={instance:t,dispose:t.dispose,isDisposed:!1};
    //     this._addons.push(i), t.dispose=()=>this._wrappedAddonDispose(i), t.activate(e)}
    //   _wrappedAddonDispose(e){ if(e.isDisposed) return;
    //     ...; e.isDisposed=!0, e.dispose.apply(e.instance), this._addons.splice(t,1) }
    //
    // The consequence is the whole point: if the original dispose THROWS, the latch is
    // already set, so every later dispose() on that instance returns silently — no
    // work, no exception. Two CRITICALs lived in that gap for nine spec revisions and
    // six external review rounds precisely because this mock did not model it: every
    // quarantine/demotion test built plain objects that could throw forever, a
    // contract no real addon has. A mock that is kinder than reality certifies
    // behaviour that does not exist.
    const rec = {
      instance: addon as { dispose?: () => void },
      dispose: (addon as { dispose?: () => void }).dispose,
      isDisposed: false,
    };
    if (typeof rec.dispose === 'function') {
      (addon as { dispose: () => void }).dispose = () => {
        if (rec.isDisposed) return;
        rec.isDisposed = true;
        rec.dispose!.apply(rec.instance);
      };
    }

    // Real xterm activates the addon with the terminal on load. The search-addon
    // mock uses this to capture the terminal so its findNext can simulate the
    // scroll-to-match side effect that refreshSearch's restore counteracts.
    const a = addon as { activate?: (t: unknown) => void };
    if (typeof a.activate === 'function') a.activate(this);
  }

  // Real xterm v6 API used by the backlog-003 file-path link provider. Returns a
  // disposable; tests don't exercise hover/click so the provider body isn't run.
  registerLinkProvider(_provider: unknown): Disposable {
    return makeDisposable(() => {});
  }

  open(container: HTMLElement): void {
    // Real xterm appends its render element to the container; emulate enough that
    // the reattach path (`cached.terminal.element`) sees a live node.
    const el = (typeof document !== 'undefined' ? document.createElement('div') : ({} as HTMLElement));
    // Real xterm classes its render element `terminal xterm`. Carried here so a
    // test can tell a terminal surface apart from the pane's other children.
    if (typeof (el as HTMLElement).className === 'string') el.className = 'terminal xterm';
    this.element = el;
    if (container && typeof (container as HTMLElement).appendChild === 'function') {
      container.appendChild(el);
    }
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }

  // --- Marker / decoration surface -----------------------------------------
  // Real xterm anchors a marker at `buffer.ybase + buffer.y + offset` and returns
  // a NON-nullable IMarker (xterm.d.ts:1147 — its "or undefined" docstring is
  // stale). registerDecoration DOES return undefined on the alt buffer or a
  // disposed marker. Modelled here so EndedRegionTracker tests mean something.
  decorations: {
    options: Record<string, unknown>;
    disposed: boolean;
    element: HTMLElement;
    /** Retained onRender subscribers — emitRender() re-fires these, as xterm does. */
    renderCbs: Array<(el: HTMLElement) => void>;
    dispose(): void;
    onRender(cb: (el: HTMLElement) => void): Disposable;
  }[] = [];
  private __decorationsFail = false;

  // Every marker ever registered, in creation order — lets tests reach the region's
  // start/end brackets (markers[0]/markers[2] for a single withRegion) to simulate
  // scrollback trims and reflow span changes.
  markers: { line: number; isDisposed: boolean; dispose(): void }[] = [];

  registerMarker(offset: number = 0): { line: number; isDisposed: boolean; dispose(): void } {
    // Real xterm anchors at buffer.ybase + buffer.y + offset. __setCursorLine sets
    // that absolute cursor line so paint()'s `row - (baseY+cursorY)` offsets resolve.
    const marker = {
      line: this.buffer.active.baseY + this.buffer.active.cursorY + offset,
      isDisposed: false,
      dispose(): void { marker.isDisposed = true; },
    };
    this.markers.push(marker);
    return marker;
  }

  registerDecoration(
    options: Record<string, unknown>,
  ):
    | {
        options: Record<string, unknown>;
        disposed: boolean;
        element: HTMLElement;
        dispose(): void;
        onRender(cb: (el: HTMLElement) => void): Disposable;
      }
    | undefined {
    if (this.__decorationsFail) return undefined;
    // Real IDecoration.onRender fires with the rendered element each frame; the
    // rail styling narrows that element. Model it with a jsdom element so the
    // onRender path is exercised and its px styling can be asserted.
    const element =
      typeof document !== 'undefined' ? document.createElement('div') : ({ style: {} } as HTMLElement);
    // Real xterm RETAINS every onRender subscriber and re-fires it on each refresh
    // pass (BufferDecorationRenderer._refreshStyle fires onRenderEmitter for every
    // decoration, visible or not, as long as its element exists). Firing once at
    // registration — as this mock used to — makes a permanent per-decoration
    // subscription indistinguishable from a one-shot, which hid a real per-frame
    // cost from the whole suite. Keep the callbacks and let emitRender() drive them.
    const renderCbs: Array<(el: HTMLElement) => void> = [];
    const d = {
      options,
      disposed: false,
      element,
      renderCbs,
      dispose(): void { d.disposed = true; renderCbs.length = 0; },
      onRender(cb: (el: HTMLElement) => void): Disposable {
        cb(element);
        renderCbs.push(cb);
        return makeDisposable(() => {
          const i = renderCbs.indexOf(cb);
          if (i >= 0) renderCbs.splice(i, 1);
        });
      },
    };
    this.decorations.push(d);
    return d;
  }

  /** Test hook: move the modelled cursor (absolute line) so the next marker anchors
   *  there and paint()'s per-row offsets resolve to the right rows. */
  __setCursorLine(line: number): void { this.buffer.active.cursorY = line; }
  /** Test hook: model the alt-buffer / disposed-marker case. */
  __failDecorations(v: boolean): void { this.__decorationsFail = v; }

  write(data: string, callback?: () => void): void {
    this.written.push(data);
    if (data.includes('\x1b[?1003h')) {
      this.mouseTrackingMode = 'any';
    } else if (data.includes('\x1b[?1002h')) {
      this.mouseTrackingMode = 'drag';
    } else if (data.includes('\x1b[?1000h')) {
      this.mouseTrackingMode = 'vt200';
    } else if (data.includes('\x1b[?9h')) {
      this.mouseTrackingMode = 'x10';
    } else if (
      data.includes('\x1b[?9l') ||
      data.includes('\x1b[?1000l') ||
      data.includes('\x1b[?1002l') ||
      data.includes('\x1b[?1003l')
    ) {
      this.mouseTrackingMode = 'none';
    }
    if (data.includes('\x1b[?1004h')) {
      this.sendFocusMode = true;
    } else if (data.includes('\x1b[?1004l')) {
      this.sendFocusMode = false;
    }
    callback?.();
  }

  // Real xterm routes pasted text OUT through the onData event (after bracketed-paste
  // / line-ending transforms), not through write(); emulate that so engine.paste()
  // tests see input reach bridge.write.
  paste(data: string): void {
    this.pasted.push(data);
    const text = data.replace(/\r?\n/g, '\r');
    this._core.coreService.triggerDataEvent(this.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text, true);
  }

  reset(): void {
    this.resetCount += 1;
    this.written = [];
    // Real xterm's reset() restores default modes; hydration relies on this
    // (reset, then the snapshot re-asserts any live input modes).
    this.mouseTrackingMode = 'none';
    this.sendFocusMode = false;
    this.bracketedPasteMode = false;
    this.applicationCursorKeysMode = false;
  }

  clear(): void {
    this.clearCount += 1;
  }

  selectAll(): void {
    this.selectAllCount += 1;
  }

  focus(): void {
    this.focusCount += 1;
  }

  refresh(start: number, end: number): void {
    this.refreshCalls.push([start, end]);
  }

  getSelection(): string {
    return this.selection;
  }

  hasSelection(): boolean {
    return this.selection.length > 0;
  }

  clearSelection(): void {
    this.selection = '';
  }

  onData(cb: Dataable): Disposable {
    this.dataCallbacks.push(cb);
    return makeDisposable(() => {
      this.dataCallbacks = this.dataCallbacks.filter((c) => c !== cb);
    });
  }

  onResize(cb: Resizable): Disposable {
    this.resizeCallbacks.push(cb);
    return makeDisposable(() => {
      this.resizeCallbacks = this.resizeCallbacks.filter((c) => c !== cb);
    });
  }

  onTitleChange(cb: Titleable): Disposable {
    this.titleCallbacks.push(cb);
    return makeDisposable(() => {
      this.titleCallbacks = this.titleCallbacks.filter((c) => c !== cb);
    });
  }

  onWriteParsed(cb: () => void): Disposable {
    this.writeParsedCallbacks.push(cb);
    return makeDisposable(() => {
      this.writeParsedCallbacks = this.writeParsedCallbacks.filter((c) => c !== cb);
    });
  }

  scrollCallbacks: Array<(viewportY: number) => void> = [];

  onScroll(cb: (viewportY: number) => void): Disposable {
    this.scrollCallbacks.push(cb);
    return makeDisposable(() => {
      this.scrollCallbacks = this.scrollCallbacks.filter((c) => c !== cb);
    });
  }

  // Real xterm fires onRender({start,end}) each time the grid re-renders; the ended-
  // region tracker uses it to re-place the HTML rail against the wash.
  renderCallbacks: Array<(e: { start: number; end: number }) => void> = [];

  onRender(cb: (e: { start: number; end: number }) => void): Disposable {
    this.renderCallbacks.push(cb);
    return makeDisposable(() => {
      this.renderCallbacks = this.renderCallbacks.filter((c) => c !== cb);
    });
  }

  // One frame. Real xterm's refresh pass drives BOTH the terminal-level onRender
  // and every live decoration's onRender, so a faithful frame must fire both —
  // otherwise per-decoration work is invisible to tests.
  emitRender(): void {
    this.renderCallbacks.forEach((cb) => cb({ start: 0, end: Math.max(0, this.rows - 1) }));
    for (const d of this.decorations) {
      if (d.disposed) continue;
      for (const cb of [...d.renderCbs]) cb(d.element);
    }
  }

  onSelectionChange(cb: () => void): Disposable {
    this.selectionChangeCallbacks.push(cb);
    return makeDisposable(() => {
      this.selectionChangeCallbacks = this.selectionChangeCallbacks.filter((c) => c !== cb);
    });
  }

  // Mirrors real xterm's term.modes (only the fields the engine reads).
  get modes(): {
    mouseTrackingMode: 'none' | 'x10' | 'vt200' | 'drag' | 'any';
    sendFocusMode: boolean;
    bracketedPasteMode: boolean;
    applicationCursorKeysMode: boolean;
  } {
    return { mouseTrackingMode: this.mouseTrackingMode, sendFocusMode: this.sendFocusMode,
      bracketedPasteMode: this.bracketedPasteMode, applicationCursorKeysMode: this.applicationCursorKeysMode };
  }

  attachCustomKeyEventHandler(handler: KeyHandler): void {
    this.keyHandler = handler;
  }

  /**
   * Cascade to the loaded addons and RE-THROW their errors (rev 16, test audit `150`).
   *
   * The real `Terminal.dispose()` chains to `AddonManager.dispose()`, and xterm's
   * lifecycle helper collects each child's error and re-throws after the sweep — so a
   * failing addon teardown propagates out of `term.dispose()`. This mock was `{}`,
   * which made two production guards structurally untestable:
   *
   *   - the `try { term.dispose() } catch` around the refused-create teardown in
   *     `TerminalEngine.mount()`. Delete that catch and NOTHING went red, because the
   *     mock could not throw. In production the throw would then skip
   *     `orphanElement.remove()` and the `this.container` restore — leaving a dead
   *     surface in the pane AND the engine pointing at a container it never committed
   *     to, which is the exact hazard that catch was written for.
   *   - the claim that `term.dispose()` disposes the four addons loaded with it, so
   *     they need no separate teardown. Nothing asserted it and the mock could not
   *     express it.
   *
   * FOURTH instance on this branch of a mock kinder than reality (after the loadAddon
   * dispose latch, the LB fixture faking the box on the child, and the WebglAddon
   * emitter surviving disposal).
   */
  dispose(): void {
    const errors: unknown[] = [];
    for (const addon of this.loadedAddons) {
      const a = addon as { dispose?: () => void };
      if (typeof a.dispose !== 'function') continue;
      try {
        a.dispose();
      } catch (e) {
        errors.push(e);
      }
    }
    // Emptied even when a child threw — same `finally` semantics as DisposableStore.
    this.loadedAddons.length = 0;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new Error(`mock: ${errors.length} addon disposals failed; first: ${String(errors[0])}`);
    }
  }

  // ---- Test helpers (not part of the real xterm API) ----

  /** Set the active buffer type ('normal' or 'alternate') for Task-6 alt-screen heal tests. */
  __setBufferType(type: 'normal' | 'alternate'): void {
    this.buffer.active.type = type;
  }

  /** Set a buffer line's text for capture/suggest tests (backlog 011). */
  __setLine(row: number, text: string, isWrapped = false): void {
    this.buffer.active.__lines[row] = { text, isWrapped };
  }

  /** Test hook: replace the whole buffer grid (rows 0..n-1) so logical-line reflow
   *  math (isWrapped walking) and buffer.active.length see a full, contiguous grid. */
  __setLines(lines: Array<{ text: string; isWrapped: boolean }>): void {
    this.buffer.active.__lines = lines.map((l) => ({ text: l.text, isWrapped: l.isWrapped }));
  }

  /** Move the fake cursor for capture/suggest tests (backlog 011). */
  __setCursor(x: number, y: number): void {
    this.buffer.active.cursorX = x;
    this.buffer.active.cursorY = y;
  }

  emitData(data: string): void {
    this.dataCallbacks.forEach((cb) => cb(data));
  }

  emitResize(cols: number, rows: number): void {
    this.resizeCallbacks.forEach((cb) => cb({ cols, rows }));
  }

  emitTitle(title: string): void {
    this.titleCallbacks.forEach((cb) => cb(title));
  }

  emitWriteParsed(): void {
    this.writeParsedCallbacks.forEach((cb) => cb());
  }

  emitScroll(viewportY: number): void {
    this.buffer.active.viewportY = viewportY;
    this.scrollCallbacks.forEach((cb) => cb(viewportY));
  }

  /** Set the current selection text and fire onSelectionChange (mirrors real xterm). */
  __setSelection(text: string): void {
    this.selection = text;
    this.selectionChangeCallbacks.forEach((cb) => cb());
  }
}
