#!/usr/bin/env node
import { redirectConsoleToStderr, log, setLogLevel } from './log.js';

// Before anything else, so no dependency can write to stdout.
redirectConsoleToStderr();

const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
const { loadConfig } = await import('./config.js');
const { createGame, createServer } = await import('./server.js');

try {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const game = createGame(config);

  let stopping = false;
  const shutdown = (why: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`Shutting down: ${why}`);
    game.conn.close();
    // Give the goodbye packet a moment to leave.
    setTimeout(() => process.exit(0), 250);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.stdin.once('end', () => shutdown('client closed the pipe'));
  process.stdin.once('close', () => shutdown('client closed the pipe'));
  // A malformed packet must not take the whole server down.
  process.on('uncaughtException', (err) => log.error('Uncaught exception:', err));
  process.on('unhandledRejection', (err) => log.error('Unhandled rejection:', err));

  serveStdio(() => createServer(game), { onerror: (err) => log.warn('MCP transport:', err.message) });
  log.info(`minecraft-mcp ready. Character: ${config.username}, servers: ${config.servers.map((x) => x.name).join(', ')}`);
} catch (err) {
  log.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
