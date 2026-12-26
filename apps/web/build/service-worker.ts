import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';

/**
 * The service worker that keeps the page's own files on the device, so that the page opens
 * with no network. It is written out at build time with the list of files in
 * that build and a name made from their contents.
 *
 * - It answers only for the files in its list, at this origin. Every other request, the
 *   relay's included, goes to the network untouched.
 * - A new build is a new worker with a new cache. The browser installs it beside the old one
 *   and starts using it only when no tab of the old one is left open, so a page never
 *   changes version in the middle of a transfer.
 * - Installing fails as a whole if any file cannot be fetched; the old version then stays.
 * - The page itself is saved as `/`, not `/index.html`: some hosts answer `/index.html`
 *   with a redirect to `/`, and a browser refuses to open a page from a saved answer that
 *   came through a redirect. For the same reason any redirected answer is copied clean
 *   before it is saved.
 */
export function serviceWorkerSource(cacheName: string, files: readonly string[]): string {
  return `// Generated at build time by apps/web/build/service-worker.ts. Do not edit.
const CACHE = ${JSON.stringify(cacheName)};
const FILES = ${JSON.stringify(files)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(
        FILES.map(async (file) => {
          const answer = await fetch(new Request(file, { cache: 'reload' }));
          if (!answer.ok) throw new Error('could not save ' + file);
          const clean = answer.redirected
            ? new Response(answer.body, {
                status: answer.status,
                statusText: answer.statusText,
                headers: answer.headers,
              })
            : answer;
          await cache.put(file, clean);
        }),
      ),
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(${JSON.stringify(CACHE_PREFIX)}) && name !== CACHE)
            .map((name) => caches.delete(name)),
        ),
      ),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // The page under its other names: the file itself, and the troubleshooting view.
  const path = url.pathname === '/index.html' || url.pathname === '/debug' ? '/' : url.pathname;
  if (!FILES.includes(path)) return;
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(path))
      .then((saved) => saved ?? fetch(event.request)),
  );
});
`;
}

export const CACHE_PREFIX = 'wirehop-';
export const SERVICE_WORKER_FILE = 'sw.js';
/** Never saved: debugging aids, settings for the host, and the worker itself. */
const NOT_SAVED = /(\.map$|^\/_headers$|^\/sw\.js$)/;

/** The URL paths of the files to save, sorted, and a cache name that changes when they do. */
export function describeBuild(outDir: string): { cacheName: string; files: string[] } {
  const root = resolve(outDir);
  const hash = createHash('sha256');
  const files: string[] = [];
  const entries = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const path of entries) {
    const url = '/' + path.slice(root.length + 1).replaceAll('\\', '/');
    if (NOT_SAVED.test(url)) continue;
    files.push(url === '/index.html' ? '/' : url);
    hash.update(url).update('\0').update(readFileSync(path)).update('\0');
  }
  return { cacheName: CACHE_PREFIX + hash.digest('hex').slice(0, 16), files };
}

/** Writes the worker into the finished build. */
export function serviceWorker(): Plugin {
  let outDir = 'dist';
  return {
    name: 'wirehop-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const { cacheName, files } = describeBuild(outDir);
      writeFileSync(join(outDir, SERVICE_WORKER_FILE), serviceWorkerSource(cacheName, files));
    },
  };
}
