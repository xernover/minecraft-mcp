import minecraftData from 'minecraft-data';
import { afterEach, describe, expect, it } from 'vitest';
import { Connection } from '../src/bot/connection.js';
import { inspectRegistries, parseRegistrySync } from '../src/bot/fabric.js';
import { statusText } from '../src/bot/status.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';
import { encodeRegistries } from './helpers/registry-encoder.js';

setLogLevel('error');
const V = '26.1.2';
const vanilla = minecraftData(V).blocksArray.sort((a, b) => a.id - b.id).map((b) => b.name);
const count = vanilla.length;

describe('registry list', () => {
  it('decodes runs, gaps and several namespaces', () => {
    const ids = parseRegistrySync(encodeRegistries({ block: { minecraft: { 0: ['air', 'stone'], 5: ['dirt'] }, mymod: { 9: ['x', 'y'] } } }));
    expect(Object.fromEntries(ids.get('minecraft:block')!)).toEqual({
      'minecraft:air': 0, 'minecraft:stone': 1, 'minecraft:dirt': 5, 'mymod:x': 9, 'mymod:y': 10,
    });
  });
  it('rejects damaged data', () => {
    const good = encodeRegistries({ block: { minecraft: { 0: ['air'] } } });
    expect(() => parseRegistrySync(good.subarray(0, -2))).toThrow();
    expect(() => parseRegistrySync(Buffer.concat([good, Buffer.from([1])]))).toThrow(/Unexpected data/);
  });
  it('separates block mods from harmless ones', () => {
    const list = parseRegistrySync(encodeRegistries({ block: { minecraft: { 0: vanilla }, bricks: { [count]: ['x'] } }, mob_effect: { maps: { 40: ['hidden'] } } }));
    expect(inspectRegistries(list, V)).toEqual({ blockMods: ['bricks'], itemMods: [], otherMods: ['maps'] });
  });
  it('refuses a world where a mod renumbered normal blocks', () => {
    const list = parseRegistrySync(encodeRegistries({ block: { bad: { 0: ['x'] }, minecraft: { 1: vanilla } } }));
    expect(() => inspectRegistries(list, V)).toThrow(/renumbered minecraft:/);
  });
});

describe('joining a Fabric world', () => {
  let game: MockGame | undefined;
  let conn: Connection | undefined;
  afterEach(async () => {
    conn?.close();
    await game?.close();
  });
  it('completes the handshake and spawns', async () => {
    game = await startMockGame({ fabricRegistry: encodeRegistries({ block: { minecraft: { 0: vanilla } }, mob_effect: { maps: { 40: ['hidden'] } } }) });
    conn = new Connection(loadConfig({ MC_HOST: '127.0.0.1' }));
    await conn.connect({ port: game.port });
    expect(statusText(conn)).toContain('Mods: present, but they add no blocks or items');
  });
  it('explains why it left a renumbered world', async () => {
    game = await startMockGame({ fabricRegistry: encodeRegistries({ block: { minecraft: { 1: vanilla } } }) });
    conn = new Connection(loadConfig({ MC_HOST: '127.0.0.1' }));
    await expect(conn.connect({ port: game.port })).rejects.toThrow(/renumbered/);
  });
});
