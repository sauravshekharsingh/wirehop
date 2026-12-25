# Architecture of the command-line prototype

This page describes the Node.js command-line prototype. The web client, which is the product,
is described in [web-client.md](web-client.md).

Every peer is both a sender and a receiver. One daemon process per peer hosts everything; the
CLI is a separate short-lived process that talks to it.

```mermaid
flowchart LR
    CLI[CLI command] -->|loopback HTTP + bearer token| CTRL[Control API]
    subgraph Daemon
      CTRL --> OFFERS[OfferManager: consent and state]
      CTRL --> SENDS[SendManager: outgoing transfers]
      CTRL --> REG[PeerRegistry]
      PEER[Peer API] --> OFFERS
      PEER --> RX[receiveFile: temp file, hash, commit]
      DISC[MulticastDiscovery] --> REG
    end
    SENDS -->|HTTP PUT, 100-continue| OTHER[Other peer's Peer API]
    OTHER2[Other peer] -->|offers, uploads| PEER
    DISC <-->|UDP multicast, TTL 1| LAN((LAN))
```

## Packages

| Package             | Responsibility                                               | Depends on                    |
| ------------------- | ------------------------------------------------------------ | ----------------------------- |
| `@wirehop/protocol` | Wire schemas, limits, error codes. Pure data validation.     | zod                           |
| `@wirehop/core`     | Engine: discovery, offers, transfer, daemon, control client. | protocol, zod, Node built-ins |
| `@wirehop/cli`      | Argument parsing and output formatting.                      | core, protocol                |

Dependencies point toward `protocol`. `core` must stay free of Electron so a desktop shell can
reuse it later; an ESLint rule enforces this.

## Two APIs, two trust levels

|                               | Peer API                                            | Control API                                                    |
| ----------------------------- | --------------------------------------------------- | -------------------------------------------------------------- |
| Who calls it                  | Other devices (untrusted)                           | The local user's CLI                                           |
| Bind address                  | `127.0.0.1`, or `0.0.0.0` with `--insecure-dev-lan` | Always `127.0.0.1`, ephemeral port                             |
| Authentication                | Per-offer secret, per-transfer session token        | Bearer token from `daemon.json` (mode 0600), Host header check |
| Can accept or reject an offer | **No. There is no such route.**                     | Yes                                                            |

Keeping consent off the peer-facing server entirely means no bug in peer request handling can
turn into "the sender accepted its own offer".

## Key modules in `packages/core/src`

- `state-machine.ts`: the one table of legal transfer state changes, used by both sides.
- `offers/offer-manager.ts`: receiver-side offer records. The only place a session token is
  created, and only on local acceptance.
- `transfer/receive.ts`: request body to exclusive temp file to verified, no-overwrite commit.
- `transfer/send-manager.ts`: hash, offer, poll, upload, confirm.
- `fs/safe-name.ts`, `fs/commit.ts`: destination naming and atomic no-overwrite commit.
- `discovery/`: datagram validation, the unauthenticated peer registry, the multicast socket.
- `peer-server.ts`, `control-server.ts`: the two HTTP surfaces.
- `daemon.ts`: wiring, lifecycle and the loopback-only default.

## Resource bounds

All in `limits.ts`: pending offers (32 total, 8 per address), offer records (256), concurrent
uploads (4) and sends (4), peer connections (64), registry size (256), JSON bodies (64 KiB),
discovery datagrams (1 KiB, 200 per second), idle connection timeout (60 s). File data is only
ever moved through `stream.pipeline`, so memory use does not depend on file size.

## State on disk

`<home>/identity.json` (installation UUID) and `<home>/daemon.json` (pid, ports, control token;
present only while the daemon runs). Transfer state is in memory only.
