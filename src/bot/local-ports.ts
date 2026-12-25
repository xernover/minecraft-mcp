/**
 * Lists the TCP ports a local Java process is listening on, from /proc.
 * This finds the game even when a firewall blocks its LAN broadcast.
 * Linux only; other systems return nothing and use the broadcast.
 */
import { readFile, readdir, readlink } from 'node:fs/promises';

/** Maps socket inode to port for every listening socket in a /proc/net/tcp table. */
export function parseListeners(table: string): Map<string, number> {
  const LISTEN = '0A';
  const result = new Map<string, number>();
  for (const line of table.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    const port = parseInt(f[1]?.split(':').pop() ?? '', 16);
    if (f[3] === LISTEN && f[9] && port > 0) result.set(f[9], port);
  }
  return result;
}

export async function listeningPortsOf(pid: number | string): Promise<number[]> {
  const listeners = new Map<string, number>();
  for (const file of ['tcp', 'tcp6']) {
    const table = await readFile(`/proc/${pid}/net/${file}`, 'utf8').catch(() => '');
    for (const [inode, port] of parseListeners(table)) listeners.set(inode, port);
  }
  const ports = new Set<number>();
  for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
    const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
    const port = listeners.get(/^socket:\[(\d+)\]$/.exec(target)?.[1] ?? '');
    if (port) ports.add(port);
  }
  return [...ports];
}

export async function javaListeningPorts(): Promise<number[]> {
  if (process.platform !== 'linux') return [];
  const pids = (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name));
  const perProcess = await Promise.all(
    pids.map(async (pid) => {
      const name = (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim();
      return name === 'java' ? listeningPortsOf(pid) : [];
    }),
  );
  return [...new Set(perProcess.flat())];
}
