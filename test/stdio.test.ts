/** Runs the built server as a real MCP client would. Needs `npm run build` first (see pretest). */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, expect, it } from 'vitest';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

let game: MockGame | undefined;
afterEach(async () => {
  await game?.close();
  game = undefined;
});

it('serves the tools over stdio with a clean stdout', async () => {
  game = await startMockGame();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { PATH: process.env.PATH ?? '', MC_HOST: '127.0.0.1', MC_LOG_LEVEL: 'debug' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const protocolErrors: Error[] = [];
  client.onerror = (e) => protocolErrors.push(e);
  await client.connect(transport);
  const text = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, isError: r.isError ?? false };
  };

  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['connect', 'get_status', 'look_around']));

  const early = await text('look_around');
  expect(early.isError).toBe(true);
  expect(early.text).toContain('call connect');

  expect((await text('connect', { port: game.port })).text).toContain('Joined the world.');
  expect((await text('look_around', { block_radius: 3 })).text).toContain('grass_block');
  await client.close();
  expect(protocolErrors).toEqual([]);
}, 30_000);
