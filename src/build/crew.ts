/**
 * "xQc mode": a crowd of extra characters that build by hand together, very fast.
 *
 * Every builder is a full player with its own connection. They share one work list,
 * so whoever has joined starts at once and late arrivals just make it faster.
 * A block only counts as placed or removed once the game itself has reported it.
 */
import type { Bot } from 'mineflayer';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import type { ActionContext } from '../actions.js';
import { Connection } from '../bot/connection.js';
import { LAN } from '../config.js';
import { ToolError, errorMessage } from '../errors.js';
import { log } from '../log.js';
import { formatPos } from '../text.js';
import { BlockCatalog, isAir, isFluid, type BlockState } from './blocks.js';
import { Flyer } from './fly.js';
import { cellsOf, type Pos } from './geometry.js';
import { FACES, itemFor, type HandResult } from './hand.js';
import type { Step } from './plan.js';
import { WorldView } from './world.js';

/** The game lets creative players reach 5 blocks. */
const REACH = 4.9;
/** One block per 50 ms, about as fast as a player sprint-flying in creative. */
const FLY_STEP = 1;
/** Time between two blocks of one builder. Many servers drop placements that come faster than one per 30 ms. */
const PACE_MS = { lan: 10, server: 35 };
/** How long the game may take to confirm a block before it is tried again. */
const CONFIRM_MS = 1_500;
/** Give up on what is left when nothing has worked for this long. */
const STALL_MS = 8_000;
const TILE_HEIGHT = 3;
/** Wide tiles mean less flying, narrow ones let more builders work side by side. */
const tileWidth = (builders: number) => (builders > 10 ? 3 : 4);
/** Fewer blocks than this per builder isn't worth joining for. */
const BLOCKS_PER_BUILDER = 8;
const THROTTLE_WAIT_MS = 4_500;

export interface CrewResult extends HandResult {
  /** Characters that helped, including the main one. */
  builders: number;
  /** Why there are fewer than wanted, if so. */
  shortage: string;
  seconds: number;
  /** Blocks that really had to be placed or removed. */
  changed: number;
}

export const builderName = (i: number): string => `ClaudeBuilder${String(i).padStart(2, '0')}`;

/** Extra characters are only sent where the user allowed it, because a crowd of bots is a lot to ask of someone's server. */
export function requireCrewAllowed(conn: Connection): void {
  const { name } = conn.server;
  if (name === LAN || conn.config.crew.servers.includes(name)) return;
  throw new ToolError(
    `xQc mode is not allowed on the server "${name}".`,
    `if the owner of that server agrees to up to ${conn.config.crew.size} extra characters, the user can add ${name} to MC_XQC_SERVERS in the MCP settings and restart the client. Otherwise use method "hand".`,
  );
}

export async function buildWithCrew(conn: Connection, steps: readonly Step[], ctx: ActionContext): Promise<CrewResult> {
  const main = conn.requireBot();
  const started = Date.now();
  const list = new WorkList(steps, new BlockCatalog(main), tileWidth(conn.config.crew.size));
  const { middle, total } = list;
  const pace = conn.server.name === LAN ? PACE_MS.lan : PACE_MS.server;
  const wanted = Math.min(conn.config.crew.size, Math.ceil(total / BLOCKS_PER_BUILDER) - 1);

  const over = new AbortController();
  const signal = AbortSignal.any([ctx.signal, over.signal]);
  const helpers: Connection[] = [];
  const workers: Promise<void>[] = [];
  let builders = 0;
  let shortage = '';

  const employ = (bot: Bot) => {
    builders++;
    const run = new Worker(bot, list, signal, pace).run(middle).catch((err: unknown) => {
      if (!signal.aborted) log.warn(`${bot.username} stopped building:`, errorMessage(err));
    });
    workers.push(run);
  };
  const report = () => ctx.progress(list.done, total, `${list.done} of ${total} blocks placed by ${builders} builder${builders === 1 ? '' : 's'}`);
  const reporter = setInterval(report, 250);

  const recruit = async () => {
    let next = 1;
    let failures = 0;
    const lane = async () => {
      while (next <= wanted && !shortage && !signal.aborted) {
        const name = builderName(next++);
        for (let attempt = 1; ; attempt++) {
          const helper = new Connection({ ...conn.config, username: name }, { backoffMs: [], viewDistance: 3 });
          helpers.push(helper);
          try {
            await helper.connect(conn.server.name === LAN ? { port: conn.port } : { server: conn.server.name });
            const bot = helper.requireBot();
            await usable(bot, main, helper.worldId === conn.worldId, signal);
            employ(bot);
          } catch (err) {
            helper.close();
            if (signal.aborted) return;
            const why = errorMessage(err).split('\n')[0]!;
            if (/server_full|server is full/i.test(why)) {
              shortage ||= conn.server.name === LAN ? 'a LAN world holds 8 players, including you' : 'the server is full';
              return;
            }
            if (/throttl|too fast/i.test(why) && attempt < 4) {
              await sleep(THROTTLE_WAIT_MS, undefined, { signal }).catch(() => {});
              continue;
            }
            log.warn(`${name} could not help:`, why);
            if (++failures >= 3) shortage ||= why;
          }
          break;
        }
      }
    };
    // Servers often refuse several joins at once from one address.
    await Promise.all(Array.from({ length: conn.server.name === LAN ? 4 : 1 }, lane));
  };

  let recruiting: Promise<void> | undefined;
  try {
    employ(main);
    recruiting = recruit();
    // Watches the list itself, so it also ends when every builder has dropped out.
    while (!list.finished) {
      ctx.signal.throwIfAborted();
      list.checkStall();
      await sleep(25);
    }
    report();
  } finally {
    clearInterval(reporter);
    over.abort(new Error('the build is over'));
    for (const helper of helpers) helper.close();
    await Promise.all([...workers, recruiting]);
    for (const helper of helpers) helper.close();
  }
  return { failed: list.failed, builders, shortage: builders - 1 < wanted ? shortage : '', changed: list.changed, seconds: (Date.now() - started) / 1000 };
}

/** Checks that a new builder stands in the same world and may build there. */
async function usable(bot: Bot, main: Bot, sameWorld: boolean, signal: AbortSignal): Promise<void> {
  // Servers may change the game mode or move players just after they join.
  for (let i = 0; i < 30 && bot.game.gameMode !== 'creative'; i++) await sleep(100, undefined, { signal });
  if (bot.game.gameMode !== 'creative') throw new Error(`new players join in ${bot.game.gameMode}, and building by hand needs creative`);
  if (!sameWorld || bot.game.dimension !== main.game.dimension) throw new Error('new players join in another world or dimension');
}

interface Cell {
  at: Vec3;
  block: BlockState;
  /** Why it isn't done yet. */
  why: string;
}

interface Tile {
  cells: Cell[];
  phase: number;
  /** Tiles above each other share this. */
  column: string;
  top: number;
  middle: Vec3;
  busy: boolean;
  visited: boolean;
  /** Visits in a row that achieved nothing. */
  fruitless: number;
  restUntil: number;
}

const backoff = (failures: number) => Math.min(1_600, 100 * 2 ** failures);
/** Order within a column: from the bottom up, or from the top down when clearing, and what failed before comes later. */
const rank = (t: Tile) => (t.phase === 2 ? -t.middle.y : t.middle.y) + (t.fruitless > 1 ? t.fruitless * 1_000 : 0);
const NO_SUPPORT = 'nothing next to it to place it against';

/** What is left to do, cut into small tiles that one builder at a time takes. */
export class WorkList {
  readonly total: number;
  readonly middle: Vec3;
  /** Builders above this height are in nobody's way. */
  readonly clearOf: number;
  readonly failed: { at: string; why: string }[] = [];
  done = 0;
  /** Without those that were already right. */
  changed = 0;
  #tiles: Tile[];
  #phase = 0;
  #lastProgress = Date.now();

  constructor(steps: readonly Step[], blocks: BlockCatalog, width = tileWidth(0)) {
    const tiles = new Map<string, Tile>();
    let total = 0;
    const sum = new Vec3(0, 0, 0);
    for (const { box, block } of steps) {
      const phase = isAir(block.name) ? 2 : blocks.needsSupport(block.name) ? 1 : 0;
      for (const p of cellsOf(box)) {
        const [tx, ty, tz] = [Math.floor(p.x / width), Math.floor(p.y / TILE_HEIGHT), Math.floor(p.z / width)];
        const key = `${phase} ${tx} ${ty} ${tz}`;
        let tile = tiles.get(key);
        if (!tile) {
          const middle = new Vec3((tx + 0.5) * width, ty * TILE_HEIGHT, (tz + 0.5) * width);
          tiles.set(key, (tile = { cells: [], phase, column: `${tx} ${tz}`, top: (ty + 1) * TILE_HEIGHT, middle, busy: false, visited: false, fruitless: 0, restUntil: 0 }));
        }
        tile.cells.push({ at: new Vec3(p.x, p.y, p.z), block, why: NO_SUPPORT });
        sum.translate(p.x, p.y, p.z);
        total++;
      }
    }
    for (const { cells, phase } of tiles.values()) {
      cells.sort((a, b) => (phase === 2 ? b.at.y - a.at.y : a.at.y - b.at.y) || a.block.name.localeCompare(b.block.name) || a.at.z - b.at.z || a.at.x - b.at.x);
    }
    this.#tiles = [...tiles.values()];
    this.total = total;
    this.middle = sum.scaled(1 / Math.max(1, total));
    this.clearOf = Math.max(...steps.map((s) => s.box.max.y)) + 2;
    this.#skipEmptyPhases();
  }

  get finished(): boolean {
    return this.#tiles.length === 0;
  }

  /** The best tile for a builder here, or undefined if there is none right now. Low ones go first, or high ones when clearing. */
  take(from: Pos): Tile | undefined {
    if (this.#stalled) return undefined;
    const now = Date.now();
    // One builder per column, always at its lowest tile (highest when clearing). A builder hovers above
    // its tile, so otherwise they would stand in each other's way or get walled in. A tile that
    // didn't work out doesn't hold up the rest, which may be what it has to hang on.
    const next = new Map<string, Tile>();
    const taken = new Set<string>();
    for (const tile of this.#tiles) {
      if (tile.phase !== this.#phase) continue;
      if (tile.busy) taken.add(tile.column);
      const other = next.get(tile.column);
      if (!other || rank(tile) < rank(other)) next.set(tile.column, tile);
    }
    let best: Tile | undefined;
    let bestScore = Infinity;
    for (const tile of next.values()) {
      if (taken.has(tile.column) || tile.restUntil > now) continue;
      const score = (tile.phase === 2 ? -tile.middle.y : tile.middle.y) * 5 + Math.hypot(tile.middle.x - from.x, tile.middle.z - from.z);
      if (score < bestScore) [best, bestScore] = [tile, score];
    }
    if (best) best.busy = true;
    return best;
  }

  arrived(tile: Tile): void {
    if (!tile.visited) this.#lastProgress = Date.now();
    tile.visited = true;
  }

  finish(tile: Tile, cell: Cell): void {
    tile.cells.splice(tile.cells.indexOf(cell), 1);
    this.done++;
    this.#lastProgress = Date.now();
  }

  /** Hands a tile back. What is left of it gets another try, perhaps from someone else. */
  giveBack(tile: Tile, useful: boolean): void {
    tile.busy = false;
    tile.fruitless = useful ? 0 : tile.fruitless + 1;
    tile.restUntil = Date.now() + backoff(tile.fruitless);
    if (tile.cells.length === 0) this.#tiles.splice(this.#tiles.indexOf(tile), 1);
    this.#skipEmptyPhases();
  }

  /** Gives up on the current phase when nothing works any more, and moves on to the next one. */
  checkStall(): void {
    if (!this.#stalled || this.#tiles.some((t) => t.busy)) return;
    for (const tile of this.#tiles.filter((t) => t.phase === this.#phase)) {
      for (const { at, why } of tile.cells) this.failed.push({ at: formatPos(at), why });
    }
    this.#tiles = this.#tiles.filter((t) => t.phase !== this.#phase);
    this.#lastProgress = Date.now();
    this.#skipEmptyPhases();
  }

  get #stalled(): boolean {
    return Date.now() - this.#lastProgress > STALL_MS;
  }

  #skipEmptyPhases(): void {
    while (this.#phase < 2 && !this.#tiles.some((t) => t.phase === this.#phase)) this.#phase++;
  }
}

interface RawBot {
  _client: { write(name: string, data: unknown): void };
  _nextSequence(): number;
  _setSlot(slot: number, item: unknown): void;
  _genericPlace(reference: { position: Vec3 }, face: Vec3, options: object): Promise<unknown>;
}

interface Sent {
  at: number;
  kind: 'dig' | 'place';
}

class Worker {
  readonly #view: WorldView;
  readonly #blocks: BlockCatalog;
  readonly #flyer: Flyer;
  readonly #raw: RawBot;
  readonly #Item: { new (type: number, count: number): unknown; toNotch(item: unknown): unknown };
  /** Items this builder has put into its hotbar. */
  readonly #hotbar: string[] = [];
  #nextSlot = 0;
  #lastSwing = 0;
  #online = true;

  constructor(
    readonly bot: Bot,
    readonly list: WorkList,
    readonly signal: AbortSignal,
    readonly pace: number,
  ) {
    this.#view = new WorldView(bot);
    this.#blocks = new BlockCatalog(bot);
    this.#flyer = new Flyer(bot, this.#view, this.#blocks, signal, { reach: REACH, step: FLY_STEP });
    this.#raw = bot as unknown as RawBot;
    this.#Item = createRequire(import.meta.url)('prismarine-item')(bot.registry);
    bot.once('end', () => {
      this.#online = false;
    });
  }

  async run(middle: Vec3): Promise<void> {
    this.bot.creative.startFlying();
    // Sneaking places against chests and doors instead of opening them.
    this.bot.setControlState('sneak', true);
    try {
      // Anyone who works from down between the blocks gets walled in by the others.
      await this.#flyer.rise(this.list.clearOf);
      await this.#flyer.travel(middle);
      let fruitless = 0;
      while (!this.list.finished && this.#online) {
        this.signal.throwIfAborted();
        const tile = this.list.take(this.bot.entity.position);
        if (!tile) {
          // The game doesn't place blocks where a player is.
          await this.#flyer.rise(this.list.clearOf).catch(() => {});
          await sleep(40);
          continue;
        }
        let useful = false;
        try {
          useful = await this.#work(tile);
        } finally {
          this.list.giveBack(tile, useful);
        }
        // Someone who is stuck must not keep taking work from the others.
        fruitless = useful ? 0 : fruitless + 1;
        if (fruitless > 2) await sleep(backoff(fruitless - 2), undefined, { signal: this.signal });
      }
    } finally {
      if (this.#online) {
        this.bot.setControlState('sneak', false);
        this.bot.creative.stopFlying();
      }
    }
  }

  /** Does what is possible in a tile now. Returns when it is done or nothing more can be done, and says if it was useful. */
  async #work(tile: Tile): Promise<boolean> {
    const before = tile.cells.length;
    const useful = () => tile.cells.length < before;
    const sent = new Map<Cell, Sent>();
    const tries = new Map<Cell, number>();
    let problems = 0;
    await this.#flyer.goTo(new Vec3(tile.middle.x, tile.top + 0.1, tile.middle.z)).catch(() => this.signal.throwIfAborted());
    while (this.#online) {
      this.signal.throwIfAborted();
      let acted = false;
      for (const cell of [...tile.cells]) {
        const now = this.#nameAt(cell.at);
        if (now === cell.block.name || (isAir(now) && isAir(cell.block.name))) {
          this.list.finish(tile, cell);
          if (tries.has(cell)) this.list.changed++;
          sent.delete(cell);
          continue;
        }
        const last = sent.get(cell);
        if (last) {
          const cleared = last.kind === 'dig' && isAir(now);
          if (!cleared && Date.now() - last.at < CONFIRM_MS) continue;
          sent.delete(cell);
          if (!cleared) cell.why = last.kind === 'dig' ? 'the game did not remove it' : 'the game refused it, maybe because someone stands there';
        }
        const used = tries.get(cell) ?? 0;
        if (used >= 3 || problems >= 3) continue;
        try {
          const kind = await this.#act(cell, now, sent);
          if (!kind) continue;
          sent.set(cell, { at: Date.now(), kind });
          tries.set(cell, used + 1);
          this.list.arrived(tile);
          acted = true;
          await sleep(this.pace);
        } catch (err) {
          this.signal.throwIfAborted();
          tries.set(cell, 3);
          problems++;
          cell.why = errorMessage(err);
        }
        if (!this.#online) return useful();
      }
      if (tile.cells.length === 0 || (!acted && sent.size === 0)) return useful();
      if (!acted) await sleep(15);
    }
    return useful();
  }

  /** Sends the next message for a cell. Returns nothing if it has no neighbour to be placed against yet. */
  async #act({ at, block }: Cell, now: string, sent: ReadonlyMap<Cell, Sent>): Promise<Sent['kind'] | undefined> {
    const remove = isAir(block.name);
    const item = remove ? undefined : this.bot.registry.itemsByName[itemFor(block.name)];
    if (!remove && (!item || isFluid(block.name))) throw new Error(`${block.name} can't be placed by hand`);
    if (remove && isFluid(now)) throw new Error(`${now} can't be removed by hand`);

    if (!isAir(now) && !isFluid(now)) {
      await this.#flyer.reach(at);
      await this.bot.lookAt(at.offset(0.5, 0.5, 0.5), true);
      this.#raw._client.write('block_dig', { status: 0, location: at, face: 1, sequence: this.#raw._nextSequence() });
      this.#swing();
      return 'dig';
    }
    const against = this.#support(at, block.name, sent);
    if (!against) return undefined;
    await this.#flyer.reach(at);
    this.#hold(item!.id, item!.name);
    await this.#raw._genericPlace({ position: at.plus(against) }, against.scaled(-1), { forceLook: true });
    this.#swing();
    return 'place';
  }

  /** A neighbour to click on. Blocks this builder has just sent count too, since the game handles them in order. */
  #support(at: Vec3, name: string, sent: ReadonlyMap<Cell, Sent>): Vec3 | undefined {
    const onWall = /wall_|ladder|cocoa/.test(name);
    const faces = onWall ? FACES.slice(1, 5) : FACES;
    return (
      faces.find((f) => this.#blocks.isSolid(this.#nameAt(at.plus(f)))) ??
      faces.find((f) => {
        const spot = at.plus(f);
        for (const [cell, { kind }] of sent) if (kind === 'place' && cell.at.equals(spot)) return this.#blocks.isSolid(cell.block.name);
        return false;
      })
    );
  }

  #hold(id: number, name: string): void {
    let slot = this.#hotbar.indexOf(name);
    if (slot < 0) {
      slot = this.#nextSlot;
      this.#nextSlot = (slot + 1) % 9;
      this.#hotbar[slot] = name;
      const item = new this.#Item(id, 1);
      // bot.creative.setInventorySlot waits for the game each time. The confirmed blocks are check enough.
      this.#raw._client.write('set_creative_slot', { slot: 36 + slot, item: this.#Item.toNotch(item) });
      this.#raw._setSlot(36 + slot, item);
    }
    if (this.bot.quickBarSlot !== slot) this.bot.setQuickBarSlot(slot);
  }

  /** Only now and then, because everyone nearby is told about every swing. */
  #swing(): void {
    if (Date.now() - this.#lastSwing < 250) return;
    this.#lastSwing = Date.now();
    this.bot.swingArm('right');
  }

  #nameAt(p: Pos): string {
    return this.#blocks.nameOf(this.#view.stateAt(p));
  }
}
