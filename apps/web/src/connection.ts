import {
  MAX_PEER_MESSAGE_CHARS,
  SetupPacketError,
  certificateFingerprint,
  createHello,
  decodePeerMessage,
  decodeSetupCode,
  encodeSetupPacket,
  encodeSetupPair,
  encodeTrustStatus,
  verifyHello,
} from '@wirehop/web-core';
import type { LinkFingerprints, PeerMessage } from '@wirehop/web-core';

/**
 * One direct connection to one other device, set up by exchanging two setup codes. The codes
 * travel through the relay or, without it, as QR codes or pasted text; this class does not
 * care which.
 * Direct only: no STUN or TURN server is configured, so nothing is relayed and a device lists
 * only the addresses of its own network interfaces. Nothing here checks that the other
 * device's addresses are on the local network.
 *
 * A link counts as connected only after the other device has proved, with its identity key,
 * that it is the far end of this very connection. Until then nothing it sends is used.
 *
 * Codes that people scan hold two attempts at the link. On the first the second
 * device stays silent until contacted, on the second it starts at once; which of the two
 * works depends on the devices. Both use one certificate. The first device uses the attempt
 * that opens first and says so by speaking on it; the second device follows.
 */

export type ConnectionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'preparing' }
  | { readonly kind: 'showing-code'; readonly role: Role; readonly code: string }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'verifying' }
  | {
      readonly kind: 'connected';
      /** The device id the other end proved. Whether it is paired is the caller's business. */
      readonly peerId: string;
      /** What the other device last said about having this device in its paired list. */
      readonly peerTrustsUs: boolean;
    }
  | { readonly kind: 'failed'; readonly reason: FailureReason }
  | { readonly kind: 'closed' };

export type Role = 'first' | 'second';

export type FailureReason =
  /** The browser listed no local address at all. */
  | 'no-addresses'
  /** Addresses were exchanged but the devices never reached each other. */
  | 'unreachable'
  /** The connection was up and then dropped. */
  | 'lost'
  /** WebRTC is missing or refused to start. */
  | 'unsupported'
  /** The other end did not prove its identity for this connection. */
  | 'not-verified'
  /** The other end, after proving its identity, sent something that is not understood. */
  | 'protocol';

/** The part of the device identity a connection needs. */
export interface LinkIdentity {
  readonly keyPair: CryptoKeyPair;
  readonly publicKey: Uint8Array;
  readonly deviceId: string;
}

export class ConnectionError extends Error {
  readonly code: 'WRONG_STEP' | 'BAD_CODE' | 'BUSY';
  constructor(code: ConnectionError['code'], message: string) {
    super(message);
    this.name = 'ConnectionError';
    this.code = code;
  }
}

/** What the browser reports about the link. Addresses only: no keys, passwords or content. */
export interface ConnectionDiagnostics {
  readonly ice: string;
  readonly gathering: string;
  readonly signaling: string;
  readonly channel: string;
  readonly localAddresses: readonly string[];
  readonly remoteAddresses: readonly string[];
  /** One line per address pair the browser tried: "local -> remote: state". */
  readonly attempts: readonly string[];
}

const MAX_DIAGNOSTIC_LINES = 32;

const GATHER_TIMEOUT_MS = 8_000;
/** How long to wait for the direct link once both codes are exchanged. */
const CONNECT_TIMEOUT_MS = 20_000;
/** How long the other device has to prove its identity once the link is up. */
const VERIFY_TIMEOUT_MS = 10_000;
/** Text messages waiting to be handled. A peer that floods past this is dropped. */
const MAX_QUEUED_MESSAGES = 16;
/**
 * File bytes waiting to be stored. The sender may be at most one 4 MiB window ahead of what
 * this device has acknowledged, so more than this means it is ignoring the protocol.
 */
const MAX_QUEUED_BYTES = 6 * 1024 * 1024;
const MAX_BINARY_MESSAGE_BYTES = 256 * 1024;
/** Sending pauses above the high mark until the browser's buffer drains to the low mark. */
const SEND_BUFFER_HIGH_BYTES = 4 * 1024 * 1024;
const SEND_BUFFER_LOW_BYTES = 512 * 1024;

/** What a verified peer sends beyond the trust status. */
export type TransferMessage = Exclude<PeerMessage, { type: 'trust' }>;

export interface ConnectionHandlers {
  onState(state: ConnectionState): void;
  /**
   * Called in order for each message from a peer that has passed the key check. A rejected
   * promise closes the link.
   */
  onMessage(message: TransferMessage): Promise<void>;
  onChunk(bytes: Uint8Array): Promise<void>;
  /** Low-level link events for the troubleshooting panel. States only, never content. */
  onTrace?(event: string): void;
}
const CHANNEL_LABEL = 'wirehop';
/** Never applied: the number of descriptions is checked against the attempts first. */
const NO_DESCRIPTION: RTCSessionDescriptionInit = { type: 'rollback' };
const CERTIFICATE_ALGORITHM: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };

/** One attempt at the link. A scanned exchange has two until one of them is chosen. */
interface Leg {
  readonly peer: RTCPeerConnection;
  channel: RTCDataChannel | undefined;
}

export class QrConnection {
  /** Every attempt still alive. Exactly one once the link is chosen. */
  private legs: Leg[] = [];
  /** The chosen attempt. Unset until its channel is in use. */
  private peer: RTCPeerConnection | undefined;
  private channel: RTCDataChannel | undefined;
  /** Second device of a two-attempt exchange: use the attempt the first device speaks on. */
  private followsPeer = false;
  private current: ConnectionState = { kind: 'idle' };
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private queued = 0;
  private queuedBytes = 0;
  private inbox: Promise<void> = Promise.resolve();
  /** Settles once this device's own hello has gone out on the current channel. */
  private helloSent: Promise<void> = Promise.resolve();
  private readonly identity: LinkIdentity;
  private readonly handlers: ConnectionHandlers;

  constructor(identity: LinkIdentity, handlers: ConnectionHandlers) {
    this.identity = identity;
    this.handlers = handlers;
  }

  get state(): ConnectionState {
    return this.current;
  }

  /**
   * First device: creates the code that the second device reads. A code that a person will
   * scan asks for two attempts; one that travels through the relay holds one.
   */
  async start(options: { readonly attempts?: 1 | 2 } = {}): Promise<void> {
    if (this.current.kind !== 'idle')
      throw new ConnectionError('BUSY', 'A connection is already in progress.');
    this.set({ kind: 'preparing' });
    const legs = await this.createLegs(options.attempts ?? 1);
    if (legs === undefined) return;
    for (const leg of legs) {
      this.attach(leg, leg.peer.createDataChannel(CHANNEL_LABEL, { ordered: true }));
      await leg.peer.setLocalDescription(await leg.peer.createOffer());
    }
    await this.showCode(legs, 'first');
  }

  /**
   * Takes a code read from the other device. On the second device this produces the answer
   * code to show; on the first device it completes the exchange.
   *
   * With `silent` given, the code came through the relay and must hold one attempt; `silent`
   * says whether this device waits to be contacted. Without it the code was scanned or pasted
   * and must hold two attempts.
   */
  async accept(text: string, options: { readonly silent?: boolean } = {}): Promise<void> {
    let descriptions;
    try {
      descriptions = decodeSetupCode(text.trim());
    } catch (error) {
      if (error instanceof SetupPacketError) throw new ConnectionError('BAD_CODE', error.message);
      throw error;
    }
    const scanned = options.silent === undefined;
    if (scanned && descriptions.length !== 2) {
      throw new ConnectionError(
        'BAD_CODE',
        'That code is from an older version of this page. Reload the page on both devices.',
      );
    }
    if (!scanned && descriptions.length !== 1) {
      throw new ConnectionError('BAD_CODE', 'That code cannot be used here.');
    }
    // A silent device is not told the other one's addresses, so it sends nothing until it is
    // contacted and then answers on the path the contact came in by. Some devices can answer
    // on the local network but cannot be the first to speak; see docs/web-client.md.
    const prepared = descriptions.map((description, index) => {
      const silent = scanned ? description.type === 'offer' && index === 0 : options.silent;
      if (silent !== true) return description;
      return {
        type: description.type,
        sdp: description.sdp
          .split('\r\n')
          .filter((line) => !line.startsWith('a=candidate:'))
          .join('\r\n'),
      };
    });

    if (prepared[0]?.type === 'offer') {
      // Both devices tapped "Show my code". Nobody can have used this device's code yet,
      // because the other one is still showing a first code, so drop it and reply instead.
      if (this.current.kind === 'showing-code' && this.current.role === 'first') this.close();
      if (this.current.kind !== 'idle') {
        throw new ConnectionError(
          'WRONG_STEP',
          'This device is already part way through connecting. Tap "Start again" on both devices.',
        );
      }
      this.set({ kind: 'preparing' });
      const legs = await this.createLegs(prepared.length);
      if (legs === undefined) return;
      this.followsPeer = scanned;
      for (const [index, leg] of legs.entries()) {
        leg.peer.ondatachannel = (event) => {
          if (event.channel.label === CHANNEL_LABEL && leg.channel === undefined)
            this.attach(leg, event.channel);
          else event.channel.close();
        };
        try {
          await leg.peer.setRemoteDescription(prepared[index] ?? NO_DESCRIPTION);
        } catch {
          this.close();
          throw new ConnectionError('BAD_CODE', 'The browser could not use that code.');
        }
        await leg.peer.setLocalDescription(await leg.peer.createAnswer());
      }
      await this.showCode(legs, 'second');
      return;
    }

    if (this.current.kind !== 'showing-code' || this.current.role !== 'first') {
      throw new ConnectionError(
        'WRONG_STEP',
        'That is a reply code. Tap "Show my code" on this device first, or scan the other device\'s first code.',
      );
    }
    const legs = this.legs;
    if (legs.length !== prepared.length) {
      throw new ConnectionError(
        'BAD_CODE',
        'That reply does not match the code this device showed.',
      );
    }
    try {
      await Promise.all(
        legs.map((leg, index) => leg.peer.setRemoteDescription(prepared[index] ?? NO_DESCRIPTION)),
      );
    } catch {
      throw new ConnectionError('BAD_CODE', 'The browser could not use that code.');
    }
    if (this.current.kind === 'showing-code') this.set({ kind: 'connecting' });
    this.startTimer(CONNECT_TIMEOUT_MS, 'connecting', 'unreachable');
  }

  /**
   * Second device, when its reply went through the relay: the first device has it at once, so
   * the link must come up soon. With a scanned reply there is no telling when it is read.
   */
  expectLink(): void {
    if (this.current.kind !== 'showing-code' || this.current.role !== 'second') return;
    this.set({ kind: 'connecting' });
    this.startTimer(CONNECT_TIMEOUT_MS, 'connecting', 'unreachable');
  }

  /**
   * Tells the other device whether this one has it in its paired list. Sent only to a device
   * that has proved its identity; ignored otherwise.
   */
  announceTrust(paired: boolean): void {
    if (this.current.kind !== 'connected' || this.channel?.readyState !== 'open') return;
    try {
      this.channel.send(encodeTrustStatus(paired));
    } catch {
      this.fail('lost');
    }
  }

  /** Sends a text message to a peer that has passed the key check. Throws otherwise. */
  sendText(text: string): void {
    const channel = this.openChannel();
    channel.send(text);
  }

  /** Sends file bytes and resolves once the browser's send buffer has room for more. */
  async sendChunk(bytes: Uint8Array): Promise<void> {
    const channel = this.openChannel();
    channel.send(bytes as Uint8Array<ArrayBuffer>);
    if (channel.bufferedAmount <= SEND_BUFFER_HIGH_BYTES) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
      };
      const onLow = (): void => {
        finish();
        resolve();
      };
      const onClose = (): void => {
        finish();
        reject(new Error('the link closed'));
      };
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
    });
  }

  private openChannel(): RTCDataChannel {
    if (this.current.kind !== 'connected' || this.channel?.readyState !== 'open')
      throw new Error('not connected');
    return this.channel;
  }

  close(): void {
    this.teardown();
    if (this.current.kind !== 'idle') this.set({ kind: 'closed' });
    this.current = { kind: 'idle' };
  }

  private teardown(): void {
    this.clearConnectTimer();
    const legs = this.legs;
    this.legs = [];
    this.peer = undefined;
    this.channel = undefined;
    this.followsPeer = false;
    this.queued = 0;
    this.queuedBytes = 0;
    this.inbox = Promise.resolve();
    this.helloSent = Promise.resolve();
    for (const leg of legs) closeLeg(leg);
  }

  /** Gives up one attempt and keeps the others. */
  private discard(leg: Leg): void {
    this.legs = this.legs.filter((other) => other !== leg);
    closeLeg(leg);
  }

  /** Ends the link at once and reports why. Used when the other end cannot be trusted. */
  private drop(reason: FailureReason): void {
    this.teardown();
    this.fail(reason);
  }

  /** A snapshot for troubleshooting, or undefined when there is no connection attempt. */
  async diagnostics(): Promise<ConnectionDiagnostics | undefined> {
    const leg = this.legs.find((other) => other.peer === this.peer) ?? this.legs[0];
    if (leg === undefined) return undefined;
    const { peer, channel } = leg;
    const attempts: string[] = [];
    try {
      const stats = await peer.getStats();
      const entries = new Map<string, Record<string, unknown>>();
      stats.forEach((entry: Record<string, unknown>, id: string) => entries.set(id, entry));
      const describe = (id: unknown): string => {
        const candidate = typeof id === 'string' ? entries.get(id) : undefined;
        if (candidate === undefined) return '?';
        return `${text(candidate.address ?? candidate.ip)}:${text(candidate.port)}`;
      };
      for (const entry of entries.values()) {
        if (entry.type !== 'candidate-pair' || attempts.length >= MAX_DIAGNOSTIC_LINES) continue;
        attempts.push(
          `${describe(entry.localCandidateId)} -> ${describe(entry.remoteCandidateId)}: ${text(entry.state)}`,
        );
      }
    } catch {
      attempts.push('statistics unavailable');
    }
    return {
      ice: peer.iceConnectionState,
      gathering: peer.iceGatheringState,
      signaling: peer.signalingState,
      channel: channel?.readyState ?? 'none',
      localAddresses: hostAddresses(peer.localDescription),
      remoteAddresses: hostAddresses(peer.remoteDescription),
      attempts,
    };
  }

  private set(state: ConnectionState): void {
    this.current = state;
    this.handlers.onState(state);
  }

  private fail(reason: FailureReason): void {
    if (this.current.kind === 'failed') return;
    this.clearConnectTimer();
    this.set({ kind: 'failed', reason });
  }

  /**
   * Creates the attempts of one exchange. Two attempts share a certificate, so that the code
   * carries one fingerprint and the key check is the same whichever attempt is used.
   */
  private async createLegs(count: number): Promise<Leg[] | undefined> {
    const legs: Leg[] = [];
    try {
      const configuration: RTCConfiguration = { iceServers: [] };
      if (count > 1) {
        configuration.certificates = [
          await RTCPeerConnection.generateCertificate(CERTIFICATE_ALGORITHM),
        ];
      }
      for (let index = 0; index < count; index += 1) {
        legs.push({ peer: new RTCPeerConnection(configuration), channel: undefined });
      }
    } catch {
      for (const leg of legs) closeLeg(leg);
      this.fail('unsupported');
      return undefined;
    }
    // The connection may have been closed while the certificate was made.
    if (this.current.kind !== 'preparing') {
      for (const leg of legs) closeLeg(leg);
      return undefined;
    }
    this.legs = legs;
    for (const [index, leg] of legs.entries()) {
      const { peer } = leg;
      const name = count > 1 ? `attempt ${String(index + 1)}: ` : '';
      const alive = (): boolean => this.legs.includes(leg);
      peer.onicegatheringstatechange = () => {
        if (alive()) this.handlers.onTrace?.(`${name}gathering ${peer.iceGatheringState}`);
      };
      peer.onconnectionstatechange = () => {
        if (alive()) this.handlers.onTrace?.(`${name}link ${peer.connectionState}`);
      };
      peer.oniceconnectionstatechange = () => {
        if (!alive()) return;
        this.handlers.onTrace?.(`${name}ice ${peer.iceConnectionState}`);
        const up = this.current.kind === 'connected' || this.current.kind === 'verifying';
        if (peer.iceConnectionState === 'failed') {
          // One attempt of two failing is expected; the other may still connect.
          if (this.legs.length > 1) this.discard(leg);
          else this.fail(up ? 'lost' : 'unreachable');
        } else if (peer.iceConnectionState === 'disconnected' && up) this.fail('lost');
      };
    }
    return legs;
  }

  /**
   * Settles on one attempt: it becomes the link, the others are closed, and the key check
   * starts on it.
   */
  private choose(leg: Leg, channel: RTCDataChannel): void {
    for (const other of this.legs) if (other !== leg) closeLeg(other);
    this.legs = [leg];
    this.peer = leg.peer;
    this.channel = channel;
    this.set({ kind: 'verifying' });
    this.startTimer(VERIFY_TIMEOUT_MS, 'verifying', 'not-verified');
    this.helloSent = this.sendHello(channel).catch(() => {
      if (channel === this.channel) this.drop('not-verified');
    });
  }

  private attach(leg: Leg, channel: RTCDataChannel): void {
    leg.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = SEND_BUFFER_LOW_BYTES;
    const undecided = (): boolean => this.channel === undefined && this.legs.includes(leg);
    channel.onopen = () => {
      // When following, the first device decides which attempt is used: see onmessage.
      if (!undecided()) return;
      if (!this.followsPeer) this.choose(leg, channel);
      // A first device that opens a link and then says nothing has not proved who it is.
      else if (this.connectTimer === undefined)
        this.startTimer(VERIFY_TIMEOUT_MS, 'showing-code', 'not-verified');
    };
    channel.onclose = () => {
      if (channel !== this.channel) return;
      if (this.current.kind === 'connected' || this.current.kind === 'verifying') this.fail('lost');
    };
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      // The first device speaks only on the attempt it chose, so its first word settles it.
      if (undecided() && this.followsPeer && typeof data === 'string') this.choose(leg, channel);
      if (channel !== this.channel) return;
      const verified = this.current.kind === 'connected';
      if (typeof data === 'string') {
        if (data.length > MAX_PEER_MESSAGE_CHARS || this.queued >= MAX_QUEUED_MESSAGES) {
          this.drop(verified ? 'protocol' : 'not-verified');
          return;
        }
        this.queued += 1;
        this.enqueue(channel, async () => {
          this.queued -= 1;
          await this.handleText(channel, data);
        });
        return;
      }
      // File bytes: only from a verified peer, in bounded pieces, with a bounded backlog.
      if (
        !verified ||
        !(data instanceof ArrayBuffer) ||
        data.byteLength > MAX_BINARY_MESSAGE_BYTES ||
        this.queuedBytes + data.byteLength > MAX_QUEUED_BYTES
      ) {
        this.drop(verified ? 'protocol' : 'not-verified');
        return;
      }
      this.queuedBytes += data.byteLength;
      this.enqueue(channel, async () => {
        try {
          await this.handlers.onChunk(new Uint8Array(data));
        } finally {
          this.queuedBytes -= data.byteLength;
        }
      });
    };
  }

  /**
   * Messages are handled strictly in order: the hello check is asynchronous, and nothing that
   * follows it may be looked at before it has passed. A handler that fails closes the link.
   */
  private enqueue(channel: RTCDataChannel, run: () => Promise<void>): void {
    this.inbox = this.inbox.then(async () => {
      if (channel !== this.channel) return;
      try {
        await run();
      } catch {
        if (channel === this.channel) this.drop('protocol');
      }
    });
  }

  /** The certificate fingerprints of this connection, as the browser will enforce them. */
  private link(): LinkFingerprints | undefined {
    const local = this.peer?.localDescription;
    const remote = this.peer?.remoteDescription;
    if (local === null || local === undefined || remote === null || remote === undefined)
      return undefined;
    return { local: certificateFingerprint(local.sdp), remote: certificateFingerprint(remote.sdp) };
  }

  private async sendHello(channel: RTCDataChannel): Promise<void> {
    const link = this.link();
    if (link === undefined) throw new Error('no session descriptions');
    const hello = await createHello(
      { privateKey: this.identity.keyPair.privateKey, publicKey: this.identity.publicKey },
      link,
    );
    if (channel === this.channel) channel.send(hello);
  }

  private async handleText(channel: RTCDataChannel, text: string): Promise<void> {
    if (this.current.kind === 'verifying') {
      let peerId: string;
      try {
        const link = this.link();
        if (link === undefined) throw new Error('no session descriptions');
        peerId = (await verifyHello(text, link, this.identity.deviceId)).deviceId;
      } catch {
        if (channel === this.channel) this.drop('not-verified');
        return;
      }
      // This device's hello must be the first thing it sends. Signing is asynchronous, so
      // wait for it: nothing else may be sent, by becoming connected, ahead of the hello.
      await this.helloSent;
      // The link may have been closed, or have timed out, while the signature was checked.
      if (channel !== this.channel || this.current.kind !== 'verifying') return;
      this.clearConnectTimer();
      this.set({ kind: 'connected', peerId, peerTrustsUs: false });
      return;
    }
    if (this.current.kind !== 'connected') return;
    // A message that does not decode throws, which closes the link.
    const message = decodePeerMessage(text);
    if (message.type === 'trust') this.set({ ...this.current, peerTrustsUs: message.paired });
    else await this.handlers.onMessage(message);
  }

  private async showCode(legs: readonly Leg[], role: Role): Promise<void> {
    await Promise.all(legs.map((leg) => gatheringComplete(leg.peer, GATHER_TIMEOUT_MS)));
    // Closed, or already settled on one attempt, while the addresses were gathered.
    if (this.current.kind !== 'preparing' || legs.some((leg) => !this.legs.includes(leg))) return;
    const type = role === 'first' ? 'offer' : 'answer';
    const [first, second] = legs.map((leg) => leg.peer.localDescription?.sdp ?? '');
    let code: string;
    try {
      code =
        second === undefined
          ? encodeSetupPacket({ type, sdp: first ?? '' })
          : encodeSetupPair(type, [first ?? '', second]);
    } catch (error) {
      if (error instanceof SetupPacketError) {
        this.fail(error.code === 'NO_ADDRESSES' ? 'no-addresses' : 'unsupported');
        return;
      }
      throw error;
    }
    this.set({ kind: 'showing-code', role, code });
  }

  /** Fails with `reason` if the connection is still in the `during` step after `ms`. */
  private startTimer(ms: number, during: ConnectionState['kind'], reason: FailureReason): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      if (this.current.kind !== during) return;
      if (reason === 'not-verified') this.drop(reason);
      else this.fail(reason);
    }, ms);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
  }
}

function closeLeg(leg: Leg): void {
  const { peer, channel } = leg;
  if (channel !== undefined) {
    channel.onopen = null;
    channel.onclose = null;
    channel.onmessage = null;
    channel.close();
  }
  peer.oniceconnectionstatechange = null;
  peer.onicegatheringstatechange = null;
  peer.onconnectionstatechange = null;
  peer.ondatachannel = null;
  peer.close();
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '?';
}

function hostAddresses(description: RTCSessionDescription | null): string[] {
  if (description === null) return [];
  const found: string[] = [];
  for (const match of description.sdp.matchAll(
    /^a=candidate:\S+ \d+ (\S+) \d+ (\S+) (\d+) typ (\S+)/gm,
  )) {
    if (found.length >= MAX_DIAGNOSTIC_LINES) break;
    found.push(
      `${match[2] ?? '?'}:${match[3] ?? '?'} ${(match[1] ?? '').toLowerCase()} ${match[4] ?? ''}`,
    );
  }
  return found;
}

function gatheringComplete(peer: RTCPeerConnection, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (peer.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = (): void => {
      if (peer.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    peer.addEventListener('icegatheringstatechange', onChange);
  });
}
