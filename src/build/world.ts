import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { worldHeight } from '../bot/status.js';
import { ToolError } from '../errors.js';
import { formatPos } from '../text.js';
import { sizeOf, volumeOf, type Box, type Pos } from './geometry.js';

interface RawWorld {
  getColumn(chunkX: number, chunkZ: number): unknown;
  getBlockStateId(pos: Vec3): number;
}

/** Fast reads of the part of the world the character has loaded. */
export class WorldView {
  readonly #world: RawWorld;
  readonly #cursor = new Vec3(0, 0, 0);
  constructor(readonly bot: Bot) {
    this.#world = bot.world as unknown as RawWorld;
  }

  stateAt(p: Pos): number {
    this.#cursor.set(p.x, p.y, p.z);
    return this.#world.getBlockStateId(this.#cursor);
  }

  isLoaded(p: Pos): boolean {
    return Boolean(this.#world.getColumn(Math.floor(p.x) >> 4, Math.floor(p.z) >> 4));
  }

  /** Unloaded areas read as air, so every use of a region must pass this check first. */
  requireUsable(box: Box): void {
    const { minY, maxY } = worldHeight(this.bot);
    if (box.min.y < minY || box.max.y > maxY) {
      throw new ToolError(`y ${box.min.y} to ${box.max.y} is outside this world, which goes from ${minY} to ${maxY}.`, 'move it up or down so that it fits.');
    }
    for (let cx = box.min.x >> 4; cx <= box.max.x >> 4; cx++) {
      for (let cz = box.min.z >> 4; cz <= box.max.z >> 4; cz++) {
        if (this.#world.getColumn(cx, cz)) continue;
        const middle = { x: (box.min.x + box.max.x) / 2, y: box.min.y, z: (box.min.z + box.max.z) / 2 };
        const { x, z } = sizeOf(box);
        throw new ToolError(
          `Part of this area is too far away to be loaded (around ${cx * 16} ~ ${cz * 16}). The character is at ${formatPos(this.bot.entity.position)}.`,
          x > 160 || z > 160
            ? 'the area is too wide to load at once. Split it into parts under 160 blocks and go near each one.'
            : `use go_to to get near ${Math.floor(middle.x)} ${Math.floor(middle.z)}, then try again.`,
        );
      }
    }
  }
}

export function requireVolume(box: Box, max: number, what: string): void {
  const volume = volumeOf(box);
  if (volume <= max) return;
  throw new ToolError(`That area has ${volume.toLocaleString('en')} blocks, and the limit for ${what} is ${max.toLocaleString('en')}.`, 'use a smaller area, or several calls.');
}
