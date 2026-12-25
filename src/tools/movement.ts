import type { McpServer } from '@modelcontextprotocol/server';
import { Vec3 } from 'vec3';
import * as z from 'zod/v4';
import type { ActionManager } from '../actions.js';
import type { Connection } from '../bot/connection.js';
import { findPlayer, follow, jump, walkTo } from '../bot/movement.js';
import { ToolError } from '../errors.js';
import { cleanGameText, formatPos } from '../text.js';
import { addTool, waitOptions } from './register.js';

const coord = z.number().min(-30_000_000).max(30_000_000);
const height = z.number().min(-2048).max(2048);

export function registerMovementTools(server: McpServer, conn: Connection, actions: ActionManager): void {
  addTool(
    server,
    'go_to',
    {
      title: 'Walk to coordinates',
      description:
        'Walk to a position. Leave out y to accept any height. Never digs or places blocks. ' +
        'Long walks continue in the background: check them with get_action.',
      input: z.object({
        x: coord,
        y: height.optional().describe('Feet level. Leave out if unsure'),
        z: coord,
        range: z.number().int().min(0).max(32).default(1).describe('How close is close enough, in blocks'),
        timeout_seconds: z.number().int().min(5).max(1800).default(180),
      }),
    },
    async ({ x, y, z: zz, range, timeout_seconds }, ctx) => {
      const bot = conn.requireBot();
      const dest = { x: Math.floor(x), y: y === undefined ? undefined : Math.floor(y), z: Math.floor(zz), range };
      return actions.start(
        {
          title: `walking to ${dest.x} ${dest.y ?? '~'} ${dest.z}`,
          timeoutMs: timeout_seconds * 1000,
          run: (a) => walkTo(bot, dest, a),
        },
        waitOptions(ctx),
      );
    },
  );

  addTool(
    server,
    'follow_player',
    {
      title: 'Follow a player',
      description:
        'Keep following a player in the background until stop_action, another action, or the time limit. ' +
        'Leave out the name if only one other player is in the world.',
      input: z.object({
        player: z.string().max(40).optional(),
        distance: z.number().int().min(1).max(20).default(3),
        max_minutes: z.number().min(1).max(120).default(30),
      }),
    },
    async ({ player, distance, max_minutes }, ctx) => {
      const bot = conn.requireBot();
      const name = findPlayer(bot, player);
      if (!bot.players[name]?.entity) {
        throw new ToolError(`${name} is in the world but too far away to see.`, 'ask for their coordinates and use go_to first.');
      }
      return actions.start(
        {
          title: `following ${cleanGameText(name, 40)}`,
          timeoutMs: max_minutes * 60_000,
          yields: true,
          run: (a) => follow(bot, name, distance, a),
        },
        { ...waitOptions(ctx), waitMs: 1_500 },
      );
    },
  );

  addTool(
    server,
    'look_at',
    {
      title: 'Look at',
      description: 'Turn the head towards a position or a player. Give either x, y and z, or player.',
      input: z.object({ x: coord.optional(), y: height.optional(), z: coord.optional(), player: z.string().max(40).optional() }),
    },
    async ({ x, y, z: zz, player }) => {
      const bot = conn.requireBot();
      if (player !== undefined) {
        const name = findPlayer(bot, player);
        const entity = bot.players[name]?.entity;
        if (!entity) throw new ToolError(`${name} is too far away to see.`, 'move closer first.');
        await bot.lookAt(entity.position.offset(0, 1.6, 0), true);
        return `Looking at ${name}, who is at ${formatPos(entity.position)}.`;
      }
      if (x === undefined || y === undefined || zz === undefined) {
        throw new ToolError('No target given.', 'pass x, y and z together, or a player name.');
      }
      await bot.lookAt(new Vec3(Math.floor(x) + 0.5, Math.floor(y) + 0.5, Math.floor(zz) + 0.5), true);
      return `Looking at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(zz)}.`;
    },
  );

  addTool(
    server,
    'jump',
    {
      title: 'Jump',
      description: 'Jump on the spot.',
      input: z.object({ times: z.number().int().min(1).max(20).default(1) }),
    },
    async ({ times }, ctx) => {
      const bot = conn.requireBot();
      return actions.start({ title: 'jumping', timeoutMs: 60_000, run: (a) => jump(bot, times, a) }, waitOptions(ctx));
    },
  );
}
