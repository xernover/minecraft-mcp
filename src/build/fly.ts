/** Flying in creative mode: finding free spots and getting to them without passing through blocks. */
import type { Bot } from 'mineflayer';
import { setTimeout as sleep } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import type { BlockCatalog } from './blocks.js';
import type { WorldView } from './world.js';

const EYE = 1.62;
const MOVE_MS = 50;

export class Flyer {
  constructor(
    readonly bot: Bot,
    readonly view: WorldView,
    readonly blocks: BlockCatalog,
    readonly signal: AbortSignal,
    /** How far away the middle of a block may be, and blocks flown per 50 ms. */
    readonly limits: { reach: number; step: number },
  ) {}

  /** Flies to a free spot from which the block can be reached. */
  async reach(at: Vec3): Promise<void> {
    const here = this.bot.entity.position;
    if (this.canReach(here, at)) return;
    const spots: Vec3[] = [];
    for (let dy = -4; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        for (let dz = -3; dz <= 3; dz++) {
          const spot = at.offset(dx + 0.5, dy, dz + 0.5);
          if (this.canReach(spot, at) && this.free(spot)) spots.push(spot);
        }
      }
    }
    spots.sort((a, b) => a.distanceTo(here) - b.distanceTo(here));
    for (const spot of spots.slice(0, 60)) if (await this.goTo(spot)) return;
    throw new Error('no free spot to reach it from');
  }

  /** Flies to a spot if it is free and there is a way. */
  async goTo(spot: Vec3): Promise<boolean> {
    const here = this.bot.entity.position;
    if (here.distanceTo(spot) < 0.1) return true;
    const route = this.free(spot) ? this.#route(here, spot) : undefined;
    if (!route) return false;
    for (const leg of route) await this.#fly(leg);
    return true;
  }

  /** Gets out of the way of others: straight up to this height, or as far as there is room. */
  async rise(y: number): Promise<void> {
    const here = this.bot.entity.position;
    let top = here.clone();
    while (top.y < y && this.free(top.offset(0, 0.5, 0))) top = top.offset(0, 0.5, 0);
    if (top.y > here.y) await this.#fly(top);
  }

  /** Crosses a long distance above the terrain, waiting for the world to load ahead. */
  async travel(to: Vec3): Promise<void> {
    const { entity } = this.bot;
    let waited = 0;
    for (;;) {
      this.signal.throwIfAborted();
      const rest = new Vec3(to.x - entity.position.x, 0, to.z - entity.position.z);
      if (rest.norm() <= 12) return;
      const next = entity.position.plus(rest.scaled(this.limits.step / rest.norm()));
      const ahead = entity.position.plus(rest.scaled(Math.min(1, 6 / rest.norm())));
      if (!this.view.isLoaded(ahead)) {
        if ((waited += MOVE_MS) > 15_000) throw new Error('the world ahead did not load');
      } else {
        waited = 0;
        const up = entity.position.offset(0, this.limits.step, 0);
        if (this.free(next) && this.free(ahead)) this.#moveTo(next);
        else if (this.free(up) && up.y < 400) this.#moveTo(up);
        else throw new Error('no way through to the build');
      }
      await sleep(MOVE_MS);
    }
  }

  canReach(feet: Vec3, at: Vec3): boolean {
    const centre = at.offset(0.5, 0.5, 0.5);
    if (feet.offset(0, EYE, 0).distanceTo(centre) > this.limits.reach) return false;
    const insideColumn = Math.abs(feet.x - centre.x) < 0.8 && Math.abs(feet.z - centre.z) < 0.8;
    return !(insideColumn && at.y + 1 > feet.y && at.y < feet.y + 1.8);
  }

  /** Whether the character's body fits with its feet here. */
  free(feet: Vec3): boolean {
    for (const dx of [-0.3, 0.3]) {
      for (const dz of [-0.3, 0.3]) {
        for (const dy of [0.01, 0.9, 1.79]) {
          if (this.blocks.isSolid(this.blocks.nameOf(this.view.stateAt(feet.offset(dx, dy, dz).floored())))) return false;
        }
      }
    }
    return true;
  }

  #clear(a: Vec3, b: Vec3): boolean {
    const n = Math.ceil(a.distanceTo(b) / 0.25);
    for (let i = 1; i <= n; i++) if (!this.free(a.plus(b.minus(a).scaled(i / n)))) return false;
    return true;
  }

  /** A straight line, or up, across and down. */
  #route(from: Vec3, to: Vec3): Vec3[] | undefined {
    if (this.#clear(from, to)) return [to];
    const top = Math.ceil(Math.max(from.y, to.y));
    for (let y = top; y <= top + 40; y += 2) {
      const up = new Vec3(from.x, y, from.z);
      const over = new Vec3(to.x, y, to.z);
      // If this is blocked, starting higher or coming from higher up won't help.
      if (!this.#clear(from, up) || !this.#clear(over, to)) return undefined;
      if (this.#clear(up, over)) return [up, over, to];
    }
    return undefined;
  }

  async #fly(to: Vec3): Promise<void> {
    const { entity } = this.bot;
    const { step } = this.limits;
    // The game may push the character back, so don't try forever.
    let moves = 20 + 3 * Math.ceil(to.distanceTo(entity.position) / step);
    for (;;) {
      this.signal.throwIfAborted();
      entity.velocity.set(0, 0, 0);
      const rest = to.minus(entity.position);
      if (rest.norm() <= step) break;
      if (moves-- <= 0) throw new Error('the way there is blocked');
      this.#moveTo(entity.position.plus(rest.scaled(step / rest.norm())));
      await sleep(MOVE_MS);
    }
    this.#moveTo(to);
    await sleep(60); // The game must hear about the new position first.
  }

  #moveTo(to: Vec3): void {
    this.bot.entity.velocity.set(0, 0, 0);
    this.bot.entity.position.update(to);
  }
}
