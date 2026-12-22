import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The relay: a meeting point where two browsers hand each other the setup packets they need
 * before they can connect directly.
 *
 * It is untrusted by the clients and trusts nothing from them. It passes short opaque texts
 * between exactly two members of a room and never reads them. Everything is bounded: rooms,
 * room lifetime, message size and count, and requests per address. Nothing is stored beyond
 * the life of a room and nothing is logged.
 *
 * This file has no imports from the rest of the repository, so that the web client's
 * development server can load it directly.
 */

export interface RelayClock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

export interface RelayLimits {
  readonly maxRooms: number;
  /** A room ends this long after it was opened, connected or not. */
  readonly roomLifetimeMs: number;
  readonly maxMessageChars: number;
  /** Messages one member may send into one room. */
  readonly maxMessagesPerMember: number;
  /** How long a request for messages is held open when there is nothing to deliver. */
  readonly waitMs: number;
  /** Rooms one address may open per minute. */
  readonly opensPerMinute: number;
  /** Join attempts one address may make per minute, successful or not. */
  readonly joinsPerMinute: number;
  /** Meetings one address may ask for per minute. */
  readonly meetsPerMinute: number;
  /** Addresses tracked for rate limiting. Beyond this, unknown addresses are refused. */
  readonly maxTrackedAddresses: number;
  /** Rooms one address may have open at once, so that a few addresses cannot hold them all. */
  readonly maxRoomsPerAddress: number;
}

export const DEFAULT_RELAY_LIMITS: RelayLimits = {
  maxRooms: 256,
  roomLifetimeMs: 10 * 60_000,
  maxMessageChars: 2048,
  maxMessagesPerMember: 8,
  waitMs: 20_000,
  opensPerMinute: 20,
  joinsPerMinute: 30,
  meetsPerMinute: 30,
  maxTrackedAddresses: 4096,
  maxRoomsPerAddress: 8,
};

export type RelayErrorCode =
  | 'bad-request'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'full'
  | 'no-peer'
  | 'too-large'
  | 'too-many'
  | 'rate-limited'
  | 'busy';

const STATUS: Record<RelayErrorCode, number> = {
  'bad-request': 400,
  unauthorized: 401,
  forbidden: 403,
  'not-found': 404,
  full: 409,
  'no-peer': 409,
  'too-large': 413,
  'too-many': 429,
  'rate-limited': 429,
  busy: 503,
};

export class RelayError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode) {
    super(code);
    this.name = 'RelayError';
    this.code = code;
  }
  get status(): number {
    return STATUS[this.code];
  }
}

/** Eight characters, 40 bits, from an alphabet without the look-alikes I, L, O and U. */
export const ROOM_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ROOM_CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;
/**
 * A meeting name: 52 base32 characters that two paired devices each derive from both their
 * device ids. It names a room that either may open and the other then joins, with no code.
 */
const MEETING_NAME = /^[A-Z2-7]{52}$/;
const ROOM_ID = /^(?:[0-9A-HJKMNP-TV-Z]{8}|[A-Z2-7]{52})$/;
const TOKEN_BYTES = 32;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

interface Waiter {
  finish(): void;
}

interface Member {
  readonly token: Buffer;
  /** Messages for this member, in the order the other member sent them. */
  readonly inbox: string[];
  waiter: Waiter | undefined;
}

interface Room {
  readonly code: string;
  /** Who opened it, as counted for limits. */
  readonly owner: string;
  readonly expiresAt: number;
  readonly host: Member;
  guest: Member | undefined;
}

interface Bucket {
  tokens: number;
  at: number;
}

export interface RelayOptions {
  readonly clock?: RelayClock;
  readonly limits?: Partial<RelayLimits>;
  /** Runs `run` after `ms`; returns a function that cancels it. Tests pass their own. */
  readonly schedule?: (ms: number, run: () => void) => () => void;
  readonly random?: (bytes: number) => Buffer;
}

/**
 * What an address is counted as for limits. An IPv6 network hands each customer at least a
 * /64, so the whole /64 counts as one; otherwise one customer would have 2^64 allowances. An
 * IPv4 address written in IPv6 form counts as that IPv4 address.
 */
export function limitKey(address: string): string {
  const bare = address.replace(/%.*$/, '').toLowerCase();
  if (!bare.includes(':')) return bare;
  const mapped = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  if (mapped?.[1] !== undefined) return mapped[1];
  const halves = bare.split('::');
  if (halves.length > 2) return bare;
  // A dotted IPv4 tail stands for two groups; only the first four groups matter here.
  const groups = (part: string | undefined): string[] =>
    part === undefined || part === '' ? [] : part.replace(/\d+\.\d+\.\d+\.\d+$/, '0:0').split(':');
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const all =
    halves.length === 2
      ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
      : head;
  if (all.length !== 8 || all.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return bare;
  return `${all
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export interface Delivery {
  readonly messages: readonly string[];
  /** Pass this as `after` in the next request. */
  readonly next: number;
}

export class Relay {
  private readonly rooms = new Map<string, Room>();
  private readonly buckets = new Map<string, Bucket>();
  private readonly clock: RelayClock;
  private readonly limits: RelayLimits;
  private readonly schedule: (ms: number, run: () => void) => () => void;
  private readonly random: (bytes: number) => Buffer;

  constructor(options: RelayOptions = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.limits = { ...DEFAULT_RELAY_LIMITS, ...options.limits };
    this.schedule =
      options.schedule ??
      ((ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
    this.random = options.random ?? randomBytes;
  }

  get roomCount(): number {
    this.sweep();
    return this.rooms.size;
  }

  /** Opens a room and returns its code and the opener's token. */
  open(address: string): { code: string; token: string } {
    const owner = limitKey(address);
    this.spend(`open ${owner}`, this.limits.opensPerMinute);
    this.sweep();
    this.claimRoom(owner);
    let code = this.newCode();
    // 40 bits against a few hundred rooms: a clash is all but impossible, and cheap to handle.
    while (this.rooms.has(code)) code = this.newCode();
    const host = this.newMember();
    this.rooms.set(code, {
      code,
      owner,
      expiresAt: this.clock.now() + this.limits.roomLifetimeMs,
      host,
      guest: undefined,
    });
    return { code, token: host.token.toString('base64url') };
  }

  /** Takes the second and last place in a room. */
  join(address: string, code: string): { token: string } {
    // Every attempt is counted, so guessing codes is slow whether or not a guess is right.
    this.spend(`join ${limitKey(address)}`, this.limits.joinsPerMinute);
    if (!ROOM_CODE.test(code)) throw new RelayError('bad-request');
    this.sweep();
    const room = this.rooms.get(code);
    if (room === undefined) throw new RelayError('not-found');
    if (room.guest !== undefined) throw new RelayError('full');
    room.guest = this.newMember();
    return { token: room.guest.token.toString('base64url') };
  }

  /**
   * Two paired devices meeting under a name both can derive. Whoever asks first opens the
   * room and waits as the host; the other becomes the guest. The name is not a secret: the
   * devices check each other's key on the direct link, as always.
   */
  meet(address: string, name: string): { role: 'host' | 'guest'; token: string } {
    const owner = limitKey(address);
    this.spend(`meet ${owner}`, this.limits.meetsPerMinute);
    if (!MEETING_NAME.test(name)) throw new RelayError('bad-request');
    this.sweep();
    const room = this.rooms.get(name);
    if (room === undefined) {
      this.claimRoom(owner);
      const host = this.newMember();
      this.rooms.set(name, {
        code: name,
        owner,
        expiresAt: this.clock.now() + this.limits.roomLifetimeMs,
        host,
        guest: undefined,
      });
      return { role: 'host', token: host.token.toString('base64url') };
    }
    if (room.guest !== undefined) throw new RelayError('full');
    room.guest = this.newMember();
    return { role: 'guest', token: room.guest.token.toString('base64url') };
  }

  /** Queues a message for the other member of the room. */
  send(code: string, token: string, text: string): void {
    const { other } = this.member(code, token);
    if (text.length === 0) throw new RelayError('bad-request');
    if (text.length > this.limits.maxMessageChars) throw new RelayError('too-large');
    if (other === undefined) throw new RelayError('no-peer');
    if (other.inbox.length >= this.limits.maxMessagesPerMember) throw new RelayError('too-many');
    other.inbox.push(text);
    other.waiter?.finish();
  }

  /**
   * Returns the messages for this member from position `after` on. When there are none it
   * waits, for at most `waitMs`, and may then return an empty list. Rejects with `not-found`
   * once the room has ended.
   */
  async receive(
    code: string,
    token: string,
    after: number,
    signal?: AbortSignal,
  ): Promise<Delivery> {
    const { self } = this.member(code, token);
    if (!Number.isInteger(after) || after < 0 || after > self.inbox.length)
      throw new RelayError('bad-request');
    if (self.inbox.length === after && signal?.aborted !== true) {
      // One waiting request per member: a newer one replaces an older one.
      self.waiter?.finish();
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          if (self.waiter !== waiter) return;
          self.waiter = undefined;
          cancel();
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const waiter: Waiter = { finish };
        self.waiter = waiter;
        const cancel = this.schedule(this.limits.waitMs, finish);
        signal?.addEventListener('abort', finish);
      });
      // The room may have ended, or expired, while this request was waiting.
      this.member(code, token);
    }
    return { messages: self.inbox.slice(after), next: self.inbox.length };
  }

  /** Either member leaving ends the room: it exists for one exchange between two devices. */
  leave(code: string, token: string): void {
    this.member(code, token);
    this.end(code);
  }

  /** Ends every room. For shutting the service down. */
  close(): void {
    for (const code of [...this.rooms.keys()]) this.end(code);
    this.buckets.clear();
  }

  /** Refuses a new room when the service, or this address's share of it, is full. */
  private claimRoom(owner: string): void {
    if (this.rooms.size >= this.limits.maxRooms) throw new RelayError('busy');
    let held = 0;
    for (const room of this.rooms.values()) if (room.owner === owner) held += 1;
    if (held >= this.limits.maxRoomsPerAddress) throw new RelayError('rate-limited');
  }

  private member(code: string, token: string): { self: Member; other: Member | undefined } {
    if (!ROOM_ID.test(code)) throw new RelayError('bad-request');
    if (!TOKEN.test(token)) throw new RelayError('unauthorized');
    this.sweep();
    const room = this.rooms.get(code);
    if (room === undefined) throw new RelayError('not-found');
    const given = Buffer.from(token, 'base64url');
    if (given.length !== TOKEN_BYTES) throw new RelayError('unauthorized');
    // Both comparisons always run, so timing does not say which member a token is close to.
    const isHost = timingSafeEqual(given, room.host.token);
    const isGuest = room.guest !== undefined && timingSafeEqual(given, room.guest.token);
    if (isHost) return { self: room.host, other: room.guest };
    if (isGuest && room.guest !== undefined) return { self: room.guest, other: room.host };
    throw new RelayError('unauthorized');
  }

  private end(code: string): void {
    const room = this.rooms.get(code);
    if (room === undefined) return;
    this.rooms.delete(code);
    room.host.inbox.length = 0;
    room.host.waiter?.finish();
    if (room.guest !== undefined) {
      room.guest.inbox.length = 0;
      room.guest.waiter?.finish();
    }
  }

  private sweep(): void {
    const now = this.clock.now();
    for (const room of [...this.rooms.values()]) if (room.expiresAt <= now) this.end(room.code);
  }

  private newCode(): string {
    let code = '';
    // Five random bytes are exactly eight groups of five bits.
    const bits = this.random(5).readUIntBE(0, 5);
    for (let index = 0; index < 8; index += 1) {
      code += ROOM_CODE_ALPHABET[Math.floor(bits / 32 ** index) % 32] ?? '0';
    }
    return code;
  }

  private newMember(): Member {
    return { token: this.random(TOKEN_BYTES), inbox: [], waiter: undefined };
  }

  /** A token bucket per address and action, refilled evenly over a minute. */
  private spend(key: string, perMinute: number): void {
    const now = this.clock.now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.limits.maxTrackedAddresses) {
        // Forget addresses whose allowance has fully refilled; they have nothing to remember.
        for (const [known, entry] of this.buckets)
          if (now - entry.at >= 60_000) this.buckets.delete(known);
        if (this.buckets.size >= this.limits.maxTrackedAddresses)
          throw new RelayError('rate-limited');
      }
      bucket = { tokens: perMinute, at: now };
      this.buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(perMinute, bucket.tokens + ((now - bucket.at) / 60_000) * perMinute);
    bucket.at = now;
    if (bucket.tokens < 1) throw new RelayError('rate-limited');
    bucket.tokens -= 1;
  }
}

/** Request bodies are a setup packet at most; anything longer is cut off. */
const MAX_BODY_BYTES = 8192;
const ROUTE = /^\/relay\/rooms(?:\/([^/]+)(?:\/(join|meet|messages))?)?$/;

function reply(response: ServerResponse, status: number, body?: unknown): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new RelayError('too-large');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new RelayError('too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function bearer(request: IncomingMessage): string {
  const header = request.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

/**
 * Serves the relay's routes under `/relay/`. Resolves to false, untouched, for any other
 * path, so it can sit in front of a static file server.
 *
 * - `POST /relay/rooms` opens a room: `{ code, token }`.
 * - `POST /relay/rooms/CODE/join` joins it: `{ token }`.
 * - `POST /relay/rooms/NAME/meet` opens or joins a meeting: `{ role, token }`.
 * - `POST /relay/rooms/CODE/messages` sends the body, as text, to the other member.
 * - `GET /relay/rooms/CODE/messages?after=N` returns `{ messages, next }`, waiting if empty.
 * - `DELETE /relay/rooms/CODE` ends the room.
 *
 * All but the first three need `Authorization: Bearer TOKEN`. Errors are `{ error: code }`.
 */
/** What `GET /relay/status` answers. The page looks for exactly this. */
export const RELAY_STATUS = { service: 'wirehop-relay', version: 1 } as const;

export async function handleRelayRequest(
  relay: Relay,
  request: IncomingMessage,
  response: ServerResponse,
  /** The address to count requests against; the socket's unless a proxy is in front. */
  address: string = request.socket.remoteAddress ?? 'unknown',
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(request.url ?? '/', 'http://relay.invalid');
  } catch {
    return false;
  }
  if (url.pathname !== '/relay' && !url.pathname.startsWith('/relay/')) return false;
  const method = request.method ?? 'GET';
  try {
    // Only the page served with the relay may use it from a browser. Browsers say where a
    // request comes from; another site's page is refused before it can spend the visitor's
    // allowance. Clients that are not browsers send no such header and gain nothing by it.
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none')
      throw new RelayError('forbidden');
    // Lets the page find out whether it was served with a relay at all. A host of plain
    // files answers this path with a page or an error, never with this body.
    if (url.pathname === '/relay/status') {
      if (method !== 'GET') throw new RelayError('bad-request');
      reply(response, 200, RELAY_STATUS);
      return true;
    }
    const route = ROUTE.exec(url.pathname);
    if (route === null) throw new RelayError('not-found');
    const [, code, action] = route;
    if (code === undefined) {
      if (method !== 'POST') throw new RelayError('bad-request');
      reply(response, 201, relay.open(address));
    } else if (action === 'join') {
      if (method !== 'POST') throw new RelayError('bad-request');
      reply(response, 200, relay.join(address, code));
    } else if (action === 'meet') {
      if (method !== 'POST') throw new RelayError('bad-request');
      reply(response, 200, relay.meet(address, code));
    } else if (action === 'messages' && method === 'POST') {
      relay.send(code, bearer(request), await readBody(request));
      reply(response, 204);
    } else if (action === 'messages' && method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? '0');
      // A client that goes away stops waiting at once instead of holding its place.
      const gone = new AbortController();
      const onClose = (): void => gone.abort();
      response.on('close', onClose);
      try {
        const delivery = await relay.receive(code, bearer(request), after, gone.signal);
        if (!gone.signal.aborted) reply(response, 200, delivery);
      } finally {
        response.off('close', onClose);
      }
    } else if (action === undefined && method === 'DELETE') {
      relay.leave(code, bearer(request));
      reply(response, 204);
    } else {
      throw new RelayError('bad-request');
    }
  } catch (error) {
    if (response.headersSent) response.destroy();
    else if (error instanceof RelayError) reply(response, error.status, { error: error.code });
    else reply(response, 500, { error: 'internal' });
  }
  return true;
}
