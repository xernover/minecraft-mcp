import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BlockState } from '../src/build/blocks.js';
import { commandFor, readReply } from '../src/build/commands.js';
import { boxOf } from '../src/build/geometry.js';
import { itemFor } from '../src/build/hand.js';
import { describeRegion } from '../src/build/inspect.js';
import { onlyWhere, planFill, planStructure, type FillShape } from '../src/build/plan.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';
import { createGame, type Game } from '../src/server.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

setLogLevel('error');
const at = (x: number, y: number, z: number) => ({ x, y, z });
const wait = { waitMs: 15_000 };
let dir: string;
let server: MockGame;
let game: Game;

async function start(opts: Parameters<typeof startMockGame>[0] = {}, env: Record<string, string> = {}) {
  server = await startMockGame(opts);
  game = createGame(loadConfig({ MC_HOST: '127.0.0.1', MC_STATE_DIR: dir, ...env }));
  await game.conn.connect({ port: server.port });
}
/** Plans and submits a fill in one go. */
function fill(a: ReturnType<typeof at>, b: ReturnType<typeof at>, block: string, shape: FillShape = 'solid', only?: string[]) {
  const { blocks, view } = game.builder.open();
  let plan = planFill('test', boxOf(a, b), blocks.parse(block), shape, blocks.parse('air'));
  if (only) plan = onlyWhere(plan, view, blocks, new Set(only));
  return game.builder.submit(plan, 'auto', wait);
}
/** Everything that isn't air, by position. */
const snapshot = () => {
  const cells: Record<string, string> = {};
  for (let y = 60; y < 90; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const block = server.blockAt(x, y, z);
        if (block !== 'minecraft:air') cells[`${x} ${y} ${z}`] = block;
      }
    }
  }
  return cells;
};
/** Lets a change made on the server reach the character. */
const arrive = () => new Promise((r) => setTimeout(r, 100));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'minecraft-mcp-test-'));
});
afterEach(async () => {
  game?.conn.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('breaking by hand', () => {
  const clear = () => {
    const { blocks } = game.builder.open();
    const air = blocks.parse('air');
    return game.builder.submit(planFill('clearing', boxOf(at(9, 64, 5), at(10, 65, 6)), air, 'solid', air), 'hand', wait);
  };
  const bricks = async () => {
    for (const x of [9, 10]) for (const y of [64, 65]) for (const z of [5, 6]) server.change(x, y, z, 'bricks');
    await arrive();
  };

  it('is only done once the game has removed the blocks', async () => {
    await start();
    await bricks();
    expect(await clear()).toMatch(/Built clearing: 8 blocks/);
    game.conn.close(); // Leaving right away must not bring anything back.
    expect(Object.values(snapshot()).filter((b) => b.includes('bricks'))).toEqual([]);
  });

  it('says so when the game does not remove them', async () => {
    await start({ refuseDigging: true });
    await bricks();
    expect(await clear()).toMatch(/0 of 8 blocks[\s\S]*8 blocks could not be changed by hand \(the game did not remove it/);
  });
});

describe('building with commands', () => {
  it('builds a small fill at once and undoes it exactly', async () => {
    await start();
    server.change(4, 64, 4, 'oak_stairs[facing=west,half=top]');
    await arrive();
    const before = snapshot();
    const text = await fill(at(3, 63, 3), at(5, 65, 5), 'stone');
    expect(text).toMatch(/Built test: 27 blocks[\s\S]*undo_last_build/);
    expect(server.commands).toEqual(['fill 3 63 3 5 65 5 minecraft:stone']);
    expect(await game.builder.undo(false, 'auto', wait)).toMatch(/27 blocks restored/);
    expect(snapshot()).toEqual(before);
    await expect(game.builder.undo(false, 'auto', wait)).rejects.toThrow(/no build to undo/);
  });

  it('previews large builds and places them only after confirmation', async () => {
    await start();
    const preview = await fill(at(0, 70, 0), at(15, 72, 15), 'glass');
    expect(preview).toMatch(/PREVIEW p1\. Nothing has been placed/);
    expect(preview).toContain('16 wide (x), 3 high (y), 16 deep (z), 768 blocks');
    expect(preview).toContain('from 0 70 0 to 15 72 15');
    expect(server.commands).toEqual([]);
    await expect(game.builder.confirm('p9', wait)).rejects.toThrow(/latest preview is "p1"/);
    expect(await game.builder.confirm('p1', wait)).toContain('Built test');
    expect(server.blockAt(15, 72, 15)).toBe('minecraft:glass');
    await expect(game.builder.confirm('p1', wait)).rejects.toThrow(/no preview/);
  });

  it('asks first when contents would be lost, and says what undo cannot restore', async () => {
    await start();
    server.change(2, 64, 2, 'chest');
    await arrive();
    const preview = await fill(at(2, 64, 2), at(3, 64, 2), 'stone');
    expect(preview).toMatch(/PREVIEW[\s\S]*WARNING, undo can't restore the contents of: chest at 2 64 2/);
    expect(await game.builder.confirm('p1', wait)).toContain('except for the contents, text or patterns of chest at 2 64 2');
    expect(await game.builder.undo(false, 'auto', wait)).toContain('Could not restore: the contents');
    expect(server.blockAt(2, 64, 2)).toContain('chest');
  });

  it('splits further when the game has a lower limit', async () => {
    await start({ fillLimit: 50 });
    await fill(at(0, 70, 0), at(9, 73, 9), 'stone');
    const fills = server.commands.slice(1);
    expect(fills.length).toBeGreaterThanOrEqual(8);
    expect(server.blockAt(9, 73, 9)).toBe('minecraft:stone');
    expect(server.blockAt(0, 70, 0)).toBe('minecraft:stone');
  });

  it('works when command feedback is turned off', async () => {
    await start({ feedback: false });
    expect(await fill(at(1, 70, 1), at(2, 71, 2), 'stone')).toContain('Built test: 8 blocks');
  });

  it('leaves later changes by others alone unless told otherwise', async () => {
    await start();
    await fill(at(0, 70, 0), at(3, 70, 0), 'stone');
    await fill(at(0, 75, 0), at(0, 75, 0), 'dirt');
    server.change(0, 75, 0, 'gold_block');
    await arrive();
    const text = await game.builder.undo(false, 'auto', wait);
    expect(text).toMatch(/Left 1 blocks alone[\s\S]*1 earlier build can still be undone/);
    expect(server.blockAt(0, 75, 0)).toBe('minecraft:gold_block');
    expect(await game.builder.undo(true, 'auto', wait)).toContain('1 blocks restored');
    expect(server.blockAt(0, 75, 0)).toBe('minecraft:air');
    expect(await game.builder.undo(false, 'auto', wait)).toContain('4 blocks restored');
  });

  it('does not let an unwanted leftover block earlier undos', async () => {
    await start();
    await fill(at(0, 70, 0), at(3, 70, 0), 'stone');
    await fill(at(0, 75, 0), at(0, 75, 0), 'dirt');
    server.change(0, 75, 0, 'gold_block');
    await arrive();
    await game.builder.undo(false, 'auto', wait);
    expect(await game.builder.undo(false, 'auto', wait)).toContain('4 blocks restored');
    expect(server.blockAt(0, 75, 0)).toBe('minecraft:gold_block');
  });

  it('can undo after a restart, but only in the same world', async () => {
    await start({ seed: 1 });
    await fill(at(0, 70, 0), at(3, 70, 0), 'stone');
    game.conn.close();
    game = createGame(loadConfig({ MC_HOST: '127.0.0.1', MC_STATE_DIR: dir }));
    const first = server;
    server = await startMockGame({ seed: 2 });
    await game.conn.connect({ port: server.port });
    await expect(game.builder.undo(false, 'auto', wait)).rejects.toThrow(/no build to undo/);
    await game.conn.connect({ port: first.port });
    expect(await game.builder.undo(false, 'auto', wait)).toContain('4 blocks restored');
    expect(first.blockAt(3, 70, 0)).toBe('minecraft:air');
    await first.close();
  });

  it('can be stopped halfway and then undone', async () => {
    await start({}, { MC_CONFIRM_ABOVE: '100000' });
    const before = snapshot();
    const { blocks } = game.builder.open();
    const parts = Array.from({ length: 1500 }, (_, i) => {
      const p = at(i % 16, 70 + Math.floor(i / 256) * 2, Math.floor(i / 16) % 16);
      return { from: p, to: p, block: blocks.parse((p.x + p.z) % 2 ? 'stone' : 'dirt') };
    });
    const run = game.builder.submit(planStructure('checkers', at(0, 0, 0), parts, 5000), 'auto', { waitMs: 60 });
    expect(await run).toContain('continues in the background');
    const stopped = await game.actions.stop('stopped on request');
    expect(stopped?.outcome).toMatch(/Stopped while building checkers.*blocks sent/);
    expect(server.commands.length).toBeLessThan(1500);
    await new Promise((r) => setTimeout(r, 200));
    await game.builder.undo(false, 'auto', wait);
    expect(snapshot()).toEqual(before);
  }, 20_000);

  it('moves out of the way instead of walling itself in', async () => {
    await start();
    await fill(at(7, 64, 7), at(10, 66, 10), 'stone', 'hollow');
    const p = game.conn.requireBot().entity.position;
    expect(p.x < 7 || p.x > 11 || p.z < 7 || p.z > 11).toBe(true);
  });

  it('refuses what it cannot do, with a way forward', async () => {
    await start({}, { MC_MAX_BLOCKS: '1000' });
    await expect(fill(at(0, 64, 0), at(15, 70, 15), 'stone')).rejects.toThrow(/limit per call is 1,000/);
    await expect(fill(at(0, 400, 0), at(1, 400, 1), 'stone')).rejects.toThrow(/outside this world/);
    await expect(fill(at(100, 64, 0), at(101, 64, 1), 'stone')).rejects.toThrow(/go_to/);
    await expect(async () => fill(at(0, 64, 0), at(1, 64, 1), 'stone', 'solid', ['diamond_ore'])).rejects.toThrow(/nothing to place/);
  });
});

describe('plans', () => {
  it('lets later parts win and merges equal blocks', async () => {
    await start();
    const { blocks } = game.builder.open();
    const part = (a: number[], b: number[], block: string) => ({ from: at(a[0]!, a[1]!, a[2]!), to: at(b[0]!, b[1]!, b[2]!), block: blocks.parse(block) });
    const plan = planStructure('wall', at(100, 64, 100), [part([0, 0, 0], [4, 2, 0], 'stone'), part([2, 0, 0], [2, 1, 0], 'air'), part([0, 2, 0], [4, 2, 0], 'stone')], 100);
    expect(plan.count).toBe(15);
    expect(plan.steps.filter((s) => s.block.name === 'air')).toEqual([{ box: boxOf(at(102, 64, 100), at(102, 65, 100)), block: blocks.parse('air') }]);
    expect(plan.steps.length).toBeLessThanOrEqual(4);
    expect(() => planStructure('x', at(0, 0, 0), [part([0, 0, 0], [9, 9, 9], 'stone')], 100)).toThrow(/limit is 100/);
  });
  it('changes only the chosen blocks', async () => {
    await start();
    await fill(at(0, 62, 0), at(3, 64, 0), 'gold_block', 'solid', ['air']);
    expect(server.blockAt(0, 64, 0)).toBe('minecraft:gold_block');
    expect(server.blockAt(0, 63, 0)).toContain('grass_block');
  });
});

describe('commands and replies', () => {
  const stone: BlockState = { name: 'stone', stateId: 1, command: 'minecraft:stone' };
  it('writes setblock for one block and fill for more', () => {
    expect(commandFor({ box: boxOf(at(1, 2, -3), at(1, 2, -3)), block: stone })).toBe('/setblock 1 2 -3 minecraft:stone');
    expect(commandFor({ box: boxOf(at(1, 2, 3), at(0, 0, 0)), block: stone })).toBe('/fill 0 0 0 1 2 3 minecraft:stone');
    expect(() => commandFor({ box: boxOf(at(0.5, 0, 0), at(1, 0, 0)), block: stone })).toThrow(/whole numbers/);
  });
  const msg = (json: unknown, text = '') => ({ json, toString: () => text });
  it('reads answers and ignores other messages', () => {
    expect(readReply(msg({ translate: 'commands.fill.success' }))).toEqual({ kind: 'ok' });
    expect(readReply(msg({ extra: [{ translate: 'commands.fill.toobig' }] }, 'Too many blocks (maximum 32768, specified 40000)'))).toEqual({ kind: 'too-big', max: 32768 });
    expect(readReply(msg({ translate: 'argument.pos.unloaded' }, 'That position is not loaded'))).toMatchObject({ kind: 'error' });
    expect(readReply(msg({ translate: 'chat.type.admin', with: ['Bob', { translate: 'commands.fill.success' }] }))).toBeUndefined();
  });
  it('is not fooled by a player typing the words', () => {
    for (const text of ['commands.fill.success', '"translate":"commands.fill.success"', 'argument.pos.unloaded']) {
      expect(readReply(msg({ translate: 'chat.type.text', with: ['Eve', { text }] }, text))).toBeUndefined();
    }
  });
  it('knows which item places a block', () => {
    expect(['wall_torch', 'oak_wall_sign', 'redstone_wall_torch', 'redstone_wire', 'player_wall_head', 'stone'].map(itemFor)).toEqual([
      'torch', 'oak_sign', 'redstone_torch', 'redstone', 'player_head', 'stone',
    ]);
  });
});

describe('describeRegion', () => {
  it('draws layers and joins equal ones', () => {
    const text = describeRegion(boxOf(at(0, 0, 0), at(2, 3, 1)), (p) => (p.y === 0 ? 'stone' : p.y < 3 && p.x === 0 ? 'oak_log' : 'air'));
    expect(text).toContain('A stone x6, B oak_log x4');
    expect(text).toContain('y=0:\nAAA\nAAA\ny=1 to 2:\nB..\nB..\ny=3: all air');
  });
});
