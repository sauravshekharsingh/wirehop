import { base32Encode } from './base32.js';

/** A device id is the base32 SHA-256 of the device's public key: 52 characters. */
export const DEVICE_ID_LENGTH = 52;
const DEVICE_ID_PATTERN = /^[A-Z2-7]{52}$/;

export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}

/**
 * Derives the device id from a public key in DER SubjectPublicKeyInfo form.
 * The id is also the fingerprint that people compare when pairing.
 */
export async function deviceIdFromPublicKey(spki: Uint8Array): Promise<string> {
  if (spki.byteLength === 0) throw new TypeError('public key is empty');
  const digest = await crypto.subtle.digest('SHA-256', spki as Uint8Array<ArrayBuffer>);
  return base32Encode(new Uint8Array(digest));
}

/** Formats a device id for reading aloud and comparing: 13 groups of four. */
export function formatDeviceId(deviceId: string): string {
  if (!isDeviceId(deviceId)) throw new TypeError('not a device id');
  return (deviceId.match(/.{4}/g) ?? []).join('-');
}
