import { describe, expect, it } from 'vitest';
import { parseLanAnnouncement } from '../src/bot/lan.js';
import { describeFacing } from '../src/bot/status.js';
import { loadConfig } from '../src/config.js';
import { cleanGameText, componentText } from '../src/text.js';

describe('LAN announcements', () => {
  it('reads name and port', () => {
    expect(parseLanAnnouncement('[MOTD]Anna - My World[/MOTD][AD]54321[/AD]')).toEqual({ name: 'Anna - My World', port: 54321 });
  });
  it('accepts address:port', () => {
    expect(parseLanAnnouncement('[MOTD]x[/MOTD][AD]0.0.0.0:2000[/AD]')?.port).toBe(2000);
  });
  it.each(['', '[AD][/AD]', '[AD]99999[/AD]', '[AD]abc[/AD]'])('rejects %j', (s) => {
    expect(parseLanAnnouncement(s)).toBeUndefined();
  });
});

describe('game text', () => {
  it('strips colour codes, newlines and invisible characters', () => {
    expect(cleanGameText('§cHi\n\u202ethere\u200b!')).toBe('Hi there !');
  });
  it('limits length', () => {
    expect(cleanGameText('a'.repeat(500), 10)).toHaveLength(10);
  });
  it('reads JSON, plain and NBT components', () => {
    expect(componentText('{"text":"a","extra":[{"text":"b"}]}')).toBe('ab');
    expect(componentText('plain')).toBe('plain');
    expect(componentText({ type: 'compound', value: { translate: { type: 'string', value: 'multiplayer.disconnect.kicked' } } })).toBe(
      'multiplayer.disconnect.kicked',
    );
  });
});

describe('mixed NBT lists', () => {
  it('keeps plain strings wrapped under an empty key', () => {
    const str = (value: string) => ({ type: 'string', value });
    const component = {
      type: 'compound',
      value: { text: str(''), extra: { type: 'list', value: { type: 'compound', value: [{ text: str('one') }, { '': str(' two ') }, { text: str('three') }] } } },
    };
    expect(componentText(component)).toBe('one two three');
  });
});

describe('facing', () => {
  it.each([
    [0, 'north'],
    [Math.PI / 2, 'west'],
    [Math.PI, 'south'],
    [-Math.PI / 2, 'east'],
    [Math.PI * 2 - 0.01, 'north'],
  ])('yaw %f is %s', (yaw, name) => expect(describeFacing(yaw, 0)).toBe(name));
});

describe('config', () => {
  it('defaults to localhost and treats blanks as unset', () => {
    expect(loadConfig({ MC_PORT: '' })).toMatchObject({ servers: [{ name: 'lan', host: 'localhost', port: undefined }], username: 'Claude' });
  });
  it('explains bad values', () => {
    expect(() => loadConfig({ MC_USERNAME: 'has space' })).toThrow(/MC_USERNAME/);
  });
});
