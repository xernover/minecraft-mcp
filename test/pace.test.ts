import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { runCommands } from '../src/build/commands.js';

const steps = Array.from({ length: 12 }, (_, x) => {
  const p = { x, y: 0, z: 0 };
  return { box: { min: p, max: p }, block: { command: 'stone', stateId: 1 } };
});
const ctx = () => ({ signal: new AbortController().signal, progress: () => {} });

function fakeBot() {
  const times: number[] = [];
  const bot = Object.assign(new EventEmitter(), {
    chat: () => {
      times.push(Date.now());
      const message = { json: { translate: 'commands.setblock.success' }, toString: () => 'Changed the block' };
      setImmediate(() => bot.emit('message', message, 'system'));
    },
  });
  return { bot, times };
}

describe('pacing commands', () => {
  it('allows a burst, then keeps to the interval, also across builds', async () => {
    const { bot, times } = fakeBot();
    const pace = { burst: 4, everyMs: 50 };
    await runCommands(bot as never, {} as never, steps as never, ctx() as never, pace);
    await runCommands(bot as never, {} as never, steps as never, ctx() as never, pace);
    expect(times).toHaveLength(24);
    expect(times[3]! - times[0]!).toBeLessThan(40);
    expect(times[23]! - times[0]!).toBeGreaterThanOrEqual(19 * 50);
  });

  it('does not slow down without a pace', async () => {
    const { bot, times } = fakeBot();
    await runCommands(bot as never, {} as never, steps as never, ctx() as never);
    expect(times[11]! - times[0]!).toBeLessThan(200);
  });
});
