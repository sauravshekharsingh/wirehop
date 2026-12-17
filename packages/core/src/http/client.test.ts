import { describe, expect, it } from 'vitest';
import { ProtocolError } from '@wirehop/protocol';
import { z } from 'zod';
import { errorFromResponse, parseResponse, sanitizeForDisplay } from './client.js';

describe('peer response handling', () => {
  it('strips terminal escape sequences and caps the length of peer text', () => {
    expect(sanitizeForDisplay('ok\u001b[2J\u001b[31mred\u0007')).toBe('ok [2J [31mred ');
    expect(sanitizeForDisplay('line\r\nbreak')).toBe('line  break');
    expect(sanitizeForDisplay('x'.repeat(1000))).toHaveLength(200);
  });

  it('turns a structured error body into the matching ProtocolError', () => {
    const error = errorFromResponse({
      status: 409,
      body: { error: { code: 'NOT_ACCEPTED', message: 'offer has not been accepted' } },
    });
    expect(error.code).toBe('NOT_ACCEPTED');
    expect(error.message).toBe('offer has not been accepted');
  });

  it('does not trust an unrecognised error body', () => {
    for (const body of [null, 'oops', { error: { code: 'MADE_UP', message: 'x' } }, { error: 1 }]) {
      const error = errorFromResponse({ status: 500, body });
      expect(error.code).toBe('BAD_PEER_RESPONSE');
      expect(error.message).toBe('unexpected HTTP status 500');
    }
  });

  it('validates successful responses against the schema', () => {
    const schema = z.object({ n: z.number() });
    expect(parseResponse({ status: 200, body: { n: 1 } }, schema)).toEqual({ n: 1 });
    expect(() => parseResponse({ status: 200, body: { n: 'one' } }, schema)).toThrow(ProtocolError);
    expect(() =>
      parseResponse({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'no' } } }, schema),
    ).toThrow(/no/);
  });
});
