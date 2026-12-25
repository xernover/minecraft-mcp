import { formatPos } from '../text.js';
import { isAir } from './blocks.js';
import { cellsOf, sizeOf, volumeOf, type Box } from './geometry.js';

const SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const MAX_MAP_CHARS = 6_000;

/** Block counts, plus a letter map of each layer when it is small enough. Equal layers are shown once. */
export function describeRegion(box: Box, nameAt: (p: { x: number; y: number; z: number }) => string): string {
  const counts = new Map<string, number>();
  for (const p of cellsOf(box)) {
    const name = nameAt(p);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const size = sizeOf(box);
  const kinds = [...counts].filter(([name]) => !isAir(name)).sort((a, b) => b[1] - a[1]);
  const air = volumeOf(box) - kinds.reduce((n, [, c]) => n + c, 0);
  const head = `Region ${formatPos(box.min)} to ${formatPos(box.max)} (${size.x} x ${size.y} x ${size.z}), ${air} of ${volumeOf(box)} blocks are air.`;
  if (kinds.length === 0) return `${head}\nIt is empty.`;

  const symbol = new Map(kinds.map(([name], i) => [name, SYMBOLS[i] ?? '?']));
  const legend = kinds.slice(0, 40).map(([name, c]) => `${symbol.get(name)} ${name} x${c}`).join(', ') + (kinds.length > 40 ? ` and ${kinds.length - 40} more types` : '');

  const layers: { from: number; to: number; rows: string }[] = [];
  for (let y = box.min.y; y <= box.max.y; y++) {
    const rows: string[] = [];
    for (let z = box.min.z; z <= box.max.z; z++) {
      let row = '';
      for (let x = box.min.x; x <= box.max.x; x++) {
        const name = nameAt({ x, y, z });
        row += isAir(name) ? '.' : symbol.get(name);
      }
      rows.push(row);
    }
    const text = rows.join('\n');
    const last = layers.at(-1);
    if (last?.rows === text) last.to = y;
    else layers.push({ from: y, to: y, rows: text });
  }
  const shown = layers.map(({ from, to, rows }) => {
    const label = from === to ? `y=${from}` : `y=${from} to ${to}`;
    return /^[.\n]*$/.test(rows) ? `${label}: all air` : `${label}:\n${rows}`;
  });
  const map = shown.join('\n');
  if (map.length > MAX_MAP_CHARS) {
    return `${head}\nBlocks: ${legend}\nToo large for a map. Inspect a smaller region, such as 32 x 8 x 32, to see the layout.`;
  }
  return `${head}\nBlocks: ${legend}\nMap: rows go north to south (z ${box.min.z} to ${box.max.z}), columns west to east (x ${box.min.x} to ${box.max.x}), "." is air.\n${map}`;
}
