import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Builder } from '../build/builder.js';
import { boxOf, volumeOf } from '../build/geometry.js';
import { onlyWhere, planFill, planStructure, type Part } from '../build/plan.js';
import { requireVolume } from '../build/world.js';
import { ToolError } from '../errors.js';
import { formatPos } from '../text.js';
import { addTool, waitOptions } from './register.js';

const coord = z.number().int().min(-30_000_000).max(30_000_000);
const height = z.number().int().min(-2048).max(2048);
const offset = z.number().int().min(-512).max(512);
const position = z.object({ x: coord, y: height, z: coord });
const block = z.string().min(1).max(200).describe('Block name, optionally with properties: stone, oak_stairs[facing=east,half=top]');
const method = z
  .enum(['auto', 'commands', 'hand', 'xqc'])
  .default('auto')
  .describe('auto uses /fill and /setblock when cheats are on, and otherwise places blocks by hand. xqc ("xQc mode") sends in a crowd of extra ClaudeBuilder characters that build by hand very fast; only use it when the user asks for it');
const title = z.string().min(1).max(60).optional().describe('Short name for this build, such as "garden wall"');

export function registerBuildingTools(server: McpServer, builder: Builder): void {
  const { maxBlocks, confirmAbove } = builder.limits;

  addTool(
    server,
    'place_block',
    {
      title: 'Place a block',
      description: 'Put one block at a position, replacing what is there. Can be undone.',
      input: position.extend({ block, method }),
      destructive: true,
    },
    async ({ block: spec, method: how, ...at }, ctx) => {
      const { blocks } = builder.open();
      const wanted = blocks.parse(spec);
      return builder.submit(planFill(`${wanted.name} at ${formatPos(at)}`, boxOf(at, at), wanted, 'solid', blocks.parse('air')), how, waitOptions(ctx));
    },
  );

  addTool(
    server,
    'break_block',
    {
      title: 'Break a block',
      description: 'Remove one block without dropping an item. Can be undone.',
      input: position.extend({ method }),
      destructive: true,
    },
    async ({ method: how, ...at }, ctx) => {
      const { blocks, view } = builder.open();
      view.requireUsable(boxOf(at, at));
      const name = blocks.nameOf(view.stateAt(at));
      if (/^(cave_|void_)?air$/.test(name)) throw new ToolError(`There is no block at ${formatPos(at)}.`, 'use find_blocks or inspect_region to find the right position.');
      const air = blocks.parse('air');
      return builder.submit(planFill(`removal of ${name} at ${formatPos(at)}`, boxOf(at, at), air, 'solid', air), how, waitOptions(ctx));
    },
  );

  addTool(
    server,
    'fill_region',
    {
      title: 'Fill a region',
      description:
        `Fill the box between two corners (both included) with one block; use air to clear it. Up to ${maxBlocks} blocks. ` +
        `Above ${confirmAbove} blocks it only returns a preview, which you show to the user and then place with confirm_build. Can be undone.`,
      input: z.object({
        from: position,
        to: position,
        block,
        shape: z
          .enum(['solid', 'hollow', 'walls'])
          .default('solid')
          .describe('hollow: floor, ceiling and walls, with the inside cleared. walls: only the four sides'),
        only_replace: z.array(z.string().max(80)).max(20).optional().describe('Change only these blocks, for example ["air"] or ["dirt","grass_block"]'),
        title,
        method,
      }),
      destructive: true,
    },
    async ({ from, to, block: spec, shape, only_replace, title: name, method: how }, ctx) => {
      const { blocks, view } = builder.open();
      const box = boxOf(from, to);
      const wanted = blocks.parse(spec);
      requireVolume(box, shape === 'walls' ? maxBlocks * 10 : maxBlocks, 'one build');
      let plan = planFill(name ?? `${shape === 'solid' ? '' : `${shape} `}${wanted.name} fill`, box, wanted, shape, blocks.parse('air'));
      if (only_replace?.length) {
        view.requireUsable(box);
        const names = only_replace.map((b) => blocks.parse(b).name);
        plan = onlyWhere(plan, view, blocks, new Set(names));
      }
      return builder.submit(plan, how, waitOptions(ctx));
    },
  );

  addTool(
    server,
    'build_structure',
    {
      title: 'Build a structure',
      description:
        'Build from a list of parts placed relative to an origin. Each part is one block at pos, or a box from pos to "to". ' +
        'Later parts replace earlier ones where they overlap, so build walls first and then cut doors and windows with air. ' +
        `Up to ${maxBlocks} blocks. Above ${confirmAbove} blocks it only returns a preview, which you show to the user and then place with confirm_build. Can be undone.`,
      input: z.object({
        origin: position.describe('World position that relative 0 0 0 refers to'),
        parts: z
          .array(
            z.object({
              pos: z.tuple([offset, offset, offset]).describe('Relative x, y, z'),
              to: z.tuple([offset, offset, offset]).optional().describe('Opposite corner, for a box'),
              block,
            }),
          )
          .min(1)
          .max(5000),
        title,
        method,
      }),
      destructive: true,
    },
    async ({ origin, parts, title: name, method: how }, ctx) => {
      const { blocks } = builder.open();
      const list = parts.map((p, i): Part => {
        const at = ([x, y, zz]: readonly [number, number, number]) => ({ x, y, z: zz });
        try {
          return { from: at(p.pos), to: at(p.to ?? p.pos), block: blocks.parse(p.block) };
        } catch (err) {
          if (err instanceof ToolError) throw new ToolError(`Part ${i + 1}: ${err.what}`, err.next);
          throw err;
        }
      });
      // Overlaps count twice here, so allow some room before the exact check on the finished plan.
      const largest = Math.max(...list.map((p) => volumeOf(boxOf(p.from, p.to))));
      if (largest > maxBlocks) throw new ToolError(`One part has ${largest} blocks, and the limit is ${maxBlocks}.`, 'split the structure into several builds.');
      return builder.submit(planStructure(name ?? 'structure', origin, list, maxBlocks * 2), how, waitOptions(ctx));
    },
  );

  addTool(
    server,
    'confirm_build',
    {
      title: 'Confirm a previewed build',
      description: 'Place a build that was previewed. Only call this after the user has seen the preview and agreed.',
      input: z.object({ preview_id: z.string().max(20) }),
      destructive: true,
    },
    ({ preview_id }, ctx) => builder.confirm(preview_id, waitOptions(ctx)),
  );

  addTool(
    server,
    'undo_last_build',
    {
      title: 'Undo the last build',
      description:
        'Put back the blocks that were there before the last build. Call again to undo earlier ones, up to 20 per world, also after a restart. ' +
        "It can't restore chest contents, sign text, banner patterns, paintings, item frames, mobs, dropped items, or side effects outside the build such as flowing water.",
      input: z.object({
        include_changed: z.boolean().default(false).describe('Also restore blocks that somebody changed after the build, or that the previous undo left alone'),
        method,
      }),
      destructive: true,
    },
    ({ include_changed, method: how }, ctx) => builder.undo(include_changed, how, waitOptions(ctx)),
  );
}
