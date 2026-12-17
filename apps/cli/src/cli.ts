import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  ControlClient,
  DaemonNotRunningError,
  createConsoleLogger,
  isTerminal,
  startDaemon,
  type IncomingOfferView,
  type LogLevel,
  type OutgoingTransferView,
} from '@wirehop/core';
import { ProtocolError } from '@wirehop/protocol';
import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatRate,
  goodput,
  parseEndpoint,
  table,
} from './format.js';

const USAGE = `WireHop development prototype (v0.1.0)

Usage: wirehop <command> [options]

Daemon
  start                     Run a peer in the foreground (Ctrl-C to stop)
      --name <name>         Display name shown to other devices
      --out <dir>           Where received files are saved
      --port <n>            Peer API port (default 53318, 0 = any free port)
      --insecure-dev-lan    DEVELOPMENT ONLY: listen on the LAN with no
                            authentication or encryption
      --loopback-discovery  Multicast discovery on the loopback interface only
      --discovery-port <n>  Multicast port (default 53317)
      --offer-ttl-ms <n>    How long an offer waits for a decision
      --log-level <level>   debug | info | warn | error
  status                    Show the running daemon
  stop                      Stop the running daemon

Peers
  peers                     List known peers
  connect <ip:port>         Add a peer by address (no network scanning)

Sending
  send --peer <id> <file>   Offer a file and upload it once accepted
      --no-wait             Return immediately instead of showing progress
  transfers                 List outgoing transfers
  cancel <transfer-id>      Cancel an outgoing transfer

Receiving
  offers                    List incoming offers
  accept <offer-id>         Accept an offer (the only way an upload can start)
  reject <offer-id>         Reject an offer

Global options
  --home <dir>              Daemon state directory (default ~/.wirehop,
                            or $WIREHOP_HOME)
  --json                    Machine-readable output
  -h, --help                Show this help

Ids may be shortened to any unambiguous prefix of 4 or more characters.
`;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  isTty: boolean;
}

class UsageError extends Error {}

const COMMANDS = new Set([
  'start',
  'status',
  'stop',
  'peers',
  'connect',
  'send',
  'transfers',
  'cancel',
  'offers',
  'accept',
  'reject',
]);

function integerOption(value: string | undefined, name: string, min: number, max: number) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < min || parsed > max) {
    throw new UsageError(`--${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function describeOffer(offer: IncomingOfferView): string[] {
  const file = offer.files[0];
  return [
    shortId(offer.offerId),
    offer.state,
    offer.senderName,
    offer.remoteAddress,
    file ? file.name : '-',
    formatBytes(offer.totalBytes),
    offer.reason ?? '',
  ];
}

function describeSend(send: OutgoingTransferView): string[] {
  return [
    shortId(send.id),
    send.state,
    send.peerName,
    send.fileName,
    `${formatBytes(send.bytesSent)} / ${formatBytes(send.size)}`,
    send.reason ?? '',
  ];
}

function sendSummary(send: OutgoingTransferView): string {
  const elapsed =
    send.startedAt !== undefined && send.finishedAt !== undefined
      ? send.finishedAt - send.startedAt
      : undefined;
  if (send.state === 'completed') {
    const timing =
      elapsed === undefined
        ? ''
        : ` in ${formatDuration(elapsed)} (${formatRate(goodput(send.size, elapsed))})`;
    return `completed: ${send.fileName}, ${formatBytes(send.size)} (${send.size} bytes)${timing}\nsha256 ${send.sha256 ?? '-'} verified by receiver`;
  }
  return `${send.state}: ${send.fileName}${send.reason ? ` (${send.reason})` : ''}`;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        home: { type: 'string' },
        name: { type: 'string' },
        out: { type: 'string' },
        port: { type: 'string' },
        'insecure-dev-lan': { type: 'boolean' },
        'loopback-discovery': { type: 'boolean' },
        'discovery-port': { type: 'string' },
        'offer-ttl-ms': { type: 'string' },
        'log-level': { type: 'string' },
        peer: { type: 'string' },
        'no-wait': { type: 'boolean' },
      },
    });
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.help === true || command === undefined || command === 'help') {
    io.out(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }

  const toAbsolute = (path: string): string => (isAbsolute(path) ? path : resolve(io.cwd, path));
  const home = toAbsolute(values.home ?? io.env.WIREHOP_HOME ?? join(homedir(), '.wirehop'));
  const json = values.json === true;
  const print = (human: string, data: unknown): void => {
    io.out(json ? JSON.stringify(data) : human);
  };
  const requireArg = (index: number, label: string): string => {
    const value = args[index];
    if (value === undefined) throw new UsageError(`missing ${label}`);
    return value;
  };

  try {
    // Usage mistakes are reported before anything tries to reach a daemon.
    if (!COMMANDS.has(command)) throw new UsageError(`unknown command "${command}"`);
    if (command === 'send' && values.peer === undefined) {
      throw new UsageError('send needs --peer <id>');
    }
    const expectsArgument = ['connect', 'send', 'cancel', 'accept', 'reject'].includes(command);
    if (expectsArgument && args.length !== 1) {
      throw new UsageError(`"${command}" takes exactly one argument`);
    }
    if (command === 'start') return await runStart();
    const client = await ControlClient.fromHome(home);
    switch (command) {
      case 'status': {
        const status = await client.status();
        print(
          [
            `device     ${status.displayName} (${status.deviceId})`,
            `peer API   ${status.peerHost}:${status.peerPort}`,
            `mode       ${status.mode}`,
            `discovery  ${status.discovery}`,
            `saving to  ${status.outDir}`,
          ].join('\n'),
          status,
        );
        return 0;
      }
      case 'stop': {
        await client.shutdown();
        print('daemon stopping', { stopping: true });
        return 0;
      }
      case 'peers': {
        const peers = await client.peers();
        print(
          peers.length === 0
            ? 'no peers known yet (try "connect <ip:port>")'
            : table(
                ['ID', 'NAME', 'ADDRESS', 'PLATFORM', 'SOURCE'],
                peers.map((peer) => [
                  shortId(peer.deviceId),
                  peer.displayName,
                  `${peer.host}:${peer.port}`,
                  peer.platform,
                  peer.source,
                ]),
              ),
          peers,
        );
        return 0;
      }
      case 'connect': {
        const endpoint = parseEndpoint(requireArg(0, '<ip:port>'));
        const peer = await client.connect(endpoint.host, endpoint.port);
        print(`connected to ${peer.displayName} (${peer.deviceId})`, peer);
        return 0;
      }
      case 'offers': {
        const offers = await client.offers();
        print(
          offers.length === 0
            ? 'no offers'
            : table(
                ['ID', 'STATE', 'FROM', 'ADDRESS', 'FILE', 'SIZE', 'NOTE'],
                offers.map(describeOffer),
              ),
          offers,
        );
        return 0;
      }
      case 'accept': {
        const offer = await client.accept(requireArg(0, '<offer-id>'));
        print(`accepted ${shortId(offer.offerId)} from ${offer.senderName}`, offer);
        return 0;
      }
      case 'reject': {
        const offer = await client.reject(requireArg(0, '<offer-id>'));
        print(`rejected ${shortId(offer.offerId)} from ${offer.senderName}`, offer);
        return 0;
      }
      case 'transfers': {
        const sends = await client.sends();
        print(
          sends.length === 0
            ? 'no outgoing transfers'
            : table(['ID', 'STATE', 'TO', 'FILE', 'PROGRESS', 'NOTE'], sends.map(describeSend)),
          sends,
        );
        return 0;
      }
      case 'cancel': {
        const send = await client.cancelSend(requireArg(0, '<transfer-id>'));
        print(sendSummary(send), send);
        return send.state === 'cancelled' ? 0 : 1;
      }
      case 'send':
        return await runSend(client);
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\nRun "wirehop --help" for usage.`);
      return 2;
    }
    if (error instanceof ProtocolError) {
      io.err(
        json
          ? JSON.stringify({ error: { code: error.code, message: error.message } })
          : `error: ${error.message} [${error.code}]`,
      );
      return 1;
    }
    if (error instanceof DaemonNotRunningError) {
      io.err(`error: ${error.message}`);
      return 1;
    }
    io.err(`error: ${(error as Error).message}`);
    return 1;
  }

  async function runStart(): Promise<number> {
    const level = values['log-level'] ?? 'info';
    if (!['debug', 'info', 'warn', 'error'].includes(level)) {
      throw new UsageError('--log-level must be debug, info, warn or error');
    }
    const insecureDevLan = values['insecure-dev-lan'] === true;
    const peerPort = integerOption(values.port, 'port', 0, 65535);
    const discoveryPort = integerOption(values['discovery-port'], 'discovery-port', 1, 65535);
    const offerTtlMs = integerOption(values['offer-ttl-ms'], 'offer-ttl-ms', 1, 86_400_000);
    if (insecureDevLan) {
      io.err(
        [
          '',
          '  WARNING: --insecure-dev-lan is for development on a network you control.',
          '  Peers are NOT authenticated and transfers are NOT encrypted. Anyone on',
          '  this network can see file names and contents and can impersonate devices.',
          '  Use synthetic test files only.',
          '',
        ].join('\n'),
      );
    }
    const daemon = await startDaemon({
      home,
      outDir: toAbsolute(values.out ?? join(homedir(), 'Downloads', 'WireHop')),
      insecureDevLan,
      loopbackDiscovery: values['loopback-discovery'] === true,
      logger: createConsoleLogger({ level: level as LogLevel, write: (line) => io.err(line) }),
      ...(values.name !== undefined ? { displayName: values.name } : {}),
      ...(peerPort !== undefined ? { peerPort } : {}),
      ...(discoveryPort !== undefined ? { discoveryPort } : {}),
      ...(offerTtlMs !== undefined ? { offerTtlMs } : {}),
    });
    const status = daemon.status();
    print(
      `${status.displayName} (${status.deviceId}) listening on ${status.peerHost}:${status.peerPort} [${status.mode}]`,
      status,
    );
    const onSignal = (): void => void daemon.stop();
    // SIGHUP arrives when the terminal window or tab is closed.
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    for (const signal of signals) process.once(signal, onSignal);
    await daemon.closed;
    for (const signal of signals) process.off(signal, onSignal);
    return 0;
  }

  async function runSend(client: ControlClient): Promise<number> {
    if (values.peer === undefined) throw new UsageError('send needs --peer <id>');
    const path = toAbsolute(requireArg(0, '<file>'));
    let send = await client.send(values.peer, path);
    if (values['no-wait'] === true) {
      print(`transfer ${send.id} started`, send);
      return 0;
    }

    const onInterrupt = (): void => {
      void client.cancelSend(send.id).catch(() => undefined);
    };
    process.once('SIGINT', onInterrupt);
    let lastLine = '';
    let lastPrinted = 0;
    try {
      for (;;) {
        send = await client.getSend(send.id);
        if (!json) {
          const elapsed = send.startedAt !== undefined ? Date.now() - send.startedAt : 0;
          const line =
            send.state === 'transferring' || send.state === 'verifying'
              ? `${send.state} ${formatPercent(send.bytesSent, send.size)}  ${formatBytes(send.bytesSent)} / ${formatBytes(send.size)}  ${formatRate(goodput(send.bytesSent, elapsed))}`
              : send.state === 'offered'
                ? `offered to ${send.peerName}; waiting for them to accept`
                : send.state;
          const now = Date.now();
          // Redraw in place on a terminal; otherwise print at most once a second.
          if (io.isTty) {
            io.err(`\r\u001b[2K${line}`);
          } else if (
            line !== lastLine &&
            (now - lastPrinted >= 1000 || send.state !== 'transferring')
          ) {
            io.err(`${line}\n`);
            lastPrinted = now;
          }
          lastLine = line;
        }
        if (isTerminal(send.state)) break;
        await sleep(200);
      }
    } finally {
      process.off('SIGINT', onInterrupt);
      if (io.isTty && !json) io.err('\r\u001b[2K');
    }
    print(sendSummary(send), send);
    return send.state === 'completed' ? 0 : 1;
  }
}
