# Web client

The web client is the product. Two browsers exchange two setup codes, as QR codes or through
an optional relay, connect directly, check each other's key, pair, and send files, singly or
several together, continuing after a dropped link.

## Parts

| Path                | Responsibility                                                               | Depends on             |
| ------------------- | ---------------------------------------------------------------------------- | ---------------------- |
| `packages/web-core` | Pure logic with no page code: setup packet, device id, base32. Unit-tested.  | Web platform only      |
| `apps/web`          | The page: identity storage, connection, QR drawing and scanning, the screen. | web-core, QR libraries |
| `apps/relay`        | The relay: rooms that pass setup codes between two devices. One file.        | Node.js only           |

`web-core` uses only APIs that exist both in browsers and in Node.js 24 (WebCrypto, `btoa`),
which is why its tests run under Vitest without a browser.

## Connecting

Two setup codes always change hands: the first from the device that creates the connection, the
reply from the other. What differs is the carrier. The connection code is the same for both.

### Through the relay (where there is one)

```mermaid
sequenceDiagram
    actor UA as User at first device
    participant A as First device
    participant R as Relay
    participant B as Second device
    actor UB as User at second device
    UA->>A: Start a connection
    A->>R: open a room
    R-->>A: room code
    A-->>UA: room code as QR code and as text
    UB->>B: scan the QR code, or type the code and Join
    B->>R: join the room
    B->>B: create offer, gather addresses
    B->>R: code 1
    R-->>A: code 1
    A->>A: validate, create answer, gather addresses
    A->>R: code 2
    R-->>B: code 2
    A->>B: direct WebRTC connection on the LAN
    A->>R: end the room
```

- The QR code holds the page's address ending in `#j=` and the room code, so a phone's own
  camera application can open the page and join in one step. The page removes the code from
  the address once read.
- The device that joins sends the first setup code, so the device that opened the room needs
  no notice that someone joined.
- Each setup code is complete: all addresses are gathered before it is sent, as with QR codes.
  Addresses are not sent one by one as they are found. If a browser takes seconds to list its
  addresses, the exchange is slower by as much; the event log in the details panel shows the
  timing.
- **Two tries, one silent side each.** Some devices can answer on the local network but
  cannot be the first to speak: packets they send first never arrive, and a path tried that
  way stays dead. So on the first try the
  device that opened the room is given no addresses for the other one. It sends nothing until
  contacted and then answers on the path the contact came in by. If no link is up after 5
  seconds, both devices start a fresh exchange with the roles swapped: the one that joined
  stays silent. A fresh exchange uses new ports, so a path spoiled by the first try is not
  reused. One of the two tries works if at least one device can speak first.
- The room is ended as soon as the link is up or the attempt is over.

### The relay

`apps/relay/src/relay.ts`. It is served at the page's own origin, under `/relay/`, by the
server described under "Hosting" and by the development server.

| Request                                | Result                                               |
| -------------------------------------- | ---------------------------------------------------- |
| `POST /relay/rooms`                    | `201 { code, token }`: a room and its opener         |
| `POST /relay/rooms/CODE/join`          | `200 { token }`: the second and last member          |
| `POST /relay/rooms/NAME/meet`          | `200 { role, token }`: see "Meeting a paired device" |
| `POST /relay/rooms/CODE/messages`      | `204`: the body, as text, queued for the other       |
| `GET /relay/rooms/CODE/messages?after` | `200 { messages, next }`, held up to 20 s if empty   |
| `DELETE /relay/rooms/CODE`             | `204`: the room is over for both                     |
| `GET /relay/status`                    | `200 { service: "wirehop-relay", version: 1 }`       |

All but the first three and the last need `Authorization: Bearer TOKEN`.

**The relay is optional.** When the page starts, and when the network comes back,
it asks for `/relay/status`. Only that exact answer counts as a relay; a host of plain files
answers with an error or with the page itself. Without a relay the section "With the
connection service" and the "Connect" buttons beside paired devices are hidden, and a dropped
link is not picked up by itself.

Errors are `{ "error": code }` with
`bad-request` 400, `unauthorized` 401, `forbidden` 403, `not-found` 404, `full` or `no-peer` 409, `too-large`
413, `too-many` or `rate-limited` 429, `busy` 503.

- A room code is 8 characters from `0-9 A-Z` without `I L O U` (40 bits), shown as `ABCD-EFGH`.
  Typed codes are read in any case, and `O`, `I`, `L` as `0`, `1`, `1`.
- The relay never reads a message. It checks length and count only.
- A member's token is 32 random bytes, compared in constant time. A member receives only what
  the other member sent.
- Nothing is logged and nothing outlives a room.
- Limits are counted per address. An IPv6 /64 counts as one address, and an IPv4 address
  written in IPv6 form as that IPv4 address. One address may have 8 rooms open at once.
- A request that a browser marks as coming from another site (`Sec-Fetch-Site`) is refused
  with `forbidden`, so only the page served with the relay can use it from a browser.

What the relay can observe: the network address each request comes from, the local addresses
and connection fingerprints inside the setup codes, and the time. It never sees identity keys,
device names or anything about files; those travel on the direct link after the key check. It
cannot put itself between the devices unnoticed, for the reason given under "The key check on
every connection": a relay in the middle is exactly what the test `a relay in the middle that passes the key
check along is detected by both devices` in `pairing.spec.ts` stands in for.

### Meeting a paired device

Two devices that have paired connect again without a code. Each has a "Connect" button next
to the other's name.

- Both ask the relay for the same **meeting**: a room named by the base32 SHA-256 of
  `wirehop-meeting-v1`, a newline, and the two device ids in sorted order, newline-separated.
  `POST /relay/rooms/NAME/meet` returns `{ role, token }`. The first to ask is the host and
  waits; the second is the guest and sends the first setup code. From there the exchange is
  the one above, including the two tries.
- The name is **not a secret and not a credential**. Device ids are shown to every device
  that connects, so others can compute it. The page therefore remembers which device it asked
  for and, once the key check has passed, closes the link unless the proven device id is that
  one. Nothing is accepted from the link before that.
- When a link to a paired device drops, the page goes to the meeting by itself and waits.
  This happens only for the reason "dropped", so two devices that cannot reach each other do
  not retry in a loop.
- A guest that gets no answer ends the meeting, so a host that vanished does not block the
  next attempt.

### Without the relay: two codes, two attempts each

The main path, offered first on the page: "Show my code" and "Scan a code". The same codes
can travel as text, under "No camera? Use text instead".

Each code holds **two attempts** at the link, made with one certificate:

- On attempt 1 the second device is given no addresses, so it stays silent until the first
  device contacts it.
- On attempt 2 the second device starts probing as soon as it has made its reply.

Which attempt connects depends on the devices: between an Android phone and a computer,
attempt 1 connected when the phone showed the first code and attempt 2 when the computer did.
With both in one exchange nobody has to know which device should go first.

- The first device uses the attempt whose channel opens first, closes the other, and sends
  its hello on the one it chose. The second device does not choose: it uses the attempt on
  which the first device's hello arrives. Otherwise, where both attempts open, each device
  could keep a different one.
- An attempt that fails while the other is still alive is dropped quietly. The connection
  fails only when the last one does.
- The second device, once any attempt's channel is open, gives the first device 10 seconds to
  speak, as it gives 10 seconds for the key check.
- The key check is unchanged and runs on the attempt in use. Both attempts have the same
  certificate, so the fingerprints it signs are the same whichever is used.
- A code with one attempt is refused on this path, with a message to reload the page on both
  devices. A code with two is refused on the relay path.

```mermaid
sequenceDiagram
    actor UA as User at first device
    participant A as First device
    participant B as Second device
    actor UB as User at second device
    UA->>A: Show my code
    A->>A: ask for the camera, create two offers, gather addresses
    A-->>UA: QR code 1 (both offers)
    UB->>B: Scan a code
    A-->>B: code 1, by camera or pasted text
    B->>B: validate, create two answers, gather addresses
    B-->>UB: QR code 2 (both replies)
    UA->>A: Scan a code
    B-->>A: code 2, by camera or pasted text
    A->>B: direct WebRTC connection on the LAN, on whichever attempt opens first
```

No server takes part in this exchange.

With either carrier, no STUN or TURN server is configured, so the connection can only use
addresses on the local network, and file data never passes through a server.

## The setup packet

A setup packet is compact JSON, at most 1024 characters, typically about 240:

| Field | Meaning                                                   |
| ----- | --------------------------------------------------------- |
| `v`   | Packet version, currently `1`                             |
| `t`   | `o` for the first code, `a` for the reply                 |
| `u`   | ICE username fragment                                     |
| `p`   | ICE password                                              |
| `f`   | SHA-256 fingerprint of the connection certificate, base64 |
| `s`   | DTLS role: 0 `actpass`, 1 `active`, 2 `passive`           |
| `m`   | Media id                                                  |
| `c`   | Up to six `[address, port]` pairs, most reachable first   |

A code that is scanned or pasted holds two attempts (version `2`). `f`, `s` and `m` are
written once and `a` replaces `u`, `p` and `c`:

| Field | Meaning                                                             |
| ----- | ------------------------------------------------------------------- |
| `v`   | `2`                                                                 |
| `a`   | Exactly two entries `[u, p, c]`, attempt 1 then attempt 2, as above |

It has the same 1024-character limit, which holds with six long addresses on both attempts.
With three addresses on each attempt a code is under 400 characters.

The receiving side never passes the other device's text to the browser. It validates every
field against a strict pattern and builds a fixed fifteen-line session description from them,
so packet content cannot add or alter a line.

Addresses are ordered so that private LAN addresses come first and tunnel-style addresses last,
and only UDP host addresses are kept.

**A setup packet proves nothing about who sent it.** It is a carrier. Identity is established
after connecting, by the key check described below.

## Identity

Each browser generates one ECDSA P-256 key pair on first use and stores it in IndexedDB with
the private key marked non-extractable. The device id is the base32 SHA-256 of the public key,
shown as thirteen groups of four. It is also the fingerprint people compare when pairing.

## Camera permission and addresses

The page opens the camera once per connection attempt, before it creates a code (first or
reply, scanned or pasted), and keeps it open until the attempt ends: connected, failed or
started again. The same camera session is used for the second scan. Browsers on computers hide the device's real addresses
from a page that may not use the camera or microphone:

- Chrome reveals a single address, and on a machine with a tunnel interface that address can
  be unreachable from the LAN. Having the permission is enough to get all addresses.
- Firefox replaces every address with a private `.local` name, which Chrome on Android cannot
  look up, so the phone has nothing to connect to.

On Android the camera has no effect on whether a connection succeeds.

The cost is that the camera indicator stays on while a code is showing.

If the camera is refused or missing, the page continues with what the browser gives it.

## Failure messages

| Situation                                   | What the user is told                                        |
| ------------------------------------------- | ------------------------------------------------------------ |
| The browser lists no address                | Local network access is blocked; where to allow it on a Mac  |
| Codes exchanged, no link within 20 seconds  | Same network? Guest network? Slow second scan? VPN software? |
| Link dropped after connecting               | Screen lock or background tab; start again                   |
| Text is not a valid setup packet            | The specific field that failed                               |
| The relay does not answer                   | Check the device is online; how to connect without it        |
| No room has the typed code                  | Check it or get a new one; a code works once, for 10 minutes |
| The room already has two devices            | Get a new code on the other device                           |
| Too many attempts, or the relay is full     | Wait and try again                                           |
| The other device ended the room             | Start again on both                                          |
| A different device answered a meeting       | The link was closed; try again or use a code                 |
| Joined, sent a code, no reply in 20 seconds | The other device did not answer; is its page still in front? |
| Reply code on a device that has not started | Which step comes first                                       |
| First code scanned while showing a reply    | Start again on both devices                                  |
| Key check failed or not done in 10 seconds  | The other device could not prove who it is; link closed      |
| Unknown message from a verified device      | Versions differ; reload both; link closed                    |
| Offer refused, cancelled, expired or failed | The reason, next to the file name, on both devices           |

If both devices show a first code and one scans the other's, it drops its own code and shows a
reply. Nobody can have used the dropped code, because the other device was still showing its own.

The page has a "Connection details" panel for troubleshooting. It lists each side's addresses,
the connection states and the address pairs the browser tried. It never shows the ICE
password, keys or anything received from the other device.

## The key check on every connection

A link counts as connected only after the other device has proved that its identity key is at
the far end of this very connection. Until then the page shows "Checking the other device" and
uses nothing it receives.

```mermaid
sequenceDiagram
    participant A as First device
    participant B as Second device
    Note over A,B: data channel opens (encrypted by the browser, per-connection certificates)
    A->>B: hello: A's public key, signature over (A's certificate fingerprint, B's)
    B->>A: hello: B's public key, signature over (B's certificate fingerprint, A's)
    Note over A: verifies B's signature against the fingerprints A's browser enforces
    Note over B: verifies A's signature the same way
    A->>B: trust: whether A has B in its paired list
    B->>A: trust: whether B has A in its paired list
```

- The hello is `{"v":1,"t":"hello","k":<public key, base64>,"s":<signature, base64>}`. The key
  must be a 91-byte P-256 SubjectPublicKeyInfo and the signature 64 bytes.
- The signed bytes are the label `wirehop-link-auth-v1`, a zero byte, the signer's certificate
  fingerprint (32 bytes) and the verifier's (32 bytes). Each fingerprint is read from the
  session description the browser itself uses for the encrypted link.
- Someone between the devices holds a different certificate towards each, so the fingerprints
  the two devices sign differ from the ones the other expects. Passing the hellos along
  unchanged fails on both sides; a browser test does exactly this.
- A device's own hello sent back to it is refused, as is a second hello.
- The other device has 10 seconds to pass. On any failure the link is closed at once.

This composes standard primitives (WebCrypto ECDSA P-256 with SHA-256, the browser's DTLS), but
the composition is ours. **It has not had an independent security review.**

## Pairing

Pairing is the user's decision that a fingerprint belongs to a device they mean to trust.

1. After the key check, each page shows the other device's fingerprint under "Other device".
2. The user compares it with the "This device" fingerprint on the other screen, all 13 groups.
3. If they match, the user may type a name and taps "The fingerprints match: pair".
4. The same is done on the other device. Each device decides for itself.

- A trust record holds the device id, the name the local user typed (cleaned of control
  characters, at most 40 characters) and the time. Nothing in it comes from the other device
  except the id it proved. Records live in IndexedDB and are validated when read; one that does
  not validate is ignored.
- At most 64 devices are kept.
- The `trust` message, `{"v":1,"t":"trust","p":true|false}`, tells the other device whether it
  is in the sender's list, so each screen can say whether the other side has confirmed. It
  grants nothing. Authorisation uses only the receiving device's own list.
- On a later connection a paired device is recognised by its key and named; nothing is asked.
- A device whose browser data was cleared has a new key and appears as an unknown device.

**Unpair** deletes the record and tells the other device if it is connected. The link itself
stays up, so the other screen can show the change; an unpaired device has no more rights than a
stranger. The other device keeps its own record until its user removes it. Unpairing a
connected device also cancels any offer or transfer with it, in both directions.

## Offers, consent and transfer

One file at a time travels in each direction; several can be offered together and then go
one after another (see "Several files together"). Text messages control the transfer; file bytes travel as
binary messages on the same ordered channel.

```mermaid
sequenceDiagram
    participant S as Sender
    participant R as Receiver
    actor U as User at receiver
    S->>R: offer (id, name, size)
    Note over R: not paired here, busy, or too large: reject at once, user not asked
    R->>U: "wants to send name (size)"
    U->>R: Accept
    Note over R: opens storage
    R->>S: accept
    loop at most 4 MiB ahead of the last ack
        S->>R: 64 KiB of file bytes
        R->>S: ack (bytes stored), every 256 KiB
    end
    S->>R: done (SHA-256 of what was sent)
    Note over R: size and hash must match, then the file is finalised
    R->>S: received
```

| Message    | Fields             | Meaning                                                                              |
| ---------- | ------------------ | ------------------------------------------------------------------------------------ |
| `offer`    | `i`, `n`, `z`      | Sender proposes a file: transfer id, name, size in bytes                             |
|            | `g`, `c`, `y`, `k` | Only in a batch: batch id, number of files, total bytes, this file's position from 0 |
| `accept`   | `i`                | Receiver's user said yes and storage is open                                         |
| `reject`   | `i`, `r`           | No transfer: `declined`, `not-paired`, `busy`,                                       |
|            |                    | `too-large`, `storage`, `expired`                                                    |
| `cancel`   | `i`                | Either side withdraws the offer or stops the transfer                                |
| `ack`      | `i`, `b`           | Receiver has stored `b` bytes                                                        |
| `resume`   | `i`, `b`           | Receiver, on a new link: has stored `b` bytes; continue from there                   |
| `done`     | `i`, `h`           | Sender has sent everything; `h` is the SHA-256, base64                               |
| `received` | `i`                | Receiver verified size and hash and kept the file                                    |
| `fail`     | `i`, `r`           | Receiver discarded it: `hash-mismatch`, `size-mismatch`,                             |
|            |                    | `storage`                                                                            |

All carry `"v":1` and `"t":<type>`. The transfer id is 16 random bytes in URL-safe base64.

- **Authorisation.** A device considers an offer only from a device in its own paired list,
  and offers only to one. The check is repeated when the user accepts. The other device's
  `trust` message plays no part.
- **Consent.** Storage is not opened and no file bytes are accepted before the local user
  taps Accept. File bytes that arrive with no accepted transfer are dropped.
- **Names.** The offered name is reduced to one safe file name before it is shown or used:
  no path, no control or direction-override characters, no reserved Windows names, no leading
  dot. On disk the file is named after the transfer id, never after the offered name.
- **Flow control.** The sender reads the file piece by piece, keeps at most 4 MiB
  unacknowledged, and also waits for the browser's send buffer to drain. The receiver
  acknowledges only bytes it has stored, and closes the link if more than 6 MiB is waiting.
- **Verification.** The receiver hashes the bytes as they arrive (SHA-256 from
  `@noble/hashes`, because WebCrypto cannot hash incrementally). A file is listed under
  "Received files" only if both size and hash match. The link is already encrypted and bound
  to the paired key, so the hash guards against damage and bugs, not against the peer.
- **Storage.** The browser's private file system for the site, written as a stream. Where
  that is missing, memory. The largest acceptable file is the smaller of 4 GiB and the free
  quota less 64 MiB on disk, or what is left of 256 MiB in memory. Larger offers are refused
  without asking.
- **Failure and cleanup.** Decline, cancel, expiry (2 minutes unanswered), unpairing, a wrong
  size or hash, or a storage error all end the transfer and delete the partial file. A dropped
  link pauses it instead; see "When the link drops part way". Leftovers from an earlier page
  load are deleted at start.
- **Saving.** A received file stays inside the page until the user taps Save, which hands it
  to the browser's normal download. Reloading or closing the page discards unsaved files.

The engine (`packages/web-core/src/transfer.ts`) has no browser dependencies; the link,
storage and timers are passed in, and its tests run two engines against each other in memory.

### Several files together

A user may choose up to 64 files at once. They are a **batch**.

- The files still travel one at a time, each with its own `offer`, id, acknowledgements,
  hash check and `received`. Every offer of the batch also carries the batch id `g`, the
  number of files `c`, the total size `y`, and its own position `k`. All four or none.
- **The receiving user is asked once**, on the first file, and is shown the number of files,
  the total size, and the first file's name. Accepting records exactly that: id, count, total.
- A later offer is taken without asking only if it names the same id, count and total, the
  count has not been reached, and its size fits in what is left of the total. Otherwise it is
  an ordinary offer and the user is asked. The device must also still be paired, and the file
  must fit in storage, as for any offer.
- The names of the later files are not known when the user answers. They are made safe like
  any other name and appear as each file arrives. What the user agrees to is a number of
  files and a size from a device they paired with, not a list of names.
- The whole batch must fit in what a single file may occupy on the receiver (see Limits),
  because received files stay in the page's storage until saved. A batch that does not is
  refused without asking.
- Whatever stops one file, a decline, cancel, failure, unpairing or time limit, ends the
  batch on both sides. The sender offers no more of it, and the receiver forgets what was
  agreed, so anything further has to be asked about again. Files that had already arrived
  and been checked are kept.
- A dropped link pauses the file in hand as below; the rest of the batch follows once it
  continues. If the link drops in the instant between two files, the batch ends there.

### When the link drops part way

A dropped link **pauses** a transfer that is under way instead of ending it.

- Both sides keep what they have, in memory, for up to 10 minutes: the sender its source, the
  receiver its partial file and the running SHA-256 of what it has stored. An offer nobody had
  answered ends, because nobody can answer it.
- A paused transfer continues only with the **same device**: one that proves the same key on
  a new link, and is still paired on both sides. A link to any other device ends it. Paired
  devices look for each other again by themselves (see "Meeting a paired device").
- The receiver asks: `resume` with the number of bytes it has safely stored. The sender
  refuses a number larger than what it sent, which closes the link. Otherwise it reads its
  source again from the start, hashing but not sending the part the receiver has, and sends
  the rest under the same window. So the final hash still covers the whole file on both
  sides, and a source that changed during the pause is caught as a hash mismatch.
- If the sender no longer has the transfer it answers `cancel`. If a paused sender is not
  asked to continue within 15 seconds of the link returning, it gives up.
- If only the final confirmation was lost, the receiver repeats `received` on the new link.
- Giving up, by time limit, cancel, unpairing or "Start again", deletes the partial file.

Limits of this: nothing survives a reload or a closed tab on either device, since the sender
would have to be given the file again and the receiver's running hash is in memory only. The
sender re-reads everything the receiver already has, which takes time on a large file.

## A page that stays on the device

After the first visit the page opens with no network.

- `sw.js` is a service worker written at build time (`apps/web/build/service-worker.ts`) with
  the list of that build's files and a cache name made from their contents.
- It answers only for the files in its list, at the page's own origin. Requests to the relay
  and everything else go to the network untouched. It saves no source maps and not itself.
- A new build is a new worker. The browser installs it beside the old one and switches only
  when no tab of the old version is open, so a page never changes version during a transfer.
  "This device" says when a newer version is waiting.
- If any file cannot be fetched, the new version is not installed and the old one stays.
- `manifest.webmanifest` and the icons let a browser offer to install the page. Nothing in
  the page asks for it.
- A browser saves a page only over HTTPS with a certificate it trusts. With a self-made
  certificate, as in trials on a development machine, the page says it was not saved.

What a saved page means for security: a version that was saved stays until the device
fetches a newer one, so a bad version served once outlives the moment it was served.

## Hosting

There are two ways.

- **As plain files**, with no relay: upload `apps/web/dist` to any static host with HTTPS
  that browsers trust. The host should send the headers listed in `apps/web/public/_headers`
  (Cloudflare Pages reads that file as it is) and keep one address for good: a device's key
  and its paired devices belong to the address the page was loaded from.
- **With the relay**, on a machine that runs Node: the rest of this section.

`pnpm build`, then `pnpm serve` (`apps/relay/src/server.ts`, started by `main.ts`). One Node
process serves the built page and the relay from one origin. The browser tests run against
this server.

What a host must provide:

- **One long-running instance.** Rooms live in the process's memory. Two instances, or one
  that is started per request, would put the two devices in different rooms. A restart ends
  the rooms that are open; the devices show a failure and the user starts again.
- **HTTPS in front**, or a certificate given to the server. Browsers give a page its device
  key only over HTTPS.
- **Requests held for 20 seconds** must not be cut off by the proxy.

| Setting                    | Default         | Meaning                                                |
| -------------------------- | --------------- | ------------------------------------------------------ |
| `HOST`                     | `127.0.0.1`     | Address to listen on                                   |
| `PORT`                     | `8080`          | Port; `0` picks a free one                             |
| `WIREHOP_WEB_ROOT`         | `apps/web/dist` | The built page                                         |
| `WIREHOP_TRUSTED_PROXIES`  | `0`             | Proxies in front that append to `X-Forwarded-For`, 0–8 |
| `WIREHOP_TLS_CERT`, `_KEY` | unset           | Certificate and key files, to serve HTTPS directly     |

Malformed settings stop the server at startup with a message and exit code 2.

**`WIREHOP_TRUSTED_PROXIES` must match the host.** The relay limits requests per address.
Behind a proxy every request arrives from the proxy's address, so with `0` all users share one
allowance of 20 rooms a minute. With `1`, the address is the last entry of `X-Forwarded-For`,
the one the proxy wrote; earlier entries are the client's own claim and are ignored. Set too
high, a client could write its own address and escape the limits. When the header is missing
or not an address, the socket's address is used.

What the server does:

- The page's files are read into memory once at startup, at most 256 files and 16 MiB. A
  request is looked up in that table and never used as a path on disk.
- Only `GET` and `HEAD` outside `/relay/`. `/healthz` answers `ok`.
- `index.html` is checked again on each visit (`no-cache`, with an `ETag`); files under
  `/assets/` carry a hash in their name and are cached for good.
- `sw.js` and the other files outside `/assets/` are checked again on each visit too.
  `_headers`, the settings file for a host of plain files, is not served.
- Every answer carries the content security policy as a header, adding
  `frame-ancestors 'none'` to the policy built into the page, with `nosniff`, no referrer,
  same-origin opener and resource policies, a permissions policy allowing only the camera,
  and `Strict-Transport-Security` for one year.
- Request headers are at most 8 KiB and must arrive within 10 seconds, a whole request within
  15 seconds; at most 2048 connections.
- It logs one line at startup and nothing about requests.
- On `SIGINT` or `SIGTERM` it ends all rooms and stops.

Not done: compression (left to the host's proxy), a container file, and any limit per
address on plain page requests.

## Security properties

- The built page carries a content security policy that allows scripts, styles and connections
  only from its own origin, and no inline script.
- Nothing is accepted from a device before it passes the key check.
- After it, text messages are at most 1024 characters and binary messages at most 256 KiB,
  handled strictly in order. At most 16 text messages and 6 MiB of file bytes may be waiting.
  A peer that exceeds a limit or sends an unknown message is disconnected.
- Offers are considered only from paired devices, and each file needs explicit acceptance.
- Nothing from the other device chooses a path or a name on disk.
- The key check, the relay and the server have had no independent security review.

## Limits

| Limit                                       | Value                                      |
| ------------------------------------------- | ------------------------------------------ |
| Setup packet length                         | 1024                                       |
| Addresses per packet                        | 6                                          |
| Wait for address gathering                  | 8 s                                        |
| Wait for the link                           | 20 s                                       |
| Wait for the key check                      | 10 s                                       |
| Peer message length                         | 1024                                       |
| Text messages waiting                       | 16                                         |
| File bytes waiting                          | 6 MiB                                      |
| Binary message size accepted                | 256 KiB                                    |
| File bytes per message sent                 | 64 KiB                                     |
| Sender window                               | 4 MiB                                      |
| Unanswered offer                            | 120 s                                      |
| Files offered together                      | 64                                         |
| Batch total size                            | what a single file may be, on the receiver |
| Paused transfer kept without a link         | 10 minutes                                 |
| Paused sender waits to be asked to continue | 15 s after the link is back                |
| File size, disk storage                     | 4 GiB or free quota less 64 MiB            |
| File size, memory storage                   | 256 MiB in total                           |
| Paired devices                              | 64                                         |
| Device name length                          | 40                                         |
| QR frame width when decoding                | 960 px                                     |
| Relay: rooms                                | 256                                        |
| Relay: room lifetime                        | 10 minutes from opening                    |
| Relay: members per room                     | 2                                          |
| Relay: message length                       | 2048 characters                            |
| Relay: messages per member                  | 8                                          |
| Relay: request body                         | 8 KiB                                      |
| Relay: wait for messages                    | 20 s per request                           |
| Relay: rooms opened                         | 20 per minute per address                  |
| Relay: join attempts                        | 30 per minute per address                  |
| Relay: meetings asked for                   | 30 per minute per address                  |
| Relay: rooms open at once                   | 8 per address                              |
| Relay: addresses tracked                    | 4096                                       |
| Server: page files                          | 256 files, 16 MiB                          |
| Server: request headers                     | 8 KiB, within 10 s                         |
| Server: whole request                       | within 15 s                                |
| Server: connections                         | 2048                                       |
| Page: wait for a relay reply                | 10 s; 35 s when waiting                    |
| Page: wait for the answer                   | 20 s after joining                         |
| Page: first try                             | 5 s, then the second try                   |
