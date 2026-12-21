import { deviceIdFromPublicKey } from './device-id.js';

/**
 * Ties a device's long-lived identity key to one WebRTC connection.
 *
 * WebRTC encrypts each connection with a fresh certificate, and the setup codes that carry the
 * certificate fingerprints prove nothing about who made them. So as the first message on the
 * data channel each side sends a "hello": its public key and a signature, made with its
 * identity key, over both certificate fingerprints of this connection as that side sees them.
 * Someone who sits in the middle holds a different certificate towards each device, so the
 * fingerprints the two devices sign do not match and the check fails.
 *
 * This composes standard primitives (ECDSA P-256 with SHA-256 from WebCrypto, DTLS from the
 * browser) but the composition is our own and has had no independent security review.
 */

export type PeerAuthErrorCode =
  | 'TOO_LONG'
  | 'NOT_A_HELLO'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_FIELD'
  | 'BAD_KEY'
  | 'BAD_SIGNATURE'
  | 'OWN_KEY'
  | 'NO_FINGERPRINT';

export class PeerAuthError extends Error {
  readonly code: PeerAuthErrorCode;
  constructor(code: PeerAuthErrorCode, message: string) {
    super(message);
    this.name = 'PeerAuthError';
    this.code = code;
  }
}

export const PEER_MESSAGE_VERSION = 1;
export const MAX_PEER_MESSAGE_CHARS = 1024;

const CONTEXT = 'wirehop-link-auth-v1';
const FINGERPRINT_BYTES = 32;
/** A P-256 public key in SubjectPublicKeyInfo form is always this long. */
const PUBLIC_KEY_BYTES = 91;
/** WebCrypto ECDSA P-256 signatures are r and s, 32 bytes each. */
const SIGNATURE_BYTES = 64;
const BASE64 = /^[A-Za-z0-9+/]{1,172}={0,2}$/;
const ECDSA_KEY = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface LinkFingerprints {
  /** SHA-256 fingerprint of this device's certificate for the connection. */
  readonly local: Uint8Array;
  /** SHA-256 fingerprint the other device's certificate must have. */
  readonly remote: Uint8Array;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: unknown, bytes: number, what: string): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || !BASE64.test(text) || text.length % 4 !== 0)
    throw new PeerAuthError('INVALID_FIELD', `bad ${what} encoding`);
  let decoded: string;
  try {
    decoded = atob(text);
  } catch {
    throw new PeerAuthError('INVALID_FIELD', `bad ${what} encoding`);
  }
  if (decoded.length !== bytes) throw new PeerAuthError('INVALID_FIELD', `bad ${what} length`);
  const out = new Uint8Array(new ArrayBuffer(bytes));
  for (let i = 0; i < bytes; i += 1) out[i] = decoded.charCodeAt(i);
  return out;
}

/**
 * Reads the SHA-256 certificate fingerprint out of a session description. A description that
 * names no fingerprint, or two different ones, is refused: the signature must cover exactly
 * the certificate the browser will insist on.
 */
export function certificateFingerprint(sdp: string): Uint8Array {
  const found = new Set<string>();
  for (const match of sdp.matchAll(/^a=fingerprint:sha-256 ([0-9A-Fa-f:]{95})\r?$/gim))
    found.add((match[1] ?? '').toUpperCase());
  const [only] = [...found];
  if (found.size !== 1 || only === undefined)
    throw new PeerAuthError('NO_FINGERPRINT', 'expected exactly one certificate fingerprint');
  const bytes = only
    .split(':')
    .map((pair) => (/^[0-9A-F]{2}$/.test(pair) ? parseInt(pair, 16) : NaN));
  if (bytes.length !== FINGERPRINT_BYTES || bytes.some((byte) => Number.isNaN(byte)))
    throw new PeerAuthError('NO_FINGERPRINT', 'certificate fingerprint is malformed');
  return Uint8Array.from(bytes);
}

/** The bytes a device signs: a fixed label, then its own fingerprint, then the other's. */
function transcript(signer: Uint8Array, verifier: Uint8Array): Uint8Array<ArrayBuffer> {
  if (signer.byteLength !== FINGERPRINT_BYTES || verifier.byteLength !== FINGERPRINT_BYTES)
    throw new PeerAuthError('NO_FINGERPRINT', 'certificate fingerprint has the wrong length');
  const label = new TextEncoder().encode(CONTEXT);
  const out = new Uint8Array(new ArrayBuffer(label.byteLength + 1 + 2 * FINGERPRINT_BYTES));
  out.set(label, 0);
  out.set(signer, label.byteLength + 1);
  out.set(verifier, label.byteLength + 1 + FINGERPRINT_BYTES);
  return out;
}

/** Builds the first message a device sends on a new connection. */
export async function createHello(
  identity: { readonly privateKey: CryptoKey; readonly publicKey: Uint8Array },
  link: LinkFingerprints,
): Promise<string> {
  if (identity.publicKey.byteLength !== PUBLIC_KEY_BYTES)
    throw new PeerAuthError('BAD_KEY', 'identity key is not a P-256 public key');
  const signature = await crypto.subtle.sign(
    ECDSA_SIGN,
    identity.privateKey,
    transcript(link.local, link.remote),
  );
  return JSON.stringify({
    v: PEER_MESSAGE_VERSION,
    t: 'hello',
    k: toBase64(identity.publicKey),
    s: toBase64(new Uint8Array(signature)),
  });
}

/**
 * Checks the other device's hello against this device's view of the connection and returns
 * the device id it proved. Throws PeerAuthError on anything else.
 */
export async function verifyHello(
  text: string,
  link: LinkFingerprints,
  ownDeviceId: string,
): Promise<{ readonly deviceId: string }> {
  if (text.length > MAX_PEER_MESSAGE_CHARS)
    throw new PeerAuthError('TOO_LONG', 'hello is too long');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PeerAuthError('NOT_A_HELLO', 'first message is not a hello');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new PeerAuthError('NOT_A_HELLO', 'first message is not a hello');
  const hello = parsed as Record<string, unknown>;
  if (hello.t !== 'hello') throw new PeerAuthError('NOT_A_HELLO', 'first message is not a hello');
  if (hello.v !== PEER_MESSAGE_VERSION)
    throw new PeerAuthError('UNSUPPORTED_VERSION', 'the other device uses a different version');
  const publicKey = fromBase64(hello.k, PUBLIC_KEY_BYTES, 'public key');
  const signature = fromBase64(hello.s, SIGNATURE_BYTES, 'signature');

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('spki', publicKey, ECDSA_KEY, false, ['verify']);
  } catch {
    throw new PeerAuthError('BAD_KEY', 'public key is not a valid P-256 key');
  }
  const deviceId = await deviceIdFromPublicKey(publicKey);
  // A device never talks to itself; this also refuses our own hello played back to us.
  if (deviceId === ownDeviceId)
    throw new PeerAuthError('OWN_KEY', "the other device presented this device's key");

  // The other device signed (its fingerprint, ours); from here that is (remote, local).
  const valid = await crypto.subtle.verify(
    ECDSA_SIGN,
    key,
    signature,
    transcript(link.remote, link.local),
  );
  if (!valid) throw new PeerAuthError('BAD_SIGNATURE', 'signature does not match this connection');
  return { deviceId };
}
