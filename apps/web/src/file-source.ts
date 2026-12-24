import type { FileSource } from '@wirehop/web-core';

/**
 * Reads a chosen file for sending, front to back, through one open stream.
 *
 * The transfer engine asks for the file piece by piece, in order. Asking the browser for each
 * piece separately (`slice(offset, end)`) makes it find its place in the file again every
 * time, and for files that a phone's picker hands over as a stream that means reading from
 * the start again: slower with every piece. One stream is opened instead and read onwards.
 * A request that is not the next piece, as after a dropped link, opens a new stream there.
 *
 * At most the piece asked for plus one block of the browser's own choosing is held in memory.
 */
export function sequentialSource(
  file: Blob,
  name: string,
  onRead?: (milliseconds: number, bytes: number) => void,
): FileSource {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  /** Offset in the file of the first byte not yet handed out. */
  let position = 0;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  /** Requests are served one at a time, so two can never interleave on the stream. */
  let turn: Promise<unknown> = Promise.resolve();

  const reset = (): void => {
    const old = reader;
    reader = undefined;
    pending = [];
    pendingBytes = 0;
    void old?.cancel().catch(() => undefined);
  };

  const read = async (offset: number, length: number): Promise<Uint8Array> => {
    const started = performance.now();
    if (reader === undefined || offset !== position) {
      reset();
      reader = file.slice(offset).stream().getReader();
      position = offset;
    }
    try {
      while (pendingBytes < length) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        pending.push(value);
        pendingBytes += value.byteLength;
      }
    } catch (error) {
      reset();
      throw error;
    }
    // Fewer bytes than asked for means the file ended early; the engine treats that as changed.
    const out = new Uint8Array(Math.min(length, pendingBytes));
    let filled = 0;
    while (filled < out.byteLength) {
      const block = pending[0];
      if (block === undefined) break;
      const take = Math.min(block.byteLength, out.byteLength - filled);
      out.set(block.subarray(0, take), filled);
      filled += take;
      if (take === block.byteLength) pending.shift();
      else pending[0] = block.subarray(take);
    }
    pendingBytes -= filled;
    position += filled;
    onRead?.(performance.now() - started, filled);
    return out;
  };

  return {
    name,
    size: file.size,
    read(offset, length) {
      const result = turn.then(() => read(offset, length));
      turn = result.catch(() => undefined);
      return result;
    },
  };
}
