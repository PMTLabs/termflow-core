import { SixelImageStore } from '../sixelGraphics/store';

describe('SixelImageStore (Plan 074)', () => {
  const basePlacement = (overrides: Record<string, unknown> = {}) => ({
    buffer: 'normal' as const,
    anchorRow: 0,
    anchorCol: 0,
    viewportRow1: 1,
    viewportCol1: 1,
    spanCols: 2,
    spanRows: 2,
    ...overrides,
  });

  test('replaces overlapping placements on the same buffer and cleans up orphaned images', () => {
    const store = new SixelImageStore();
    const first = store.addImageAndPlacement(10, 10, 'blob:1', 400, basePlacement({ anchorRow: 5, anchorCol: 10, spanCols: 4, spanRows: 3 }));
    expect(store.imageCount).toBe(1);
    expect(store.placementCount).toBe(1);
    expect(store.totalBytes).toBe(400);

    // Overlapping placement (Codex /pets transparent redraw)
    const second = store.addImageAndPlacement(10, 10, 'blob:2', 600, basePlacement({ anchorRow: 6, anchorCol: 11, spanCols: 4, spanRows: 3 }));
    expect(second.removedKeys).toEqual([first.placement.key]);
    expect(store.imageCount).toBe(1);
    expect(store.placementCount).toBe(1);
    expect(store.totalBytes).toBe(600);
    expect(store.getImage(first.image.id)).toBeUndefined();
  });

  test('does not evict non-overlapping placement or placements on another buffer', () => {
    const store = new SixelImageStore();
    store.addImageAndPlacement(10, 10, 'blob:1', 400, basePlacement({ buffer: 'normal', anchorRow: 0, anchorCol: 0, spanCols: 2, spanRows: 2 }));
    store.addImageAndPlacement(10, 10, 'blob:2', 400, basePlacement({ buffer: 'alternate', anchorRow: 0, anchorCol: 0, spanCols: 2, spanRows: 2 }));
    store.addImageAndPlacement(10, 10, 'blob:3', 400, basePlacement({ buffer: 'normal', anchorRow: 5, anchorCol: 5, spanCols: 2, spanRows: 2 }));
    expect(store.imageCount).toBe(3);
    expect(store.placementCount).toBe(3);
  });

  test('purgeBuffer removes orphan images and decrements totalBytes', () => {
    const store = new SixelImageStore();
    store.addImageAndPlacement(10, 10, 'blob:n', 500, basePlacement({ buffer: 'normal', anchorRow: 0, anchorCol: 0 }));
    store.addImageAndPlacement(10, 10, 'blob:a', 700, basePlacement({ buffer: 'alternate', anchorRow: 0, anchorCol: 0 }));
    expect(store.totalBytes).toBe(1200);

    const removed = store.purgeBuffer('alternate');
    expect(removed).toHaveLength(1);
    expect(store.imageCount).toBe(1);
    expect(store.placementCount).toBe(1);
    expect(store.totalBytes).toBe(500);
  });

  test('purgeViewport (ED 2) and purgeScrollback (ED 3) remove matching placements and orphan images', () => {
    const store = new SixelImageStore();
    store.addImageAndPlacement(10, 10, 'blob:sb', 300, basePlacement({ anchorRow: 2, anchorCol: 0 }));
    store.addImageAndPlacement(10, 10, 'blob:vp', 500, basePlacement({ anchorRow: 12, anchorCol: 0 }));
    expect(store.totalBytes).toBe(800);

    const ed2 = store.purgeViewport('normal', 10);
    expect(ed2).toHaveLength(1);
    expect(store.totalBytes).toBe(300);

    const ed3 = store.purgeScrollback(10);
    expect(ed3).toHaveLength(1);
    expect(store.imageCount).toBe(0);
    expect(store.totalBytes).toBe(0);
  });

  test('enforces maxTotalBytes and maxImages LRU eviction', () => {
    const store = new SixelImageStore({ maxImages: 2, maxTotalBytes: 1000, maxPlacements: 10 });
    store.addImageAndPlacement(10, 10, 'blob:1', 400, basePlacement({ anchorRow: 0, anchorCol: 0 }));
    store.addImageAndPlacement(10, 10, 'blob:2', 400, basePlacement({ anchorRow: 10, anchorCol: 0 }));
    // Adding 3rd exceeds maxImages=2 and maxTotalBytes=1000
    const third = store.addImageAndPlacement(10, 10, 'blob:3', 400, basePlacement({ anchorRow: 20, anchorCol: 0 }));
    expect(third.removedKeys.length).toBeGreaterThanOrEqual(1);
    expect(store.imageCount).toBe(2);
    expect(store.totalBytes).toBe(800);
  });

  test('removePlacementByKey cleans up orphaned image and revokes blob URLs across all paths', () => {
    const origRevoke = URL.revokeObjectURL;
    const revokeSpy = jest.fn();
    (URL as any).revokeObjectURL = revokeSpy;
    try {
      const store = new SixelImageStore({ maxImages: 2, maxTotalBytes: 10000, maxPlacements: 10 });
      const a = store.addImageAndPlacement(10, 10, 'blob:1', 250, basePlacement({ anchorRow: 0 }));
      expect(store.removePlacementByKey(a.placement.key)).toBe(true);
      expect(store.imageCount).toBe(0);
      expect(store.totalBytes).toBe(0);
      expect(revokeSpy).toHaveBeenCalledWith('blob:1');

      // Overlap eviction revokes
      store.addImageAndPlacement(10, 10, 'blob:ov1', 200, basePlacement({ anchorRow: 2 }));
      store.addImageAndPlacement(10, 10, 'blob:ov2', 200, basePlacement({ anchorRow: 2 }));
      expect(revokeSpy).toHaveBeenCalledWith('blob:ov1');

      // LRU eviction revokes
      store.addImageAndPlacement(10, 10, 'blob:lru1', 200, basePlacement({ anchorRow: 10 }));
      store.addImageAndPlacement(10, 10, 'blob:lru2', 200, basePlacement({ anchorRow: 20 }));
      expect(revokeSpy).toHaveBeenCalledWith('blob:ov2');

      // purgeBuffer revokes
      store.addImageAndPlacement(10, 10, 'blob:alt', 200, basePlacement({ buffer: 'alternate', anchorRow: 0 }));
      store.purgeBuffer('alternate');
      expect(revokeSpy).toHaveBeenCalledWith('blob:alt');

      // reset revokes remaining
      store.reset();
      expect(revokeSpy).toHaveBeenCalledWith('blob:lru1');
      expect(revokeSpy).toHaveBeenCalledWith('blob:lru2');
    } finally {
      (URL as any).revokeObjectURL = origRevoke;
    }
  });
});
