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
import { Flyer } from './fly.js';
import type { Step } from './plan.js';
import type { WorldView } from './world.js';

const require = createRequire(import.meta.url);
const REACH = 4.2;
const FLY_STEP = 0.5;
/** How long the game may take to confirm a broken block. */
const CONFIRM_MS = 4_000;
const NOT_REMOVED = 'the game did not remove it';

export const FACES = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)];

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
  readonly #flyer: Flyer;
  constructor(
    readonly bot: Bot,
    readonly view: WorldView,
    readonly blocks: BlockCatalog,
    readonly ctx: ActionContext,
  ) {
    this.#Item = require('prismarine-item')(bot.registry);
    this.#flyer = new Flyer(bot, view, blocks, ctx.signal, { reach: REACH, step: FLY_STEP });
  }

  /** Returns false if the block can't be placed yet because it has no neighbour. */
  async apply({ at, block }: Cell): Promise<boolean> {
    const now = this.#nameAt(at);
    if (now === block.name || (isAir(now) && isAir(block.name))) return true;
    const item = isAir(block.name) ? undefined : this.bot.registry.itemsByName[itemFor(block.name)];
    if (!isAir(block.name) && (!item || isFluid(block.name))) throw new Error(`${block.name} can't be placed by hand`);
    if (isFluid(now) && isAir(block.name)) throw new Error(`${now} can't be removed by hand`);

    if (!isAir(now) && !isFluid(now)) {
      await this.#flyer.reach(at);
      await this.#break(at);
      if (isAir(block.name)) return true;
      if ((await this.unconfirmed()).length > 0) throw new Error(NOT_REMOVED);
    }
    const against = this.#support(at, block.name);
    if (!against) return false;
    await this.#flyer.reach(at);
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
}
