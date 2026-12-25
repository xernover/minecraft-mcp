import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { cleanGameText, formatPos, round } from '../text.js';
import { describeAction, type Action } from '../actions.js';
import type { Connection } from './connection.js';

/** Lowest and highest buildable y. Present at runtime but missing from Mineflayer's types. */
export function worldHeight(bot: Bot): { minY: number; maxY: number } {
  const { minY, height } = bot.game as unknown as { minY: number; height: number };
  return { minY, maxY: minY + height - 1 };
}

const AIR = new Set(['air', 'cave_air', 'void_air']);

/** Compass direction and pitch from Mineflayer's yaw, where 0 is north and it grows counter-clockwise. */
export function describeFacing(yaw: number, pitch: number): string {
  const names = ['north', 'north-west', 'west', 'south-west', 'south', 'south-east', 'east', 'north-east'];
  const turn = ((yaw / (Math.PI / 4)) % 8 + 8) % 8;
  const degrees = Math.round((pitch * 180) / Math.PI);
  const tilt = degrees > 10 ? `, looking ${degrees}° up` : degrees < -10 ? `, looking ${-degrees}° down` : '';
  return `${names[Math.round(turn) % 8]}${tilt}`;
}

export function statusText(conn: Connection, action?: Action): string {
  if (conn.state !== 'online') {
    const why = conn.lastDisconnect ? ` Last session ended: ${JSON.stringify(conn.lastDisconnect)}.` : '';
    const next = conn.state === 'disconnected' ? ' Open the world to LAN, then call connect.' : ' Check again in a few seconds.';
    return `Connection: ${conn.state}.${why}${next}`;
  }
  const bot = conn.requireBot();
  const feet = bot.entity.position;
  const below = bot.blockAt(feet.offset(0, -0.5, 0).floored(), false);
  const items = bot.inventory.items();
  const mode = bot.game.gameMode;
  const lines = [
    `Connection: online as ${bot.username}, Minecraft ${conn.gameVersion ?? bot.version}, ${conn.server.name} (${conn.server.host}:${conn.port})` +
      (conn.worldName ? `, world "${conn.worldName}"` : ''),
    `Position: ${formatPos(feet, 1)} (block ${formatPos(feet)}) in ${cleanGameText(bot.game.dimension, 60)}, facing ${describeFacing(bot.entity.yaw, bot.entity.pitch)}`,
    `Standing on: ${below ? below.name : 'unloaded area'}`,
    `Health: ${round(bot.health ?? 0)}/20, food: ${bot.food ?? 0}/20`,
    `Game mode: ${mode}` +
      (mode === 'creative' ? '' : ` (building by hand needs creative; the player can run /gamemode creative ${bot.username})`),
    `Build commands (/fill, /setblock): ${conn.canUseBuildCommands ? 'available' : 'not available, cheats are off for this character'}`,
    `Held item: ${bot.heldItem ? `${bot.heldItem.name} x${bot.heldItem.count}` : 'nothing'}`,
    `Inventory: ${items.length ? summarizeItems(items) : 'empty'}`,
  ];
  lines.push(`Current action: ${action ? describeAction(action) : 'none'}`);
  if (conn.mods) {
    const risky = [...new Set([...conn.mods.blockMods, ...conn.mods.itemMods])].map((m) => cleanGameText(m, 40));
    lines.push(
      risky.length > 0
        ? `Mods: ${risky.join(', ')} add blocks or items the character can't recognise. Avoid building over them.`
        : 'Mods: present, but they add no blocks or items',
    );
  }
  return lines.join('\n');
}

function summarizeItems(items: { name: string; count: number }[]): string {
  const totals = new Map<string, number>();
  for (const item of items) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
  return [...totals].map(([name, count]) => `${name} x${count}`).join(', ');
}

export function surroundingsText(bot: Bot, blockRadius: number, entityRadius: number): string {
  return `${nearbyBlocks(bot, blockRadius)}\n\n${nearbyEntities(bot, entityRadius)}`;
}

function nearbyBlocks(bot: Bot, radius: number): string {
  const centre = bot.entity.position.floored();
  const seen = new Map<string, { count: number; nearest: Vec3; distance: number }>();
  let unloaded = 0;
  const p = new Vec3(0, 0, 0);
  const world = worldHeight(bot);
  const minY = Math.max(centre.y - radius, world.minY);
  const maxY = Math.min(centre.y + radius, world.maxY);
  for (p.y = minY; p.y <= maxY; p.y++) {
    for (p.z = centre.z - radius; p.z <= centre.z + radius; p.z++) {
      for (p.x = centre.x - radius; p.x <= centre.x + radius; p.x++) {
        const block = bot.blockAt(p, false);
        if (!block) {
          unloaded++;
          continue;
        }
        if (AIR.has(block.name)) continue;
        const distance = p.distanceTo(centre);
        const entry = seen.get(block.name);
        if (!entry) seen.set(block.name, { count: 1, nearest: p.clone(), distance });
        else {
          entry.count++;
          if (distance < entry.distance) {
            entry.nearest = p.clone();
            entry.distance = distance;
          }
        }
      }
    }
  }
  const sorted = [...seen].sort((a, b) => b[1].count - a[1].count);
  const lines = sorted.slice(0, 30).map(([name, e]) => `- ${name}: ${e.count}, nearest at ${formatPos(e.nearest)}`);
  if (sorted.length > 30) lines.push(`- and ${sorted.length - 30} rarer block types`);
  if (unloaded > 0) lines.push(`(${unloaded} positions are not loaded yet)`);
  return `Blocks within ${radius} of ${formatPos(centre)}:\n${lines.join('\n') || '- only air'}`;
}

function nearbyEntities(bot: Bot, radius: number): string {
  const here = bot.entity.position;
  const near = Object.values(bot.entities)
    .filter((e) => e !== bot.entity && e.position)
    .map((e) => ({ e, distance: e.position.distanceTo(here) }))
    .filter(({ distance }) => distance <= radius)
    .sort((a, b) => a.distance - b.distance);
  const lines = near.slice(0, 25).map(({ e, distance }) => {
    const label = e.type === 'player' ? `player ${JSON.stringify(cleanGameText(e.username, 40))}` : (e.name ?? 'unknown');
    return `- ${label} at ${formatPos(e.position)}, ${round(distance)} away`;
  });
  if (near.length > 25) lines.push(`- and ${near.length - 25} more`);
  return `Entities within ${radius}:\n${lines.join('\n') || '- none'}`;
}
