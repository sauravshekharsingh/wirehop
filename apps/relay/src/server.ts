import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { Relay, handleRelayRequest } from './relay.js';

/**
 * The server meant for hosting: the built page and the relay from one origin, in
 * one process. The relay keeps its rooms in memory, so there must be exactly one instance.
 *
 * It expects to sit behind the host's HTTPS proxy, or to be given a certificate itself. It
 * logs no requests, addresses, codes or tokens.
 */

/** The page may load and connect only to itself, and may not be framed. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Sent with every answer. A host of plain files must send the same: `apps/web/public/_headers`
 * repeats them for such a host, and a test keeps the two alike.
 */
export const SITE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
  // Browsers act on this only over HTTPS with a certificate they accept.
  'strict-transport-security': 'max-age=31536000',
};

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const HOST_SETTINGS: ReadonlySet<string> = new Set(['_headers']);

export const SITE_LIMITS = { maxFiles: 256, maxBytes: 16 * 1024 * 1024 } as const;

export class ServerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServerConfigError';
  }
}

interface SiteFile {
  readonly body: Buffer;
  readonly type: string;
  readonly etag: string;
  /** Files under `/assets/` carry a content hash in their name and never change. */
  readonly immutable: boolean;
}

/** The page's files, by URL path. Read once at startup; requests never touch the disk. */
export type Site = ReadonlyMap<string, SiteFile>;

/**
 * Reads every file under `root` into memory. The built page is a few files; a directory that
 * is larger than the limits is refused as the wrong directory.
 */
export function loadSite(root: string): Site {
  const site = new Map<string, SiteFile>();
  let bytes = 0;
  let entries;
  try {
    entries = readdirSync(root, { recursive: true, withFileTypes: true });
  } catch {
    throw new ServerConfigError(`cannot read the page's files in ${root}`);
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // Settings for a host of plain files, not part of the page.
    if (HOST_SETTINGS.has(entry.name)) continue;
    if (site.size >= SITE_LIMITS.maxFiles)
      throw new ServerConfigError(`more than ${String(SITE_LIMITS.maxFiles)} files in ${root}`);
    const path = join(entry.parentPath, entry.name);
    const body = readFileSync(path);
    bytes += body.length;
    if (bytes > SITE_LIMITS.maxBytes)
      throw new ServerConfigError(`more than ${String(SITE_LIMITS.maxBytes)} bytes in ${root}`);
    const url = '/' + path.slice(resolve(root).length + 1).replaceAll('\\', '/');
    site.set(url, {
      body,
      type: TYPES[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
      immutable: url.startsWith('/assets/'),
    });
  }
  if (!site.has('/index.html')) throw new ServerConfigError(`no index.html in ${root}`);
  return site;
}

/**
 * The address requests are counted against. Directly connected, that is the socket's. Behind
 * `trustedProxies` proxies, each of which appends the address it saw to `X-Forwarded-For`, it
 * is the entry that many from the end; anything before it was written by the client and is
 * ignored. If the header is missing or not an address, the socket's address is used, which
 * makes the limits stricter, never looser.
 */
export function clientAddress(request: IncomingMessage, trustedProxies: number): string {
  const direct = request.socket.remoteAddress ?? 'unknown';
  if (trustedProxies === 0) return direct;
  const header = request.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((hop) => hop.trim());
  const candidate = hops[hops.length - trustedProxies];
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : direct;
}

function send(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer | string,
): void {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  const empty = request.method === 'HEAD' || status === 304;
  response.writeHead(status, {
    ...SITE_HEADERS,
    ...headers,
    ...(status === 304 ? {} : { 'content-length': String(bytes.length) }),
  });
  response.end(empty ? undefined : bytes);
}

const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

function serveSite(site: Site, request: IncomingMessage, response: ServerResponse): void {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(request, response, 405, { ...TEXT, allow: 'GET, HEAD' }, 'method not allowed\n');
    return;
  }
  let path: string;
  try {
    path = new URL(request.url ?? '/', 'http://site.invalid').pathname;
  } catch {
    send(request, response, 400, TEXT, 'bad request\n');
    return;
  }
  if (path === '/healthz') {
    send(request, response, 200, TEXT, 'ok\n');
    return;
  }
  // A lookup in a fixed table: nothing in the request is ever used as a path on disk.
  // `/debug` is the same page; it shows its troubleshooting panel when opened by that name.
  const file = site.get(path === '/' || path === '/debug' ? '/index.html' : path);
  if (file === undefined) {
    send(request, response, 404, TEXT, 'not found\n');
    return;
  }
  const headers = {
    'content-type': file.type,
    etag: file.etag,
    'cache-control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (request.headers['if-none-match'] === file.etag) send(request, response, 304, headers, '');
  else send(request, response, 200, headers, file.body);
}

export interface HandlerOptions {
  readonly site: Site;
  readonly relay: Relay;
  /** Proxies in front of this server that append to `X-Forwarded-For`. Usually 0 or 1. */
  readonly trustedProxies: number;
}

export function createHandler(options: HandlerOptions): RequestListener {
  const { site, relay, trustedProxies } = options;
  return (request, response) => {
    handleRelayRequest(relay, request, response, clientAddress(request, trustedProxies)).then(
      (handled) => {
        if (!handled) serveSite(site, request, response);
      },
      () => response.destroy(),
    );
  };
}

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  /** Directory holding the built page. */
  readonly root: string;
  readonly trustedProxies: number;
  /** Paths to a certificate and key, to serve HTTPS directly instead of behind a proxy. */
  readonly tls: { readonly cert: string; readonly key: string } | undefined;
}

function integer(name: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max)
    throw new ServerConfigError(
      `${name} must be a whole number from ${String(min)} to ${String(max)}`,
    );
  return value;
}

/** Reads the configuration from environment variables, refusing anything malformed. */
export function readConfig(
  env: Readonly<Record<string, string | undefined>>,
  defaultRoot: string,
): ServerConfig {
  const cert = env['WIREHOP_TLS_CERT'];
  const key = env['WIREHOP_TLS_KEY'];
  if ((cert === undefined) !== (key === undefined))
    throw new ServerConfigError('WIREHOP_TLS_CERT and WIREHOP_TLS_KEY must be set together');
  return {
    // Loopback unless told otherwise: listening on a network is a decision, not a default.
    host: env['HOST'] ?? '127.0.0.1',
    port: integer('PORT', env['PORT'] ?? '8080', 0, 65535),
    root: resolve(env['WIREHOP_WEB_ROOT'] ?? defaultRoot),
    trustedProxies: integer('WIREHOP_TRUSTED_PROXIES', env['WIREHOP_TRUSTED_PROXIES'] ?? '0', 0, 8),
    tls: cert !== undefined && key !== undefined ? { cert, key } : undefined,
  };
}

/** Bounds on what one connection may cost before it has sent a complete request. */
const SERVER_OPTIONS = {
  maxHeaderSize: 8192,
  headersTimeout: 10_000,
  requestTimeout: 15_000,
  keepAliveTimeout: 5_000,
} as const;
const MAX_CONNECTIONS = 2048;

export interface RunningServer {
  readonly server: Server;
  readonly relay: Relay;
  /** Ends every room and waiting request, then closes the listener. */
  readonly stop: () => Promise<void>;
}

/** Builds the server. The caller calls `listen`. */
export function createSiteServer(
  config: Pick<ServerConfig, 'root' | 'trustedProxies' | 'tls'>,
  relay: Relay = new Relay(),
): RunningServer {
  const handler = createHandler({
    site: loadSite(config.root),
    relay,
    trustedProxies: config.trustedProxies,
  });
  let server: Server;
  if (config.tls === undefined) {
    server = createHttpServer(SERVER_OPTIONS, handler);
  } else {
    let cert: Buffer;
    let key: Buffer;
    try {
      cert = readFileSync(config.tls.cert);
      key = readFileSync(config.tls.key);
    } catch {
      throw new ServerConfigError('cannot read the certificate or its key');
    }
    server = createHttpsServer({ ...SERVER_OPTIONS, cert, key }, handler);
  }
  server.maxConnections = MAX_CONNECTIONS;
  return {
    server,
    relay,
    stop: () =>
      new Promise<void>((done) => {
        relay.close();
        server.close(() => done());
        server.closeIdleConnections();
        // Anything still open after a moment is cut off; shutdown is never held up.
        setTimeout(() => server.closeAllConnections(), 2000).unref();
      }),
  };
}
