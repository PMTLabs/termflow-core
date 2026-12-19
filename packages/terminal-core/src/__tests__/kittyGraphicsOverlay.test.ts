import { join } from 'path';
import type { Terminal as RealTerminalType } from '@xterm/xterm';
const { Terminal } = require(join(process.cwd(), '../../node_modules/@xterm/xterm/lib/xterm.js'));
import {
  buildCursorAdvanceSequence,
  computeDisplayCells,
  KittyGraphicsController,
} from '../kittyGraphics';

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

function flushXterm(term: RealTerminalType): Promise<void> {
  return new Promise((resolve) => term.write('', resolve));
}

describe('computeDisplayCells', () => {
  const cell = { width: 10, height: 20 };

  it('preserves aspect ratio when only c or r is provided (F11)', () => {
    const byCols = computeDisplayCells(100, 50, 0, 0, 20, 0, cell);
    expect(byCols.widthPx).toBe(200);
    expect(byCols.heightPx).toBe(100);
    expect(byCols.rows).toBe(5);

    const byRows = computeDisplayCells(100, 50, 0, 0, 0, 5, cell);
    expect(byRows.heightPx).toBe(100);
    expect(byRows.widthPx).toBe(200);
    expect(byRows.cols).toBe(20);
  });
});

describe('buildCursorAdvanceSequence', () => {
  it('uses LF for multi-row images so bottom-row images scroll instead of clamping (F11)', () => {
    const seq = buildCursorAdvanceSequence(0, 80, 10, 4);
    expect(seq).toBe('\n\n\n\x1b[10C');
    expect(seq).not.toContain('B');
  });

  it('wraps to next line when image reaches right edge', () => {
    expect(buildCursorAdvanceSequence(75, 80, 10, 1)).toBe('\r\n');
    expect(buildCursorAdvanceSequence(75, 80, 10, 3)).toBe('\n\n\r\n');
  });
});

describe('KittyGraphicsController', () => {
  it('serializes [text1, a=T, text2] so text2 renders after cursor advance (F5)', async () => {
    const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const replies: string[] = [];
    const ctrl = new KittyGraphicsController({
      enabled: true,
      onReply: (r) => replies.push(r),
    });
    ctrl.attach(term);

    const img = pngB64(20, 40);
    ctrl.processOutput(`LINE1\x1b_Ga=T,f=100,i=1,c=5,r=3;${img}\x1b\\AFTER`);
    await flushXterm(term);
    await new Promise((r) => setTimeout(r, 20));

    expect(replies).toEqual(['\x1b_Gi=1;OK\x1b\\']);
    expect(ctrl.placementCount).toBe(1);
    const line0 = term.buffer.active.getLine(0)?.translateToString(true);
    const line2 = term.buffer.active.getLine(2)?.translateToString(true);
    expect(line0).toBe('LINE1');
    expect(line2).toBe('          AFTER');

    ctrl.dispose();
    term.dispose();
  });

  it('suppresses replies when canReply() returns false (mirror/detached) (F4, F11)', async () => {
    const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const replies: string[] = [];
    const ctrl = new KittyGraphicsController({
      enabled: true,
      canReply: () => false,
      onReply: (r) => replies.push(r),
    });
    ctrl.attach(term);

    ctrl.processOutput(`\x1b_Ga=q,f=100,i=9;${pngB64(4, 4)}\x1b\\`);
    await flushXterm(term);
    expect(replies).toEqual([]);

    ctrl.dispose();
    term.dispose();
  });

  it('clears state immediately when setEnabled(false) is called (F9)', async () => {
    const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const ctrl = new KittyGraphicsController({ enabled: true });
    ctrl.attach(term);

    ctrl.processOutput(`\x1b_Ga=T,f=100,i=1;${pngB64(4, 4)}\x1b\\`);
    await flushXterm(term);
    await new Promise((r) => setTimeout(r, 10));
    expect(ctrl.imageCount).toBe(1);
    expect(ctrl.placementCount).toBe(1);

    ctrl.setEnabled(false);
    expect(ctrl.imageCount).toBe(0);
    expect(ctrl.placementCount).toBe(0);

    ctrl.dispose();
    term.dispose();
  });

  it('purges alternate-screen placements on exit while keeping normal-buffer placements (F10, F15)', async () => {
    const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const ctrl = new KittyGraphicsController({ enabled: true });
    ctrl.attach(term);

    // Normal buffer placement
    ctrl.processOutput(`\x1b_Ga=T,f=100,i=1;${pngB64(4, 4)}\x1b\\`);
    await flushXterm(term);
    await new Promise((r) => setTimeout(r, 10));
    expect(ctrl.placementCount).toBe(1);

    // Enter alt screen and add an alt placement
    term.write('\x1b[?1049h');
    await flushXterm(term);
    ctrl.processOutput(`\x1b_Ga=T,f=100,i=2;${pngB64(4, 4)}\x1b\\`);
    await flushXterm(term);
    await new Promise((r) => setTimeout(r, 10));
    expect(ctrl.placementCount).toBe(2);

    ctrl.onBufferChange('normal');
    expect(ctrl.placementCount).toBe(1);
    // F15: prove normal-buffer placement i=1 survived and alt-buffer placement i=2 was purged.
    ctrl.processOutput('\x1b_Ga=d,d=i,i=2;\x1b\\');
    await flushXterm(term);
    expect(ctrl.placementCount).toBe(1);
    ctrl.processOutput('\x1b_Ga=d,d=i,i=1;\x1b\\');
    await flushXterm(term);
    expect(ctrl.placementCount).toBe(0);

    ctrl.dispose();
    term.dispose();
  });
});
