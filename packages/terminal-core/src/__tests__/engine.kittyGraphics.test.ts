import { TerminalEngine } from '../TerminalEngine';
import {
  cleanupTerminalCache,
  flushTerminalLiveWrites,
  setKittyGraphicsGlobally,
  terminalCache,
} from '../cache';
import type { TerminalBridge } from '../types';

function pngB64(w: number, h: number): string {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes[11] = 13;
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes[16] = (w >>> 24) & 0xff;
  bytes[17] = (w >>> 16) & 0xff;
  bytes[18] = (w >>> 8) & 0xff;
  bytes[19] = w & 0xff;
  bytes[20] = (h >>> 24) & 0xff;
  bytes[21] = (h >>> 16) & 0xff;
  bytes[22] = (h >>> 8) & 0xff;
  bytes[23] = h & 0xff;
  return Buffer.from(bytes).toString('base64');
}

function makeBridge() {
  let onDataCb: ((data: string) => void) | null = null;
  const write = jest.fn();
  const bridge: TerminalBridge = {
    onData: (_pid, cb) => {
      onDataCb = cb;
      return { dispose: () => { onDataCb = null; } };
    },
    onExit: () => ({ dispose: () => undefined }),
    write,
    resize: jest.fn(),
    getSnapshot: jest.fn(async () => ({ snapshot: '', cols: 80, rows: 24 })),
  };
  return {
    bridge,
    write,
    emit: (chunk: string) => onDataCb?.(chunk),
  };
}

function makeContainer(): HTMLDivElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: 800, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 480, configurable: true });
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  for (const key of Array.from(terminalCache.keys())) {
    cleanupTerminalCache(key);
  }
  document.body.innerHTML = '';
});

describe('TerminalEngine Kitty Graphics integration (T5)', () => {
  it('replies OK to a=q when enabled and flushes via cache.ts:flushTerminalLiveWrites (F2)', async () => {
    const { bridge, write, emit } = makeBridge();
    const engine = new TerminalEngine(bridge, { cacheKey: 'k-1', kittyGraphics: true });
    engine.mount(makeContainer());
    engine.attach('proc-1');
    await Promise.resolve();
    await Promise.resolve();

    emit(`\x1b_Ga=q,f=100,i=42;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-1');
    expect(write).toHaveBeenCalledWith('proc-1', '\x1b_Gi=42;OK\x1b\\');

    engine.unmount();
  });

  it('suppresses replies when mirror: true (F4)', async () => {
    const { bridge, write, emit } = makeBridge();
    const engine = new TerminalEngine(bridge, { cacheKey: 'k-mirror', mirror: true, kittyGraphics: true });
    engine.mount(makeContainer());
    engine.attach('proc-m');
    await Promise.resolve();
    await Promise.resolve();

    emit(`\x1b_Ga=q,f=100,i=7;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-mirror');
    expect(write).not.toHaveBeenCalled();

    engine.unmount();
  });

  it('suppresses replies after unmount (detached source window) (F4, F11)', async () => {
    const { bridge, write, emit } = makeBridge();
    const engine = new TerminalEngine(bridge, { cacheKey: 'k-detach', kittyGraphics: true });
    engine.mount(makeContainer());
    engine.attach('proc-d');
    await Promise.resolve();
    await Promise.resolve();

    engine.unmount();
    emit(`\x1b_Ga=q,f=100,i=99;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-detach');
    expect(write).not.toHaveBeenCalled();
  });

  it('clears stored images immediately on setKittyGraphicsGlobally(false), clear(), and ESC c (F3, F9)', async () => {
    const { bridge, emit } = makeBridge();
    const engine = new TerminalEngine(bridge, { cacheKey: 'k-reset', kittyGraphics: true });
    engine.mount(makeContainer());
    engine.attach('proc-r');
    await Promise.resolve();
    await Promise.resolve();

    const entry = terminalCache.get('k-reset')!;
    emit(`\x1b_Ga=T,f=100,i=1;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-reset');
    expect(entry.kittyGraphics?.imageCount).toBe(1);

    setKittyGraphicsGlobally(false);
    expect(entry.kittyGraphics?.imageCount).toBe(0);

    setKittyGraphicsGlobally(true);
    emit(`\x1b_Ga=T,f=100,i=2;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-reset');
    expect(entry.kittyGraphics?.imageCount).toBe(1);

    engine.clear();
    expect(entry.kittyGraphics?.imageCount).toBe(0);

    emit(`\x1b_Ga=T,f=100,i=3;${pngB64(4, 4)}\x1b\\`);
    flushTerminalLiveWrites('k-reset');
    expect(entry.kittyGraphics?.imageCount).toBe(1);

    // RIS (ESC c) handler registered in protocolDisposables
    const mockTerm = entry.terminal as unknown as { escHandlers: Record<string, () => boolean> };
    mockTerm.escHandlers['c']?.();
    expect(entry.kittyGraphics?.imageCount).toBe(0);

    engine.unmount();
  });
});
