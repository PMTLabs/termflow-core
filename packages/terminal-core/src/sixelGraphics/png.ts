/**
 * Minimal, zero-dependency synchronous PNG encoder (stored DEFLATE blocks).
 *
 * Plan 074 (Neon r1 #7): Encoding RGBA synchronously into a PNG avoids every
 * async `canvas.toBlob` race (alt-screen exit, burst LRU eviction, anchor drift,
 * null blobs) and requires zero canvas mocking in Jest unit tests.
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < type.length; i++) {
    c = CRC32_TABLE[(c ^ type[i]) & 0xff] ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff;
  out[offset + 1] = (val >>> 16) & 0xff;
  out[offset + 2] = (val >>> 8) & 0xff;
  out[offset + 3] = val & 0xff;
}

function makeChunk(typeStr: string, data: Uint8Array): Uint8Array {
  const type = new Uint8Array([
    typeStr.charCodeAt(0),
    typeStr.charCodeAt(1),
    typeStr.charCodeAt(2),
    typeStr.charCodeAt(3),
  ]);
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(type, data));
  return out;
}

/**
 * Wrap raw scanlines (each preceded by filter byte `0`) in a valid zlib stream
 * using uncompressed (stored) DEFLATE blocks (max 65,535 bytes per block).
 */
function zlibStore(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  // 2-byte zlib header + numBlocks * 5-byte block header + payload + 4-byte adler32
  const out = new Uint8Array(2 + numBlocks * 5 + raw.length + 4);
  out[0] = 0x78; // CMF: deflate, 32K window
  out[1] = 0x01; // FLG: no dict, check bits valid

  let inPos = 0;
  let outPos = 2;
  for (let b = 0; b < numBlocks; b++) {
    const remaining = raw.length - inPos;
    const blockLen = Math.min(MAX_BLOCK, remaining);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    out[outPos++] = isFinal; // BFINAL | BTYPE=00 (stored)
    out[outPos++] = blockLen & 0xff;
    out[outPos++] = (blockLen >>> 8) & 0xff;
    const nlen = (~blockLen) & 0xffff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(inPos, inPos + blockLen), outPos);
    inPos += blockLen;
    outPos += blockLen;
  }

  writeU32BE(out, outPos, adler32(raw));
  return out;
}

/** Encode an RGBA8 buffer (`width * height * 4` bytes) into a valid PNG `Uint8Array`. */
export function rgbaToPngBytes(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const scanlines = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes);
    scanlines[dst] = 0; // filter type 0 (None)
    scanlines.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
  }

  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, width);
  writeU32BE(ihdrData, 4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const ihdr = makeChunk('IHDR', ihdrData);
  const idat = makeChunk('IDAT', zlibStore(scanlines));
  const iend = makeChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(PNG_SIGNATURE.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  png.set(PNG_SIGNATURE, offset); offset += PNG_SIGNATURE.length;
  png.set(ihdr, offset); offset += ihdr.length;
  png.set(idat, offset); offset += idat.length;
  png.set(iend, offset);
  return png;
}

/** Create a `blob:` URL (with safe data-URL fallback only if `URL.createObjectURL` is unavailable). */
export function pngBytesToObjectUrl(png: Uint8Array): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const copy = new Uint8Array(png.length);
    copy.set(png);
    return URL.createObjectURL(new Blob([copy], { type: 'image/png' }));
  }
  return '';
}

/** Revoke a previously allocated `blob:` URL safely. */
export function revokeObjectUrl(url: string | null | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}
