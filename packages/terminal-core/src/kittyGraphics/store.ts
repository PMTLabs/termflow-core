import {
  KITTY_CHUNK_TIMEOUT_MS,
  KITTY_MAX_DECODED_IMAGE_BYTES,
  KITTY_MAX_DIMENSION_PX,
  KITTY_MAX_IMAGES_PER_TERMINAL,
  KITTY_MAX_PLACEMENTS_PER_TERMINAL,
  KITTY_MAX_RAW_APC_BYTES,
  KITTY_MAX_TOTAL_IMAGE_BYTES,
} from './constants';
import { decodeKittyImage, type DecodedKittyImage } from './decoder';
import type { KittyControlParams } from './parser';

export type KittyBufferKind = 'normal' | 'alternate';

export interface KittyPlacement {
  /** Internal unique key for this placement instance. */
  key: number;
  imageId: number;
  /** Non-zero explicit placement ID, or 0 for anonymous distinct placement. */
  placementId: number;
  buffer: KittyBufferKind;
  /** Anchor row (0-based absolute buffer line when created) — host maps to marker. */
  anchorRow: number;
  /** Anchor col (0-based column). */
  anchorCol: number;
  /** Last known 1-based viewport row/col and cell span for delete selectors (refreshed live before a=d — F4). */
  viewportRow1: number;
  viewportCol1: number;
  spanCols: number;
  spanRows: number;
  /** Source crop rectangle in pixels. */
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  /** Sub-cell offset in pixels. */
  offsetX: number;
  offsetY: number;
  /** Requested display cell dimensions (0 = auto). */
  cols: number;
  rows: number;
  /** Z-index (signed 32-bit; clamped/isolated by overlay CSS). */
  z: number;
  /** Whether cursor should advance (`C !== 1`). */
  moveCursor: boolean;
  /** Creation sequence for FIFO eviction when placement cap is reached. */
  seq: number;
}

export interface KittyStoredImage {
  id: number;
  imageNumber: number;
  decoded: DecodedKittyImage;
  /** Monotonic creation sequence (used for resolving "newest" image by imageNumber I — F17). */
  createdSeq: number;
  /** Monotonic LRU access sequence (updated on a=p, used only for eviction). */
  lastUsedSeq: number;
}

export interface KittyStoreContext {
  buffer: KittyBufferKind;
  /** 0-based absolute buffer line at cursor. */
  cursorAbsRow: number;
  /** 0-based column at cursor. */
  cursorCol: number;
  /** 1-based viewport row at cursor. */
  cursorViewportRow1: number;
  /** 1-based viewport col at cursor. */
  cursorViewportCol1: number;
}

export interface KittyStoreEffects {
  /** Reply sequence to send back to PTY (`ESC _ G ... ; ... ESC \`), or null if silent. */
  reply: string | null;
  /** Placements added or replaced (host should create/update markers & DOM). */
  addedPlacements: KittyPlacement[];
  /** Placement keys removed (host should dispose markers & remove DOM). */
  removedPlacementKeys: number[];
}

export interface KittyStoreLimits {
  maxRawBytes?: number;
  maxDecodedBytes?: number;
  maxTotalBytes?: number;
  maxImages?: number;
  maxPlacements?: number;
  maxDimensionPx?: number;
  chunkTimeoutMs?: number;
}

interface PendingChunk {
  control: KittyControlParams;
  payload: string;
  totalBytes: number;
  discarding: boolean;
  discardReply: string | null;
}

function formatKittyReply(
  id: number,
  imageNumber: number,
  placementId: number,
  body: string,
): string {
  const keys: string[] = [];
  if (id > 0) keys.push(`i=${id}`);
  if (imageNumber > 0) keys.push(`I=${imageNumber}`);
  if (placementId > 0) keys.push(`p=${placementId}`);
  const head = keys.length > 0 ? keys.join(',') : '';
  return `\x1b_G${head};${body}\x1b\\`;
}

function makePlacementKey(): { next: () => number } {
  let n = 1;
  return { next: () => n++ };
}

/**
 * DOM-free Kitty Graphics Protocol state machine (v1).
 * Handles chunking, post-error draining, anonymous silence, exact `a=d` spec,
 * `a=q` validation, `p=0` distinct placements, and cascading LRU eviction.
 */
export class KittyImageStore {
  private readonly images = new Map<number, KittyStoredImage>();
  private readonly placements = new Map<number, KittyPlacement>();
  private totalDecodedBytes = 0;
  private seq = 1;
  private nextAutoImageId = 1;
  private readonly keyGen = makePlacementKey();
  private pending: PendingChunk | null = null;
  private chunkTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;

  private readonly maxRawBytes: number;
  private readonly maxDecodedBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxImages: number;
  private readonly maxPlacements: number;
  private readonly maxDimensionPx: number;
  private readonly chunkTimeoutMs: number;

  constructor(limits: KittyStoreLimits = {}) {
    this.maxRawBytes = limits.maxRawBytes ?? KITTY_MAX_RAW_APC_BYTES;
    this.maxDecodedBytes = limits.maxDecodedBytes ?? KITTY_MAX_DECODED_IMAGE_BYTES;
    this.maxTotalBytes = limits.maxTotalBytes ?? KITTY_MAX_TOTAL_IMAGE_BYTES;
    this.maxImages = limits.maxImages ?? KITTY_MAX_IMAGES_PER_TERMINAL;
    this.maxPlacements = limits.maxPlacements ?? KITTY_MAX_PLACEMENTS_PER_TERMINAL;
    this.maxDimensionPx = limits.maxDimensionPx ?? KITTY_MAX_DIMENSION_PX;
    this.chunkTimeoutMs = limits.chunkTimeoutMs ?? KITTY_CHUNK_TIMEOUT_MS;
  }

  get imageCount(): number {
    return this.images.size;
  }

  get placementCount(): number {
    return this.placements.size;
  }

  get decodedByteTotal(): number {
    return this.totalDecodedBytes;
  }

  getImage(id: number): KittyStoredImage | undefined {
    return this.images.get(id);
  }

  getPlacement(key: number): KittyPlacement | undefined {
    return this.placements.get(key);
  }

  listPlacements(buffer?: KittyBufferKind): KittyPlacement[] {
    const out: KittyPlacement[] = [];
    for (const p of this.placements.values()) {
      if (!buffer || p.buffer === buffer) out.push(p);
    }
    return out;
  }

  /** Current generation token (bumped on reset/dispose to cancel in-flight decode). */
  get currentGeneration(): number {
    return this.generation;
  }

  /** Cancel any incomplete multi-chunk transfer and clear its idle timer. */
  cancelPendingChunk(): void {
    if (this.chunkTimer != null) {
      clearTimeout(this.chunkTimer);
      this.chunkTimer = null;
    }
    this.pending = null;
  }

  /** Remove a single placement directly (e.g., when xterm evicts its scrollback marker — F8). */
  removePlacementByKey(key: number): void {
    this.placements.delete(key);
  }

  /** Purge all placements on a specific buffer (e.g., on alternate-screen exit). */
  purgeBufferPlacements(buffer: KittyBufferKind): number[] {
    const removed: number[] = [];
    for (const [key, p] of this.placements) {
      if (p.buffer === buffer) {
        this.placements.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  /** Clear all images, placements, and pending chunks (returns removed placement keys). */
  reset(): number[] {
    this.generation++;
    this.cancelPendingChunk();
    const removed = Array.from(this.placements.keys());
    this.placements.clear();
    for (const img of this.images.values()) {
      img.decoded.release();
    }
    this.images.clear();
    this.totalDecodedBytes = 0;
    return removed;
  }

  dispose(): number[] {
    return this.reset();
  }

  handleCommand(
    control: KittyControlParams,
    payload: string,
    ctx: KittyStoreContext,
  ): KittyStoreEffects {
    const effects: KittyStoreEffects = {
      reply: null,
      addedPlacements: [],
      removedPlacementKeys: [],
    };

    const quiet = control.q ?? 0;

    // 1. Handle continuation chunks when a transfer is already in progress.
    if (this.pending) {
      const more = control.m === 1;
      if (this.pending.discarding) {
        if (!more) {
          effects.reply = this.pending.discardReply;
          this.cancelPendingChunk();
        } else {
          this.armChunkTimer();
        }
        return effects;
      }

      if (control.malformed) {
        const reply = this.maybeError(
          this.pending.control.i ?? 0,
          this.pending.control.I ?? 0,
          this.pending.control.p ?? 0,
          this.pending.control.q ?? 0,
          'EINVAL:malformed control data',
        );
        if (more) {
          this.pending.discarding = true;
          this.pending.payload = '';
          this.pending.discardReply = reply;
          this.armChunkTimer();
        } else {
          effects.reply = reply;
          this.cancelPendingChunk();
        }
        return effects;
      }

      if (control.overflowed) {
        const reply = this.maybeError(
          this.pending.control.i ?? 0,
          this.pending.control.I ?? 0,
          this.pending.control.p ?? 0,
          this.pending.control.q ?? 0,
          'EINVAL:payload too large',
        );
        if (more) {
          this.pending.discarding = true;
          this.pending.payload = '';
          this.pending.discardReply = reply;
          this.armChunkTimer();
        } else {
          effects.reply = reply;
          this.cancelPendingChunk();
        }
        return effects;
      }

      this.pending.totalBytes += payload.length;
      if (this.pending.totalBytes > this.maxRawBytes) {
        const reply = this.maybeError(
          this.pending.control.i ?? 0,
          this.pending.control.I ?? 0,
          this.pending.control.p ?? 0,
          this.pending.control.q ?? 0,
          'EINVAL:chunked transfer exceeds limit',
        );
        if (more) {
          this.pending.discarding = true;
          this.pending.payload = '';
          this.pending.discardReply = reply;
          this.armChunkTimer();
        } else {
          effects.reply = reply;
          this.cancelPendingChunk();
        }
        return effects;
      }

      this.pending.payload += payload;
      if (more) {
        this.armChunkTimer();
        return effects;
      }

      // Final chunk: execute using metadata inherited from the first chunk.
      const mergedControl = this.pending.control;
      const fullPayload = this.pending.payload;
      this.cancelPendingChunk();
      return this.executeSingleCommand(mergedControl, fullPayload, ctx);
    }

    // 2. Starting a new command.
    const more = control.m === 1;
    const action = control.a ?? 't';
    const isDeferred =
      control.o !== undefined ||
      control.U === 1 ||
      (control.t !== undefined && control.t !== 'd') ||
      action === 'a' ||
      action === 'f' ||
      action === 'c';

    if (control.overflowed) {
      const reply = this.maybeError(
        control.i ?? 0,
        control.I ?? 0,
        control.p ?? 0,
        quiet,
        'EINVAL:payload too large',
      );
      if (more) {
        this.pending = {
          control,
          payload: '',
          totalBytes: 0,
          discarding: true,
          discardReply: reply,
        };
        this.armChunkTimer();
      } else {
        effects.reply = reply;
      }
      return effects;
    }

    if (control.malformed) {
      const reply = this.maybeError(
        control.i ?? 0,
        control.I ?? 0,
        control.p ?? 0,
        quiet,
        'EINVAL:malformed control data',
      );
      if (more) {
        this.pending = {
          control,
          payload: '',
          totalBytes: 0,
          discarding: true,
          discardReply: reply,
        };
        this.armChunkTimer();
      } else {
        effects.reply = reply;
      }
      return effects;
    }

    if (isDeferred) {
      const reply = this.maybeError(
        control.i ?? 0,
        control.I ?? 0,
        control.p ?? 0,
        quiet,
        'ENOTSUP:feature not supported',
      );
      if (more) {
        this.pending = {
          control,
          payload: '',
          totalBytes: 0,
          discarding: true,
          discardReply: reply,
        };
        this.armChunkTimer();
      } else {
        effects.reply = reply;
      }
      return effects;
    }

    if (more) {
      if (payload.length > this.maxRawBytes) {
        this.pending = {
          control,
          payload: '',
          totalBytes: 0,
          discarding: true,
          discardReply: this.maybeError(
            control.i ?? 0,
            control.I ?? 0,
            control.p ?? 0,
            quiet,
            'EINVAL:chunked transfer exceeds limit',
          ),
        };
      } else {
        this.pending = {
          control,
          payload,
          totalBytes: payload.length,
          discarding: false,
          discardReply: null,
        };
      }
      this.armChunkTimer();
      return effects;
    }

    return this.executeSingleCommand(control, payload, ctx);
  }

  private executeSingleCommand(
    control: KittyControlParams,
    payload: string,
    ctx: KittyStoreContext,
  ): KittyStoreEffects {
    const effects: KittyStoreEffects = {
      reply: null,
      addedPlacements: [],
      removedPlacementKeys: [],
    };

    const action = control.a ?? 't';
    const quiet = control.q ?? 0;
    const reqId = control.i ?? 0;
    const reqNum = control.I ?? 0;
    const reqPid = control.p ?? 0;

    if (reqId > 0 && reqNum > 0) {
      effects.reply = this.maybeError(reqId, reqNum, reqPid, quiet, 'EINVAL:cannot specify both i and I');
      return effects;
    }

    switch (action) {
      case 'q': {
        const format = control.f ?? 32;
        const outcome = decodeKittyImage(
          format,
          payload,
          control.s,
          control.v,
          {
            maxDimensionPx: this.maxDimensionPx,
            maxDecodedBytes: this.maxDecodedBytes,
          },
          undefined,
          true, // validateOnly: skip Blob/canvas encoding on a=q probes (F20)
        );
        if (!outcome.ok) {
          effects.reply = this.maybeError(
            reqId,
            reqNum,
            reqPid,
            quiet,
            `${outcome.code}:${outcome.message}`,
          );
          return effects;
        }
        outcome.image.release();
        if (quiet === 0 && (reqId > 0 || reqNum > 0)) {
          effects.reply = formatKittyReply(reqId, reqNum, reqPid, 'OK');
        }
        return effects;
      }

      case 't':
      case 'T': {
        const format = control.f ?? 32;
        const gen = this.generation;
        const outcome = decodeKittyImage(
          format,
          payload,
          control.s,
          control.v,
          {
            maxDimensionPx: this.maxDimensionPx,
            maxDecodedBytes: this.maxDecodedBytes,
          },
          () => this.generation !== gen,
        );
        if (!outcome.ok) {
          effects.reply = this.maybeError(reqId, reqNum, reqPid, quiet, `${outcome.code}:${outcome.message}`);
          return effects;
        }

        const isAnonymous = reqId === 0 && reqNum === 0;
        let imageId = reqId;
        if (imageId === 0) {
          imageId = this.allocateImageId();
        }

        // Re-transmitting an existing image ID replaces image AND deletes all old placements.
        if (this.images.has(imageId)) {
          effects.removedPlacementKeys.push(...this.deleteImageAndPlacements(imageId));
        }

        const s = this.seq++;
        this.images.set(imageId, {
          id: imageId,
          imageNumber: reqNum,
          decoded: outcome.image,
          createdSeq: s,
          lastUsedSeq: s,
        });
        this.totalDecodedBytes += outcome.image.decodedBytes;

        effects.removedPlacementKeys.push(...this.evictImagesIfNeeded(imageId));

        if (action === 'T') {
          const { placement, removedKeys } = this.createPlacement(imageId, control, ctx);
          effects.addedPlacements.push(placement);
          effects.removedPlacementKeys.push(...removedKeys);
        }

        // Anonymous images (both i and I 0/omitted) emit NO response even when q=0.
        if (!isAnonymous && quiet === 0) {
          effects.reply = formatKittyReply(imageId, reqNum, reqPid, 'OK');
        }
        return effects;
      }

      case 'p': {
        const img = this.resolveImage(reqId, reqNum);
        if (!img) {
          effects.reply = this.maybeError(reqId, reqNum, reqPid, quiet, 'ENOENT:image not found');
          return effects;
        }
        img.lastUsedSeq = this.seq++;
        const { placement, removedKeys } = this.createPlacement(img.id, control, ctx);
        effects.addedPlacements.push(placement);
        effects.removedPlacementKeys.push(...removedKeys);
        if (quiet === 0) {
          effects.reply = formatKittyReply(img.id, reqNum, reqPid, 'OK');
        }
        return effects;
      }

      case 'd': {
        const selector = control.d ?? 'a';
        const deleteData = selector === selector.toUpperCase() && selector !== selector.toLowerCase();
        const kind = selector.toLowerCase();
        const matchedKeys = new Set<number>();
        const touchedImageIds = new Set<number>();

        switch (kind) {
          case 'a': {
            for (const [k, p] of this.placements) {
              if (p.buffer === ctx.buffer) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            if (deleteData) {
              for (const imgId of this.images.keys()) touchedImageIds.add(imgId);
            }
            break;
          }
          case 'i': {
            if (reqId > 0) {
              for (const [k, p] of this.placements) {
                if (p.imageId === reqId && (reqPid === 0 || p.placementId === reqPid)) {
                  matchedKeys.add(k);
                }
              }
              if (deleteData) touchedImageIds.add(reqId);
            }
            break;
          }
          case 'n': {
            const img = this.resolveImage(0, reqNum);
            if (img) {
              for (const [k, p] of this.placements) {
                if (p.imageId === img.id && (reqPid === 0 || p.placementId === reqPid)) {
                  matchedKeys.add(k);
                }
              }
              if (deleteData) touchedImageIds.add(img.id);
            }
            break;
          }
          case 'c': {
            for (const [k, p] of this.placements) {
              if (
                p.buffer === ctx.buffer &&
                this.intersectsCol(p, ctx.cursorViewportCol1) &&
                this.intersectsRow(p, ctx.cursorViewportRow1)
              ) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          case 'p': {
            const x = control.x ?? 1;
            const y = control.y ?? 1;
            for (const [k, p] of this.placements) {
              if (
                p.buffer === ctx.buffer &&
                this.intersectsCol(p, x) &&
                this.intersectsRow(p, y)
              ) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          case 'q': {
            const x = control.x ?? 1;
            const y = control.y ?? 1;
            const z = control.z ?? 0;
            for (const [k, p] of this.placements) {
              if (
                p.buffer === ctx.buffer &&
                this.intersectsCol(p, x) &&
                this.intersectsRow(p, y) &&
                p.z === z
              ) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          case 'r': {
            const minId = control.x ?? 0;
            const maxId = control.y ?? 0;
            for (const [k, p] of this.placements) {
              if (p.imageId >= minId && p.imageId <= maxId) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            if (deleteData) {
              for (const id of this.images.keys()) {
                if (id >= minId && id <= maxId) touchedImageIds.add(id);
              }
            }
            break;
          }
          case 'x': {
            const x = control.x ?? 1;
            for (const [k, p] of this.placements) {
              if (p.buffer === ctx.buffer && this.intersectsCol(p, x)) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          case 'y': {
            const y = control.y ?? 1;
            for (const [k, p] of this.placements) {
              if (p.buffer === ctx.buffer && this.intersectsRow(p, y)) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          case 'z': {
            const z = control.z ?? 0;
            for (const [k, p] of this.placements) {
              if (p.buffer === ctx.buffer && p.z === z) {
                matchedKeys.add(k);
                touchedImageIds.add(p.imageId);
              }
            }
            break;
          }
          default: {
            effects.reply = this.maybeError(
              reqId,
              reqNum,
              reqPid,
              quiet,
              `EINVAL:unknown delete selector d=${selector}`,
            );
            return effects;
          }
        }

        for (const k of matchedKeys) {
          this.placements.delete(k);
          effects.removedPlacementKeys.push(k);
        }

        if (deleteData) {
          for (const imgId of touchedImageIds) {
            if (!this.hasRemainingPlacements(imgId)) {
              const img = this.images.get(imgId);
              if (img) {
                this.totalDecodedBytes -= img.decoded.decodedBytes;
                img.decoded.release();
                this.images.delete(imgId);
              }
            }
          }
        }

        // Per Kitty spec: a=d sends NO response on success even when q=0.
        return effects;
      }

      default: {
        effects.reply = this.maybeError(
          reqId,
          reqNum,
          reqPid,
          quiet,
          `ENOTSUP:unsupported action a=${action}`,
        );
        return effects;
      }
    }
  }

  private createPlacement(
    imageId: number,
    control: KittyControlParams,
    ctx: KittyStoreContext,
  ): { placement: KittyPlacement; removedKeys: number[] } {
    const removedKeys: number[] = [];
    const placementId = control.p ?? 0;

    // Non-zero p replaces existing (imageId, p); p=0 creates a distinct anonymous placement.
    if (placementId > 0) {
      for (const [k, p] of this.placements) {
        if (p.imageId === imageId && p.placementId === placementId) {
          this.placements.delete(k);
          removedKeys.push(k);
        }
      }
    }

    const placement: KittyPlacement = {
      key: this.keyGen.next(),
      imageId,
      placementId,
      buffer: ctx.buffer,
      anchorRow: ctx.cursorAbsRow,
      anchorCol: ctx.cursorCol,
      viewportRow1: ctx.cursorViewportRow1,
      viewportCol1: ctx.cursorViewportCol1,
      spanCols: Math.max(1, control.c ?? 1),
      spanRows: Math.max(1, control.r ?? 1),
      cropX: control.x ?? 0,
      cropY: control.y ?? 0,
      cropW: control.w ?? 0,
      cropH: control.h ?? 0,
      offsetX: control.X ?? 0,
      offsetY: control.Y ?? 0,
      cols: control.c ?? 0,
      rows: control.r ?? 0,
      z: control.z ?? 0,
      moveCursor: control.C !== 1,
      seq: this.seq++,
    };

    this.placements.set(placement.key, placement);

    // Enforce placement cap by evicting oldest placements first.
    while (this.placements.size > this.maxPlacements) {
      let oldestKey: number | null = null;
      let oldestSeq = Infinity;
      for (const [k, p] of this.placements) {
        if (p.seq < oldestSeq) {
          oldestSeq = p.seq;
          oldestKey = k;
        }
      }
      if (oldestKey == null) break;
      this.placements.delete(oldestKey);
      removedKeys.push(oldestKey);
    }

    return { placement, removedKeys };
  }

  private intersectsCol(p: KittyPlacement, col1: number): boolean {
    const span = Math.max(1, p.spanCols);
    return col1 >= p.viewportCol1 && col1 <= p.viewportCol1 + span - 1;
  }

  private intersectsRow(p: KittyPlacement, row1: number): boolean {
    const span = Math.max(1, p.spanRows);
    return row1 >= p.viewportRow1 && row1 <= p.viewportRow1 + span - 1;
  }

  private resolveImage(id: number, imageNumber: number): KittyStoredImage | undefined {
    if (id > 0) return this.images.get(id);
    if (imageNumber > 0) {
      // Newest image matching imageNumber I (by immutable createdSeq, not LRU lastUsedSeq — F17).
      let best: KittyStoredImage | undefined;
      for (const img of this.images.values()) {
        if (img.imageNumber === imageNumber && (!best || img.createdSeq > best.createdSeq)) {
          best = img;
        }
      }
      return best;
    }
    return undefined;
  }

  private hasRemainingPlacements(imageId: number): boolean {
    for (const p of this.placements.values()) {
      if (p.imageId === imageId) return true;
    }
    return false;
  }

  private deleteImageAndPlacements(imageId: number): number[] {
    const removed: number[] = [];
    for (const [k, p] of this.placements) {
      if (p.imageId === imageId) {
        this.placements.delete(k);
        removed.push(k);
      }
    }
    const img = this.images.get(imageId);
    if (img) {
      this.totalDecodedBytes -= img.decoded.decodedBytes;
      img.decoded.release();
      this.images.delete(imageId);
    }
    return removed;
  }

  private evictImagesIfNeeded(protectId: number): number[] {
    const removed: number[] = [];
    while (
      this.images.size > this.maxImages ||
      this.totalDecodedBytes > this.maxTotalBytes
    ) {
      let victimId: number | null = null;
      let oldestSeq = Infinity;
      for (const [id, img] of this.images) {
        if (id === protectId) continue;
        if (img.lastUsedSeq < oldestSeq) {
          oldestSeq = img.lastUsedSeq;
          victimId = id;
        }
      }
      if (victimId == null) break;
      removed.push(...this.deleteImageAndPlacements(victimId));
    }
    return removed;
  }

  private allocateImageId(): number {
    while (this.images.has(this.nextAutoImageId)) {
      this.nextAutoImageId++;
    }
    return this.nextAutoImageId++;
  }

  private maybeError(
    id: number,
    imageNumber: number,
    placementId: number,
    quiet: number,
    message: string,
  ): string | null {
    // Plan 073 (F6): anonymous requests (no i or I) are ALWAYS silent, even on error.
    if (quiet >= 2 || (id <= 0 && imageNumber <= 0)) return null;
    return formatKittyReply(id, imageNumber, placementId, message);
  }

  private armChunkTimer(): void {
    if (this.chunkTimer != null) clearTimeout(this.chunkTimer);
    this.chunkTimer = setTimeout(() => {
      this.pending = null;
      this.chunkTimer = null;
    }, this.chunkTimeoutMs);
  }
}
