import type { Bot } from 'mineflayer';
import pathfinderModule from 'mineflayer-pathfinder';
import { setTimeout as sleep } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import type { ActionContext } from '../actions.js';
import { ToolError } from '../errors.js';
import { cleanGameText, formatPos, round } from '../text.js';

const { Movements, goals } = pathfinderModule;
type Goal = InstanceType<typeof goals.Goal>;

const POLL_MS = 200;
const STUCK_MS = 8_000;
const LOST_PLAYER_MS = 15_000;

/** Walking never changes the world: no digging, no bridging, no pillars. */
function useSafeMovements(bot: Bot): void {
  const moves = new Movements(bot);
  moves.canDig = false;
  moves.allow1by1towers = false;
  moves.scafoldingBlocks = [];
  // Fall damage doesn't apply in creative.
  if (bot.game.gameMode === 'creative') moves.maxDropDown = 64;
  bot.pathfinder.setMovements(moves);
}

/** setGoal(null) rather than pathfinder.stop(), which also cancels the next goal when idle. */
function halt(bot: Bot): void {
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();
}

export interface Destination {
  x: number;
  y?: number | undefined;
  z: number;
  range: number;
}

export async function walkTo(bot: Bot, dest: Destination, ctx: ActionContext): Promise<string> {
  const { x, y, z, range } = dest;
  const goal: Goal = y === undefined ? new goals.GoalNearXZ(x, z, range) : new goals.GoalNear(x, y, z, range);
  const target = (from: Vec3) => new Vec3(x + 0.5, y ?? from.y, z + 0.5);
  const distance = () => bot.entity.position.distanceTo(target(bot.entity.position));
  // GoalNear measures from block to block, so allow for standing off-centre.
  const arrived = () => distance() <= range + 1;
  const start = distance();
  if (arrived()) return `Already there, at ${formatPos(bot.entity.position)}.`;

  useSafeMovements(bot);
  let failure: Error | undefined;
  let finished = false;
  const walking = bot.pathfinder.goto(goal).then(
    () => (finished = true),
    (err: Error) => {
      failure = err;
    },
  );
  let best = start;
  let lastMoved = Date.now();
  let lastPos = bot.entity.position.clone();
  try {
    while (!finished && !failure) {
      ctx.signal.throwIfAborted();
      await Promise.race([walking, sleep(POLL_MS, undefined, { signal: ctx.signal })]);
      const here = bot.entity.position;
      if (here.distanceTo(lastPos) > 0.5) {
        lastPos = here.clone();
        lastMoved = Date.now();
      }
      if (distance() < best - 1) {
        best = distance();
        ctx.progress(round(start - best), round(start), `${round(best)} blocks to go, at ${formatPos(here)}`);
      }
      if (Date.now() - lastMoved > STUCK_MS) {
        throw new ToolError(
          `The character got stuck at ${formatPos(here)}, ${round(distance())} blocks from the target.`,
          'use look_around to see what is in the way, then go to a point beside it or clear the way.',
        );
      }
    }
  } finally {
    halt(bot);
  }
  // goto also resolves when it finds no route at all, so check where we ended up.
  if (!arrived()) {
    throw new ToolError(
      `No walkable route to ${x} ${y ?? '(any height)'} ${z}. The character is at ${formatPos(bot.entity.position)}, ${round(distance())} blocks away.`,
      'pick a spot on solid ground nearby, raise the range, or leave out y. Walking never digs or places blocks.',
    );
  }
  return `Arrived at ${formatPos(bot.entity.position)}.`;
}

/** Finds a player by name, or the only other player when no name is given. */
export function findPlayer(bot: Bot, name?: string): string {
  const others = Object.keys(bot.players).filter((n) => n !== bot.username);
  const list = others.map((n) => JSON.stringify(cleanGameText(n, 40))).join(', ') || 'nobody else';
  if (name === undefined) {
    if (others.length === 1) return others[0]!;
    throw new ToolError(`Which player? Online: ${list}.`, 'pass one of these names, once somebody is in the world.');
  }
  const match = others.find((n) => n.toLowerCase() === name.toLowerCase());
  if (!match) throw new ToolError(`No player named ${JSON.stringify(name)} is in the world. Online: ${list}.`, 'use one of these names.');
  return match;
}

export async function follow(bot: Bot, player: string, distance: number, ctx: ActionContext): Promise<string> {
  useSafeMovements(bot);
  const shown = cleanGameText(player, 40);
  let followed: unknown;
  let lastSeen = Date.now();
  try {
    for (;;) {
      ctx.signal.throwIfAborted();
      const entity = bot.players[player]?.entity;
      if (entity?.isValid) {
        lastSeen = Date.now();
        // The game gives a player a new entity each time they come back into view.
        if (entity !== followed) {
          followed = entity;
          bot.pathfinder.setGoal(new goals.GoalFollow(entity, distance), true);
        }
        const gap = round(entity.position.distanceTo(bot.entity.position));
        ctx.progress(0, 0, `${gap} blocks from ${shown}, at ${formatPos(bot.entity.position)}`);
      } else {
        if (followed) halt(bot);
        followed = undefined;
        if (!bot.players[player]) throw new ToolError(`${shown} left the world.`, 'follow someone else, or wait for them to return.');
        if (Date.now() - lastSeen > LOST_PLAYER_MS) {
          throw new ToolError(
            `Lost sight of ${shown}. The character is at ${formatPos(bot.entity.position)}.`,
            'ask where they are and use go_to to get within about 60 blocks, then follow again.',
          );
        }
      }
      await sleep(500, undefined, { signal: ctx.signal });
    }
  } finally {
    halt(bot);
  }
}

export async function jump(bot: Bot, times: number, ctx: ActionContext): Promise<string> {
  const waitFor = async (condition: () => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    while (!condition() && Date.now() < deadline) await sleep(25, undefined, { signal: ctx.signal });
    return condition();
  };
  let done = 0;
  try {
    for (; done < times; done++) {
      await waitFor(() => bot.entity.onGround, 3_000);
      bot.setControlState('jump', true);
      const left = await waitFor(() => !bot.entity.onGround, 1_000);
      bot.setControlState('jump', false);
      if (!left) throw new ToolError('The character could not jump here.', 'check with look_around for a block right above it or water around it.');
      await waitFor(() => bot.entity.onGround, 3_000);
      ctx.progress(done + 1, times, `${done + 1} of ${times} jumps`);
    }
  } finally {
    bot.setControlState('jump', false);
  }
  return `Jumped ${done} time${done === 1 ? '' : 's'}.`;
}
