import type { Bot } from 'mineflayer';
import { createRequire } from 'node:module';
import { ToolError } from '../errors.js';

const require = createRequire(import.meta.url);

export interface BlockState {
  /** Without the "minecraft:" prefix. */
  name: string;
  stateId: number;
  /** Exactly what goes into a command, such as "minecraft:oak_stairs[facing=east,half=bottom]". */
  command: string;
}

interface StateProperty {
  name: string;
  type: 'enum' | 'bool' | 'int';
  num_values: number;
  values?: (string | number)[];
}
interface BlockType {
  id: number;
  name: string;
  defaultState: number;
  minStateId: number;
  states: StateProperty[];
  boundingBox: string;
}
interface Registry {
  blocksByName: Record<string, BlockType>;
  blocksByStateId: Record<number, BlockType>;
}

/** Blocks that hold data a block state doesn't include, so undo can't bring it back. */
const HOLDS_DATA =
  /(^|_)(chest|barrel|shulker_box|furnace|smoker|hopper|dispenser|dropper|crafter|brewing_stand|sign|banner|head|skull|bookshelf|lectern|jukebox|beehive|bee_nest|spawner|vault|campfire|decorated_pot|beacon|command_block|structure_block|jigsaw|shelf|suspicious_sand|suspicious_gravel|item_frame)$/;
const NO_DATA = new Set(['bookshelf', 'ender_chest', 'piston_head']);

/** Blocks that fall off when what they hang on isn't there yet, so they are placed last. */
const NEEDS_SUPPORT =
  /torch|ladder|(?<!trap)door$|button$|lever$|carpet$|pressure_plate$|sign$|banner$|rail$|redstone_wire|repeater|comparator|_bed$|vine|lantern$|^bell$|candle$|coral|sapling$|cactus|sugar_cane|bamboo|scaffolding|tripwire|flower_pot|^potted_|snow$|dripstone|amethyst_(bud|cluster)|_bud$|cocoa|kelp|lichen|frogspawn|lily_pad/;

const AIR = /^(cave_|void_)?air$/;
export const isAir = (name: string): boolean => AIR.test(name);
export const isFluid = (name: string): boolean => /^(water|lava|bubble_column)$/.test(name);
export const holdsData = (name: string): boolean => HOLDS_DATA.test(name) && !NO_DATA.has(name);

export class BlockCatalog {
  readonly #registry: Registry;
  readonly #Block: { fromStateId(id: number, biome: number): { getProperties(): Record<string, string | number | boolean> } };

  constructor(bot: Pick<Bot, 'registry'>) {
    this.#registry = bot.registry as unknown as Registry;
    this.#Block = require('prismarine-block')(bot.registry);
  }

  /** Reads "stone", "minecraft:stone" or "oak_stairs[facing=east]". Anything else is refused, including NBT data. */
  parse(text: string): BlockState {
    const m = /^(?:minecraft:)?([a-z0-9_]+)(?:\[([a-z0-9_=, ]*)\])?$/.exec(text.trim());
    if (!m) {
      throw new ToolError(`"${text}" is not a valid block.`, 'write a block name such as stone, or oak_stairs[facing=east,half=top].');
    }
    const type = this.#lookUp(m[1]!);
    const wanted: Record<string, string> = {};
    for (const pair of (m[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const [key = '', value = ''] = pair.split('=').map((s) => s.trim());
      const allowed = valuesOf(type, key);
      if (!allowed) {
        const known = type.states.map((s) => s.name).join(', ') || 'none';
        throw new ToolError(`${type.name} has no property "${key}".`, `its properties are: ${known}.`);
      }
      if (!allowed.includes(value)) throw new ToolError(`${type.name} can't have ${key}=${value}.`, `use one of: ${allowed.join(', ')}.`);
      wanted[key] = value;
    }
    // The library fills missing properties with odd values (waterlogged, upside down), so start from the real defaults.
    const all = { ...this.#properties(type.defaultState), ...wanted };
    return this.#state(type, stateIdOf(type, all), all);
  }

  /** The state with this ID, or undefined for blocks that only a mod knows. */
  fromStateId(stateId: number): BlockState | undefined {
    const type = this.#registry.blocksByStateId[stateId];
    return type && this.#state(type, stateId, this.#properties(stateId));
  }

  nameOf(stateId: number): string {
    return this.#registry.blocksByStateId[stateId]?.name ?? 'unknown_mod_block';
  }

  isSolid(name: string): boolean {
    return this.#registry.blocksByName[name]?.boundingBox === 'block';
  }

  needsSupport(name: string): boolean {
    return !this.isSolid(name) || NEEDS_SUPPORT.test(name);
  }

  /** IDs of blocks by exact name, or a helpful error. */
  idOf(name: string): number {
    return this.#lookUp(name.trim().replace(/^minecraft:/, '')).id;
  }

  #lookUp(name: string): BlockType {
    const type = this.#registry.blocksByName[name];
    if (type) return type;
    const words = name.split('_').filter((w) => w.length > 2);
    const similar = Object.keys(this.#registry.blocksByName)
      .map((n) => ({ n, score: words.filter((w) => n.includes(w)).length - n.length / 100 }))
      .filter(({ score }) => score > 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(({ n }) => n);
    throw new ToolError(
      `There is no block called "${name}" in this Minecraft version.`,
      similar.length ? `similar names: ${similar.join(', ')}.` : 'use the ID shown in the game, such as oak_planks.',
    );
  }

  #properties(stateId: number): Record<string, string> {
    const props = this.#Block.fromStateId(stateId, 0).getProperties();
    return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, String(v)]));
  }

  #state(type: BlockType, stateId: number, props: Record<string, string>): BlockState {
    const list = type.states.map((s) => `${s.name}=${props[s.name]}`).join(',');
    return { name: type.name, stateId, command: `minecraft:${type.name}${list && `[${list}]`}` };
  }
}

function valuesOf(type: BlockType, property: string): string[] | undefined {
  const p = type.states.find((s) => s.name === property);
  if (!p) return undefined;
  if (p.type === 'bool') return ['true', 'false'];
  return (p.values ?? Array.from({ length: p.num_values }, (_, i) => i)).map(String);
}

/** States are numbered like digits of a number, with the last property changing fastest. */
function stateIdOf(type: BlockType, props: Record<string, string>): number {
  let offset = 0;
  for (const p of type.states) offset = offset * p.num_values + valuesOf(type, p.name)!.indexOf(props[p.name]!);
  return type.minStateId + offset;
}
