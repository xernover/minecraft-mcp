import { describe, expect, it } from 'vitest';
import { resolveVersion } from '../src/bot/version.js';

describe('resolveVersion', () => {
  it('accepts the 26.1 family', () => expect(resolveVersion(775, '26.1.2')).toMatch(/^26\.1/));
  it.each([
    [778, '26.4.1'],
    [776, '26.2'],
    [0x40000001, 'a snapshot'],
    [NaN, 'unknown'],
  ])('rejects protocol %d (%s) with a fix', (protocol, name) => {
    expect(() => resolveVersion(protocol, name)).toThrow(/26\.1\.2 profile/);
  });
  it.each([
    [776, 'Paper 26.2'],
    [-1, 'Paper 26.2'],
  ])('tries the newest supported version on a server reporting %d (%s)', (protocol, name) => {
    expect(resolveVersion(protocol, name, false)).toMatch(/^26\.1/);
  });
});
