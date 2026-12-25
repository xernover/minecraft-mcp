import { describe, expect, it } from 'vitest';
import { boundsOf, boxOf, cellsOf, contains, Grid, interiorOf, shellOf, sizeOf, splitBox, volumeOf, wallsOf, type Box, type Pos } from '../src/build/geometry.js';

const box = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number) => boxOf({ x: x1, y: y1, z: z1 }, { x: x2, y: y2, z: z2 });
const key = (p: Pos) => `${p.x},${p.y},${p.z}`;

/** Every cell of the boxes exactly once; throws on overlap. */
function cellSet(boxes: Box[]): Set<string> {
  const seen = new Set<string>();
  for (const b of boxes) {
    for (const p of cellsOf(b)) {
      if (seen.has(key(p))) throw new Error(`Overlap at ${key(p)}`);
      seen.add(key(p));
    }
  }
  return seen;
}

describe('boxes', () => {
  it('sorts corners given in any order', () => expect(box(5, 9, -2, 1, 3, 4)).toEqual({ min: { x: 1, y: 3, z: -2 }, max: { x: 5, y: 9, z: 4 } }));
  it('counts both ends', () => {
    expect(volumeOf(box(0, 0, 0, 0, 0, 0))).toBe(1);
    expect(sizeOf(box(-1, 0, 0, 1, 3, 0))).toEqual({ x: 3, y: 4, z: 1 });
  });
  it('finds the bounds of several boxes', () => expect(boundsOf([box(0, 0, 0, 1, 1, 1), box(-3, 5, 0, -3, 5, 9)])).toEqual(box(-3, 0, 0, 1, 5, 9)));
});

describe('splitBox', () => {
  it('leaves a box at the limit alone', () => expect(splitBox(box(0, 0, 0, 31, 31, 31), 32768)).toHaveLength(1));
  it('splits one block over the limit', () => expect(splitBox(box(0, 0, 0, 32768, 0, 0), 32768)).toHaveLength(2));
  it.each([
    [box(-20, -5, 7, 25, 12, 40), 1000],
    [box(0, 0, 0, 99, 0, 0), 7],
    [box(0, -64, 0, 0, 319, 0), 100],
    [box(-3, -3, -3, 3, 3, 3), 1],
    [box(0, 0, 0, 40, 30, 20), 32768],
  ])('covers %j exactly with pieces of at most %i', (whole, limit) => {
    const pieces = splitBox(whole, limit);
    expect(Math.max(...pieces.map(volumeOf))).toBeLessThanOrEqual(limit);
    expect(cellSet(pieces)).toEqual(cellSet([whole]));
  });
  it('stays close to the smallest possible number of pieces', () => {
    const whole = box(0, 0, 0, 199, 49, 199);
    expect(splitBox(whole, 32768).length).toBeLessThanOrEqual(2 * Math.ceil(volumeOf(whole) / 32768));
  });
  it.each([0, -1, 1.5, NaN])('rejects a limit of %d', (limit) => expect(() => splitBox(box(0, 0, 0, 1, 1, 1), limit)).toThrow(RangeError));
});

describe('hollow shapes', () => {
  const sizes = [1, 2, 3, 4, 6];
  const shapes = sizes.flatMap((x) => sizes.flatMap((y) => sizes.map((z) => box(-1, 60, -1, x - 2, 59 + y, z - 2))));
  it('shell plus interior is the whole box, for every small size', () => {
    for (const b of shapes) {
      const inside = interiorOf(b);
      const shell = cellSet(shellOf(b));
      expect(cellSet([...shellOf(b), ...(inside ? [inside] : [])])).toEqual(cellSet([b]));
      for (const p of cellsOf(b)) {
        const edge = (['x', 'y', 'z'] as const).some((a) => p[a] === b.min[a] || p[a] === b.max[a]);
        expect(shell.has(key(p))).toBe(edge);
      }
    }
  });
  it('walls are exactly the vertical sides', () => {
    for (const b of shapes) {
      const walls = cellSet(wallsOf(b));
      for (const p of cellsOf(b)) {
        expect(walls.has(key(p))).toBe(p.x === b.min.x || p.x === b.max.x || p.z === b.min.z || p.z === b.max.z);
      }
    }
  });
});

describe('Grid', () => {
  it('remembers positions, including negative ones', () => {
    const g = new Grid<string>(box(-5, -64, -5, 5, 10, 5));
    g.set({ x: -5, y: -64, z: 5 }, 'a');
    g.set({ x: 5, y: 10, z: -5 }, 'b');
    expect([...g.entries()]).toEqual([[{ x: -5, y: -64, z: 5 }, 'a'], [{ x: 5, y: 10, z: -5 }, 'b']]);
    expect(g.get({ x: 6, y: 0, z: 0 })).toBeUndefined();
    expect(() => g.set({ x: 6, y: 0, z: 0 }, 'c')).toThrow(RangeError);
  });
  it('merges a solid block into one box', () => {
    const b = box(2, 3, 4, 9, 9, 9);
    const g = new Grid<number>(b);
    for (const p of cellsOf(b)) g.set(p, 1);
    expect(g.toBoxes()).toEqual([{ box: b, value: 1 }]);
  });
  it('does not wrap around the edge of the grid', () => {
    const g = new Grid<number>(box(0, 0, 0, 1, 0, 1));
    g.set({ x: 1, y: 0, z: 0 }, 1);
    g.set({ x: 0, y: 0, z: 1 }, 1);
    expect(g.toBoxes()).toHaveLength(2);
  });
  it('reproduces random patterns exactly, without overlaps', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 30; round++) {
      const b = box(-4, 0, -3, 4, 5, 3);
      const g = new Grid<number>(b);
      for (const p of cellsOf(b)) if (random() < 0.8) g.set(p, Math.floor(random() * 2));
      const boxes = g.toBoxes();
      expect(cellSet(boxes.map((x) => x.box)).size).toBe(g.size);
      for (const { box: part, value } of boxes) for (const p of cellsOf(part)) expect(g.get(p)).toBe(value);
      for (const [p] of g.entries()) expect(boxes.some((x) => contains(x.box, p))).toBe(true);
    }
  });
});
