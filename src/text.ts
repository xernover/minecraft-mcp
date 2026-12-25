/**
 * Text that originates in the game (names, chat, kick reasons, world titles)
 * can be written by anyone who joins. Clean it before showing it to the model.
 */
export function cleanGameText(input: unknown, maxLength = 120): string {
  const text = String(input ?? '')
    .replace(/§./g, '')
    // Control, zero-width and bidirectional-override characters.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Pulls readable text and translation keys out of a chat component in any of its encodings. */
export function componentText(value: unknown, depth = 0): string {
  if (value === null || value === undefined || depth > 12) return '';
  if (typeof value === 'string') {
    if (/^\s*[{["]/.test(value)) {
      try {
        return componentText(JSON.parse(value), depth + 1);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return value.map((v) => componentText(v, depth + 1)).join('');

  const obj = value as Record<string, unknown>;
  // Raw NBT looks like { type: 'compound', value: {...} } or { type: 'string', value: '...' }.
  if (typeof obj.type === 'string' && 'value' in obj) return componentText(obj.value, depth + 1);
  // In mixed NBT lists, plain strings are wrapped as { "": "text" }.
  const parts = [obj[''], obj.text, obj.translate, obj.extra].map((v) => componentText(v, depth + 1));
  return parts.filter(Boolean).join('');
}

export function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function formatPos(p: { x: number; y: number; z: number }, digits = 0): string {
  return digits === 0
    ? `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`
    : `${round(p.x, digits)} ${round(p.y, digits)} ${round(p.z, digits)}`;
}
