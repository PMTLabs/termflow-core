import type { Terminal } from '@xterm/xterm';
import {
  computeDisplayCells,
  KittyImageOverlay,
  readCellMetrics,
  type OverlayBufferKind,
} from '../kittyGraphics/overlay';
import {
  SIXEL_COLOR_REGISTERS,
  SIXEL_DA1_REPLY,
  SIXEL_MAX_DECODED_IMAGE_BYTES,
  SIXEL_MAX_DIMENSION_PX,
  SIXEL_MAX_IMAGES_PER_TERMINAL,
  SIXEL_MAX_PIXEL_WRITES,
  SIXEL_MAX_PLACEMENTS_PER_TERMINAL,
  SIXEL_MAX_RAW_DCS_BYTES,
  SIXEL_MAX_TOTAL_IMAGE_BYTES,
} from './constants';
import { decodeSixel } from './decoder';
import { pngBytesToObjectUrl, rgbaToPngBytes } from './png';
import { SixelImageStore } from './store';

export {
  SIXEL_COLOR_REGISTERS,
  SIXEL_DA1_REPLY,
  SIXEL_MAX_DECODED_IMAGE_BYTES,
  SIXEL_MAX_DIMENSION_PX,
  SIXEL_MAX_IMAGES_PER_TERMINAL,
  SIXEL_MAX_PIXEL_WRITES,
  SIXEL_MAX_PLACEMENTS_PER_TERMINAL,
  SIXEL_MAX_RAW_DCS_BYTES,
  SIXEL_MAX_TOTAL_IMAGE_BYTES,
};
export { decodeSixel } from './decoder';
export type { DecodedSixelImage, SixelDecodeOutcome } from './decoder';
export { createDefaultSixelPalette, hlsToRgb, pctRgbToRgb } from './palette';
export { pngBytesToObjectUrl, revokeObjectUrl, rgbaToPngBytes } from './png';
export { SixelImageStore } from './store';
export type { SixelPlacement, SixelStoreLimits, SixelStoredImage } from './store';

export interface SixelGraphicsControllerOptions {
  /** Initial enabled flag (default true). */
  enabled?: boolean;
  /** Optional custom PNG -> URL encoder (primarily for unit tests). */
  encodeUrl?: (pngBytes: Uint8Array) => string;
}

interface XtermInputHandlerLike {
  carriageReturn?: () => void;
  lineFeed?: () => void;
}

/**
 * Per-terminal Sixel Graphics controller owned by a `TerminalCacheEntry`.
 *
 * Uses xterm v6's public `registerDcsHandler({ final: 'q' })`, synchronous
 * stored-DEFLATE PNG encoding (zero async blob races), and reuses
 * `KittyImageOverlay` with `.termflow-sixel-*` class names.
 */
export class SixelGraphicsController {
  private readonly store = new SixelImageStore();
  private readonly overlay: KittyImageOverlay;
  private readonly encodeUrl: (pngBytes: Uint8Array) => string;
  private term: Terminal | null = null;
  private enabled: boolean;
  private scrollingDisabled = false; // DECSDM (CSI ? 80 h/l)
  private disposed = false;

  constructor(opts: SixelGraphicsControllerOptions = {}) {
    this.enabled = opts.enabled ?? true;
    this.encodeUrl = opts.encodeUrl ?? pngBytesToObjectUrl;
    this.overlay = new KittyImageOverlay(
      (k) => this.store.getPlacement(k),
      (id) => this.store.getImage(id),
      (evictedKey) => this.store.removePlacementByKey(evictedKey),
      'termflow-sixel',
    );
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isScrollingDisabled(): boolean {
    return this.scrollingDisabled;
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
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }

  /** Set DECSDM (`CSI ? 80 h` disables scrolling; `CSI ? 80 l` enables scrolling). */
  setScrollingDisabled(disabled: boolean): void {
    this.scrollingDisabled = disabled;
  }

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

  /** Handle xterm buffer switch: purge alternate-screen placements + orphan images on exit. */
  onBufferChange(bufferType: 'normal' | 'alternate'): void {
    if (bufferType === 'normal') {
      const removed = this.store.purgeBuffer('alternate');
      if (removed.length > 0) this.overlay.removePlacements(removed);
    }
    this.overlay.schedulePaint();
  }

  /** Handle `ED` (`CSI J`): `ED 2` purges viewport; `ED 3` purges normal scrollback. */
  handleEd(mode: number): void {
    const term = this.term;
    const buf = term?.buffer?.active;
    if (!buf) return;
    // Plan 074 (Neon r1 #2): sync live marker rows before ED 2 / ED 3 matching.
    this.overlay.refreshLiveCoords();
    const activeKind: OverlayBufferKind = buf.type === 'alternate' ? 'alternate' : 'normal';
    let removed: number[] = [];
    if (mode === 2) {
      removed = this.store.purgeViewport(activeKind, buf.baseY);
    } else if (mode === 3) {
      removed = this.store.purgeScrollback(buf.baseY);
    }
    if (removed.length > 0) {
      this.overlay.removePlacements(removed);
    }
  }

  /** Reset all Sixel state, overlays, and DECSDM mode (`ESC c`, clear, re-target, toggle off). */
  reset(): void {
    this.scrollingDisabled = false;
    const removed = this.store.reset();
    if (removed.length > 0) {
      this.overlay.removePlacements(removed);
    }
    this.overlay.clearAll();
  }

  /**
   * Handle a complete Sixel DCS sequence (`DCS P1;P2;P3 q <data> ST`) synchronously
   * inside xterm's parser at the exact cursor position left by preceding output.
   */
  handleDcs(data: string, params: (number | number[])[] = []): boolean {
    if (this.disposed) return true;
    // Consume silently when disabled so raw Sixel garbage never prints.
    if (!this.enabled) return true;

    const term = this.term;
    const buf = term?.buffer?.active;
    if (!term || !buf) return true;

    const outcome = decodeSixel(params, data);
    if (!outcome.ok) return true;

    const { width, height, rgba, decodedBytes } = outcome.image;
    const pngBytes = rgbaToPngBytes(rgba, width, height);
    const src = this.encodeUrl(pngBytes);
    if (!src) return true;

    const activeKind: OverlayBufferKind = buf.type === 'alternate' ? 'alternate' : 'normal';
    const anchorRow = buf.baseY + buf.cursorY;
    const anchorCol = buf.cursorX;
    const cell = readCellMetrics(term);
    const dims = computeDisplayCells(width, height, 0, 0, 0, 0, cell);

    // Sync live marker coordinates so overlap check uses current row positions.
    this.overlay.refreshLiveCoords();

    const { placement, removedKeys } = this.store.addImageAndPlacement(
      width,
      height,
      src,
      decodedBytes,
      {
        buffer: activeKind,
        anchorRow,
        anchorCol,
        viewportRow1: buf.cursorY + 1,
        viewportCol1: anchorCol + 1,
        spanCols: dims.cols,
        spanRows: dims.rows,
      },
    );

    if (removedKeys.length > 0) {
      this.overlay.removePlacements(removedKeys);
    }

    // Anchor marker BEFORE advancing cursor (Plan 074 Neon r1 #1).
    this.overlay.addPlacement(placement);

    // Default scrolling mode (`DECSDM` off): advance cursor downward to column 0
    // synchronously via xterm's `_inputHandler` so subsequent text prints below
    // the image and bottom-row images scroll cleanly.
    if (!this.scrollingDisabled && dims.rows > 0) {
      this.advanceCursorInBand(term, dims.rows);
    }

    return true;
  }

  private advanceCursorInBand(term: Terminal, imgRows: number): void {
    const inputHandler = (term as unknown as { _core?: { _inputHandler?: XtermInputHandlerLike } })
      ?._core?._inputHandler;
    if (
      !inputHandler ||
      typeof inputHandler.carriageReturn !== 'function' ||
      typeof inputHandler.lineFeed !== 'function'
    ) {
      return;
    }
    inputHandler.carriageReturn();
    for (let i = 0; i < imgRows; i++) {
      inputHandler.lineFeed();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.store.dispose();
    this.overlay.dispose();
    this.term = null;
  }
}
