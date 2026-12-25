import type { Bot } from 'mineflayer';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ActionContext, ActionManager, WaitOptions } from '../actions.js';
import type { Connection } from '../bot/connection.js';
import { walkTo } from '../bot/movement.js';
import { LAN } from '../config.js';
import { ToolError, errorMessage } from '../errors.js';
import { cleanGameText, formatPos, round } from '../text.js';
import { BlockCatalog, holdsData, isAir, isFluid, type BlockState } from './blocks.js';
import { DEFAULT_FILL_LIMIT, SERVER_PACE, runCommands, splitSteps, type Pace } from './commands.js';
import { buildWithCrew, requireCrewAllowed } from './crew.js';
import { boxOf, cellsOf, contains, Grid, sizeOf, type Pos } from './geometry.js';
import { buildByHand } from './hand.js';
import { inBuildOrder, toSteps, type Plan, type Step } from './plan.js';
import { fromCorners, saveBoxes, type UndoRecord, type UndoStore } from './undo.js';
import { WorldView } from './world.js';

export type Method = 'auto' | 'commands' | 'hand' | 'xqc';
/** How a build is really done. */
type Way = Exclude<Method, 'auto'>;

export interface BuildLimits {
  maxBlocks: number;
  maxBlocksByHand: number;
  /** Builds above this size are previewed first. */
  confirmAbove: number;
}

interface Pending {
  id: string;
  plan: Plan;
  method: Way;
  worldId: string;
  dimension: string;
  createdAt: number;
}

/** What a build would overwrite. */
interface Survey {
  replaced: Map<string, number>;
  /** Blocks whose contents undo can't bring back. */
  data: string[];
  same: number;
  players: string[];
}

const PREVIEW_LIFETIME_MS = 15 * 60_000;
/** The game turns these into each other by itself, so a swap between them isn't someone's change. */
const SOIL = new Set(['dirt', 'grass_block', 'farmland', 'dirt_path', 'podzol', 'mycelium']);
const sameKind = (a: string, b: string) => a === b || (isAir(a) && isAir(b)) || (SOIL.has(a) && SOIL.has(b));
const n = (value: number) => value.toLocaleString('en');

export class Builder {
  #pending: Pending | undefined;
  #nextPreview = 1;

  constructor(
    readonly conn: Connection,
    readonly actions: ActionManager,
    readonly undoStore: UndoStore,
    readonly limits: BuildLimits,
  ) {}

  /** Everything needed to plan and check a build in the current world. */
  open(): { bot: Bot; view: WorldView; blocks: BlockCatalog } {
    const bot = this.conn.requireBot();
    if (bot.registry.version['<']('1.13')) {
      throw new ToolError(`This world runs Minecraft ${bot.version}, and the block tools need 1.13 or newer.`, 'use a newer world or server.');
    }
    return { bot, view: new WorldView(bot), blocks: new BlockCatalog(bot) };
  }

  /** Builds small plans right away. Large or destructive ones return a preview to confirm. */
  async submit(plan: Plan, wanted: Method, wait: WaitOptions): Promise<string> {
    const { bot, view, blocks } = this.open();
    view.requireUsable(plan.bounds);
    const method = this.#chooseMethod(bot, plan.count, wanted);
    const survey = this.#survey(bot, view, blocks, plan);
    const reasons = [
      plan.count > this.limits.confirmAbove ? `it is larger than ${n(this.limits.confirmAbove)} blocks` : '',
      survey.data.length > 0 ? 'it would destroy blocks whose contents undo cannot restore' : '',
      survey.players.length > 0 ? 'a player is standing in it' : '',
    ].filter(Boolean);
    if (reasons.length === 0) return this.#build(plan, method, wait);

    this.#pending = {
      id: `p${this.#nextPreview++}`,
      plan,
      method,
      worldId: this.conn.worldId,
      dimension: bot.game.dimension,
      createdAt: Date.now(),
    };
    return [
      `PREVIEW ${this.#pending.id}. Nothing has been placed yet, because ${reasons.join(' and ')}.`,
      ...this.#describe(bot, plan, method, survey),
      `Show this to the user. To build it, call confirm_build with preview_id "${this.#pending.id}".`,
    ].join('\n');
  }

  async confirm(id: string, wait: WaitOptions): Promise<string> {
    const { bot, view } = this.open();
    const p = this.#pending;
    if (!p || p.id !== id) {
      throw new ToolError(`There is no preview "${id}".`, p ? `the latest preview is "${p.id}".` : 'call the build tool again to get a new preview.');
    }
    if (Date.now() - p.createdAt > PREVIEW_LIFETIME_MS || p.worldId !== this.conn.worldId || p.dimension !== bot.game.dimension) {
      this.#pending = undefined;
      throw new ToolError(`Preview "${id}" is too old or belongs to another world.`, 'call the build tool again to get a new preview.');
    }
    view.requireUsable(p.plan.bounds);
    const method = this.#chooseMethod(bot, p.plan.count, p.method);
    const text = await this.#build(p.plan, method, wait);
    if (this.#pending === p) this.#pending = undefined;
    return text;
  }

  async undo(includeChanged: boolean, wanted: Method, wait: WaitOptions): Promise<string> {
    const { bot, view, blocks } = this.open();
    const { worldId } = this.conn;
    let record = await this.undoStore.latest(worldId);
    // Left-overs of a finished undo are only wanted when asked for. Otherwise move on to the build before it.
    if (record?.leftOver && !includeChanged) {
      await this.undoStore.remove(worldId, record.id);
      record = await this.undoStore.latest(worldId);
    }
    if (!record) throw new ToolError('There is no build to undo in this world.', 'only builds made with these tools can be undone, up to the last 20.');
    if (record.dimension !== bot.game.dimension) {
      throw new ToolError(`The last build ("${record.title}") is in ${record.dimension}, but the character is in ${bot.game.dimension}.`, 'go to that dimension first.');
    }
    const target = record;
    const { steps, count, skipped } = this.#undoSteps(view, blocks, target, includeChanged);
    const method = this.#chooseMethod(bot, count, wanted);
    return this.actions.start(
      {
        title: `undoing "${target.title}"`,
        timeoutMs: this.#timeLimit(method, steps, count),
        // If this is stopped halfway, the record is still there and undo can simply be repeated.
        run: async (ctx) => {
          const { problems, failed } = count > 0 ? await this.#place(bot, view, blocks, steps, method, ctx) : { problems: [], failed: 0 };
          const leftOver = skipped + failed;
          if (leftOver > 0) await this.undoStore.update(worldId, { ...target, leftOver: true });
          else await this.undoStore.remove(worldId, target.id);
          const earlier = (await this.undoStore.count(worldId)) - (leftOver > 0 ? 1 : 0);
          return [
            `Undid "${target.title}": ${n(count - failed)} blocks restored.`,
            ...problems,
            skipped > 0 ? `Left ${n(skipped)} blocks alone because someone changed them after the build.` : '',
            leftOver > 0 ? 'To restore those too, call undo_last_build with include_changed true before undoing anything else.' : '',
            target.lost.length > 0 ? `Could not restore: ${target.lost.join('; ')}.` : '',
            `${earlier} earlier build${earlier === 1 ? '' : 's'} can still be undone.`,
          ]
            .filter(Boolean)
            .join('\n');
        },
      },
      wait,
    );
  }

  #chooseMethod(bot: Bot, count: number, wanted: Method): Way {
    const canCommand = this.conn.canUseBuildCommands;
    if (wanted === 'commands' && !canCommand) {
      throw new ToolError('This character may not use /fill and /setblock here.', 'open the world to LAN with Allow Commands on, or use method "hand".');
    }
    const method = wanted === 'xqc' ? 'xqc' : wanted === 'hand' || !canCommand ? 'hand' : 'commands';
    if (method === 'xqc') requireCrewAllowed(this.conn);
    if (method !== 'commands' && bot.game.gameMode !== 'creative') {
      throw new ToolError(
        `Building by hand needs creative mode, and the character is in ${bot.game.gameMode}.`,
        `ask the player to run /gamemode creative ${bot.username}, or to allow commands.`,
      );
    }
    const max = { hand: this.limits.maxBlocksByHand, xqc: this.conn.config.crew.maxBlocks, commands: this.limits.maxBlocks }[method];
    if (count > max) {
      throw new ToolError(
        `This is ${n(count)} blocks, and the limit ${{ hand: 'for building by hand', xqc: 'for xQc mode', commands: 'per call' }[method]} is ${n(max)}.`,
        method !== 'commands' ? 'split it into smaller parts, or allow commands so that /fill can be used.' : 'split it into smaller parts.',
      );
    }
    return method;
  }

  #survey(bot: Bot, view: WorldView, blocks: BlockCatalog, plan: Plan): Survey {
    const replaced = new Map<string, number>();
    const data: string[] = [];
    let same = 0;
    for (const { box, block } of plan.steps) {
      for (const p of cellsOf(box)) {
        const state = view.stateAt(p);
        if (state === block.stateId) {
          same++;
          continue;
        }
        const name = blocks.nameOf(state);
        if (isAir(name)) continue;
        replaced.set(name, (replaced.get(name) ?? 0) + 1);
        if (holdsData(name) || name === 'unknown_mod_block') data.push(`${name} at ${formatPos(p)}`);
      }
    }
    const buries = (feet: Pos) =>
      plan.steps.some(({ box, block }) => blocks.isSolid(block.name) && (contains(box, feet) || contains(box, { ...feet, y: feet.y + 1 })));
    const players = Object.values(bot.players)
      .filter((p) => p.username !== bot.username && p.entity && buries(p.entity.position.floored()))
      .map((p) => cleanGameText(p.username, 40));
    return { replaced, data, same, players };
  }

  #describe(bot: Bot, plan: Plan, method: Way, survey: Survey): string[] {
    const size = sizeOf(plan.bounds);
    const { min, max } = plan.bounds;
    const here = bot.entity.position;
    const middle = { x: (min.x + max.x + 1) / 2, z: (min.z + max.z + 1) / 2 };
    const dx = Math.round(middle.x - here.x);
    const dz = Math.round(middle.z - here.z);
    const where = [dz < 0 ? `${-dz} north` : dz > 0 ? `${dz} south` : '', dx < 0 ? `${-dx} west` : dx > 0 ? `${dx} east` : ''].filter(Boolean);
    const placed = new Map<string, number>();
    for (const { box, block } of plan.steps) {
      const s = sizeOf(box);
      placed.set(block.name, (placed.get(block.name) ?? 0) + s.x * s.y * s.z);
    }
    const list = (counts: Map<string, number>, limit: number) => {
      const sorted = [...counts].sort((a, b) => b[1] - a[1]);
      const rest = sorted.length - limit;
      return sorted.slice(0, limit).map(([name, c]) => `${name} x${n(c)}`).join(', ') + (rest > 0 ? ` and ${rest} more types` : '');
    };
    return [
      `Build: ${plan.title}`,
      `Size: ${size.x} wide (x), ${size.y} high (y), ${size.z} deep (z), ${n(plan.count)} blocks`,
      `Location: from ${formatPos(min)} to ${formatPos(max)}, centre ${where.join(' and ') || 'right here'} of the character`,
      `Places: ${list(placed, 10)}`,
      `Replaces: ${survey.replaced.size > 0 ? list(survey.replaced, 8) : 'only air'}${survey.same > 0 ? ` (${n(survey.same)} blocks are already right)` : ''}`,
      survey.data.length > 0 ? `WARNING, undo can't restore the contents of: ${firstFew(survey.data)}` : '',
      survey.players.length > 0 ? `WARNING, standing inside the area: ${survey.players.join(', ')}` : '',
      method === 'commands'
        ? `Method: ${n(splitSteps(plan.steps, DEFAULT_FILL_LIMIT).length)} game commands (/fill and /setblock)`
        : method === 'xqc'
          ? `Method: xQc mode, by hand with up to ${this.conn.config.crew.size} extra characters that join, build and leave again (fewer if the world is full)`
          : 'Method: by hand, about 2 to 5 blocks per second',
    ].filter(Boolean);
  }

  #timeLimit(method: Way, steps: readonly Step[], count: number): number {
    if (method === 'xqc') return 180_000 + count * 500;
    if (method === 'hand') return 60_000 + count * 2_000;
    return 60_000 + splitSteps(steps, DEFAULT_FILL_LIMIT).length * ((this.#pace()?.everyMs ?? 0) + 250);
  }

  #pace(): Pace | undefined {
    const everyMs = this.conn.config.serverCommandMs;
    return this.conn.server.name === LAN || everyMs === 0 ? undefined : { ...SERVER_PACE, everyMs };
  }

  #build(plan: Plan, method: Way, wait: WaitOptions): Promise<string> {
    const { bot, view, blocks } = this.open();
    return this.actions.start(
      {
        title: `building ${plan.title}`,
        timeoutMs: this.#timeLimit(method, plan.steps, plan.count),
        run: async (ctx) => {
          if (method !== 'xqc') await this.#stepOutOf(bot, plan, ctx); // That crew flies off by itself.
          view.requireUsable(plan.bounds); // Walking may have unloaded a part.
          const lost = await this.#remember(bot, view, blocks, plan);
          const { problems, failed } = await this.#place(bot, view, blocks, plan.steps, method, ctx);
          return [
            `Built ${plan.title}: ${failed > 0 ? `${n(plan.count - failed)} of ` : ''}${n(plan.count)} block${plan.count === 1 ? '' : 's'} from ${formatPos(plan.bounds.min)} to ${formatPos(plan.bounds.max)}, ${{ hand: 'by hand', xqc: 'in xQc mode', commands: 'with commands' }[method]}.`,
            ...problems,
            `undo_last_build can revert it${lost.length > 0 ? `, except for ${lost.join('; ')}` : ''}.`,
          ].join('\n');
        },
      },
      wait,
    );
  }

  /** Saves the area to disk. If that fails nothing is built, because it couldn't be undone. */
  async #remember(bot: Bot, view: WorldView, blocks: BlockCatalog, plan: Plan): Promise<string[]> {
    const grid = new Grid<number>(plan.bounds);
    const data: string[] = [];
    let unknown = 0;
    for (const { box } of plan.steps) {
      for (const p of cellsOf(box)) {
        const state = view.stateAt(p);
        const name = blocks.nameOf(state);
        if (name === 'unknown_mod_block') {
          unknown++;
          continue;
        }
        grid.set(p, state);
        if (holdsData(name)) data.push(`${name} at ${formatPos(p)}`);
      }
    }
    const lost = [
      data.length > 0 ? `the contents, text or patterns of ${firstFew(data)}` : '',
      unknown > 0 ? `${n(unknown)} blocks from mods` : '',
    ].filter(Boolean);
    try {
      await this.undoStore.save(this.conn.worldId, {
        dimension: bot.game.dimension,
        title: plan.title,
        before: saveBoxes(grid.toBoxes().map(({ box, value }) => ({ box, block: blocks.fromStateId(value)!.command }))),
        after: saveBoxes(plan.steps.map(({ box, block }) => ({ box, block: block.command }))),
        lost,
      });
    } catch (err) {
      throw new ToolError(`Nothing was built, because the undo information could not be saved (${errorMessage(err)}).`, 'free some disk space or set MC_STATE_DIR to a writable folder.');
    }
    return lost;
  }

  async #place(bot: Bot, view: WorldView, blocks: BlockCatalog, steps: readonly Step[], method: Way, ctx: ActionContext): Promise<{ problems: string[]; failed: number }> {
    const ordered = inBuildOrder(steps, blocks);
    const problems: string[] = [];
    let failures = 0;
    if (method === 'commands') {
      await runCommands(bot, view, ordered, ctx, this.#pace());
    } else {
      const crew = method === 'xqc' ? await buildWithCrew(this.conn, ordered, ctx) : undefined;
      const { failed } = crew ?? (await buildByHand(bot, view, blocks, ordered, ctx));
      if (crew) {
        problems.push(
          `${crew.builders} builder${crew.builders === 1 ? '' : 's'} did it in ${round(crew.seconds)} s, ${n(Math.round(crew.changed / crew.seconds))} blocks per second.` +
            (crew.shortage ? ` No more could join: ${crew.shortage}.` : ''),
        );
      }
      failures = failed.length;
      const why = [...new Set(failed.map((f) => f.why))].slice(0, 3).join('; ');
      if (failed.length > 0) problems.push(`${n(failed.length)} blocks could not be changed by hand (${why}): ${firstFew(failed.map((f) => f.at))}.`);
    }
    // Block updates arrive a moment after the commands are confirmed.
    let check = this.#compare(view, blocks, steps);
    for (let i = 0; i < 20 && check.wrong.length > failures && method !== 'hand'; i++) {
      await sleep(100, undefined, { signal: ctx.signal });
      check = this.#compare(view, blocks, steps);
    }
    if (check.wrong.length > 0 && failures === 0) {
      problems.push(`${n(check.wrong.length)} blocks are not as planned, for example ${firstFew(check.wrong)}. Falling, flowing or unsupported blocks can cause this.`);
    }
    if (check.turned > 0 && method !== 'commands') {
      problems.push(`${n(check.turned)} blocks have a different direction or shape than asked, which can't be controlled by hand.`);
    }
    return { problems, failed: failures };
  }

  #compare(view: WorldView, blocks: BlockCatalog, steps: readonly Step[]): { wrong: string[]; turned: number } {
    const wrong: string[] = [];
    let turned = 0;
    for (const { box, block } of steps) {
      for (const p of cellsOf(box)) {
        const state = view.stateAt(p);
        if (state === block.stateId) continue;
        const name = blocks.nameOf(state);
        if (sameKind(name, block.name)) turned += name === block.name ? 1 : 0;
        else wrong.push(`${name} instead of ${block.name} at ${formatPos(p)}`);
      }
    }
    return { wrong, turned };
  }

  #undoSteps(view: WorldView, blocks: BlockCatalog, record: UndoRecord, includeChanged: boolean): { steps: Step[]; count: number; skipped: number } {
    const all = [...record.before, ...record.after].flatMap((g) => g.boxes.map(fromCorners));
    const bounds = all.reduce((acc, b) => boxOf(min3(acc.min, b.min), max3(acc.max, b.max)), all[0]!);
    view.requireUsable(bounds);
    const built = new Grid<string>(bounds);
    for (const { block, boxes } of record.after) {
      const { name } = blocks.parse(block);
      for (const corners of boxes) for (const p of cellsOf(fromCorners(corners))) built.set(p, name);
    }
    const grid = new Grid<BlockState>(bounds);
    let skipped = 0;
    for (const { block, boxes } of record.before) {
      const state = blocks.parse(block);
      for (const corners of boxes) {
        for (const p of cellsOf(fromCorners(corners))) {
          const now = view.stateAt(p);
          if (now === state.stateId) continue;
          const name = blocks.nameOf(now);
          const ours = sameKind(name, built.get(p) ?? '') || isAir(name) || isFluid(name);
          if (ours || includeChanged) grid.set(p, state);
          else skipped++;
        }
      }
    }
    return { steps: toSteps(grid), count: grid.size, skipped };
  }

  /** The character must not end up inside its own walls. */
  async #stepOutOf(bot: Bot, plan: Plan, ctx: ActionContext): Promise<void> {
    const feet = bot.entity.position.floored();
    const { min, max } = plan.bounds;
    if (!contains({ min: { ...min, y: min.y - 1 }, max }, feet)) return;
    const exits = [
      { x: min.x - 3, z: feet.z },
      { x: max.x + 3, z: feet.z },
      { x: feet.x, z: min.z - 3 },
      { x: feet.x, z: max.z + 3 },
    ].sort((a, b) => Math.hypot(a.x - feet.x, a.z - feet.z) - Math.hypot(b.x - feet.x, b.z - feet.z));
    for (const exit of exits) {
      try {
        await walkTo(bot, { ...exit, range: 1 }, { signal: ctx.signal, progress: () => {} });
        return;
      } catch {
        ctx.signal.throwIfAborted();
      }
    }
    throw new ToolError('The character is standing in the build area and found no way out.', `use go_to to leave the area from ${formatPos(min)} to ${formatPos(max)}, then build again.`);
  }
}

function firstFew(items: readonly string[], count = 4): string {
  const rest = items.length - count;
  return items.slice(0, count).join(', ') + (rest > 0 ? ` and ${n(rest)} more` : '');
}
const min3 = (a: Pos, b: Pos): Pos => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) });
const max3 = (a: Pos, b: Pos): Pos => ({ x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) });
