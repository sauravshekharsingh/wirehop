import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  MAX_JSON_BODY_BYTES,
  ProtocolError,
  credentialSchema,
  errorStatus,
  toErrorBody,
} from '@wirehop/protocol';
import { LIMITS } from '../limits.js';

const BASE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-length': String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(
  res: ServerResponse,
  error: ProtocolError,
  extraHeaders: Record<string, string> = {},
): void {
  sendJson(res, errorStatus(error.code), toErrorBody(error), extraHeaders);
}

/** Anything that is not already a ProtocolError becomes an opaque INTERNAL error. */
export function toProtocolError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error;
  return new ProtocolError('INTERNAL', 'internal error', { cause: error });
}

/** Extracts a well-formed bearer credential or throws UNAUTHORIZED. */
export function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]+)$/.exec(header) : null;
  const token = match?.[1];
  if (!token || !credentialSchema.safeParse(token).success) {
    throw new ProtocolError('UNAUTHORIZED', 'missing or malformed credential');
  }
  return token;
}

/** Parses Content-Length strictly: digits only, a safe integer. */
export function contentLength(req: IncomingMessage): number | undefined {
  const header = req.headers['content-length'];
  if (header === undefined) return undefined;
  if (!/^\d{1,16}$/.test(header)) {
    throw new ProtocolError('INVALID_REQUEST', 'invalid content-length');
  }
  return Number(header);
}

/**
 * Reads a JSON request body with a hard size cap and a deadline. The cap is
 * enforced on the declared length first and then on the bytes actually read.
 */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
  timeoutMs: number = LIMITS.jsonBodyTimeoutMs,
): Promise<unknown> {
  const declared = contentLength(req);
  if (declared !== undefined && declared > maxBytes) {
    throw new ProtocolError('PAYLOAD_TOO_LARGE', 'request body is too large');
  }
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = (): void => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const fail = (error: ProtocolError): void => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new ProtocolError('PAYLOAD_TOO_LARGE', 'request body is too large'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (): void =>
      fail(new ProtocolError('INVALID_REQUEST', 'request body could not be read'));
    const timer = setTimeout(
      () => fail(new ProtocolError('TIMEOUT', 'timed out reading the request body')),
      timeoutMs,
    );
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new ProtocolError('INVALID_REQUEST', 'request body is not valid JSON');
  }
}

const DRAIN_LIMIT_BYTES = 1024 * 1024;
const DRAIN_TIMEOUT_MS = 2_000;

/**
 * Answers a request whose body has not been fully read with an error, then
 * closes the connection. A small unread remainder is discarded so the client
 * can read the response; anything larger is cut off. The refused body is never
 * stored or processed.
 */
export function rejectAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  error: ProtocolError,
): void {
  sendError(res, error, { connection: 'close' });
  if (req.complete || req.destroyed) return;
  let drained = 0;
  const timer = setTimeout(() => req.destroy(), DRAIN_TIMEOUT_MS);
  timer.unref();
  req.on('data', (chunk: Buffer) => {
    drained += chunk.length;
    if (drained > DRAIN_LIMIT_BYTES) req.destroy();
  });
  req.on('error', () => undefined);
  req.on('close', () => clearTimeout(timer));
  req.resume();
}

/** Splits a request URL into path segments without trusting its shape. */
export function pathSegments(req: IncomingMessage): string[] {
  let pathname: string;
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    throw new ProtocolError('INVALID_REQUEST', 'invalid request URL');
  }
  return pathname.split('/').slice(1);
}

export function requireMethod(req: IncomingMessage, ...allowed: string[]): void {
  if (!req.method || !allowed.includes(req.method)) {
    throw new ProtocolError('METHOD_NOT_ALLOWED', 'method not allowed');
  }
}

/** Resolves once the server is listening, or rejects with the bind error. */
export function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server has no TCP address'));
        return;
      }
      resolve(address.port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
