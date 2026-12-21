/**
 * The setup packet: the few fields one browser must hand another before they can connect
 * directly. It travels in a QR code or as pasted text, so it is kept small, and it comes from
 * outside, so it is validated strictly before any of it reaches the browser's WebRTC parser.
 *
 * The packet is a carrier, not a credential. It proves nothing about who sent it.
 */

export interface SessionDescription {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
}

export type SetupPacketErrorCode =
  | 'TOO_LONG'
  | 'NOT_A_PACKET'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_FIELD'
  | 'NO_ADDRESSES'
  | 'INCOMPLETE_DESCRIPTION';

export class SetupPacketError extends Error {
  readonly code: SetupPacketErrorCode;
  constructor(code: SetupPacketErrorCode, message: string) {
    super(message);
    this.name = 'SetupPacketError';
    this.code = code;
  }
}

export const SETUP_PACKET_VERSION = 1;
/** A code that holds two connection attempts with one certificate. */
export const SETUP_PAIR_VERSION = 2;
export const MAX_SETUP_PACKET_CHARS = 1024;
export const MAX_ADDRESSES = 6;

const SETUP_ROLES = ['actpass', 'active', 'passive'] as const;
// ICE credentials and media ids: the characters RFC 8839 allows, and nothing that could start
// a new SDP line.
const TOKEN = /^[A-Za-z0-9+/]{1,256}$/;
const MID = /^[A-Za-z0-9]{1,16}$/;
const ADDRESS = /^[0-9A-Za-z:.-]{2,80}$/;
const BASE_PRIORITY = 2113937151;

interface Address {
  readonly host: string;
  readonly port: number;
}

/** Lower is better. Addresses that another LAN device can most likely reach come first. */
function addressRank(host: string): number {
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return 0; // private IPv4
  if (host.endsWith('.local')) return 1; // hidden by the browser behind an mDNS name
  if (/^169\.254\./.test(host)) return 5; // IPv4 link-local
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 4; // shared address space, typically tunnels
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return 2; // other IPv4
  if (/^fe80:/i.test(host)) return 5; // IPv6 link-local, unusable without a zone
  return 3; // IPv6
}

function field(sdp: string, pattern: RegExp, name: string): string {
  const value = pattern.exec(sdp)?.[1];
  if (value === undefined) {
    throw new SetupPacketError('INCOMPLETE_DESCRIPTION', `session description has no ${name}`);
  }
  return value;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '');
}

function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*$/.test(text))
    throw new SetupPacketError('INVALID_FIELD', 'bad fingerprint encoding');
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

interface Extracted {
  readonly u: string;
  readonly p: string;
  readonly f: string;
  readonly s: number;
  readonly m: string;
  readonly c: readonly (readonly [string, number])[];
}

/** Reads the fields a setup code carries out of a complete local session description. */
function extract(sdp: string): Extracted {
  const fingerprint = field(
    sdp,
    /^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)\r?$/m,
    'certificate fingerprint',
  )
    .split(':')
    .map((pair) => Number.parseInt(pair, 16));
  if (fingerprint.length !== 32 || fingerprint.some((byte) => !Number.isInteger(byte))) {
    throw new SetupPacketError('INCOMPLETE_DESCRIPTION', 'certificate fingerprint is not SHA-256');
  }
  const role = SETUP_ROLES.indexOf(
    field(sdp, /^a=setup:(\S+)\r?$/m, 'setup role') as (typeof SETUP_ROLES)[number],
  );
  if (role < 0) throw new SetupPacketError('INCOMPLETE_DESCRIPTION', 'unknown setup role');

  const addresses: Address[] = [];
  for (const match of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host\b/gim)) {
    const host = match[1] ?? '';
    const port = Number(match[2]);
    if (!addresses.some((a) => a.host === host && a.port === port)) addresses.push({ host, port });
  }
  if (addresses.length === 0) {
    throw new SetupPacketError('NO_ADDRESSES', 'the browser offered no local network address');
  }
  // Array.prototype.sort is stable, so the browser's own order breaks ties.
  addresses.sort((a, b) => addressRank(a.host) - addressRank(b.host));

  return {
    u: field(sdp, /^a=ice-ufrag:(\S+)\r?$/m, 'ICE username'),
    p: field(sdp, /^a=ice-pwd:(\S+)\r?$/m, 'ICE password'),
    f: toBase64(Uint8Array.from(fingerprint)),
    s: role,
    m: /^a=mid:(\S+)\r?$/m.exec(sdp)?.[1] ?? '0',
    c: addresses.slice(0, MAX_ADDRESSES).map((a) => [a.host, a.port] as const),
  };
}

/**
 * Reduces a complete local session description (all addresses gathered) to a setup packet.
 * Only UDP host addresses are kept, best first, at most MAX_ADDRESSES.
 */
export function encodeSetupPacket(description: SessionDescription): string {
  const { u, p, f, s, m, c } = extract(description.sdp);
  const text = JSON.stringify({
    v: SETUP_PACKET_VERSION,
    t: description.type === 'offer' ? 'o' : 'a',
    u,
    p,
    f,
    s,
    m,
    c,
  });
  // Decode what we just made, so that a packet we would reject is never shown to the user.
  decodeSetupPacket(text);
  return text;
}

/**
 * One code for two connection attempts made with the same certificate, in the order given.
 * The fingerprint, setup role and media id are written once, so they must be the same in both.
 */
export function encodeSetupPair(
  type: SessionDescription['type'],
  sdps: readonly [string, string],
): string {
  const [first, second] = [extract(sdps[0]), extract(sdps[1])];
  if (first.f !== second.f || first.s !== second.s || first.m !== second.m) {
    throw new SetupPacketError(
      'INCOMPLETE_DESCRIPTION',
      'the two connection attempts do not share a certificate',
    );
  }
  const text = JSON.stringify({
    v: SETUP_PAIR_VERSION,
    t: type === 'offer' ? 'o' : 'a',
    f: first.f,
    s: first.s,
    m: first.m,
    a: [first, second].map((attempt) => [attempt.u, attempt.p, attempt.c]),
  });
  decodeSetupCode(text);
  return text;
}

function invalid(what: string): SetupPacketError {
  return new SetupPacketError('INVALID_FIELD', `setup code has an invalid ${what}`);
}

/**
 * Validates a setup code from outside and rebuilds the session descriptions in it: one for a
 * single packet, two for a pair. Every field is checked before it is written into a
 * description, so nothing in a code can add a line of its own.
 */
export function decodeSetupCode(text: string): readonly SessionDescription[] {
  if (text.length > MAX_SETUP_PACKET_CHARS) {
    throw new SetupPacketError('TOO_LONG', 'setup code is too long');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SetupPacketError('NOT_A_PACKET', 'this is not a WireHop setup code');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SetupPacketError('NOT_A_PACKET', 'this is not a WireHop setup code');
  }
  const k = parsed as Record<string, unknown>;
  if (typeof k.v !== 'number')
    throw new SetupPacketError('NOT_A_PACKET', 'this is not a WireHop setup code');
  if (k.v !== SETUP_PACKET_VERSION && k.v !== SETUP_PAIR_VERSION) {
    throw new SetupPacketError('UNSUPPORTED_VERSION', 'setup code is from an incompatible version');
  }
  if (k.t !== 'o' && k.t !== 'a') throw invalid('type');
  if (typeof k.m !== 'string' || !MID.test(k.m)) throw invalid('media id');
  if (typeof k.s !== 'number' || !Number.isInteger(k.s)) throw invalid('setup role');
  const role = SETUP_ROLES[k.s];
  if (role === undefined) throw invalid('setup role');
  if (typeof k.f !== 'string' || k.f.length > 64) throw invalid('fingerprint');
  const fingerprint = fromBase64(k.f);
  if (fingerprint.length !== 32) throw invalid('fingerprint');
  const hex = [...fingerprint]
    .map((byte) => byte.toString(16).padStart(2, '0').toUpperCase())
    .join(':');

  let attempts: readonly (readonly [unknown, unknown, unknown])[];
  if (k.v === SETUP_PACKET_VERSION) {
    attempts = [[k.u, k.p, k.c]];
  } else {
    if (!Array.isArray(k.a) || k.a.length !== 2) throw invalid('list of attempts');
    attempts = k.a.map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 3) throw invalid('attempt');
      return entry as [unknown, unknown, unknown];
    });
  }

  return attempts.map(([u, p, c]) => {
    if (typeof u !== 'string' || !TOKEN.test(u)) throw invalid('ICE username');
    if (typeof p !== 'string' || !TOKEN.test(p)) throw invalid('ICE password');
    if (!Array.isArray(c) || c.length > MAX_ADDRESSES) throw invalid('address list');
    if (c.length === 0) throw new SetupPacketError('NO_ADDRESSES', 'setup code lists no address');
    const candidates = c.map((entry: unknown, index) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw invalid('address');
      const [host, port] = entry as [unknown, unknown];
      if (typeof host !== 'string' || !ADDRESS.test(host)) throw invalid('address');
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
        throw invalid('port');
      return `a=candidate:${index + 1} 1 udp ${BASE_PRIORITY - index} ${host} ${port} typ host`;
    });
    const lines = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      `a=group:BUNDLE ${k.m as string}`,
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      `a=mid:${k.m as string}`,
      `a=ice-ufrag:${u}`,
      `a=ice-pwd:${p}`,
      `a=fingerprint:sha-256 ${hex}`,
      `a=setup:${role}`,
      'a=sctp-port:5000',
      'a=max-message-size:262144',
      ...candidates,
    ];
    return { type: k.t === 'o' ? 'offer' : 'answer', sdp: lines.join('\r\n') + '\r\n' };
  });
}

/** Validates a single setup packet from outside and rebuilds a session description from it. */
export function decodeSetupPacket(text: string): SessionDescription {
  const descriptions = decodeSetupCode(text);
  const only = descriptions[0];
  if (descriptions.length !== 1 || only === undefined) {
    throw new SetupPacketError('UNSUPPORTED_VERSION', 'setup code is from an incompatible version');
  }
  return only;
}
