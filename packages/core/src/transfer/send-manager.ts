import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { basename } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MAX_FILE_SIZE_BYTES,
  MAX_JSON_BODY_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  cancelResultSchema,
  isRetryable,
  offerCreatedSchema,
  offerRequestSchema,
  offerStatusSchema,
  uploadResultSchema,
  type OfferCreated,
  type OfferRequest,
  type OfferStatus,
} from '@wirehop/protocol';
import type { Clock } from '../clock.js';
import {
  parseResponse,
  requestJson,
  sanitizeForDisplay,
  type JsonResponse,
} from '../http/client.js';
import type { Identity } from '../identity.js';
import { LIMITS } from '../limits.js';
import type { Logger } from '../logger.js';
import {
  assertTransition,
  canTransition,
  isTerminal,
  type LocalTransferState,
} from '../state-machine.js';
import { hashFile } from './hash.js';

export interface SendTarget {
  deviceId: string;
  displayName: string;
  host: string;
  port: number;
}

/** What the local user may see about an outgoing transfer. No credentials, no source path. */
export interface OutgoingTransferView {
  id: string;
  peerDeviceId: string;
  peerName: string;
  peerEndpoint: string;
  fileName: string;
  size: number;
  sha256?: string;
  offerId?: string;
  state: LocalTransferState;
  reason?: string;
  bytesSent: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

interface Outgoing extends OutgoingTransferView {
  filePath: string;
  fileId: string;
  baseUrl: string;
  target: SendTarget;
  abort: AbortController;
  cancelRequested: boolean;
  offerSecret?: string;
  done: Promise<void>;
}

export interface SendManagerOptions {
  identity: Identity;
  clock: Clock;
  logger: Logger;
  pollIntervalMs?: number;
  maxActive?: number;
  maxRecords?: number;
  /** How long to wait for the receiver to answer "Expect: 100-continue". */
  continueTimeoutMs?: number;
  idleTimeoutMs?: number;
}

const MAX_POLL_FAILURES = 5;
const OFFER_ATTEMPTS = 3;
const MIN_PREFIX_LENGTH = 4;

function describeError(error: unknown): string {
  if (error instanceof ProtocolError) return error.message;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'source file not found';
  if (code === 'EACCES' || code === 'EPERM') return 'source file is not readable';
  if (code === 'ECONNREFUSED') return 'receiver refused the connection';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
    return 'connection to the receiver was lost';
  }
  const message = error instanceof Error ? error.message : 'unknown error';
  return sanitizeForDisplay(message);
}

/**
 * Sender-side orchestration of one file per transfer:
 * hash the source, offer it, wait for the receiver's decision, upload, and
 * report success only after the receiver confirms it verified and committed.
 */
export class SendManager {
  private readonly transfers = new Map<string, Outgoing>();
  private readonly options: SendManagerOptions;
  private readonly pollIntervalMs: number;

  constructor(options: SendManagerOptions) {
    this.options = options;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
  }

  /** Starts a transfer in the background and returns its initial view. */
  start(target: SendTarget, filePath: string): OutgoingTransferView {
    const active = [...this.transfers.values()].filter((t) => !isTerminal(t.state)).length;
    if (active >= (this.options.maxActive ?? LIMITS.maxActiveSends)) {
      throw new ProtocolError('BUSY', 'too many outgoing transfers in progress');
    }
    this.makeRoom();
    const transfer: Outgoing = {
      id: randomUUID(),
      peerDeviceId: target.deviceId,
      peerName: target.displayName,
      peerEndpoint: `${target.host}:${target.port}`,
      fileName: basename(filePath),
      size: 0,
      state: 'preparing',
      bytesSent: 0,
      createdAt: this.options.clock.now(),
      filePath,
      fileId: randomBytes(12).toString('base64url'),
      baseUrl: `http://${target.host}:${target.port}`,
      target,
      abort: new AbortController(),
      cancelRequested: false,
      done: Promise.resolve(),
    };
    this.transfers.set(transfer.id, transfer);
    transfer.done = this.run(transfer);
    return this.view(transfer);
  }

  list(): OutgoingTransferView[] {
    return [...this.transfers.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((transfer) => this.view(transfer));
  }

  get(id: string): OutgoingTransferView | undefined {
    const transfer = this.transfers.get(id);
    return transfer ? this.view(transfer) : undefined;
  }

  resolveId(reference: string): string {
    if (this.transfers.has(reference)) return reference;
    const needle = reference.toLowerCase();
    const matches =
      needle.length >= MIN_PREFIX_LENGTH
        ? [...this.transfers.keys()].filter((id) => id.startsWith(needle))
        : [];
    if (matches.length > 1) {
      throw new ProtocolError('CONFLICT', `transfer reference "${reference}" is ambiguous`);
    }
    const match = matches[0];
    if (!match) throw new ProtocolError('NOT_FOUND', 'no such transfer');
    return match;
  }

  /** Cancels locally and tells the receiver, so it stops waiting and cleans up. */
  async cancel(id: string): Promise<OutgoingTransferView> {
    const transfer = this.transfers.get(id);
    if (!transfer) throw new ProtocolError('NOT_FOUND', 'no such transfer');
    if (!isTerminal(transfer.state)) {
      transfer.cancelRequested = true;
      // Tell the receiver first so its record says "cancelled by sender"
      // rather than "connection lost".
      await this.cancelRemote(transfer);
      transfer.abort.abort();
      await transfer.done;
    }
    return this.view(transfer);
  }

  /** Cancels everything in progress. Used when the daemon stops. */
  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.transfers.values()]
        .filter((transfer) => !isTerminal(transfer.state))
        .map((transfer) => this.cancel(transfer.id).catch(() => undefined)),
    );
  }

  // --- Transfer lifecycle ----------------------------------------------------

  private async run(transfer: Outgoing): Promise<void> {
    try {
      await this.execute(transfer);
    } catch (error) {
      if (isTerminal(transfer.state)) return;
      if (transfer.cancelRequested && canTransition(transfer.state, 'cancelled')) {
        this.setState(transfer, 'cancelled', 'cancelled by sender');
      } else {
        this.setState(transfer, 'failed', describeError(error));
      }
    }
    this.options.logger.info('outgoing transfer finished', {
      id: transfer.id,
      state: transfer.state,
      reason: transfer.reason,
    });
  }

  private async execute(transfer: Outgoing): Promise<void> {
    const { signal } = transfer.abort;
    const { identity } = this.options;

    // 1. Hash the source as a stream, and make sure it did not change meanwhile.
    const before = await stat(transfer.filePath);
    if (!before.isFile())
      throw new ProtocolError('INVALID_REQUEST', 'source is not a regular file');
    if (before.size > MAX_FILE_SIZE_BYTES) {
      throw new ProtocolError('INVALID_REQUEST', 'source file is too large');
    }
    transfer.size = before.size;
    const digest = await hashFile(transfer.filePath, signal);
    await this.assertUnchanged(transfer, before.size, before.mtimeMs);
    if (digest.bytes !== before.size) {
      throw new ProtocolError('SOURCE_CHANGED', 'source file changed while it was being read');
    }
    transfer.sha256 = digest.sha256;

    // 2. Offer it. Only the name, size and hash leave this machine.
    const offer = offerRequestSchema.safeParse({
      version: PROTOCOL_VERSION,
      sender: { deviceId: identity.deviceId, displayName: identity.displayName },
      manifest: {
        files: [
          {
            fileId: transfer.fileId,
            name: transfer.fileName,
            size: transfer.size,
            sha256: digest.sha256,
          },
        ],
      },
    } satisfies OfferRequest);
    if (!offer.success) {
      throw new ProtocolError('INVALID_REQUEST', 'file name is not allowed by the protocol');
    }
    const created = await this.createOffer(transfer, offer.data, signal);
    transfer.offerId = created.offerId;
    transfer.offerSecret = created.offerSecret;
    this.setState(transfer, 'offered');

    // 3. Wait for the receiver's explicit decision.
    const sessionToken = await this.awaitDecision(transfer, signal);
    if (sessionToken === undefined) return;
    this.setState(transfer, 'accepted');

    // 4. Upload, then trust only the receiver's own confirmation.
    try {
      await this.assertUnchanged(transfer, before.size, before.mtimeMs);
    } catch (error) {
      await this.cancelRemote(transfer);
      throw error;
    }
    this.setState(transfer, 'transferring');
    transfer.startedAt = this.options.clock.now();
    let response: JsonResponse;
    try {
      response = await this.upload(transfer, sessionToken, signal);
    } catch (error) {
      if (!signal.aborted && (await this.adoptRemoteOutcome(transfer))) return;
      throw error;
    }
    const result = parseResponse(response, uploadResultSchema);
    if (result.sha256 !== digest.sha256 || result.bytes !== transfer.size) {
      throw new ProtocolError('BAD_PEER_RESPONSE', 'receiver confirmed different content');
    }
    if (transfer.state === 'transferring') this.setState(transfer, 'verifying');
    this.setState(transfer, 'completed');
  }

  private async assertUnchanged(transfer: Outgoing, size: number, mtimeMs: number): Promise<void> {
    const current = await stat(transfer.filePath);
    if (current.size !== size || current.mtimeMs !== mtimeMs) {
      throw new ProtocolError('SOURCE_CHANGED', 'source file changed after it was offered');
    }
  }

  private async createOffer(
    transfer: Outgoing,
    request: OfferRequest,
    signal: AbortSignal,
  ): Promise<OfferCreated> {
    // One key for every attempt, so a retry can never create a second offer.
    const idempotencyKey = randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await requestJson(`${transfer.baseUrl}/v1/offers`, {
          method: 'POST',
          headers: { 'idempotency-key': idempotencyKey },
          body: request,
          signal,
        });
        return parseResponse(response, offerCreatedSchema);
      } catch (error) {
        signal.throwIfAborted();
        const retryable = !(error instanceof ProtocolError) || isRetryable(error.code);
        if (!retryable) throw error;
        if (attempt >= OFFER_ATTEMPTS) {
          if (error instanceof ProtocolError) throw error;
          throw new ProtocolError('PEER_UNREACHABLE', 'could not reach the receiver', {
            cause: error,
          });
        }
        await sleep(200 * 2 ** (attempt - 1) + Math.random() * 100, undefined, { signal });
      }
    }
  }

  private async fetchStatus(transfer: Outgoing, signal?: AbortSignal): Promise<OfferStatus> {
    const response = await requestJson(`${transfer.baseUrl}/v1/offers/${transfer.offerId}`, {
      headers: { authorization: `Bearer ${transfer.offerSecret}` },
      ...(signal ? { signal } : {}),
    });
    return parseResponse(response, offerStatusSchema);
  }

  /** Polls until accepted (returns the session token) or finished (returns undefined). */
  private async awaitDecision(
    transfer: Outgoing,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    let failures = 0;
    for (;;) {
      signal.throwIfAborted();
      let status: OfferStatus;
      try {
        status = await this.fetchStatus(transfer, signal);
        failures = 0;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProtocolError && !isRetryable(error.code)) throw error;
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) {
          throw new ProtocolError('PEER_UNREACHABLE', 'lost contact with the receiver', {
            cause: error,
          });
        }
        await sleep(this.pollIntervalMs, undefined, { signal });
        continue;
      }
      if (status.state === 'offered') {
        await sleep(this.pollIntervalMs, undefined, { signal });
        continue;
      }
      if (status.state === 'accepted' && status.sessionToken !== undefined) {
        return status.sessionToken;
      }
      if (!this.adopt(transfer, status)) {
        throw new ProtocolError(
          'BAD_PEER_RESPONSE',
          `receiver reported unexpected state ${status.state}`,
        );
      }
      return undefined;
    }
  }

  /** Mirrors a terminal state reported by the receiver, with its reason. */
  private adopt(transfer: Outgoing, status: OfferStatus): boolean {
    if (!isTerminal(status.state) || status.state === 'completed') return false;
    if (!canTransition(transfer.state, status.state)) return false;
    const reason = status.reason !== undefined ? sanitizeForDisplay(status.reason) : undefined;
    this.setState(transfer, status.state, reason);
    return true;
  }

  /** After a dropped upload, asks the receiver what it recorded. */
  private async adoptRemoteOutcome(transfer: Outgoing): Promise<boolean> {
    try {
      return this.adopt(transfer, await this.fetchStatus(transfer));
    } catch {
      return false;
    }
  }

  private async cancelRemote(transfer: Outgoing): Promise<void> {
    if (transfer.offerId === undefined || transfer.offerSecret === undefined) return;
    try {
      const response = await requestJson(`${transfer.baseUrl}/v1/transfers/${transfer.offerId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${transfer.offerSecret}` },
        timeoutMs: 2_000,
      });
      parseResponse(response, cancelResultSchema);
    } catch (error) {
      this.options.logger.debug('could not notify receiver of cancellation', {
        id: transfer.id,
        error: describeError(error),
      });
    }
  }

  /**
   * Streams the file as an HTTP PUT with an exact Content-Length.
   *
   * It sends "Expect: 100-continue" and holds the body back until the receiver
   * has checked the session token and offer state, so a refused upload costs
   * no file bytes on the wire. Resolves with the receiver's final response.
   */
  private upload(
    transfer: Outgoing,
    sessionToken: string,
    signal: AbortSignal,
  ): Promise<JsonResponse> {
    const { target } = transfer;
    return new Promise<JsonResponse>((resolve, reject) => {
      let bodyError: unknown;
      const req = httpRequest({
        host: target.host,
        port: target.port,
        method: 'PUT',
        path: `/v1/transfers/${transfer.offerId}/files/${transfer.fileId}`,
        agent: false,
        signal,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(transfer.size),
          authorization: `Bearer ${sessionToken}`,
          expect: '100-continue',
        },
      });
      const continueTimer = setTimeout(
        () =>
          req.destroy(
            new ProtocolError('TIMEOUT', 'receiver did not respond to the upload request'),
          ),
        this.options.continueTimeoutMs ?? 10_000,
      );
      req.setTimeout(this.options.idleTimeoutMs ?? LIMITS.idleTimeoutMs, () => {
        req.destroy(new ProtocolError('TIMEOUT', 'upload stalled'));
      });

      req.on('continue', () => {
        clearTimeout(continueTimer);
        // Read exactly the offered number of bytes, even if the file has grown.
        const source =
          transfer.size === 0
            ? Readable.from([])
            : createReadStream(transfer.filePath, { start: 0, end: transfer.size - 1 });
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            transfer.bytesSent += chunk.length;
            callback(null, chunk);
          },
        });
        pipeline(source, meter, req).then(
          () => {
            if (transfer.state === 'transferring') this.setState(transfer, 'verifying');
          },
          (error: unknown) => {
            bodyError = error;
            req.destroy();
          },
        );
      });

      req.on('response', (res) => {
        clearTimeout(continueTimer);
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_JSON_BODY_BYTES) {
            res.destroy(new ProtocolError('BAD_PEER_RESPONSE', 'response body is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          // A final answer that arrived instead of "100 Continue" means the
          // body was never sent; the connection cannot be reused.
          if (!req.writableEnded) req.destroy();
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status, body: text.length > 0 ? (JSON.parse(text) as unknown) : null });
          } catch {
            reject(new ProtocolError('BAD_PEER_RESPONSE', 'response is not valid JSON'));
          }
        });
      });

      req.on('error', (error) => {
        clearTimeout(continueTimer);
        reject((bodyError as Error | undefined) ?? error);
      });
      req.flushHeaders();
    });
  }

  // --- Bookkeeping -----------------------------------------------------------

  private setState(transfer: Outgoing, to: LocalTransferState, reason?: string): void {
    assertTransition(transfer.state, to);
    transfer.state = to;
    if (reason !== undefined) transfer.reason = reason;
    if (isTerminal(to)) {
      transfer.finishedAt = this.options.clock.now();
      delete transfer.offerSecret;
    }
  }

  private makeRoom(): void {
    const max = this.options.maxRecords ?? LIMITS.maxSendRecords;
    if (this.transfers.size < max) return;
    const finished = [...this.transfers.values()]
      .filter((transfer) => isTerminal(transfer.state))
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const transfer of finished) {
      if (this.transfers.size < max) break;
      this.transfers.delete(transfer.id);
    }
  }

  private view(transfer: Outgoing): OutgoingTransferView {
    return {
      id: transfer.id,
      peerDeviceId: transfer.peerDeviceId,
      peerName: transfer.peerName,
      peerEndpoint: transfer.peerEndpoint,
      fileName: transfer.fileName,
      size: transfer.size,
      ...(transfer.sha256 !== undefined ? { sha256: transfer.sha256 } : {}),
      ...(transfer.offerId !== undefined ? { offerId: transfer.offerId } : {}),
      state: transfer.state,
      ...(transfer.reason !== undefined ? { reason: transfer.reason } : {}),
      bytesSent: transfer.bytesSent,
      createdAt: transfer.createdAt,
      ...(transfer.startedAt !== undefined ? { startedAt: transfer.startedAt } : {}),
      ...(transfer.finishedAt !== undefined ? { finishedAt: transfer.finishedAt } : {}),
    };
  }
}
