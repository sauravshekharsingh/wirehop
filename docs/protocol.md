# Wire protocol of the command-line prototype, version 1

This describes what the code does today. Schemas live in `packages/protocol/src/schemas.ts` and are the source of truth.

**Transport is plain HTTP/1.1 with no encryption or peer authentication.** The credentials below protect against accidents and
off-path guessing, not against an attacker who can read LAN traffic.

## Discovery (UDP)

IPv4 multicast group `239.255.42.99`, port `53317`, TTL 1. JSON datagrams, at most 1024 bytes.

```json
{ "type": "announce", "version": 1, "deviceId": "<uuid>", "displayName": "Laptop",
  "platform": "darwin", "port": 53318, "capabilities": ["offer", "stream-v1"] }
{ "type": "depart", "version": 1, "deviceId": "<uuid>" }
```

- Announce on start and every 3 s. A peer not heard from for 10 s is dropped. `depart` is sent
  best-effort on shutdown.
- The receiver uses the datagram's source IPv4 address plus `port` as the endpoint.
- A receiver ignores: oversized or malformed datagrams, other versions, its own id, more than
  one update per device per 500 ms, more than 200 datagrams per second, and new peers beyond a
  256-entry cap. A `depart` only counts from the address that announced the peer.
- Discovery is a reachability hint and nothing else. It grants no permission.

## Peer HTTP API

JSON bodies are capped at 64 KiB. Unknown JSON fields are ignored.

| Method and path                       | Auth                                    | Purpose                                         |
| ------------------------------------- | --------------------------------------- | ----------------------------------------------- |
| `GET /v1/device`                      | none                                    | Device id, display name, platform, capabilities |
| `POST /v1/offers`                     | none; `Idempotency-Key` header required | Submit a manifest. `201` new, `200` replay      |
| `GET /v1/offers/:id`                  | `Bearer <offerSecret>`                  | Sender polls its offer's state                  |
| `PUT /v1/transfers/:id/files/:fileId` | `Bearer <sessionToken>`                 | Upload the file body                            |
| `DELETE /v1/transfers/:id`            | `Bearer <offerSecret>` or session token | Cancel                                          |

The transfer id is the offer id. There is no peer-facing route to accept or reject.

### Offer

```json
POST /v1/offers
{ "version": 1,
  "sender": { "deviceId": "<uuid>", "displayName": "Laptop" },
  "manifest": { "files": [ { "fileId": "abc123", "name": "report.pdf", "size": 1048576,
                              "sha256": "<64 lowercase hex>", "mediaType": "application/pdf" } ] } }

201 { "offerId": "<uuid>", "offerSecret": "<credential>", "state": "offered", "expiresAt": 1700000300000 }
```

- Exactly one file per offer. `name` is a display name of at most 255 UTF-8 bytes; it
  must not contain `/`, `\`, control characters, or be `.` or `..`. `fileId` matches
  `[A-Za-z0-9_-]{1,64}`. `size` is 0 to 2^40 bytes. No sender paths are sent.
- Repeating a request with the same `Idempotency-Key` from the same `sender.deviceId` returns the
  original offer in whatever state it is now in. It never resets or advances the state. The same
  key with a different manifest is `409 CONFLICT`.
- An undecided offer expires after 5 minutes.

### Status

```json
200 { "offerId": "<uuid>", "state": "accepted", "expiresAt": 1700000300000,
      "bytesReceived": 0, "sessionToken": "<credential>", "reason": "..." }
```

`sessionToken` is present only while the state is `accepted`. `reason` is a human-readable
explanation for `rejected`, `expired`, `cancelled` and `failed`.

### Upload

```
PUT /v1/transfers/<offerId>/files/<fileId>
Authorization: Bearer <sessionToken>
Content-Length: <exactly the offered size>
Expect: 100-continue            (recommended)
```

The receiver checks, in order and before reading any body: no `Transfer-Encoding`, a valid
`Content-Length`, a well-formed bearer token, upload capacity, offer state `accepted`, token
match, known `fileId`, and `Content-Length` equal to the offered size. With `Expect:
100-continue` a refused upload therefore sends no file bytes at all.

The body is streamed to an exclusively created temporary file in the destination directory.
After the last byte the receiver compares the byte count and SHA-256 with the offer, flushes the
file, and links it to its final name without overwriting (`name (1).ext` on collision).

```json
200 { "offerId": "<uuid>", "state": "completed", "bytes": 1048576, "sha256": "<hex>" }
```

The sender reports success only after this response. A session token is good for one upload
attempt. If that attempt fails, the transfer is `failed` and a new offer is needed.

## States

```mermaid
stateDiagram-v2
    [*] --> offered
    offered --> accepted: local user accepts
    offered --> rejected
    offered --> expired
    offered --> cancelled
    offered --> failed
    accepted --> transferring: authorised upload begins
    accepted --> cancelled
    accepted --> expired: upload did not start within 5 min
    accepted --> failed
    transferring --> verifying: all bytes received
    transferring --> failed
    transferring --> cancelled
    verifying --> completed: size and hash match, file committed
    verifying --> failed: mismatch or commit error
```

`completed`, `rejected`, `expired`, `cancelled` and `failed` are terminal. The sender also has
a local `preparing` state while it hashes the source. `paused` is reserved.

## Errors

```json
{ "error": { "code": "NOT_ACCEPTED", "message": "offer has not been accepted" } }
```

| Code                                     | HTTP | Retry same request? | Meaning                                                  |
| ---------------------------------------- | ---- | ------------------- | -------------------------------------------------------- |
| `INVALID_REQUEST`                        | 400  | no                  | Malformed body, header, name or id                       |
| `VERSION_UNSUPPORTED`                    | 400  | no                  | `version` is not 1                                       |
| `SIZE_MISMATCH`                          | 400  | no                  | Declared or received length differs from the offer       |
| `UNAUTHORIZED`                           | 401  | no                  | Missing, malformed or wrong credential                   |
| `NOT_FOUND`                              | 404  | no                  | Unknown route, offer or file id                          |
| `METHOD_NOT_ALLOWED`                     | 405  | no                  |                                                          |
| `TIMEOUT`                                | 408  | yes                 | Request body arrived too slowly                          |
| `CONFLICT`                               | 409  | no                  | Already transferring or finished; idempotency key reused |
| `NOT_ACCEPTED`                           | 409  | no                  | Upload attempted before acceptance                       |
| `REJECTED` / `CANCELLED`                 | 409  | no                  | Terminal; make a new offer                               |
| `SOURCE_CHANGED`                         | 409  | no                  | Sender-side: file changed after it was offered           |
| `EXPIRED`                                | 410  | no                  | Offer or session expired                                 |
| `LENGTH_REQUIRED`                        | 411  | no                  | Upload without an exact `Content-Length`                 |
| `PAYLOAD_TOO_LARGE`                      | 413  | no                  | JSON body over 64 KiB                                    |
| `HASH_MISMATCH`                          | 422  | no                  | Content does not match the offered SHA-256               |
| `INTERNAL`                               | 500  | no                  | Receiver failed; no details are disclosed                |
| `BAD_PEER_RESPONSE` / `PEER_UNREACHABLE` | 502  | no / yes            | Reported locally by the sender                           |
| `BUSY`                                   | 503  | yes                 | Too many pending offers or uploads                       |
| `DISK_FULL`                              | 507  | no                  |                                                          |

When a request is refused before its body was read, the receiver answers, discards at most
1 MiB of the unread body, and closes the connection.

## Local control API

Not part of the peer protocol. `http://127.0.0.1:<port>/control/...`, bearer token from
`<home>/daemon.json`. Routes: `status`, `peers`, `offers`, `offers/:id/{accept,reject,cancel}`,
`sends`, `sends/:id`, `sends/:id/cancel`, `shutdown`. See `control-server.ts`.
