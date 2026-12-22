import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeClock } from '@wirehop/core';
import { afterEach, describe, expect, it } from 'vitest';
import { RELAY_STATUS, Relay, RelayError, handleRelayRequest, limitKey } from './relay.js';
import type { RelayErrorCode, RelayLimits } from './relay.js';

/** Timers the test fires by hand, so nothing waits on real time. */
class FakeTimers {
  private readonly pending = new Set<{ at: number; run: () => void }>();
  constructor(private readonly clock: FakeClock) {}
  readonly schedule = (ms: number, run: () => void): (() => void) => {
    const entry = { at: this.clock.now() + ms, run };
    this.pending.add(entry);
    return () => this.pending.delete(entry);
  };
  advance(ms: number): void {
    this.clock.advance(ms);
    for (const entry of [...this.pending]) {
      if (entry.at > this.clock.now()) continue;
      this.pending.delete(entry);
      entry.run();
    }
  }
  get count(): number {
    return this.pending.size;
  }
}

function setup(limits: Partial<RelayLimits> = {}) {
  const clock = new FakeClock();
  const timers = new FakeTimers(clock);
  const relay = new Relay({ clock, schedule: timers.schedule, limits });
  return { clock, timers, relay };
}

function code(run: () => unknown): RelayErrorCode | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof RelayError) return error.code;
    throw error;
  }
  return undefined;
}

async function rejection(promise: Promise<unknown>): Promise<RelayErrorCode | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RelayError) return error.code;
    throw error;
  }
  return undefined;
}

const A = '192.0.2.1';
const B = '192.0.2.2';

describe('rooms', () => {
  it('passes messages between the two members, in order, both ways', async () => {
    const { relay } = setup();
    const room = relay.open(A);
    expect(room.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    const guest = relay.join(B, room.code);
    expect(guest.token).not.toBe(room.token);

    relay.send(room.code, guest.token, 'one');
    relay.send(room.code, guest.token, 'two');
    relay.send(room.code, room.token, 'reply');

    expect(await relay.receive(room.code, room.token, 0)).toEqual({
      messages: ['one', 'two'],
      next: 2,
    });
    expect(await relay.receive(room.code, guest.token, 0)).toEqual({
      messages: ['reply'],
      next: 1,
    });
    // A member never receives its own messages.
    expect(await relay.receive(room.code, room.token, 1)).toEqual({ messages: ['two'], next: 2 });
  });

  it('gives different rooms different codes and tokens', () => {
    const { relay } = setup();
    const first = relay.open(A);
    const second = relay.open(A);
    expect(first.code).not.toBe(second.code);
    expect(first.token).not.toBe(second.token);
    expect(relay.roomCount).toBe(2);
  });

  it('retries when a new code clashes with a room that exists', () => {
    const clock = new FakeClock();
    const values = [
      Buffer.alloc(5, 1),
      Buffer.alloc(32, 1),
      Buffer.alloc(5, 1),
      Buffer.alloc(5, 2),
    ];
    const relay = new Relay({
      clock,
      random: (bytes) => values.shift() ?? Buffer.alloc(bytes, 9),
    });
    expect(relay.open(A).code).not.toBe(relay.open(A).code);
  });

  it('admits two members and refuses a third', () => {
    const { relay } = setup();
    const room = relay.open(A);
    relay.join(B, room.code);
    expect(code(() => relay.join('192.0.2.3', room.code))).toBe('full');
  });

  it('refuses a code that does not exist or is malformed', () => {
    const { relay } = setup();
    relay.open(A);
    expect(code(() => relay.join(B, '00000000'))).toBe('not-found');
    for (const bad of ['', 'abcdefgh', '0000000', '000000000', 'ILOU0000', '../../etc'])
      expect(code(() => relay.join(B, bad))).toBe('bad-request');
  });

  it('refuses a message until the other member has joined', () => {
    const { relay } = setup();
    const room = relay.open(A);
    expect(code(() => relay.send(room.code, room.token, 'early'))).toBe('no-peer');
  });

  it('ends for both when either member leaves', async () => {
    const { relay } = setup();
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    const waiting = relay.receive(room.code, room.token, 0);
    relay.leave(room.code, guest.token);
    expect(await rejection(waiting)).toBe('not-found');
    expect(relay.roomCount).toBe(0);
    expect(code(() => relay.send(room.code, room.token, 'late'))).toBe('not-found');
    expect(code(() => relay.join(B, room.code))).toBe('not-found');
  });

  it('close ends every room and releases everyone waiting', async () => {
    const { relay, timers } = setup();
    const room = relay.open(A);
    const waiting = relay.receive(room.code, room.token, 0);
    relay.close();
    expect(await rejection(waiting)).toBe('not-found');
    expect(relay.roomCount).toBe(0);
    expect(timers.count).toBe(0);
  });
});

describe('meetings', () => {
  const NAME = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRST';

  it('makes the first to ask the host and the second the guest', async () => {
    const { relay } = setup();
    const first = relay.meet(A, NAME);
    const second = relay.meet(B, NAME);
    expect([first.role, second.role]).toEqual(['host', 'guest']);
    relay.send(NAME, second.token, 'offer');
    expect(await relay.receive(NAME, first.token, 0)).toEqual({ messages: ['offer'], next: 1 });
    expect(code(() => relay.meet('192.0.2.3', NAME))).toBe('full');
  });

  it('starts afresh once the meeting has ended or expired', () => {
    const { relay, clock } = setup({ roomLifetimeMs: 60_000 });
    const first = relay.meet(A, NAME);
    relay.leave(NAME, first.token);
    expect(relay.meet(B, NAME).role).toBe('host');
    clock.advance(60_000);
    expect(relay.meet(A, NAME).role).toBe('host');
    expect(relay.roomCount).toBe(1);
  });

  it('refuses a malformed name, and cannot be entered with a room code request', () => {
    const { relay } = setup();
    for (const bad of ['', 'abc', NAME.toLowerCase(), `${NAME}A`, NAME.slice(1), '7KQ2M9XA'])
      expect(code(() => relay.meet(A, bad))).toBe('bad-request');
    relay.meet(A, NAME);
    expect(code(() => relay.join(B, NAME))).toBe('bad-request');
  });

  it('counts against the room cap and its own rate limit', () => {
    const { relay } = setup({ maxRooms: 1, meetsPerMinute: 2 });
    relay.meet(A, NAME);
    expect(code(() => relay.meet(A, NAME.replace('A', 'B')))).toBe('busy');
    expect(code(() => relay.meet(A, NAME))).toBe('rate-limited');
    expect(code(() => relay.meet(B, NAME))).toBeUndefined();
  });
});

describe('tokens', () => {
  it('refuses a missing, malformed or foreign token', () => {
    const { relay } = setup();
    const room = relay.open(A);
    relay.join(B, room.code);
    const other = relay.open(A);
    for (const token of ['', 'x', room.token.slice(1), `${room.token}A`, other.token]) {
      expect(code(() => relay.send(room.code, token, 'hi'))).toBe('unauthorized');
      expect(code(() => relay.leave(room.code, token))).toBe('unauthorized');
    }
    expect(relay.roomCount).toBe(2);
  });

  it('refuses to deliver to a caller without the token', async () => {
    const { relay } = setup();
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    relay.send(room.code, guest.token, 'for the host');
    expect(await rejection(relay.receive(room.code, 'A'.repeat(43), 0))).toBe('unauthorized');
  });
});

describe('waiting for messages', () => {
  it('delivers as soon as a message arrives', async () => {
    const { relay, timers } = setup();
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    const waiting = relay.receive(room.code, room.token, 0);
    relay.send(room.code, guest.token, 'now');
    expect(await waiting).toEqual({ messages: ['now'], next: 1 });
    expect(timers.count).toBe(0);
  });

  it('returns nothing after the wait and can be asked again', async () => {
    const { relay, timers } = setup({ waitMs: 5_000 });
    const room = relay.open(A);
    const waiting = relay.receive(room.code, room.token, 0);
    timers.advance(4_999);
    expect(timers.count).toBe(1);
    timers.advance(1);
    expect(await waiting).toEqual({ messages: [], next: 0 });
  });

  it('stops waiting when the caller goes away', async () => {
    const { relay, timers } = setup();
    const room = relay.open(A);
    const gone = new AbortController();
    const waiting = relay.receive(room.code, room.token, 0, gone.signal);
    gone.abort();
    expect(await waiting).toEqual({ messages: [], next: 0 });
    expect(timers.count).toBe(0);
  });

  it('keeps one waiting request per member: a newer one releases the older', async () => {
    const { relay, timers } = setup();
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    const older = relay.receive(room.code, room.token, 0);
    const newer = relay.receive(room.code, room.token, 0);
    expect(await older).toEqual({ messages: [], next: 0 });
    expect(timers.count).toBe(1);
    relay.send(room.code, guest.token, 'x');
    expect(await newer).toEqual({ messages: ['x'], next: 1 });
  });

  it('refuses a position that is negative, fractional or beyond the end', async () => {
    const { relay } = setup();
    const room = relay.open(A);
    for (const after of [-1, 0.5, 1, Number.NaN])
      expect(await rejection(relay.receive(room.code, room.token, after))).toBe('bad-request');
  });
});

describe('limits', () => {
  it('ends a room when its lifetime is over, even with someone waiting', async () => {
    const { relay, timers, clock } = setup({ roomLifetimeMs: 60_000, waitMs: 20_000 });
    const room = relay.open(A);
    clock.advance(59_999);
    expect(relay.roomCount).toBe(1);
    const waiting = relay.receive(room.code, room.token, 0);
    timers.advance(20_000);
    expect(await rejection(waiting)).toBe('not-found');
    expect(relay.roomCount).toBe(0);
    expect(code(() => relay.join(B, room.code))).toBe('not-found');
  });

  it('refuses a message that is empty or too long', () => {
    const { relay } = setup({ maxMessageChars: 10 });
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    expect(code(() => relay.send(room.code, guest.token, ''))).toBe('bad-request');
    expect(code(() => relay.send(room.code, guest.token, 'x'.repeat(11)))).toBe('too-large');
    expect(code(() => relay.send(room.code, guest.token, 'x'.repeat(10)))).toBeUndefined();
  });

  it('caps how many messages one member may send', () => {
    const { relay } = setup({ maxMessagesPerMember: 2 });
    const room = relay.open(A);
    const guest = relay.join(B, room.code);
    relay.send(room.code, guest.token, '1');
    relay.send(room.code, guest.token, '2');
    expect(code(() => relay.send(room.code, guest.token, '3'))).toBe('too-many');
    // The other direction has its own allowance.
    expect(code(() => relay.send(room.code, room.token, '1'))).toBeUndefined();
  });

  it('caps the number of rooms, and frees a place when one ends', () => {
    const { relay } = setup({ maxRooms: 2, opensPerMinute: 100 });
    const first = relay.open(A);
    relay.open(A);
    expect(code(() => relay.open(A))).toBe('busy');
    relay.leave(first.code, first.token);
    expect(code(() => relay.open(A))).toBeUndefined();
  });

  it('limits rooms opened per address and refills over time', () => {
    const { relay, clock } = setup({ opensPerMinute: 3 });
    for (let count = 0; count < 3; count += 1) relay.open(A);
    expect(code(() => relay.open(A))).toBe('rate-limited');
    // Another address is not affected.
    expect(code(() => relay.open(B))).toBeUndefined();
    clock.advance(20_000);
    expect(code(() => relay.open(A))).toBeUndefined();
    expect(code(() => relay.open(A))).toBe('rate-limited');
  });

  it('counts every join attempt, right or wrong', () => {
    const { relay } = setup({ joinsPerMinute: 3 });
    const room = relay.open(A);
    for (let count = 0; count < 3; count += 1)
      expect(code(() => relay.join(B, '00000000'))).toBe('not-found');
    expect(code(() => relay.join(B, room.code))).toBe('rate-limited');
    expect(code(() => relay.join(A, room.code))).toBeUndefined();
  });

  it('refuses unknown addresses when it is tracking as many as it may', () => {
    const { relay, clock } = setup({ maxTrackedAddresses: 2 });
    relay.open('192.0.2.10');
    relay.open('192.0.2.11');
    expect(code(() => relay.open('192.0.2.12'))).toBe('rate-limited');
    // Known addresses still work, and idle ones are forgotten after a minute.
    expect(code(() => relay.open('192.0.2.10'))).toBeUndefined();
    clock.advance(60_000);
    expect(code(() => relay.open('192.0.2.12'))).toBeUndefined();
  });
});

describe('what counts as one address', () => {
  it('is the address itself for IPv4, also when written in IPv6 form', () => {
    expect(limitKey('192.0.2.1')).toBe('192.0.2.1');
    expect(limitKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(limitKey('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1');
  });

  it('is the /64 for IPv6, however the address is written', () => {
    const key = '2001:db8:0:1::/64';
    expect(limitKey('2001:db8:0:1::1')).toBe(key);
    expect(limitKey('2001:DB8:0:1:ffff:ffff:ffff:ffff')).toBe(key);
    expect(limitKey('2001:0db8:0000:0001:0:0:0:2')).toBe(key);
    expect(limitKey('2001:db8:0:1::2%en0')).toBe(key);
    expect(limitKey('2001:db8:0:2::1')).not.toBe(key);
    expect(limitKey('::1')).toBe('0:0:0:0::/64');
    expect(limitKey('fe80::1')).toBe('fe80:0:0:0::/64');
    expect(limitKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
  });

  it('leaves anything else as it is', () => {
    for (const odd of ['unknown', '1::2::3', '2001:db8:::1', 'g::1', '1:2:3:4:5:6:7:8:9'])
      expect(limitKey(odd)).toBe(odd);
  });

  it('gives one /64 one allowance, whatever addresses it uses', () => {
    const { relay } = setup({ opensPerMinute: 2, joinsPerMinute: 1, meetsPerMinute: 1 });
    relay.open('2001:db8:0:1::1');
    relay.open('2001:db8:0:1::2');
    expect(code(() => relay.open('2001:db8:0:1::3'))).toBe('rate-limited');
    expect(code(() => relay.open('2001:db8:0:2::3'))).toBeUndefined();

    expect(code(() => relay.join('2001:db8:0:1::4', 'ZZZZZZZZ'))).toBe('not-found');
    expect(code(() => relay.join('2001:db8:0:1::5', 'ZZZZZZZZ'))).toBe('rate-limited');

    const name = 'A'.repeat(52);
    expect(code(() => relay.meet('2001:db8:0:1::6', name))).toBeUndefined();
    expect(code(() => relay.meet('2001:db8:0:1::7', name))).toBe('rate-limited');
  });
});

describe('rooms held by one address', () => {
  it('are limited, so a few addresses cannot hold every room', () => {
    const { relay } = setup({ maxRoomsPerAddress: 2, opensPerMinute: 100, meetsPerMinute: 100 });
    const first = relay.open(A);
    relay.meet(A, 'A'.repeat(52));
    expect(code(() => relay.open(A))).toBe('rate-limited');
    expect(code(() => relay.meet(A, 'B'.repeat(52)))).toBe('rate-limited');
    // Someone else is not affected, and joining a meeting that exists opens nothing.
    expect(code(() => relay.open(B))).toBeUndefined();
    expect(relay.meet(A, 'A'.repeat(52)).role).toBe('guest');
    // A room that has ended no longer counts.
    relay.leave(first.code, first.token);
    expect(code(() => relay.open(A))).toBeUndefined();
  });

  it('stop counting once they expire', () => {
    const { relay, timers } = setup({ maxRoomsPerAddress: 1, opensPerMinute: 100 });
    relay.open(A);
    expect(code(() => relay.open(A))).toBe('rate-limited');
    timers.advance(10 * 60_000);
    expect(code(() => relay.open(A))).toBeUndefined();
  });
});

describe('over HTTP', () => {
  let server: Server | undefined;
  let relay: Relay | undefined;

  afterEach(async () => {
    relay?.close();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
  });

  async function listen(limits: Partial<RelayLimits> = {}): Promise<string> {
    const started = new Relay({ limits });
    relay = started;
    server = createServer((request, response) => {
      void handleRelayRequest(started, request, response).then((handled) => {
        if (!handled) response.writeHead(404).end('static');
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

  it('carries one exchange from opening a room to ending it', async () => {
    const base = await listen();
    const opened = await fetch(`${base}/relay/rooms`, { method: 'POST' });
    expect(opened.status).toBe(201);
    expect(opened.headers.get('cache-control')).toBe('no-store');
    const host = (await opened.json()) as { code: string; token: string };

    const joined = await fetch(`${base}/relay/rooms/${host.code}/join`, { method: 'POST' });
    expect(joined.status).toBe(200);
    const guest = (await joined.json()) as { token: string };

    const waiting = fetch(`${base}/relay/rooms/${host.code}/messages?after=0`, {
      headers: auth(host.token),
    });
    const sent = await fetch(`${base}/relay/rooms/${host.code}/messages`, {
      method: 'POST',
      headers: auth(guest.token),
      body: '{"v":1,"t":"o"}',
    });
    expect(sent.status).toBe(204);
    expect(await (await waiting).json()).toEqual({ messages: ['{"v":1,"t":"o"}'], next: 1 });

    const left = await fetch(`${base}/relay/rooms/${host.code}`, {
      method: 'DELETE',
      headers: auth(host.token),
    });
    expect(left.status).toBe(204);
    const after = await fetch(`${base}/relay/rooms/${host.code}/messages?after=0`, {
      headers: auth(guest.token),
    });
    expect(after.status).toBe(404);
    expect(await after.json()).toEqual({ error: 'not-found' });
  });

  it('answers each failure with its status and code', async () => {
    const base = await listen({ maxMessageChars: 16 });
    const host = (await (await fetch(`${base}/relay/rooms`, { method: 'POST' })).json()) as {
      code: string;
      token: string;
    };
    const messages = `${base}/relay/rooms/${host.code}/messages`;
    const cases: [string, RequestInit, number, string][] = [
      [`${base}/relay/rooms`, { method: 'GET' }, 400, 'bad-request'],
      [`${base}/relay/nothing`, { method: 'POST' }, 404, 'not-found'],
      [`${base}/relay/rooms/00000000/join`, { method: 'POST' }, 404, 'not-found'],
      [`${base}/relay/rooms/nope/join`, { method: 'POST' }, 400, 'bad-request'],
      [messages, { method: 'POST', body: 'x' }, 401, 'unauthorized'],
      [messages, { method: 'POST', body: 'x', headers: auth(host.token) }, 409, 'no-peer'],
      [`${messages}?after=7`, { headers: auth(host.token) }, 400, 'bad-request'],
      [`${base}/relay/rooms/${host.code}`, { method: 'DELETE' }, 401, 'unauthorized'],
      [`${base}/relay/rooms/${host.code}`, { method: 'PUT' }, 400, 'bad-request'],
    ];
    for (const [url, init, status, error] of cases) {
      const response = await fetch(url, init);
      expect([url, response.status]).toEqual([url, status]);
      expect(await response.json()).toEqual({ error });
    }
    await fetch(`${base}/relay/rooms/${host.code}/join`, { method: 'POST' });
    const long = await fetch(messages, {
      method: 'POST',
      body: 'x'.repeat(17),
      headers: auth(host.token),
    });
    expect([long.status, await long.json()]).toEqual([413, { error: 'too-large' }]);
    const huge = await fetch(messages, {
      method: 'POST',
      body: 'x'.repeat(10_000),
      headers: auth(host.token),
    });
    expect(huge.status).toBe(413);
  });

  it('lets two devices meet under a name', async () => {
    const base = await listen();
    const name = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRST';
    const first = await fetch(`${base}/relay/rooms/${name}/meet`, { method: 'POST' });
    const host = (await first.json()) as { role: string; token: string };
    const second = await fetch(`${base}/relay/rooms/${name}/meet`, { method: 'POST' });
    const guest = (await second.json()) as { role: string; token: string };
    expect([first.status, host.role, second.status, guest.role]).toEqual([
      200,
      'host',
      200,
      'guest',
    ]);
    const sent = await fetch(`${base}/relay/rooms/${name}/messages`, {
      method: 'POST',
      headers: auth(guest.token),
      body: 'hello',
    });
    expect(sent.status).toBe(204);
    const third = await fetch(`${base}/relay/rooms/${name}/meet`, { method: 'POST' });
    expect([third.status, await third.json()]).toEqual([409, { error: 'full' }]);
    expect((await fetch(`${base}/relay/rooms/${name}/meet`)).status).toBe(400);
  });

  it('leaves other paths alone', async () => {
    const base = await listen();
    const response = await fetch(`${base}/index.html`);
    expect([response.status, await response.text()]).toEqual([404, 'static']);
    expect((await fetch(`${base}/relaying`)).status).toBe(404);
  });

  it('stops holding a request when the client disconnects', async () => {
    const base = await listen();
    const host = (await (await fetch(`${base}/relay/rooms`, { method: 'POST' })).json()) as {
      code: string;
      token: string;
    };
    const gone = new AbortController();
    const waiting = fetch(`${base}/relay/rooms/${host.code}/messages?after=0`, {
      headers: auth(host.token),
      signal: gone.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    gone.abort();
    await expect(waiting).rejects.toThrow();
    // The room is still usable afterwards.
    const joined = await fetch(`${base}/relay/rooms/${host.code}/join`, { method: 'POST' });
    expect(joined.status).toBe(200);
  });
  it("refuses another site's page, and not its own or a client that is not a browser", async () => {
    const base = await listen();
    const open = (site?: string): Promise<Response> =>
      fetch(`${base}/relay/rooms`, {
        method: 'POST',
        headers: site === undefined ? {} : { 'sec-fetch-site': site },
      });
    for (const site of ['cross-site', 'same-site']) {
      const refused = await open(site);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: 'forbidden' });
    }
    expect(relay?.roomCount).toBe(0);
    expect((await open('same-origin')).status).toBe(201);
    expect((await open('none')).status).toBe(201);
    expect((await open()).status).toBe(201);
  });

  it('says that it is a relay, to its own page only, without counting it against anyone', async () => {
    const base = await listen();
    for (let i = 0; i < 50; i += 1) {
      const answer = await fetch(`${base}/relay/status`);
      expect(answer.status).toBe(200);
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(await answer.json()).toEqual(RELAY_STATUS);
    }
    expect(RELAY_STATUS.service).toBe('wirehop-relay');
    expect(relay?.roomCount).toBe(0);
    expect((await fetch(`${base}/relay/status`, { method: 'POST' })).status).toBe(400);
    const other = await fetch(`${base}/relay/status`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(other.status).toBe(403);
  });
});
