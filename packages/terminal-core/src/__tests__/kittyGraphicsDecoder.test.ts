import {
  decodeBase64Strict,
  decodeKittyImage,
  parsePngIhdr,
} from '../kittyGraphics/decoder';

function makePngHeaderBase64(width: number, height: number): string {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  bytes[11] = 13;
  // 'IHDR'
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  // width, height big-endian uint32
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return Buffer.from(bytes).toString('base64');
}

describe('decodeBase64Strict', () => {
  it('decodes valid base64 with optional ASCII whitespace', () => {
    const out = decodeBase64Strict('QUJD\nRA==');
    expect(out).not.toBeNull();
    expect(Array.from(out!)).toEqual([65, 66, 67, 68]);
  });

  it('rejects invalid characters and bad lengths', () => {
    expect(decodeBase64Strict('!@#$')).toBeNull();
    expect(decodeBase64Strict('ABCDE')).toBeNull();
  });
});

describe('parsePngIhdr', () => {
  it('parses valid 24-byte IHDR dimensions', () => {
    const b64 = makePngHeaderBase64(320, 240);
    const raw = decodeBase64Strict(b64)!;
    expect(parsePngIhdr(raw)).toEqual({ width: 320, height: 240 });
  });

  it('rejects truncated or non-PNG data', () => {
    expect(parsePngIhdr(new Uint8Array(10))).toBeNull();
    expect(parsePngIhdr(new Uint8Array(24))).toBeNull();
  });
});

describe('decodeKittyImage', () => {
  it('decodes valid PNG header and ignores s/v parameters', () => {
    const b64 = makePngHeaderBase64(16, 8);
    const res = decodeKittyImage(100, b64, 999999, 999999);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.image.width).toBe(16);
      expect(res.image.height).toBe(8);
      expect(res.image.decodedBytes).toBe(16 * 8 * 4);
      res.image.release();
    }
  });

  it('rejects 8192x8192 PNG decompression bomb exceeding 32 MiB RGBA cap (F12)', () => {
    const b64 = makePngHeaderBase64(8192, 8192);
    const res = decodeKittyImage(100, b64);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('EINVAL');
      expect(res.message).toMatch(/max decoded size/);
    }
  });

  it('rejects truncated RGB/RGBA payloads', () => {
    const resRgb = decodeKittyImage(24, Buffer.from([1, 2, 3]).toString('base64'), 2, 2);
    expect(resRgb.ok).toBe(false);
    if (!resRgb.ok) expect(resRgb.message).toMatch(/truncated/);

    const resRgba = decodeKittyImage(32, Buffer.from([1, 2, 3, 4]).toString('base64'), 2, 1);
    expect(resRgba.ok).toBe(false);
    if (!resRgba.ok) expect(resRgba.message).toMatch(/truncated/);
  });

  it('accepts valid RGBA and RGB payloads', () => {
    const rgba = Buffer.alloc(2 * 2 * 4, 255).toString('base64');
    const r1 = decodeKittyImage(32, rgba, 2, 2);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.image.decodedBytes).toBe(16);
      r1.image.release();
    }

    const rgb = Buffer.alloc(2 * 1 * 3, 128).toString('base64');
    const r2 = decodeKittyImage(24, rgb, 2, 1);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.image.decodedBytes).toBe(8);
      r2.image.release();
    }
  });

  it('revokes Blob URL immediately when cancelled right after allocation (F12)', () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createSpy = jest.fn(() => 'blob:mock-1');
    const revokeSpy = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createSpy, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeSpy, configurable: true });

    try {
      let calls = 0;
      const b64 = makePngHeaderBase64(4, 4);
      const res = decodeKittyImage(100, b64, undefined, undefined, {}, () => ++calls >= 2);
      expect(res.ok).toBe(false);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-1');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: origCreate, configurable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevoke, configurable: true });
    }
  });
});
