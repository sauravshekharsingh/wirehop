import { MAX_PEER_MESSAGE_CHARS, PEER_MESSAGE_VERSION } from './peer-auth.js';

/**
 * Text messages a device accepts from a peer that has already passed the hello check.
 * File bytes travel separately, as binary messages.
 */

export const REJECT_REASONS = [
  'declined',
  'not-paired',
  'busy',
  'too-large',
  'storage',
  'expired',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const FAIL_REASONS = ['hash-mismatch', 'size-mismatch', 'storage'] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

/** The largest file the protocol can describe: 1 TiB. Receivers apply their own lower cap. */
export const MAX_FILE_BYTES = 2 ** 40;
export const MAX_OFFER_NAME_CHARS = 255;
/** The most files that can be offered together and accepted with one answer. */
export const MAX_BATCH_FILES = 64;

/**
 * Several files offered together. Every offer of the batch carries the same id, count and
 * total, and its own position. The receiver is asked once, having been shown the count and
 * the total size, and takes later files of that batch without asking while they stay within
 * both.
 */
export interface OfferBatch {
  readonly id: string;
  /** Files in the batch: 2 to MAX_BATCH_FILES. */
  readonly count: number;
  /** Bytes of all files together. */
  readonly totalBytes: number;
  /** Position of this file, from 0. */
  readonly index: number;
}
const HASH_BYTES = 32;

export type PeerMessage =
  /** Whether the sender has this device in its paired list. Informational; grants nothing. */
  | { readonly type: 'trust'; readonly paired: boolean }
  /** "I would like to send you this file." Needs the receiver's explicit acceptance. */
  | {
      readonly type: 'offer';
      readonly id: string;
      readonly name: string;
      readonly size: number;
      readonly batch?: OfferBatch;
    }
  | { readonly type: 'accept'; readonly id: string }
  | { readonly type: 'reject'; readonly id: string; readonly reason: RejectReason }
  /** Either side stops a transfer or withdraws an offer. */
  | { readonly type: 'cancel'; readonly id: string }
  /** Receiver: this many bytes are safely stored. Lets the sender send more. */
  | { readonly type: 'ack'; readonly id: string; readonly bytes: number }
  /**
   * Receiver, on a new link after the old one dropped: this many bytes are safely stored;
   * continue from there. The sender answers with file bytes, or with `cancel`.
   */
  | { readonly type: 'resume'; readonly id: string; readonly bytes: number }
  /** Sender: all bytes are sent; this is their SHA-256. */
  | { readonly type: 'done'; readonly id: string; readonly sha256: Uint8Array }
  /** Receiver: size and hash matched and the file is stored. */
  | { readonly type: 'received'; readonly id: string }
  | { readonly type: 'fail'; readonly id: string; readonly reason: FailReason };

export type PeerMessageErrorCode =
  'TOO_LONG' | 'NOT_A_MESSAGE' | 'UNSUPPORTED_VERSION' | 'UNKNOWN_TYPE' | 'INVALID_FIELD';

export class PeerMessageError extends Error {
  readonly code: PeerMessageErrorCode;
  constructor(code: PeerMessageErrorCode, message: string) {
    super(message);
    this.name = 'PeerMessageError';
    this.code = code;
  }
}

const TRANSFER_ID = /^[A-Za-z0-9_-]{22}$/;
const BASE64_HASH = /^[A-Za-z0-9+/]{43}=$/;

export function isTransferId(value: unknown): value is string {
  return typeof value === 'string' && TRANSFER_ID.test(value);
}

/** A fresh transfer id: 16 random bytes, URL-safe base64. */
export function newTransferId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function encodeTrustStatus(paired: boolean): string {
  return encodePeerMessage({ type: 'trust', paired });
}

export function encodePeerMessage(message: PeerMessage): string {
  const v = PEER_MESSAGE_VERSION;
  switch (message.type) {
    case 'trust':
      return JSON.stringify({ v, t: 'trust', p: message.paired });
    case 'offer':
      return JSON.stringify({
        v,
        t: 'offer',
        i: message.id,
        n: message.name,
        z: message.size,
        ...(message.batch === undefined
          ? {}
          : {
              g: message.batch.id,
              c: message.batch.count,
              y: message.batch.totalBytes,
              k: message.batch.index,
            }),
      });
    case 'accept':
    case 'cancel':
    case 'received':
      return JSON.stringify({ v, t: message.type, i: message.id });
    case 'reject':
    case 'fail':
      return JSON.stringify({ v, t: message.type, i: message.id, r: message.reason });
    case 'ack':
    case 'resume':
      return JSON.stringify({ v, t: message.type, i: message.id, b: message.bytes });
    case 'done':
      return JSON.stringify({
        v,
        t: 'done',
        i: message.id,
        h: btoa(String.fromCharCode(...message.sha256)),
      });
  }
}

function invalid(what: string): PeerMessageError {
  return new PeerMessageError('INVALID_FIELD', `bad ${what}`);
}

function byteCount(value: unknown, what: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_FILE_BYTES
  )
    throw invalid(what);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) throw invalid(what);
  return found;
}

export function decodePeerMessage(text: string): PeerMessage {
  if (text.length > MAX_PEER_MESSAGE_CHARS)
    throw new PeerMessageError('TOO_LONG', 'message is too long');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PeerMessageError('NOT_A_MESSAGE', 'message is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new PeerMessageError('NOT_A_MESSAGE', 'message is not an object');
  const m = parsed as Record<string, unknown>;
  if (m.v !== PEER_MESSAGE_VERSION)
    throw new PeerMessageError('UNSUPPORTED_VERSION', 'unsupported message version');

  if (m.t === 'trust') {
    if (typeof m.p !== 'boolean') throw invalid('trust status');
    return { type: 'trust', paired: m.p };
  }
  if (typeof m.t !== 'string') throw new PeerMessageError('UNKNOWN_TYPE', 'unknown message type');
  const known = [
    'offer',
    'accept',
    'reject',
    'cancel',
    'ack',
    'resume',
    'done',
    'received',
    'fail',
  ] as const;
  const type = known.find((candidate) => candidate === m.t);
  if (type === undefined) throw new PeerMessageError('UNKNOWN_TYPE', 'unknown message type');
  if (!isTransferId(m.i)) throw invalid('transfer id');
  const id = m.i;

  switch (type) {
    case 'offer': {
      if (typeof m.n !== 'string' || m.n.length === 0 || m.n.length > MAX_OFFER_NAME_CHARS)
        throw invalid('file name');
      const size = byteCount(m.z, 'file size');
      if (m.g === undefined && m.c === undefined && m.y === undefined && m.k === undefined)
        return { type, id, name: m.n, size };
      // A batch is described completely or not at all.
      if (!isTransferId(m.g)) throw invalid('batch id');
      if (typeof m.c !== 'number' || !Number.isInteger(m.c) || m.c < 2 || m.c > MAX_BATCH_FILES)
        throw invalid('batch count');
      if (typeof m.k !== 'number' || !Number.isInteger(m.k) || m.k < 0 || m.k >= m.c)
        throw invalid('batch position');
      if (
        typeof m.y !== 'number' ||
        !Number.isSafeInteger(m.y) ||
        m.y < size ||
        m.y > MAX_FILE_BYTES * MAX_BATCH_FILES
      )
        throw invalid('batch size');
      return {
        type,
        id,
        name: m.n,
        size,
        batch: { id: m.g, count: m.c, totalBytes: m.y, index: m.k },
      };
    }
    case 'accept':
    case 'cancel':
    case 'received':
      return { type, id };
    case 'reject':
      return { type, id, reason: oneOf(m.r, REJECT_REASONS, 'reason') };
    case 'fail':
      return { type, id, reason: oneOf(m.r, FAIL_REASONS, 'reason') };
    case 'ack':
    case 'resume':
      return { type, id, bytes: byteCount(m.b, 'byte count') };
    case 'done': {
      if (typeof m.h !== 'string' || !BASE64_HASH.test(m.h)) throw invalid('hash');
      const sha256 = Uint8Array.from(atob(m.h), (c) => c.charCodeAt(0));
      if (sha256.byteLength !== HASH_BYTES) throw invalid('hash');
      return { type, id, sha256 };
    }
  }
}
