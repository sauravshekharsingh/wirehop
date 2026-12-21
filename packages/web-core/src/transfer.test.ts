import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { decodePeerMessage, encodePeerMessage } from './peer-message.js';
import type { PeerMessage } from './peer-message.js';
import {
  CHUNK_BYTES,
  MAX_CHUNK_BYTES,
  OFFER_TTL_MS,
  PAUSE_TTL_MS,
  RESUME_WAIT_MS,
  TransferEngine,
  TransferError,
  TransferProtocolError,
  WINDOW_BYTES,
} from './transfer.js';
import type { FileSink, FileSource, TransferHost } from './transfer.js';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';

function bytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

function source(name: string, content: Uint8Array): FileSource {
  return {
    name,
    size: content.byteLength,
    read: (offset, length) => Promise.resolve(content.slice(offset, offset + length)),
  };
}

class MemorySink implements FileSink {
  readonly parts: Uint8Array[] = [];
  finished = false;
  aborted = false;
  failWrites = false;
  write(chunk: Uint8Array): Promise<void> {
    if (this.failWrites) return Promise.reject(new Error('disk full'));
    this.parts.push(chunk.slice());
    return Promise.resolve();
  }
  finish(): Promise<void> {
    this.finished = true;
    return Promise.resolve();
  }
  abort(): Promise<void> {
    this.aborted = true;
    return Promise.resolve();
  }
  content(): Uint8Array {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.byteLength;
    }
    return out;
  }
}

interface Side {
  readonly engine: TransferEngine;
  readonly sinks: MemorySink[];
  /** Text messages this side sent, decoded. */
  readonly sent: PeerMessage[];
  paired: boolean;
  limit: number;
  sinkFails: boolean;
  /** Changes file bytes on their way out of this side. */
  tamper?: (chunk: Uint8Array) => Uint8Array;
  /** The link drops when this side has sent this many file bytes. */
  dropAfter?: number;
  /** The link drops instead of carrying a text message for which this returns true. */
  lose?: (message: PeerMessage) => boolean;
  timers: { at: number; run: () => void; cancelled: boolean }[];
  errors: unknown[];
  inbox: Promise<void>;
  /** The most bytes this side had sent beyond what the other side had stored. */
  maxAhead: number;
  sentBytes: number;
}

/** Two engines joined by an in-memory link that delivers in order, like the data channel. */
function link(): {
  a: Side;
  b: Side;
  settle: () => Promise<void>;
  advance: (ms: number) => void;
  /** Takes the link down or brings it back. While down, nothing sent arrives. */
  setDown: (down: boolean) => void;
  isDown: () => boolean;
} {
  let now = 0;
  let down = false;
  const make = (): Side =>
    ({
      sinks: [],
      sent: [],
      paired: true,
      limit: 1024 * 1024 * 1024,
      sinkFails: false,
      timers: [],
      errors: [],
      inbox: Promise.resolve(),
      maxAhead: 0,
      sentBytes: 0,
    }) as unknown as Side;
  const a = make();
  const b = make();
  const host = (self: Side, peer: Side): TransferHost => ({
    sendText(text) {
      const message = decodePeerMessage(text);
      if (!down && self.lose?.(message) === true) down = true;
      if (down) throw new Error('not connected');
      self.sent.push(message);
      if (message.type === 'trust') return;
      peer.inbox = peer.inbox
        .then(() => peer.engine.handleMessage(message))
        .catch((error: unknown) => void peer.errors.push(error));
    },
    sendChunk(chunk) {
      if (self.dropAfter !== undefined && self.sentBytes >= self.dropAfter) {
        self.dropAfter = undefined;
        down = true;
      }
      if (down) return Promise.reject(new Error('the link closed'));
      const out = (self.tamper?.(chunk) ?? chunk).slice();
      self.sentBytes += chunk.byteLength;
      const stored = peer.engine.view('incoming')?.bytes ?? 0;
      self.maxAhead = Math.max(self.maxAhead, self.sentBytes - stored);
      peer.inbox = peer.inbox
        .then(() => peer.engine.handleChunk(out))
        .catch((error: unknown) => void peer.errors.push(error));
      return Promise.resolve();
    },
    isPaired: () => self.paired,
    maxIncomingBytes: () => Promise.resolve(self.limit),
    createSink() {
      if (self.sinkFails) return Promise.reject(new Error('no storage'));
      const sink = new MemorySink();
      self.sinks.push(sink);
      return Promise.resolve(sink);
    },
    schedule(ms, run) {
      const timer = { at: now + ms, run, cancelled: false };
      self.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onChange: () => undefined,
  });
  (a as { engine: TransferEngine }).engine = new TransferEngine(host(a, b));
  (b as { engine: TransferEngine }).engine = new TransferEngine(host(b, a));
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 50; round += 1) {
      const before = [a.inbox, b.inbox];
      await Promise.all(before);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (before[0] === a.inbox && before[1] === b.inbox) return;
    }
    throw new Error('link never went quiet');
  };
  const advance = (ms: number): void => {
    now += ms;
    for (const side of [a, b]) {
      for (const timer of side.timers) {
        if (!timer.cancelled && timer.at <= now) {
          timer.cancelled = true;
          timer.run();
        }
      }
    }
  };
  return {
    a,
    b,
    settle,
    advance,
    setDown: (value) => {
      down = value;
    },
    isDown: () => down,
  };
}

async function expectTransferError(run: () => unknown, code: TransferError['code']): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TransferError);
  expect((caught as TransferError).code).toBe(code);
}

describe('a transfer', () => {
  it.each([
    ['an empty file', 0],
    ['one byte', 1],
    ['exactly one chunk', CHUNK_BYTES],
    ['one byte more than a chunk', CHUNK_BYTES + 1],
    ['more than two windows', 2 * WINDOW_BYTES + 12345],
  ])('delivers %s intact after the receiver accepts', async (_name, size) => {
    const { a, b, settle } = link();
    const content = bytes(size);
    a.engine.offer(source('report.pdf', content));
    await settle();

    // Consent first: nothing is stored, and no storage is even opened, before acceptance.
    expect(b.engine.view('incoming')).toMatchObject({ state: 'offered', name: 'report.pdf', size });
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'offered', bytes: 0 });
    expect(b.sinks).toHaveLength(0);

    await b.engine.accept();
    await settle();
    expect(b.engine.view('incoming')).toMatchObject({ state: 'completed', bytes: size });
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'completed', bytes: size });
    expect(b.sinks).toHaveLength(1);
    expect(b.sinks[0]?.finished).toBe(true);
    expect(b.sinks[0]?.aborted).toBe(false);
    expect(sha256(b.sinks[0]?.content() ?? new Uint8Array())).toEqual(sha256(content));
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    // The sender never ran more than one window (plus the chunk in hand) ahead.
    expect(a.maxAhead).toBeLessThanOrEqual(WINDOW_BYTES + CHUNK_BYTES);
  });

  it('runs in both directions at once', async () => {
    const { a, b, settle } = link();
    const one = bytes(300_000, 1);
    const two = bytes(200_000, 2);
    a.engine.offer(source('one', one));
    b.engine.offer(source('two', two));
    await settle();
    await Promise.all([a.engine.accept(), b.engine.accept()]);
    await settle();
    expect(b.sinks[0]?.content()).toEqual(one);
    expect(a.sinks[0]?.content()).toEqual(two);
    expect(a.engine.view('outgoing')?.state).toBe('completed');
    expect(b.engine.view('outgoing')?.state).toBe('completed');
  });

  it('makes the offered name safe before showing it', async () => {
    const { a, b, settle } = link();
    // Sent by a peer that does not clean names itself.
    await b.engine.handleMessage({
      type: 'offer',
      id: ID,
      name: '../../etc/pass\u202Ewd',
      size: 1,
    });
    expect(b.engine.view('incoming')?.name).toBe('pass_wd');
    await settle();
    expect(a.errors).toEqual([]);
  });
});

describe('consent and pairing', () => {
  it('refuses an offer from a device that is not paired, without asking', async () => {
    const { a, b, settle } = link();
    b.paired = false;
    a.engine.offer(source('x', bytes(10)));
    await settle();
    expect(b.engine.view('incoming')).toBeUndefined();
    expect(b.sinks).toHaveLength(0);
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'not-paired' });
  });

  it('will not offer to a device that is not paired here', async () => {
    const { a, b, settle } = link();
    a.paired = false;
    await expectTransferError(() => a.engine.offer(source('x', bytes(10))), 'NOT_PAIRED');
    await settle();
    expect(b.engine.view('incoming')).toBeUndefined();
  });

  it('refuses to accept after the device was unpaired', async () => {
    const { a, b, settle } = link();
    a.engine.offer(source('x', bytes(10)));
    await settle();
    b.paired = false;
    await expectTransferError(() => b.engine.accept(), 'NOT_PAIRED');
    await settle();
    expect(b.sinks).toHaveLength(0);
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'not-paired' });
  });

  it('sends nothing when the offer is declined', async () => {
    const { a, b, settle } = link();
    a.engine.offer(source('x', bytes(1000)));
    await settle();
    await b.engine.decline();
    await settle();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'declined' });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'declined' });
    expect(b.sinks).toHaveLength(0);
    expect(a.sentBytes).toBe(0);
  });

  it('ignores file bytes that arrive without an accepted offer', async () => {
    const { b } = link();
    await b.engine.handleChunk(bytes(100));
    await b.engine.handleMessage({ type: 'offer', id: ID, name: 'x', size: 100 });
    await b.engine.handleChunk(bytes(100));
    await b.engine.handleMessage({ type: 'done', id: ID, sha256: sha256(bytes(100)) });
    expect(b.sinks).toHaveLength(0);
    expect(b.engine.view('incoming')).toMatchObject({ state: 'offered', bytes: 0 });
  });

  it('has nothing to accept without an offer', async () => {
    const { b } = link();
    await expectTransferError(() => b.engine.accept(), 'NO_OFFER');
  });
});

describe('limits', () => {
  it('refuses a file larger than the receiver can take, without asking', async () => {
    const { a, b, settle } = link();
    b.limit = 99;
    a.engine.offer(source('x', bytes(100)));
    await settle();
    expect(b.engine.view('incoming')).toBeUndefined();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'too-large' });
    // A file of exactly the limit is fine.
    a.engine.offer(source('y', bytes(99)));
    await settle();
    expect(b.engine.view('incoming')?.state).toBe('offered');
  });

  it('takes one offer at a time in each direction', async () => {
    const { a, b, settle } = link();
    a.engine.offer(source('x', bytes(10)));
    await expectTransferError(() => a.engine.offer(source('y', bytes(10))), 'BUSY');
    await settle();
    // A peer that offers again anyway is told the receiver is busy.
    await b.engine.handleMessage({ type: 'offer', id: ID, name: 'z', size: 1 });
    expect(b.sent.at(-1)).toEqual({ type: 'reject', id: ID, reason: 'busy' });
    expect(b.engine.view('incoming')?.name).toBe('x');
  });

  it('expires an unanswered offer on both sides', async () => {
    const { a, b, settle, advance } = link();
    a.engine.offer(source('x', bytes(10)));
    await settle();
    advance(OFFER_TTL_MS - 1);
    await settle();
    expect(a.engine.view('outgoing')?.state).toBe('offered');
    advance(1);
    await settle();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'expired' });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'stopped' });
    await expectTransferError(() => b.engine.accept(), 'NO_OFFER');
    expect(b.sinks).toHaveLength(0);
  });

  it('does not expire an offer that was accepted', async () => {
    const { a, b, settle, advance } = link();
    a.engine.offer(source('x', bytes(10)));
    await settle();
    await b.engine.accept();
    await settle();
    advance(OFFER_TTL_MS * 2);
    await settle();
    expect(a.engine.view('outgoing')?.state).toBe('completed');
    expect(b.engine.view('incoming')?.state).toBe('completed');
  });

  it('treats an oversized piece and a false acknowledgement as protocol violations', async () => {
    const { a, b, settle } = link();
    await expect(b.engine.handleChunk(new Uint8Array(MAX_CHUNK_BYTES + 1))).rejects.toBeInstanceOf(
      TransferProtocolError,
    );
    a.engine.offer(source('x', bytes(10)));
    await settle();
    const id = a.engine.view('outgoing')?.id ?? '';
    await expect(a.engine.handleMessage({ type: 'ack', id, bytes: 11 })).rejects.toBeInstanceOf(
      TransferProtocolError,
    );
  });
});

describe('failures', () => {
  async function started(size: number): Promise<ReturnType<typeof link>> {
    const pair = link();
    pair.a.engine.offer(source('x', bytes(size)));
    await pair.settle();
    return pair;
  }

  it('rejects a file whose bytes were changed on the way', async () => {
    const pair = await started(200_000);
    let first = true;
    pair.a.tamper = (chunk) => {
      if (!first) return chunk;
      first = false;
      const copy = chunk.slice();
      copy[0] = (copy[0] ?? 0) ^ 1;
      return copy;
    };
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'hash-mismatch',
    });
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'hash-mismatch',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
    expect(pair.b.sinks[0]?.finished).toBe(false);
  });

  it('rejects more bytes than were offered', async () => {
    const { b } = link();
    await b.engine.handleMessage({ type: 'offer', id: ID, name: 'x', size: 10 });
    await b.engine.accept();
    await b.engine.handleChunk(bytes(8));
    await b.engine.handleChunk(bytes(3));
    expect(b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'size-mismatch' });
    expect(b.sent.at(-1)).toEqual({ type: 'fail', id: ID, reason: 'size-mismatch' });
    expect(b.sinks[0]?.aborted).toBe(true);
  });

  it('rejects fewer bytes than were offered', async () => {
    const { b } = link();
    await b.engine.handleMessage({ type: 'offer', id: ID, name: 'x', size: 10 });
    await b.engine.accept();
    await b.engine.handleChunk(bytes(9));
    await b.engine.handleMessage({ type: 'done', id: ID, sha256: sha256(bytes(9)) });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'size-mismatch' });
    expect(b.sinks[0]?.aborted).toBe(true);
    expect(b.sinks[0]?.finished).toBe(false);
  });

  it('stops when the file being sent changes underneath', async () => {
    const pair = link();
    const content = bytes(3 * CHUNK_BYTES);
    let reads = 0;
    pair.a.engine.offer({
      name: 'x',
      size: content.byteLength,
      read: (offset, length) => {
        reads += 1;
        return Promise.resolve(content.slice(offset, offset + (reads === 2 ? length - 1 : length)));
      },
    });
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'source-changed',
    });
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('stops when storage cannot be opened', async () => {
    const pair = await started(100);
    pair.b.sinkFails = true;
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'storage' });
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'storage' });
    expect(pair.a.sentBytes).toBe(0);
  });

  it('stops when a write fails part way', async () => {
    const pair = await started(100);
    await pair.b.engine.accept();
    const sink = pair.b.sinks[0];
    if (sink !== undefined) sink.failWrites = true;
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'storage' });
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'storage' });
    expect(sink?.aborted).toBe(true);
  });
});

describe('cancelling', () => {
  /** Holds the transfer open part way by never acknowledging beyond the first window. */
  async function midway(): Promise<ReturnType<typeof link> & { hold: { release: () => void } }> {
    const pair = link();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const content = bytes(8 * CHUNK_BYTES);
    pair.a.engine.offer({
      name: 'x',
      size: content.byteLength,
      read: async (offset, length) => {
        reads += 1;
        if (reads === 3) await gate;
        return content.slice(offset, offset + length);
      },
    });
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.b.engine.view('incoming')?.bytes).toBe(2 * CHUNK_BYTES);
    return { ...pair, hold: { release } };
  }

  it('by the sender discards what the receiver had stored', async () => {
    const pair = await midway();
    await pair.a.engine.cancel('outgoing');
    pair.hold.release();
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-here',
    });
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
    expect(pair.a.sentBytes).toBe(2 * CHUNK_BYTES);
  });

  it('by the receiver stops the sender', async () => {
    const pair = await midway();
    await pair.b.engine.cancel('incoming');
    pair.hold.release();
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-here',
    });
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
    expect(pair.a.errors).toEqual([]);
    expect(pair.b.errors).toEqual([]);
  });

  it('of an unanswered offer withdraws it', async () => {
    const pair = link();
    pair.a.engine.offer(source('x', bytes(10)));
    await pair.settle();
    await pair.a.engine.cancel('outgoing');
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    await expectTransferError(() => pair.b.engine.accept(), 'NO_OFFER');
  });

  it('happens on both sides when the link drops', async () => {
    const pair = await midway();
    await Promise.all([pair.a.engine.stop('link-lost'), pair.b.engine.stop('link-lost')]);
    pair.hold.release();
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('happens when the other device is unpaired here, and the other side is told', async () => {
    const pair = await midway();
    await pair.b.engine.stop('unpaired');
    pair.hold.release();
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'unpaired' });
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('lets a new transfer start afterwards, and forgets a dismissed one', async () => {
    const pair = await midway();
    await pair.a.engine.cancel('outgoing');
    pair.hold.release();
    await pair.settle();
    const content = bytes(1000, 7);
    pair.a.engine.offer(source('again', content));
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.b.sinks[1]?.content()).toEqual(content);
    pair.b.engine.dismiss('incoming');
    expect(pair.b.engine.view('incoming')).toBeUndefined();
  });
});

describe('several files together', () => {
  const files = [bytes(300_000, 1), bytes(0, 2), bytes(CHUNK_BYTES + 1, 3)];
  const sources = (): FileSource[] =>
    files.map((content, index) => source(`file-${index}`, content));
  const TOTAL = files.reduce((sum, content) => sum + content.byteLength, 0);

  it('are offered as one batch, accepted once, and each arrive intact', async () => {
    const { a, b, settle } = link();
    a.engine.offerAll(sources());
    await settle();

    // The user is shown how many files and how much in total before agreeing to anything.
    expect(b.engine.view('incoming')).toMatchObject({
      state: 'offered',
      name: 'file-0',
      batch: { index: 1, count: 3, totalBytes: TOTAL },
    });
    expect(a.engine.view('outgoing')).toMatchObject({
      state: 'offered',
      batch: { index: 1, count: 3 },
    });
    expect(b.sinks).toHaveLength(0);

    await b.engine.accept();
    await settle();
    expect(b.sinks.map((sink) => sink.content())).toEqual(files);
    expect(b.sinks.every((sink) => sink.finished && !sink.aborted)).toBe(true);
    expect(a.engine.view('outgoing')).toMatchObject({
      state: 'completed',
      batch: { index: 3, count: 3 },
    });
    expect(b.engine.view('incoming')).toMatchObject({
      state: 'completed',
      batch: { index: 3, count: 3 },
    });
    // Three offers, each with its own id, hash check and confirmation.
    const offers = a.sent.filter((message) => message.type === 'offer');
    expect(offers).toHaveLength(3);
    expect(new Set(offers.map((message) => message.id)).size).toBe(3);
    expect(a.sent.filter((message) => message.type === 'done')).toHaveLength(3);
    expect(b.sent.filter((message) => message.type === 'received')).toHaveLength(3);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
    // The sender is free again afterwards.
    a.engine.offer(source('after', bytes(10)));
  });

  it('sends a single file without any batch fields', () => {
    const { a } = link();
    a.engine.offerAll([source('only', bytes(10))]);
    expect(a.sent).toEqual([
      { type: 'offer', id: a.engine.view('outgoing')?.id, name: 'only', size: 10 },
    ]);
    expect(a.engine.view('outgoing')?.batch).toBeUndefined();
  });

  it('send nothing when the batch is declined', async () => {
    const { a, b, settle } = link();
    a.engine.offerAll(sources());
    await settle();
    await b.engine.decline();
    await settle();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'declined' });
    expect(a.sent.filter((message) => message.type === 'offer')).toHaveLength(1);
    expect(a.sentBytes).toBe(0);
    expect(b.sinks).toHaveLength(0);
    // Nothing is left queued.
    a.engine.offer(source('after', bytes(10)));
  });

  it('stop at the file that is cancelled, and the rest are not sent', async () => {
    const { a, b, settle } = link();
    const big = [bytes(3 * WINDOW_BYTES, 1), bytes(1000, 2), bytes(1000, 3)];
    a.dropAfter = undefined;
    a.engine.offerAll(big.map((content, index) => source(`file-${index}`, content)));
    await settle();
    // Cancelled by the receiver while the first file is on its way.
    const accepting = b.engine.accept();
    await b.engine.cancel('incoming');
    await accepting;
    await settle();
    expect(a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
      batch: { index: 1, count: 3 },
    });
    expect(a.sent.filter((message) => message.type === 'offer')).toHaveLength(1);
    expect(b.sinks.every((sink) => sink.aborted)).toBe(true);
  });

  it('are asked about again once a file of the batch has stopped', async () => {
    const { a, b, settle } = link();
    a.engine.offerAll(sources());
    await settle();
    const first = a.sent.find((message) => message.type === 'offer');
    const batch = first?.type === 'offer' ? first.batch : undefined;
    expect(batch).toBeDefined();
    if (batch === undefined) return;
    await b.engine.accept();
    await b.engine.cancel('incoming');
    await settle();
    // A sender that carries on regardless gets no further file through without the user.
    await b.engine.handleMessage({
      type: 'offer',
      id: ID,
      name: 'sneaked',
      size: 10,
      batch: { ...batch, index: 1 },
    });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'offered', name: 'sneaked' });
    expect(b.sinks.filter((sink) => !sink.aborted)).toHaveLength(0);
  });

  it('are not taken beyond the number or the total size the user agreed to', async () => {
    const more = link();
    const batch = { id: 'BBBBBBBBBBBBBBBBBBBBBB', count: 2, totalBytes: 20 };
    const offer = (id: string, index: number, size: number, name = `f${index}`) =>
      more.b.engine.handleMessage({ type: 'offer', id, name, size, batch: { ...batch, index } });
    const chunkAndDone = async (id: string, content: Uint8Array): Promise<void> => {
      await more.b.engine.handleChunk(content);
      await more.b.engine.handleMessage({ type: 'done', id, sha256: sha256(content) });
    };
    await offer('AAAAAAAAAAAAAAAAAAAAA0', 0, 10);
    await more.b.engine.accept();
    await chunkAndDone('AAAAAAAAAAAAAAAAAAAAA0', bytes(10));
    // Second file: more bytes than are left of the agreed total. Not taken without asking.
    await offer('AAAAAAAAAAAAAAAAAAAAA1', 1, 11);
    expect(more.b.engine.view('incoming')).toMatchObject({ state: 'offered' });
    await more.b.engine.decline();
    expect(more.b.sinks).toHaveLength(1);

    const count = link();
    const again = (id: string, index: number) =>
      count.b.engine.handleMessage({
        type: 'offer',
        id,
        name: `f${index}`,
        size: 0,
        batch: { ...batch, index },
      });
    await again('AAAAAAAAAAAAAAAAAAAAA0', 0);
    await count.b.engine.accept();
    await count.b.engine.handleMessage({
      type: 'done',
      id: 'AAAAAAAAAAAAAAAAAAAAA0',
      sha256: sha256(new Uint8Array()),
    });
    await again('AAAAAAAAAAAAAAAAAAAAA1', 1);
    await count.b.engine.handleMessage({
      type: 'done',
      id: 'AAAAAAAAAAAAAAAAAAAAA1',
      sha256: sha256(new Uint8Array()),
    });
    expect(count.b.engine.view('incoming')).toMatchObject({ state: 'completed' });
    // A third file in a batch of two is a new question for the user.
    await again('AAAAAAAAAAAAAAAAAAAAA2', 1);
    expect(count.b.engine.view('incoming')).toMatchObject({ state: 'offered' });
    expect(count.b.sinks).toHaveLength(2);
  });

  it('are refused as a whole, without asking, when they do not fit together', async () => {
    const { a, b, settle } = link();
    b.limit = TOTAL - 1;
    a.engine.offerAll(sources());
    await settle();
    expect(b.engine.view('incoming')).toBeUndefined();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'too-large' });
    expect(a.sent.filter((message) => message.type === 'offer')).toHaveLength(1);
  });

  it('stop when the receiving device unpairs part way', async () => {
    const { a, b, settle } = link();
    const big = [bytes(2 * WINDOW_BYTES, 1), bytes(1000, 2)];
    a.engine.offerAll(big.map((content, index) => source(`file-${index}`, content)));
    await settle();
    const accepting = b.engine.accept();
    // Unpaired on the receiver while the first file is arriving.
    b.paired = false;
    await accepting;
    await settle();
    expect(b.sinks).toHaveLength(1);
    expect(b.sinks[0]?.finished).toBe(true);
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'not-paired' });
    expect(b.sinks).toHaveLength(1);
  });

  it('continue after a dropped link, with the rest of the batch still agreed', async () => {
    const pair = link();
    const big = [bytes(1000, 1), bytes(3 * WINDOW_BYTES, 2), bytes(2000, 3)];
    pair.a.dropAfter = 1000 + WINDOW_BYTES;
    pair.a.engine.offerAll(big.map((content, index) => source(`file-${index}`, content)));
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.isDown()).toBe(true);
    pair.a.engine.pause();
    pair.b.engine.pause();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'paused', batch: { index: 2 } });
    pair.setDown(false);
    pair.b.engine.resume();
    pair.a.engine.resume();
    await pair.settle();
    expect(pair.b.sinks.map((sink) => sink.content())).toEqual(big);
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'completed',
      batch: { index: 3 },
    });
  });

  it('refuse an empty list, too many files, and a file without a name', async () => {
    const { a } = link();
    await expectTransferError(() => a.engine.offerAll([]), 'EMPTY_NAME');
    await expectTransferError(
      () =>
        a.engine.offerAll(Array.from({ length: 65 }, (_, index) => source(`f${index}`, bytes(1)))),
      'TOO_MANY',
    );
    await expectTransferError(
      () => a.engine.offerAll([source('ok', bytes(1)), source('', bytes(1))]),
      'EMPTY_NAME',
    );
    expect(a.sent).toEqual([]);
    // Exactly the most allowed is fine.
    a.engine.offerAll(Array.from({ length: 64 }, (_, index) => source(`f${index}`, bytes(1))));
    expect(a.engine.view('outgoing')).toMatchObject({
      batch: { index: 1, count: 64, totalBytes: 64 },
    });
  });

  it('leave nothing behind when the first offer cannot be sent', async () => {
    const pair = link();
    pair.setDown(true);
    expect(() => pair.a.engine.offerAll(sources())).toThrow();
    expect(pair.a.engine.view('outgoing')).toBeUndefined();
    pair.setDown(false);
    pair.a.engine.offerAll(sources());
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'offered' });
  });
});

describe('a dropped link', () => {
  const SIZE = 3 * WINDOW_BYTES + 777;

  /** A transfer that loses its link part way; both sides have been told the link dropped. */
  async function interrupted(size = SIZE, dropAfter = WINDOW_BYTES + 5 * CHUNK_BYTES) {
    const pair = link();
    const content = bytes(size, 7);
    pair.a.dropAfter = dropAfter;
    pair.a.engine.offer(source('big.bin', content));
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.isDown()).toBe(true);
    pair.a.engine.pause();
    pair.b.engine.pause();
    await pair.settle();
    return { ...pair, content };
  }

  function reconnect(pair: { setDown: (down: boolean) => void; a: Side; b: Side }): void {
    pair.setDown(false);
    pair.b.engine.resume();
    pair.a.engine.resume();
  }

  it('pauses a transfer on both sides and keeps what was stored', async () => {
    const { a, b } = await interrupted();
    const stored = b.engine.view('incoming')?.bytes ?? 0;
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'paused' });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'paused' });
    expect(stored).toBeGreaterThan(0);
    expect(stored).toBeLessThan(SIZE);
    expect(b.sinks[0]?.aborted).toBe(false);
    expect(b.sinks[0]?.finished).toBe(false);
  });

  it('continues from what the receiver has stored once the link is back', async () => {
    const pair = await interrupted();
    const { a, b, content, settle } = pair;
    const stored = b.engine.view('incoming')?.bytes ?? 0;
    const sentBefore = a.sentBytes;
    reconnect(pair);
    await settle();

    expect(b.sent).toContainEqual({
      type: 'resume',
      id: b.engine.view('incoming')?.id,
      bytes: stored,
    });
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'completed', bytes: SIZE });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'completed', bytes: SIZE });
    expect(b.sinks).toHaveLength(1);
    expect(b.sinks[0]?.finished).toBe(true);
    expect(b.sinks[0]?.content()).toEqual(content);
    // Only the missing part was sent again.
    expect(a.sentBytes - sentBefore).toBe(SIZE - stored);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
  });

  it('survives the link dropping more than once', async () => {
    const pair = await interrupted();
    const { a, b, content, settle } = pair;
    a.dropAfter = a.sentBytes + 6 * CHUNK_BYTES;
    reconnect(pair);
    await settle();
    expect(pair.isDown()).toBe(true);
    a.engine.pause();
    b.engine.pause();
    await settle();
    expect(b.engine.view('incoming')).toMatchObject({ state: 'paused' });
    reconnect(pair);
    await settle();
    expect(b.engine.view('incoming')).toMatchObject({ state: 'completed' });
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'completed' });
    expect(b.sinks[0]?.content()).toEqual(content);
  });

  it('still catches a file that changed while the transfer was paused', async () => {
    const pair = link();
    const content = bytes(SIZE, 7);
    const changed = content.slice();
    changed[10] = (changed[10] ?? 0) ^ 0xff;
    let current = content;
    pair.a.dropAfter = WINDOW_BYTES;
    pair.a.engine.offer({
      name: 'big.bin',
      size: SIZE,
      read: (offset, length) => Promise.resolve(current.slice(offset, offset + length)),
    });
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    pair.a.engine.pause();
    pair.b.engine.pause();
    // A byte the receiver already has is different in the source now.
    current = changed;
    reconnect(pair);
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'hash-mismatch',
    });
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'hash-mismatch',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('stops when the source has shrunk by the time it continues', async () => {
    const pair = link();
    let content = bytes(SIZE, 7);
    pair.a.dropAfter = WINDOW_BYTES;
    pair.a.engine.offer({
      name: 'big.bin',
      size: SIZE,
      read: (offset, length) => Promise.resolve(content.slice(offset, offset + length)),
    });
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    pair.a.engine.pause();
    pair.b.engine.pause();
    content = content.slice(0, 1000);
    reconnect(pair);
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'source-changed',
    });
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('gives up, and deletes the partial file, when no link comes back in time', async () => {
    const { a, b, advance, settle } = await interrupted();
    advance(PAUSE_TTL_MS - 1);
    expect(b.engine.view('incoming')).toMatchObject({ state: 'paused' });
    advance(1);
    await settle();
    expect(a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
    expect(b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
    expect(b.sinks[0]?.aborted).toBe(true);
  });

  it('ends on the receiver when the sender no longer has the transfer', async () => {
    const pair = await interrupted();
    // The sender gave up, as a reloaded page would have.
    await pair.a.engine.stop('link-lost');
    reconnect(pair);
    await pair.settle();
    expect(pair.a.sent.at(-1)).toMatchObject({ type: 'cancel' });
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-there',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
  });

  it('ends on the sender when the receiver never asks to continue', async () => {
    const pair = await interrupted();
    pair.setDown(false);
    // Only the sender learns that the link is back; the receiver has forgotten the transfer.
    pair.a.engine.resume();
    pair.advance(RESUME_WAIT_MS - 1);
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'paused' });
    pair.advance(1);
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
  });

  it('does not continue for a device that is no longer paired', async () => {
    const receiver = await interrupted();
    receiver.b.paired = false;
    reconnect(receiver);
    await receiver.settle();
    expect(receiver.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'link-lost',
    });
    expect(receiver.b.sinks[0]?.aborted).toBe(true);
    expect(receiver.b.sent.some((message) => message.type === 'resume')).toBe(false);

    const sender = await interrupted();
    sender.setDown(false);
    sender.b.engine.resume();
    // Unpaired on the sending device between the reconnect and the request to continue.
    sender.a.paired = false;
    await sender.settle();
    expect(sender.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'not-paired',
    });
    const sentAfter = sender.a.sentBytes;
    await sender.settle();
    expect(sender.a.sentBytes).toBe(sentAfter);
  });

  it('treats a request to continue beyond what was sent as a protocol violation', async () => {
    const pair = await interrupted();
    pair.setDown(false);
    const id = pair.a.engine.view('outgoing')?.id ?? '';
    await expect(
      pair.a.engine.handleMessage({ type: 'resume', id, bytes: SIZE }),
    ).rejects.toBeInstanceOf(TransferProtocolError);
  });

  it('answers a request to continue an unknown transfer with a cancel', async () => {
    const { a, settle } = link();
    await a.engine.handleMessage({ type: 'resume', id: ID, bytes: 0 });
    await settle();
    expect(a.sent).toEqual([{ type: 'cancel', id: ID }]);
  });

  it('completes on the sender when only the final confirmation was lost', async () => {
    const pair = link();
    const content = bytes(300_000, 3);
    pair.b.lose = (message) => message.type === 'received';
    pair.a.engine.offer(source('doc', content));
    await pair.settle();
    await pair.b.engine.accept();
    await pair.settle();
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'completed' });
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'verifying' });
    pair.a.engine.pause();
    pair.b.engine.pause();
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'paused' });
    pair.b.lose = undefined;
    reconnect(pair);
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'completed', bytes: 300_000 });
    expect(pair.b.sinks).toHaveLength(1);
  });

  it('ends an offer nobody had answered', async () => {
    const pair = link();
    pair.a.engine.offer(source('doc', bytes(10)));
    await pair.settle();
    pair.setDown(true);
    pair.a.engine.pause();
    pair.b.engine.pause();
    await pair.settle();
    expect(pair.a.engine.view('outgoing')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
    expect(pair.b.engine.view('incoming')).toMatchObject({ state: 'stopped', reason: 'link-lost' });
  });

  it('lets either side cancel while paused, deleting the partial file', async () => {
    const pair = await interrupted();
    await pair.b.engine.cancel('incoming');
    expect(pair.b.engine.view('incoming')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-here',
    });
    expect(pair.b.sinks[0]?.aborted).toBe(true);
    await pair.a.engine.cancel('outgoing');
    expect(pair.a.engine.view('outgoing')).toMatchObject({
      state: 'stopped',
      reason: 'cancelled-here',
    });
    // Nothing starts again when the link returns.
    reconnect(pair);
    await pair.settle();
    expect(pair.b.sent.some((message) => message.type === 'resume')).toBe(false);
  });

  it('ignores file bytes while paused', async () => {
    const { b } = await interrupted();
    const stored = b.engine.view('incoming')?.bytes;
    await b.engine.handleChunk(bytes(100));
    expect(b.engine.view('incoming')).toMatchObject({ state: 'paused', bytes: stored });
  });
});

describe('messages on the wire', () => {
  it('stay within the peer message format', () => {
    const { a } = link();
    a.engine.offer(source('n'.repeat(400), bytes(1)));
    const offer = a.sent[0];
    expect(offer?.type).toBe('offer');
    if (offer !== undefined) expect(decodePeerMessage(encodePeerMessage(offer))).toEqual(offer);
  });
});
