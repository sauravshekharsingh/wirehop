import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_DISCOVERY_PACKET_BYTES, type DeviceInfo } from '@wirehop/protocol';
import { FakeClock } from '../clock.js';
import type { Identity } from '../identity.js';
import { createMemoryLogger, silentLogger } from '../logger.js';
import { MulticastDiscovery, type DatagramSocketLike } from './multicast.js';
import { buildAnnounce, buildDepart, encodePacket, parseDiscoveryPacket } from './packet.js';
import { PeerRegistry } from './registry.js';

const SELF: Identity = {
  deviceId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Self',
  platform: 'darwin',
};
const peer = (n: number, name = `Peer ${n}`): Identity => ({
  deviceId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  displayName: name,
  platform: 'linux',
});
const PEER_A = peer(2, 'Alpha');
const PEER_B = peer(3, 'Bravo');

describe('parseDiscoveryPacket', () => {
  it('round-trips announcements and departures', () => {
    const announce = buildAnnounce(PEER_A, 53318);
    expect(parseDiscoveryPacket(encodePacket(announce))).toEqual(announce);
    const depart = buildDepart(PEER_A);
    expect(parseDiscoveryPacket(encodePacket(depart))).toEqual(depart);
  });

  it.each([
    ['empty datagram', Buffer.alloc(0)],
    ['not JSON', Buffer.from('hello there')],
    ['truncated JSON', Buffer.from('{"type":"announce","version":1,')],
    ['JSON that is not an object', Buffer.from('[1,2,3]')],
    ['JSON null', Buffer.from('null')],
    ['binary garbage', Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3])],
    ['wrong shape', Buffer.from(JSON.stringify({ type: 'announce', version: 1 }))],
    ['wrong version', Buffer.from(JSON.stringify({ ...buildAnnounce(PEER_A, 1), version: 99 }))],
    [
      'port out of range',
      Buffer.from(JSON.stringify({ ...buildAnnounce(PEER_A, 1), port: 70000 })),
    ],
    ['prototype pollution attempt', Buffer.from('{"__proto__":{"type":"announce"}}')],
  ])('returns null for %s without throwing', (_label, datagram) => {
    expect(parseDiscoveryPacket(datagram)).toBeNull();
  });

  it('drops oversized datagrams before parsing them', () => {
    const padded = { ...buildAnnounce(PEER_A, 53318), padding: 'x'.repeat(2000) };
    const datagram = encodePacket(padded);
    expect(datagram.length).toBeGreaterThan(MAX_DISCOVERY_PACKET_BYTES);
    expect(parseDiscoveryPacket(datagram)).toBeNull();
  });
});

describe('PeerRegistry', () => {
  let clock: FakeClock;
  let registry: PeerRegistry;

  beforeEach(() => {
    clock = new FakeClock();
    registry = new PeerRegistry(clock, {
      selfId: SELF.deviceId,
      ttlMs: 10_000,
      maxPeers: 3,
      minAnnounceIntervalMs: 500,
    });
  });

  it('adds a peer using the datagram source address as the endpoint hint', () => {
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20')).toBe('added');
    expect(registry.list()).toEqual([
      expect.objectContaining({
        deviceId: PEER_A.deviceId,
        displayName: 'Alpha',
        host: '192.168.1.20',
        port: 4000,
        source: 'multicast',
      }),
    ]);
  });

  it('ignores its own announcements', () => {
    expect(registry.handlePacket(buildAnnounce(SELF, 4000), '192.168.1.10')).toBe('ignored');
    expect(registry.size).toBe(0);
  });

  it('ignores packets from a non-IPv4 source address', () => {
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4000), 'fe80::1')).toBe('ignored');
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4000), 'not-an-ip')).toBe('ignored');
    expect(registry.size).toBe(0);
  });

  it('treats duplicate announcements as one peer and rate-limits them', () => {
    registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20');
    clock.advance(100);
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4001), '192.168.1.99')).toBe('ignored');
    expect(registry.get(PEER_A.deviceId)).toMatchObject({ host: '192.168.1.20', port: 4000 });
    clock.advance(500);
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4001), '192.168.1.21')).toBe('updated');
    expect(registry.size).toBe(1);
    expect(registry.get(PEER_A.deviceId)).toMatchObject({ host: '192.168.1.21', port: 4001 });
  });

  it('expires a peer that stops announcing and keeps one that continues', () => {
    registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20');
    registry.handlePacket(buildAnnounce(PEER_B, 4000), '192.168.1.21');
    clock.advance(6_000);
    registry.handlePacket(buildAnnounce(PEER_B, 4000), '192.168.1.21');
    clock.advance(3_999);
    expect(registry.list().map((p) => p.displayName)).toEqual(['Alpha', 'Bravo']);
    clock.advance(1);
    expect(registry.list().map((p) => p.displayName)).toEqual(['Bravo']);
    expect(registry.get(PEER_A.deviceId)).toBeUndefined();
  });

  it('removes a peer on departure, but only from the address that announced it', () => {
    registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20');
    expect(registry.handlePacket(buildDepart(PEER_A), '192.168.1.66')).toBe('ignored');
    expect(registry.size).toBe(1);
    expect(registry.handlePacket(buildDepart(PEER_A), '192.168.1.20')).toBe('removed');
    expect(registry.size).toBe(0);
    expect(registry.handlePacket(buildDepart(PEER_A), '192.168.1.20')).toBe('ignored');
  });

  it('caps the registry so an announcement flood cannot grow it without bound', () => {
    for (let n = 10; n < 60; n += 1) {
      registry.handlePacket(buildAnnounce(peer(n), 4000), '192.168.1.20');
    }
    expect(registry.size).toBe(3);
    // Once the early entries expire there is room again.
    clock.advance(10_000);
    expect(registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20')).toBe('added');
    expect(registry.size).toBe(1);
  });

  describe('manual peers', () => {
    const info = (identity: Identity): DeviceInfo => ({
      version: 1,
      deviceId: identity.deviceId,
      displayName: identity.displayName,
      platform: identity.platform,
      capabilities: ['offer'],
    });

    it('do not expire', () => {
      registry.addManual(info(PEER_A), '10.0.0.5', 53318);
      clock.advance(3_600_000);
      expect(registry.list()).toEqual([
        expect.objectContaining({ host: '10.0.0.5', port: 53318, source: 'manual' }),
      ]);
    });

    it('cannot be redirected or removed by an unauthenticated datagram', () => {
      registry.addManual(info(PEER_A), '10.0.0.5', 53318);
      clock.advance(1_000);
      registry.handlePacket(buildAnnounce({ ...PEER_A, displayName: 'Evil' }, 6666), '10.0.0.66');
      expect(registry.get(PEER_A.deviceId)).toMatchObject({ host: '10.0.0.5', port: 53318 });
      expect(registry.handlePacket(buildDepart(PEER_A), '10.0.0.5')).toBe('ignored');
      expect(registry.size).toBe(1);
    });

    it('refuses to add this device as its own peer', () => {
      expect(() => registry.addManual(info(SELF), '127.0.0.1', 1)).toThrow(/this device/);
    });
  });

  describe('resolve', () => {
    beforeEach(() => {
      registry.handlePacket(buildAnnounce(PEER_A, 4000), '192.168.1.20');
      registry.handlePacket(buildAnnounce(PEER_B, 4000), '192.168.1.21');
    });

    it('finds a peer by full id or unique prefix', () => {
      expect(registry.resolve(PEER_A.deviceId).displayName).toBe('Alpha');
      expect(registry.resolve('00000000-0000-4000-8000-000000000003').displayName).toBe('Bravo');
    });

    it('refuses ambiguous, too-short and unknown references', () => {
      expect(() => registry.resolve('00000000')).toThrow(/ambiguous/);
      expect(() => registry.resolve('000')).toThrow(/no such peer/);
      expect(() => registry.resolve('ffffffff')).toThrow(/no such peer/);
    });
  });
});

class FakeSocket implements DatagramSocketLike {
  sent: { payload: Buffer; port: number; address: string }[] = [];
  memberships: [string, string | undefined][] = [];
  ttl: number | undefined;
  loopback: boolean | undefined;
  multicastInterface: string | undefined;
  boundPort: number | undefined;
  closed = false;
  /** When set, every send fails with this error, as a blocked network would. */
  sendError: Error | null = null;
  private onMessage: ((message: Buffer, remote: { address: string }) => void) | undefined;

  on(event: string, listener: (...args: never[]) => void): this {
    if (event === 'message') this.onMessage = listener as typeof this.onMessage;
    return this;
  }
  bind(port: number, callback: () => void): void {
    this.boundPort = port;
    callback();
  }
  addMembership(group: string, interfaceAddress?: string): void {
    this.memberships.push([group, interfaceAddress]);
  }
  setMulticastTTL(ttl: number): void {
    this.ttl = ttl;
  }
  setMulticastLoopback(flag: boolean): void {
    this.loopback = flag;
  }
  setMulticastInterface(interfaceAddress: string): void {
    this.multicastInterface = interfaceAddress;
  }
  send(
    payload: Buffer,
    port: number,
    address: string,
    callback?: (error: Error | null) => void,
  ): void {
    if (!this.sendError) this.sent.push({ payload, port, address });
    callback?.(this.sendError);
  }
  close(callback?: () => void): void {
    this.closed = true;
    callback?.();
  }
  deliver(payload: Uint8Array, address: string): void {
    this.onMessage?.(Buffer.from(payload), { address });
  }
}

describe('MulticastDiscovery', () => {
  const GROUP = '239.255.42.99';
  let clock: FakeClock;
  let registry: PeerRegistry;
  let socket: FakeSocket;
  let discovery: MulticastDiscovery;

  const create = (overrides: { interfaceAddress?: string; maxPacketsPerSecond?: number } = {}) =>
    new MulticastDiscovery({
      identity: SELF,
      peerPort: 53318,
      registry,
      clock,
      logger: silentLogger,
      group: GROUP,
      port: 53317,
      announceIntervalMs: 3_600_000,
      socketFactory: () => socket,
      ...overrides,
    });

  beforeEach(() => {
    clock = new FakeClock();
    registry = new PeerRegistry(clock, { selfId: SELF.deviceId });
    socket = new FakeSocket();
    discovery = create();
  });

  it('joins the group with TTL 1 and announces immediately on start', async () => {
    await discovery.start();
    expect(socket.boundPort).toBe(53317);
    expect(socket.memberships).toEqual([[GROUP, undefined]]);
    expect(socket.ttl).toBe(1);
    expect(socket.loopback).toBe(true);
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({ port: 53317, address: GROUP });
    expect(parseDiscoveryPacket(socket.sent[0]!.payload)).toEqual(buildAnnounce(SELF, 53318));
    await discovery.stop();
  });

  it('can be confined to the loopback interface', async () => {
    discovery = create({ interfaceAddress: '127.0.0.1' });
    await discovery.start();
    expect(socket.memberships).toEqual([[GROUP, '127.0.0.1']]);
    expect(socket.multicastInterface).toBe('127.0.0.1');
    await discovery.stop();
  });

  it('feeds valid datagrams to the registry and survives malformed ones', async () => {
    await discovery.start();
    socket.deliver(Buffer.from('garbage'), '192.168.1.50');
    socket.deliver(Buffer.alloc(5000, 0x41), '192.168.1.50');
    socket.deliver(encodePacket(buildAnnounce(SELF, 53318)), '192.168.1.10');
    expect(registry.size).toBe(0);
    socket.deliver(encodePacket(buildAnnounce(PEER_A, 4000)), '192.168.1.20');
    expect(registry.list()).toEqual([
      expect.objectContaining({ deviceId: PEER_A.deviceId, host: '192.168.1.20', port: 4000 }),
    ]);
    await discovery.stop();
  });

  it('sends a departure and closes the socket on stop', async () => {
    await discovery.start();
    await discovery.stop();
    expect(socket.closed).toBe(true);
    expect(parseDiscoveryPacket(socket.sent.at(-1)!.payload)).toEqual(buildDepart(SELF));
    await discovery.stop();
    expect(socket.sent).toHaveLength(2);
  });

  it('two instances discover each other and notice a graceful shutdown', async () => {
    const otherRegistry = new PeerRegistry(clock, { selfId: PEER_A.deviceId });
    const otherSocket = new FakeSocket();
    const other = new MulticastDiscovery({
      identity: PEER_A,
      peerPort: 4000,
      registry: otherRegistry,
      clock,
      logger: silentLogger,
      group: GROUP,
      port: 53317,
      announceIntervalMs: 3_600_000,
      socketFactory: () => otherSocket,
    });
    await discovery.start();
    await other.start();
    socket.deliver(otherSocket.sent[0]!.payload, '192.168.1.20');
    otherSocket.deliver(socket.sent[0]!.payload, '192.168.1.10');
    expect(registry.list().map((p) => p.displayName)).toEqual(['Alpha']);
    expect(otherRegistry.list().map((p) => p.displayName)).toEqual(['Self']);

    await other.stop();
    socket.deliver(otherSocket.sent.at(-1)!.payload, '192.168.1.20');
    expect(registry.size).toBe(0);
    await discovery.stop();
  });

  it('warns once when announcements cannot be sent, and reports recovery', async () => {
    const logger = createMemoryLogger();
    discovery = new MulticastDiscovery({
      identity: SELF,
      peerPort: 53318,
      registry,
      clock,
      logger,
      group: GROUP,
      port: 53317,
      announceIntervalMs: 3_600_000,
      socketFactory: () => socket,
    });
    socket.sendError = Object.assign(new Error('send EHOSTUNREACH'), { code: 'EHOSTUNREACH' });
    await discovery.start();
    expect(discovery.sendFailing).toBe(true);
    discovery.announce();
    discovery.announce();
    const warnings = logger.entries.filter((entry) => entry.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('connect <ip:port>');
    expect(warnings[0]!.fields).toEqual({ error: 'send EHOSTUNREACH' });

    // Receiving is independent of sending and keeps working.
    socket.deliver(encodePacket(buildAnnounce(PEER_A, 4000)), '192.168.1.20');
    expect(registry.size).toBe(1);

    socket.sendError = null;
    discovery.announce();
    expect(discovery.sendFailing).toBe(false);
    expect(logger.entries.filter((entry) => entry.level === 'info')).toHaveLength(1);
    await discovery.stop();
  });

  it('stops processing when flooded, then recovers in the next second', async () => {
    discovery = create({ maxPacketsPerSecond: 5 });
    await discovery.start();
    for (let n = 10; n < 30; n += 1) {
      socket.deliver(encodePacket(buildAnnounce(peer(n), 4000)), '192.168.1.20');
    }
    expect(registry.size).toBe(5);
    clock.advance(1_000);
    socket.deliver(encodePacket(buildAnnounce(PEER_B, 4000)), '192.168.1.21');
    expect(registry.size).toBe(6);
    await discovery.stop();
  });
});
