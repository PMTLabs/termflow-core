import type { OverlayBufferKind, OverlayPlacement, OverlayStoredImage } from '../kittyGraphics/overlay';
import {
  SIXEL_MAX_IMAGES_PER_TERMINAL,
  SIXEL_MAX_PLACEMENTS_PER_TERMINAL,
  SIXEL_MAX_TOTAL_IMAGE_BYTES,
} from './constants';
import { revokeObjectUrl } from './png';

export interface SixelStoredImage extends OverlayStoredImage {
  id: number;
  decoded: {
    width: number;
    height: number;
    src: string | null;
  };
  decodedBytes: number;
  lastUsedSeq: number;
}

export interface SixelPlacement extends OverlayPlacement {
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

export interface SixelStoreLimits {
  maxImages: number;
  maxPlacements: number;
  maxTotalBytes: number;
}

const DEFAULT_LIMITS: SixelStoreLimits = {
  maxImages: SIXEL_MAX_IMAGES_PER_TERMINAL,
  maxPlacements: SIXEL_MAX_PLACEMENTS_PER_TERMINAL,
  maxTotalBytes: SIXEL_MAX_TOTAL_IMAGE_BYTES,
};

function rectsIntersect(
  aRow: number, aCol: number, aRows: number, aCols: number,
  bRow: number, bCol: number, bRows: number, bCols: number,
): boolean {
  const ar2 = aRow + Math.max(1, aRows);
  const ac2 = aCol + Math.max(1, aCols);
  const br2 = bRow + Math.max(1, bRows);
  const bc2 = bCol + Math.max(1, bCols);
  return aRow < br2 && bRow < ar2 && aCol < bc2 && bCol < ac2;
}

/**
 * Per-terminal Sixel image & placement store with strict resource caps,
 * overlapping-placement replacement (prevents transparent frame ghosting),
 * ED2/ED3 erasure, and orphan image cleanup across every removal path.
 */
export class SixelImageStore {
  private readonly images = new Map<number, SixelStoredImage>();
  private readonly placements = new Map<number, SixelPlacement>();
  private readonly limits: SixelStoreLimits;
  private nextImageId = 1;
  private nextPlacementKey = 1;
  private seq = 1;
  private totalDecodedBytes = 0;

  constructor(limits: Partial<SixelStoreLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  get imageCount(): number {
    return this.images.size;
  }

  get placementCount(): number {
    return this.placements.size;
  }

  get totalBytes(): number {
    return this.totalDecodedBytes;
  }

  getImage(id: number): SixelStoredImage | undefined {
    const img = this.images.get(id);
    if (img) img.lastUsedSeq = this.seq++;
    return img;
  }

  getPlacement(key: number): SixelPlacement | undefined {
    return this.placements.get(key);
  }

  listPlacements(): SixelPlacement[] {
    return Array.from(this.placements.values());
  }

  /**
   * Store a decoded Sixel image + placement, replacing any overlapping placement
   * on the same buffer and enforcing LRU/count/byte limits.
   * Returns removed placement keys so the overlay can dispose their markers.
   */
  addImageAndPlacement(
    width: number,
    height: number,
    src: string,
    decodedBytes: number,
    placementInit: {
      buffer: OverlayBufferKind;
      anchorRow: number;
      anchorCol: number;
      viewportRow1: number;
      viewportCol1: number;
      spanCols: number;
      spanRows: number;
    },
  ): { image: SixelStoredImage; placement: SixelPlacement; removedKeys: number[] } {
    const removedKeys: number[] = [];

    // Replace existing placements on the same buffer whose cell rectangle overlaps.
    for (const [k, existing] of Array.from(this.placements.entries())) {
      if (existing.buffer !== placementInit.buffer) continue;
      if (
        rectsIntersect(
          existing.anchorRow, existing.anchorCol, existing.spanRows, existing.spanCols,
          placementInit.anchorRow, placementInit.anchorCol, placementInit.spanRows, placementInit.spanCols,
        )
      ) {
        this.placements.delete(k);
        removedKeys.push(k);
      }
    }

    // Reclaim orphaned images before accounting for the new image.
    this.pruneOrphanImages();

    // Evict oldest images if adding this image would exceed count or byte budgets.
    while (
      this.images.size > 0 &&
      (this.images.size >= this.limits.maxImages ||
        this.totalDecodedBytes + decodedBytes > this.limits.maxTotalBytes)
    ) {
      const evictedId = this.findOldestImageId();
      if (evictedId == null) break;
      const evictedKeys = this.evictImage(evictedId);
      removedKeys.push(...evictedKeys);
    }

    while (this.placements.size >= this.limits.maxPlacements) {
      const oldestKey = this.placements.keys().next().value;
      if (oldestKey === undefined) break;
      this.placements.delete(oldestKey);
      removedKeys.push(oldestKey);
    }

    const imageId = this.nextImageId++;
    const image: SixelStoredImage = {
      id: imageId,
      decoded: { width, height, src },
      decodedBytes,
      lastUsedSeq: this.seq++,
    };
    this.images.set(imageId, image);
    this.totalDecodedBytes += decodedBytes;

    const key = this.nextPlacementKey++;
    const placement: SixelPlacement = {
      key,
      imageId,
      buffer: placementInit.buffer,
      anchorRow: placementInit.anchorRow,
      anchorCol: placementInit.anchorCol,
      viewportRow1: placementInit.viewportRow1,
      viewportCol1: placementInit.viewportCol1,
      spanCols: placementInit.spanCols,
      spanRows: placementInit.spanRows,
      cropX: 0,
      cropY: 0,
      cropW: 0,
      cropH: 0,
      offsetX: 0,
      offsetY: 0,
      cols: 0,
      rows: 0,
      z: 0,
    };
    this.placements.set(key, placement);

    // Final sweep in case placement cap eviction orphaned an image.
    this.pruneOrphanImages();

    return { image, placement, removedKeys };
  }

  /** Remove a single placement (e.g. marker evicted from scrollback) and drop orphaned image. */
  removePlacementByKey(key: number): boolean {
    const existed = this.placements.delete(key);
    if (existed) {
      this.pruneOrphanImages();
    }
    return existed;
  }

  /** Purge all placements belonging to `buffer` plus orphaned images (Plan 074 Neon r1 #8). */
  purgeBuffer(buffer: OverlayBufferKind): number[] {
    const removedKeys: number[] = [];
    for (const [k, p] of Array.from(this.placements.entries())) {
      if (p.buffer === buffer) {
        this.placements.delete(k);
        removedKeys.push(k);
      }
    }
    if (removedKeys.length > 0) {
      this.pruneOrphanImages();
    }
    return removedKeys;
  }

  /** Purge active-viewport placements (`anchorRow >= baseY`) on `buffer` (`ED 2`). */
  purgeViewport(buffer: OverlayBufferKind, baseY: number): number[] {
    const removedKeys: number[] = [];
    for (const [k, p] of Array.from(this.placements.entries())) {
      if (p.buffer === buffer && p.anchorRow >= baseY) {
        this.placements.delete(k);
        removedKeys.push(k);
      }
    }
    if (removedKeys.length > 0) {
      this.pruneOrphanImages();
    }
    return removedKeys;
  }

  /** Purge scrollback placements (`anchorRow < baseY`) on normal buffer (`ED 3`). */
  purgeScrollback(baseY: number): number[] {
    const removedKeys: number[] = [];
    for (const [k, p] of Array.from(this.placements.entries())) {
      if (p.buffer === 'normal' && p.anchorRow < baseY) {
        this.placements.delete(k);
        removedKeys.push(k);
      }
    }
    if (removedKeys.length > 0) {
      this.pruneOrphanImages();
    }
    return removedKeys;
  }

  /** Clear all placements & images and revoke all object URLs. */
  reset(): number[] {
    const removedKeys = Array.from(this.placements.keys());
    this.placements.clear();
    for (const img of this.images.values()) {
      revokeObjectUrl(img.decoded.src);
      img.decoded.src = null;
    }
    this.images.clear();
    this.totalDecodedBytes = 0;
    return removedKeys;
  }

  dispose(): void {
    this.reset();
  }

  private findOldestImageId(): number | null {
    let oldestId: number | null = null;
    let oldestSeq = Infinity;
    for (const img of this.images.values()) {
      if (img.lastUsedSeq < oldestSeq) {
        oldestSeq = img.lastUsedSeq;
        oldestId = img.id;
      }
    }
    return oldestId;
  }

  private evictImage(imageId: number): number[] {
    const removedKeys: number[] = [];
    for (const [k, p] of Array.from(this.placements.entries())) {
      if (p.imageId === imageId) {
        this.placements.delete(k);
        removedKeys.push(k);
      }
    }
    const img = this.images.get(imageId);
    if (img) {
      revokeObjectUrl(img.decoded.src);
      img.decoded.src = null;
      this.totalDecodedBytes = Math.max(0, this.totalDecodedBytes - img.decodedBytes);
      this.images.delete(imageId);
    }
    return removedKeys;
  }

  private pruneOrphanImages(): void {
    if (this.images.size === 0) return;
    const referenced = new Set<number>();
    for (const p of this.placements.values()) {
      referenced.add(p.imageId);
    }
    for (const [id, img] of Array.from(this.images.entries())) {
      if (!referenced.has(id)) {
        revokeObjectUrl(img.decoded.src);
        img.decoded.src = null;
        this.totalDecodedBytes = Math.max(0, this.totalDecodedBytes - img.decodedBytes);
        this.images.delete(id);
      }
    }
  }
}
