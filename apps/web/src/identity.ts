import { deviceIdFromPublicKey } from '@wirehop/web-core';
import { IDENTITY_STORE, openDatabase, transact } from './storage.js';

/**
 * The device's long-lived identity: an ECDSA P-256 key pair whose private half the browser
 * holds as non-extractable, so page code (ours or injected) cannot read it out.
 */
export interface Identity {
  readonly keyPair: CryptoKeyPair;
  readonly publicKey: Uint8Array;
  readonly deviceId: string;
  /** True when the key was generated in this page load. */
  readonly created: boolean;
  /** False when the browser refused to store the key; the identity then lasts until reload. */
  readonly persisted: boolean;
}

const KEY = 'device-key';

function isKeyPair(value: unknown): value is CryptoKeyPair {
  if (typeof value !== 'object' || value === null) return false;
  const pair = value as Partial<CryptoKeyPair>;
  return (
    pair.privateKey instanceof CryptoKey &&
    pair.publicKey instanceof CryptoKey &&
    pair.privateKey.algorithm.name === 'ECDSA' &&
    !pair.privateKey.extractable
  );
}

export async function loadOrCreateIdentity(): Promise<Identity> {
  let database: IDBDatabase | undefined;
  let stored: unknown;
  try {
    database = await openDatabase();
    stored = await transact(
      database,
      IDENTITY_STORE,
      'readonly',
      (store) => store.get(KEY) as IDBRequest<unknown>,
    );
  } catch {
    database = undefined;
  }

  let keyPair: CryptoKeyPair;
  let created = false;
  let persisted = database !== undefined;
  if (isKeyPair(stored)) {
    keyPair = stored;
  } else {
    keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    created = true;
    if (database !== undefined) {
      try {
        await transact(database, IDENTITY_STORE, 'readwrite', (store) => store.put(keyPair, KEY));
      } catch {
        persisted = false;
      }
    }
  }
  database?.close();

  const publicKey = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
  return {
    keyPair,
    publicKey,
    deviceId: await deviceIdFromPublicKey(publicKey),
    created,
    persisted,
  };
}
