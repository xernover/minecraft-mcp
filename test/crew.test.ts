import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkList } from '../src/build/crew.js';
import { cellsOf, boxOf } from '../src/build/geometry.js';
import { planFill, planStructure, type FillShape } from '../src/build/plan.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';
import { createGame, type Game } from '../src/server.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

setLogLevel('error');
const at = (x: number, y: number, z: number) => ({ x, y, z });
const wait = { waitMs: 40_000 };
let dir: string;
let server: MockGame;
let game: Game;

async function start(opts: Parameters<typeof startMockGame>[0] = {}, env: Record<string, string> = {}) {
  server = await startMockGame(opts);
  game = createGame(loadConfig({ MC_HOST: '127.0.0.1', MC_STATE_DIR: dir, MC_CONFIRM_ABOVE: '100000', ...env }));
  await game.conn.connect({ port: server.port });
}
function fill(a: ReturnType<typeof at>, b: ReturnType<typeof at>, block: string, shape: FillShape = 'solid', w = wait) {
  const { blocks } = game.builder.open();
  return game.builder.submit(planFill('test', boxOf(a, b), blocks.parse(block), shape, blocks.parse('air')), 'xqc', w);
}
const count = (a: ReturnType<typeof at>, b: ReturnType<typeof at>, name: string) =>
  [...cellsOf(boxOf(a, b))].filter((p) => server.blockAt(p.x, p.y, p.z).startsWith(`minecraft:${name}`)).length;
const settle = () => new Promise((r) => setTimeout(r, 300));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'minecraft-mcp-crew-'));
});
afterEach(async () => {
  game?.conn.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('work list', () => {
  it('hands each tile to one builder, low ones first, and moves on when a phase is stuck', async () => {
    await start();
    const { blocks } = game.builder.open();
    const list = new WorkList(planFill('t', boxOf(at(0, 60, 0), at(3, 65, 7)), blocks.parse('stone'), 'solid', blocks.parse('air')).steps, blocks);
    const a = list.take(at(0, 60, 0))!;
    const b = list.take(at(0, 60, 0))!;
    expect([a.top, b.top, list.take(at(0, 60, 0))]).toEqual([63, 63, undefined]); // One builder per column.
    expect(a.middle.z).toBeLessThan(b.middle.z);
    list.giveBack(a, false);
    expect(list.take(at(0, 60, 0))).not.toBe(a); // It rests first.
    for (const cell of [...b.cells]) list.finish(b, cell);
    list.giveBack(b, true);
    expect([list.done, list.total, list.finished]).toEqual([48, 192, false]);
  });
});

describe('xQc mode', () => {
  it('sends in 30 builders, who build it right, leave, and can undo it', async () => {
    await start();
    const text = await fill(at(1, 64, 1), at(14, 73, 14), 'bricks', 'walls');
    expect(text).toMatch(/Built test: 520 blocks.*in xQc mode/);
    expect(text).not.toMatch(/could not|not as planned/);
    expect(count(at(1, 64, 1), at(14, 73, 14), 'bricks')).toBe(520);
    expect(server.joins.filter((n) => n.startsWith('ClaudeBuilder')).length).toBeGreaterThan(8);
    expect(new Set(server.joins).size).toBe(server.joins.length);
    expect(server.commands).toEqual([]);
    await settle();
    expect(server.online()).toBe(1);
    expect(await game.builder.undo(false, 'xqc', wait)).toMatch(/520 blocks restored/);
    expect(count(at(0, 64, 0), at(15, 75, 15), 'air')).toBe(16 * 16 * 12 - 1); // The gold block was there before.
  }, 60_000);

  it('keeps 30 builders out of each other\'s way in a large solid build', async () => {
    await start({ chunks: 3 });
    const text = await fill(at(4, 64, 4), at(43, 67, 43), 'stone');
    expect(text).not.toMatch(/could not|not as planned/);
    expect(count(at(4, 64, 4), at(43, 67, 43), 'stone')).toBe(6400);
  }, 60_000);

  it('makes do with the free places', async () => {
    await start({ maxPlayers: 4 });
    const text = await fill(at(1, 64, 1), at(14, 65, 14), 'stone');
    expect(text).toMatch(/4 builders did it.*No more could join: a LAN world holds 8 players/);
    expect(count(at(1, 64, 1), at(14, 65, 14), 'stone')).toBe(392);
  }, 60_000);

  it('replaces blocks and hangs torches last', async () => {
    await start();
    const { blocks } = game.builder.open();
    const part = (a: ReturnType<typeof at>, b: ReturnType<typeof at>, block: string) => ({ from: a, to: b, block: blocks.parse(block) });
    const plan = planStructure('hut', at(2, 63, 2), [part(at(0, 0, 0), at(6, 0, 6), 'oak_planks'), part(at(0, 1, 0), at(6, 3, 0), 'cobblestone'), part(at(3, 1, 1), at(3, 1, 1), 'torch')], 5000);
    expect(await game.builder.submit(plan, 'xqc', wait)).not.toMatch(/could not|not as planned/);
    expect(count(at(2, 63, 2), at(8, 63, 8), 'oak_planks')).toBe(49);
    expect(server.blockAt(5, 64, 3)).toBe('minecraft:torch');
  }, 60_000);

  it('stops at once and everyone leaves', async () => {
    await start();
    expect(await fill(at(1, 64, 1), at(14, 75, 14), 'stone', 'solid', { waitMs: 1_200 })).toContain('continues in the background');
    const stopped = await game.actions.stop('stopped on request');
    expect(stopped?.state).toBe('stopped');
    await settle();
    expect(server.online()).toBe(1);
    const placed = count(at(1, 64, 1), at(14, 75, 14), 'stone');
    await settle();
    expect(count(at(1, 64, 1), at(14, 75, 14), 'stone')).toBe(placed);
  }, 60_000);

  it('builds alone when new players cannot build, and reports what is impossible', async () => {
    await start({ gameMode: (name) => (name === 'Claude' ? 'creative' : 'survival') });
    const text = await fill(at(2, 80, 2), at(8, 80, 8), 'stone');
    expect(text).toMatch(/0 of 49 blocks/);
    expect(text).toMatch(/49 blocks could not be changed by hand \(nothing next to it/);
    expect(text).toMatch(/1 builder did it.*new players join in survival/);
  }, 60_000);

  it('only goes to other servers when the settings allow it', async () => {
    server = await startMockGame();
    const env = { MC_STATE_DIR: dir, MC_SERVERS: `smp=127.0.0.1:${server.port}` };
    game = createGame(loadConfig(env));
    await game.conn.connect({ server: 'smp' });
    await expect(fill(at(1, 64, 1), at(3, 64, 3), 'stone')).rejects.toThrow(/not allowed on the server "smp"[\s\S]*MC_XQC_SERVERS/);
    expect(loadConfig({ ...env, MC_XQC_SERVERS: 'SMP' }).crew.servers).toEqual(['smp']);
    expect(() => loadConfig({ ...env, MC_XQC_SERVERS: 'other' })).toThrow(/not a name in MC_SERVERS/);
  });
});
