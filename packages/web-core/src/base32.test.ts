import { describe, expect, it } from 'vitest';
import { base32Encode } from './base32.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('base32Encode', () => {
  it.each([
    ['', ''],
    ['f', 'MY'],
    ['fo', 'MZXQ'],
    ['foo', 'MZXW6'],
    ['foob', 'MZXW6YQ'],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI'],
  ])('matches the RFC 4648 vector for %j', (input, expected) => {
    expect(base32Encode(bytes(input))).toBe(expected);
  });

  it('encodes 32 bytes as 52 characters', () => {
    expect(base32Encode(new Uint8Array(32).fill(255))).toHaveLength(52);
  });
});
