import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ControlClient,
  readDaemonFile,
  type DaemonStatus,
  type IncomingOfferView,
  type OutgoingTransferView,
} from '@wirehop/core';
import type { OfferRequest } from '@wirehop/protocol';

/** The built CLI entry point. `pnpm test:integration` builds it first. */
export const CLI_ENTRY = fileURLToPath(new URL('../../apps/cli/dist/index.js', import.meta.url));

export interface TestPeer {
  name: string;
  home: string;
  outDir: string;
  client: ControlClient;
  status: DaemonStatus;
  process: ChildProcess;
  /** Everything the daemon wrote to stderr so far. */
  logs: () => string;
  stop: () => Promise<void>;
  kill: () => Promise<void>;
}

const started: TestPeer[] = [];
const tempDirs: string[] = [];

export async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `wirehop-it-${label}-`));
  tempDirs.push(dir);
  return dir;
}

/** Starts a real daemon subprocess on loopback with its own home and output directory. */
export async function startPeer(name: string, extraArgs: string[] = []): Promise<TestPeer> {
  const root = await tempDir(name.toLowerCase());
  const home = join(root, 'home');
  const outDir = join(root, 'out');
  const child = spawn(
    process.execPath,
    [
      CLI_ENTRY,
      'start',
      '--name',
      name,
      '--home',
      home,
      '--out',
      outDir,
      '--port',
      '0',
      ...extraArgs,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdout.resume();
  const exited = once(child, 'exit');

  let client: ControlClient | undefined;
  let status: DaemonStatus | undefined;
  for (let attempt = 0; attempt < 200 && status === undefined; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`daemon ${name} exited early:\n${stderr}`);
    const file = await readDaemonFile(home);
    if (file) {
      client = new ControlClient(file.controlPort, file.controlToken);
      status = await client.status().catch(() => undefined);
    }
    if (status === undefined) await sleep(50);
  }
  if (!client || !status) {
    child.kill('SIGKILL');
    throw new Error(`daemon ${name} did not become ready:\n${stderr}`);
  }

  const peer: TestPeer = {
    name,
    home,
    outDir,
    client,
    status,
    process: child,
    logs: () => stderr,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // Ask the daemon to shut down through its control API. A signal is not
      // a graceful stop on Windows, where SIGTERM ends the process at once.
      await peer.client.shutdown().catch(() => undefined);
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    },
    kill: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    },
  };
  started.push(peer);
  return peer;
}

/** Stops every daemon and removes every temporary directory. Call from afterEach. */
export async function cleanup(): Promise<void> {
  await Promise.all(started.splice(0).map((peer) => peer.stop().catch(() => undefined)));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 })),
  );
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function cliProcess(
  home: string,
  args: string[],
): { child: ChildProcess; result: Promise<CliResult> } {
  const child = spawn(process.execPath, [CLI_ENTRY, '--home', home, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const result = once(child, 'exit').then(([code]) => ({
    code: typeof code === 'number' ? code : -1,
    stdout,
    stderr,
  }));
  return { child, result };
}

export function runCli(home: string, args: string[]): Promise<CliResult> {
  return cliProcess(home, args).result;
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | false> | T | undefined | false,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await sleep(25);
  }
}

export function waitForOffer(
  peer: TestPeer,
  predicate: (offer: IncomingOfferView) => boolean = () => true,
): Promise<IncomingOfferView> {
  return waitFor(
    async () => (await peer.client.offers()).find(predicate),
    `an offer on ${peer.name}`,
  );
}

export function waitForSend(
  peer: TestPeer,
  id: string,
  predicate: (send: OutgoingTransferView) => boolean,
  timeoutMs = 15_000,
): Promise<OutgoingTransferView> {
  return waitFor(
    async () => {
      const send = await peer.client.getSend(id);
      return predicate(send) ? send : undefined;
    },
    `send ${id} on ${peer.name}`,
    timeoutMs,
  );
}

export const TERMINAL = new Set(['completed', 'rejected', 'expired', 'cancelled', 'failed']);

/** Writes `size` pseudo-random bytes as a stream and returns the SHA-256. Synthetic data only. */
export async function makeFixture(
  dir: string,
  name: string,
  size: number,
): Promise<{ path: string; sha256: string }> {
  const path = join(dir, name);
  const hash = createHash('sha256');
  const sink = createWriteStream(path);
  const block = randomBytes(1024 * 1024);
  let remaining = size;
  let counter = 0;
  while (remaining > 0) {
    // Vary each block cheaply so the file is not one megabyte repeated.
    block.writeUInt32LE(counter++, 0);
    const piece = remaining >= block.length ? block : block.subarray(0, remaining);
    const copy = Buffer.from(piece);
    hash.update(copy);
    if (!sink.write(copy)) await once(sink, 'drain');
    remaining -= piece.length;
  }
  sink.end();
  await once(sink, 'finish');
  return { path, sha256: hash.digest('hex') };
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest('hex');
}

export const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Entries in a directory, or an empty list if it was never created. */
export async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

// --- Raw protocol client: lets a test behave like a hostile or buggy peer ----

export interface RawResponse {
  status: number;
  body: unknown;
}

export interface RawRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

export function raw(port: number, request: RawRequest): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const body = request.body === undefined ? undefined : Buffer.from(request.body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: request.method,
        path: request.path,
        agent: false,
        headers: {
          ...(body ? { 'content-length': String(body.length) } : {}),
          ...request.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            // leave as text
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    // A server that answers early may reset the socket while we are still
    // writing; the response (if any) has already been captured.
    req.end(body);
  });
}

export const SENDER_ID = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';

export function offerBody(data: Buffer, overrides: Record<string, unknown> = {}): OfferRequest {
  return {
    version: 1,
    sender: { deviceId: SENDER_ID, displayName: 'Raw Sender' },
    manifest: {
      files: [
        {
          fileId: 'file-1',
          name: 'raw.bin',
          size: data.length,
          sha256: sha256(data),
          ...overrides,
        },
      ],
    },
  };
}

export interface RawOffer {
  offerId: string;
  offerSecret: string;
  state: string;
  expiresAt: number;
}

export async function postOffer(
  port: number,
  body: unknown,
  idempotencyKey: string = randomUUID(),
): Promise<RawResponse> {
  return raw(port, {
    method: 'POST',
    path: '/v1/offers',
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify(body),
  });
}

export async function createOffer(
  port: number,
  data: Buffer,
  overrides: Record<string, unknown> = {},
): Promise<RawOffer> {
  const response = await postOffer(port, offerBody(data, overrides));
  if (response.status !== 201) {
    throw new Error(`offer was not created: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body as RawOffer;
}

export async function offerStatus(port: number, offer: RawOffer): Promise<Record<string, unknown>> {
  const response = await raw(port, {
    method: 'GET',
    path: `/v1/offers/${offer.offerId}`,
    headers: { authorization: `Bearer ${offer.offerSecret}` },
  });
  return response.body as Record<string, unknown>;
}

export function putFile(
  port: number,
  offerId: string,
  token: string,
  data: Buffer,
  options: { fileId?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return raw(port, {
    method: 'PUT',
    path: `/v1/transfers/${offerId}/files/${options.fileId ?? 'file-1'}`,
    headers: {
      'content-type': 'application/octet-stream',
      authorization: `Bearer ${token}`,
      ...options.headers,
    },
    body: data,
  });
}

export const errorCode = (response: RawResponse): unknown =>
  (response.body as { error?: { code?: unknown } } | null)?.error?.code;

export const FAKE_TOKEN = 'A'.repeat(43);
