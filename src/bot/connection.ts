import mineflayer, { type Bot } from 'mineflayer';
import { setTimeout as sleep } from 'node:timers/promises';
import { LAN, isLocalHost, type Config, type ServerEntry } from '../config.js';
import { ToolError, errorMessage } from '../errors.js';
import { log } from '../log.js';
import { cleanGameText, componentText } from '../text.js';
import { answerFabricHandshake, type ModdedContent } from './fabric.js';
import { answerLoginPrompts } from './login.js';
import { discoverLocalLanWorlds, type LanWorld } from './lan.js';
import { pingGame, type GameInfo } from './ping.js';
import { RECOMMENDED_VERSION, resolveVersion } from './version.js';

export type ConnectionState = 'disconnected' | 'connecting' | 'online' | 'reconnecting';

const DEFAULT_PORT = 25565;
const PING_TIMEOUT_MS = 6_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000];

/** Kick reasons where rejoining would fail again or fight with another client. */
const NO_RETRY = /duplicate_login|name_taken|not_whitelisted|banned|disconnect\.kicked|unverified_username|outdated|incompatible/i;

interface Deps {
  discover?: (timeoutMs: number, signal?: AbortSignal) => Promise<LanWorld[]>;
  backoffMs?: number[];
  /** How many chunks to load around the character. The library's default is 12. */
  viewDistance?: number;
  /** Called for every new session, before the character spawns. */
  onBot?: (bot: Bot) => void;
  /** Called when a session ends for any reason. */
  onEnd?: (reason: string) => void;
}

export class Connection {
  state: ConnectionState = 'disconnected';
  /** Why the last session ended, already cleaned for display. */
  lastDisconnect: string | undefined;
  server: ServerEntry;
  port: number | undefined;
  worldName: string | undefined;
  /** Version the game reports. Mineflayer labels every 26.1.x game "26.1". */
  gameVersion: string | undefined;
  /** Tells worlds apart, so undo never mixes them up. */
  worldId = '';
  /** Content added by mods, or undefined in an unmodded world. */
  mods: ModdedContent | undefined;
  /** Root commands the server says this player may use. */
  readonly commands = new Set<string>();

  #bot: Bot | undefined;
  #explicitPort: number | undefined;
  #reconnect: AbortController | undefined;
  #connecting: Promise<void> | undefined;
  #closed = false;
  readonly #discover: NonNullable<Deps['discover']>;
  readonly #backoffMs: number[];
  readonly #viewDistance: number | undefined;
  readonly #onBot: (bot: Bot) => void;
  readonly #onEnd: (reason: string) => void;

  constructor(
    readonly config: Config,
    deps: Deps = {},
  ) {
    this.#discover = deps.discover ?? discoverLocalLanWorlds;
    this.#backoffMs = deps.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.#viewDistance = deps.viewDistance;
    this.#onBot = deps.onBot ?? (() => {});
    this.#onEnd = deps.onEnd ?? (() => {});
    this.server = config.servers[0]!;
  }

  /** The live bot, or an error that says how to get one. */
  requireBot(): Bot {
    if (this.state === 'online' && this.#bot) return this.#bot;
    if (this.state === 'reconnecting') {
      throw new ToolError(
        `The character lost its connection (${this.lastDisconnect ?? 'unknown reason'}) and is reconnecting.`,
        'wait a few seconds and retry. If the world was closed, open it to LAN again and call connect.',
      );
    }
    if (this.state === 'connecting') {
      throw new ToolError('The character is still joining the world.', 'retry in a few seconds.');
    }
    throw new ToolError(
      `The character is not in a world${this.lastDisconnect ? ` (last session ended: ${this.lastDisconnect})` : ''}.`,
      'open the world to LAN in Minecraft, then call connect.',
    );
  }

  get canUseBuildCommands(): boolean {
    return this.commands.has('fill') && this.commands.has('setblock');
  }

  /**
   * Joins the LAN world or a server from the settings. Resolves once the character has
   * spawned. Servers are chosen by name so that no address can come from a tool call.
   */
  async connect(options: { server?: string | undefined; port?: number | undefined } = {}): Promise<{ alreadyConnected: boolean }> {
    const server = this.#lookUp(options.server);
    const { port } = options;
    if (port !== undefined && server.name !== LAN) {
      throw new ToolError(`The port of "${server.name}" comes from the settings.`, 'leave out port, or change MC_SERVERS.');
    }
    if (this.#connecting) await this.#connecting.catch(() => {});
    if (this.state === 'online' && server === this.server && (port === undefined || port === this.port)) {
      return { alreadyConnected: true };
    }
    this.#cancelReconnect();
    this.#dropBot('switching world');
    this.server = server;
    this.#explicitPort = port;
    this.lastDisconnect = undefined;
    this.state = 'connecting';
    try {
      await this.#join();
    } catch (err) {
      this.state = 'disconnected';
      throw err;
    }
    return { alreadyConnected: false };
  }

  #lookUp(name = LAN): ServerEntry {
    const server = this.config.servers.find((s) => s.name === name.toLowerCase());
    if (server) return server;
    const known = this.config.servers.map((s) => s.name).join(', ');
    throw new ToolError(
      `There is no server named ${JSON.stringify(name)} in the settings. Available: ${known}.`,
      'use one of these names. To add a server, the user must edit MC_SERVERS in the MCP settings and restart the client.',
    );
  }

  /** Leaves the world for good. Used on shutdown. */
  close(): void {
    this.#closed = true;
    this.#cancelReconnect();
    this.#dropBot('server shutting down');
    this.state = 'disconnected';
  }

  #cancelReconnect(): void {
    this.#reconnect?.abort();
    this.#reconnect = undefined;
  }

  #dropBot(reason: string): void {
    const bot = this.#bot;
    this.#bot = undefined;
    this.commands.clear();
    if (!bot) return;
    bot.end(reason);
    this.#onEnd(reason);
  }

  #join(signal?: AbortSignal): Promise<void> {
    this.#connecting = this.#doJoin(signal).finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #doJoin(signal?: AbortSignal): Promise<void> {
    const port = await this.#findPort(signal);
    const version = await this.#probe(port);
    signal?.throwIfAborted();
    if (this.#closed) throw new Error('Connection attempt cancelled');
    log.info(`Joining ${this.server.name} at ${this.server.host}:${port} (Minecraft ${version}) as ${this.config.username}`);
    const bot = await this.#spawn(port, version, signal);
    if (this.#closed || signal?.aborted) {
      bot.end('cancelled');
      throw new Error('Connection attempt cancelled');
    }
    this.port = port;
    this.state = 'online';
    this.lastDisconnect = undefined;
    log.info('Spawned in the world');
  }

  async #findPort(signal?: AbortSignal): Promise<number> {
    this.worldName = undefined;
    const fixed = this.#explicitPort ?? this.server.port;
    if (fixed !== undefined) return fixed;
    if (this.server.name !== LAN) return DEFAULT_PORT;
    if (!isLocalHost(this.server.host)) {
      throw new ToolError(
        `No port is set for ${this.server.host}. Automatic discovery only covers this computer.`,
        'pass the port to connect, or set MC_PORT.',
      );
    }
    const worlds = await this.#discover(DISCOVERY_TIMEOUT_MS, signal);
    if (worlds.length === 0) {
      throw new ToolError(
        'No world opened to LAN was found on this computer.',
        'in Minecraft press Esc > Open to LAN > Start LAN World, then call connect again. ' +
          'If it is already open, pass the port number shown in the game chat.',
      );
    }
    if (worlds.length > 1) {
      const list = worlds.map((w) => `"${w.name}" on port ${w.port}`).join(', ');
      throw new ToolError(`More than one LAN world is open: ${list}.`, 'call connect with the port of the one you want.');
    }
    const world = worlds[0]!;
    this.worldName = world.name;
    return world.port;
  }

  /** Asks the game for its version first, so a mismatch gives a clear message instead of a protocol error. */
  async #probe(port: number): Promise<string> {
    const { host, name } = this.server;
    let info: GameInfo;
    try {
      info = await pingGame(host, port, PING_TIMEOUT_MS);
    } catch (err) {
      throw new ToolError(
        `Nothing answered as Minecraft on ${host}:${port} (${errorMessage(err)}).`,
        name === LAN
          ? 'check that the world is still open to LAN. The port changes each time it is opened, so use the newest one or omit it.'
          : 'check that the server is online and that its address in MC_SERVERS is right.',
      );
    }
    const resolved = resolveVersion(info.protocol, info.versionName, name === LAN);
    this.gameVersion = info.versionName;
    return resolved;
  }

  #spawn(port: number, version: string, signal?: AbortSignal): Promise<Bot> {
    return new Promise((resolve, reject) => {
      const bot = mineflayer.createBot({
        host: this.server.host,
        port,
        username: this.config.username,
        auth: 'offline',
        version,
        logErrors: false, // It logs to stdout, which belongs to the MCP protocol.
        hideErrors: true,
        ...(this.#viewDistance !== undefined && { viewDistance: this.#viewDistance }),
      });
      this.#bot = bot;
      this.mods = undefined;
      this.#onBot(bot);
      if (this.server.password) answerLoginPrompts(bot, this.server.password);
      answerFabricHandshake(bot._client, version, (content) => {
        this.mods = content;
      });
      let spawned = false;
      let kickReason: string | undefined;
      let lastError: string | undefined;

      const fail = (err: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (this.#bot === bot) this.#bot = undefined;
        reject(err);
        bot.end('join failed');
      };
      const onAbort = () => fail(new Error('Connection attempt cancelled'));
      const timer = setTimeout(
        () =>
          fail(
            new ToolError(
              `The character did not finish joining within ${this.config.connectTimeoutMs / 1000} s.`,
              'check that the game is not paused or frozen, then call connect again.',
            ),
          ),
        this.config.connectTimeoutMs,
      );
      signal?.addEventListener('abort', onAbort, { once: true });

      bot._client.on('login', (packet: { hashedSeed?: unknown; worldState?: { hashedSeed?: unknown } }) => {
        this.worldId = `${this.server.name}|${String(packet.worldState?.hashedSeed ?? packet.hashedSeed)}`;
      });
      bot._client.on('declare_commands', (packet: unknown) => {
        if (this.#bot !== bot) return;
        this.commands.clear();
        for (const name of rootCommands(packet)) this.commands.add(name);
      });
      bot.on('error', (err) => {
        lastError = errorMessage(err);
        log.warn('Bot error:', lastError);
      });
      bot.on('kicked', (reason) => {
        kickReason = cleanGameText(componentText(reason), 200);
        log.warn('Kicked:', kickReason);
      });
      bot.once('spawn', () => {
        spawned = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        void groundLoaded(bot).then(() => resolve(bot));
      });
      bot.once('end', (reason) => {
        const why = kickReason || lastError || cleanGameText(reason, 200) || 'connection closed';
        if (!spawned) {
          fail(
            new ToolError(
              `The game refused the character: ${JSON.stringify(why)}.`,
              joinAdvice(why, this.config.username, this.server.name === LAN),
            ),
          );
          return;
        }
        if (this.#bot !== bot) return; // We ended this session ourselves.
        this.#bot = undefined;
        this.commands.clear();
        this.lastDisconnect = why;
        log.warn('Disconnected:', why);
        this.#onEnd(`disconnected: ${why}`);
        if (this.#closed || NO_RETRY.test(why)) this.state = 'disconnected';
        else void this.#reconnectLoop();
      });
    });
  }

  async #reconnectLoop(): Promise<void> {
    this.#cancelReconnect();
    const controller = new AbortController();
    this.#reconnect = controller;
    this.state = 'reconnecting';
    const reason = this.lastDisconnect;
    for (const [i, delay] of this.#backoffMs.entries()) {
      try {
        await sleep(delay, undefined, { signal: controller.signal, ref: false });
        log.info(`Reconnect attempt ${i + 1} of ${this.#backoffMs.length}`);
        await this.#join(controller.signal);
        this.#reconnect = undefined;
        return;
      } catch (err) {
        if (controller.signal.aborted) return;
        log.warn(`Reconnect attempt ${i + 1} failed:`, errorMessage(err).split('\n')[0]);
      }
    }
    this.#reconnect = undefined;
    this.state = 'disconnected';
    this.lastDisconnect = `${reason}; gave up after ${this.#backoffMs.length} reconnect attempts`;
  }
}

/** The world around the character arrives shortly after it spawns. */
async function groundLoaded(bot: Bot): Promise<void> {
  for (let i = 0; i < 50 && !bot.blockAt(bot.entity.position, false); i++) await sleep(100);
}

/** What the player can do about a refused join, by the reason the game gave. */
export function joinAdvice(reason: string, username: string, lan = true): string {
  if (/name_taken|duplicate_login/.test(reason)) {
    return `someone named ${username} is already in the world. Set MC_USERNAME to another name.`;
  }
  if (/unverified_username|invalid session|verify username/i.test(reason)) {
    if (!lan) {
      return 'this server only accepts paid Minecraft accounts, which this character does not have. It can only join servers in offline mode ("cracked").';
    }
    return (
      'the game wants a verified Minecraft account, which this character does not have. Plain Minecraft allows it on LAN, ' +
      'but some mods block it. Essential is known to: ask the player to disable it for this profile, restart the game, open the world to LAN again, then call connect.'
    );
  }
  if (/requires Fabric/i.test(reason)) {
    return (
      'a mod in this world adds content that every player must have, and this character has no mods. ' +
      'Ask the player to disable the mods named above for this profile (or use a profile without mods), restart the game, open the world to LAN again, then call connect.'
    );
  }
  if (!lan && /outdated|incompatible|unsupported.*version|only supports minecraft/i.test(reason)) {
    return `this server does not accept Minecraft ${RECOMMENDED_VERSION}. Its owner can allow it with the ViaVersion and ViaBackwards plugins.`;
  }
  if (/whitelist/.test(reason)) return `ask the player to add ${username} to the whitelist, then call connect again.`;
  return 'check the reason above, then call connect again.';
}

/** Reads the names of the top-level commands from a declare_commands packet. */
export function rootCommands(packet: unknown): string[] {
  const { nodes, rootIndex } = packet as {
    nodes: { children: number[]; extraNodeData?: { name?: string } }[];
    rootIndex: number;
  };
  return (nodes[rootIndex]?.children ?? []).flatMap((i) => nodes[i]?.extraNodeData?.name ?? []);
}
