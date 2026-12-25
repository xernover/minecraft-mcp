/**
 * Lets the character join worlds where Fabric mods add content.
 *
 * Fabric refuses players who can't receive its registry list (numeric IDs for
 * every block, item and so on). This answers that handshake, and uses the list
 * to check that the IDs Mineflayer relies on are still right in this world.
 * Fabric lists only registries that a mod changed, so no block section means no mod blocks.
 */
import type { Client } from 'minecraft-protocol';
import minecraftData from 'minecraft-data';

const REGISTER = 'minecraft:register';
const SYNC = 'fabric:registry/sync';
const SYNC_DONE = 'fabric:registry/sync/complete';

/** Registry name -> entry name -> numeric ID. */
export type RegistryIds = Map<string, Map<string, number>>;

export interface ModdedContent {
  /** Mods that add blocks or items, which the character can't recognise or restore. */
  blockMods: string[];
  itemMods: string[];
  /** Mods that only add other content, such as status effects. Harmless here. */
  otherMods: string[];
}

class Reader {
  #at = 0;
  constructor(readonly buffer: Buffer) {}
  byte(): number {
    return this.buffer.readUInt8(this.#at++);
  }
  varInt(): number {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.byte();
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return value;
    }
    throw new Error('Malformed number in the registry list');
  }
  text(): string {
    const length = this.varInt();
    if (length < 0 || this.#at + length > this.buffer.length) throw new Error('Malformed text in the registry list');
    return this.buffer.toString('utf8', this.#at, (this.#at += length));
  }
  get done(): boolean {
    return this.#at === this.buffer.length;
  }
}

/** Decodes Fabric's registry list. An empty namespace means "minecraft", and IDs come in consecutive runs. */
export function parseRegistrySync(data: Buffer): RegistryIds {
  const r = new Reader(data);
  const registries: RegistryIds = new Map();
  for (let groups = r.varInt(); groups > 0; groups--) {
    const registryNamespace = r.text() || 'minecraft';
    for (let count = r.varInt(); count > 0; count--) {
      const registry = `${registryNamespace}:${r.text()}`;
      r.byte(); // Attributes: whether the registry is optional.
      const ids = new Map<string, number>();
      let last = 0;
      for (let namespaces = r.varInt(); namespaces > 0; namespaces--) {
        const namespace = r.text() || 'minecraft';
        for (let runs = r.varInt(); runs > 0; runs--) {
          let id = last + r.varInt() - 1;
          for (let size = r.varInt(); size > 0; size--) ids.set(`${namespace}:${r.text()}`, ++id);
          last = id;
        }
      }
      registries.set(registry, ids);
    }
  }
  if (!r.done) throw new Error('Unexpected data after the registry list');
  return registries;
}

/** Throws if this world renumbered normal blocks or items, because every read and build would then be wrong. */
export function inspectRegistries(registries: RegistryIds, version: string): ModdedContent {
  const data = minecraftData(version);
  const known: Record<string, Record<string, { id: number }>> = {
    'minecraft:block': data.blocksByName,
    'minecraft:item': data.itemsByName,
  };
  const mods = { block: new Set<string>(), item: new Set<string>(), other: new Set<string>() };
  for (const [registry, ids] of registries) {
    const kind = registry === 'minecraft:block' ? 'block' : registry === 'minecraft:item' ? 'item' : 'other';
    for (const [entry, id] of ids) {
      const [namespace, name] = entry.split(':') as [string, string];
      if (namespace !== 'minecraft') {
        mods[kind].add(namespace);
        continue;
      }
      const expected = known[registry]?.[name];
      if (expected && expected.id !== id) {
        throw new Error(`A mod renumbered ${entry} (expected ${expected.id}, got ${id}), so this world can't be read safely`);
      }
    }
  }
  const other = [...mods.other].filter((m) => !mods.block.has(m) && !mods.item.has(m));
  return { blockMods: [...mods.block], itemMods: [...mods.item], otherMods: other };
}

export function answerFabricHandshake(client: Client, version: string, onContent: (content: ModdedContent) => void): void {
  const send = (channel: string, data: Buffer) => client.write('custom_payload', { channel, data });

  client.on('custom_payload', (packet: { channel: string; data: Buffer | string[] }) => {
    if (packet.channel === REGISTER) {
      // minecraft-protocol has already decoded this one into a list of channels.
      const channels = Array.isArray(packet.data) ? packet.data : packet.data.toString('utf8').split('\0');
      if (channels.includes(SYNC_DONE)) send(REGISTER, Buffer.from(SYNC, 'ascii'));
      return;
    }
    if (packet.channel !== SYNC || !Buffer.isBuffer(packet.data)) return;
    try {
      onContent(inspectRegistries(parseRegistrySync(packet.data), version));
      send(SYNC_DONE, Buffer.alloc(0));
    } catch (err) {
      client.emit('error', err as Error);
      client.end((err as Error).message);
    }
  });
}
