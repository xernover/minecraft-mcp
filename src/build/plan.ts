import { ToolError } from '../errors.js';
import type { BlockCatalog, BlockState } from './blocks.js';
import { isAir } from './blocks.js';
import { boundsOf, boxOf, cellsOf, Grid, interiorOf, shellOf, volumeOf, wallsOf, type Box, type Pos } from './geometry.js';
import type { WorldView } from './world.js';

export interface Step {
  box: Box;
  block: BlockState;
}

/** What to place, as boxes that never overlap. */
export interface Plan {
  title: string;
  steps: Step[];
  bounds: Box;
  count: number;
}

export type FillShape = 'solid' | 'hollow' | 'walls';

function makePlan(title: string, steps: Step[]): Plan {
  if (steps.length === 0) throw new ToolError('There is nothing to place.', 'check the area with inspect_region, or change the filter.');
  return { title, steps, bounds: boundsOf(steps.map((s) => s.box)), count: steps.reduce((n, s) => n + volumeOf(s.box), 0) };
}

export function planFill(title: string, box: Box, block: BlockState, shape: FillShape, air: BlockState): Plan {
  if (shape === 'solid') return makePlan(title, [{ box, block }]);
  const steps = (shape === 'walls' ? wallsOf(box) : shellOf(box)).map((b) => ({ box: b, block }));
  const inside = shape === 'hollow' ? interiorOf(box) : undefined;
  return makePlan(title, inside ? [...steps, { box: inside, block: air }] : steps);
}

/** Keeps only the cells that hold one of the given blocks now. */
export function onlyWhere(plan: Plan, view: WorldView, blocks: BlockCatalog, names: ReadonlySet<string>): Plan {
  const wantAir = [...names].some(isAir);
  const grid = new Grid<BlockState>(plan.bounds);
  for (const { box, block } of plan.steps) {
    for (const p of cellsOf(box)) {
      const now = blocks.nameOf(view.stateAt(p));
      if (names.has(now) || (wantAir && isAir(now))) grid.set(p, block);
    }
  }
  return makePlan(plan.title, toSteps(grid));
}

export interface Part {
  from: Pos;
  to: Pos;
  block: BlockState;
}

/** Combines parts given relative to an origin. Where parts overlap, the later one wins. */
export function planStructure(title: string, origin: Pos, parts: readonly Part[], maxBlocks: number): Plan {
  const boxes = parts.map(({ from, to }) => {
    const move = (p: Pos) => ({ x: p.x + origin.x, y: p.y + origin.y, z: p.z + origin.z });
    return boxOf(move(from), move(to));
  });
  const total = boxes.reduce((n, b) => n + volumeOf(b), 0);
  if (total > maxBlocks) {
    throw new ToolError(`The list adds up to ${total.toLocaleString('en')} blocks, and the limit is ${maxBlocks.toLocaleString('en')}.`, 'split the structure into several builds.');
  }
  const grid = new Grid<BlockState>(boundsOf(boxes));
  // Equal states must be the same object for the grid to merge them.
  const states = new Map<number, BlockState>();
  boxes.forEach((box, i) => {
    const wanted = parts[i]!.block;
    const block = states.get(wanted.stateId) ?? wanted;
    states.set(block.stateId, block);
    for (const p of cellsOf(box)) grid.set(p, block);
  });
  return makePlan(title, toSteps(grid));
}

export function toSteps(grid: Grid<BlockState>): Step[] {
  return grid.toBoxes().map(({ box, value }) => ({ box, block: value }));
}

/** Solid blocks from the bottom up, then blocks that hang on them, then clearing from the top down. */
export function inBuildOrder(steps: readonly Step[], blocks: BlockCatalog): Step[] {
  const phase = ({ block }: Step) => (isAir(block.name) ? 2 : blocks.needsSupport(block.name) ? 1 : 0);
  return [...steps].sort((a, b) => {
    const pa = phase(a);
    return pa - phase(b) || (pa === 2 ? b.box.max.y - a.box.max.y : a.box.min.y - b.box.min.y);
  });
}
