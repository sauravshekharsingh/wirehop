import { sha256 } from '@noble/hashes/sha2.js';
import { MAX_BATCH_FILES, encodePeerMessage, newTransferId } from './peer-message.js';
import type { FailReason, OfferBatch, PeerMessage, RejectReason } from './peer-message.js';
import { safeFileName } from './safe-file-name.js';

/**
 * File offers, consent and transfer over one verified link.
 *
 * One file at a time in each direction. Nothing is written until the local user accepts an
 * offer, and offers are considered only from a device in this device's paired list. The
 * receiver acknowledges bytes as it stores them and the sender never has more than a fixed
 * window outstanding, so neither side buffers a whole file. The receiver checks size and
 * SHA-256 before the file counts as received.
 *
 * Several files can be offered together as a batch. They still travel one at a time, each
 * with its own offer, acknowledgements and hash check. The receiving user is asked once, with
 * the number of files and their total size in front of them, and later files of the batch are
 * taken without asking only while they stay within that number and that size. Anything that
 * stops one file ends the batch.
 *
 * A dropped link pauses a transfer instead of ending it. Both sides keep what they have, in
 * memory, for a limited time. When a link to the same device is up again the receiver says
 * how many bytes it has stored and the sender continues from there. The receiver's hash runs
 * over the whole file as before; the sender hashes the part it does not send again from its
 * source. Nothing survives a reload of either page.
 *
 * The engine knows nothing about browsers: the link, storage and timers are passed in.
 */

/** File bytes per binary message. */
export const CHUNK_BYTES = 64 * 1024;
/** The most a receiver takes in one binary message. */
export const MAX_CHUNK_BYTES = 256 * 1024;
/** The most the sender may have sent beyond what the receiver has acknowledged. */
export const WINDOW_BYTES = 4 * 1024 * 1024;
/** The receiver acknowledges at least this often. */
export const ACK_EVERY_BYTES = 256 * 1024;
/** How long an offer waits for an answer. */
export const OFFER_TTL_MS = 120_000;
/** How long a paused transfer is kept while there is no link. */
export const PAUSE_TTL_MS = 10 * 60_000;
/** How long a paused sender waits, once a link is back, to be told where to continue. */
export const RESUME_WAIT_MS = 15_000;

export type TransferDirection = 'incoming' | 'outgoing';
export type TransferState =
  | 'offered'
  | 'transferring'
  /** The link dropped part way. Continues if the same device reconnects in time. */
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'stopped';
export type StopReason =
  | RejectReason
  | FailReason
  | 'cancelled-here'
  | 'cancelled-there'
  | 'source-changed'
  | 'link-lost'
  | 'unpaired';

export interface TransferView {
  readonly id: string;
  readonly direction: TransferDirection;
  /** Incoming names are already made safe to show and to save under. */
  readonly name: string;
  readonly size: number;
  /** Incoming: bytes stored. Outgoing: bytes the receiver has confirmed storing. */
  readonly bytes: number;
  readonly state: TransferState;
  /** Set when state is 'stopped'. */
  readonly reason?: StopReason;
  /** Set when the file is one of several offered together. `index` counts from 1. */
  readonly batch?: { readonly index: number; readonly count: number; readonly totalBytes: number };
}

export interface FileSource {
  readonly name: string;
  readonly size: number;
  /** Reads exactly `length` bytes at `offset`; fewer means the file changed. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface FileSink {
  write(bytes: Uint8Array): Promise<void>;
  /** Called once, after size and hash have been checked. */
  finish(): Promise<void>;
  /** Discards everything written. Must not throw. */
  abort(): Promise<void>;
}

export interface TransferHost {
  /** Sends a text message. Throws if the link is gone. */
  sendText(text: string): void;
  /** Sends file bytes; resolves when the link has room for more. Rejects if the link is gone. */
  sendChunk(bytes: Uint8Array): Promise<void>;
  /** Whether the other device is in this device's paired list right now. */
  isPaired(): boolean;
  /** The largest file this device can take right now. */
  maxIncomingBytes(): Promise<number>;
  createSink(file: {
    readonly id: string;
    readonly name: string;
    readonly size: number;
  }): Promise<FileSink>;
  /** Runs `run` after `ms`; the returned function cancels it. */
  schedule(ms: number, run: () => void): () => void;
  /** Something visible changed. */
  onChange(): void;
}

export type TransferErrorCode =
  'BUSY' | 'NOT_PAIRED' | 'EMPTY_NAME' | 'TOO_LARGE' | 'TOO_MANY' | 'NO_OFFER';

export class TransferError extends Error {
  readonly code: TransferErrorCode;
  constructor(code: TransferErrorCode, message: string) {
    super(message);
    this.name = 'TransferError';
    this.code = code;
  }
}

/** The other device broke the rules badly enough that the link should be closed. */
export class TransferProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferProtocolError';
  }
}

interface Record {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  state: TransferState;
  reason?: StopReason;
  cancelTimer?: () => void;
  readonly batch?: OfferBatch;
}

/** What the local user agreed to when accepting the first file of a batch. */
interface AcceptedBatch {
  readonly id: string;
  readonly count: number;
  readonly totalBytes: number;
  /** Files of the batch accepted so far, and their sizes together. */
  files: number;
  bytes: number;
}

interface Outgoing extends Record {
  readonly source: FileSource;
  sent: number;
  acked: number;
  /** Counts send loops. A loop that is no longer the latest stops at its next step. */
  run: number;
  /** Wakes the send loop when the window opens or the transfer stops. */
  wake?: () => void;
}

interface Incoming extends Record {
  received: number;
  stored: number;
  ackedAt: number;
  sink?: FileSink;
  hasher: ReturnType<typeof sha256.create>;
}

const live = (record: Record | undefined): boolean =>
  record !== undefined && record.state !== 'completed' && record.state !== 'stopped';

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let difference = 0;
  for (let i = 0; i < a.byteLength; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

export class TransferEngine {
  private outgoing: Outgoing | undefined;
  private incoming: Incoming | undefined;
  /** Sending side: the files of a batch and which one is next. */
  private queue:
    | {
        readonly id: string;
        readonly totalBytes: number;
        readonly sources: FileSource[];
        next: number;
      }
    | undefined;
  /** Receiving side: the batch the local user accepted, if one is under way. */
  private accepted: AcceptedBatch | undefined;
  private readonly host: TransferHost;

  constructor(host: TransferHost) {
    this.host = host;
  }

  view(direction: TransferDirection): TransferView | undefined {
    const record = direction === 'incoming' ? this.incoming : this.outgoing;
    if (record === undefined) return undefined;
    const bytes =
      direction === 'incoming' ? (this.incoming?.stored ?? 0) : (this.outgoing?.acked ?? 0);
    return {
      id: record.id,
      direction,
      name: record.name,
      size: record.size,
      bytes,
      state: record.state,
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      ...(record.batch === undefined
        ? {}
        : {
            batch: {
              index: record.batch.index + 1,
              count: record.batch.count,
              totalBytes: record.batch.totalBytes,
            },
          }),
    };
  }

  /** Offers a file to the other device. Sending starts only if it accepts. */
  offer(source: FileSource): void {
    this.offerAll([source]);
  }

  /**
   * Offers several files together. The other device is asked once; the files then go one
   * after another. If any of them stops, for whatever reason, the rest are not sent.
   */
  offerAll(sources: readonly FileSource[]): void {
    if (live(this.outgoing) || this.queue !== undefined)
      throw new TransferError('BUSY', 'A file is already being sent. Wait for it or cancel it.');
    if (!this.host.isPaired())
      throw new TransferError('NOT_PAIRED', 'Pair with the other device before sending files.');
    if (sources.length === 0) throw new TransferError('EMPTY_NAME', 'Choose a file first.');
    if (sources.length > MAX_BATCH_FILES)
      throw new TransferError('TOO_MANY', `At most ${MAX_BATCH_FILES} files can be sent together.`);
    let totalBytes = 0;
    for (const source of sources) {
      if (!Number.isSafeInteger(source.size) || source.size < 0)
        throw new TransferError('TOO_LARGE', 'One of the files has no usable size.');
      if (source.name.length === 0)
        throw new TransferError('EMPTY_NAME', 'One of the files has no name.');
      totalBytes += source.size;
    }
    if (!Number.isSafeInteger(totalBytes))
      throw new TransferError('TOO_LARGE', 'Those files are too large together.');
    this.queue =
      sources.length === 1
        ? undefined
        : { id: newTransferId(), totalBytes, sources: [...sources], next: 0 };
    const [first] = sources;
    if (first === undefined) return;
    try {
      this.offerOne(first);
    } catch (error) {
      // The offer could not be sent at all, so there is nothing to show or wait for.
      this.queue = undefined;
      this.outgoing = undefined;
      throw error;
    }
  }

  /** Offers the next file of the queue, if the last one arrived and there is one. */
  private offerNext(): void {
    const queue = this.queue;
    if (queue === undefined) return;
    const source = queue.sources[queue.next];
    if (source === undefined) {
      this.queue = undefined;
      return;
    }
    try {
      this.offerOne(source);
    } catch {
      // The link went away between two files.
      if (this.outgoing !== undefined && live(this.outgoing))
        this.stopOutgoing(this.outgoing, 'link-lost');
      this.queue = undefined;
    }
  }

  private offerOne(source: FileSource): void {
    const queue = this.queue;
    const batch: OfferBatch | undefined =
      queue === undefined
        ? undefined
        : {
            id: queue.id,
            count: queue.sources.length,
            totalBytes: queue.totalBytes,
            index: queue.next,
          };
    if (queue !== undefined) queue.next += 1;
    const record: Outgoing = {
      ...(batch === undefined ? {} : { batch }),
      id: newTransferId(),
      // The receiver cleans the name again; this only keeps the message within its limits.
      name: safeFileName(source.name),
      size: source.size,
      state: 'offered',
      source,
      sent: 0,
      acked: 0,
      run: 0,
    };
    this.outgoing = record;
    this.send({
      type: 'offer',
      id: record.id,
      name: record.name,
      size: record.size,
      ...(batch === undefined ? {} : { batch }),
    });
    record.cancelTimer = this.host.schedule(OFFER_TTL_MS, () => {
      if (record !== this.outgoing || record.state !== 'offered') return;
      this.trySend({ type: 'cancel', id: record.id });
      this.stopOutgoing(record, 'expired');
    });
    this.host.onChange();
  }

  /**
   * The local user agrees to receive what is offered: one file, or a batch whose number of
   * files and total size they were shown.
   */
  async accept(): Promise<void> {
    const record = this.incoming;
    if (record === undefined || record.state !== 'offered')
      throw new TransferError('NO_OFFER', 'There is no offer waiting.');
    const batch = record.batch;
    // Agreeing to one file of a batch is agreeing to the batch as it was described.
    this.accepted =
      batch === undefined
        ? undefined
        : { id: batch.id, count: batch.count, totalBytes: batch.totalBytes, files: 0, bytes: 0 };
    await this.take(record);
  }

  /** Starts receiving an offered file: by the user's answer, or within an accepted batch. */
  private async take(record: Incoming): Promise<void> {
    if (!this.host.isPaired()) {
      this.trySend({ type: 'reject', id: record.id, reason: 'not-paired' });
      await this.stopIncoming(record, 'not-paired');
      throw new TransferError('NOT_PAIRED', 'Pair with the other device before receiving files.');
    }
    record.cancelTimer?.();
    record.state = 'transferring';
    if (this.accepted !== undefined && this.accepted.id === record.batch?.id) {
      this.accepted.files += 1;
      this.accepted.bytes += record.size;
    }
    this.host.onChange();
    let sink: FileSink;
    try {
      sink = await this.host.createSink({ id: record.id, name: record.name, size: record.size });
    } catch {
      if (record === this.incoming && record.state === 'transferring') {
        this.trySend({ type: 'reject', id: record.id, reason: 'storage' });
        await this.stopIncoming(record, 'storage');
      }
      return;
    }
    // The offer may have been withdrawn while storage was being prepared.
    if (record !== this.incoming || record.state !== 'transferring') {
      await sink.abort();
      return;
    }
    record.sink = sink;
    this.send({ type: 'accept', id: record.id });
  }

  /** The local user refuses the offered file. */
  async decline(): Promise<void> {
    const record = this.incoming;
    if (record === undefined || record.state !== 'offered') return;
    this.trySend({ type: 'reject', id: record.id, reason: 'declined' });
    await this.stopIncoming(record, 'declined');
  }

  /** The local user stops a transfer or withdraws an offer. */
  async cancel(direction: TransferDirection): Promise<void> {
    await this.end(direction, 'cancelled-here', true);
  }

  /**
   * The link dropped. Transfers under way are kept so they can continue if the same device
   * reconnects; unanswered offers end, because nobody can answer them.
   */
  pause(): void {
    const outgoing = this.outgoing;
    if (outgoing?.state === 'offered') this.stopOutgoing(outgoing, 'link-lost');
    else if (
      outgoing?.state === 'transferring' ||
      outgoing?.state === 'verifying' ||
      outgoing?.state === 'paused'
    )
      this.hold(outgoing);
    const incoming = this.incoming;
    if (incoming?.state === 'offered') void this.stopIncoming(incoming, 'link-lost');
    else if (incoming?.state === 'transferring' || incoming?.state === 'paused')
      this.hold(incoming);
  }

  /**
   * A link to the same device is up again and has passed the key check. The receiving side
   * asks for the rest of its file; the sending side waits to be asked.
   */
  resume(): void {
    const paired = this.host.isPaired();
    const incoming = this.incoming;
    if (incoming?.state === 'paused') {
      // Bytes hashed but not stored, or no storage at all, cannot be continued from.
      if (!paired || incoming.sink === undefined || incoming.received !== incoming.stored) {
        this.trySend({ type: 'cancel', id: incoming.id });
        void this.stopIncoming(incoming, 'link-lost');
      } else {
        incoming.cancelTimer?.();
        incoming.state = 'transferring';
        incoming.ackedAt = incoming.stored;
        this.trySend({ type: 'resume', id: incoming.id, bytes: incoming.stored });
        this.host.onChange();
      }
    } else if (incoming?.state === 'completed') {
      // The confirmation may have been lost with the old link. Saying it twice is harmless.
      this.trySend({ type: 'received', id: incoming.id });
    }
    const outgoing = this.outgoing;
    if (outgoing?.state === 'paused') {
      outgoing.cancelTimer?.();
      if (!paired) {
        this.trySend({ type: 'cancel', id: outgoing.id });
        this.stopOutgoing(outgoing, 'link-lost');
        return;
      }
      outgoing.cancelTimer = this.host.schedule(RESUME_WAIT_MS, () => {
        if (outgoing !== this.outgoing || outgoing.state !== 'paused') return;
        this.trySend({ type: 'cancel', id: outgoing.id });
        this.stopOutgoing(outgoing, 'link-lost');
      });
    }
  }

  /** Nothing may continue: the other device was unpaired here, or the link is given up on. */
  async stop(reason: 'link-lost' | 'unpaired'): Promise<void> {
    const tell = reason === 'unpaired';
    await this.end('outgoing', reason, tell);
    await this.end('incoming', reason, tell);
  }

  /** Forgets a finished or stopped transfer so it is no longer shown. */
  dismiss(direction: TransferDirection): void {
    if (direction === 'incoming' && !live(this.incoming)) this.incoming = undefined;
    if (direction === 'outgoing' && !live(this.outgoing)) this.outgoing = undefined;
    this.host.onChange();
  }

  /** Handles one text message from the verified peer, in order. */
  async handleMessage(message: Exclude<PeerMessage, { type: 'trust' }>): Promise<void> {
    switch (message.type) {
      case 'offer':
        await this.onOffer(message);
        return;
      case 'accept': {
        const record = this.outgoing;
        if (record?.id !== message.id || record.state !== 'offered') return;
        record.cancelTimer?.();
        record.state = 'transferring';
        this.host.onChange();
        void this.pump(record);
        return;
      }
      case 'reject': {
        const record = this.outgoing;
        if (record?.id === message.id && record.state === 'offered')
          this.stopOutgoing(record, message.reason);
        return;
      }
      case 'ack': {
        const record = this.outgoing;
        if (record?.id !== message.id || !live(record)) return;
        if (message.bytes > record.sent)
          throw new TransferProtocolError('acknowledged more than was sent');
        if (message.bytes > record.acked) {
          record.acked = message.bytes;
          record.wake?.();
          this.host.onChange();
        }
        return;
      }
      case 'resume': {
        const record = this.outgoing;
        if (record?.id !== message.id || record.state !== 'paused') {
          // This device no longer has that transfer, for instance after a reload.
          this.trySend({ type: 'cancel', id: message.id });
          return;
        }
        if (message.bytes > record.sent)
          throw new TransferProtocolError('asked to continue beyond what was sent');
        record.cancelTimer?.();
        if (!this.host.isPaired()) {
          this.trySend({ type: 'cancel', id: record.id });
          this.stopOutgoing(record, 'not-paired');
          return;
        }
        record.state = 'transferring';
        record.sent = message.bytes;
        record.acked = message.bytes;
        this.host.onChange();
        void this.pump(record, message.bytes);
        return;
      }
      case 'received': {
        const record = this.outgoing;
        // After a dropped link the confirmation can arrive for a transfer that is paused
        // with everything already sent.
        const waiting =
          record?.state === 'verifying' ||
          (record?.state === 'paused' && record.sent === record.size);
        if (record?.id !== message.id || !waiting) return;
        record.cancelTimer?.();
        record.acked = record.size;
        record.state = 'completed';
        this.host.onChange();
        this.offerNext();
        return;
      }
      case 'fail': {
        const record = this.outgoing;
        if (record?.id === message.id && live(record)) this.stopOutgoing(record, message.reason);
        return;
      }
      case 'cancel': {
        if (this.outgoing?.id === message.id && live(this.outgoing))
          this.stopOutgoing(this.outgoing, 'cancelled-there');
        if (this.incoming?.id === message.id && live(this.incoming))
          await this.stopIncoming(this.incoming, 'cancelled-there');
        return;
      }
      case 'done':
        await this.onDone(message.id, message.sha256);
        return;
    }
  }

  /** Handles one binary message: the next bytes of the file being received. */
  async handleChunk(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > MAX_CHUNK_BYTES)
      throw new TransferProtocolError('file bytes arrived in too large a piece');
    const record = this.incoming;
    // Bytes still in flight after a transfer stopped are dropped without comment.
    if (record?.state !== 'transferring' || record.sink === undefined) return;
    if (bytes.byteLength === 0) return;
    if (record.received + bytes.byteLength > record.size) {
      this.trySend({ type: 'fail', id: record.id, reason: 'size-mismatch' });
      await this.stopIncoming(record, 'size-mismatch');
      return;
    }
    record.received += bytes.byteLength;
    record.hasher.update(bytes);
    // The link may drop while this piece is being stored. It still counts once stored, so
    // that what was hashed and what was stored stay the same number of bytes.
    const kept = (): boolean =>
      record === this.incoming && (record.state === 'transferring' || record.state === 'paused');
    try {
      await record.sink.write(bytes);
    } catch {
      if (kept()) {
        this.trySend({ type: 'fail', id: record.id, reason: 'storage' });
        await this.stopIncoming(record, 'storage');
      }
      return;
    }
    if (!kept()) return;
    record.stored += bytes.byteLength;
    if (record.state !== 'transferring') {
      this.host.onChange();
      return;
    }
    if (record.stored - record.ackedAt >= ACK_EVERY_BYTES || record.stored === record.size) {
      record.ackedAt = record.stored;
      this.trySend({ type: 'ack', id: record.id, bytes: record.stored });
    }
    this.host.onChange();
  }

  private async onOffer(offer: {
    id: string;
    name: string;
    size: number;
    batch?: OfferBatch;
  }): Promise<void> {
    const reject = (reason: RejectReason): void =>
      this.trySend({ type: 'reject', id: offer.id, reason });
    // An offer from a device that is not paired here is refused without asking the user.
    if (!this.host.isPaired()) return reject('not-paired');
    if (live(this.incoming)) return reject('busy');
    const record: Incoming = {
      ...(offer.batch === undefined ? {} : { batch: offer.batch }),
      id: offer.id,
      name: safeFileName(offer.name),
      size: offer.size,
      state: 'offered',
      received: 0,
      stored: 0,
      ackedAt: 0,
      hasher: sha256.create(),
    };
    // Reserve the slot before the asynchronous space check so a second offer is seen as busy.
    this.incoming = record;
    let limit: number;
    try {
      limit = await this.host.maxIncomingBytes();
    } catch {
      limit = 0;
    }
    if (record !== this.incoming || record.state !== 'offered') return;
    // A later file of a batch the user accepted, still inside what they were shown.
    const accepted = this.accepted;
    const covered =
      offer.batch !== undefined &&
      accepted !== undefined &&
      accepted.id === offer.batch.id &&
      accepted.count === offer.batch.count &&
      accepted.totalBytes === offer.batch.totalBytes &&
      accepted.files < accepted.count &&
      accepted.bytes + offer.size <= accepted.totalBytes;
    // A batch must fit as a whole: its files stay in this device's storage until saved.
    const needed = offer.batch !== undefined && !covered ? offer.batch.totalBytes : offer.size;
    if (offer.size > limit || needed > limit) {
      this.incoming = undefined;
      if (covered) this.accepted = undefined;
      return reject('too-large');
    }
    if (covered) {
      try {
        await this.take(record);
      } catch {
        // Unpaired in the meantime: refused and reported to the sender by take().
      }
      return;
    }
    record.cancelTimer = this.host.schedule(OFFER_TTL_MS, () => {
      if (record !== this.incoming || record.state !== 'offered') return;
      this.trySend({ type: 'reject', id: record.id, reason: 'expired' });
      void this.stopIncoming(record, 'expired');
    });
    this.host.onChange();
  }

  private async onDone(id: string, expected: Uint8Array): Promise<void> {
    const record = this.incoming;
    if (record?.id !== id || record.state !== 'transferring' || record.sink === undefined) return;
    record.state = 'verifying';
    this.host.onChange();
    const reason: FailReason | undefined =
      record.received !== record.size
        ? 'size-mismatch'
        : sameBytes(record.hasher.digest(), expected)
          ? undefined
          : 'hash-mismatch';
    if (reason !== undefined) {
      this.trySend({ type: 'fail', id, reason });
      await this.stopIncoming(record, reason);
      return;
    }
    try {
      await record.sink.finish();
    } catch {
      this.trySend({ type: 'fail', id, reason: 'storage' });
      await this.stopIncoming(record, 'storage');
      return;
    }
    record.sink = undefined;
    record.state = 'completed';
    this.trySend({ type: 'received', id });
    this.host.onChange();
  }

  /**
   * Sends the file from `from` on, never more than one window ahead of what the receiver has
   * stored. `from` is above zero after a dropped link: the receiver has that much already, so
   * it is read and hashed again but not sent.
   */
  private async pump(record: Outgoing, from = 0): Promise<void> {
    record.run += 1;
    const run = record.run;
    const current = (): boolean => record.run === run && record.state === 'transferring';
    const hasher = sha256.create();
    const read = async (offset: number, length: number): Promise<Uint8Array | undefined> => {
      let chunk: Uint8Array;
      try {
        chunk = await record.source.read(offset, length);
      } catch {
        chunk = new Uint8Array(0);
      }
      if (!current()) return undefined;
      if (chunk.byteLength !== length) {
        this.trySend({ type: 'cancel', id: record.id });
        this.stopOutgoing(record, 'source-changed');
        return undefined;
      }
      return chunk;
    };
    try {
      for (let offset = 0; offset < from;) {
        const chunk = await read(offset, Math.min(CHUNK_BYTES, from - offset));
        if (chunk === undefined) return;
        hasher.update(chunk);
        offset += chunk.byteLength;
      }
      while (record.sent < record.size) {
        while (current() && record.sent - record.acked >= WINDOW_BYTES) {
          await new Promise<void>((resolve) => {
            record.wake = resolve;
          });
          record.wake = undefined;
        }
        if (!current()) return;
        const chunk = await read(record.sent, Math.min(CHUNK_BYTES, record.size - record.sent));
        if (chunk === undefined) return;
        hasher.update(chunk);
        record.sent += chunk.byteLength;
        await this.host.sendChunk(chunk);
      }
      if (!current()) return;
      record.state = 'verifying';
      this.host.onChange();
      this.send({ type: 'done', id: record.id, sha256: hasher.digest() });
    } catch {
      // The link went away under the send. Kept, in case the same device reconnects.
      if (record.run === run && (record.state === 'transferring' || record.state === 'verifying'))
        this.hold(record);
    }
  }

  /** Keeps a transfer whose link dropped, for a limited time. */
  private hold(record: Outgoing | Incoming): void {
    record.cancelTimer?.();
    record.state = 'paused';
    if ('wake' in record) record.wake?.();
    record.cancelTimer = this.host.schedule(PAUSE_TTL_MS, () => {
      if (record.state !== 'paused') return;
      if (record === this.outgoing) this.stopOutgoing(record, 'link-lost');
      else if (record === this.incoming) void this.stopIncoming(record, 'link-lost');
    });
    this.host.onChange();
  }

  private async end(
    direction: TransferDirection,
    reason: StopReason,
    tell: boolean,
  ): Promise<void> {
    if (direction === 'outgoing') {
      const record = this.outgoing;
      if (record === undefined || !live(record)) return;
      if (tell) this.trySend({ type: 'cancel', id: record.id });
      this.stopOutgoing(record, reason);
      return;
    }
    const record = this.incoming;
    if (record === undefined || !live(record)) return;
    if (tell) this.trySend({ type: 'cancel', id: record.id });
    await this.stopIncoming(record, reason);
  }

  private stopOutgoing(record: Outgoing, reason: StopReason): void {
    // The rest of a batch is not sent once one of its files has stopped.
    this.queue = undefined;
    record.cancelTimer?.();
    record.state = 'stopped';
    record.reason = reason;
    record.wake?.();
    this.host.onChange();
  }

  private async stopIncoming(record: Incoming, reason: StopReason): Promise<void> {
    // What the user agreed to ends with the file that stopped: more would need asking again.
    if (record.batch !== undefined && this.accepted?.id === record.batch.id)
      this.accepted = undefined;
    record.cancelTimer?.();
    record.state = 'stopped';
    record.reason = reason;
    const sink = record.sink;
    record.sink = undefined;
    this.host.onChange();
    if (sink !== undefined) await sink.abort();
  }

  private send(message: PeerMessage): void {
    this.host.sendText(encodePeerMessage(message));
  }

  /** For messages that are a courtesy: the link may already be gone. */
  private trySend(message: PeerMessage): void {
    try {
      this.send(message);
    } catch {
      // Nothing to do: the other side will see the link drop.
    }
  }
}
