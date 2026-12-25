/** Places and breaks blocks one at a time, for worlds where commands are off. Needs creative mode. */
import type { Bot } from 'mineflayer';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import type { ActionContext } from '../actions.js';
import { errorMessage } from '../errors.js';
import { log } from '../log.js';
import { formatPos } from '../text.js';
import { isAir, isFluid, type BlockCatalog, type BlockState } from './blocks.js';
import { cellsOf, volumeOf, type Pos } from './geometry.js';
import type { Step } from './plan.js';
import type { WorldView } from './world.js';

const require = createRequire(import.meta.url);
const REACH = 4.2;
const EYE = 1.62;
const FLY_STEP = 0.5;
/** How long the game may take to confirm a broken block. */
const CONFIRM_MS = 4_000;
const NOT_REMOVED = 'the game did not remove it';

const FACES = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)];

/** The item that places a block, when its name differs. */
export function itemFor(block: string): string {
  if (block === 'redstone_wire') return 'redstone';
  if (block === 'tripwire') return 'string';
  return block.replace(/^wall_torch$/, 'torch').replace(/_wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/, '_$1');
}

export interface HandResult {
  failed: { at: string; why: string }[];
}

export async function buildByHand(bot: Bot, view: WorldView, blocks: BlockCatalog, steps: readonly Step[], ctx: ActionContext): Promise<HandResult> {
  const hand = new Hand(bot, view, blocks, ctx);
  const total = steps.reduce((n, s) => n + volumeOf(s.box), 0);
  const failed = new Map<string, string>();
  let done = 0;
  const report = () => ctx.progress(done, total, `${done} of ${total} blocks placed by hand`);
  bot.creative.startFlying();
  try {
    // Steps arrive in build order, so one phase (solid, hanging, clearing) finishes before the next.
    for (const group of groupByKind(steps, blocks)) {
      let pending = group;
      for (;;) {
        const later: Cell[] = [];
        for (const cell of pending) {
          ctx.signal.throwIfAborted();
          try {
            if (await hand.apply(cell)) {
              failed.delete(formatPos(cell.at));
              done++;
              report();
            } else {
              later.push(cell);
              failed.set(formatPos(cell.at), 'nothing next to it to place it against');
            }
          } catch (err) {
            ctx.signal.throwIfAborted();
            later.push(cell);
            failed.set(formatPos(cell.at), errorMessage(err));
            log.debug(`By hand at ${formatPos(cell.at)}:`, errorMessage(err));
          }
        }
        // New blocks may give the rest something to hold on to. Stop when a round changes nothing.
        if (later.length === 0 || later.length === pending.length) break;
        pending = later;
      }
      for (const at of await hand.unconfirmed()) {
        failed.set(formatPos(at), NOT_REMOVED);
        done--;
      }
    }
  } finally {
    bot.setControlState('sneak', false);
    bot.creative.stopFlying();
  }
  return { failed: [...failed].map(([at, why]) => ({ at, why })) };
}

interface Cell {
  at: Vec3;
  block: BlockState;
}

function groupByKind(steps: readonly Step[], blocks: BlockCatalog): Cell[][] {
  const groups: Cell[][] = [[], [], []];
  for (const { box, block } of steps) {
    const kind = isAir(block.name) ? 2 : blocks.needsSupport(block.name) ? 1 : 0;
    for (const p of cellsOf(box)) groups[kind]!.push({ at: new Vec3(p.x, p.y, p.z), block });
  }
  groups[0]!.sort((a, b) => a.at.y - b.at.y);
  groups[1]!.sort((a, b) => a.at.y - b.at.y);
  groups[2]!.sort((a, b) => b.at.y - a.at.y);
  return groups.filter((g) => g.length > 0);
}

class Hand {
  readonly #Item: new (type: number, count: number) => unknown;
  /** Blocks the character has broken, with what was there, until the game confirms it. */
  readonly #breaking = new Map<Vec3, number>();
  constructor(
    readonly bot: Bot,
    readonly view: WorldView,
    readonly blocks: BlockCatalog,
    readonly ctx: ActionContext,
  ) {
    this.#Item = require('prismarine-item')(bot.registry);
  }

  /** Returns false if the block can't be placed yet because it has no neighbour. */
  async apply({ at, block }: Cell): Promise<boolean> {
    const now = this.#nameAt(at);
    if (now === block.name || (isAir(now) && isAir(block.name))) return true;
    const item = isAir(block.name) ? undefined : this.bot.registry.itemsByName[itemFor(block.name)];
    if (!isAir(block.name) && (!item || isFluid(block.name))) throw new Error(`${block.name} can't be placed by hand`);
    if (isFluid(now) && isAir(block.name)) throw new Error(`${now} can't be removed by hand`);

    if (!isAir(now) && !isFluid(now)) {
      await this.#reach(at);
      await this.#break(at);
      if (isAir(block.name)) return true;
      if ((await this.unconfirmed()).length > 0) throw new Error(NOT_REMOVED);
    }
    const against = this.#support(at, block.name);
    if (!against) return false;
    await this.#reach(at);
    await this.#hold(item!.id, item!.name);
    // Sneaking places against chests and doors instead of opening them.
    this.bot.setControlState('sneak', true);
    await this.bot.placeBlock(this.bot.blockAt(at.plus(against), false)!, against.scaled(-1));
    return true;
  }

  /**
   * Creative mode breaks a block with a single message. bot.dig isn't used, because it changes the
   * character's copy of the world at once, so a block the game never removed would look gone.
   */
  async #break(at: Vec3): Promise<void> {
    await this.bot.lookAt(at.offset(0.5, 0.5, 0.5), true);
    this.#breaking.set(at, this.view.stateAt(at)!);
    const raw = this.bot as unknown as { _client: { write(name: string, data: unknown): void }; _nextSequence(): number };
    raw._client.write('block_dig', { status: 0, location: at, face: 1, sequence: raw._nextSequence() });
    this.bot.swingArm('right');
  }

  /** Waits until the game has removed the broken blocks, and returns those it didn't. */
  async unconfirmed(): Promise<Vec3[]> {
    const until = Date.now() + CONFIRM_MS;
    for (;;) {
      for (const [at, was] of this.#breaking) if (this.view.stateAt(at) !== was) this.#breaking.delete(at);
      if (this.#breaking.size === 0 || Date.now() > until) break;
      await sleep(10, undefined, { signal: this.ctx.signal });
    }
    const left = [...this.#breaking.keys()];
    this.#breaking.clear();
    return left;
  }

  #nameAt(p: Pos): string {
    return this.blocks.nameOf(this.view.stateAt(p));
  }

  #solid(p: Pos): boolean {
    return this.blocks.isSolid(this.#nameAt(p));
  }

  #support(at: Vec3, name: string): Vec3 | undefined {
    const onWall = /wall_|ladder|cocoa/.test(name);
    const faces = onWall ? FACES.slice(1, 5) : FACES;
    return faces.find((f) => this.#solid(at.plus(f)));
  }

  async #hold(id: number, name: string): Promise<void> {
    if (this.bot.quickBarSlot !== 0) this.bot.setQuickBarSlot(0);
    if (this.bot.inventory.slots[36]?.name === name) return;
    await this.bot.creative.setInventorySlot(36, new this.#Item(id, 1) as never);
  }

  /** Flies to a free spot from which the block can be reached. */
  async #reach(at: Vec3): Promise<void> {
    const here = this.bot.entity.position;
    if (this.#canReach(here, at)) return;
    const spots: Vec3[] = [];
    for (let dy = -4; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        for (let dz = -3; dz <= 3; dz++) {
          const spot = at.offset(dx + 0.5, dy, dz + 0.5);
          if (this.#canReach(spot, at) && this.#free(spot)) spots.push(spot);
        }
      }
    }
    spots.sort((a, b) => a.distanceTo(here) - b.distanceTo(here));
    for (const spot of spots.slice(0, 60)) {
      const route = this.#route(here, spot);
      if (!route) continue;
      for (const leg of route) await this.#fly(leg);
      return;
    }
    throw new Error('no free spot to reach it from');
  }

  #canReach(feet: Vec3, at: Vec3): boolean {
    const centre = at.offset(0.5, 0.5, 0.5);
    if (feet.offset(0, EYE, 0).distanceTo(centre) > REACH) return false;
    const insideColumn = Math.abs(feet.x - centre.x) < 0.8 && Math.abs(feet.z - centre.z) < 0.8;
    return !(insideColumn && at.y + 1 > feet.y && at.y < feet.y + 1.8);
  }

  /** Whether the character's body fits with its feet here. */
  #free(feet: Vec3): boolean {
    for (const dx of [-0.3, 0.3]) {
      for (const dz of [-0.3, 0.3]) {
        for (const dy of [0.01, 0.9, 1.79]) if (this.#solid(feet.offset(dx, dy, dz).floored())) return false;
      }
    }
    return true;
  }

  #clear(a: Vec3, b: Vec3): boolean {
    const n = Math.ceil(a.distanceTo(b) / 0.25);
    for (let i = 1; i <= n; i++) if (!this.#free(a.plus(b.minus(a).scaled(i / n)))) return false;
    return true;
  }

  /** A straight line, or up, across and down. */
  #route(from: Vec3, to: Vec3): Vec3[] | undefined {
    if (this.#clear(from, to)) return [to];
    const top = Math.ceil(Math.max(from.y, to.y));
    for (let y = top; y <= top + 40; y += 2) {
      const up = new Vec3(from.x, y, from.z);
      const over = new Vec3(to.x, y, to.z);
      if (!this.#clear(from, up)) return undefined;
      if (this.#clear(up, over) && this.#clear(over, to)) return [up, over, to];
    }
    return undefined;
  }

  async #fly(to: Vec3): Promise<void> {
    const { entity } = this.bot;
    for (;;) {
      this.ctx.signal.throwIfAborted();
      entity.velocity.set(0, 0, 0);
      const rest = to.minus(entity.position);
      if (rest.norm() <= FLY_STEP) break;
      entity.position.add(rest.scaled(FLY_STEP / rest.norm()));
      await sleep(50);
    }
    entity.position.update(to);
    await sleep(60);
  }
}
