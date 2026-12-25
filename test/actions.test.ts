import { setTimeout as sleep } from 'node:timers/promises';
import { beforeEach, describe, expect, it } from 'vitest';
import { ActionManager, describeAction, type ActionContext } from '../src/actions.js';
import { setLogLevel } from '../src/log.js';

setLogLevel('error');
const untilStopped = (ctx: ActionContext) => sleep(60_000, 'never', { signal: ctx.signal });
let actions: ActionManager;
beforeEach(() => {
  actions = new ActionManager();
});

describe('ActionManager', () => {
  it('returns the result of a quick action', async () => {
    expect(await actions.start({ title: 'x', timeoutMs: 1000, run: async () => 'ok' }, { waitMs: 500 })).toBe('ok');
    expect(actions.current).toBeUndefined();
  });

  it('moves slow actions to the background, where they can be stopped', async () => {
    const text = await actions.start(
      { title: 'walking', timeoutMs: 5000, run: (ctx) => (ctx.progress(1, 4, 'step 1'), untilStopped(ctx)) },
      { waitMs: 20 },
    );
    expect(text).toMatch(/walking: running .*step 1[\s\S]*stop_action/);
    const stopped = await actions.stop('stopped on request');
    expect(describeAction(stopped!)).toMatch(/stopped[\s\S]*It got to: step 1/);
    expect(await actions.stop('again')).toBeUndefined();
  });

  it('refuses a second action, but replaces one that yields', async () => {
    await actions.start({ title: 'building', timeoutMs: 5000, run: untilStopped }, { waitMs: 5 });
    await expect(actions.start({ title: 'x', timeoutMs: 1, run: async () => '' }, { waitMs: 5 })).rejects.toThrow(/busy: building/);
    await actions.stop('done');
    await actions.start({ title: 'following', timeoutMs: 5000, yields: true, run: untilStopped }, { waitMs: 5 });
    expect(await actions.start({ title: 'x', timeoutMs: 1000, run: async () => 'ran' }, { waitMs: 500 })).toBe('ran');
  });

  it('times out with advice', async () => {
    await expect(actions.start({ title: 'walking', timeoutMs: 20, run: untilStopped }, { waitMs: 500 })).rejects.toThrow(/Timed out[\s\S]*Try next/);
  });

  it('obeys cancellation only while the request is waiting', async () => {
    const early = new AbortController();
    setTimeout(() => early.abort(), 20);
    await actions.start({ title: 'a', timeoutMs: 5000, run: untilStopped }, { waitMs: 500, signal: early.signal });
    expect(actions.latest?.state).toBe('stopped');
    const late = new AbortController();
    await actions.start({ title: 'b', timeoutMs: 5000, run: untilStopped }, { waitMs: 5, signal: late.signal });
    late.abort();
    await sleep(20);
    expect(actions.current?.title).toBe('b');
    await actions.stop('end');
  });

  it('reports failures and keeps working afterwards', async () => {
    await expect(
      actions.start({ title: 'x', timeoutMs: 100, run: async () => Promise.reject(new Error('boom')) }, { waitMs: 500 }),
    ).rejects.toThrow(/boom/);
    expect(await actions.start({ title: 'y', timeoutMs: 100, run: async () => 'fine' }, { waitMs: 500 })).toBe('fine');
  });
});
