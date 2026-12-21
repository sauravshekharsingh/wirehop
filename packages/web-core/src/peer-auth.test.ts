import { describe, expect, it } from 'vitest';
import { deviceIdFromPublicKey } from './device-id.js';
import {
  MAX_PEER_MESSAGE_CHARS,
  PeerAuthError,
  certificateFingerprint,
  createHello,
  verifyHello,
} from './peer-auth.js';
import type { LinkFingerprints, PeerAuthErrorCode } from './peer-auth.js';

interface TestDevice {
  readonly privateKey: CryptoKey;
  readonly publicKey: Uint8Array;
  readonly deviceId: string;
}

async function device(curve: 'P-256' | 'P-384' = 'P-256'): Promise<TestDevice> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, false, [
    'sign',
    'verify',
  ]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKey,
    deviceId: await deviceIdFromPublicKey(publicKey),
  };
}

function fingerprint(seed: number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + seed) % 256);
}

/** The same connection as each end sees it. */
const AT_A: LinkFingerprints = { local: fingerprint(1), remote: fingerprint(2) };
const AT_B: LinkFingerprints = { local: fingerprint(2), remote: fingerprint(1) };

async function expectCode(promise: Promise<unknown>, code: PeerAuthErrorCode): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PeerAuthError);
  expect((error as PeerAuthError).code).toBe(code);
}

function edit(hello: string, change: (fields: Record<string, unknown>) => void): string {
  const fields = JSON.parse(hello) as Record<string, unknown>;
  change(fields);
  return JSON.stringify(fields);
}

describe('hello', () => {
  it('proves the sender device id to the other end of the same connection', async () => {
    const a = await device();
    const b = await device();
    const hello = await createHello(a, AT_A);
    expect(hello.length).toBeLessThan(MAX_PEER_MESSAGE_CHARS);
    await expect(verifyHello(hello, AT_B, b.deviceId)).resolves.toEqual({ deviceId: a.deviceId });
  });

  it('is refused on a different connection', async () => {
    const a = await device();
    const b = await device();
    const hello = await createHello(a, AT_A);
    // Someone in the middle holds a different certificate towards each device.
    await expectCode(
      verifyHello(hello, { local: fingerprint(2), remote: fingerprint(9) }, b.deviceId),
      'BAD_SIGNATURE',
    );
    await expectCode(
      verifyHello(hello, { local: fingerprint(9), remote: fingerprint(1) }, b.deviceId),
      'BAD_SIGNATURE',
    );
  });

  it('is refused when it runs in the wrong direction', async () => {
    const a = await device();
    const b = await device();
    // B's hello handed back to B's peer view, and A's hello checked as if A had received it.
    await expectCode(verifyHello(await createHello(a, AT_B), AT_B, b.deviceId), 'BAD_SIGNATURE');
  });

  it("refuses this device's own hello played back", async () => {
    const a = await device();
    await expectCode(verifyHello(await createHello(a, AT_A), AT_B, a.deviceId), 'OWN_KEY');
  });

  it('refuses a signature made by a different key', async () => {
    const a = await device();
    const b = await device();
    const impostor = await device();
    const forged = await createHello(
      { privateKey: impostor.privateKey, publicKey: a.publicKey },
      AT_A,
    );
    await expectCode(verifyHello(forged, AT_B, b.deviceId), 'BAD_SIGNATURE');
  });

  it('refuses a changed signature or key', async () => {
    const a = await device();
    const b = await device();
    const other = await device();
    const hello = await createHello(a, AT_A);
    const flipped = edit(hello, (f) => {
      const s = f.s as string;
      f.s = (s.startsWith('A') ? 'B' : 'A') + s.slice(1);
    });
    await expectCode(verifyHello(flipped, AT_B, b.deviceId), 'BAD_SIGNATURE');
    const swapped = edit(hello, (f) => {
      f.k = btoa(String.fromCharCode(...other.publicKey));
    });
    await expectCode(verifyHello(swapped, AT_B, b.deviceId), 'BAD_SIGNATURE');
  });

  it('refuses keys that are not P-256', async () => {
    const a = await device();
    const b = await device();
    const big = await device('P-384');
    await expectCode(createHello(big, AT_A), 'BAD_KEY');
    const hello = await createHello(a, AT_A);
    const wrongLength = edit(hello, (f) => {
      f.k = btoa(String.fromCharCode(...big.publicKey));
    });
    await expectCode(verifyHello(wrongLength, AT_B, b.deviceId), 'INVALID_FIELD');
    const garbage = edit(hello, (f) => {
      f.k = btoa(String.fromCharCode(...new Uint8Array(91)));
    });
    await expectCode(verifyHello(garbage, AT_B, b.deviceId), 'BAD_KEY');
  });

  it.each<[string, (f: Record<string, unknown>) => void, PeerAuthErrorCode]>([
    ['another type', (f) => (f.t = 'trust'), 'NOT_A_HELLO'],
    ['another version', (f) => (f.v = 2), 'UNSUPPORTED_VERSION'],
    ['a missing key', (f) => delete f.k, 'INVALID_FIELD'],
    ['a numeric signature', (f) => (f.s = 7), 'INVALID_FIELD'],
    ['a short signature', (f) => (f.s = 'AAAA'), 'INVALID_FIELD'],
    ['a signature that is not base64', (f) => (f.s = '!'.repeat(88)), 'INVALID_FIELD'],
  ])('refuses %s', async (_name, change, code) => {
    const a = await device();
    const b = await device();
    await expectCode(verifyHello(edit(await createHello(a, AT_A), change), AT_B, b.deviceId), code);
  });

  it('refuses text that is not a hello at all', async () => {
    const b = await device();
    for (const text of ['', 'hello', '[]', 'null', '"x"', '{}'])
      await expectCode(verifyHello(text, AT_B, b.deviceId), 'NOT_A_HELLO');
    await expectCode(
      verifyHello(' '.repeat(MAX_PEER_MESSAGE_CHARS + 1), AT_B, b.deviceId),
      'TOO_LONG',
    );
  });

  it('refuses fingerprints of the wrong length', async () => {
    const a = await device();
    await expectCode(
      createHello(a, { local: new Uint8Array(20), remote: fingerprint(2) }),
      'NO_FINGERPRINT',
    );
  });
});

describe('certificateFingerprint', () => {
  const hex = [...fingerprint(5)].map((b) => b.toString(16).padStart(2, '0')).join(':');
  const other = [...fingerprint(6)].map((b) => b.toString(16).padStart(2, '0')).join(':');

  it('reads the fingerprint in either letter case and line ending', () => {
    expect(certificateFingerprint(`v=0\r\na=fingerprint:sha-256 ${hex.toUpperCase()}\r\n`)).toEqual(
      fingerprint(5),
    );
    expect(certificateFingerprint(`v=0\na=fingerprint:SHA-256 ${hex}\n`)).toEqual(fingerprint(5));
  });

  it('accepts the same fingerprint repeated', () => {
    const line = `a=fingerprint:sha-256 ${hex}`;
    expect(
      certificateFingerprint(
        `${line}\r\nm=application\r\n${line.toUpperCase().replace('A=FINGERPRINT:SHA-256', 'a=fingerprint:sha-256')}\r\n`,
      ),
    ).toEqual(fingerprint(5));
  });

  it.each([
    ['none', 'v=0\r\n'],
    ['two different ones', `a=fingerprint:sha-256 ${hex}\r\na=fingerprint:sha-256 ${other}\r\n`],
    ['another hash only', `a=fingerprint:sha-1 ${hex.slice(0, 59)}\r\n`],
    ['a short one', `a=fingerprint:sha-256 ${hex.slice(0, 92)}\r\n`],
    ['a badly grouped one', `a=fingerprint:sha-256 ${hex.replace(':', 'a')}\r\n`],
  ])('refuses %s', (_name, sdp) => {
    expect(() => certificateFingerprint(sdp)).toThrow(PeerAuthError);
  });
});
