import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import {
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_MULTICAST_GROUP,
  DEFAULT_PEER_PORT,
  PROTOCOL_VERSION,
  ProtocolError,
  deviceInfoSchema,
  versionEnvelopeSchema,
} from '@wirehop/protocol';
import { systemClock, type Clock } from './clock.js';
import { DAEMON_FILE, isProcessAlive, readDaemonFile, type DaemonFile } from './control-client.js';
import { createControlServer, type DaemonStatus } from './control-server.js';
import { MulticastDiscovery } from './discovery/multicast.js';
import { PeerRegistry, type PeerRecord } from './discovery/registry.js';
import { parseResponse, requestJson } from './http/client.js';
import { closeServer, listen } from './http/server-util.js';
import { loadOrCreateIdentity, type Identity } from './identity.js';
import { createConsoleLogger, type Logger } from './logger.js';
import { OfferManager } from './offers/offer-manager.js';
import { createPeerServer } from './peer-server.js';
import { SendManager } from './transfer/send-manager.js';

export interface DaemonOptions {
  /** Directory for identity.json and daemon.json. Created owner-only. */
  home: string;
  /** Directory received files are written to. */
  outDir: string;
  displayName?: string;
  /** Peer API port. 0 picks a free port. */
  peerPort?: number;
  /**
   * DEVELOPMENT ONLY. Listens on every interface and announces on the LAN with
   * no authentication or encryption. Never use it with real files or on a
   * network you do not control.
   */
  insecureDevLan?: boolean;
  /** Runs multicast discovery restricted to the loopback interface. */
  loopbackDiscovery?: boolean;
  discoveryGroup?: string;
  discoveryPort?: number;
  offerTtlMs?: number;
  logger?: Logger;
  clock?: Clock;
}

export interface DaemonHandle {
  identity: Identity;
  status: () => DaemonStatus;
  controlPort: number;
  controlToken: string;
  /** Stops everything and removes daemon.json. Safe to call more than once. */
  stop: () => Promise<void>;
  /** Resolves when the daemon has stopped, however that was triggered. */
  closed: Promise<void>;
}

const LOOPBACK = '127.0.0.1';

/**
 * macOS refuses LAN traffic from a terminal app that lacks Local Network
 * permission, and reports it as an unreachable host. Say so, because the
 * symptom looks exactly like a network fault.
 */
function localNetworkHint(error: unknown): string {
  const cause = (error as { cause?: NodeJS.ErrnoException }).cause;
  if (process.platform !== 'darwin' || cause?.code !== 'EHOSTUNREACH') return '';
  return ' (macOS reported "no route to host": check that your terminal app is allowed under System Settings > Privacy & Security > Local Network)';
}

export function isLoopbackAddress(host: string): boolean {
  return host === 'localhost' || (isIPv4(host) && host.startsWith('127.'));
}

async function writeDaemonFile(home: string, file: DaemonFile): Promise<void> {
  const target = join(home, DAEMON_FILE);
  const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  // Owner-only from the moment it exists: it holds the control token.
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(tmp, target);
}

/**
 * Starts one WireHop peer: the peer API, the loopback control API and,
 * when enabled, multicast discovery.
 *
 * By default the peer API binds to loopback only and no discovery traffic is
 * sent, because the prototype has no authentication or encryption.
 */
export async function startDaemon(options: DaemonOptions): Promise<DaemonHandle> {
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? createConsoleLogger();
  const home = resolve(options.home);
  const outDir = resolve(options.outDir);
  const insecureDevLan = options.insecureDevLan === true;

  await mkdir(home, { recursive: true, mode: 0o700 });
  const running = await readDaemonFile(home);
  if (running && running.pid !== process.pid && isProcessAlive(running.pid)) {
    throw new Error(`a daemon is already running for ${home} (pid ${running.pid})`);
  }

  const identity = await loadOrCreateIdentity(home, options.displayName);
  const registry = new PeerRegistry(clock, { selfId: identity.deviceId });
  const offers = new OfferManager({
    clock,
    ...(options.offerTtlMs !== undefined ? { offerTtlMs: options.offerTtlMs } : {}),
  });
  const sends = new SendManager({ identity, clock, logger });
  const startedAt = clock.now();

  /** Traffic is plaintext, so it stays on loopback unless explicitly opted out. */
  const assertEndpointAllowed = (host: string): void => {
    if (!isIPv4(host) && host !== 'localhost') {
      throw new ProtocolError('INVALID_REQUEST', 'host must be an IPv4 address');
    }
    if (!insecureDevLan && !isLoopbackAddress(host)) {
      throw new ProtocolError(
        'INVALID_REQUEST',
        'non-loopback peers need --insecure-dev-lan (unauthenticated, unencrypted, development only)',
      );
    }
  };

  const peerHost = insecureDevLan ? '0.0.0.0' : LOOPBACK;
  const peerServer = createPeerServer({ identity, offers, outDir, logger });
  let controlServer: Server | undefined;
  let discovery: MulticastDiscovery | undefined;
  let discoveryState: DaemonStatus['discovery'] = 'off';
  let sweepTimer: NodeJS.Timeout | undefined;
  let peerPort = 0;
  let stopping: Promise<void> | undefined;
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolveClosed) => {
    markClosed = resolveClosed;
  });

  const status = (): DaemonStatus => ({
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    pid: process.pid,
    peerHost,
    peerPort,
    mode: insecureDevLan ? 'insecure-dev-lan' : 'loopback',
    discovery: discovery?.sendFailing === true ? 'send-failing' : discoveryState,
    outDir,
    startedAt,
  });

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (sweepTimer) clearInterval(sweepTimer);
      await discovery?.stop();
      await sends.stopAll();
      offers.abortAll('receiver is shutting down');
      await closeServer(peerServer);
      if (controlServer) await closeServer(controlServer);
      await rm(join(home, DAEMON_FILE), { force: true });
      logger.info('daemon stopped');
      markClosed();
    })();
    return stopping;
  };

  const connectPeer = async (host: string, port: number): Promise<PeerRecord> => {
    assertEndpointAllowed(host);
    const address = host === 'localhost' ? LOOPBACK : host;
    let response;
    try {
      response = await requestJson(`http://${address}:${port}/v1/device`, { timeoutMs: 3_000 });
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError(
        'PEER_UNREACHABLE',
        `no WireHop peer answered at ${address}:${port}${localNetworkHint(error)}`,
        {
          cause: error,
        },
      );
    }
    const envelope = versionEnvelopeSchema.safeParse(response.body);
    if (response.status === 200 && envelope.success && envelope.data.version !== PROTOCOL_VERSION) {
      throw new ProtocolError('VERSION_UNSUPPORTED', 'peer speaks an unsupported protocol version');
    }
    return registry.addManual(parseResponse(response, deviceInfoSchema), address, port);
  };

  const startSend = (peerReference: string, path: string) => {
    const peer = registry.resolve(peerReference);
    assertEndpointAllowed(peer.host);
    return sends.start(
      { deviceId: peer.deviceId, displayName: peer.displayName, host: peer.host, port: peer.port },
      path,
    );
  };

  try {
    await mkdir(outDir, { recursive: true });
    try {
      peerPort = await listen(peerServer, options.peerPort ?? DEFAULT_PEER_PORT, peerHost);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new Error(
          `peer port ${options.peerPort ?? DEFAULT_PEER_PORT} is already in use; choose another with --port`,
          { cause: error },
        );
      }
      throw error;
    }

    const controlToken = randomBytes(32).toString('base64url');
    controlServer = createControlServer({
      token: controlToken,
      logger,
      status,
      registry,
      offers,
      sends,
      connectPeer,
      startSend,
      shutdown: () => void stop(),
    });
    const controlPort = await listen(controlServer, 0, LOOPBACK);

    if (insecureDevLan || options.loopbackDiscovery === true) {
      const candidate = new MulticastDiscovery({
        identity,
        peerPort,
        registry,
        clock,
        logger,
        group: options.discoveryGroup ?? DEFAULT_MULTICAST_GROUP,
        port: options.discoveryPort ?? DEFAULT_DISCOVERY_PORT,
        ...(insecureDevLan ? {} : { interfaceAddress: LOOPBACK }),
      });
      try {
        await candidate.start();
        discovery = candidate;
        discoveryState = insecureDevLan ? 'lan' : 'loopback';
      } catch (error) {
        // Blocked or unavailable multicast must not stop the daemon: peers can
        // still be added by address.
        discoveryState = 'unavailable';
        logger.warn('multicast discovery unavailable; use "connect <ip:port>" instead', {
          error: (error as Error).message,
        });
      }
    }

    sweepTimer = setInterval(() => offers.sweep(), 1_000);
    sweepTimer.unref();

    await writeDaemonFile(home, {
      pid: process.pid,
      deviceId: identity.deviceId,
      controlPort,
      controlToken,
      peerPort,
      startedAt,
    });
    logger.info('daemon started', { ...status() });
    return { identity, status, controlPort, controlToken, stop, closed };
  } catch (error) {
    await stop();
    throw error;
  }
}
