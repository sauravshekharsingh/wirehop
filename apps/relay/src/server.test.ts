import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Relay } from './relay.js';
import type { RelayLimits } from './relay.js';
import {
  CONTENT_SECURITY_POLICY,
  SITE_HEADERS,
  SITE_LIMITS,
  ServerConfigError,
  clientAddress,
  createSiteServer,
  loadSite,
  readConfig,
} from './server.js';
import type { RunningServer } from './server.js';

const dirs: string[] = [];
let running: RunningServer | undefined;

afterEach(async () => {
  await running?.stop();
  running = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A synthetic built page in a temporary directory. */
function site(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'wirehop-site-'));
  dirs.push(root);
  const all = {
    'index.html': '<!doctype html><title>synthetic</title>',
    'assets/app-abc123.js': 'console.log("synthetic")',
    'assets/app-abc123.css': 'body{}',
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

async function listen(
  options: { trustedProxies?: number; limits?: Partial<RelayLimits>; root?: string } = {},
): Promise<string> {
  const started = createSiteServer(
    { root: options.root ?? site(), trustedProxies: options.trustedProxies ?? 0, tls: undefined },
    new Relay({ limits: options.limits ?? {} }),
  );
  running = started;
  await new Promise<void>((done) => started.server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${String((started.server.address() as AddressInfo).port)}`;
}

/** A request whose path is sent exactly as written; `fetch` would tidy it first. */
function raw(base: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const { hostname, port } = new URL(base);
    const sent = httpRequest({ hostname, port, path, method: 'GET' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () => done({ status: response.statusCode ?? 0, body }));
    });
    sent.on('error', fail);
    sent.end();
  });
}

describe('the page', () => {
  it('is served at / and at /index.html, to be checked again on each visit', async () => {
    const base = await listen();
    for (const path of ['/', '/index.html']) {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toContain('synthetic');
    }
  });

  it('serves hashed assets with their type, cacheable for good', async () => {
    const base = await listen();
    const script = await fetch(`${base}/assets/app-abc123.js`);
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const style = await fetch(`${base}/assets/app-abc123.css`);
    expect(style.headers.get('content-type')).toBe('text/css; charset=utf-8');
  });

  it('sends the security headers on every answer, found or not', async () => {
    const base = await listen();
    for (const path of ['/', '/assets/app-abc123.js', '/nothing-here']) {
      const { headers } = await fetch(base + path);
      expect(headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('referrer-policy')).toBe('no-referrer');
      expect(headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(headers.get('permissions-policy')).toContain('camera=(self)');
    }
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe');
    // What an installable page needs, and from this origin only.
    expect(CONTENT_SECURITY_POLICY).toContain("worker-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("manifest-src 'self'");
  });

  it('has the same headers written out for a host of plain files', () => {
    const text = readFileSync(new URL('../../web/public/_headers', import.meta.url), 'utf8');
    const blocks = new Map<string, Map<string, string>>();
    let current: Map<string, string> | undefined;
    for (const line of text.split('\n')) {
      if (line.startsWith('#') || line.trim() === '') continue;
      if (!line.startsWith(' ')) {
        current = new Map();
        blocks.set(line.trim(), current);
      } else if (!line.trim().startsWith('!')) {
        const at = line.indexOf(':');
        current?.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
      }
    }
    expect(Object.fromEntries(blocks.get('/*') ?? [])).toEqual({
      ...SITE_HEADERS,
      'cache-control': 'no-cache',
    });
    expect(Object.fromEntries(blocks.get('/assets/*') ?? [])).toEqual({
      'cache-control': 'public, max-age=31536000, immutable',
    });
    expect([...blocks.keys()]).toEqual(['/*', '/assets/*']);
  });

  it('answers 304 when the browser already has the file', async () => {
    const base = await listen();
    const first = await fetch(`${base}/`);
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[\w-]{22}"$/);
    const again = await fetch(`${base}/`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    const other = await fetch(`${base}/`, { headers: { 'if-none-match': '"something-else"' } });
    expect(other.status).toBe(200);
  });

  it('answers HEAD with headers and no body', async () => {
    const base = await listen();
    const response = await fetch(`${base}/`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(Number(response.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await response.text()).toBe('');
  });

  it('refuses other methods', async () => {
    const base = await listen();
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = await fetch(`${base}/`, { method, body: method === 'DELETE' ? null : 'x' });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
    }
  });

  it('never reaches outside its directory', async () => {
    const root = site();
    writeFileSync(join(root, '..', 'wirehop-outside.txt'), 'outside');
    dirs.push(join(root, '..', 'wirehop-outside.txt'));
    const base = await listen({ root });
    for (const path of [
      '/../wirehop-outside.txt',
      '/assets/../../wirehop-outside.txt',
      '/%2e%2e/wirehop-outside.txt',
      '/..%2fwirehop-outside.txt',
      '/assets/..%5c..%5cwirehop-outside.txt',
      '//etc/passwd',
      '/assets',
      '/assets/',
      '/index.html%00.js',
    ]) {
      const { status, body } = await raw(base, path);
      expect(status, path).toBe(404);
      expect(body).not.toContain('outside');
    }
  });

  it('serves the page under /debug as well, and under no other made-up name', async () => {
    const base = await listen();
    const page = await fetch(`${base}/`);
    const debug = await fetch(`${base}/debug`);
    expect(debug.status).toBe(200);
    expect(debug.headers.get('content-type')).toBe(page.headers.get('content-type'));
    expect(await debug.text()).toBe(await page.text());
    expect((await fetch(`${base}/debug/`)).status).toBe(404);
    expect((await fetch(`${base}/debugger`)).status).toBe(404);
  });

  it('reports that it is up', async () => {
    const base = await listen();
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok\n');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('closes a connection that sends oversized headers', async () => {
    const base = await listen();
    const { hostname, port } = new URL(base);
    const answer = await new Promise<string>((done) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`GET / HTTP/1.1\r\nHost: x\r\nX-Fill: ${'a'.repeat(20_000)}\r\n\r\n`);
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (text += chunk));
      socket.on('close', () => done(text));
      socket.on('error', () => done(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 431 /);
  });
});

describe('loading the page', () => {
  it('refuses a directory without index.html', () => {
    const root = mkdtempSync(join(tmpdir(), 'wirehop-site-'));
    dirs.push(root);
    expect(() => loadSite(root)).toThrow(ServerConfigError);
    expect(() => loadSite(join(root, 'missing'))).toThrow(ServerConfigError);
  });

  it('refuses a directory with too many files or too many bytes', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < SITE_LIMITS.maxFiles; i += 1) many[`assets/f${String(i)}.txt`] = 'x';
    expect(() => loadSite(site(many))).toThrow(/more than 256 files/);
    expect(() => loadSite(site({ 'big.txt': 'x'.repeat(SITE_LIMITS.maxBytes) }))).toThrow(
      /more than 16777216 bytes/,
    );
  });

  it('leaves out the settings file meant for a host of plain files', async () => {
    const root = site({ _headers: '/*\n  X-Test: 1\n', 'sw.js': 'self.x = 1;' });
    expect(loadSite(root).has('/_headers')).toBe(false);
    const base = await listen({ root });
    expect((await fetch(`${base}/_headers`)).status).toBe(404);
    // The worker must be checked again on each visit, or a device would never update.
    const worker = await fetch(`${base}/sw.js`);
    expect(worker.headers.get('cache-control')).toBe('no-cache');
    expect(worker.headers.get('content-type')).toContain('text/javascript');
  });

  it('gives unknown file types a type that browsers will not run', () => {
    const loaded = loadSite(site({ 'thing.xyz': 'x' }));
    expect(loaded.get('/thing.xyz')?.type).toBe('application/octet-stream');
  });
});

describe('the relay, mounted', () => {
  it('answers under /relay/ with its own headers', async () => {
    const base = await listen();
    const opened = await fetch(`${base}/relay/rooms`, { method: 'POST' });
    expect(opened.status).toBe(201);
    expect(opened.headers.get('cache-control')).toBe('no-store');
    const { code } = (await opened.json()) as { code: string };
    expect((await fetch(`${base}/relay/rooms/${code}/join`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/relay/nothing`)).status).toBe(404);
  });

  const open = (base: string, forwarded?: string): Promise<Response> =>
    fetch(`${base}/relay/rooms`, {
      method: 'POST',
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    });

  it('ignores X-Forwarded-For unless a proxy is trusted', async () => {
    const base = await listen({ limits: { opensPerMinute: 2 } });
    expect((await open(base, '198.51.100.1')).status).toBe(201);
    expect((await open(base, '198.51.100.2')).status).toBe(201);
    // A third address makes no difference: all three came from one socket address.
    expect((await open(base, '198.51.100.3')).status).toBe(429);
  });

  it('counts per forwarded address behind one trusted proxy', async () => {
    const base = await listen({ trustedProxies: 1, limits: { opensPerMinute: 1 } });
    expect((await open(base, '198.51.100.1')).status).toBe(201);
    expect((await open(base, '198.51.100.1')).status).toBe(429);
    expect((await open(base, '198.51.100.2')).status).toBe(201);
    // What the client wrote in front of the proxy's entry does not give it a fresh allowance.
    expect((await open(base, '203.0.113.9, 198.51.100.2')).status).toBe(429);
  });

  it('ends waiting requests when the server stops', async () => {
    const base = await listen();
    const opened = await fetch(`${base}/relay/rooms`, { method: 'POST' });
    const { code, token } = (await opened.json()) as { code: string; token: string };
    const waiting = fetch(`${base}/relay/rooms/${code}/messages?after=0`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(
      (response) => response.status,
      () => 'cut',
    );
    await new Promise((done) => setTimeout(done, 50));
    await running?.stop();
    running = undefined;
    expect([200, 404, 'cut']).toContain(await waiting);
  });
});

describe('the counted address', () => {
  const request = (
    forwarded: string | string[] | undefined,
    socket = '10.0.0.1',
  ): IncomingMessage =>
    ({
      socket: { remoteAddress: socket },
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    }) as unknown as IncomingMessage;

  it('is the socket address when no proxy is trusted', () => {
    expect(clientAddress(request('198.51.100.1'), 0)).toBe('10.0.0.1');
  });

  it('is the entry the nearest trusted proxy wrote', () => {
    expect(clientAddress(request('198.51.100.1'), 1)).toBe('198.51.100.1');
    expect(clientAddress(request('203.0.113.9, 198.51.100.1'), 1)).toBe('198.51.100.1');
    expect(clientAddress(request('203.0.113.9, 198.51.100.1, 10.9.9.9'), 2)).toBe('198.51.100.1');
    expect(clientAddress(request(['203.0.113.9', '2001:db8::1']), 1)).toBe('2001:db8::1');
  });

  it('falls back to the socket address when the header is missing, short or not an address', () => {
    expect(clientAddress(request(undefined), 1)).toBe('10.0.0.1');
    expect(clientAddress(request(''), 1)).toBe('10.0.0.1');
    expect(clientAddress(request('198.51.100.1'), 2)).toBe('10.0.0.1');
    expect(clientAddress(request('not-an-address'), 1)).toBe('10.0.0.1');
    expect(clientAddress(request('198.51.100.1:4000'), 1)).toBe('10.0.0.1');
  });
});

describe('configuration', () => {
  it('listens on loopback, port 8080, with no trusted proxy, unless told otherwise', () => {
    expect(readConfig({}, '/site')).toEqual({
      host: '127.0.0.1',
      port: 8080,
      // The directory is made absolute, which on Windows adds the drive.
      root: resolve('/site'),
      trustedProxies: 0,
      tls: undefined,
    });
  });

  it('takes its settings from the environment', () => {
    const config = readConfig(
      {
        HOST: '0.0.0.0',
        PORT: '9000',
        WIREHOP_WEB_ROOT: '/elsewhere',
        WIREHOP_TRUSTED_PROXIES: '1',
        WIREHOP_TLS_CERT: 'c.pem',
        WIREHOP_TLS_KEY: 'k.pem',
      },
      '/site',
    );
    expect(config).toMatchObject({ host: '0.0.0.0', port: 9000, root: resolve('/elsewhere') });
    expect(config.trustedProxies).toBe(1);
    expect(config.tls).toEqual({ cert: 'c.pem', key: 'k.pem' });
  });

  it('refuses malformed settings', () => {
    for (const env of [
      { PORT: '80a' },
      { PORT: '70000' },
      { PORT: '-1' },
      { PORT: '' },
      { WIREHOP_TRUSTED_PROXIES: '9' },
      { WIREHOP_TRUSTED_PROXIES: 'yes' },
      { WIREHOP_TLS_CERT: 'c.pem' },
      { WIREHOP_TLS_KEY: 'k.pem' },
    ])
      expect(() => readConfig(env, '/site'), JSON.stringify(env)).toThrow(ServerConfigError);
  });

  it('refuses a certificate it cannot read', () => {
    expect(() =>
      createSiteServer({
        root: site(),
        trustedProxies: 0,
        tls: { cert: '/nonexistent/c.pem', key: '/nonexistent/k.pem' },
      }),
    ).toThrow(/cannot read the certificate/);
  });
});
