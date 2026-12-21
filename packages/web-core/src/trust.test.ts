import { describe, expect, it } from 'vitest';
import {
  MAX_DEVICE_NAME_CHARS,
  MAX_TRUSTED_DEVICES,
  TrustListFullError,
  cleanDeviceName,
  findTrusted,
  parseTrustRecord,
  withTrusted,
  withoutTrusted,
} from './trust.js';
import type { TrustRecord } from './trust.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function id(n: number): string {
  return (ALPHABET[n % 32] ?? 'A') + (ALPHABET[Math.floor(n / 32) % 32] ?? 'A') + 'A'.repeat(50);
}
function record(n: number, name = `Device ${n}`): TrustRecord {
  return { deviceId: id(n), name, pairedAt: 1_000 + n };
}

describe('cleanDeviceName', () => {
  it('trims, collapses spaces and removes control characters', () => {
    expect(cleanDeviceName('  Kitchen \t tablet\n')).toBe('Kitchen tablet');
    expect(cleanDeviceName('a\u0000b‮c')).toBe('a b c');
  });

  it('falls back to a default when nothing is left', () => {
    expect(cleanDeviceName('')).toBe('Unnamed device');
    expect(cleanDeviceName(' \u0007 ')).toBe('Unnamed device');
  });

  it('limits the length without splitting a character', () => {
    const cleaned = cleanDeviceName('😀'.repeat(MAX_DEVICE_NAME_CHARS + 5));
    expect([...cleaned]).toHaveLength(MAX_DEVICE_NAME_CHARS);
    expect(cleanDeviceName(cleaned)).toBe(cleaned);
  });
});

describe('parseTrustRecord', () => {
  it('accepts a well-formed record and drops extra fields', () => {
    expect(parseTrustRecord({ ...record(1), extra: true })).toEqual(record(1));
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['a short id', { ...record(1), deviceId: 'ABC' }],
    ['a lower-case id', { ...record(1), deviceId: id(1).toLowerCase() }],
    ['a name with a control character', { ...record(1), name: 'a\u0000b' }],
    ['an over-long name', { ...record(1), name: 'x'.repeat(MAX_DEVICE_NAME_CHARS + 1) }],
    ['a missing name', { deviceId: id(1), pairedAt: 1 }],
    ['a fractional time', { ...record(1), pairedAt: 1.5 }],
    ['a negative time', { ...record(1), pairedAt: -1 }],
  ])('rejects %s', (_name, value) => {
    expect(parseTrustRecord(value)).toBeUndefined();
  });
});

describe('trust list', () => {
  it('adds, finds and removes', () => {
    const list = withTrusted(withTrusted([], record(1)), record(2));
    expect(findTrusted(list, id(2))).toEqual(record(2));
    expect(findTrusted(list, id(3))).toBeUndefined();
    expect(withoutTrusted(list, id(1))).toEqual([record(2)]);
    expect(withoutTrusted(list, id(9))).toEqual(list);
  });

  it('replaces the record for a device paired again', () => {
    const list = withTrusted([record(1), record(2)], record(1, 'Renamed'));
    expect(list).toHaveLength(2);
    expect(findTrusted(list, id(1))?.name).toBe('Renamed');
  });

  it('refuses an invalid record', () => {
    expect(() => withTrusted([], { ...record(1), deviceId: 'nope' })).toThrow(TypeError);
  });

  it('holds a bounded number of devices', () => {
    let list: TrustRecord[] = [];
    for (let n = 0; n < MAX_TRUSTED_DEVICES; n += 1) list = withTrusted(list, record(n));
    expect(list).toHaveLength(MAX_TRUSTED_DEVICES);
    expect(() => withTrusted(list, record(MAX_TRUSTED_DEVICES))).toThrow(TrustListFullError);
    // Pairing again with a device already in the list is still possible when full.
    expect(withTrusted(list, record(0, 'Again'))).toHaveLength(MAX_TRUSTED_DEVICES);
  });
});
