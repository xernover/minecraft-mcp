import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod/v4';

/** Settings come only from environment variables, never from tool calls. */
const schema = z.object({
  MC_HOST: z.string().min(1).default('localhost'),
  MC_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  MC_SERVERS: z.string().default(''),
  MC_USERNAME: z
    .string()
    .regex(/^[A-Za-z0-9_]{3,16}$/, 'must be 3-16 letters, digits or underscores')
    .default('Claude'),
  MC_CONNECT_TIMEOUT_SECONDS: z.coerce.number().positive().max(300).default(30),
  MC_MAX_BLOCKS: z.coerce.number().int().min(1).max(500_000).default(100_000),
  MC_MAX_BLOCKS_BY_HAND: z.coerce.number().int().min(1).max(10_000).default(1_000),
  MC_XQC_BUILDERS: z.coerce.number().int().min(1).max(50).default(30),
  MC_XQC_SERVERS: z.string().default(''),
  MC_XQC_MAX_BLOCKS: z.coerce.number().int().min(1).max(50_000).default(10_000),
  MC_SERVER_COMMAND_MS: z.coerce.number().int().min(0).max(10_000).default(1_200),
  MC_CONFIRM_ABOVE: z.coerce.number().int().min(0).default(500),
  MC_STATE_DIR: z.string().optional(),
  MC_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

/** The entry for a world opened to LAN. Always present, and the default. */
export const LAN = 'lan';

export interface ServerEntry {
  name: string;
  host: string;
  /** Unset for LAN means: find it. Unset for other servers means the standard port, 25565. */
  port: number | undefined;
  /** For servers that ask players to /login or /register. Never shown or logged. */
  password: string | undefined;
}

export interface Config {
  servers: ServerEntry[];
  username: string;
  connectTimeoutMs: number;
  /** Time between build commands on servers other than LAN. 0 means no waiting. */
  serverCommandMs: number;
  build: { maxBlocks: number; maxBlocksByHand: number; confirmAbove: number };
  /** xQc mode: how many extra characters, on which servers besides LAN, and for how many blocks. */
  crew: { size: number; servers: string[]; maxBlocks: number };
  /** Where undo information is kept. */
  stateDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset, since MCP client configs often leave blanks.
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const c = parsed.data;
  const others = c.MC_SERVERS.split(',').map((s) => s.trim()).filter(Boolean).map((s) => parseServer(s, present));
  const names = [LAN, ...others.map((s) => s.name)];
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated) throw new Error(`Invalid configuration: MC_SERVERS uses the name "${repeated}" twice ("${LAN}" is reserved)`);
  const crewServers = c.MC_XQC_SERVERS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = crewServers.find((n) => !names.includes(n));
  if (unknown) throw new Error(`Invalid configuration: MC_XQC_SERVERS has "${unknown}", which is not a name in MC_SERVERS`);
  return {
    servers: [{ name: LAN, host: c.MC_HOST, port: c.MC_PORT, password: undefined }, ...others],
    username: c.MC_USERNAME,
    build: { maxBlocks: c.MC_MAX_BLOCKS, maxBlocksByHand: c.MC_MAX_BLOCKS_BY_HAND, confirmAbove: c.MC_CONFIRM_ABOVE },
    crew: { size: c.MC_XQC_BUILDERS, servers: crewServers, maxBlocks: c.MC_XQC_MAX_BLOCKS },
    stateDir: c.MC_STATE_DIR ?? defaultStateDir(present),
    connectTimeoutMs: c.MC_CONNECT_TIMEOUT_SECONDS * 1000,
    serverCommandMs: c.MC_SERVER_COMMAND_MS,
    logLevel: c.MC_LOG_LEVEL,
  };
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'minecraft-mcp');
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'minecraft-mcp');
}

/** Reads "name=host" or "name=host:port". The password comes from MC_PASSWORD_<NAME>. */
function parseServer(text: string, env: NodeJS.ProcessEnv): ServerEntry {
  const m = /^([a-z0-9_-]{1,30})=(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(text);
  const port = m?.[3] === undefined ? undefined : Number(m[3]);
  if (!m || (port !== undefined && (port < 1 || port > 65535))) {
    throw new Error(`Invalid configuration: MC_SERVERS entry "${text}" should look like name=play.example.com or name=play.example.com:25565`);
  }
  const name = m[1]!.toLowerCase();
  const variable = `MC_PASSWORD_${name.toUpperCase().replaceAll('-', '_')}`;
  const password = env[variable];
  if (password !== undefined && !/^\S{1,64}$/.test(password)) {
    throw new Error(`Invalid configuration: ${variable} must be 1-64 characters without spaces`);
  }
  return { name, host: m[2]!.replace(/^\[|\]$/g, ''), port, password };
}

export function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}
