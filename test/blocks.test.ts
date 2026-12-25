import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { BlockCatalog, holdsData } from '../src/build/blocks.js';

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('26.1.2');
const Block = require('prismarine-block')(registry);
const blocks = new BlockCatalog({ registry });

describe('BlockCatalog', () => {
  it('uses the game defaults for properties that are not given', () => {
    expect(blocks.parse('minecraft:oak_stairs[facing=east]').command).toBe('minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]');
    expect(blocks.parse('stone')).toEqual({ name: 'stone', stateId: registry.blocksByName.stone.defaultState, command: 'minecraft:stone' });
  });
  it('computes the same state as the library, for every state of every block', () => {
    let checked = 0;
    for (const type of registry.blocksArray) {
      for (let id = type.minStateId; id <= type.maxStateId; id++) {
        const state = blocks.fromStateId(id)!;
        if (blocks.parse(state.command).stateId !== id) throw new Error(`${state.command} is ${id}, got ${blocks.parse(state.command).stateId}`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(25_000);
    expect(blocks.parse('oak_door[half=upper]').stateId).toBe(Block.fromProperties('oak_door', { facing: 'north', half: 'upper', hinge: 'left', open: false, powered: false }, 0).stateId);
  });
  it.each(['stone replace', 'chest{Items:[]}', 'stone\n/op me', 'stone;x', 'mymod:thing', '', '#logs', 'stone[a=b]c'])('refuses %j', (text) => {
    expect(() => blocks.parse(text)).toThrow(/not a valid block/);
  });
  it('helps with wrong names and properties', () => {
    expect(() => blocks.parse('oak_plank')).toThrow(/oak_planks/);
    expect(() => blocks.parse('oak_stairs[color=red]')).toThrow(/facing, half/);
    expect(() => blocks.parse('oak_stairs[half=middle]')).toThrow(/top, bottom/);
  });
  it('knows what undo cannot restore', () => {
    for (const n of ['chest', 'trapped_chest', 'red_shulker_box', 'oak_wall_sign', 'blast_furnace', 'white_banner', 'chiseled_bookshelf']) expect(holdsData(n), n).toBe(true);
    for (const n of ['stone', 'bookshelf', 'ender_chest', 'oak_planks', 'piston_head', 'crafting_table']) expect(holdsData(n), n).toBe(false);
  });
  it('places hanging things after what they hang on', () => {
    for (const n of ['wall_torch', 'ladder', 'oak_door', 'red_bed', 'rail', 'water', 'white_carpet', 'oak_sign']) expect(blocks.needsSupport(n), n).toBe(true);
    for (const n of ['stone', 'oak_trapdoor', 'oak_stairs', 'glass', 'sand', 'oak_fence']) expect(blocks.needsSupport(n), n).toBe(false);
  });
});
