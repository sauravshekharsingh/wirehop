import { describe, expect, it } from 'vitest';
import { formatRoomCode, parseRoomCode, roomLink } from './room-code.js';

describe('parseRoomCode', () => {
  it('reads a code however it was typed', () => {
    for (const text of ['7KQ2M9XA', '7kq2m9xa', '7KQ2-M9XA', ' 7kq2 m9xa ', '7-K-Q-2-M-9-X-A'])
      expect(parseRoomCode(text)).toBe('7KQ2M9XA');
  });

  it('reads look-alike letters as digits', () => {
    expect(parseRoomCode('OIL0-1ABC')).toBe('01101ABC');
    expect(parseRoomCode('oil01abc')).toBe('01101ABC');
  });

  it('reads the code from a page address', () => {
    expect(parseRoomCode('https://example.test/#j=7KQ2M9XA')).toBe('7KQ2M9XA');
    expect(parseRoomCode('https://192.0.2.1:8443/app/#j=7kq2-m9xa\n')).toBe('7KQ2M9XA');
    expect(parseRoomCode('#j=7KQ2M9XA')).toBe('7KQ2M9XA');
  });

  it('refuses anything that is not exactly one code', () => {
    for (const text of [
      '',
      '7KQ2M9X',
      '7KQ2M9XAA',
      '7KQ2M9XU',
      '7KQ2M9X!',
      '{"v":1}',
      'https://example.test/',
      'https://example.test/#j=',
      'https://example.test/#j=7KQ2M9XA&x=1',
      'https://example.test/#x=7KQ2M9XA',
      `${'7KQ2M9XA'.padStart(600, ' ')}`,
    ])
      expect(parseRoomCode(text)).toBeUndefined();
  });
});

describe('formatRoomCode and roomLink', () => {
  it('groups the code for reading aloud', () => {
    expect(formatRoomCode('7KQ2M9XA')).toBe('7KQ2-M9XA');
  });

  it('builds an address that parses back to the code', () => {
    const link = roomLink('https://example.test/app/#old', '7KQ2M9XA');
    expect(link).toBe('https://example.test/app/#j=7KQ2M9XA');
    expect(parseRoomCode(link)).toBe('7KQ2M9XA');
  });
});
