import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CAPABILITIES,
  PROTOCOL_VERSION,
  ProtocolError,
  fileIdSchema,
  idempotencyKeySchema,
  offerIdSchema,
  offerRequestSchema,
  versionEnvelopeSchema,
  type CancelResult,
  type DeviceInfo,
  type OfferCreated,
  type UploadResult,
} from '@wirehop/protocol';
import {
  bearerToken,
  contentLength,
  pathSegments,
  readJsonBody,
  rejectAndClose,
  requireMethod,
  sendError,
  sendJson,
  toProtocolError,
} from './http/server-util.js';
import type { Identity } from './identity.js';
import { LIMITS } from './limits.js';
import type { Logger } from './logger.js';
import type { OfferManager } from './offers/offer-manager.js';
import { receiveFile } from './transfer/receive.js';

export interface PeerServerOptions {
  identity: Identity;
  offers: OfferManager;
  /** Directory received files are committed to. */
  outDir: string;
  logger: Logger;
  maxActiveUploads?: number;
  idleTimeoutMs?: number;
  maxConnections?: number;
}

function describeReceiveFailure(error: unknown): string {
  if (error instanceof ProtocolError) return error.message;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'ABORT_ERR') {
    return 'connection lost before the upload completed';
  }
  if (code === 'EACCES' || code === 'EPERM') return 'destination directory is not writable';
  return 'receiver failed to store the file';
}

/**
 * The API other devices talk to. Everything arriving here is untrusted.
 *
 * It can register an offer, report that offer's state to its sender, take an
 * upload for an accepted offer, and cancel. It has no route that accepts or
 * rejects an offer: consent can only be given through the loopback control API.
 */
export function createPeerServer(options: PeerServerOptions): Server {
  const { identity, offers, logger } = options;
  const maxActiveUploads = options.maxActiveUploads ?? LIMITS.maxActiveUploads;
  let activeUploads = 0;

  // requestTimeout is off because a large upload legitimately takes a long
  // time. Stalled connections are caught by the idle timeout instead.
  const server = createServer({
    requestTimeout: 0,
    headersTimeout: LIMITS.headersTimeoutMs,
    keepAliveTimeout: 5_000,
  });
  server.setTimeout(options.idleTimeoutMs ?? LIMITS.idleTimeoutMs);
  server.maxConnections = options.maxConnections ?? LIMITS.maxPeerConnections;

  const device = (): DeviceInfo => ({
    version: PROTOCOL_VERSION,
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    capabilities: [...CAPABILITIES],
  });

  async function createOffer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const key = idempotencyKeySchema.safeParse(req.headers['idempotency-key']);
    if (!key.success) {
      throw new ProtocolError('INVALID_REQUEST', 'missing or invalid Idempotency-Key header');
    }
    const body = await readJsonBody(req);
    const envelope = versionEnvelopeSchema.safeParse(body);
    if (envelope.success && envelope.data.version !== PROTOCOL_VERSION) {
      throw new ProtocolError('VERSION_UNSUPPORTED', 'unsupported protocol version');
    }
    const parsed = offerRequestSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
      throw new ProtocolError('INVALID_REQUEST', `invalid offer${where}`);
    }
    if (parsed.data.sender.deviceId === identity.deviceId) {
      throw new ProtocolError('INVALID_REQUEST', 'a device cannot send an offer to itself');
    }
    const remoteAddress = req.socket.remoteAddress ?? 'unknown';
    const { offer, offerSecret, created } = offers.create(parsed.data, key.data, remoteAddress);
    if (created) {
      logger.info('incoming offer', {
        offerId: offer.offerId,
        from: offer.senderName,
        address: remoteAddress,
        bytes: offer.totalBytes,
      });
    }
    const response: OfferCreated = {
      offerId: offer.offerId,
      offerSecret,
      state: offer.state,
      expiresAt: offer.expiresAt,
    };
    sendJson(res, created ? 201 : 200, response);
  }

  async function upload(
    req: IncomingMessage,
    res: ServerResponse,
    offerId: string,
    fileId: string,
    viaExpect: boolean,
  ): Promise<void> {
    // Checks that need no state come first; none of them reads the body.
    if (req.headers['transfer-encoding'] !== undefined) {
      throw new ProtocolError('LENGTH_REQUIRED', 'uploads must declare an exact content-length');
    }
    const length = contentLength(req);
    if (length === undefined) {
      throw new ProtocolError('LENGTH_REQUIRED', 'uploads must declare an exact content-length');
    }
    const token = bearerToken(req);
    if (activeUploads >= maxActiveUploads) {
      throw new ProtocolError('BUSY', 'too many uploads in progress');
    }
    // Throws unless the offer was accepted and the token, file and length match.
    const { file, signal } = offers.beginUpload(offerId, token, fileId, length);

    activeUploads += 1;
    if (viaExpect) res.writeContinue();
    try {
      const result = await receiveFile({
        source: req,
        outDir: options.outDir,
        name: file.name,
        expectedSize: file.size,
        expectedSha256: file.sha256,
        signal,
        onProgress: (bytes) => offers.recordProgress(offerId, bytes),
        onVerifying: () => offers.markVerifying(offerId),
      });
      offers.complete(offerId, result.finalPath, result.bytes);
      logger.info('transfer completed', { offerId, bytes: result.bytes });
      const response: UploadResult = {
        offerId,
        state: 'completed',
        bytes: result.bytes,
        sha256: result.sha256,
      };
      sendJson(res, 200, response);
    } catch (error) {
      const reason = describeReceiveFailure(error);
      offers.fail(offerId, reason);
      const state = offers.get(offerId)?.state;
      logger.warn('transfer did not complete', { offerId, state, reason });
      const wire =
        state === 'cancelled'
          ? new ProtocolError('CANCELLED', 'transfer was cancelled')
          : error instanceof ProtocolError
            ? error
            : new ProtocolError('INTERNAL', reason);
      if (req.complete) sendError(res, wire);
      else rejectAndClose(req, res, wire);
    } finally {
      activeUploads -= 1;
    }
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    viaExpect: boolean,
  ): Promise<void> {
    const segments = pathSegments(req);
    if (segments[0] !== 'v1') throw new ProtocolError('NOT_FOUND', 'not found');
    const [, resource, rawId, sub, rawFileId] = segments;

    if (resource === 'device' && segments.length === 2) {
      requireMethod(req, 'GET');
      sendJson(res, 200, device());
      return;
    }
    if (resource === 'offers' && segments.length === 2) {
      requireMethod(req, 'POST');
      await createOffer(req, res);
      return;
    }

    // Ids are validated as opaque tokens before use and never touch the filesystem.
    const id = offerIdSchema.safeParse(rawId);
    if (!id.success) throw new ProtocolError('NOT_FOUND', 'not found');

    if (resource === 'offers' && segments.length === 3) {
      requireMethod(req, 'GET');
      sendJson(res, 200, offers.statusForSender(id.data, bearerToken(req)));
      return;
    }
    if (resource === 'transfers' && segments.length === 3) {
      requireMethod(req, 'DELETE');
      const cancelled = offers.cancelBySender(id.data, bearerToken(req));
      const response: CancelResult = {
        offerId: cancelled.offerId,
        state: cancelled.state,
        ...(cancelled.reason !== undefined ? { reason: cancelled.reason } : {}),
      };
      sendJson(res, 200, response);
      return;
    }
    if (resource === 'transfers' && sub === 'files' && segments.length === 5) {
      requireMethod(req, 'PUT');
      const fileId = fileIdSchema.safeParse(rawFileId);
      if (!fileId.success) throw new ProtocolError('NOT_FOUND', 'not found');
      await upload(req, res, id.data, fileId.data, viaExpect);
      return;
    }
    throw new ProtocolError('NOT_FOUND', 'not found');
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    viaExpect: boolean,
  ): Promise<void> {
    try {
      await route(req, res, viaExpect);
    } catch (error) {
      const wire = toProtocolError(error);
      if (wire.code === 'INTERNAL') {
        logger.error('peer request failed', { error: (error as Error).message });
      }
      // With "Expect: 100-continue" the client has not sent the body yet, so
      // refusing here means no file content crosses the network at all.
      if (viaExpect) sendError(res, wire, { connection: 'close' });
      else if (req.complete) sendError(res, wire);
      else rejectAndClose(req, res, wire);
    }
  }

  server.on('request', (req, res) => void handle(req, res, false));
  server.on('checkContinue', (req, res) => void handle(req, res, true));
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
    else socket.destroy();
  });
  return server;
}
