import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { ProtocolError, portSchema } from '@wirehop/protocol';
import { z } from 'zod';
import type { PeerRecord, PeerRegistry } from './discovery/registry.js';
import {
  bearerToken,
  pathSegments,
  readJsonBody,
  rejectAndClose,
  requireMethod,
  sendError,
  sendJson,
  toProtocolError,
} from './http/server-util.js';
import type { Logger } from './logger.js';
import type { OfferManager } from './offers/offer-manager.js';
import type { OutgoingTransferView, SendManager } from './transfer/send-manager.js';

export interface DaemonStatus {
  deviceId: string;
  displayName: string;
  platform: string;
  pid: number;
  peerHost: string;
  peerPort: number;
  mode: 'loopback' | 'insecure-dev-lan';
  /** `send-failing`: joined the group, but announcements cannot be sent. */
  discovery: 'off' | 'loopback' | 'lan' | 'unavailable' | 'send-failing';
  outDir: string;
  startedAt: number;
}

export interface ControlServerDeps {
  /** Bearer token every control request must present. */
  token: string;
  logger: Logger;
  status: () => DaemonStatus;
  registry: PeerRegistry;
  offers: OfferManager;
  sends: SendManager;
  connectPeer: (host: string, port: number) => Promise<PeerRecord>;
  startSend: (peerReference: string, path: string) => OutgoingTransferView;
  shutdown: () => void;
}

const connectBodySchema = z.object({ host: z.string().min(1).max(255), port: portSchema });
const sendBodySchema = z.object({
  peer: z.string().min(1).max(128),
  path: z.string().min(1).max(4096),
});

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ProtocolError('INVALID_REQUEST', 'invalid request body');
  return parsed.data;
}

/**
 * The local user's API, used by the CLI. It can do what a peer never may:
 * accept or reject offers, pick files to send, stop the daemon.
 *
 * It is protected three ways: the caller binds it to 127.0.0.1 only, every
 * request needs the bearer token from the owner-only daemon.json, and the Host
 * header must be a loopback name (which blocks DNS-rebinding from a browser).
 */
export function createControlServer(deps: ControlServerDeps): Server {
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 15_000 });
  server.maxConnections = 32;
  const expectedToken = createHash('sha256').update(deps.token).digest();

  function authorise(req: IncomingMessage): void {
    const address = server.address();
    const port = address !== null && typeof address !== 'string' ? address.port : 0;
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      throw new ProtocolError('UNAUTHORIZED', 'control API is only available on loopback');
    }
    const presented = createHash('sha256').update(bearerToken(req)).digest();
    if (!timingSafeEqual(presented, expectedToken)) {
      throw new ProtocolError('UNAUTHORIZED', 'invalid control token');
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    authorise(req);
    const segments = pathSegments(req);
    if (segments[0] !== 'control') throw new ProtocolError('NOT_FOUND', 'not found');
    const [, resource, reference, action] = segments;
    const depth = segments.length;

    if (resource === 'status' && depth === 2) {
      requireMethod(req, 'GET');
      sendJson(res, 200, deps.status());
      return;
    }
    if (resource === 'shutdown' && depth === 2) {
      requireMethod(req, 'POST');
      sendJson(res, 202, { stopping: true }, { connection: 'close' });
      res.once('finish', () => deps.shutdown());
      return;
    }
    if (resource === 'peers' && depth === 2) {
      requireMethod(req, 'GET', 'POST');
      if (req.method === 'GET') {
        sendJson(res, 200, { peers: deps.registry.list() });
        return;
      }
      const body = parseBody(connectBodySchema, await readJsonBody(req));
      sendJson(res, 200, { peer: await deps.connectPeer(body.host, body.port) });
      return;
    }
    if (resource === 'offers') {
      if (depth === 2) {
        requireMethod(req, 'GET');
        sendJson(res, 200, { offers: deps.offers.list() });
        return;
      }
      if (depth === 4 && reference !== undefined) {
        requireMethod(req, 'POST');
        const id = deps.offers.resolveId(reference);
        if (action === 'accept') {
          sendJson(res, 200, { offer: deps.offers.accept(id) });
          return;
        }
        if (action === 'reject') {
          sendJson(res, 200, { offer: deps.offers.reject(id) });
          return;
        }
        if (action === 'cancel') {
          sendJson(res, 200, { offer: deps.offers.cancelLocal(id) });
          return;
        }
      }
    }
    if (resource === 'sends') {
      if (depth === 2) {
        requireMethod(req, 'GET', 'POST');
        if (req.method === 'GET') {
          sendJson(res, 200, { sends: deps.sends.list() });
          return;
        }
        const body = parseBody(sendBodySchema, await readJsonBody(req));
        if (!isAbsolute(body.path)) {
          throw new ProtocolError('INVALID_REQUEST', 'path must be absolute');
        }
        sendJson(res, 202, { send: deps.startSend(body.peer, body.path) });
        return;
      }
      if (depth === 3 && reference !== undefined) {
        requireMethod(req, 'GET');
        const send = deps.sends.get(deps.sends.resolveId(reference));
        if (!send) throw new ProtocolError('NOT_FOUND', 'no such transfer');
        sendJson(res, 200, { send });
        return;
      }
      if (depth === 4 && reference !== undefined && action === 'cancel') {
        requireMethod(req, 'POST');
        sendJson(res, 200, { send: await deps.sends.cancel(deps.sends.resolveId(reference)) });
        return;
      }
    }
    throw new ProtocolError('NOT_FOUND', 'not found');
  }

  server.on('request', (req, res) => {
    void route(req, res).catch((error: unknown) => {
      const wire = toProtocolError(error);
      if (wire.code === 'INTERNAL') {
        deps.logger.error('control request failed', { error: (error as Error).message });
      }
      if (req.complete) sendError(res, wire);
      else rejectAndClose(req, res, wire);
    });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
    else socket.destroy();
  });
  return server;
}
