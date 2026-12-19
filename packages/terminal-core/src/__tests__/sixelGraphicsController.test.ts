import { SixelGraphicsController } from '../sixelGraphics';

function makeFakeTerm(opts: { cols?: number; rows?: number; baseY?: number; cursorX?: number; cursorY?: number; type?: 'normal' | 'alternate' } = {}) {
  const screen = document.createElement('div');
  screen.className = 'xterm-screen';
  const root = document.createElement('div');
  root.appendChild(screen);
  document.body.appendChild(root);

  const cr = jest.fn();
  const lf = jest.fn();
  const buf = {
    type: opts.type ?? 'normal',
    baseY: opts.baseY ?? 0,
    viewportY: opts.baseY ?? 0,
    cursorX: opts.cursorX ?? 0,
    cursorY: opts.cursorY ?? 0,
    length: 100,
    getLine: () => ({ isWrapped: false }),
  };

  const term = {
    cols: opts.cols ?? 80,
    rows: opts.rows ?? 24,
    element: root,
    buffer: { active: buf },
    registerMarker: jest.fn(() => ({
      line: buf.baseY + buf.cursorY,
      dispose: jest.fn(),
      onDispose: jest.fn(),
    })),
    _core: {
      _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } },
      _inputHandler: { carriageReturn: cr, lineFeed: lf },
    },
  };

  return { term: term as any, screen, cr, lf, buf, cleanup: () => root.remove() };
}

describe('SixelGraphicsController (Plan 074)', () => {
  test('decodes Sixel, mounts .termflow-sixel-overlay, anchors before advancing cursor', () => {
    const { term, cr, lf, cleanup } = makeFakeTerm({ cursorX: 5, cursorY: 3 });
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:sixel-1' });
    ctrl.attach(term);

    // 10x20 image -> 1 col x 1 row with 10x20 cell metrics
    const handled = ctrl.handleDcs('"1;1;10;20#1;2;100;0;0@', [0, 1, 0]);
    expect(handled).toBe(true);
    expect(ctrl.imageCount).toBe(1);
    expect(ctrl.placementCount).toBe(1);
    expect(term.registerMarker).toHaveBeenCalledTimes(1);
    // Default scrolling mode advances cursor to col 0 downward by spanRows (1)
    expect(cr).toHaveBeenCalledTimes(1);
    expect(lf).toHaveBeenCalledTimes(1);

    const overlay = term.element.querySelector('.termflow-sixel-overlay');
    expect(overlay).not.toBeNull();
    ctrl.dispose();
    cleanup();
  });

  test('DECSDM (scrollingDisabled) suppresses cursor advance', () => {
    const { term, cr, lf, cleanup } = makeFakeTerm();
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:sixel-2' });
    ctrl.attach(term);
    ctrl.setScrollingDisabled(true);

    ctrl.handleDcs('"1;1;10;40#1@', [0, 1, 0]);
    expect(ctrl.placementCount).toBe(1);
    expect(cr).not.toHaveBeenCalled();
    expect(lf).not.toHaveBeenCalled();

    // reset() clears DECSDM back to scrolling mode
    ctrl.reset();
    expect(ctrl.isScrollingDisabled).toBe(false);
    expect(ctrl.placementCount).toBe(0);
    ctrl.dispose();
    cleanup();
  });

  test('disabled controller consumes DCS silently and setEnabled(false) clears state', () => {
    const { term, cleanup } = makeFakeTerm();
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:sixel-3' });
    ctrl.attach(term);
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    expect(ctrl.placementCount).toBe(1);

    ctrl.setEnabled(false);
    expect(ctrl.placementCount).toBe(0);
    expect(ctrl.imageCount).toBe(0);

    expect(ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0])).toBe(true);
    expect(ctrl.placementCount).toBe(0);
    ctrl.dispose();
    cleanup();
  });

  test('onBufferChange normal purges alternate placements and orphan images', () => {
    const { term, buf, cleanup } = makeFakeTerm({ type: 'alternate' });
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:alt' });
    ctrl.attach(term);
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    expect(ctrl.imageCount).toBe(1);

    buf.type = 'normal';
    ctrl.onBufferChange('normal');
    expect(ctrl.imageCount).toBe(0);
    expect(ctrl.placementCount).toBe(0);
    ctrl.dispose();
    cleanup();
  });

  test('syncs marker-shifted anchorRow before overlap check and ED2/ED3 purge (Neon r1 #2)', () => {
    const markers: Array<{ line: number; dispose: jest.Mock; onDispose: jest.Mock }> = [];
    const { term, buf, cleanup } = makeFakeTerm({ baseY: 1000, cursorY: 23 });
    term.registerMarker = jest.fn(() => {
      const m = { line: buf.baseY + buf.cursorY, dispose: jest.fn(), onDispose: jest.fn() };
      markers.push(m);
      return m;
    });
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:shift' });
    ctrl.attach(term);

    // Image 1 placed at row 1023
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    // Simulate full scrollback scrolling Image 1 up by 5 rows (live marker.line = 1018)
    markers[0].line = 1018;
    // Image 2 placed at row 1023 MUST NOT evict Image 1
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    expect(ctrl.placementCount).toBe(2);

    // Now move baseY to 1020 so Image 1 (1018) is in scrollback and Image 2 (1023) is in viewport
    buf.baseY = 1020;
    ctrl.handleEd(2); // purges Image 2 (1023 >= 1020), keeps Image 1 (1018 < 1020)
    expect(ctrl.placementCount).toBe(1);

    ctrl.handleEd(3); // purges Image 1 (1018 < 1020)
    expect(ctrl.placementCount).toBe(0);
    expect(ctrl.imageCount).toBe(0);
    ctrl.dispose();
    cleanup();
  });

  test('handleEd(2) purges active viewport placements; handleEd(3) purges scrollback', () => {
    const { term, buf, cleanup } = makeFakeTerm({ baseY: 10, cursorY: 0 });
    const ctrl = new SixelGraphicsController({ enabled: true, encodeUrl: () => 'blob:ed' });
    ctrl.attach(term);
    // Scrollback image at row 2
    buf.baseY = 2;
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    // Viewport image at row 12
    buf.baseY = 12;
    ctrl.handleDcs('"1;1;10;20#1@', [0, 1, 0]);
    expect(ctrl.placementCount).toBe(2);

    buf.baseY = 10;
    ctrl.handleEd(2);
    expect(ctrl.placementCount).toBe(1);

    ctrl.handleEd(3);
    expect(ctrl.placementCount).toBe(0);
    expect(ctrl.imageCount).toBe(0);
    ctrl.dispose();
    cleanup();
  });
});
