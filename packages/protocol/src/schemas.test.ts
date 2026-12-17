import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  MAX_FILE_NAME_BYTES,
  MAX_FILE_SIZE_BYTES,
  ProtocolError,
  announcePacketSchema,
  discoveryPacketSchema,
  errorBodySchema,
  errorStatus,
  fileNameSchema,
  isErrorCode,
  isRetryable,
  manifestSchema,
  offerRequestSchema,
  offerStatusSchema,
  toErrorBody,
} from './index.js';

const DEVICE = '3f2b8c1e-6a4d-4e7b-9c1a-2d5e8f0a1b3c';
const HASH = 'a'.repeat(64);

const announce = {
  type: 'announce',
  version: 1,
  deviceId: DEVICE,
  displayName: 'Laptop',
  platform: 'darwin',
  port: 53318,
  capabilities: ['offer', 'stream-v1'],
};

const file = { fileId: 'file_1', name: 'report.pdf', size: 1024, sha256: HASH };
const offer = {
  version: 1,
  sender: { deviceId: DEVICE, displayName: 'Laptop' },
  manifest: { files: [file] },
};

describe('discovery packets', () => {
  it('accepts a well-formed announcement', () => {
    expect(announcePacketSchema.parse(announce)).toEqual(announce);
  });

  it('strips unknown fields instead of failing, for forward compatibility', () => {
    expect(announcePacketSchema.parse({ ...announce, future: true })).toEqual(announce);
  });

  it.each([
    ['unsupported version', { version: 2 }],
    ['port zero', { port: 0 }],
    ['port above range', { port: 65536 }],
    ['fractional port', { port: 80.5 }],
    ['non-uuid device id', { deviceId: 'not-a-uuid' }],
    ['empty display name', { displayName: '' }],
    ['oversized display name', { displayName: 'x'.repeat(65) }],
    ['control characters in display name', { displayName: 'Lap\u001b[31mtop' }],
    ['too many capabilities', { capabilities: Array.from({ length: 17 }, () => 'x') }],
    ['unknown packet type', { type: 'hello' }],
  ])('rejects %s', (_label, override) => {
    expect(discoveryPacketSchema.safeParse({ ...announce, ...override }).success).toBe(false);
  });

  it('accepts a departure and requires its device id', () => {
    const depart = { type: 'depart', version: 1, deviceId: DEVICE };
    expect(discoveryPacketSchema.parse(depart)).toEqual(depart);
    expect(discoveryPacketSchema.safeParse({ type: 'depart', version: 1 }).success).toBe(false);
  });
});

describe('file names', () => {
  it.each(['report.pdf', 'no extension', '.hidden', 'ünïcödé 文件.txt', 'a'.repeat(255)])(
    'accepts %s',
    (name) => {
      expect(fileNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each([
    ['empty', ''],
    ['dot', '.'],
    ['dot dot', '..'],
    ['parent traversal', '../etc/passwd'],
    ['nested path', 'dir/file.txt'],
    ['absolute path', '/etc/passwd'],
    ['windows path', 'C:\\Windows\\system32'],
    ['backslash traversal', '..\\secret'],
    ['NUL byte', 'safe.txt\u0000.exe'],
    ['newline', 'two\nlines'],
    ['too many characters', 'a'.repeat(256)],
    ['too many bytes', '文'.repeat(100)],
  ])('rejects %s', (_label, name) => {
    expect(fileNameSchema.safeParse(name).success).toBe(false);
  });

  it('measures the limit in UTF-8 bytes, not characters', () => {
    const threeBytesEach = '文'.repeat(Math.floor(MAX_FILE_NAME_BYTES / 3));
    expect(fileNameSchema.safeParse(threeBytesEach).success).toBe(true);
    expect(fileNameSchema.safeParse(`${threeBytesEach}文`).success).toBe(false);
  });
});

describe('offers', () => {
  it('accepts a valid single-file offer, including a zero-byte file', () => {
    expect(offerRequestSchema.safeParse(offer).success).toBe(true);
    const empty = { ...offer, manifest: { files: [{ ...file, size: 0 }] } };
    expect(offerRequestSchema.safeParse(empty).success).toBe(true);
  });

  it.each([
    ['negative size', { size: -1 }],
    ['fractional size', { size: 1.5 }],
    ['size above the cap', { size: MAX_FILE_SIZE_BYTES + 1 }],
    ['uppercase hash', { sha256: 'A'.repeat(64) }],
    ['short hash', { sha256: 'a'.repeat(63) }],
    ['file id with a slash', { fileId: 'a/b' }],
    ['file id with dots', { fileId: '..' }],
    ['empty file id', { fileId: '' }],
  ])('rejects a file with %s', (_label, override) => {
    const manifest = { files: [{ ...file, ...override }] };
    expect(manifestSchema.safeParse(manifest).success).toBe(false);
  });

  it('rejects an empty manifest and more files than the prototype supports', () => {
    expect(manifestSchema.safeParse({ files: [] }).success).toBe(false);
    const two = { files: [file, { ...file, fileId: 'file_2' }] };
    expect(manifestSchema.safeParse(two).success).toBe(false);
  });

  it('rejects another protocol version and a missing sender', () => {
    expect(offerRequestSchema.safeParse({ ...offer, version: 2 }).success).toBe(false);
    expect(offerRequestSchema.safeParse({ version: 1, manifest: offer.manifest }).success).toBe(
      false,
    );
  });

  it('does not carry a sender path through validation', () => {
    const withPath = { ...offer, manifest: { files: [{ ...file, path: '/Users/me/report.pdf' }] } };
    const parsed = offerRequestSchema.parse(withPath);
    expect(parsed.manifest.files[0]).not.toHaveProperty('path');
  });

  it('validates offer status and treats the session token as optional', () => {
    const status = {
      offerId: DEVICE,
      state: 'offered',
      expiresAt: 1_700_000_000_000,
      bytesReceived: 0,
    };
    expect(offerStatusSchema.safeParse(status).success).toBe(true);
    expect(offerStatusSchema.safeParse({ ...status, state: 'paused' }).success).toBe(false);
    expect(offerStatusSchema.safeParse({ ...status, sessionToken: 'short' }).success).toBe(false);
  });
});

describe('errors', () => {
  it('maps every code to an HTTP error status', () => {
    for (const code of Object.keys(ERROR_CODES)) {
      expect(isErrorCode(code)).toBe(true);
      if (!isErrorCode(code)) continue;
      expect(errorStatus(code)).toBeGreaterThanOrEqual(400);
      expect(errorStatus(code)).toBeLessThan(600);
    }
  });

  it('marks only transient conditions as retryable', () => {
    expect(isRetryable('BUSY')).toBe(true);
    expect(isRetryable('TIMEOUT')).toBe(true);
    expect(isRetryable('HASH_MISMATCH')).toBe(false);
    expect(isRetryable('NOT_ACCEPTED')).toBe(false);
  });

  it('round-trips an error body and rejects unknown codes', () => {
    const body = toErrorBody(new ProtocolError('EXPIRED', 'offer has expired'));
    expect(errorBodySchema.parse(body)).toEqual({
      error: { code: 'EXPIRED', message: 'offer has expired' },
    });
    expect(errorBodySchema.safeParse({ error: { code: 'NOPE', message: 'x' } }).success).toBe(
      false,
    );
    expect(isErrorCode('toString')).toBe(false);
  });
});
