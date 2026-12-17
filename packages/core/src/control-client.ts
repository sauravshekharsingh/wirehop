import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProtocolError, credentialSchema, deviceIdSchema, portSchema } from '@wirehop/protocol';
import { z } from 'zod';
import type { DaemonStatus } from './control-server.js';
import type { PeerRecord } from './discovery/registry.js';
import { errorFromResponse, requestJson } from './http/client.js';
import type { IncomingOfferView } from './offers/offer-manager.js';
import type { OutgoingTransferView } from './transfer/send-manager.js';

export const DAEMON_FILE = 'daemon.json';

/** Written by a running daemon to its home directory, readable only by the owner. */
export const daemonFileSchema = z.object({
  pid: z.number().int().positive(),
  deviceId: deviceIdSchema,
  controlPort: portSchema,
  controlToken: credentialSchema,
  peerPort: portSchema,
  startedAt: z.number().int().nonnegative(),
});
export type DaemonFile = z.infer<typeof daemonFileSchema>;

export class DaemonNotRunningError extends Error {
  constructor(home: string) {
    super(`no WireHop daemon is running for ${home} (start one with "start")`);
    this.name = 'DaemonNotRunningError';
  }
}

/** Whether a process with this id exists. EPERM means it exists but is not ours. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readDaemonFile(home: string): Promise<DaemonFile | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(home, DAEMON_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const parsed = daemonFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Client for the daemon's loopback control API. The responses come from our
 * own daemon over loopback, so their shapes are trusted rather than re-validated.
 */
export class ControlClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(controlPort: number, controlToken: string) {
    this.baseUrl = `http://127.0.0.1:${controlPort}/control`;
    this.token = controlToken;
  }

  static async fromHome(home: string): Promise<ControlClient> {
    const file = await readDaemonFile(home);
    // A daemon that was killed leaves its file behind; that is not a running daemon.
    if (!file || !isProcessAlive(file.pid)) throw new DaemonNotRunningError(home);
    return new ControlClient(file.controlPort, file.controlToken);
  }

  status(): Promise<DaemonStatus> {
    return this.call<DaemonStatus>('GET', '/status');
  }

  async peers(): Promise<PeerRecord[]> {
    return (await this.call<{ peers: PeerRecord[] }>('GET', '/peers')).peers;
  }

  async connect(host: string, port: number): Promise<PeerRecord> {
    return (await this.call<{ peer: PeerRecord }>('POST', '/peers', { host, port })).peer;
  }

  async offers(): Promise<IncomingOfferView[]> {
    return (await this.call<{ offers: IncomingOfferView[] }>('GET', '/offers')).offers;
  }

  accept(offer: string): Promise<IncomingOfferView> {
    return this.offerAction(offer, 'accept');
  }

  reject(offer: string): Promise<IncomingOfferView> {
    return this.offerAction(offer, 'reject');
  }

  cancelOffer(offer: string): Promise<IncomingOfferView> {
    return this.offerAction(offer, 'cancel');
  }

  async sends(): Promise<OutgoingTransferView[]> {
    return (await this.call<{ sends: OutgoingTransferView[] }>('GET', '/sends')).sends;
  }

  async send(peer: string, path: string): Promise<OutgoingTransferView> {
    return (await this.call<{ send: OutgoingTransferView }>('POST', '/sends', { peer, path })).send;
  }

  async getSend(id: string): Promise<OutgoingTransferView> {
    return (
      await this.call<{ send: OutgoingTransferView }>('GET', `/sends/${encodeURIComponent(id)}`)
    ).send;
  }

  async cancelSend(id: string): Promise<OutgoingTransferView> {
    return (
      await this.call<{ send: OutgoingTransferView }>(
        'POST',
        `/sends/${encodeURIComponent(id)}/cancel`,
      )
    ).send;
  }

  async shutdown(): Promise<void> {
    await this.call<unknown>('POST', '/shutdown');
  }

  private async offerAction(offer: string, action: string): Promise<IncomingOfferView> {
    const path = `/offers/${encodeURIComponent(offer)}/${action}`;
    return (await this.call<{ offer: IncomingOfferView }>('POST', path)).offer;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response;
    try {
      response = await requestJson(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}` },
        ...(body !== undefined ? { body } : {}),
        timeoutMs: 15_000,
        maxBytes: 4 * 1024 * 1024,
      });
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError('PEER_UNREACHABLE', 'could not reach the local daemon', {
        cause: error,
      });
    }
    if (response.status < 200 || response.status >= 300) throw errorFromResponse(response);
    return response.body as T;
  }
}
