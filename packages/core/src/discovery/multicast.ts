import { createSocket } from 'node:dgram';
import type { Clock } from '../clock.js';
import type { Identity } from '../identity.js';
import { LIMITS } from '../limits.js';
import type { Logger } from '../logger.js';
import { buildAnnounce, buildDepart, encodePacket, parseDiscoveryPacket } from './packet.js';
import type { PeerRegistry } from './registry.js';

/** The subset of `dgram.Socket` discovery needs, so tests can substitute a fake. */
export interface DatagramSocketLike {
  on(event: 'message', listener: (message: Buffer, remote: { address: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  bind(port: number, callback: () => void): unknown;
  addMembership(group: string, interfaceAddress?: string): void;
  setMulticastTTL(ttl: number): unknown;
  setMulticastLoopback(flag: boolean): unknown;
  setMulticastInterface(interfaceAddress: string): void;
  send(
    message: Buffer,
    port: number,
    address: string,
    callback?: (error: Error | null) => void,
  ): void;
  close(callback?: () => void): unknown;
}

export interface MulticastDiscoveryOptions {
  identity: Identity;
  /** The port the peer HTTP API listens on, advertised to other devices. */
  peerPort: number;
  registry: PeerRegistry;
  clock: Clock;
  logger: Logger;
  group: string;
  port: number;
  /**
   * Local interface address to join and send on. Set to 127.0.0.1 to keep
   * discovery on this machine; leave unset to use the OS default interface.
   */
  interfaceAddress?: string;
  announceIntervalMs?: number;
  maxPacketsPerSecond?: number;
  socketFactory?: () => DatagramSocketLike;
}

/**
 * UDP multicast presence. It only ever produces reachability hints: every
 * datagram is length-checked, schema-validated and rate-limited, and the
 * result goes into the PeerRegistry as an unauthenticated entry.
 */
export class MulticastDiscovery {
  private readonly options: MulticastDiscoveryOptions;
  private socket: DatagramSocketLike | undefined;
  private timer: NodeJS.Timeout | undefined;
  private windowStart = 0;
  private windowCount = 0;
  private failing = false;

  constructor(options: MulticastDiscoveryOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.socket) throw new Error('discovery already started');
    const { group, port, interfaceAddress, logger } = this.options;
    const socket =
      this.options.socketFactory?.() ?? createSocket({ type: 'udp4', reuseAddr: true });
    let bound = false;
    await new Promise<void>((resolve, reject) => {
      socket.on('error', (error) => {
        if (!bound) reject(error);
        else logger.warn('discovery socket error', { error: error.message });
      });
      socket.bind(port, () => {
        bound = true;
        resolve();
      });
    });
    try {
      socket.addMembership(group, interfaceAddress);
      // TTL 1: announcements never cross a router.
      socket.setMulticastTTL(1);
      // Needed so several instances on one machine can see each other.
      socket.setMulticastLoopback(true);
      if (interfaceAddress) socket.setMulticastInterface(interfaceAddress);
    } catch (error) {
      socket.close();
      throw error;
    }
    socket.on('message', (message, remote) => this.handleDatagram(message, remote.address));
    this.socket = socket;
    this.announce();
    this.timer = setInterval(
      () => this.announce(),
      this.options.announceIntervalMs ?? LIMITS.announceIntervalMs,
    );
    this.timer.unref();
  }

  /** Feeds one datagram through the rate limit, validation and the registry. */
  handleDatagram(message: Uint8Array, sourceAddress: string): void {
    const now = this.options.clock.now();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    this.windowCount += 1;
    const limit = this.options.maxPacketsPerSecond ?? LIMITS.maxDiscoveryPacketsPerSecond;
    if (this.windowCount > limit) return;
    const packet = parseDiscoveryPacket(message);
    if (!packet) return;
    this.options.registry.handlePacket(packet, sourceAddress);
  }

  announce(): void {
    this.send(encodePacket(buildAnnounce(this.options.identity, this.options.peerPort)));
  }

  /**
   * True while announcements cannot be sent, so other devices will not find
   * this one. Receiving may still work.
   */
  get sendFailing(): boolean {
    return this.failing;
  }

  /** Sends a best-effort departure message and releases the socket. */
  async stop(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.socket = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(done, 500);
      const { group, port, identity } = this.options;
      try {
        socket.send(encodePacket(buildDepart(identity)), port, group, done);
      } catch {
        done();
      }
    });
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private send(payload: Buffer): void {
    const socket = this.socket;
    if (!socket) return;
    const { group, port } = this.options;
    try {
      socket.send(payload, port, group, (error) => this.recordSendResult(error));
    } catch (error) {
      this.recordSendResult(error as Error);
    }
  }

  /** Warns once when sending starts to fail, and once when it recovers. */
  private recordSendResult(error: Error | null): void {
    const { logger } = this.options;
    if (error) {
      if (!this.failing) {
        this.failing = true;
        const macHint =
          process.platform === 'darwin'
            ? ' On macOS, allow your terminal app under System Settings > Privacy & Security > Local Network.'
            : '';
        logger.warn(
          `discovery announcements cannot be sent, so other devices will not find this one automatically; use "connect <ip:port>" instead.${macHint}`,
          { error: error.message },
        );
      }
      return;
    }
    if (this.failing) {
      this.failing = false;
      logger.info('discovery announcements are being sent again');
    }
  }
}
