import { describe, expect, it } from 'vitest';
import { deviceIdFromPublicKey, formatDeviceId, isDeviceId } from './device-id.js';

async function newPublicKey(): Promise<Uint8Array> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  return new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
}

describe('device id', () => {
  it('is 52 base32 characters and stable for one key', async () => {
    const spki = await newPublicKey();
    const id = await deviceIdFromPublicKey(spki);
    expect(isDeviceId(id)).toBe(true);
    expect(await deviceIdFromPublicKey(spki)).toBe(id);
  });

  it('differs between keys', async () => {
    expect(await deviceIdFromPublicKey(await newPublicKey())).not.toBe(
      await deviceIdFromPublicKey(await newPublicKey()),
    );
  });

  it('matches a known SHA-256 vector', async () => {
    // SHA-256("abc") = ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad
    expect(await deviceIdFromPublicKey(new TextEncoder().encode('abc'))).toBe(
      'XJ4BNP4PAHH6UQKBIDPF3LRCEOYAGYNDSYLXVHFUCD7WD4QACWWQ',
    );
  });

  it('refuses an empty key', async () => {
    await expect(deviceIdFromPublicKey(new Uint8Array())).rejects.toThrow(TypeError);
  });

  it('formats as 13 groups of four', () => {
    const id = 'XJ4BNP4PAHH6UQKBIDPF3LRCEOYAGYNDSYLXVHFUCD7WD4QACWWQ';
    const shown = formatDeviceId(id);
    expect(shown.split('-')).toHaveLength(13);
    expect(shown.replaceAll('-', '')).toBe(id);
  });

  it.each([
    '',
    'abc',
    'xj4bnp4pahh6uqkbidpf3lrceoyagyndsylxvhfucd7wd4qacwwq',
    'A'.repeat(51),
    'A'.repeat(53),
    `${'A'.repeat(51)}1`,
  ])('rejects %j as a device id', (value) => {
    expect(isDeviceId(value)).toBe(false);
    expect(() => formatDeviceId(value)).toThrow(TypeError);
  });

  it('rejects non-strings', () => {
    expect(isDeviceId(undefined)).toBe(false);
    expect(isDeviceId(52)).toBe(false);
  });
});
