/** Block geometry with no game dependencies, so all of it can be unit tested. */

export interface Pos {
  x: number;
  y: number;
  z: number;
}

/** Inclusive on both ends, like the /fill command. */
export interface Box {
  min: Pos;
  max: Pos;
}

export function boxOf(a: Pos, b: Pos): Box {
  return {
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
  };
}

export function sizeOf({ min, max }: Box): Pos {
  return { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
}

export function volumeOf(box: Box): number {
  const s = sizeOf(box);
  return s.x * s.y * s.z;
}

export function contains({ min, max }: Box, p: Pos): boolean {
  return p.x >= min.x && p.x <= max.x && p.y >= min.y && p.y <= max.y && p.z >= min.z && p.z <= max.z;
}

export function boundsOf(boxes: readonly Box[]): Box {
  const first = boxes[0];
  if (!first) throw new Error('No boxes');
  const bounds = { min: { ...first.min }, max: { ...first.max } };
  for (const { min, max } of boxes) {
    for (const axis of ['x', 'y', 'z'] as const) {
      bounds.min[axis] = Math.min(bounds.min[axis], min[axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], max[axis]);
    }
  }
  return bounds;
}

export function* cellsOf({ min, max }: Box): Generator<Pos> {
  for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) {
      for (let x = min.x; x <= max.x; x++) yield { x, y, z };
    }
  }
}

/**
 * Cuts a box into pieces of at most maxVolume blocks, because /fill refuses larger
 * ones. Halving the longest side keeps the pieces chunky and their number low.
 */
export function splitBox(box: Box, maxVolume: number): Box[] {
  if (!Number.isInteger(maxVolume) || maxVolume < 1) throw new RangeError(`Invalid maximum volume: ${maxVolume}`);
  if (volumeOf(box) <= maxVolume) return [box];
  const size = sizeOf(box);
  const axis = size.x >= size.y && size.x >= size.z ? 'x' : size.z >= size.y ? 'z' : 'y';
  const middle = box.min[axis] + Math.floor(size[axis] / 2) - 1;
  return [
    ...splitBox({ min: box.min, max: { ...box.max, [axis]: middle } }, maxVolume),
    ...splitBox({ min: { ...box.min, [axis]: middle + 1 }, max: box.max }, maxVolume),
  ];
}

/** The four vertical sides, without overlaps. */
export function wallsOf({ min, max }: Box): Box[] {
  const walls: Box[] = [{ min, max: { ...max, z: min.z } }];
  if (max.z > min.z) walls.push({ min: { ...min, z: max.z }, max });
  if (max.z - min.z >= 2) {
    const z1 = min.z + 1;
    const z2 = max.z - 1;
    walls.push({ min: { ...min, z: z1 }, max: { x: min.x, y: max.y, z: z2 } });
    if (max.x > min.x) walls.push({ min: { x: max.x, y: min.y, z: z1 }, max: { ...max, z: z2 } });
  }
  return walls;
}

/** Floor, ceiling and walls, without overlaps. */
export function shellOf(box: Box): Box[] {
  const { min, max } = box;
  const shell: Box[] = [{ min, max: { ...max, y: min.y } }];
  if (max.y > min.y) shell.push({ min: { ...min, y: max.y }, max });
  if (max.y - min.y >= 2) shell.push(...wallsOf({ min: { ...min, y: min.y + 1 }, max: { ...max, y: max.y - 1 } }));
  return shell;
}

/** What is left inside the shell, if anything. */
export function interiorOf({ min, max }: Box): Box | undefined {
  if (max.x - min.x < 2 || max.y - min.y < 2 || max.z - min.z < 2) return undefined;
  return { min: { x: min.x + 1, y: min.y + 1, z: min.z + 1 }, max: { x: max.x - 1, y: max.y - 1, z: max.z - 1 } };
}

/** A compact map from block position to value, within known bounds. */
export class Grid<T> {
  readonly #cells = new Map<number, T>();
  readonly #size: Pos;
  constructor(readonly bounds: Box) {
    this.#size = sizeOf(bounds);
    if (volumeOf(bounds) > Number.MAX_SAFE_INTEGER) throw new RangeError('Area too large');
  }
  #key(p: Pos): number {
    const { min } = this.bounds;
    return ((p.y - min.y) * this.#size.z + (p.z - min.z)) * this.#size.x + (p.x - min.x);
  }
  #pos(key: number): Pos {
    const { min } = this.bounds;
    const x = key % this.#size.x;
    const rest = (key - x) / this.#size.x;
    const z = rest % this.#size.z;
    return { x: x + min.x, y: (rest - z) / this.#size.z + min.y, z: z + min.z };
  }
  get size(): number {
    return this.#cells.size;
  }
  set(p: Pos, value: T): void {
    if (!contains(this.bounds, p)) throw new RangeError(`${p.x} ${p.y} ${p.z} is outside the grid`);
    this.#cells.set(this.#key(p), value);
  }
  get(p: Pos): T | undefined {
    return contains(this.bounds, p) ? this.#cells.get(this.#key(p)) : undefined;
  }
  *entries(): Generator<[Pos, T]> {
    for (const [key, value] of this.#cells) yield [this.#pos(key), value];
  }

  /** Groups equal neighbours into boxes, so that a whole wall becomes one command. Boxes never overlap. */
  toBoxes(): { box: Box; value: T }[] {
    const left = new Set([...this.#cells.keys()].sort((a, b) => a - b));
    const result: { box: Box; value: T }[] = [];
    const { x: w, z: d } = this.#size;
    for (const start of left) {
      const value = this.#cells.get(start)!;
      const min = this.#pos(start);
      const { max: limit } = this.bounds;
      const free = (key: number) => left.has(key) && this.#cells.get(key) === value;
      let dx = 1;
      while (min.x + dx <= limit.x && free(start + dx)) dx++;
      const rowFree = (row: number) => {
        for (let i = 0; i < dx; i++) if (!free(row + i)) return false;
        return true;
      };
      let dz = 1;
      while (min.z + dz <= limit.z && rowFree(start + dz * w)) dz++;
      const layerFree = (layer: number) => {
        for (let j = 0; j < dz; j++) if (!rowFree(layer + j * w)) return false;
        return true;
      };
      let dy = 1;
      while (min.y + dy <= limit.y && layerFree(start + dy * w * d)) dy++;
      for (let k = 0; k < dy; k++) {
        for (let j = 0; j < dz; j++) for (let i = 0; i < dx; i++) left.delete(start + (k * d + j) * w + i);
      }
      result.push({ box: { min, max: { x: min.x + dx - 1, y: min.y + dy - 1, z: min.z + dz - 1 } }, value });
    }
    return result;
  }
}
