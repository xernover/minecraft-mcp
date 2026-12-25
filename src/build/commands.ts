/** Builds with /fill and /setblock. These two are the only commands this server ever sends for building. */
import type { Bot } from 'mineflayer';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ActionContext } from '../actions.js';
import { ToolError } from '../errors.js';
import { log } from '../log.js';
import { cleanGameText } from '../text.js';
import { splitBox, volumeOf, type Pos } from './geometry.js';
import type { Step } from './plan.js';
import type { WorldView } from './world.js';

/** The game's default for the max_block_modifications game rule. Lowered if the game says so. */
export const DEFAULT_FILL_LIMIT = 32_768;
const WINDOW = 10;
const REPLY_TIMEOUT_MS = 10_000;

/**
 * Servers kick players who aren't full operators for "spam" once they send about ten
 * commands faster than one per second. LAN worlds are the player's own, so they aren't paced.
 */
export const SERVER_PACE = { burst: 6, everyMs: 1_200 };
export type Pace = typeof SERVER_PACE;

/** Lets a few commands through at once, then one per interval. Kept per session, so builds in a row share it. */
class Pacer {
  #tokens: number;
  #last = Date.now();
  constructor(readonly pace: Pace) {
    this.#tokens = pace.burst;
  }
  async next(signal: AbortSignal): Promise<void> {
    const now = Date.now();
    this.#tokens = Math.min(this.pace.burst, this.#tokens + (now - this.#last) / this.pace.everyMs) - 1;
    this.#last = now;
    if (this.#tokens < 0) await sleep(-this.#tokens * this.pace.everyMs, undefined, { signal });
  }
}
const pacers = new WeakMap<Bot, Pacer>();

export function commandFor({ box, block }: Step): string {
  const at = (p: Pos) => {
    if (![p.x, p.y, p.z].every(Number.isSafeInteger)) throw new Error('Coordinates must be whole numbers');
    return `${p.x} ${p.y} ${p.z}`;
  };
  return volumeOf(box) === 1 ? `/setblock ${at(box.min)} ${block.command}` : `/fill ${at(box.min)} ${at(box.max)} ${block.command}`;
}

export function splitSteps(steps: readonly Step[], limit: number): Step[] {
  return steps.flatMap((s) => splitBox(s.box, limit).map((box) => ({ box, block: s.block })));
}

export type Reply = { kind: 'ok' } | { kind: 'too-big'; max: number } | { kind: 'error'; key: string; text: string };

/** Reads the game's answer to one of our commands, or undefined for any other message. */
export function readReply(message: { json?: unknown; toString(): string }): Reply | undefined {
  const raw = JSON.stringify(message.json ?? '');
  // What other operators do is announced as "chat.type.admin". It isn't an answer to us.
  if (raw.includes('chat.type.admin')) return undefined;
  // Only a translation key counts. A player can type the same words, but only as plain text.
  const key = /"translate":"((?:commands\.(?:fill|setblock|help)|argument|command|permissions)\.[\w.]+)"/.exec(raw)?.[1];
  if (!key) return undefined;
  const text = cleanGameText(message.toString(), 200);
  if (key === 'commands.fill.toobig') return { kind: 'too-big', max: Number(/\d+/.exec(text.replaceAll(/[,.](?=\d{3})/g, ''))?.[0]) };
  if (/^commands\.(fill|setblock)\.(success|failed)$/.test(key)) return { kind: 'ok' }; // "failed" means nothing had to change.
  return { kind: 'error', key, text };
}

export async function runCommands(bot: Bot, view: WorldView, steps: readonly Step[], ctx: ActionContext, pace?: Pace): Promise<number> {
  let pacer = pace && pacers.get(bot);
  if (pace && !pacer) pacers.set(bot, (pacer = new Pacer(pace)));
  const total = steps.reduce((n, s) => n + volumeOf(s.box), 0);
  let limit = DEFAULT_FILL_LIMIT;
  let queue = splitSteps(steps, limit);
  let done = 0;
  let sent = 0;
  // The send_command_feedback game rule can turn answers off. Then the world itself is the confirmation.
  let feedback: boolean | undefined;

  const replies: Reply[] = [];
  const onMessage = (message: { json?: unknown; toString(): string }, position: string) => {
    const reply = position === 'chat' ? undefined : readReply(message);
    if (reply) replies.push(reply);
  };
  bot.on('message', onMessage as never);
  try {
    while (queue.length > 0) {
      ctx.signal.throwIfAborted();
      const batch = queue.slice(0, WINDOW);
      queue = queue.slice(WINDOW);
      replies.length = 0;
      for (const step of batch) {
        await pacer?.next(ctx.signal);
        bot.chat(commandFor(step));
      }
      sent += batch.length;

      const deadline = Date.now() + REPLY_TIMEOUT_MS;
      let visibleSince: number | undefined;
      while (replies.length < batch.length) {
        await sleep(20, undefined, { signal: ctx.signal });
        if (replies.length > 0) feedback = true;
        if (feedback !== true && batch.every((s) => looksDone(view, s))) {
          visibleSince ??= Date.now();
          if (feedback === false || Date.now() - visibleSince > 400) {
            if (feedback === undefined) log.info('No command feedback; checking the world instead');
            feedback = false;
            break;
          }
        }
        if (Date.now() > deadline) {
          throw new ToolError('The game stopped confirming build commands.', 'check that the game is not paused or lagging, then look at the area with inspect_region. undo_last_build reverts what was placed.');
        }
      }
      const problem = replies.find((r) => r.kind === 'error');
      if (problem?.kind === 'error') throw commandError(problem.key, problem.text);
      const tooBig = replies.find((r) => r.kind === 'too-big');
      if (tooBig?.kind === 'too-big') {
        if (!(tooBig.max >= 1 && tooBig.max < limit)) throw commandError('commands.fill.toobig', 'the size limit could not be read');
        limit = tooBig.max;
        log.info(`The game allows ${limit} blocks per command; splitting further`);
        queue = splitSteps([...batch, ...queue], limit);
        continue;
      }
      done += batch.reduce((n, s) => n + volumeOf(s.box), 0);
      ctx.progress(done, total, `${done.toLocaleString('en')} of ${total.toLocaleString('en')} blocks sent`);
    }
  } finally {
    bot.removeListener('message', onMessage as never);
  }
  return sent;
}

function looksDone(view: WorldView, { box, block }: Step): boolean {
  return view.stateAt(box.min) === block.stateId && view.stateAt(box.max) === block.stateId;
}

function commandError(key: string, text: string): ToolError {
  if (key.startsWith('argument.pos')) {
    return new ToolError(`The game says part of the area is not loaded or is outside the world: "${text}".`, 'use go_to to get closer, then build again.');
  }
  if (/^(command\.unknown|commands\.help|permissions)/.test(key)) {
    return new ToolError('The game refused the build command. Cheats seem to be off for this character.', 'ask the player to open the world to LAN with Allow Commands on, or build with method "hand".');
  }
  return new ToolError(`The game rejected a build command: "${text}".`, 'check the block name and coordinates. undo_last_build reverts what was already placed.');
}
