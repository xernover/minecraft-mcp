/** Writes Fabric's registry list the way the mod does, for tests. */
const varInt = (n: number): Buffer => {
  const out: number[] = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n >>>= 7;
  } while (n > 0);
  return Buffer.from(out);
};
const text = (s: string): Buffer => Buffer.concat([varInt(Buffer.byteLength(s)), Buffer.from(s)]);

/** registries: { block: { minecraft: { 0: ['air', 'stone'] }, mymod: { 1168: ['thing'] } } } with runs keyed by first ID. */
export function encodeRegistries(registries: Record<string, Record<string, Record<number, string[]>>>): Buffer {
  const parts: Buffer[] = [varInt(1), text(''), varInt(Object.keys(registries).length)];
  for (const [registry, namespaces] of Object.entries(registries)) {
    parts.push(text(registry), Buffer.from([0]), varInt(Object.keys(namespaces).length));
    let last = 0;
    for (const [namespace, runs] of Object.entries(namespaces)) {
      parts.push(text(namespace === 'minecraft' ? '' : namespace), varInt(Object.keys(runs).length));
      for (const [start, names] of Object.entries(runs)) {
        parts.push(varInt(Number(start) - last), varInt(names.length), ...names.map(text));
        last = Number(start) + names.length - 1;
      }
    }
  }
  return Buffer.concat(parts);
}
