# WireHop

<p align="center">
  <img src="docs/screenshots/hero.png" alt="WireHop: send files straight from device to device" width="100%" />
</p>

Send files directly between a phone and a computer on the same network, from a web page.
There is no account, no upload to a cloud and no application to install: two devices scan
each other's QR code, connect to each other over WebRTC, and the file travels straight from
one to the other.

Try it at <https://wirehop-cyl.pages.dev>. Open the page on both devices.

<p align="center">
  <img src="docs/screenshots/home.png" alt="Start screen" width="19%" />
  <img src="docs/screenshots/show-code.png" alt="Showing a QR code for the other device to scan" width="19%" />
  <img src="docs/screenshots/connected.png" alt="Connected to a paired device" width="19%" />
  <img src="docs/screenshots/offer.png" alt="An incoming file waiting to be accepted" width="19%" />
  <img src="docs/screenshots/received.png" alt="A received and verified file" width="19%" />
</p>
<p align="center">
  <sub>Start &nbsp;·&nbsp; Show a code &nbsp;·&nbsp; Connected and paired &nbsp;·&nbsp; Incoming file &nbsp;·&nbsp; Received</sub>
</p>

## What it does

- **Direct transfer.** File data goes from one device to the other over an encrypted WebRTC
  data channel on the local network. No STUN, TURN or relay server is configured, so file
  data never passes through a server.
- **Connecting by QR code.** One device shows a code, the other scans it and shows a reply,
  and the first scans that. The two codes carry everything the devices need to find each
  other. The same codes can be passed as text where there is no camera.
- **Device identity and pairing.** Each browser holds an ECDSA P-256 key. On every connection
  both devices prove that key over the encrypted link, which exposes anyone sitting in the
  middle. Two people pair their devices once by comparing fingerprints.
- **Consent.** Files are offered only to paired devices, and nothing is stored until the
  receiving person accepts.
- **Verified transfers.** Every file is checked by size and SHA-256 before it is listed as
  received.
- **Several files together.** Up to 64 files can be offered at once and are accepted with one
  answer.
- **Continues after a dropped link.** A transfer that is cut off pauses and carries on from
  the last stored byte once the two devices connect again.
- **Works without a network connection to the host.** After the first visit the page is
  saved on the device and can be installed to the home screen.

How all of this works, with the message formats and limits, is in
[docs/web-client.md](docs/web-client.md).

## Where it has been used

Chrome on Android with Chrome on macOS. Other browsers and iOS have not been confirmed.

Both devices must be on the same network and able to reach each other; guest networks and
some VPN software prevent that.

## Security

- The link is encrypted by the browser (DTLS), and bound to the two devices' identity keys by
  a signed exchange after it opens.
- The page allows scripts, styles and connections only from its own origin and loads nothing
  from other sites.
- The identity check composes standard primitives, but the composition is this project's own
  and **has had no independent security review**. Do not rely on it for sensitive files.

## Run it yourself

Node.js 24 or newer and pnpm 10 (`corepack enable` provides it).

```sh
pnpm install
pnpm web          # development server on http://localhost:5173
```

Open the page in two browser profiles to try it on one computer.

Phones need the page over HTTPS. To host it, build it and upload `apps/web/dist` to any host
of static files with HTTPS that browsers trust:

```sh
pnpm build
```

The host should send the headers listed in `apps/web/public/_headers`. Keep one address for
good: a device's key and its paired devices belong to the address the page was loaded from.

### Optional relay

`pnpm serve` runs a small Node server that serves the page and a relay from one origin. With
a relay, the two setup codes travel through a short-lived room identified by an 8-character
code, and paired devices can connect again without scanning. The relay passes setup codes
only; file data still goes directly between the devices. See "Hosting" in
[docs/web-client.md](docs/web-client.md).

```sh
pnpm build
HOST=0.0.0.0 PORT=8443 WIREHOP_TLS_CERT=cert.pem WIREHOP_TLS_KEY=key.pem pnpm serve
```

## Command-line prototype

The repository also holds an earlier command-line tool that sends files between two
computers over HTTP, with discovery by UDP multicast, explicit accept or reject, streaming
with bounded memory and SHA-256 verification. **It has no encryption and no authentication**
and is for trials on a network you control.

```sh
pnpm build
pnpm cli start --name Alice --home /tmp/wirehop-a --out /tmp/wirehop-a/received --port 0
pnpm cli --help
```

`scripts/demo.sh` runs a complete transfer between two local peers. See
[docs/architecture.md](docs/architecture.md) and [docs/protocol.md](docs/protocol.md).

## Development

```sh
pnpm lint               # ESLint and Prettier
pnpm typecheck
pnpm test               # unit tests
pnpm test:integration   # real command-line peers on loopback
pnpm test:web           # builds the page and drives two browser profiles (needs Chrome)
pnpm build
```

| Path                | Contents                                                        |
| ------------------- | --------------------------------------------------------------- |
| `apps/web`          | The web page                                                    |
| `packages/web-core` | Page logic without page code: setup codes, key check, transfers |
| `apps/relay`        | Optional relay and static server                                |
| `apps/cli`          | Command-line prototype                                          |
| `packages/core`     | Engine of the command-line prototype                            |
| `packages/protocol` | Wire schemas, limits and error codes of the prototype           |
| `tests/integration` | Tests that run real command-line peers                          |

## Licence

[MIT](LICENSE)
