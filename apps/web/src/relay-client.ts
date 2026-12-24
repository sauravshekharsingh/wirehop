/**
 * The page's side of the relay: a room at this page's own origin through which two
 * devices pass each other their setup codes. The relay is a carrier and is not trusted; what
 * arrives through it is validated like a scanned code, and identity comes from the key check
 * on the direct link.
 */

export type RelayFailure =
  /** The relay did not answer: no network, or this page is served without one. */
  | 'unreachable'
  /** No room has that code: mistyped, already used, or expired. */
  | 'not-found'
  /** Two devices are already in that room. */
  | 'full'
  /** Too many attempts from this network address. */
  | 'rate-limited'
  /** The relay has no room to spare. */
  | 'busy'
  /** The room ended, or the relay refused for a reason the user cannot act on. */
  | 'ended'
  /** The other device joined the exchange and then sent nothing. */
  | 'no-answer';

export class RelayRoomError extends Error {
  readonly reason: RelayFailure;
  constructor(reason: RelayFailure) {
    super(`relay: ${reason}`);
    this.name = 'RelayRoomError';
    this.reason = reason;
  }
}

/** How long opening or joining a room, or sending into it, may take. */
const REQUEST_TIMEOUT_MS = 10_000;
/** The relay holds a request for messages for 20 seconds; this allows for a slow network. */
const WAIT_TIMEOUT_MS = 35_000;
/** Anything larger than a setup code is not one. */
const MAX_MESSAGE_CHARS = 2048;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ROOM_CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** How long the page waits to learn whether it was served with a relay. */
const STATUS_TIMEOUT_MS = 4_000;

/**
 * Whether this page's origin has a relay. A host of plain files has none, and neither has a
 * page opened from the device with no network; anything but the relay's own answer is "no".
 */
export async function relayPresent(): Promise<boolean> {
  try {
    const response = await fetch('/relay/status', {
      cache: 'no-store',
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    if (!(response.headers.get('content-type') ?? '').startsWith('application/json')) return false;
    const body: unknown = await response.json();
    return (
      typeof body === 'object' &&
      body !== null &&
      (body as { service?: unknown }).service === 'wirehop-relay'
    );
  } catch {
    return false;
  }
}

function failure(status: number, error: unknown): RelayFailure {
  if (error === 'not-found' || status === 404) return 'not-found';
  if (error === 'full') return 'full';
  if (error === 'rate-limited') return 'rate-limited';
  if (error === 'busy') return 'busy';
  return 'ended';
}

async function request(
  path: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  signal.addEventListener('abort', abort);
  const timer = setTimeout(abort, timeoutMs);
  try {
    if (signal.aborted) throw new RelayRoomError('ended');
    let response: Response;
    try {
      response = await fetch(path, { ...init, signal: controller.signal, cache: 'no-store' });
    } catch {
      throw new RelayRoomError(signal.aborted ? 'ended' : 'unreachable');
    }
    let body: unknown;
    try {
      body = response.status === 204 ? undefined : await response.json();
    } catch {
      // Not the relay answering: a static host returning its own page, for example.
      throw new RelayRoomError(response.ok || response.status === 404 ? 'unreachable' : 'ended');
    }
    if (!response.ok)
      throw new RelayRoomError(
        failure(response.status, (body as { error?: unknown } | undefined)?.error),
      );
    return body;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

function field(body: unknown, name: string, pattern: RegExp): string {
  const value = (body as Record<string, unknown> | null | undefined)?.[name];
  if (typeof value !== 'string' || !pattern.test(value)) throw new RelayRoomError('unreachable');
  return value;
}

export class RelayRoom {
  readonly code: string;
  private readonly token: string;
  private readonly signal: AbortSignal;
  private next = 0;
  private readonly pending: string[] = [];

  private constructor(code: string, token: string, signal: AbortSignal) {
    this.code = code;
    this.token = token;
    this.signal = signal;
  }

  /** Opens a room. Aborting `signal` ends everything the room is doing. */
  static async open(signal: AbortSignal): Promise<RelayRoom> {
    const body = await request('/relay/rooms', { method: 'POST' }, signal, REQUEST_TIMEOUT_MS);
    return new RelayRoom(field(body, 'code', ROOM_CODE), field(body, 'token', TOKEN), signal);
  }

  static async join(code: string, signal: AbortSignal): Promise<RelayRoom> {
    const body = await request(
      `/relay/rooms/${code}/join`,
      { method: 'POST' },
      signal,
      REQUEST_TIMEOUT_MS,
    );
    return new RelayRoom(code, field(body, 'token', TOKEN), signal);
  }

  /**
   * Meets a paired device under a name both derive (see `meetingName`). Whichever device asks
   * first is the host and waits; the other is the guest.
   */
  static async meet(
    name: string,
    signal: AbortSignal,
  ): Promise<{ room: RelayRoom; role: 'host' | 'guest' }> {
    const body = await request(
      `/relay/rooms/${name}/meet`,
      { method: 'POST' },
      signal,
      REQUEST_TIMEOUT_MS,
    );
    const role = (body as { role?: unknown } | null)?.role;
    if (role !== 'host' && role !== 'guest') throw new RelayRoomError('unreachable');
    return { room: new RelayRoom(name, field(body, 'token', TOKEN), signal), role };
  }

  async send(text: string): Promise<void> {
    await this.inRoom(
      `/relay/rooms/${this.code}/messages`,
      { method: 'POST', headers: this.headers(), body: text },
      REQUEST_TIMEOUT_MS,
    );
  }

  /** A request by a member. The room is known to have existed, so "not found" means it ended. */
  private async inRoom(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    try {
      return await request(path, init, this.signal, timeoutMs);
    } catch (error) {
      if (error instanceof RelayRoomError && error.reason === 'not-found')
        throw new RelayRoomError('ended');
      throw error;
    }
  }

  /** Waits for the next message from the other device, until the room ends. */
  async receive(): Promise<string> {
    for (;;) {
      const ready = this.pending.shift();
      if (ready !== undefined) return ready;
      const body = (await this.inRoom(
        `/relay/rooms/${this.code}/messages?after=${this.next}`,
        { headers: this.headers() },
        WAIT_TIMEOUT_MS,
      )) as { messages?: unknown; next?: unknown } | null;
      const messages = body?.messages;
      const next = body?.next;
      if (
        !Array.isArray(messages) ||
        typeof next !== 'number' ||
        !Number.isInteger(next) ||
        next !== this.next + messages.length
      )
        throw new RelayRoomError('ended');
      for (const message of messages) {
        if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS)
          throw new RelayRoomError('ended');
        this.pending.push(message);
      }
      this.next = next;
    }
  }

  /** Tells the relay the room is over. Best effort: the relay ends it by itself in time. */
  leave(): void {
    void fetch(`/relay/rooms/${this.code}`, {
      method: 'DELETE',
      headers: this.headers(),
      keepalive: true,
    }).catch(() => undefined);
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }
}
