import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Builder } from '../build/builder.js';
import { boxOf } from '../build/geometry.js';
import { describeRegion } from '../build/inspect.js';
import { requireVolume } from '../build/world.js';
import { formatPos, round } from '../text.js';
import { addTool } from './register.js';

const MAX_INSPECT = 65_536;
const coord = z.number().int().min(-30_000_000).max(30_000_000);
const position = z.object({ x: coord, y: z.number().int().min(-2048).max(2048), z: coord });

export function registerWorldTools(server: McpServer, builder: Builder): void {
  addTool(
    server,
    'find_blocks',
    {
      title: 'Find blocks',
      description: 'Find the nearest blocks of the given types around the character.',
      input: z.object({
        blocks: z.array(z.string().max(80)).min(1).max(20).describe('Exact names, such as ["diamond_ore","deepslate_diamond_ore"]'),
        max_distance: z.number().int().min(1).max(128).default(64),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      readOnly: true,
    },
    ({ blocks: names, max_distance, limit }) => {
      const { bot, view, blocks } = builder.open();
      const found = bot.findBlocks({ matching: names.map((b) => blocks.idOf(b)), maxDistance: max_distance, count: limit });
      found.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
      if (found.length === 0) return `None within ${max_distance} blocks of ${formatPos(bot.entity.position)}, in the area that is loaded.`;
      const lines = found.map((p) => `- ${blocks.nameOf(view.stateAt(p))} at ${formatPos(p)}, ${round(p.distanceTo(bot.entity.position))} away`);
      return `Found ${found.length}${found.length === limit ? ' (there may be more)' : ''}:\n${lines.join('\n')}`;
    },
  );

  addTool(
    server,
    'inspect_region',
    {
      title: 'Inspect a region',
      description: `Summarize the box between two corners: block counts and, if small enough, a letter map of each layer. Up to ${MAX_INSPECT} blocks.`,
      input: z.object({ from: position, to: position }),
      readOnly: true,
    },
    ({ from, to }) => {
      const { view, blocks } = builder.open();
      const box = boxOf(from, to);
      requireVolume(box, MAX_INSPECT, 'one look');
      view.requireUsable(box);
      return describeRegion(box, (p) => blocks.nameOf(view.stateAt(p)));
    },
  );
}
