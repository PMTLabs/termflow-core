import {
  KITTY_MAX_DECODED_IMAGE_BYTES,
  KITTY_MAX_DIMENSION_PX,
} from './constants';

export interface DecodedKittyImage {
  /** Intrinsic image width in pixels. */
  width: number;
  /** Intrinsic image height in pixels. */
  height: number;
  /** Estimated decoded RGBA byte footprint (`width * height * 4`). */
  decodedBytes: number;
  /** Renderable source URL (Blob object URL or data URL). Null when validateOnly or headless. */
  src: string | null;
  /** Release function to revoke object URLs; idempotent. */
  release: () => void;
}

export interface DecodeResult {
  ok: true;
  image: DecodedKittyImage;
}

export interface DecodeError {
  ok: false;
  code: 'EINVAL' | 'ENOTSUP';
  message: string;
}

export type KittyDecodeOutcome = DecodeResult | DecodeError;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Strictly decode a base64 string (allowing ASCII whitespace per RFC/Kitty practice).
 * Returns null if invalid characters or bad length are encountered.
 */
export function decodeBase64Strict(input: string): Uint8Array | null {
  const cleaned = input.replace(/[\r\n\t ]+/g, '');
  if (!cleaned) return new Uint8Array(0);
  if (cleaned.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
  try {
    if (typeof atob === 'function') {
      const bin = atob(cleaned);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(cleaned, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Synchronously parse PNG width/height from the 24-byte IHDR header.
 * Blocks decompression bombs (e.g., 8192x8192 PNG decoding to 268 MiB RGBA)
 * before creating any Blob URL or decoding pixels.
 */
export function parsePngIhdr(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  // Bytes 8..11: chunk length (IHDR must be 13 bytes)
  const chunkLen =
    ((bytes[8] << 24) | (bytes[9] << 16) | (bytes[10] << 8) | bytes[11]) >>> 0;
  if (chunkLen !== 13) return null;
  // Bytes 12..15: chunk type 'IHDR'
  if (
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52    // R
  ) {
    return null;
  }
  const width =
    ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height =
    ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  if (width === 0 || height === 0) return null;
  return { width, height };
}

export interface DecodeLimits {
  maxDimensionPx?: number;
  maxDecodedBytes?: number;
}

function validateDimensions(
  width: number,
  height: number,
  limits: DecodeLimits,
): DecodeError | { decodedBytes: number } {
  const maxDim = limits.maxDimensionPx ?? KITTY_MAX_DIMENSION_PX;
  const maxBytes = limits.maxDecodedBytes ?? KITTY_MAX_DECODED_IMAGE_BYTES;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { ok: false, code: 'EINVAL', message: 'invalid image dimensions' };
  }
  if (width > maxDim || height > maxDim) {
    return { ok: false, code: 'EINVAL', message: `image exceeds max dimension (${maxDim}px)` };
  }
  const decodedBytes = width * height * 4;
  if (!Number.isSafeInteger(decodedBytes) || decodedBytes > maxBytes) {
    return { ok: false, code: 'EINVAL', message: `image exceeds max decoded size (${maxBytes} bytes)` };
  }
  return { decodedBytes };
}

function createBlobUrl(bytes: Uint8Array, mimeType: string): { src: string | null; release: () => void } {
  if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: mimeType });
    const url = URL.createObjectURL(blob);
    let released = false;
    return {
      src: url,
      release: () => {
        if (released) return;
        released = true;
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      },
    };
  }
  return { src: null, release: () => undefined };
}

/**
 * Decode an inline Kitty image payload (`f=100` PNG, `f=24` RGB, or `f=32` RGBA).
 * Synchronous header/size validation always runs before allocating a Blob URL.
 */
export function decodeKittyImage(
  format: number,
  base64Payload: string,
  widthParam?: number,
  heightParam?: number,
  limits: DecodeLimits = {},
  isCancelled?: () => boolean,
  validateOnly: boolean = false,
): KittyDecodeOutcome {
  if (format !== 100 && format !== 24 && format !== 32) {
    return { ok: false, code: 'ENOTSUP', message: `unsupported format f=${format}` };
  }

  const raw = decodeBase64Strict(base64Payload);
  if (!raw) {
    return { ok: false, code: 'EINVAL', message: 'invalid base64 payload' };
  }

  if (format === 100) {
    // Per Kitty spec, f=100 (PNG) ignores s and v.
    const ihdr = parsePngIhdr(raw);
    if (!ihdr) {
      return { ok: false, code: 'EINVAL', message: 'invalid PNG header' };
    }
    const check = validateDimensions(ihdr.width, ihdr.height, limits);
    if ('ok' in check) return check;
    if (isCancelled?.()) {
      return { ok: false, code: 'EINVAL', message: 'transfer cancelled' };
    }
    if (validateOnly) {
      return {
        ok: true,
        image: {
          width: ihdr.width,
          height: ihdr.height,
          decodedBytes: check.decodedBytes,
          src: null,
          release: () => undefined,
        },
      };
    }
    const { src, release } = createBlobUrl(raw, 'image/png');
    if (isCancelled?.()) {
      release();
      return { ok: false, code: 'EINVAL', message: 'transfer cancelled' };
    }
    return {
      ok: true,
      image: {
        width: ihdr.width,
        height: ihdr.height,
        decodedBytes: check.decodedBytes,
        src,
        release,
      },
    };
  }

  // Raw RGB (f=24) or RGBA (f=32): require valid positive safe-integer s and v.
  const width = widthParam ?? 0;
  const height = heightParam ?? 0;
  const check = validateDimensions(width, height, limits);
  if ('ok' in check) return check;

  const bpp = format === 24 ? 3 : 4;
  const expectedBytes = width * height * bpp;
  if (raw.byteLength < expectedBytes) {
    return {
      ok: false,
      code: 'EINVAL',
      message: `truncated pixel data: got ${raw.byteLength}, expected ${expectedBytes}`,
    };
  }

  if (isCancelled?.()) {
    return { ok: false, code: 'EINVAL', message: 'transfer cancelled' };
  }

  // Convert raw RGB/RGBA to a renderable PNG/data URL when canvas is available;
  // in headless/jsdom tests without 2D canvas, still return valid geometry + cleanup hook.
  let src: string | null = null;
  let release = () => undefined;

  if (!validateOnly && typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (ctx && typeof ctx.createImageData === 'function') {
      const imgData = ctx.createImageData(width, height);
      if (format === 32) {
        imgData.data.set(raw.subarray(0, width * height * 4));
      } else {
        let di = 0;
        let si = 0;
        const pixels = width * height;
        for (let p = 0; p < pixels; p++) {
          imgData.data[di++] = raw[si++];
          imgData.data[di++] = raw[si++];
          imgData.data[di++] = raw[si++];
          imgData.data[di++] = 255;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      if (typeof canvas.toDataURL === 'function') {
        src = canvas.toDataURL('image/png');
      }
    }
  }

  if (isCancelled?.()) {
    release();
    return { ok: false, code: 'EINVAL', message: 'transfer cancelled' };
  }

  return {
    ok: true,
    image: {
      width,
      height,
      decodedBytes: check.decodedBytes,
      src,
      release,
    },
  };
}
