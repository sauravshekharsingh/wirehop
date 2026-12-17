import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProtocolError } from '@wirehop/protocol';
import { hashFile } from './hash.js';
import { receiveFile, type ReceiveOptions } from './receive.js';

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Yields the payload in small pieces, the way a socket would. */
function chunked(data: Buffer, chunkSize = 1000): Readable {
  const pieces: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    pieces.push(data.subarray(offset, offset + chunkSize));
  }
  return Readable.from(pieces, { objectMode: false });
}

describe('receiveFile', () => {
  let outDir: string;

  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'wirehop-receive-'));
  });
  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  const options = (data: Buffer, overrides: Partial<ReceiveOptions> = {}): ReceiveOptions => ({
    source: chunked(data),
    outDir,
    name: 'payload.bin',
    expectedSize: data.length,
    expectedSha256: sha256(data),
    signal: new AbortController().signal,
    ...overrides,
  });

  const expectRejection = async (promise: Promise<unknown>, code: string): Promise<void> => {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(code);
  };

  it('writes a verified file and reports progress', async () => {
    const data = randomBytes(10_000);
    const progress: number[] = [];
    let verifying = 0;
    const result = await receiveFile(
      options(data, {
        onProgress: (bytes) => progress.push(bytes),
        onVerifying: () => verifying++,
      }),
    );
    expect(result).toEqual({
      finalPath: join(await realOutDir(), 'payload.bin'),
      bytes: 10_000,
      sha256: sha256(data),
    });
    expect(await readFile(result.finalPath)).toEqual(data);
    expect(progress.at(-1)).toBe(10_000);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(verifying).toBe(1);
    expect(await readdir(outDir)).toEqual(['payload.bin']);
  });

  it('handles a zero-byte file', async () => {
    const result = await receiveFile(options(Buffer.alloc(0), { name: 'empty.txt' }));
    expect(result.bytes).toBe(0);
    expect(result.sha256).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect((await stat(result.finalPath)).size).toBe(0);
  });

  it('rejects a hash mismatch and leaves nothing behind', async () => {
    const data = randomBytes(5_000);
    const tampered = Buffer.from(data);
    tampered[2_500] = tampered[2_500]! ^ 0xff;
    await expectRejection(
      receiveFile(options(data, { source: chunked(tampered) })),
      'HASH_MISMATCH',
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('rejects a short body and leaves nothing behind', async () => {
    const data = randomBytes(5_000);
    await expectRejection(
      receiveFile(options(data, { source: chunked(data.subarray(0, 4_000)) })),
      'SIZE_MISMATCH',
    );
    expect(await readdir(outDir)).toEqual([]);
  });

  it('stops as soon as more bytes arrive than were offered', async () => {
    const data = randomBytes(5_000);
    const extra = Buffer.concat([data, randomBytes(50_000)]);
    let seen = 0;
    await expectRejection(
      receiveFile(options(data, { source: chunked(extra), onProgress: (bytes) => (seen = bytes) })),
      'SIZE_MISMATCH',
    );
    expect(seen).toBeLessThanOrEqual(5_000);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('cleans up when cancelled mid-stream', async () => {
    const controller = new AbortController();
    const data = randomBytes(200_000);
    const promise = receiveFile(
      options(data, {
        signal: controller.signal,
        onProgress: (bytes) => {
          if (bytes >= 50_000) controller.abort();
        },
      }),
    );
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readdir(outDir)).toEqual([]);
  });

  it('cleans up when the source fails mid-stream', async () => {
    const data = randomBytes(20_000);
    async function* broken(): AsyncGenerator<Buffer> {
      yield data.subarray(0, 8_000);
      await Promise.resolve();
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    await expect(
      receiveFile(options(data, { source: Readable.from(broken(), { objectMode: false }) })),
    ).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(await readdir(outDir)).toEqual([]);
  });

  it('never overwrites an existing file', async () => {
    await writeFile(join(outDir, 'payload.bin'), 'already here');
    const data = randomBytes(1_000);
    const result = await receiveFile(options(data));
    expect(result.finalPath).toBe(join(await realOutDir(), 'payload (1).bin'));
    expect(await readFile(join(outDir, 'payload.bin'), 'utf8')).toBe('already here');
    expect(await readFile(result.finalPath)).toEqual(data);
  });

  it('keeps a hostile name inside the output directory', async () => {
    const data = randomBytes(100);
    const result = await receiveFile(options(data, { name: '../../../escape.txt' }));
    expect(result.finalPath).toBe(join(await realOutDir(), 'escape.txt'));
    expect(await readdir(outDir)).toEqual(['escape.txt']);
  });

  it.skipIf(process.platform === 'win32')('creates the file owner-only', async () => {
    const result = await receiveFile(options(randomBytes(10)));
    expect((await stat(result.finalPath)).mode & 0o777).toBe(0o600);
  });

  it('creates the output directory when it does not exist', async () => {
    const nested = join(outDir, 'a', 'b');
    const result = await receiveFile(options(randomBytes(10), { outDir: nested }));
    expect(await readdir(nested)).toEqual(['payload.bin']);
    expect(result.bytes).toBe(10);
  });

  async function realOutDir(): Promise<string> {
    const { realpath } = await import('node:fs/promises');
    return realpath(outDir);
  }
});

describe('hashFile', () => {
  it('matches a one-shot hash and counts bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wirehop-hash-'));
    try {
      const data = randomBytes(300_000);
      const path = join(dir, 'data.bin');
      await writeFile(path, data);
      expect(await hashFile(path)).toEqual({ sha256: sha256(data), bytes: 300_000 });
      const aborted = AbortSignal.abort();
      await expect(hashFile(path, aborted)).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
