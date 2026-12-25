import { afterEach, describe, expect, it } from 'vitest';
import { listeningPortsOf, parseListeners } from '../src/bot/local-ports.js';
import { pingGame } from '../src/bot/ping.js';
import { startMockGame, type MockGame } from './helpers/mock-game.js';

let game: MockGame | undefined;
afterEach(async () => {
  await game?.close();
  game = undefined;
});

describe('finding the game port', () => {
  it('keeps only listening sockets', () => {
    const table = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:D431 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1',
      '   1: 0100007F:D432 0100007F:1234 01 00000000:00000000 00:00000000 00000000  1000        0 222 1',
    ].join('\n');
    expect(parseListeners(table)).toEqual(new Map([['111', 0xd431]]));
  });

  it.runIf(process.platform === 'linux')('sees a port this process opened, and it answers as Minecraft', async () => {
    game = await startMockGame();
    expect(await listeningPortsOf(process.pid)).toContain(game.port);
    expect(await pingGame('127.0.0.1', game.port, 2000)).toMatchObject({ protocol: 775, versionName: '26.1.2' });
  });
});
