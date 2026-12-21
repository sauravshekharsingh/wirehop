import { isDeviceId } from './device-id.js';

/** A device the user has paired with, after comparing its fingerprint. */
export interface TrustRecord {
  readonly deviceId: string;
  /** Chosen by the local user. Never taken from the other device. */
  readonly name: string;
  /** Milliseconds since the epoch. */
  readonly pairedAt: number;
}

export const MAX_TRUSTED_DEVICES = 64;
export const MAX_DEVICE_NAME_CHARS = 40;
const DEFAULT_NAME = 'Unnamed device';

export class TrustListFullError extends Error {
  constructor() {
    super(`No more than ${MAX_TRUSTED_DEVICES} paired devices are kept. Unpair one first.`);
    this.name = 'TrustListFullError';
  }
}

/** Makes a typed name safe to store and show: no control characters, bounded length. */
export function cleanDeviceName(input: string): string {
  const cleaned = input.replace(/\p{C}/gu, ' ').replace(/\s+/gu, ' ').trim();
  const short = [...cleaned].slice(0, MAX_DEVICE_NAME_CHARS).join('').trim();
  return short === '' ? DEFAULT_NAME : short;
}

/** Validates a record read back from storage. Returns undefined for anything unexpected. */
export function parseTrustRecord(value: unknown): TrustRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!isDeviceId(record.deviceId)) return undefined;
  if (typeof record.name !== 'string' || record.name !== cleanDeviceName(record.name))
    return undefined;
  if (
    typeof record.pairedAt !== 'number' ||
    !Number.isSafeInteger(record.pairedAt) ||
    record.pairedAt < 0
  )
    return undefined;
  return { deviceId: record.deviceId, name: record.name, pairedAt: record.pairedAt };
}

export function findTrusted(
  records: readonly TrustRecord[],
  deviceId: string,
): TrustRecord | undefined {
  return records.find((record) => record.deviceId === deviceId);
}

/** Returns a new list with the record added, replacing any record for the same device. */
export function withTrusted(records: readonly TrustRecord[], record: TrustRecord): TrustRecord[] {
  const checked = parseTrustRecord(record);
  if (checked === undefined) throw new TypeError('not a valid trust record');
  const others = records.filter((existing) => existing.deviceId !== checked.deviceId);
  if (others.length >= MAX_TRUSTED_DEVICES) throw new TrustListFullError();
  return [...others, checked];
}

export function withoutTrusted(records: readonly TrustRecord[], deviceId: string): TrustRecord[] {
  return records.filter((record) => record.deviceId !== deviceId);
}
