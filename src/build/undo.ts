/** Remembers what was there before each build, on disk, so undo also works after a restart. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../log.js';
import type { Box } from './geometry.js';

type Corners = [number, number, number, number, number, number];

export interface SavedBlocks {
  /** As used in commands, such as "minecraft:oak_log[axis=y]". */
  block: string;
  boxes: Corners[];
}

export interface UndoRecord {
  id: string;
  createdAt: string;
  dimension: string;
  title: string;
  before: SavedBlocks[];
  after: SavedBlocks[];
  /** What undo can't bring back, in words. */
  lost: string[];
  /** Set once it has been undone except for blocks that were left alone. */
  leftOver?: boolean;
}

const KEEP = 20;

export const toCorners = ({ min, max }: Box): Corners => [min.x, min.y, min.z, max.x, max.y, max.z];
export const fromCorners = ([x1, y1, z1, x2, y2, z2]: Corners): Box => ({ min: { x: x1, y: y1, z: z1 }, max: { x: x2, y: y2, z: z2 } });

export function saveBoxes(items: Iterable<{ box: Box; block: string }>): SavedBlocks[] {
  const byBlock = new Map<string, Corners[]>();
  for (const { box, block } of items) {
    const list = byBlock.get(block);
    if (list) list.push(toCorners(box));
    else byBlock.set(block, [toCorners(box)]);
  }
  return [...byBlock].map(([block, boxes]) => ({ block, boxes }));
}

export class UndoStore {
  constructor(readonly directory: string) {}

  #folder(worldId: string): string {
    return join(this.directory, 'undo', createHash('sha256').update(worldId).digest('hex').slice(0, 16));
  }

  async #files(worldId: string): Promise<string[]> {
    const names = await readdir(this.#folder(worldId)).catch(() => []);
    return names.filter((n) => n.endsWith('.json')).sort();
  }

  async save(worldId: string, record: Omit<UndoRecord, 'id' | 'createdAt'>): Promise<UndoRecord> {
    const folder = this.#folder(worldId);
    await mkdir(folder, { recursive: true });
    const now = new Date();
    const full: UndoRecord = { id: `${String(now.getTime()).padStart(15, '0')}-${randomUUID().slice(0, 8)}`, createdAt: now.toISOString(), ...record };
    await this.update(worldId, full);
    const files = await this.#files(worldId);
    for (const old of files.slice(0, -KEEP)) await rm(join(folder, old), { force: true });
    return full;
  }

  async update(worldId: string, record: UndoRecord): Promise<void> {
    const file = join(this.#folder(worldId), `${record.id}.json`);
    // Write then rename, so a crash never leaves half a record.
    await writeFile(`${file}.tmp`, JSON.stringify(record));
    await rename(`${file}.tmp`, file);
  }

  async latest(worldId: string): Promise<UndoRecord | undefined> {
    for (const name of (await this.#files(worldId)).reverse()) {
      try {
        return JSON.parse(await readFile(join(this.#folder(worldId), name), 'utf8')) as UndoRecord;
      } catch (err) {
        log.warn(`Skipping unreadable undo record ${name}:`, (err as Error).message);
      }
    }
    return undefined;
  }

  async remove(worldId: string, id: string): Promise<void> {
    await rm(join(this.#folder(worldId), `${id}.json`), { force: true });
  }

  async count(worldId: string): Promise<number> {
    return (await this.#files(worldId)).length;
  }
}
