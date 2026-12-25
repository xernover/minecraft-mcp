/**
 * All logging goes to stderr. stdout carries the MCP protocol, and a single
 * stray line there breaks the connection, so console.* is redirected too:
 * Mineflayer and its dependencies call console.log in a few places.
 */
import { format } from 'node:util';

type Level = 'debug' | 'info' | 'warn' | 'error';
const rank: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

let threshold: number = rank.info;

export function setLogLevel(level: Level): void {
  threshold = rank[level];
}

function write(level: Level, args: unknown[]): void {
  if (rank[level] < threshold) return;
  process.stderr.write(`${new Date().toISOString()} [${level}] ${format(...args)}\n`);
}

export const log = {
  debug: (...args: unknown[]) => write('debug', args),
  info: (...args: unknown[]) => write('info', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args),
};

export function redirectConsoleToStderr(): void {
  console.log = (...args: unknown[]) => log.debug(...args);
  console.info = (...args: unknown[]) => log.info(...args);
  console.debug = (...args: unknown[]) => log.debug(...args);
  console.warn = (...args: unknown[]) => log.warn(...args);
  console.error = (...args: unknown[]) => log.error(...args);
}
