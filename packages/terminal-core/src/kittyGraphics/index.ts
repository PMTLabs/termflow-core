import type { Terminal } from '@xterm/xterm';
import {
  KITTY_CHUNK_TIMEOUT_MS,
  KITTY_MAX_DECODED_IMAGE_BYTES,
  KITTY_MAX_DIMENSION_PX,
  KITTY_MAX_IMAGES_PER_TERMINAL,
  KITTY_MAX_PLACEMENTS_PER_TERMINAL,
  KITTY_MAX_RAW_APC_BYTES,
  KITTY_MAX_TOTAL_IMAGE_BYTES,
} from './constants';
import {
  buildCursorAdvanceSequence,
  computeDisplayCells,
  KittyImageOverlay,
  readCellMetrics,
} from './overlay';
import { KittyApcFilter, type KittyStreamSegment } from './parser';
import { KittyImageStore, type KittyBufferKind, type KittyStoreContext } from './store';

export {
  KITTY_CHUNK_TIMEOUT_MS,
  KITTY_MAX_DECODED_IMAGE_BYTES,
  KITTY_MAX_DIMENSION_PX,
  KITTY_MAX_IMAGES_PER_TERMINAL,
  KITTY_MAX_PLACEMENTS_PER_TERMINAL,
  KITTY_MAX_RAW_APC_BYTES,
  KITTY_MAX_TOTAL_IMAGE_BYTES,
};
export { KittyApcFilter, parseKittyControl } from './parser';
export type { KittyControlParams, KittyStreamSegment } from './parser';
export { KittyImageStore } from './store';
export type {
  KittyBufferKind,
  KittyPlacement,
  KittyStoredImage,
  KittyStoreContext,
  KittyStoreEffects,
  KittyStoreLimits,
} from './store';
export { decodeBase64Strict, decodeKittyImage, parsePngIhdr } from './decoder';
export type { DecodedKittyImage, KittyDecodeOutcome } from './decoder';
export {
  buildCursorAdvanceSequence,
  computeDisplayCells,
  KittyImageOverlay,
  readCellMetrics,
} from './overlay';

export interface KittyGraphicsControllerOptions {
  /** Initial enabled flag (default true). */
  enabled?: boolean;
  /** Called with formatted Kitty reply bytes when enabled and owner is permitted to reply. */
  onReply?: (reply: string) => void;
  /** Returns true when this terminal is allowed to emit PTY replies (false for mirror/detached). */
  canReply?: () => boolean;
}

/**
 * Per-terminal Kitty Graphics controller owned by a `TerminalCacheEntry`.
 * Combines incremental APC parsing, state store, isolated DOM overlay, and a
 * serialized FIFO segment queue so `[text1, a=T, text2]` never reorders across
 * xterm's asynchronous write buffer (F5).
 */
export class KittyGraphicsController {
  private readonly filter = new KittyApcFilter();
  private readonly store = new KittyImageStore();
  private readonly overlay: KittyImageOverlay;
  private term: Terminal | null = null;
  private enabled: boolean;
  private readonly onReply?: (reply: string) => void;
  private readonly canReply: () => boolean;

  private queue: KittyStreamSegment[] = [];
  private draining = false;
  private drainGen = 0;
  private drainWaiters: Array<() => void> = [];
  private disposed = false;

  constructor(opts: KittyGraphicsControllerOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.onReply = opts.onReply;
    this.canReply = opts.canReply ?? (() => true);
    this.overlay = new KittyImageOverlay(
      (k) => this.store.getPlacement(k),
      (id) => this.store.getImage(id),
      (evictedKey) => this.store.removePlacementByKey(evictedKey),
    );
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** True when the FIFO write queue still has unprocessed segments waiting on xterm callbacks. */
  hasPendingSegments(): boolean {
    return this.draining || this.queue.length > 0;
  }

  /** Register a callback fired once the FIFO segment queue finishes draining (F21). */
  onDrained(cb: () => void): void {
    if (!this.hasPendingSegments()) {
      cb();
      return;
    }
    this.drainWaiters.push(cb);
  }

  private resolveDrainWaiters(): void {
    if (this.drainWaiters.length === 0) return;
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const cb of waiters) cb();
  }

  get imageCount(): number {
    return this.store.imageCount;
  }

  get placementCount(): number {
    return this.store.placementCount;
  }

  attach(term: Terminal): void {
    this.term = term;
    this.overlay.attach(term, this.store.listPlacements());
  }

  detach(): void {
    this.overlay.detach();
    // Do NOT cancel `pending` chunk or clear `this.term` on tab-switch unmount (F1):
    // background PTY output continues flowing into this controller.
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      // Immediately clear overlays and cancel in-flight transfers without waiting for PTY output (F9).
      this.reset();
    }
  }

  /** Sync overlay container after `relocateTo()` or renderer swap. */
  syncContainer(): void {
    this.overlay.syncContainer();
  }

  onScroll(): void {
    this.overlay.schedulePaint();
  }

  onResize(cols: number, rows: number): void {
    this.overlay.onResize(cols, rows);
  }

  onRender(): void {
    this.overlay.schedulePaint();
  }

  /** Handle xterm buffer switch: purge alternate-screen placements on exit to normal (F10). */
  onBufferChange(bufferType: 'normal' | 'alternate'): void {
    if (bufferType === 'normal') {
      const removed = this.store.purgeBufferPlacements('alternate');
      this.overlay.removePlacements(removed);
    }
    this.overlay.schedulePaint();
  }

  /** Reset parser, store, queue, and overlay (on RIS, hydrate, ED3, resync, clear, re-target). */
  reset(): void {
    this.drainGen++;
    this.filter.reset();
    this.queue = [];
    this.draining = false;
    const removed = this.store.reset();
    this.overlay.removePlacements(removed);
    this.overlay.clearAll();
    this.resolveDrainWaiters();
  }

  /**
   * Process an incoming PTY output chunk in order.
   * Safe to call from both `TerminalEngine.flushLiveWrites` and `cache.ts:flushTerminalLiveWrites`.
   */
  processOutput(chunk: string, targetTerm?: Terminal): void {
    const term = targetTerm ?? this.term;
    if (!chunk || !term || this.disposed) return;
    if (targetTerm && targetTerm !== this.term) {
      this.term = targetTerm;
    }

    // Fast-path when queue is empty and chunk has no APC / pending ESC.
    if (!this.draining && this.queue.length === 0 && !this.filter.isMidSequence && !chunk.includes('\x1b_') && !chunk.endsWith('\x1b')) {
      term.write(chunk);
      return;
    }

    const segments = this.filter.process(chunk);
    if (segments.length === 0) return;

    // When disabled, drop Kitty APC segments silently and write only plain text.
    if (!this.enabled) {
      let textOnly = '';
      for (const s of segments) {
        if (s.type === 'text') textOnly += s.data;
      }
      if (textOnly) term.write(textOnly);
      return;
    }

    this.queue.push(...segments);
    if (!this.draining) {
      // Plan 073 (F3): if starting from idle directly on an APC/abort segment,
      // barrier on xterm's async writeBuffer so preceding fast-path/hydrate writes
      // finish advancing the cursor before readContext() reads it.
      const first = this.queue[0];
      if (first && first.type !== 'text') {
        this.draining = true;
        const gen = this.drainGen;
        term.write('', () => {
          if (gen !== this.drainGen || this.disposed) return;
          this.drainNext();
        });
      } else {
        this.drainNext();
      }
    }
  }

  private drainNext(): void {
    const term = this.term;
    if (!term || this.disposed || this.queue.length === 0) {
      this.draining = false;
      this.resolveDrainWaiters();
      return;
    }

    this.draining = true;
    const gen = this.drainGen;
    const seg = this.queue.shift()!;

    if (seg.type === 'apc-abort') {
      // Plan 073 (F18): truncated APC mid-m=1 clears pending chunk immediately.
      this.store.cancelPendingChunk();
      this.drainNext();
      return;
    }

    if (seg.type === 'text') {
      if (this.queue.length === 0) {
        term.write(seg.data, () => {
          if (gen !== this.drainGen || this.disposed) return;
          if (this.queue.length > 0) {
            this.drainNext();
          } else {
            this.draining = false;
            this.resolveDrainWaiters();
          }
        });
      } else {
        term.write(seg.data, () => {
          if (gen !== this.drainGen || this.disposed) return;
          this.drainNext();
        });
      }
      return;
    }

    // Plan 073 (F4): refresh live marker coordinates & spans before a=d spatial matching.
    if (seg.control.a === 'd') {
      this.overlay.refreshLiveCoords();
    }

    // Handle Kitty APC segment at the exact cursor position left by preceding text segments.
    const ctx = this.readContext(term);
    const effects = this.store.handleCommand(seg.control, seg.payload, ctx);

    if (effects.removedPlacementKeys.length > 0) {
      this.overlay.removePlacements(effects.removedPlacementKeys);
    }

    let cursorAdvance = '';
    for (const p of effects.addedPlacements) {
      const img = this.store.getImage(p.imageId);
      if (img) {
        const cell = readCellMetrics(term);
        const dims = computeDisplayCells(
          img.decoded.width,
          img.decoded.height,
          p.cropW,
          p.cropH,
          p.cols,
          p.rows,
          cell,
        );
        p.spanCols = dims.cols;
        p.spanRows = dims.rows;
        if (p.moveCursor) {
          cursorAdvance += buildCursorAdvanceSequence(
            ctx.cursorCol,
            term.cols,
            dims.cols,
            dims.rows,
          );
        }
      }
      this.overlay.addPlacement(p);
    }

    if (effects.reply && this.onReply && this.canReply()) {
      this.onReply(effects.reply);
    }

    if (cursorAdvance) {
      term.write(cursorAdvance, () => {
        if (gen !== this.drainGen || this.disposed) return;
        this.drainNext();
      });
    } else {
      this.drainNext();
    }
  }

  private readContext(term: Terminal): KittyStoreContext {
    const buf = term.buffer?.active;
    const buffer: KittyBufferKind = buf?.type === 'alternate' ? 'alternate' : 'normal';
    const baseY = buf?.baseY ?? 0;
    const cursorY = buf?.cursorY ?? 0;
    const cursorX = buf?.cursorX ?? 0;
    return {
      buffer,
      cursorAbsRow: baseY + cursorY,
      cursorCol: cursorX,
      cursorViewportRow1: cursorY + 1,
      cursorViewportCol1: cursorX + 1,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.drainGen++;
    this.filter.reset();
    this.queue = [];
    this.draining = false;
    this.store.dispose();
    this.overlay.dispose();
    this.term = null;
    this.resolveDrainWaiters();
  }
}
