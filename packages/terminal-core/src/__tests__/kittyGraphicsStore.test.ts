import { KittyImageStore, type KittyStoreContext } from '../kittyGraphics/store';

function pngB64(w: number, h: number): string {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes[11] = 13;
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes[16] = (w >>> 24) & 0xff;
  bytes[17] = (w >>> 16) & 0xff;
  bytes[18] = (w >>> 8) & 0xff;
  bytes[19] = w & 0xff;
  bytes[20] = (h >>> 24) & 0xff;
  bytes[21] = (h >>> 16) & 0xff;
  bytes[22] = (h >>> 8) & 0xff;
  bytes[23] = h & 0xff;
  return Buffer.from(bytes).toString('base64');
}

const baseCtx: KittyStoreContext = {
  buffer: 'normal',
  cursorAbsRow: 5,
  cursorCol: 2,
  cursorViewportRow1: 3,
  cursorViewportCol1: 2,
};

describe('KittyImageStore', () => {
  it('handles a=q query replies and respects quiet modes q=0/1/2', () => {
    const store = new KittyImageStore();
    const payload = pngB64(4, 4);

    const r0 = store.handleCommand({ a: 'q', f: 100, i: 42, q: 0 }, payload, baseCtx);
    expect(r0.reply).toBe('\x1b_Gi=42;OK\x1b\\');
    expect(store.imageCount).toBe(0);

    const r1 = store.handleCommand({ a: 'q', f: 100, i: 42, q: 1 }, payload, baseCtx);
    expect(r1.reply).toBeNull();

    const rErr1 = store.handleCommand({ a: 'q', f: 100, i: 42, q: 1 }, '!!!', baseCtx);
    expect(rErr1.reply).toMatch(/EINVAL/);

    const rErr2 = store.handleCommand({ a: 'q', f: 100, i: 42, q: 2 }, '!!!', baseCtx);
    expect(rErr2.reply).toBeNull();
  });

  it('keeps anonymous a=t/a=T silent even when q=0 and rejects i+I together (F11)', () => {
    const store = new KittyImageStore();
    const payload = pngB64(4, 4);

    const anon = store.handleCommand({ a: 'T', f: 100, q: 0 }, payload, baseCtx);
    expect(anon.reply).toBeNull();
    expect(anon.addedPlacements).toHaveLength(1);

    const both = store.handleCommand({ a: 't', f: 100, i: 1, I: 2 }, payload, baseCtx);
    expect(both.reply).toMatch(/EINVAL/);

    const byNum = store.handleCommand({ a: 't', f: 100, I: 77 }, payload, baseCtx);
    expect(byNum.reply).toMatch(/^\x1b_Gi=\d+,I=77;OK\x1b\\$/);
  });

  it('creates distinct placements for p=0 and replaces for p>0 (F11)', () => {
    const store = new KittyImageStore();
    store.handleCommand({ a: 't', f: 100, i: 10 }, pngB64(4, 4), baseCtx);

    store.handleCommand({ a: 'p', i: 10, p: 0 }, '', baseCtx);
    store.handleCommand({ a: 'p', i: 10, p: 0 }, '', baseCtx);
    expect(store.placementCount).toBe(2);

    const p1 = store.handleCommand({ a: 'p', i: 10, p: 5 }, '', baseCtx);
    const p2 = store.handleCommand({ a: 'p', i: 10, p: 5 }, '', baseCtx);
    expect(p2.removedPlacementKeys).toEqual([p1.addedPlacements[0].key]);
    expect(store.placementCount).toBe(3);
  });

  it('deletes old placements when re-transmitting existing image ID (F11)', () => {
    const store = new KittyImageStore();
    const first = store.handleCommand({ a: 'T', f: 100, i: 9 }, pngB64(4, 4), baseCtx);
    const oldKey = first.addedPlacements[0].key;
    const second = store.handleCommand({ a: 't', f: 100, i: 9 }, pngB64(8, 8), baseCtx);
    expect(second.removedPlacementKeys).toEqual([oldKey]);
    expect(store.placementCount).toBe(0);
    expect(store.getImage(9)?.decoded.width).toBe(8);
  });

  it('supports chunked m=1/m=0 transfers inheriting metadata and draining post-overflow (F11)', () => {
    const store = new KittyImageStore({ maxRawBytes: 64 });
    const full = pngB64(4, 4);
    const mid = Math.floor(full.length / 2);

    const c1 = store.handleCommand({ a: 'T', f: 100, i: 3, m: 1 }, full.slice(0, mid), baseCtx);
    expect(c1.addedPlacements).toHaveLength(0);
    const c2 = store.handleCommand({ m: 0 }, full.slice(mid), baseCtx);
    expect(c2.addedPlacements).toHaveLength(1);
    expect(c2.reply).toBe('\x1b_Gi=3;OK\x1b\\');

    // Overflow during m=1 must drain until m=0 without misinterpreting continuation chunks
    const o1 = store.handleCommand({ a: 't', f: 100, i: 4, m: 1 }, 'A'.repeat(40), baseCtx);
    expect(o1.reply).toBeNull();
    const o2 = store.handleCommand({ m: 1 }, 'B'.repeat(40), baseCtx);
    expect(o2.reply).toBeNull();
    const o3 = store.handleCommand({ m: 0 }, 'C'.repeat(10), baseCtx);
    expect(o3.reply).toMatch(/EINVAL/);
    expect(store.getImage(4)).toBeUndefined();
  });

  it('implements exact Kitty a=d selectors and stays silent on success (F1)', () => {
    const store = new KittyImageStore();
    const p = pngB64(4, 4);

    // i=1 at (col=1, row=2, z=0), i=2 at (col=3, row=2, z=5), i=3 with I=50 at (col=1, row=4, z=0)
    store.handleCommand({ a: 'T', f: 100, i: 1, z: 0 }, p, { ...baseCtx, cursorViewportCol1: 1, cursorViewportRow1: 2 });
    store.handleCommand({ a: 'T', f: 100, i: 2, z: 5 }, p, { ...baseCtx, cursorViewportCol1: 3, cursorViewportRow1: 2 });
    store.handleCommand({ a: 'T', f: 100, I: 50, z: 0 }, p, { ...baseCtx, cursorViewportCol1: 1, cursorViewportRow1: 4 });

    // d=r is ID range (x <= id <= y), NOT row
    const dr = store.handleCommand({ a: 'd', d: 'r', x: 2, y: 2, q: 0 }, '', baseCtx);
    expect(dr.reply).toBeNull();
    expect(dr.removedPlacementKeys).toHaveLength(1);
    expect(store.getImage(2)).toBeDefined(); // lowercase preserves image data

    // d=y is row (1-based y=2 removes i=1)
    const dy = store.handleCommand({ a: 'd', d: 'y', y: 2, q: 0 }, '', baseCtx);
    expect(dy.reply).toBeNull();
    expect(dy.removedPlacementKeys).toHaveLength(1);

    // d=N deletes newest image with imageNumber I=50 AND frees data
    const dn = store.handleCommand({ a: 'd', d: 'N', I: 50, q: 0 }, '', baseCtx);
    expect(dn.reply).toBeNull();
    expect(dn.removedPlacementKeys).toHaveLength(1);
    expect(store.imageCount).toBe(2); // i=1 and i=2 remain

    // d=p is cell (x,y), d=q is cell+z
    store.handleCommand({ a: 'p', i: 1, z: 7 }, '', { ...baseCtx, cursorViewportCol1: 5, cursorViewportRow1: 6 });
    const dqMiss = store.handleCommand({ a: 'd', d: 'q', x: 5, y: 6, z: 9 }, '', baseCtx);
    expect(dqMiss.removedPlacementKeys).toHaveLength(0);
    const dqHit = store.handleCommand({ a: 'd', d: 'q', x: 5, y: 6, z: 7 }, '', baseCtx);
    expect(dqHit.removedPlacementKeys).toHaveLength(1);
  });

  it('returns ENOTSUP for deferred features and cascades LRU image eviction (F11, F12)', () => {
    const store = new KittyImageStore({ maxImages: 2 });
    const p = pngB64(4, 4);

    const def = store.handleCommand({ a: 't', t: 'f', i: 1 }, p, baseCtx);
    expect(def.reply).toMatch(/ENOTSUP/);

    const r1 = store.handleCommand({ a: 'T', f: 100, i: 1 }, p, baseCtx);
    store.handleCommand({ a: 'T', f: 100, i: 2 }, p, baseCtx);
    const r3 = store.handleCommand({ a: 'T', f: 100, i: 3 }, p, baseCtx);

    expect(store.imageCount).toBe(2);
    expect(store.getImage(1)).toBeUndefined();
    expect(r3.removedPlacementKeys).toContain(r1.addedPlacements[0].key);
  });

  it('clears stale chunk timer on timeout', () => {
    jest.useFakeTimers();
    try {
      const store = new KittyImageStore({ chunkTimeoutMs: 500 });
      store.handleCommand({ a: 't', f: 100, i: 1, m: 1 }, 'AAAA', baseCtx);
      jest.advanceTimersByTime(600);
      // Following chunk must be treated as fresh command, not continuation of timed-out transfer.
      const res = store.handleCommand({ a: 'q', f: 100, i: 2 }, pngB64(2, 2), baseCtx);
      expect(res.reply).toBe('\x1b_Gi=2;OK\x1b\\');
    } finally {
      jest.useRealTimers();
    }
  });
});
