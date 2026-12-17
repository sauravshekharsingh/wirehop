import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ProtocolError } from '@wirehop/protocol';
import { commitNoOverwrite } from '../fs/commit.js';
import { TEMP_PREFIX, safeFileName } from '../fs/safe-name.js';

export interface ReceiveOptions {
  /** The request body. Read with backpressure; never buffered whole. */
  source: Readable;
  outDir: string;
  /** Peer-supplied display name. Sanitised here before it touches the disk. */
  name: string;
  expectedSize: number;
  expectedSha256: string;
  signal: AbortSignal;
  onProgress?: (bytesReceived: number) => void;
  /** Called once every byte has arrived, before the hash check and commit. */
  onVerifying?: () => void;
}

export interface ReceiveResult {
  finalPath: string;
  bytes: number;
  sha256: string;
}

/**
 * Streams one file to disk and commits it only if it is exactly what was offered.
 *
 * Bytes go to an exclusively created temporary file in the destination
 * directory. The final name appears only after the byte count and SHA-256 both
 * match and the data has been flushed. On any error, cancellation or mismatch
 * the temporary file is removed, so a partial or corrupt file is never left
 * under a final name.
 */
export async function receiveFile(options: ReceiveOptions): Promise<ReceiveResult> {
  const { source, expectedSize, expectedSha256, signal } = options;
  await mkdir(options.outDir, { recursive: true });
  const dir = await realpath(options.outDir);
  const tmpPath = join(dir, `${TEMP_PREFIX}${randomBytes(8).toString('hex')}.part`);

  const hash = createHash('sha256');
  let received = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > expectedSize) {
        callback(new ProtocolError('SIZE_MISMATCH', 'received more bytes than were offered'));
        return;
      }
      hash.update(chunk);
      options.onProgress?.(received);
      callback(null, chunk);
    },
  });
  // 'wx' fails if the name exists, so we never write into someone else's file.
  // flush: true fsyncs before close, so a committed file is on stable storage.
  const sink = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600, flush: true });

  try {
    await pipeline(source, meter, sink, { signal });
    if (received !== expectedSize) {
      throw new ProtocolError('SIZE_MISMATCH', 'received fewer bytes than were offered');
    }
    options.onVerifying?.();
    const sha256 = hash.digest('hex');
    if (sha256 !== expectedSha256) {
      throw new ProtocolError('HASH_MISMATCH', 'received data does not match the offered SHA-256');
    }
    const finalPath = await commitNoOverwrite(tmpPath, dir, safeFileName(options.name));
    return { finalPath, bytes: received, sha256 };
  } catch (error) {
    // Wait for the descriptor to close first; Windows cannot delete an open file.
    if (!sink.closed) {
      await new Promise<void>((resolve) => {
        sink.once('close', resolve);
        sink.destroy();
      });
    }
    await rm(tmpPath, { force: true, maxRetries: 3, retryDelay: 50 });
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
      throw new ProtocolError('DISK_FULL', 'not enough free disk space', { cause: error });
    }
    throw error;
  }
}
