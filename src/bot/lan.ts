/**
 * Finds worlds opened to LAN on this computer. On Linux it first looks at the
 * ports Java is listening on; otherwise it waits for the game's broadcast.
 *
 * The game multicasts
 * "[MOTD]name[/MOTD][AD]port[/AD]" to 224.0.2.60:4445 about every 1.5 s,
 * and picks a new random port each time the world is opened.
 */
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { cleanGameText } from '../text.js';
import { log } from '../log.js';
import { javaListeningPorts } from './local-ports.js';
import { pingGame } from './ping.js';

const GROUP = '224.0.2.60';
const PORT = 4445;

export interface LanWorld {
  name: string;
  port: number;
}

export function parseLanAnnouncement(message: string): LanWorld | undefined {
  const ad = /\[AD\]([^[]*)\[\/AD\]/.exec(message)?.[1];
  // Some versions announce "address:port"; only the port is used.
  const port = Number(ad?.split(':').pop());
  if (!ad || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const name = /\[MOTD\](.*?)\[\/MOTD\]/s.exec(message)?.[1] ?? '';
  return { name: cleanGameText(name, 60), port };
}

function ipv4Addresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((i) => i.family === 'IPv4')
    .map((i) => i.address);
}

export async function discoverLocalLanWorlds(timeoutMs: number, signal?: AbortSignal): Promise<LanWorld[]> {
  const candidates = await Promise.all(
    (await javaListeningPorts()).map(async (port): Promise<LanWorld[]> => {
      try {
        return [{ name: (await pingGame('localhost', port, 1_500)).title, port }];
      } catch {
        return []; // Some other Java program.
      }
    }),
  );
  const worlds = candidates.flat();
  return worlds.length > 0 ? worlds : listenForBroadcast(timeoutMs, signal);
}

/** Announcements from other machines are ignored. */
export function listenForBroadcast(timeoutMs: number, signal?: AbortSignal): Promise<LanWorld[]> {
  return new Promise((resolve) => {
    const own = new Set(ipv4Addresses());
    const found = new Map<number, LanWorld>();
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    let settle: NodeJS.Timeout | undefined;

    const finish = () => {
      clearTimeout(deadline);
      clearTimeout(settle);
      signal?.removeEventListener('abort', finish);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      resolve([...found.values()]);
    };
    const deadline = setTimeout(finish, timeoutMs);
    signal?.addEventListener('abort', finish, { once: true });

    socket.on('error', (err) => {
      log.warn('LAN discovery failed:', err.message);
      finish();
    });
    socket.on('message', (data, from) => {
      if (!own.has(from.address)) return;
      const world = parseLanAnnouncement(data.toString('utf8'));
      if (!world) return;
      found.set(world.port, world);
      // Wait one more broadcast interval in case two worlds are open.
      settle ??= setTimeout(finish, 1600);
    });
    socket.bind(PORT, () => {
      for (const address of own) {
        try {
          socket.addMembership(GROUP, address);
        } catch (err) {
          log.debug(`No multicast on ${address}:`, (err as Error).message);
        }
      }
    });
  });
}
