import minecraftProtocol from 'minecraft-protocol';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanGameText, componentText } from '../text.js';

export interface GameInfo {
  protocol: number;
  versionName: string;
  title: string;
}

/** Asks for the server-list entry. Rejects if nothing there speaks Minecraft. */
export async function pingGame(host: string, port: number, timeoutMs: number): Promise<GameInfo> {
  const reply = (await Promise.race([
    minecraftProtocol.ping({ host, port, closeTimeout: timeoutMs, noPongTimeout: 1_000 } as never),
    sleep(timeoutMs, undefined, { ref: false }).then(() => {
      throw new Error('no answer');
    }),
  ])) as { version?: { protocol?: number; name?: string }; description?: unknown };
  return {
    protocol: Number(reply.version?.protocol),
    versionName: cleanGameText(reply.version?.name ?? 'an unknown version', 40),
    title: cleanGameText(componentText(reply.description), 60),
  };
}
