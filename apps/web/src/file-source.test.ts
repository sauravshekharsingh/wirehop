import { describe, expect, it } from 'vitest';
import { sequentialSource } from './file-source.js';

function content(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + (i >> 8)) & 0xff;
  return out;
}

/** A blob that counts how often a stream is opened on it, and where. */
function counted(bytes: Uint8Array<ArrayBuffer>): { blob: Blob; opened: number[] } {
  const opened: number[] = [];
  const wrap = (blob: Blob, base: number): Blob =>
    new Proxy(blob, {
      get(target, property) {
        if (property === 'slice')
          return (start = 0, end?: number) => wrap(target.slice(start, end), base + start);
        if (property === 'stream')
          return () => {
            opened.push(base);
            return target.stream();
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
  return { blob: wrap(new Blob([bytes]), 0), opened };
}

describe('sequentialSource', () => {
  it('reports the name and size it was given', () => {
    const source = sequentialSource(new Blob([content(10)]), 'a.bin');
    expect([source.name, source.size]).toEqual(['a.bin', 10]);
  });

  it('reads a file piece by piece through one stream', async () => {
    const bytes = content(1_000_003);
    const { blob, opened } = counted(bytes);
    const source = sequentialSource(blob, 'a.bin');
    const out = new Uint8Array(bytes.byteLength);
    for (let offset = 0; offset < bytes.byteLength; offset += 65_536) {
      const length = Math.min(65_536, bytes.byteLength - offset);
      const piece = await source.read(offset, length);
      expect(piece.byteLength).toBe(length);
      out.set(piece, offset);
    }
    expect(out).toEqual(bytes);
    expect(opened).toEqual([0]);
  });

  it('opens a new stream at the right place when asked for a piece out of order', async () => {
    const bytes = content(300_000);
    const { blob, opened } = counted(bytes);
    const source = sequentialSource(blob, 'a.bin');
    expect(await source.read(0, 1000)).toEqual(bytes.slice(0, 1000));
    // As after a dropped link: back to the start to hash again, then on from the middle.
    expect(await source.read(0, 500)).toEqual(bytes.slice(0, 500));
    expect(await source.read(500, 500)).toEqual(bytes.slice(500, 1000));
    expect(await source.read(200_000, 7)).toEqual(bytes.slice(200_000, 200_007));
    expect(opened).toEqual([0, 0, 200_000]);
  });

  it('returns fewer bytes at the end of the file, and none beyond it', async () => {
    const bytes = content(100);
    const source = sequentialSource(new Blob([bytes]), 'a.bin');
    expect(await source.read(90, 20)).toEqual(bytes.slice(90));
    expect((await source.read(100, 10)).byteLength).toBe(0);
    expect((await source.read(0, 0)).byteLength).toBe(0);
  });

  it('serves overlapping requests one at a time, each with the right bytes', async () => {
    const bytes = content(500_000);
    const source = sequentialSource(new Blob([bytes]), 'a.bin');
    const [first, second, third] = await Promise.all([
      source.read(0, 100_000),
      source.read(100_000, 100_000),
      source.read(50, 10),
    ]);
    expect(first).toEqual(bytes.slice(0, 100_000));
    expect(second).toEqual(bytes.slice(100_000, 200_000));
    expect(third).toEqual(bytes.slice(50, 60));
  });

  it('passes a failed read on and recovers for the next one', async () => {
    const bytes = content(1000);
    let fail = true;
    const blob = new Blob([bytes]);
    const broken = new Proxy(blob, {
      get(target, property) {
        if (property === 'slice')
          return (start = 0) => {
            const part = target.slice(start);
            if (!fail) return part;
            return {
              stream: () =>
                new ReadableStream<Uint8Array>({
                  pull: (controller) => controller.error(new Error('file went away')),
                }),
            };
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const source = sequentialSource(broken, 'a.bin');
    await expect(source.read(0, 10)).rejects.toThrow('file went away');
    fail = false;
    expect(await source.read(0, 10)).toEqual(bytes.slice(0, 10));
  });

  it('reports how long each read took and how many bytes it gave', async () => {
    const seen: [number, number][] = [];
    const source = sequentialSource(new Blob([content(100)]), 'a.bin', (ms, bytes) =>
      seen.push([ms, bytes]),
    );
    await source.read(0, 60);
    await source.read(60, 60);
    expect(seen.map(([, bytes]) => bytes)).toEqual([60, 40]);
    expect(seen.every(([ms]) => ms >= 0)).toBe(true);
  });
});
