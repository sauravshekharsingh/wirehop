import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ProtocolError,
  type FileEntry,
  type Manifest,
  type OfferRequest,
  type OfferStatus,
  type TransferState,
} from '@wirehop/protocol';
import type { Clock } from '../clock.js';
import { LIMITS } from '../limits.js';
import { assertTransition, isTerminal } from '../state-machine.js';

/** What the local user (and the control API) may see about an incoming offer. No credentials. */
export interface IncomingOfferView {
  offerId: string;
  senderDeviceId: string;
  senderName: string;
  remoteAddress: string;
  files: FileEntry[];
  totalBytes: number;
  state: TransferState;
  reason?: string;
  createdAt: number;
  expiresAt: number;
  bytesReceived: number;
  startedAt?: number;
  finishedAt?: number;
  finalPath?: string;
}

interface OfferRecord {
  offerId: string;
  offerSecret: string;
  idempotencyRef: string;
  sender: OfferRequest['sender'];
  remoteAddress: string;
  manifest: Manifest;
  state: TransferState;
  reason?: string;
  createdAt: number;
  expiresAt: number;
  sessionToken?: string;
  sessionExpiresAt?: number;
  bytesReceived: number;
  startedAt?: number;
  finishedAt?: number;
  finalPath?: string;
  abort?: AbortController;
}

export interface OfferManagerOptions {
  clock: Clock;
  offerTtlMs?: number;
  sessionTtlMs?: number;
  maxPending?: number;
  maxPendingPerAddress?: number;
  maxRecords?: number;
}

export interface CreatedOffer {
  offer: IncomingOfferView;
  offerSecret: string;
  /** False when an idempotent replay returned an existing offer. */
  created: boolean;
}

export interface BegunUpload {
  file: FileEntry;
  /** Aborted when the transfer is cancelled, expires or the daemon stops. */
  signal: AbortSignal;
}

const MIN_PREFIX_LENGTH = 4;

function newCredential(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison. Hashing first makes the inputs equal length. */
function credentialsEqual(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Receiver-side record of incoming offers and the only place their state
 * changes. The rule everything else leans on: no session token exists, and no
 * upload can begin, until the local user has explicitly accepted the offer.
 */
export class OfferManager {
  private readonly records = new Map<string, OfferRecord>();
  private readonly byIdempotencyRef = new Map<string, string>();
  private readonly clock: Clock;
  private readonly offerTtlMs: number;
  private readonly sessionTtlMs: number;
  private readonly maxPending: number;
  private readonly maxPendingPerAddress: number;
  private readonly maxRecords: number;

  constructor(options: OfferManagerOptions) {
    this.clock = options.clock;
    this.offerTtlMs = options.offerTtlMs ?? LIMITS.offerTtlMs;
    this.sessionTtlMs = options.sessionTtlMs ?? LIMITS.sessionTtlMs;
    this.maxPending = options.maxPending ?? LIMITS.maxPendingOffers;
    this.maxPendingPerAddress = options.maxPendingPerAddress ?? LIMITS.maxPendingOffersPerAddress;
    this.maxRecords = options.maxRecords ?? LIMITS.maxOfferRecords;
  }

  // --- Called by the peer API (remote, untrusted) ---------------------------

  /**
   * Registers an offer. Repeating a request with the same idempotency key
   * returns the original offer unchanged: a replay can never reset or advance
   * its state, so it cannot be used to get around consent.
   */
  create(request: OfferRequest, idempotencyKey: string, remoteAddress: string): CreatedOffer {
    this.sweep();
    const idempotencyRef = `${request.sender.deviceId}:${idempotencyKey}`;
    const existingId = this.byIdempotencyRef.get(idempotencyRef);
    const existing = existingId ? this.records.get(existingId) : undefined;
    if (existing) {
      if (!isDeepStrictEqual(existing.manifest, request.manifest)) {
        throw new ProtocolError(
          'CONFLICT',
          'idempotency key was already used for a different offer',
        );
      }
      return { offer: this.view(existing), offerSecret: existing.offerSecret, created: false };
    }

    let pending = 0;
    let pendingFromAddress = 0;
    for (const record of this.records.values()) {
      if (record.state !== 'offered') continue;
      pending += 1;
      if (record.remoteAddress === remoteAddress) pendingFromAddress += 1;
    }
    if (pending >= this.maxPending || pendingFromAddress >= this.maxPendingPerAddress) {
      throw new ProtocolError('BUSY', 'too many pending offers');
    }
    this.makeRoom();

    const now = this.clock.now();
    const record: OfferRecord = {
      offerId: randomUUID(),
      offerSecret: newCredential(),
      idempotencyRef,
      sender: request.sender,
      remoteAddress,
      manifest: request.manifest,
      state: 'offered',
      createdAt: now,
      expiresAt: now + this.offerTtlMs,
      bytesReceived: 0,
    };
    this.records.set(record.offerId, record);
    this.byIdempotencyRef.set(idempotencyRef, record.offerId);
    return { offer: this.view(record), offerSecret: record.offerSecret, created: true };
  }

  /** The sender polling its own offer. The session token appears only once accepted. */
  statusForSender(offerId: string, offerSecret: string): OfferStatus {
    const record = this.mustGet(offerId);
    if (!credentialsEqual(offerSecret, record.offerSecret)) {
      throw new ProtocolError('UNAUTHORIZED', 'invalid offer credential');
    }
    this.refresh(record);
    return {
      offerId: record.offerId,
      state: record.state,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      expiresAt: record.expiresAt,
      bytesReceived: record.bytesReceived,
      ...(record.state === 'accepted' && record.sessionToken
        ? { sessionToken: record.sessionToken }
        : {}),
    };
  }

  /**
   * Authorises the start of an upload and moves the offer to `transferring`.
   * Throws before any state change if the offer was not accepted, the token is
   * wrong, the file is not in the manifest or the declared length differs.
   */
  beginUpload(
    offerId: string,
    sessionToken: string,
    fileId: string,
    contentLength: number,
  ): BegunUpload {
    const record = this.mustGet(offerId);
    this.refresh(record);
    switch (record.state) {
      case 'accepted':
        break;
      case 'offered':
        throw new ProtocolError('NOT_ACCEPTED', 'offer has not been accepted');
      case 'rejected':
        throw new ProtocolError('REJECTED', 'offer was rejected');
      case 'expired':
        throw new ProtocolError('EXPIRED', 'offer has expired');
      case 'cancelled':
        throw new ProtocolError('CANCELLED', 'transfer was cancelled');
      default:
        throw new ProtocolError('CONFLICT', `transfer is already ${record.state}`);
    }
    if (!record.sessionToken || !credentialsEqual(sessionToken, record.sessionToken)) {
      throw new ProtocolError('UNAUTHORIZED', 'invalid session token');
    }
    const file = record.manifest.files.find((entry) => entry.fileId === fileId);
    if (!file) throw new ProtocolError('NOT_FOUND', 'file is not part of this transfer');
    if (contentLength !== file.size) {
      throw new ProtocolError('SIZE_MISMATCH', 'content length does not match the offered size');
    }
    record.abort = new AbortController();
    this.transition(record, 'transferring');
    record.startedAt = this.clock.now();
    return { file, signal: record.abort.signal };
  }

  /** The sender withdrawing its offer, authorised by either of its credentials. */
  cancelBySender(offerId: string, credential: string): IncomingOfferView {
    const record = this.mustGet(offerId);
    const authorised =
      credentialsEqual(credential, record.offerSecret) ||
      (record.sessionToken !== undefined && credentialsEqual(credential, record.sessionToken));
    if (!authorised) throw new ProtocolError('UNAUTHORIZED', 'invalid credential');
    return this.cancel(record, 'cancelled by sender');
  }

  // --- Called by the upload handler -----------------------------------------

  recordProgress(offerId: string, bytesReceived: number): void {
    const record = this.records.get(offerId);
    if (record && record.state === 'transferring') record.bytesReceived = bytesReceived;
  }

  /** All bytes arrived; the receiver is checking the hash and committing. */
  markVerifying(offerId: string): void {
    const record = this.mustGet(offerId);
    this.transition(record, 'verifying');
  }

  complete(offerId: string, finalPath: string, bytes: number): IncomingOfferView {
    const record = this.mustGet(offerId);
    record.bytesReceived = bytes;
    record.finalPath = finalPath;
    this.transition(record, 'completed');
    return this.view(record);
  }

  /** Marks a transfer failed unless it already reached a terminal state. */
  fail(offerId: string, reason: string): void {
    const record = this.records.get(offerId);
    if (!record || isTerminal(record.state)) return;
    this.transition(record, 'failed', reason);
  }

  // --- Called by the local control API (trusted local user) ------------------

  list(): IncomingOfferView[] {
    this.sweep();
    return [...this.records.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((record) => this.view(record));
  }

  get(offerId: string): IncomingOfferView | undefined {
    const record = this.records.get(offerId);
    if (!record) return undefined;
    this.refresh(record);
    return this.view(record);
  }

  /** Resolves a full offer id or an unambiguous prefix typed by the local user. */
  resolveId(reference: string): string {
    if (this.records.has(reference)) return reference;
    const needle = reference.toLowerCase();
    const matches =
      needle.length >= MIN_PREFIX_LENGTH
        ? [...this.records.keys()].filter((id) => id.startsWith(needle))
        : [];
    if (matches.length > 1) {
      throw new ProtocolError('CONFLICT', `offer reference "${reference}" is ambiguous`);
    }
    const match = matches[0];
    if (!match) throw new ProtocolError('NOT_FOUND', 'no such offer');
    return match;
  }

  /** Explicit consent. This is the only place a session token is created. */
  accept(offerId: string): IncomingOfferView {
    const record = this.mustGet(offerId);
    this.refresh(record);
    this.requireOffered(record);
    this.transition(record, 'accepted');
    record.sessionToken = newCredential();
    record.sessionExpiresAt = this.clock.now() + this.sessionTtlMs;
    return this.view(record);
  }

  reject(offerId: string): IncomingOfferView {
    const record = this.mustGet(offerId);
    this.refresh(record);
    this.requireOffered(record);
    this.transition(record, 'rejected', 'rejected by receiver');
    return this.view(record);
  }

  cancelLocal(offerId: string): IncomingOfferView {
    return this.cancel(this.mustGet(offerId), 'cancelled by receiver');
  }

  /** Expires overdue offers and sessions. Also applied lazily on every access. */
  sweep(): void {
    for (const record of this.records.values()) this.refresh(record);
  }

  /** Fails every transfer in progress, for example when the daemon is stopping. */
  abortAll(reason: string): void {
    for (const record of this.records.values()) {
      if (record.state === 'transferring') this.transition(record, 'failed', reason);
    }
  }

  // --- Internals -------------------------------------------------------------

  private cancel(record: OfferRecord, reason: string): IncomingOfferView {
    this.refresh(record);
    // Cancelling something already finished is a no-op, so retries are harmless.
    if (isTerminal(record.state)) return this.view(record);
    if (record.state === 'verifying') {
      throw new ProtocolError(
        'CONFLICT',
        'transfer is being finalised and can no longer be cancelled',
      );
    }
    this.transition(record, 'cancelled', reason);
    return this.view(record);
  }

  private requireOffered(record: OfferRecord): void {
    if (record.state === 'offered') return;
    if (record.state === 'expired') throw new ProtocolError('EXPIRED', 'offer has expired');
    throw new ProtocolError('CONFLICT', `offer is already ${record.state}`);
  }

  private refresh(record: OfferRecord): void {
    const now = this.clock.now();
    if (record.state === 'offered' && now >= record.expiresAt) {
      this.transition(record, 'expired', 'offer expired before it was accepted');
    } else if (
      record.state === 'accepted' &&
      record.sessionExpiresAt !== undefined &&
      now >= record.sessionExpiresAt
    ) {
      this.transition(record, 'expired', 'accepted, but the upload did not start in time');
    }
  }

  private transition(record: OfferRecord, to: TransferState, reason?: string): void {
    assertTransition(record.state, to);
    record.state = to;
    if (reason !== undefined) record.reason = reason;
    if (to !== 'accepted') {
      // The session token is only valid while waiting for the upload to start.
      delete record.sessionToken;
      delete record.sessionExpiresAt;
    }
    if (isTerminal(to)) {
      record.finishedAt = this.clock.now();
      if (to !== 'completed') record.abort?.abort();
      delete record.abort;
    }
  }

  /** Drops the oldest finished records when the table is full. */
  private makeRoom(): void {
    if (this.records.size < this.maxRecords) return;
    const finished = [...this.records.values()]
      .filter((record) => isTerminal(record.state))
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const record of finished) {
      if (this.records.size < this.maxRecords) break;
      this.records.delete(record.offerId);
      this.byIdempotencyRef.delete(record.idempotencyRef);
    }
    if (this.records.size >= this.maxRecords) {
      throw new ProtocolError('BUSY', 'too many active transfers');
    }
  }

  private mustGet(offerId: string): OfferRecord {
    const record = this.records.get(offerId);
    if (!record) throw new ProtocolError('NOT_FOUND', 'no such offer');
    return record;
  }

  private view(record: OfferRecord): IncomingOfferView {
    return {
      offerId: record.offerId,
      senderDeviceId: record.sender.deviceId,
      senderName: record.sender.displayName,
      remoteAddress: record.remoteAddress,
      files: record.manifest.files.map((file) => ({ ...file })),
      totalBytes: record.manifest.files.reduce((sum, file) => sum + file.size, 0),
      state: record.state,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      bytesReceived: record.bytesReceived,
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
      ...(record.finalPath !== undefined ? { finalPath: record.finalPath } : {}),
    };
  }
}
