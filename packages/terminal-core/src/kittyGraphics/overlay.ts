import type { IMarker, Terminal } from '@xterm/xterm';

export type OverlayBufferKind = 'normal' | 'alternate';

/**
 * Structural placement contract consumed (and partially mutated with live viewport
 * coordinates & span metrics) by `KittyImageOverlay`. Shared by Kitty (plan 073)
 * and Sixel (plan 074) with zero duplicated overlay code.
 */
export interface OverlayPlacement {
  key: number;
  imageId: number;
  buffer: OverlayBufferKind;
  anchorRow: number;
  anchorCol: number;
  viewportRow1: number;
  viewportCol1: number;
  spanCols: number;
  spanRows: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  offsetX: number;
  offsetY: number;
  cols: number;
  rows: number;
  z: number;
}

/** Structural image contract consumed by `KittyImageOverlay`. */
export interface OverlayStoredImage {
  decoded: {
    width: number;
    height: number;
    src: string | null;
  };
}

export interface CellMetrics {
  width: number;
  height: number;
}

/**
 * Compute pixel-to-cell display dimensions preserving aspect ratio when only one of `c` or `r` is set.
 */
export function computeDisplayCells(
  imageW: number,
  imageH: number,
  cropW: number,
  cropH: number,
  reqCols: number,
  reqRows: number,
  cell: CellMetrics,
): { cols: number; rows: number; widthPx: number; heightPx: number } {
  const srcW = cropW > 0 ? cropW : imageW;
  const srcH = cropH > 0 ? cropH : imageH;
  const cw = cell.width > 0 ? cell.width : 9;
  const ch = cell.height > 0 ? cell.height : 18;

  if (reqCols > 0 && reqRows > 0) {
    return {
      cols: reqCols,
      rows: reqRows,
      widthPx: reqCols * cw,
      heightPx: reqRows * ch,
    };
  }
  if (reqCols > 0 && reqRows === 0) {
    const widthPx = reqCols * cw;
    const heightPx = srcW > 0 ? (srcH * widthPx) / srcW : ch;
    return {
      cols: reqCols,
      rows: Math.max(1, Math.ceil(heightPx / ch)),
      widthPx,
      heightPx,
    };
  }
  if (reqRows > 0 && reqCols === 0) {
    const heightPx = reqRows * ch;
    const widthPx = srcH > 0 ? (srcW * heightPx) / srcH : cw;
    return {
      cols: Math.max(1, Math.ceil(widthPx / cw)),
      rows: reqRows,
      widthPx,
      heightPx,
    };
  }
  const widthPx = Math.max(1, srcW);
  const heightPx = Math.max(1, srcH);
  return {
    cols: Math.max(1, Math.ceil(widthPx / cw)),
    rows: Math.max(1, Math.ceil(heightPx / ch)),
    widthPx,
    heightPx,
  };
}

/**
 * Build the cursor-advance escape sequence after placing an image (`C !== 1`).
 * Uses LF (`\n`) so the terminal SCROLLS when near the bottom row (unlike `CSI B`,
 * which clamps at `term.rows - 1` and clips the image).
 */
export function buildCursorAdvanceSequence(
  cursorCol: number,
  totalCols: number,
  imgCols: number,
  imgRows: number,
): string {
  const wraps = cursorCol + imgCols >= totalCols;
  if (imgRows <= 1) {
    if (wraps) return '\r\n';
    return imgCols > 0 ? `\x1b[${imgCols}C` : '';
  }
  const down = '\n'.repeat(imgRows - 1);
  if (wraps) return `${down}\r\n`;
  // Move down imgRows - 1 lines (scrolling if needed) and advance horizontally by imgCols.
  const right = imgCols > 0 ? `\x1b[${imgCols}C` : '';
  return `${down}${right}`;
}

/** Read live CSS cell metrics from xterm's render service (never stretched `.xterm-screen`). */
export function readCellMetrics(term: Terminal): CellMetrics {
  const cell = (term as unknown as {
    _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number; height?: number } } } } };
  })?._core?._renderService?.dimensions?.css?.cell;
  if (cell && cell.width && cell.width > 0 && cell.height && cell.height > 0) {
    return { width: cell.width, height: cell.height };
  }
  return { width: 9, height: 18 };
}

/**
 * Count logical (unwrapped) line index of `absRow` in `term.buffer.active`,
 * matching EndedRegionTracker's column-widen re-anchor pattern (F6).
 */
function logicalIndexOfRow(term: Terminal, absRow: number): number {
  const buf = term.buffer?.active;
  if (!buf || absRow < 0) return -1;
  let logical = 0;
  for (let r = 0; r <= absRow; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    if (!line.isWrapped && r > 0) logical++;
  }
  return logical;
}

function rowForLogicalIndex(term: Terminal, targetLogical: number): number {
  const buf = term.buffer?.active;
  if (!buf || targetLogical < 0) return -1;
  let logical = 0;
  for (let r = 0; r < buf.length; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    if (!line.isWrapped && r > 0) logical++;
    if (logical === targetLogical) return r;
  }
  return -1;
}

interface AnchorEntry {
  placementKey: number;
  buffer: OverlayBufferKind;
  marker: IMarker | null;
  logicalIndex: number;
  cachedAtLine: number;
  lastLine: number;
  intentionalDispose: boolean;
  element: HTMLDivElement | null;
  imgEl: HTMLImageElement | null;
}

/**
 * Isolated DOM overlay layered inside `.xterm-screen`.
 * Works identically under WebGL and DOM renderers (`isolation: isolate; z-index: 1`
 * keeps arbitrary Kitty `z` values trapped strictly below xterm helpers/decorations/scrollbar).
 * Note: `z < 0` behind-text compositing is not supported under opaque WebGL (`allowTransparency: false`).
 */
export class KittyImageOverlay {
  private term: Terminal | null = null;
  private container: HTMLDivElement | null = null;
  private readonly anchors = new Map<number, AnchorEntry>();
  private rafId: number | null = null;
  private lastCols = 0;
  private disposed = false;

  private getPlacement: (key: number) => OverlayPlacement | undefined;
  private getImage: (id: number) => OverlayStoredImage | undefined;
  private onMarkerEvicted?: (key: number) => void;
  private readonly classNamePrefix: string;

  constructor(
    getPlacement: (key: number) => OverlayPlacement | undefined,
    getImage: (id: number) => OverlayStoredImage | undefined,
    onMarkerEvicted?: (key: number) => void,
    classNamePrefix = 'termflow-kitty',
  ) {
    this.getPlacement = getPlacement;
    this.getImage = getImage;
    this.onMarkerEvicted = onMarkerEvicted;
    this.classNamePrefix = classNamePrefix;
  }

  attach(term: Terminal, existingPlacements: OverlayPlacement[] = []): void {
    this.term = term;
    // Plan 073 (N2): if the terminal widened while detached/backgrounded, re-anchor
    // surviving markers before overwriting `this.lastCols`.
    if (this.lastCols > 0 && term.cols > this.lastCols) {
      this.reanchorForWiden(term);
    }
    this.lastCols = term.cols;
    this.ensureContainer();
    // Plan 073 (F1): reconcile anchors for any placements added while detached/backgrounded.
    for (const p of existingPlacements) {
      if (!this.anchors.has(p.key)) {
        this.addPlacement(p);
      }
    }
    this.schedulePaint();
  }

  /**
   * Detach DOM nodes for a tab switch while keeping `this.term` and `this.anchors`
   * alive so background PTY output can continue anchoring new placements (F1).
   */
  detach(): void {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.clearElementsOnly();
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    this.container = null;
  }

  private clearElementsOnly(): void {
    for (const entry of this.anchors.values()) {
      this.removeElement(entry);
    }
  }

  /** Re-ensure overlay is attached after `relocateTo()` or DOM changes. */
  syncContainer(): void {
    this.ensureContainer();
    this.schedulePaint();
  }

  private ensureContainer(): void {
    if (!this.term || this.disposed) return;
    const screenEl = this.term.element?.querySelector?.('.xterm-screen') as HTMLElement | null;
    if (!screenEl) return;
    if (this.container && this.container.parentElement === screenEl) return;
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    // Plan 073 (F1): drop stale element refs belonging to any discarded container.
    this.clearElementsOnly();
    const div = document.createElement('div');
    div.className = `${this.classNamePrefix}-overlay`;
    div.style.position = 'absolute';
    div.style.top = '0';
    div.style.left = '0';
    div.style.pointerEvents = 'none';
    div.style.overflow = 'hidden';
    div.style.isolation = 'isolate';
    div.style.zIndex = '1';
    screenEl.appendChild(div);
    this.container = div;
  }

  private bindMarkerDispose(entry: AnchorEntry, marker: IMarker): void {
    if (typeof marker.onDispose !== 'function') return;
    marker.onDispose(() => {
      if (entry.intentionalDispose) return;
      const current = this.anchors.get(entry.placementKey);
      if (current && current.marker === marker) {
        // Plan 073 (F8): marker evicted from scrollback — purge anchor AND store placement
        // so it can never resurrect at stale `lastLine` on the next paint.
        this.anchors.delete(entry.placementKey);
        this.removeElement(current);
        current.marker = null;
        this.onMarkerEvicted?.(entry.placementKey);
      }
    });
  }

  addPlacement(placement: OverlayPlacement): void {
    if (!this.term || this.disposed) return;
    // Remove previous anchor if key collided
    this.removePlacement(placement.key);

    const activeBuf = this.term.buffer?.active;
    const offset = activeBuf ? placement.anchorRow - (activeBuf.baseY + activeBuf.cursorY) : 0;
    let marker: IMarker | null = null;
    try {
      if (typeof this.term.registerMarker === 'function') {
        marker = this.term.registerMarker(offset) ?? null;
      }
    } catch {
      marker = null;
    }
    const lineNow = marker && marker.line >= 0 ? marker.line : placement.anchorRow;
    const logicalIndex = logicalIndexOfRow(this.term, lineNow);

    const entry: AnchorEntry = {
      placementKey: placement.key,
      buffer: placement.buffer,
      marker,
      logicalIndex,
      cachedAtLine: lineNow,
      lastLine: lineNow,
      intentionalDispose: false,
      element: null,
      imgEl: null,
    };

    if (marker) this.bindMarkerDispose(entry, marker);

    this.anchors.set(placement.key, entry);
    this.ensureContainer();
    this.schedulePaint();
  }

  removePlacement(key: number): void {
    const entry = this.anchors.get(key);
    if (!entry) return;
    this.anchors.delete(key);
    if (entry.marker) {
      entry.intentionalDispose = true;
      try {
        entry.marker.dispose();
      } catch {
        // Ignore double-dispose
      }
      entry.marker = null;
    }
    this.removeElement(entry);
  }

  removePlacements(keys: number[]): void {
    for (const k of keys) this.removePlacement(k);
  }

  clearAll(): void {
    for (const key of Array.from(this.anchors.keys())) {
      this.removePlacement(key);
    }
  }

  /**
   * Synchronously refresh live 1-based viewport coordinates and resolved cell spans
   * for all placements before `a=d` spatial deletion runs (F4).
   */
  refreshLiveCoords(): void {
    const term = this.term;
    if (!term || this.disposed) return;
    const buf = term.buffer?.active;
    if (!buf) return;
    const activeKind: OverlayBufferKind = buf.type === 'alternate' ? 'alternate' : 'normal';
    const cell = readCellMetrics(term);
    // Plan 073 (N1): active-screen coordinates for a=d selectors are relative to
    // `buf.baseY` (matching `readContext().cursorViewportRow1 = cursorY + 1`), NOT
    // the user's scrolled-up `buf.viewportY`.
    const baseY = buf.baseY;

    for (const entry of this.anchors.values()) {
      const placement = this.getPlacement(entry.placementKey);
      const image = placement ? this.getImage(placement.imageId) : undefined;
      if (!placement || !image) continue;
      // Plan 074 (Neon r1 #2): sync anchorRow for non-active-buffer entries too
      // so ED 3 during alt-screen sees live normal-buffer row positions.
      if (placement.buffer !== activeKind) {
        if (entry.marker && entry.marker.line >= 0) {
          placement.anchorRow = entry.marker.line;
          entry.lastLine = entry.marker.line;
        }
        continue;
      }

      if (entry.marker && entry.marker.line >= 0) {
        if (entry.marker.line !== entry.cachedAtLine) {
          entry.logicalIndex = logicalIndexOfRow(term, entry.marker.line);
          entry.cachedAtLine = entry.marker.line;
        }
        entry.lastLine = entry.marker.line;
      }
      const absRow = entry.marker && entry.marker.line >= 0 ? entry.marker.line : entry.lastLine;
      placement.anchorRow = absRow;
      placement.viewportRow1 = absRow - baseY + 1;
      placement.viewportCol1 = placement.anchorCol + 1;
      const dims = computeDisplayCells(
        image.decoded.width,
        image.decoded.height,
        placement.cropW,
        placement.cropH,
        placement.cols,
        placement.rows,
        cell,
      );
      placement.spanCols = dims.cols;
      placement.spanRows = dims.rows;
    }
  }

  /** Re-anchor markers when terminal widens (`reflowLarger` emits no CircularList events — F6). */
  onResize(cols: number, _rows: number): void {
    const term = this.term;
    if (!term) return;
    if (cols > this.lastCols) {
      this.reanchorForWiden(term);
    }
    this.lastCols = cols;
    this.schedulePaint();
  }

  private reanchorForWiden(term: Terminal): void {
    const buf = term.buffer?.active;
    if (!buf) return;
    const activeKind: OverlayBufferKind = buf.type === 'alternate' ? 'alternate' : 'normal';
    const cursorAbs = buf.baseY + buf.cursorY;

    for (const entry of this.anchors.values()) {
      if (entry.buffer !== activeKind || entry.logicalIndex < 0) continue;
      const newAbsRow = rowForLogicalIndex(term, entry.logicalIndex);
      if (newAbsRow < 0) continue;
      if (entry.marker) {
        entry.intentionalDispose = true;
        try {
          entry.marker.dispose();
        } catch {
          // ignore
        }
      }
      entry.intentionalDispose = false;
      try {
        entry.marker = typeof term.registerMarker === 'function'
          ? term.registerMarker(newAbsRow - cursorAbs) ?? null
          : null;
      } catch {
        entry.marker = null;
      }
      if (entry.marker) this.bindMarkerDispose(entry, entry.marker);
      const lineNow = entry.marker && entry.marker.line >= 0 ? entry.marker.line : newAbsRow;
      entry.lastLine = lineNow;
      entry.cachedAtLine = lineNow;
    }
  }

  schedulePaint(): void {
    if (this.disposed || this.rafId != null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.paintNow();
      });
    } else {
      this.paintNow();
    }
  }

  /** Synchronously update DOM placement coordinates, clipping, and buffer visibility. */
  paintNow(): void {
    const term = this.term;
    if (!term || this.disposed) return;
    this.ensureContainer();
    const container = this.container;
    if (!container) return;

    const buf = term.buffer?.active;
    if (!buf) return;
    const activeKind: OverlayBufferKind = buf.type === 'alternate' ? 'alternate' : 'normal';
    const cell = readCellMetrics(term);
    const gridW = term.cols * cell.width;
    const gridH = term.rows * cell.height;
    container.style.width = `${gridW}px`;
    container.style.height = `${gridH}px`;

    const viewportY = buf.viewportY;

    for (const entry of this.anchors.values()) {
      const placement = this.getPlacement(entry.placementKey);
      const image = placement ? this.getImage(placement.imageId) : undefined;
      if (!placement || !image || !image.decoded.src || placement.buffer !== activeKind) {
        if (entry.element) entry.element.style.display = 'none';
        continue;
      }

      const absRow = entry.marker && entry.marker.line >= 0 ? entry.marker.line : entry.lastLine;
      if (entry.marker && entry.marker.line >= 0 && entry.marker.line !== entry.cachedAtLine) {
        entry.logicalIndex = logicalIndexOfRow(term, entry.marker.line);
        entry.cachedAtLine = entry.marker.line;
      }
      entry.lastLine = absRow;
      placement.anchorRow = absRow;
      const vpRow0 = absRow - viewportY;
      // Plan 073 (N1): keep placement's 1-based active-screen row relative to `buf.baseY`
      // so scrolling up in scrollback never shifts `a=d` coordinates.
      placement.viewportRow1 = absRow - buf.baseY + 1;
      placement.viewportCol1 = placement.anchorCol + 1;

      const dims = computeDisplayCells(
        image.decoded.width,
        image.decoded.height,
        placement.cropW,
        placement.cropH,
        placement.cols,
        placement.rows,
        cell,
      );
      placement.spanCols = dims.cols;
      placement.spanRows = dims.rows;

      const leftPx = placement.anchorCol * cell.width + placement.offsetX;
      const topPx = vpRow0 * cell.height + placement.offsetY;

      // Off-viewport culling
      if (topPx + dims.heightPx <= 0 || topPx >= gridH || leftPx + dims.widthPx <= 0 || leftPx >= gridW) {
        if (entry.element) entry.element.style.display = 'none';
        continue;
      }

      if (!entry.element || entry.element.parentElement !== container) {
        if (entry.element) this.removeElement(entry);
        const wrapper = document.createElement('div');
        wrapper.className = `${this.classNamePrefix}-image`;
        wrapper.style.position = 'absolute';
        wrapper.style.overflow = 'hidden';
        wrapper.style.pointerEvents = 'none';
        const imgEl = document.createElement('img');
        imgEl.draggable = false;
        imgEl.style.display = 'block';
        imgEl.style.maxWidth = 'none';
        imgEl.style.maxHeight = 'none';
        wrapper.appendChild(imgEl);
        container.appendChild(wrapper);
        entry.element = wrapper;
        entry.imgEl = imgEl;
      }

      const wrapper = entry.element;
      const imgEl = entry.imgEl!;
      wrapper.style.display = 'block';
      wrapper.style.left = `${leftPx}px`;
      wrapper.style.top = `${topPx}px`;
      wrapper.style.width = `${dims.widthPx}px`;
      wrapper.style.height = `${dims.heightPx}px`;
      wrapper.style.zIndex = String(Math.max(-2147483648, Math.min(2147483647, placement.z)));

      if (imgEl.getAttribute('src') !== image.decoded.src) {
        imgEl.src = image.decoded.src;
      }

      // Source crop rectangle scaling (x, y, w, h)
      const srcW = placement.cropW > 0 ? placement.cropW : image.decoded.width;
      const srcH = placement.cropH > 0 ? placement.cropH : image.decoded.height;
      const scaleX = srcW > 0 ? dims.widthPx / srcW : 1;
      const scaleY = srcH > 0 ? dims.heightPx / srcH : 1;
      imgEl.style.width = `${image.decoded.width * scaleX}px`;
      imgEl.style.height = `${image.decoded.height * scaleY}px`;
      imgEl.style.transform =
        placement.cropX > 0 || placement.cropY > 0
          ? `translate(${-placement.cropX * scaleX}px, ${-placement.cropY * scaleY}px)`
          : '';
    }
  }

  private removeElement(entry: AnchorEntry): void {
    if (entry.element && entry.element.parentNode) {
      entry.element.parentNode.removeChild(entry.element);
    }
    entry.element = null;
    entry.imgEl = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearAll();
    this.detach();
  }
}
