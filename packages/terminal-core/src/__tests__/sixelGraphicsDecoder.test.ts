import * as zlib from 'zlib';
import {
  decodeSixel,
  hlsToRgb,
  pctRgbToRgb,
  rgbaToPngBytes,
  SIXEL_COLOR_REGISTERS,
  SIXEL_MAX_DIMENSION_PX,
} from '../sixelGraphics';

function crc32Bytes(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

describe('sixelGraphics palette & decoder (Plan 074)', () => {
  test('pctRgbToRgb scales 0..100 and clamps out-of-range values', () => {
    expect(pctRgbToRgb(0, 50, 100)).toEqual([0, 128, 255]);
    expect(pctRgbToRgb(-10, 120, 100)).toEqual([0, 255, 255]);
  });

  test('hlsToRgb honors VT340 hue rotation (0=blue, 120=red, 240=green)', () => {
    expect(hlsToRgb(0, 50, 100)).toEqual([0, 0, 255]);
    expect(hlsToRgb(120, 50, 100)).toEqual([255, 0, 0]);
    expect(hlsToRgb(240, 50, 100)).toEqual([0, 255, 0]);
    expect(hlsToRgb(90, 50, 0)).toEqual([128, 128, 128]);
  });

  test('decodes RGB #2 color definition and opaque P2=0 finalization fill using redefined #0', () => {
    // Define reg 0 as bright blue (#0;2;0;0;100), reg 1 as pure red (#1;2;100;0;0).
    // Draw a 2x6 band where column 0 has only top pixel (`@` = 0x40 -> bit 0) and column 1 is blank (`?`).
    const res = decodeSixel([0, 0, 0], '#0;2;0;0;100#1;2;100;0;0@?');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(1);
    expect(res.image.height).toBe(1);
    // Pixel (0,0) is red opaque
    expect(Array.from(res.image.rgba.subarray(0, 4))).toEqual([255, 0, 0, 255]);
  });

  test('opaque P2=0 fills uncovered pixels in raster box with redefined register 0', () => {
    const res = decodeSixel([0, 0, 0], '"1;1;2;2#0;2;0;100;0#1;2;100;0;0@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(2);
    expect(res.image.height).toBe(2);
    // (0,0) drawn red
    expect(Array.from(res.image.rgba.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    // (1,0) unfilled -> green from redefined #0 at finalization
    expect(Array.from(res.image.rgba.subarray(4, 8))).toEqual([0, 255, 0, 255]);
  });

  test('transparent P2=1 keeps uncovered pixels alpha=0 while drawn #0 pixels stay opaque', () => {
    const res = decodeSixel([0, 1, 0], '"1;1;2;2#0;2;0;0;100#0@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(2);
    expect(res.image.height).toBe(2);
    // (0,0) explicitly drawn with #0 -> opaque blue
    expect(Array.from(res.image.rgba.subarray(0, 4))).toEqual([0, 0, 255, 255]);
    // (1,0) uncovered -> transparent
    expect(Array.from(res.image.rgba.subarray(4, 8))).toEqual([0, 0, 0, 0]);
  });

  test('preserves declared Ph x Pv bounding box (does not shrink or pad Pv=64 to 66)', () => {
    const res = decodeSixel([0, 1, 0], '"1;1;10;64#1@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(10);
    expect(res.image.height).toBe(64);
  });

  test('supports graphics CR ($) and LF (-) and RLE (!Pn) without consuming non-sixel commands', () => {
    // Draw 3 red pixels at y=0 (`!3@`), CR (`$`), 1 green pixel at y=6 after LF (`-`)
    // Also test `!2$` does not consume `$`.
    const res = decodeSixel([0, 1, 0], '#1;2;100;0;0!3@!2$-#2;2;0;100;0@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(3);
    expect(res.image.height).toBe(7); // row 0 and row 6 -> height 7
    // (0,6) should be green
    const off = 6 * 3 * 4;
    expect(Array.from(res.image.rgba.subarray(off, off + 4))).toEqual([0, 255, 0, 255]);
  });

  test('treats !0<ch> and !<ch> as count = 1', () => {
    const res = decodeSixel([0, 1, 0], '#1;2;100;0;0!0@!@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(2);
    expect(res.image.height).toBe(1);
  });

  test('supports 1024 color registers without wrapping register 256 onto register 0', () => {
    expect(SIXEL_COLOR_REGISTERS).toBe(1024);
    const res = decodeSixel([0, 0, 0], '#0;2;0;0;0#256;2;100;100;0@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Pixel drawn with register 256 is yellow, NOT black register 0.
    expect(Array.from(res.image.rgba.subarray(0, 4))).toEqual([255, 255, 0, 255]);
  });

  test('ignores out-of-range color register >= 1024 without mutating register 0', () => {
    const res = decodeSixel([0, 0, 0], '"1;1;2;1#0;2;0;100;0#1024;2;100;0;0@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Register 0 remains green
    expect(Array.from(res.image.rgba.subarray(4, 8))).toEqual([0, 255, 0, 255]);
  });

  test('O(1) fast-path for `?` advances x without allocating huge blank canvas', () => {
    const res = decodeSixel([0, 1, 0], `!${SIXEL_MAX_DIMENSION_PX}?`);
    // No lit pixels drawn -> empty image error, returns fast without OOM
    expect(res.ok).toBe(false);
  });

  test('rejects oversized raster dimensions and RLE span exceeding max width', () => {
    expect(decodeSixel([0, 0, 0], '"1;1;9000;10#1@').ok).toBe(false);
    expect(decodeSixel([0, 0, 0], '"1;1;4000;4000#1@').ok).toBe(false); // 64 MiB > 32 MiB
    expect(decodeSixel([0, 0, 0], '!9000~').ok).toBe(false);
  });

  test('blocks !8192~$ CPU DoS payload via pixel-write budget', () => {
    // Each `!8192~$` writes 6 * 8192 = 49,152 pixels. 700 repeats > 32M budget.
    const bomb = '!8192~$'.repeat(700);
    const res = decodeSixel([0, 1, 0], `#1;2;100;0;0${bomb}`);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/budget/i);
    }
  });

  test('rgbaToPngBytes emits valid multi-block (>65535B) PNG with valid CRCs and zlib payload', () => {
    const w = 200;
    const h = 100; // 200 * 100 * 4 = 80,000 bytes + 100 filter bytes > 65,535 stored block limit
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i >> 2) & 0xff;
      rgba[i + 1] = 123;
      rgba[i + 2] = 45;
      rgba[i + 3] = 255;
    }
    const png = Buffer.from(rgbaToPngBytes(rgba, w, h));
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    const idatParts: Buffer[] = [];
    const seen: string[] = [];
    let off = 8;
    while (off < png.length) {
      const len = png.readUInt32BE(off);
      const typeBuf = png.subarray(off + 4, off + 8);
      const type = typeBuf.toString('ascii');
      const data = png.subarray(off + 8, off + 8 + len);
      const expectedCrc = png.readUInt32BE(off + 8 + len);
      expect(crc32Bytes(Buffer.concat([typeBuf, data]))).toBe(expectedCrc);
      seen.push(type);
      if (type === 'IDAT') idatParts.push(data);
      off += 12 + len;
    }
    expect(seen).toEqual(['IHDR', 'IDAT', 'IEND']);

    const raw = zlib.inflateSync(Buffer.concat(idatParts));
    expect(raw.length).toBe(h * (1 + w * 4));
    expect(raw[0]).toBe(0);
    expect(Array.from(raw.subarray(1, 5))).toEqual([0, 123, 45, 255]);
    expect(Array.from(raw.subarray(raw.length - 4))).toEqual([((w * h - 1) & 0xff), 123, 45, 255]);
  });

  test('ensureCapacity never shrinks canvas when 1.5x headroom exceeds 32 MiB (Neon r1 #1)', () => {
    // 2 bands wide=3000 (28.8 MB at 2400px tall — trigger growth past 14.2 MiB without raster attrs).
    // Draw a wide row (3000px) with red at y=0, skip down to y=1300 (3000*1301*4 = 15.6 MiB),
    // then draw 1px at x=0 on y=1306 (1.5x both axes would be 4500*1959*4 = 35.3 MiB > 32 MiB).
    const payload =
      '#1;2;100;0;0!3000@' +
      '-'.repeat(217) + // y = 1302
      '~' +             // triggers ensureCapacity(1, 1308)
      '-~';             // triggers ensureCapacity(1, 1314)
    const res = decodeSixel([0, 1, 0], payload);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.width).toBe(3000);
    expect(res.image.height).toBe(1314);
    // Earlier column 2999 on row 0 MUST still be intact red (never wiped by shrink to width=1)
    const px = 2999 * 4;
    expect(Array.from(res.image.rgba.subarray(px, px + 4))).toEqual([255, 0, 0, 255]);
  });

  test('bare # without register parameter defaults activeColor to 0 (Neon r1 #6)', () => {
    const res = decodeSixel([0, 1, 0], '#0;2;0;0;100#1;2;100;0;0#@');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(Array.from(res.image.rgba.subarray(0, 4))).toEqual([0, 0, 255, 255]);
  });
});
