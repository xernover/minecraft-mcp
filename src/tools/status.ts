import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ActionManager } from '../actions.js';
import type { Connection } from '../bot/connection.js';
import { statusText, surroundingsText } from '../bot/status.js';
import { addTool } from './register.js';

export function registerStatusTools(server: McpServer, conn: Connection, actions: ActionManager): void {
  const names = conn.config.servers.map((s) => s.name);
  addTool(
    server,
    'connect',
    {
      title: 'Join the world',
      description:
        'Make the character join a world, or rejoin after a disconnect. By default this is the world open to LAN on this computer, ' +
        'whose port is found automatically; pass it only if that fails or several worlds are open. ' +
        `Servers in the settings: ${names.join(', ')}.`,
      input: z.object({
        server: z.string().max(40).optional().describe('Name of a server from the settings. Leave out for the LAN world'),
        port: z.number().int().min(1).max(65535).optional().describe('LAN port shown in the game chat'),
      }),
    },
    async ({ server: name, port }) => {
      const { alreadyConnected } = await conn.connect({ server: name, port });
      return `${alreadyConnected ? 'Already in the world.' : 'Joined the world.'}\n${statusText(conn, actions.current)}`;
    },
  );

  addTool(
    server,
    'get_status',
    {
      title: 'Character status',
      description: 'Connection, position, facing, health, game mode, inventory, and whether build commands are available.',
      input: z.object({}),
      readOnly: true,
    },
    () => statusText(conn, actions.current),
  );

  addTool(
    server,
    'look_around',
    {
      title: 'Look around',
      description: 'Count the block types near the character with the nearest position of each, and list nearby entities and players.',
      input: z.object({
        block_radius: z.number().int().min(1).max(16).default(8).describe('How far to scan for blocks'),
        entity_radius: z.number().int().min(1).max(128).default(32).describe('How far to list entities'),
      }),
      readOnly: true,
    },
    ({ block_radius, entity_radius }) => surroundingsText(conn.requireBot(), block_radius, entity_radius),
  );
}
