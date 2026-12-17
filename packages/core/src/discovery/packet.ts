import {
  CAPABILITIES,
  MAX_DISCOVERY_PACKET_BYTES,
  PROTOCOL_VERSION,
  discoveryPacketSchema,
  type AnnouncePacket,
  type DepartPacket,
  type DiscoveryPacket,
} from '@wirehop/protocol';
import type { Identity } from '../identity.js';

/**
 * Parses an untrusted discovery datagram. Returns null for anything that is
 * oversized, not JSON, the wrong shape or the wrong protocol version. It never
 * throws: a hostile LAN must not be able to crash the listener.
 */
export function parseDiscoveryPacket(datagram: Uint8Array): DiscoveryPacket | null {
  if (datagram.length === 0 || datagram.length > MAX_DISCOVERY_PACKET_BYTES) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(datagram).toString('utf8'));
  } catch {
    return null;
  }
  const parsed = discoveryPacketSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export function buildAnnounce(identity: Identity, port: number): AnnouncePacket {
  return {
    type: 'announce',
    version: PROTOCOL_VERSION,
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    port,
    capabilities: [...CAPABILITIES],
  };
}

export function buildDepart(identity: Identity): DepartPacket {
  return { type: 'depart', version: PROTOCOL_VERSION, deviceId: identity.deviceId };
}

export function encodePacket(packet: DiscoveryPacket): Buffer {
  return Buffer.from(JSON.stringify(packet), 'utf8');
}
