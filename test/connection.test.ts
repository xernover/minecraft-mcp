import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection, joinAdvice } from '../src/bot/connection.js';
import { statusText, surroundingsText } from '../src/bot/status.js';
import { loadConfig } from '../src/config.js';
import { setLogLevel } from '../src/log.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

setLogLevel('error');
const config = loadConfig({ MC_HOST: '127.0.0.1' });
let game: MockGame | undefined;
let conn: Connection | undefined;

afterEach(async () => {
  conn?.close();
  await game?.close();
  conn = game = undefined;
});

describe('Connection', () => {
  it('joins, reports status and sees the world', async () => {
    game = await startMockGame();
    conn = new Connection(config);
    await conn.connect({ port: game.port });
    const status = statusText(conn);
    expect(status).toContain('Connection: online as Claude, Minecraft 26.1.2');
    expect(status).toContain('Game mode: creative');
    expect(status).toContain('Standing on: grass_block');
    expect(status).toContain('(/fill, /setblock): available');
    const around = surroundingsText(conn.requireBot(), 4, 16);
    expect(around).toContain('gold_block: 1, nearest at 10 64 8');
    expect(await conn.connect()).toEqual({ alreadyConnected: true });
    expect(game.joins).toEqual(['Claude']);
  });

  it('reports when cheats are off', async () => {
    game = await startMockGame({ cheats: false });
    conn = new Connection(config);
    await conn.connect({ port: game.port });
    expect(statusText(conn)).toContain('cheats are off');
  });

  it('finds the port through LAN discovery', async () => {
    game = await startMockGame();
    const { port } = game;
    conn = new Connection(config, { discover: async () => [{ name: 'Test', port }] });
    await conn.connect();
    expect(statusText(conn)).toContain('world "Test"');
  });

  it('reconnects after a dropped connection', async () => {
    game = await startMockGame();
    conn = new Connection(config, { backoffMs: [50, 50, 50] });
    await conn.connect({ port: game.port });
    game.dropAll();
    await vi.waitFor(() => expect(conn!.state).toBe('reconnecting'), 3000);
    expect(() => conn!.requireBot()).toThrow(/reconnecting/);
    await vi.waitFor(() => expect(conn!.state).toBe('online'), 5000);
    expect(game.joins).toHaveLength(2);
  });

  it('stays out after a deliberate kick', async () => {
    game = await startMockGame();
    conn = new Connection(config, { backoffMs: [50] });
    await conn.connect({ port: game.port });
    game.kickAll('multiplayer.disconnect.kicked');
    await vi.waitFor(() => expect(conn!.state).toBe('disconnected'), 3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(game.joins).toHaveLength(1);
    expect(statusText(conn)).toContain('call connect');
  });

  it('gives up cleanly when the world is gone, and can join again later', async () => {
    game = await startMockGame();
    conn = new Connection(config, { backoffMs: [30, 30] });
    await conn.connect({ port: game.port });
    await game.close();
    await vi.waitFor(() => expect(conn!.state).toBe('disconnected'), 8000);
    expect(conn.lastDisconnect).toContain('gave up after 2');
    game = await startMockGame();
    await conn.connect({ port: game.port });
    expect(conn.state).toBe('online');
  }, 15_000);

  it('explains a closed port and an empty LAN', async () => {
    conn = new Connection(config, { discover: async () => [] });
    await expect(conn.connect({ port: 1 })).rejects.toThrow(/Nothing answered.*[\s\S]*Try next/);
    await expect(conn.connect()).rejects.toThrow(/Open to LAN/);
    expect(conn.state).toBe('disconnected');
  });
});

describe('joinAdvice', () => {
  it('explains a mod that insists on verified accounts', () => {
    expect(joinAdvice('multiplayer.disconnect.unverified_username', 'Claude')).toContain('Essential');
  });
  it('suggests another name when it is taken', () => {
    expect(joinAdvice('multiplayer.disconnect.name_taken', 'Claude')).toContain('MC_USERNAME');
  });
});
