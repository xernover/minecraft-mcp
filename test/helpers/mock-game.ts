/** A minimal fake 26.1.2 game: one flat chunk, creative mode, and a command list. */
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import mc from 'minecraft-protocol';
import { Vec3 } from 'vec3';
import { BlockCatalog } from '../../src/build/blocks.js';
import { boxOf, cellsOf, volumeOf } from '../../src/build/geometry.js';

const require = createRequire(import.meta.url);
export const VERSION = '26.1.2';

type MockClient = { write(name: string, data: unknown): void; end(reason: string): void; username: string };

export interface MockGame {
  port: number;
  joins: string[];
  /** Placements the game refused. */
  refused: string[];
  online(): number;
  /** Commands players sent, without the slash. */
  commands: string[];
  /** Changes a block the way another player would. */
  change(x: number, y: number, z: number, block: string): void;
  blockAt(x: number, y: number, z: number): string;
  /** Sends a message from the server to everyone. */
  say(text: string): void;
  kickAll(reason: string): void;
  dropAll(): void;
  close(): Promise<void>;
}

export async function startMockGame(opts: { cheats?: boolean; port?: number; version?: string; fabricRegistry?: Buffer; fillLimit?: number; feedback?: boolean; seed?: number; refuseDigging?: boolean; maxPlayers?: number; chunks?: number; gameMode?: (name: string) => string } = {}): Promise<MockGame> {
  const version = opts.version ?? VERSION;
  const registry = require('prismarine-registry')(version);
  const Chunk = require('prismarine-chunk')(registry);
  const side = opts.chunks ?? 1;
  const chunks = Array.from({ length: side * side }, () => new Chunk({ minY: -64, worldHeight: 384 }));
  const inChunk = (p: Vec3) => ({ chunk: p.x < 0 || p.z < 0 || p.x >= side * 16 || p.z >= side * 16 ? undefined : chunks[(p.z >> 4) * side + (p.x >> 4)], at: new Vec3(p.x & 15, p.y, p.z & 15) });
  const world = {
    getBlockStateId: (p: Vec3): number => {
      const c = inChunk(p);
      return c.chunk?.getBlockStateId(c.at) ?? 0;
    },
    setBlockStateId: (p: Vec3, state: number) => {
      const c = inChunk(p);
      c.chunk?.setBlockStateId(c.at, state);
    },
  };
  for (let x = 0; x < side * 16; x++) {
    for (let z = 0; z < side * 16; z++) {
      world.setBlockStateId(new Vec3(x, 63, z), registry.blocksByName.grass_block.defaultState);
      world.setBlockStateId(new Vec3(x, 62, z), registry.blocksByName.dirt.defaultState);
    }
  }
  world.setBlockStateId(new Vec3(10, 64, 8), registry.blocksByName.gold_block.defaultState);

  const server = mc.createServer({ 'online-mode': false, version, port: opts.port ?? 0, host: '127.0.0.1',
    // The library would announce "26.1"; the real game announces its exact version.
    beforePing: (response: { version: { name: string } }) => {
      response.version.name = version;
      return response;
    },
  } as never);
  if (opts.fabricRegistry) requireFabric(server, opts.fabricRegistry);
  const clients = new Set<MockClient>();
  const joins: string[] = [];
  const refused: string[] = [];
  const bodies = new Map<MockClient, Vec3>();
  const commands: string[] = [];

  const blocks = new BlockCatalog({ registry });
  const setBlock = (x: number, y: number, z: number, state: number) => {
    world.setBlockStateId(new Vec3(x, y, z), state);
    for (const c of clients) c.write('block_change', { location: { x, y, z }, type: state });
  };
  const reply = (client: MockClient, translate: string, args: (string | number)[] = []) => {
    if (opts.feedback === false && /success|failed/.test(translate)) return;
    const str = (value: string) => ({ type: 'string', value });
    const content = { translate: str(translate), with: { type: 'list', value: { type: 'string', value: args.map(String) } } };
    client.write('system_chat', { content: { type: 'compound', value: content }, isActionBar: false });
  };
  /** Just enough of /fill and /setblock to test against. */
  const runCommand = (client: MockClient, text: string) => {
    const [name, ...args] = text.split(' ');
    const corners = name === 'fill' ? 6 : name === 'setblock' ? 3 : 0;
    if (corners === 0) return;
    if (opts.cheats === false) return reply(client, 'command.unknown.command');
    const c = args.slice(0, corners).map(Number) as [number, number, number, number, number, number];
    const from = { x: c[0], y: c[1], z: c[2] };
    const box = boxOf(from, corners === 6 ? { x: c[3], y: c[4], z: c[5] } : from);
    const limit = opts.fillLimit ?? 32768;
    if (volumeOf(box) > limit) return reply(client, 'commands.fill.toobig', [limit, volumeOf(box)]);
    const { stateId } = blocks.parse(args.slice(corners).join(' '));
    let changed = 0;
    for (const p of cellsOf(box)) {
      if (world.getBlockStateId(new Vec3(p.x, p.y, p.z)) === stateId) continue;
      setBlock(p.x, p.y, p.z, stateId);
      changed++;
    }
    reply(client, `commands.${name}.${changed > 0 ? 'success' : 'failed'}`, [changed]);
  };

  server.on('playerJoin' as never, ((client: MockClient & { on(e: string, f: () => void): void }) => {
    if (clients.size >= (opts.maxPlayers ?? 100)) return client.end('multiplayer.disconnect.server_full');
    joins.push(client.username);
    clients.add(client);
    client.on('end', () => clients.delete(client));
    (client.on as (e: string, f: (p: { command: string }) => void) => void)('chat_command', (p) => {
      commands.push(p.command);
      runCommand(client, p.command);
    });
    (client.on as (e: string, f: (p: { status: number; location: { x: number; y: number; z: number } }) => void) => void)('block_dig', ({ status, location: l }) => {
      // Like the real game, this takes a moment, and it is dropped if the player leaves first. A refusal gets no answer.
      if (status === 0 && !opts.refuseDigging) setTimeout(() => clients.has(client) && setBlock(l.x, l.y, l.z, blocks.parse('air').stateId), 150);
    });
    // Placing by hand: tracks the hotbar and position, and refuses what the real game would.
    const on = client.on as unknown as (e: string, f: (p: any) => void) => void;
    const hotbar: (string | undefined)[] = [];
    let held = 0;
    on.call(client, 'set_creative_slot', (p) => {
      hotbar[p.slot - 36] = registry.items[p.item.itemId]?.name;
    });
    on.call(client, 'held_item_slot', (p) => {
      held = p.slotId;
    });
    for (const name of ['position', 'position_look']) on.call(client, name, (p) => bodies.set(client, new Vec3(p.x, p.y, p.z)));
    client.on('end', () => bodies.delete(client));
    on.call(client, 'block_place', ({ location: l, direction }) => {
      setTimeout(() => {
        const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][direction] as [number, number, number];
        const at = new Vec3(l.x + dx, l.y + dy, l.z + dz);
        const item = hotbar[held];
        const feet = bodies.get(client) ?? new Vec3(8.5, 64, 8.5);
        const near = feet.offset(0, 1.62, 0).distanceTo(at.offset(0.5, 0.5, 0.5)) <= 6;
        const blocked = [...bodies.values()].some((b) => Math.abs(b.x - at.x - 0.5) < 0.8 && Math.abs(b.z - at.z - 0.5) < 0.8 && b.y < at.y + 1 && b.y + 1.8 > at.y);
        const empty = (p: Vec3) => world.getBlockStateId(p) === 0;
        if (!clients.has(client) || !item || !near || blocked || !empty(at) || empty(new Vec3(l.x, l.y, l.z))) return refused.push(at.toString());
        setBlock(at.x, at.y, at.z, blocks.parse(item).stateId);
      }, 50);
    });
    const login = structuredClone(registry.loginPacket);
    login.entityId = 0;
    login.worldState.gamemode = opts.gameMode?.(client.username) ?? 'creative';
    if (opts.seed !== undefined) login.worldState.hashedSeed = [0, opts.seed];
    client.write('login', login);
    const names = opts.cheats === false ? ['help', 'list'] : ['help', 'list', 'fill', 'setblock'];
    const flags = (type: number) => ({
      unused: 0, allows_restricted: 0, has_custom_suggestions: 0, has_redirect_node: 0, has_command: 0, command_node_type: type,
    });
    client.write('declare_commands', {
      nodes: [
        { flags: flags(0), children: names.map((_, i) => i + 1) },
        ...names.map((name) => ({ flags: flags(1), children: [], extraNodeData: { name } })),
      ],
      rootIndex: 0,
    });
    for (const [i, chunk] of chunks.entries()) {
    const light = chunk.dumpLight();
    client.write('map_chunk', {
      x: i % side, z: Math.floor(i / side), heightmaps: [], chunkData: chunk.dump(), blockEntities: [],
      skyLightMask: light.skyLightMask, blockLightMask: light.blockLightMask,
      emptySkyLightMask: light.emptySkyLightMask, emptyBlockLightMask: light.emptyBlockLightMask,
      skyLight: light.skyLight, blockLight: light.blockLight,
    });
    }
    let y = 64; // On top of whatever stands at the spawn point.
    while (world.getBlockStateId(new Vec3(8, y, 8)) !== 0 || world.getBlockStateId(new Vec3(8, y + 1, 8)) !== 0) y++;
    client.write('position', { teleportId: 1, x: 8.5, y, z: 8.5, dx: 0, dy: 0, dz: 0, yaw: 180, pitch: 0, flags: {} });
    client.write('update_health', { health: 20, food: 20, foodSaturation: 5 });
  }) as never);

  await new Promise<void>((resolve, reject) => {
    server.once('listening' as never, resolve as never);
    server.once('error' as never, reject as never);
  });
  const tcp = (server as unknown as { socketServer: { address(): AddressInfo } }).socketServer;
  return {
    port: tcp.address().port,
    joins,
    refused,
    online: () => clients.size,
    commands,
    change: (x, y, z, block) => setBlock(x, y, z, blocks.parse(block).stateId),
    blockAt: (x, y, z) => blocks.fromStateId(world.getBlockStateId(new Vec3(x, y, z)))!.command,
    say: (text) => {
      for (const c of clients) c.write('system_chat', { content: { type: 'compound', value: { text: { type: 'string', value: text } } }, isActionBar: false });
    },
    kickAll: (reason) => {
      for (const c of clients) c.end(reason);
    },
    dropAll: () => {
      for (const c of clients) (c as unknown as { socket: { destroy(): void } }).socket.destroy();
    },
    close: () =>
      new Promise((resolve) => {
        (server as unknown as { socketServer: { once(e: string, f: () => void): void } }).socketServer.once('close', () => resolve());
        server.close();
      }),
  };
}

/**
 * Behaves like Fabric: offers its channels before configuration goes on, and refuses
 * players who don't confirm the registry list.
 */
function requireFabric(server: unknown, registry: Buffer): void {
  type Raw = { on(e: string, f: (p: never) => void): void; write(n: string, d: unknown): void; end(r: string): void; state: string };
  (server as { on(e: string, f: (c: Raw) => void): void }).on('connection', (client) => {
    const write = client.write.bind(client);
    const held: [string, unknown][] = [];
    let state: 'waiting' | 'synced' = 'waiting';
    client.write = (name, data) => {
      if (client.state !== 'configuration' || state === 'synced') return write(name, data);
      if (held.length === 0) {
        write('custom_payload', { channel: 'minecraft:register', data: Buffer.from('fabric:registry/sync/complete') });
        write('ping', { id: 1 });
      }
      held.push([name, data]);
    };
    let canSync = false;
    client.on('custom_payload', (p: { channel: string; data: Buffer | string[] }) => {
      if (p.channel === 'minecraft:register' && String(p.data).includes('fabric:registry/sync')) {
        canSync = true;
        write('custom_payload', { channel: 'fabric:registry/sync', data: registry });
      }
      if (p.channel === 'fabric:registry/sync/complete') {
        state = 'synced';
        for (const [name, data] of held) write(name, data);
      }
    });
    client.on('pong', () => {
      if (!canSync) client.end('This server requires Fabric Loader and Fabric API installed on your client!');
    });
  });
}
