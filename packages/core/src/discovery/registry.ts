import { isIPv4 } from 'node:net';
import { ProtocolError, type DeviceInfo, type DiscoveryPacket } from '@wirehop/protocol';
import type { Clock } from '../clock.js';
import { LIMITS } from '../limits.js';

export interface PeerRecord {
  deviceId: string;
  displayName: string;
  platform: string;
  /** Where the peer was last seen. A reachability hint, not an identity. */
  host: string;
  port: number;
  capabilities: string[];
  source: 'multicast' | 'manual';
  lastSeen: number;
}

export interface PeerRegistryOptions {
  selfId: string;
  ttlMs?: number;
  maxPeers?: number;
  minAnnounceIntervalMs?: number;
}

export type PacketOutcome = 'added' | 'updated' | 'removed' | 'ignored';

const MIN_PREFIX_LENGTH = 4;

/**
 * The set of peers this device currently believes are reachable.
 *
 * Nothing in here is authenticated. An entry means "a datagram claiming this
 * id arrived from this address", which is useful for showing a list and
 * nothing more. Consent decides what a peer may do.
 */
export class PeerRegistry {
  private readonly peers = new Map<string, PeerRecord>();
  private readonly clock: Clock;
  private readonly selfId: string;
  private readonly ttlMs: number;
  private readonly maxPeers: number;
  private readonly minAnnounceIntervalMs: number;

  constructor(clock: Clock, options: PeerRegistryOptions) {
    this.clock = clock;
    this.selfId = options.selfId;
    this.ttlMs = options.ttlMs ?? LIMITS.peerTtlMs;
    this.maxPeers = options.maxPeers ?? LIMITS.maxPeers;
    this.minAnnounceIntervalMs = options.minAnnounceIntervalMs ?? LIMITS.minAnnounceIntervalMs;
  }

  /** Applies an already schema-validated discovery packet from `sourceAddress`. */
  handlePacket(packet: DiscoveryPacket, sourceAddress: string): PacketOutcome {
    if (packet.deviceId === this.selfId || !isIPv4(sourceAddress)) return 'ignored';
    const now = this.clock.now();
    const existing = this.peers.get(packet.deviceId);

    if (packet.type === 'depart') {
      // Only the address that announced a peer may withdraw it. Still spoofable
      // on a LAN, but it stops trivial removal from an unrelated host.
      if (!existing || existing.source === 'manual' || existing.host !== sourceAddress) {
        return 'ignored';
      }
      this.peers.delete(packet.deviceId);
      return 'removed';
    }

    if (existing) {
      if (now - existing.lastSeen < this.minAnnounceIntervalMs) return 'ignored';
      existing.displayName = packet.displayName;
      existing.platform = packet.platform;
      existing.capabilities = packet.capabilities;
      existing.lastSeen = now;
      // A manually entered endpoint is the user's explicit choice; an
      // unauthenticated datagram must not be able to redirect it.
      if (existing.source === 'multicast') {
        existing.host = sourceAddress;
        existing.port = packet.port;
      }
      return 'updated';
    }

    if (this.peers.size >= this.maxPeers) {
      this.prune(now);
      if (this.peers.size >= this.maxPeers) return 'ignored';
    }
    this.peers.set(packet.deviceId, {
      deviceId: packet.deviceId,
      displayName: packet.displayName,
      platform: packet.platform,
      host: sourceAddress,
      port: packet.port,
      capabilities: packet.capabilities,
      source: 'multicast',
      lastSeen: now,
    });
    return 'added';
  }

  /** Records a peer the user connected to by address. Manual peers do not expire. */
  addManual(info: DeviceInfo, host: string, port: number): PeerRecord {
    if (info.deviceId === this.selfId) {
      throw new ProtocolError('INVALID_REQUEST', 'that address is this device');
    }
    const now = this.clock.now();
    if (!this.peers.has(info.deviceId) && this.peers.size >= this.maxPeers) {
      this.prune(now);
      if (this.peers.size >= this.maxPeers) {
        throw new ProtocolError('BUSY', 'peer list is full');
      }
    }
    const record: PeerRecord = {
      deviceId: info.deviceId,
      displayName: info.displayName,
      platform: info.platform,
      host,
      port,
      capabilities: info.capabilities,
      source: 'manual',
      lastSeen: now,
    };
    this.peers.set(info.deviceId, record);
    return { ...record };
  }

  list(): PeerRecord[] {
    this.prune(this.clock.now());
    return [...this.peers.values()]
      .map((peer) => ({ ...peer }))
      .sort(
        (a, b) =>
          a.displayName.localeCompare(b.displayName) || a.deviceId.localeCompare(b.deviceId),
      );
  }

  get(deviceId: string): PeerRecord | undefined {
    this.prune(this.clock.now());
    const peer = this.peers.get(deviceId);
    return peer ? { ...peer } : undefined;
  }

  /** Finds a peer by full device id or by an unambiguous prefix of it. */
  resolve(reference: string): PeerRecord {
    const exact = this.get(reference);
    if (exact) return exact;
    const needle = reference.toLowerCase();
    const matches =
      needle.length >= MIN_PREFIX_LENGTH
        ? this.list().filter((peer) => peer.deviceId.startsWith(needle))
        : [];
    if (matches.length > 1) {
      throw new ProtocolError('CONFLICT', `peer reference "${reference}" is ambiguous`);
    }
    const match = matches[0];
    if (!match) throw new ProtocolError('NOT_FOUND', 'no such peer');
    return match;
  }

  remove(deviceId: string): boolean {
    return this.peers.delete(deviceId);
  }

  get size(): number {
    this.prune(this.clock.now());
    return this.peers.size;
  }

  private prune(now: number): void {
    for (const [id, peer] of this.peers) {
      if (peer.source === 'multicast' && now - peer.lastSeen >= this.ttlMs) this.peers.delete(id);
    }
  }
}
