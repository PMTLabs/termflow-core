import {
  setKittyGraphicsGlobally,
  setSixelGraphicsGlobally,
  syncWindowOptions,
  terminalCache,
  SixelGraphicsController,
  KittyGraphicsController,
} from '..';
import { SIXEL_DA1_REPLY } from '../sixelGraphics';
import { TerminalEngine } from '../TerminalEngine';
import type { TerminalBridge } from '../types';

function makeBridge() {
  return {
    write: jest.fn(() => Promise.resolve()),
    resize: jest.fn(() => Promise.resolve()),
    onData: jest.fn(() => ({ dispose: () => {} })),
    onExit: jest.fn(() => ({ dispose: () => {} })),
  } as unknown as TerminalBridge & { write: jest.Mock };
}

describe('Sixel integration & cache gating (Plan 074)', () => {
  afterEach(() => {
    for (const [k, v] of Array.from(terminalCache.entries())) {
      try { v.kittyGraphics?.dispose(); } catch {}
      try { v.sixelGraphics?.dispose(); } catch {}
      terminalCache.delete(k);
    }
  });

  test('syncWindowOptions enables CSI 14t/16t when either Kitty or Sixel is enabled on owned non-mirror', () => {
    const entry = {
      terminal: { options: { windowOptions: {} } },
      kittyGraphics: new KittyGraphicsController({ enabled: false }),
      sixelGraphics: new SixelGraphicsController({ enabled: true }),
      isMirror: false,
      kittyOwnerMounted: true,
    };
    syncWindowOptions(entry);
    expect(entry.terminal.options.windowOptions).toEqual({ getWinSizePixels: true, getCellSizePixels: true });

    entry.sixelGraphics.setEnabled(false);
    syncWindowOptions(entry);
    expect(entry.terminal.options.windowOptions).toEqual({});

    entry.kittyGraphics.setEnabled(true);
    entry.isMirror = true;
    syncWindowOptions(entry);
    expect(entry.terminal.options.windowOptions).toEqual({});
  });

  test('setSixelGraphicsGlobally skips kittyDetached entries and preserves Kitty windowOptions', () => {
    const detachedSixel = new SixelGraphicsController({ enabled: false });
    const liveSixel = new SixelGraphicsController({ enabled: true });
    const liveKitty = new KittyGraphicsController({ enabled: true });

    terminalCache.set('__detached__', {
      sixelGraphics: detachedSixel,
      kittyDetached: true,
      kittyOwnerMounted: false,
      isMirror: false,
      terminal: { options: { windowOptions: {} } },
    } as any);
    terminalCache.set('__live__', {
      sixelGraphics: liveSixel,
      kittyGraphics: liveKitty,
      kittyDetached: false,
      kittyOwnerMounted: true,
      isMirror: false,
      terminal: { options: { windowOptions: {} } },
    } as any);

    setSixelGraphicsGlobally(false);
    expect(liveSixel.isEnabled).toBe(false);
    // Kitty is still enabled -> windowOptions stays active!
    expect(terminalCache.get('__live__')!.terminal.options.windowOptions).toEqual({
      getWinSizePixels: true,
      getCellSizePixels: true,
    });

    setKittyGraphicsGlobally(false);
    expect(terminalCache.get('__live__')!.terminal.options.windowOptions).toEqual({});

    setSixelGraphicsGlobally(true);
    // Detached orphan must stay disabled!
    expect(detachedSixel.isEnabled).toBe(false);
    expect(liveSixel.isEnabled).toBe(true);
  });

  test('DA1 handler replies ESC[?62;4;22c on owned non-mirror, delegates when disabled, suppresses on mirror/detached', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const bridge = makeBridge();
    const engine = new TerminalEngine(bridge, {
      cacheKey: '__sixel-da1__',
      sixelGraphics: () => true,
      kittyGraphics: () => false,
    });
    engine.mount(container);

    const entry = terminalCache.get('__sixel-da1__')!;
    const rawWrite = jest.fn(() => Promise.resolve());
    entry.processId = 'proc-1';
    entry.broadcastRawWrite = rawWrite;
    const term = entry.terminal as any;

    // Enabled + owned + non-mirror -> replies ESC[?62;4;22c
    expect(term.csiHandlers['c']([])).toBe(true);
    expect(rawWrite).toHaveBeenCalledWith('proc-1', SIXEL_DA1_REPLY);

    // Non-zero param -> ignored (delegated)
    rawWrite.mockClear();
    expect(term.csiHandlers['c']([1])).toBe(false);
    expect(rawWrite).not.toHaveBeenCalled();

    // Disabled -> returns false (xterm sends default ESC[?1;2c)
    entry.sixelGraphics!.setEnabled(false);
    expect(term.csiHandlers['c']([])).toBe(false);
    expect(rawWrite).not.toHaveBeenCalled();

    // Re-enabled, but mirror -> returns true (suppresses reply)
    entry.sixelGraphics!.setEnabled(true);
    entry.isMirror = true;
    expect(term.csiHandlers['c']([])).toBe(true);
    expect(rawWrite).not.toHaveBeenCalled();

    // Non-mirror, but detached owner -> returns true (suppresses reply)
    entry.isMirror = false;
    entry.kittyOwnerMounted = false;
    expect(term.csiHandlers['c']([])).toBe(true);
    expect(rawWrite).not.toHaveBeenCalled();

    // XTSMGRAPHICS Pi=1 returns 1024 registers; Pi=2 returns geometry clamped to 8192
    entry.kittyOwnerMounted = true;
    expect(term.csiHandlers['?S']([1, 1, 0])).toBe(true);
    expect(rawWrite).toHaveBeenCalledWith('proc-1', '\x1b[?1;0;1024S');
    rawWrite.mockClear();
    expect(term.csiHandlers['?S']([2, 1, 0])).toBe(true);
    expect(rawWrite).toHaveBeenCalledWith('proc-1', expect.stringMatching(/^\x1b\[\?2;0;\d+;\d+S$/));

    // Engine-wired CSI 2 J / CSI 3 J / ESC c reset hooks
    const edSpy = jest.spyOn(entry.sixelGraphics!, 'handleEd');
    const resetSpy = jest.spyOn(entry.sixelGraphics!, 'reset');
    term.csiHandlers['J']([2]);
    term.csiHandlers['J']([3]);
    expect(edSpy).toHaveBeenCalledWith(2);
    expect(edSpy).toHaveBeenCalledWith(3);
    term.escHandlers['c']();
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // DECSDM ?80h / ?80l / DECSTR toggles scrollingDisabled
    term.csiHandlers['?h']([80]);
    expect(entry.sixelGraphics!.isScrollingDisabled).toBe(true);
    term.csiHandlers['?l']([80]);
    expect(entry.sixelGraphics!.isScrollingDisabled).toBe(false);
    term.csiHandlers['?h']([80]);
    term.csiHandlers['p']([]);
    expect(entry.sixelGraphics!.isScrollingDisabled).toBe(false);

    // DCS q handler is registered on parser
    expect(typeof term.dcsHandlers['q']).toBe('function');

    engine.unmount();
    container.remove();
  });
});
