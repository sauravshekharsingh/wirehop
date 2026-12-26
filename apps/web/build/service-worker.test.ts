import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { CACHE_PREFIX, describeBuild, serviceWorkerSource } from './service-worker.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A synthetic build output in a temporary directory. */
function build(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'wirehop-build-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

const PAGE = {
  'index.html': '<!doctype html>',
  'assets/app-1.js': 'one',
  'assets/app-1.js.map': '{}',
  'manifest.webmanifest': '{}',
  _headers: '/*',
  'sw.js': 'old worker',
};

describe('describeBuild', () => {
  it('lists the page and nothing else, in a fixed order', () => {
    // The page itself is listed as "/", the address people open.
    expect(describeBuild(build(PAGE)).files).toEqual([
      '/assets/app-1.js',
      '/',
      '/manifest.webmanifest',
    ]);
  });

  it('names the cache after the contents, so that a changed build is a new version', () => {
    const name = describeBuild(build(PAGE)).cacheName;
    expect(name).toMatch(new RegExp(`^${CACHE_PREFIX}[0-9a-f]{16}$`));
    expect(describeBuild(build(PAGE)).cacheName).toBe(name);
    expect(describeBuild(build({ ...PAGE, 'assets/app-1.js': 'two' })).cacheName).not.toBe(name);
    expect(describeBuild(build({ ...PAGE, 'icon.png': 'x' })).cacheName).not.toBe(name);
    // Files that are not saved do not make a new version.
    expect(describeBuild(build({ ...PAGE, 'sw.js': 'new worker' })).cacheName).toBe(name);
  });
});

interface FakeEvent {
  request: { url: string; method: string };
  respondWith(answer: Promise<unknown>): void;
  waitUntil(work: Promise<unknown>): void;
}

/** What the stand-in network answers, and what the stand-in cache holds. */
interface Answer {
  body: string;
  ok: boolean;
  redirected: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
}

const answerFor = (body: string, change: Partial<Answer> = {}): Answer => ({
  body,
  ok: true,
  redirected: false,
  status: 200,
  statusText: 'OK',
  headers: { 'x-from': 'network' },
  ...change,
});

/** Runs the generated worker against stand-ins for the browser's cache and network. */
function worker(
  saved: Record<string, Record<string, Answer>>,
  network: (url: string) => Answer = (url) => answerFor(`network ${url}`),
) {
  const handlers = new Map<string, (event: FakeEvent) => void>();
  const fetched: string[] = [];
  const caches = {
    open: (name: string) => {
      const store = (saved[name] ??= {});
      return Promise.resolve({
        put: (path: string, answer: Answer) => {
          store[path] = answer;
          return Promise.resolve();
        },
        match: (path: string) => Promise.resolve(store[path]),
      });
    },
    keys: () => Promise.resolve(Object.keys(saved)),
    delete: (name: string) => {
      delete saved[name];
      return Promise.resolve(true);
    },
  };
  runInNewContext(serviceWorkerSource('wirehop-new', ['/', '/assets/app-1.js']), {
    self: {
      location: { origin: 'https://page.example' },
      addEventListener: (type: string, handler: (event: FakeEvent) => void) =>
        handlers.set(type, handler),
    },
    caches,
    URL,
    Error,
    Promise,
    Request: class {
      readonly url: string;
      constructor(url: string) {
        this.url = url;
      }
    },
    // A copy made by the worker is never marked as redirected, as in a browser.
    Response: class {
      readonly ok = true;
      readonly redirected = false;
      readonly body: string;
      readonly status: number;
      readonly statusText: string;
      readonly headers: Record<string, string>;
      constructor(body: string, init: Pick<Answer, 'status' | 'statusText' | 'headers'>) {
        this.body = body;
        this.status = init.status;
        this.statusText = init.statusText;
        this.headers = init.headers;
      }
    },
    fetch: (request: { url: string }) => {
      fetched.push(request.url);
      return Promise.resolve(network(request.url));
    },
  });
  const dispatch = async (type: string, url = '', method = 'GET'): Promise<unknown> => {
    let answer: Promise<unknown> | undefined;
    handlers.get(type)?.({
      request: { url, method },
      respondWith: (given) => {
        answer = given;
      },
      waitUntil: (work) => {
        answer = work;
      },
    });
    return answer === undefined ? 'not handled' : answer;
  };
  return { dispatch, fetched };
}

describe('the generated worker', () => {
  it('saves its files when installed and removes older versions when it takes over', async () => {
    const saved: Record<string, Record<string, Answer>> = {
      'wirehop-old': { '/': answerFor('old') },
      'someone-else': { x: answerFor('y') },
    };
    const { dispatch } = worker(saved);
    await dispatch('install');
    expect(Object.keys(saved['wirehop-new'] ?? {})).toEqual(['/', '/assets/app-1.js']);
    // Until it takes over, the old version is still there for the tabs that use it.
    expect(saved['wirehop-old']).toBeDefined();
    await dispatch('activate');
    expect(Object.keys(saved).sort()).toEqual(['someone-else', 'wirehop-new']);
  });

  it('answers for its own files from what it saved, without the network', async () => {
    const { dispatch, fetched } = worker({});
    await dispatch('install');
    fetched.length = 0;
    for (const url of ['/', '/index.html', '/#j=ABCDEFGH', '/?x=1', '/debug', '/debug?x=1']) {
      expect(await dispatch('fetch', `https://page.example${url}`)).toMatchObject({
        body: 'network /',
      });
    }
    expect(await dispatch('fetch', 'https://page.example/assets/app-1.js')).toMatchObject({
      body: 'network /assets/app-1.js',
    });
    expect(fetched).toEqual([]);
  });

  it('never saves an answer that came through a redirect as it is', async () => {
    // A browser refuses to open a page from a saved answer marked as redirected.
    const saved: Record<string, Record<string, Answer>> = {};
    const { dispatch } = worker(saved, (url) =>
      answerFor(`network ${url}`, { redirected: url === '/assets/app-1.js' }),
    );
    await dispatch('install');
    const kept = saved['wirehop-new']?.['/assets/app-1.js'];
    expect(kept).toMatchObject({
      body: 'network /assets/app-1.js',
      status: 200,
      headers: { 'x-from': 'network' },
      redirected: false,
    });
    expect(saved['wirehop-new']?.['/']?.redirected).toBe(false);
  });

  it('does not install when a file cannot be fetched', async () => {
    const { dispatch } = worker({}, (url) =>
      answerFor('missing', { ok: url !== '/assets/app-1.js', status: 404 }),
    );
    await expect(dispatch('install')).rejects.toThrow('could not save /assets/app-1.js');
  });

  it('leaves everything else to the network: the relay, other sites, anything but GET', async () => {
    const { dispatch } = worker({});
    await dispatch('install');
    for (const [url, method] of [
      ['https://page.example/relay/status', 'GET'],
      ['https://page.example/relay/rooms', 'POST'],
      ['https://page.example/sw.js', 'GET'],
      ['https://page.example/unknown', 'GET'],
      ['https://other.example/', 'GET'],
      ['https://page.example/', 'POST'],
    ] as const) {
      expect(await dispatch('fetch', url, method)).toBe('not handled');
    }
  });

  it('falls back to the network for a listed file that is missing from the cache', async () => {
    const { dispatch, fetched } = worker({});
    expect(await dispatch('fetch', 'https://page.example/')).toMatchObject({
      body: 'network https://page.example/',
    });
    expect(fetched).toEqual(['https://page.example/']);
  });
});
