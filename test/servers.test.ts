import { afterEach, describe, expect, it, vi } from 'vitest';
import { joinAdvice } from '../src/bot/connection.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';
import { createGame, type Game } from '../src/server.js';
import { walkTo } from '../src/bot/movement.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

setLogLevel('error');
let server: MockGame | undefined;
let game: Game | undefined;
afterEach(async () => {
  game?.conn.close();
  await server?.close();
  game = server = undefined;
});

describe('server list', () => {
  it('reads names, ports and passwords', () => {
    const { servers } = loadConfig({ MC_SERVERS: 'Friends=play.example.com, my-smp=10.0.0.5:25570,v6=[::1]:7', MC_PASSWORD_MY_SMP: 's3cret' });
    expect(servers.slice(1)).toEqual([
      { name: 'friends', host: 'play.example.com', port: undefined, password: undefined },
      { name: 'my-smp', host: '10.0.0.5', port: 25570, password: 's3cret' },
      { name: 'v6', host: '::1', port: 7, password: undefined },
    ]);
  });
  it.each(['nohost', 'a=b c', 'a=host:99999', 'lan=evil.example.com', 'a=x,a=y'])('rejects %j', (MC_SERVERS) => {
    expect(() => loadConfig({ MC_SERVERS })).toThrow(/Invalid configuration/);
  });
  it('rejects a password that could carry another command', () => {
    expect(() => loadConfig({ MC_SERVERS: 'a=x', MC_PASSWORD_A: 'x\n/op me' })).toThrow(/without spaces/);
  });
});

describe('joining a listed server', () => {
  it('joins by name and answers the login prompts once each', async () => {
    server = await startMockGame({ cheats: false });
    game = createGame(loadConfig({ MC_SERVERS: `smp=127.0.0.1:${server.port}`, MC_PASSWORD_SMP: 'pw1' }));
    await game.conn.connect({ server: 'SMP' });
    expect(game.conn.server.name).toBe('smp');
    server.say('Please register using /register <password> <password>');
    server.say('Please register using /register <password> <password>');
    await vi.waitFor(() => expect(server!.commands).toEqual(['register pw1 pw1']), 3000);
    await vi.waitFor(() => expect(game!.chat.read(10).length).toBe(2));
    expect(JSON.stringify(game.chat.read(10))).not.toContain('pw1');
  });
  it('refuses names and addresses that are not in the settings', async () => {
    game = createGame(loadConfig({ MC_SERVERS: 'smp=127.0.0.1:1' }));
    await expect(game.conn.connect({ server: 'evil.example.com' })).rejects.toThrow(/Available: lan, smp/);
    await expect(game.conn.connect({ server: 'smp', port: 5 })).rejects.toThrow(/comes from the settings/);
  });
  it('explains servers that need a paid account', () => {
    expect(joinAdvice('multiplayer.disconnect.unverified_username', 'Claude', false)).toContain('offline mode');
  });
});

describe('walking', () => {
  const ctx = () => ({ signal: new AbortController().signal, progress: () => {} });
  it('arrives, and says so when there is no route', async () => {
    server = await startMockGame();
    game = createGame(loadConfig({ MC_HOST: '127.0.0.1' }));
    await game.conn.connect({ port: server.port });
    const bot = game.conn.requireBot();
    expect(await walkTo(bot, { x: 3, y: 64, z: 3, range: 0 }, ctx())).toContain('Arrived');
    expect(bot.entity.position.floored()).toMatchObject({ x: 3, y: 64, z: 3 });
    await expect(walkTo(bot, { x: 3, y: 90, z: 3, range: 1 }, ctx())).rejects.toThrow(/No walkable route/);
  }, 20_000);
  it('ends the current action when the connection drops', async () => {
    server = await startMockGame();
    game = createGame(loadConfig({ MC_HOST: '127.0.0.1' }));
    await game.conn.connect({ port: server.port });
    const run = (a: { signal: AbortSignal }) => new Promise<string>((_, no) => a.signal.addEventListener('abort', () => no(a.signal.reason)));
    await game.actions.start({ title: 'x', timeoutMs: 9000, run }, { waitMs: 5 });
    server.dropAll();
    await vi.waitFor(() => expect(game!.actions.latest?.outcome).toContain('disconnected'), 3000);
  });
});
