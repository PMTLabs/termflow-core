import {
  SIXEL_COLOR_REGISTERS,
  SIXEL_MAX_DECODED_IMAGE_BYTES,
  SIXEL_MAX_DIMENSION_PX,
  SIXEL_MAX_PIXEL_WRITES,
  SIXEL_MAX_RAW_DCS_BYTES,
} from './constants';
import { createDefaultSixelPalette, hlsToRgb, pctRgbToRgb } from './palette';

export interface DecodedSixelImage {
  width: number;
  height: number;
  rgba: Uint8Array;
  decodedBytes: number;
}

export type SixelDecodeOutcome =
  | { ok: true; image: DecodedSixelImage }
  | { ok: false; error: string };

function getParam(params: (number | number[])[], idx: number, dflt: number): number {
  const v = params[idx];
  const n = Array.isArray(v) ? v[0] : v;
  return typeof n === 'number' && n >= 0 ? n : dflt;
}

function validateDims(w: number, h: number): string | null {
  if (w <= 0 || h <= 0) return 'Sixel dimensions must be positive';
  if (w > SIXEL_MAX_DIMENSION_PX || h > SIXEL_MAX_DIMENSION_PX) {
    return `Sixel dimensions ${w}x${h} exceed max ${SIXEL_MAX_DIMENSION_PX}`;
  }
  if (w * h * 4 > SIXEL_MAX_DECODED_IMAGE_BYTES) {
    return `Sixel RGBA size ${w * h * 4} exceeds max ${SIXEL_MAX_DECODED_IMAGE_BYTES}`;
  }
  return null;
}

/**
 * Decode a Sixel DCS sequence (`DCS P1;P2;P3 q <payload> ST`) into an RGBA8 buffer.
 *
 * Plan 074 invariants (Neon r1 #5, #9, #11):
 * - `P1`, `P3`, `Pan`, `Pad` parsed syntactically; rendered with 1:1 square pixels.
 * - `P2 === 1` keeps uncovered pixels transparent (`alpha = 0`); `P2 === 0/2` fills
 *   uncovered pixels with register `0` (`alpha = 255`) at **finalization** so `#0`
 *   redefinitions take effect.
 * - Valid raster `Ph > 0 && Pv > 0` preserves at least `Ph x Pv` (never shrinks sprite
 *   bounds or pads `Pv=64` to `66`). Trims strictly to drawn bounds when omitted/0.
 * - 1024 color registers (out-of-range `Pc` ignored rather than wrapping onto reg 0).
 * - Hard `SIXEL_MAX_PIXEL_WRITES` CPU budget + O(1) fast-path for `bits === 0` (`?`).
 * - Pre-allocation dimension/byte cap validation before every dynamic buffer growth.
 */
export function decodeSixel(
  params: (number | number[])[],
  payload: string,
): SixelDecodeOutcome {
  if (payload.length > SIXEL_MAX_RAW_DCS_BYTES) {
    return { ok: false, error: `Sixel payload ${payload.length} exceeds max ${SIXEL_MAX_RAW_DCS_BYTES}` };
  }

  // P1 (macro/aspect) & P3 (horizontal grid) accepted syntactically; 1:1 square pixels.
  const p2 = getParam(params, 1, 0);
  const transparentBg = p2 === 1;

  const palette = createDefaultSixelPalette();
  let activeColor = 0;

  let canvasW = 0;
  let canvasH = 0;
  let rgba = new Uint8Array(0);

  let rasterW = 0;
  let rasterH = 0;

  let x = 0;
  let y = 0;
  let drawnMaxX = 0;
  let drawnMaxY = 0;
  let pixelWrites = 0;

  const ensureCapacity = (reqW: number, reqH: number): string | null => {
    if (reqW <= canvasW && reqH <= canvasH) return null;

    // Never shrink either axis (Plan 074 Neon r1 #1): preserve existing canvas pixels.
    const minW = Math.max(canvasW, reqW);
    const minH = Math.max(canvasH, reqH);
    const minErr = validateDims(minW, minH);
    if (minErr) return minErr;

    // Apply 1.5x headroom ONLY to the axis that actually needs growth, capped by
    // remaining byte budget so growing one axis never blows past 32 MiB.
    let nextW = minW;
    let nextH = minH;
    if (reqW > canvasW && canvasW > 0) {
      const maxWForBytes = Math.floor(SIXEL_MAX_DECODED_IMAGE_BYTES / (4 * nextH));
      const desiredW = Math.min(SIXEL_MAX_DIMENSION_PX, Math.ceil(canvasW * 1.5), maxWForBytes);
      if (desiredW >= minW) nextW = desiredW;
    }
    if (reqH > canvasH && canvasH > 0) {
      const maxHForBytes = Math.floor(SIXEL_MAX_DECODED_IMAGE_BYTES / (4 * nextW));
      const desiredH = Math.min(SIXEL_MAX_DIMENSION_PX, Math.ceil(canvasH * 1.5), maxHForBytes);
      if (desiredH >= minH) nextH = desiredH;
    }

    const nextErr = validateDims(nextW, nextH);
    if (nextErr) {
      nextW = minW;
      nextH = minH;
    }

    const nextBuf = new Uint8Array(nextW * nextH * 4);
    if (canvasW > 0 && canvasH > 0) {
      const copyW = Math.min(canvasW, nextW);
      const copyH = Math.min(canvasH, nextH);
      const oldStride = canvasW * 4;
      const newStride = nextW * 4;
      const rowBytes = copyW * 4;
      for (let row = 0; row < copyH; row++) {
        nextBuf.set(rgba.subarray(row * oldStride, row * oldStride + rowBytes), row * newStride);
      }
    }
    rgba = nextBuf;
    canvasW = nextW;
    canvasH = nextH;
    return null;
  };

  const parseSemicolonParams = (startIdx: number): { values: number[]; nextIdx: number } => {
    const values: number[] = [];
    let cur = 0;
    let hasDigit = false;
    let i = startIdx;
    while (i < payload.length) {
      const ch = payload.charCodeAt(i);
      if (ch >= 0x30 && ch <= 0x39) {
        cur = Math.min(cur * 10 + (ch - 0x30), 1_000_000);
        hasDigit = true;
        i++;
      } else if (ch === 0x3b /* ; */) {
        values.push(hasDigit ? cur : 0);
        cur = 0;
        hasDigit = false;
        i++;
      } else {
        break;
      }
    }
    if (hasDigit || values.length > 0) {
      values.push(hasDigit ? cur : 0);
    }
    return { values, nextIdx: i };
  };

  const paintSixelChar = (sixelCode: number, repeatCount: number): string | null => {
    const bits = sixelCode - 0x3f;
    if (repeatCount <= 0) return null;

    // O(1) fast-path for `?` (bits === 0): advance x without touching pixel memory.
    if (bits === 0) {
      x = Math.min(SIXEL_MAX_DIMENSION_PX, x + repeatCount);
      return null;
    }

    const endX = x + repeatCount;
    if (endX > SIXEL_MAX_DIMENSION_PX) {
      return `Sixel horizontal span ${endX} exceeds max ${SIXEL_MAX_DIMENSION_PX}`;
    }

    let highestBit = -1;
    for (let b = 5; b >= 0; b--) {
      if ((bits & (1 << b)) !== 0) {
        highestBit = b;
        break;
      }
    }
    const maxLitY = y + highestBit + 1;
    if (maxLitY > SIXEL_MAX_DIMENSION_PX) {
      return `Sixel vertical span ${maxLitY} exceeds max ${SIXEL_MAX_DIMENSION_PX}`;
    }

    // Check CPU DoS budget before painting.
    let setBitsCount = 0;
    for (let b = 0; b < 6; b++) {
      if ((bits & (1 << b)) !== 0) setBitsCount++;
    }
    pixelWrites += setBitsCount * repeatCount;
    if (pixelWrites > SIXEL_MAX_PIXEL_WRITES) {
      return `Sixel pixel write budget exceeded (${SIXEL_MAX_PIXEL_WRITES})`;
    }

    const capErr = ensureCapacity(endX, maxLitY);
    if (capErr) return capErr;

    const r = palette[activeColor * 3];
    const g = palette[activeColor * 3 + 1];
    const bVal = palette[activeColor * 3 + 2];
    const stride = canvasW * 4;

    for (let bit = 0; bit < 6; bit++) {
      if ((bits & (1 << bit)) === 0) continue;
      const py = y + bit;
      let offset = py * stride + x * 4;
      for (let col = 0; col < repeatCount; col++) {
        rgba[offset] = r;
        rgba[offset + 1] = g;
        rgba[offset + 2] = bVal;
        rgba[offset + 3] = 255;
        offset += 4;
      }
    }

    x = endX;
    if (endX > drawnMaxX) drawnMaxX = endX;
    if (maxLitY > drawnMaxY) drawnMaxY = maxLitY;
    return null;
  };

  let i = 0;
  const len = payload.length;
  while (i < len) {
    const ch = payload.charCodeAt(i);

    if (ch >= 0x3f && ch <= 0x7e) {
      const err = paintSixelChar(ch, 1);
      if (err) return { ok: false, error: err };
      i++;
      continue;
    }

    switch (ch) {
      case 0x24 /* $ graphics CR */:
        x = 0;
        i++;
        break;

      case 0x2d /* - graphics LF */:
        x = 0;
        y += 6;
        i++;
        break;

      case 0x21 /* ! RLE repeat */: {
        i++;
        let count = 0;
        let hasDigit = false;
        while (i < len) {
          const d = payload.charCodeAt(i);
          if (d >= 0x30 && d <= 0x39) {
            count = Math.min(count * 10 + (d - 0x30), SIXEL_MAX_DIMENSION_PX + 1);
            hasDigit = true;
            i++;
          } else {
            break;
          }
        }
        // Per VT340: `!0<ch>` and `!<ch>` mean count = 1.
        const repeatCount = !hasDigit || count === 0 ? 1 : count;
        if (i < len) {
          const target = payload.charCodeAt(i);
          // Do NOT consume non-sixel command characters (`$`, `-`, `#`, `"`, `!`).
          if (target >= 0x3f && target <= 0x7e) {
            const err = paintSixelChar(target, repeatCount);
            if (err) return { ok: false, error: err };
            i++;
          }
        }
        break;
      }

      case 0x23 /* # color select / define */: {
        const parsed = parseSemicolonParams(i + 1);
        i = parsed.nextIdx;
        if (parsed.values.length === 0) {
          activeColor = 0;
          break;
        }
        const reg = parsed.values[0];
        if (reg >= 0 && reg < SIXEL_COLOR_REGISTERS) {
          activeColor = reg;
          if (parsed.values.length >= 5) {
            const pu = parsed.values[1];
            const px = parsed.values[2];
            const py = parsed.values[3];
            const pz = parsed.values[4];
            if (pu === 1) {
              const [r, g, bVal] = hlsToRgb(px, py, pz);
              palette[reg * 3] = r;
              palette[reg * 3 + 1] = g;
              palette[reg * 3 + 2] = bVal;
            } else if (pu === 2) {
              const [r, g, bVal] = pctRgbToRgb(px, py, pz);
              palette[reg * 3] = r;
              palette[reg * 3 + 1] = g;
              palette[reg * 3 + 2] = bVal;
            }
          }
        }
        break;
      }

      case 0x22 /* " raster attributes Pan;Pad;Ph;Pv */: {
        const parsed = parseSemicolonParams(i + 1);
        i = parsed.nextIdx;
        const ph = parsed.values[2] ?? 0;
        const pv = parsed.values[3] ?? 0;
        if (ph > 0 && pv > 0) {
          const dimErr = validateDims(ph, pv);
          if (dimErr) return { ok: false, error: dimErr };
          rasterW = Math.max(rasterW, ph);
          rasterH = Math.max(rasterH, pv);
          const capErr = ensureCapacity(ph, pv);
          if (capErr) return { ok: false, error: capErr };
        }
        break;
      }

      default:
        // Ignore CR/LF/whitespace/unknown filler bytes inside DCS payload.
        i++;
        break;
    }
  }

  // Final canvas dimensions (Neon r1 #9):
  // - If valid Ph/Pv raster attributes were declared, preserve at least Ph x Pv.
  // - Otherwise trim strictly to drawn bounds.
  const finalW = rasterW > 0 ? Math.max(rasterW, drawnMaxX) : drawnMaxX;
  const finalH = rasterH > 0 ? Math.max(rasterH, drawnMaxY) : drawnMaxY;
  if (finalW <= 0 || finalH <= 0) {
    return { ok: false, error: 'Empty Sixel image' };
  }

  const finalErr = validateDims(finalW, finalH);
  if (finalErr) return { ok: false, error: finalErr };

  const outRgba = new Uint8Array(finalW * finalH * 4);
  const copyW = Math.min(finalW, canvasW);
  const copyH = Math.min(finalH, canvasH);
  const srcStride = canvasW * 4;
  const dstStride = finalW * 4;
  const rowBytes = copyW * 4;
  for (let row = 0; row < copyH; row++) {
    outRgba.set(rgba.subarray(row * srcStride, row * srcStride + rowBytes), row * dstStride);
  }

  // Finalize opaque background fill (`P2 !== 1`) using final color register 0.
  if (!transparentBg) {
    const bgR = palette[0];
    const bgG = palette[1];
    const bgB = palette[2];
    for (let p = 0; p < outRgba.length; p += 4) {
      if (outRgba[p + 3] === 0) {
        outRgba[p] = bgR;
        outRgba[p + 1] = bgG;
        outRgba[p + 2] = bgB;
        outRgba[p + 3] = 255;
      }
    }
  }

  return {
    ok: true,
    image: {
      width: finalW,
      height: finalH,
      rgba: outRgba,
      decodedBytes: outRgba.length,
    },
  };
}
