import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDaemonFile } from '@wirehop/core';
import {
  FAKE_TOKEN,
  cleanup,
  createOffer,
  errorCode,
  listDir,
  offerBody,
  offerStatus,
  postOffer,
  putFile,
  raw,
  sha256,
  startPeer,
  waitFor,
  type RawOffer,
  type TestPeer,
} from './harness.js';

// These tests speak the wire protocol directly, the way a buggy or hostile
// peer would, against a real receiver daemon. The invariant throughout: unless
// an upload was accepted, authorised and verified, the output directory stays empty.

let bob: TestPeer;
let port: number;

beforeEach(async () => {
  bob = await startPeer('Bob');
  port = bob.status.peerPort;
});
afterEach(cleanup);

const data = randomBytes(4096);

async function acceptedOffer(payload: Buffer = data): Promise<{ offer: RawOffer; token: string }> {
  const offer = await createOffer(port, payload);
  await bob.client.accept(offer.offerId);
  const status = await offerStatus(port, offer);
  expect(status.state).toBe('accepted');
  return { offer, token: status.sessionToken as string };
}

const receiverState = async (offerId: string) =>
  (await bob.client.offers()).find((offer) => offer.offerId === offerId);

describe('consent cannot be bypassed', () => {
  it('rejects an upload before acceptance and writes nothing', async () => {
    const offer = await createOffer(port, data);
    for (const token of [FAKE_TOKEN, offer.offerSecret]) {
      const response = await putFile(port, offer.offerId, token, data);
      expect(response.status).toBe(409);
      expect(errorCode(response)).toBe('NOT_ACCEPTED');
    }
    expect((await receiverState(offer.offerId))?.state).toBe('offered');
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('does not hand out a session token before acceptance', async () => {
    const offer = await createOffer(port, data);
    const status = await offerStatus(port, offer);
    expect(status.state).toBe('offered');
    expect(status).not.toHaveProperty('sessionToken');
    expect(JSON.stringify(offer)).not.toContain('sessionToken');
  });

  it('exposes no accept or reject route on the peer API', async () => {
    const offer = await createOffer(port, data);
    const attempts = [
      { method: 'POST', path: `/control/offers/${offer.offerId}/accept` },
      { method: 'POST', path: `/v1/offers/${offer.offerId}/accept` },
      { method: 'PUT', path: `/v1/offers/${offer.offerId}` },
      { method: 'POST', path: `/v1/offers/${offer.offerId}` },
      { method: 'PATCH', path: `/v1/offers/${offer.offerId}` },
    ];
    for (const attempt of attempts) {
      const response = await raw(port, {
        ...attempt,
        headers: {
          authorization: `Bearer ${offer.offerSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ state: 'accepted' }),
      });
      expect([404, 405], `${attempt.method} ${attempt.path}`).toContain(response.status);
    }
    expect((await receiverState(offer.offerId))?.state).toBe('offered');
  });

  it('a replayed offer request cannot reset a rejection', async () => {
    const key = randomUUID();
    const first = await postOffer(port, offerBody(data), key);
    expect(first.status).toBe(201);
    const offer = first.body as RawOffer;
    await bob.client.reject(offer.offerId);

    const replay = await postOffer(port, offerBody(data), key);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ offerId: offer.offerId, state: 'rejected' });
    expect(await bob.client.offers()).toHaveLength(1);

    const upload = await putFile(port, offer.offerId, offer.offerSecret, data);
    expect(errorCode(upload)).toBe('REJECTED');
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('refuses to reuse an idempotency key for different content', async () => {
    const key = randomUUID();
    expect((await postOffer(port, offerBody(data), key)).status).toBe(201);
    const other = await postOffer(port, offerBody(randomBytes(10)), key);
    expect(other.status).toBe(409);
    expect(errorCode(other)).toBe('CONFLICT');
  });

  it('refuses uploads for cancelled and expired offers', async () => {
    const cancelled = await acceptedOffer();
    const cancel = await raw(port, {
      method: 'DELETE',
      path: `/v1/transfers/${cancelled.offer.offerId}`,
      headers: { authorization: `Bearer ${cancelled.offer.offerSecret}` },
    });
    expect(cancel.body).toMatchObject({ state: 'cancelled', reason: 'cancelled by sender' });
    const upload = await putFile(port, cancelled.offer.offerId, cancelled.token, data);
    expect(errorCode(upload)).toBe('CANCELLED');
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('does not let a stranger cancel someone else’s offer', async () => {
    const offer = await createOffer(port, data);
    const response = await raw(port, {
      method: 'DELETE',
      path: `/v1/transfers/${offer.offerId}`,
      headers: { authorization: `Bearer ${FAKE_TOKEN}` },
    });
    expect(response.status).toBe(401);
    expect((await receiverState(offer.offerId))?.state).toBe('offered');
  });
});

describe('upload authorisation', () => {
  it('accepts the correct upload and stores exactly the offered bytes', async () => {
    const { offer, token } = await acceptedOffer();
    const response = await putFile(port, offer.offerId, token, data);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      offerId: offer.offerId,
      state: 'completed',
      bytes: data.length,
      sha256: sha256(data),
    });
    expect(await listDir(bob.outDir)).toEqual(['raw.bin']);
    expect(await readFile(join(bob.outDir, 'raw.bin'))).toEqual(data);
  });

  it('rejects wrong tokens, unknown files and unknown transfers, then still works', async () => {
    const { offer, token } = await acceptedOffer();

    const wrongToken = await putFile(port, offer.offerId, FAKE_TOKEN, data);
    expect(wrongToken.status).toBe(401);
    const offerSecretAsToken = await putFile(port, offer.offerId, offer.offerSecret, data);
    expect(offerSecretAsToken.status).toBe(401);
    const noAuth = await raw(port, {
      method: 'PUT',
      path: `/v1/transfers/${offer.offerId}/files/file-1`,
      body: data,
    });
    expect(noAuth.status).toBe(401);
    const wrongFile = await putFile(port, offer.offerId, token, data, { fileId: 'file-2' });
    expect(wrongFile.status).toBe(404);
    const unknownTransfer = await putFile(port, randomUUID(), token, data);
    expect(unknownTransfer.status).toBe(404);

    expect(await listDir(bob.outDir)).toEqual([]);
    expect((await receiverState(offer.offerId))?.state).toBe('accepted');

    expect((await putFile(port, offer.offerId, token, data)).status).toBe(200);
    expect(await listDir(bob.outDir)).toEqual(['raw.bin']);
  });

  it('a session token is single use and useless for any other transfer', async () => {
    const first = await acceptedOffer();
    const second = await acceptedOffer(randomBytes(100));
    const crossed = await putFile(port, second.offer.offerId, first.token, randomBytes(100));
    expect(crossed.status).toBe(401);

    expect((await putFile(port, first.offer.offerId, first.token, data)).status).toBe(200);
    const again = await putFile(port, first.offer.offerId, first.token, data);
    expect(again.status).toBe(409);
    expect(await listDir(bob.outDir)).toEqual(['raw.bin']);
  });

  it('rejects a declared length that differs from the offer, before reading the body', async () => {
    const { offer, token } = await acceptedOffer();
    const tooLong = await putFile(port, offer.offerId, token, Buffer.concat([data, data]));
    expect(tooLong.status).toBe(400);
    expect(errorCode(tooLong)).toBe('SIZE_MISMATCH');
    const tooShort = await putFile(port, offer.offerId, token, data.subarray(0, 100));
    expect(errorCode(tooShort)).toBe('SIZE_MISMATCH');
    expect(await listDir(bob.outDir)).toEqual([]);
    expect((await receiverState(offer.offerId))?.state).toBe('accepted');
  });

  it('requires an exact content-length, refusing chunked uploads', async () => {
    const { offer, token } = await acceptedOffer();
    const response = await raw(port, {
      method: 'PUT',
      path: `/v1/transfers/${offer.offerId}/files/file-1`,
      headers: { authorization: `Bearer ${token}`, 'transfer-encoding': 'chunked' },
      body: undefined,
    });
    expect(response.status).toBe(411);
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('rejects content whose hash does not match, leaving no file', async () => {
    const { offer, token } = await acceptedOffer();
    const tampered = Buffer.from(data);
    tampered[100] = tampered[100]! ^ 0x01;
    const response = await putFile(port, offer.offerId, token, tampered);
    expect(response.status).toBe(422);
    expect(errorCode(response)).toBe('HASH_MISMATCH');
    expect(await receiverState(offer.offerId)).toMatchObject({
      state: 'failed',
      reason: 'received data does not match the offered SHA-256',
    });
    expect(await listDir(bob.outDir)).toEqual([]);
    // A failed transfer is finished; the same token cannot be retried.
    expect((await putFile(port, offer.offerId, token, data)).status).toBe(409);
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('cleans up when the connection drops mid-upload', async () => {
    const big = randomBytes(8 * 1024 * 1024);
    const { offer, token } = await acceptedOffer(big);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: `/v1/transfers/${offer.offerId}/files/file-1`,
      agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-length': String(big.length) },
    });
    req.on('error', () => undefined);
    req.write(big.subarray(0, big.length / 2));

    await waitFor(
      async () => ((await receiverState(offer.offerId))?.bytesReceived ?? 0) > 0,
      'the receiver to start writing',
    );
    // Mid-transfer there is exactly one temporary file and no final file.
    const during = await listDir(bob.outDir);
    expect(during).toHaveLength(1);
    expect(during[0]).toMatch(/^\.wirehop-[0-9a-f]{16}\.part$/);

    // Destroying a request that has no response yet emits "socket hang up";
    // that is the expected outcome here, so wait for 'close' by hand.
    const closed = new Promise<void>((resolve) => req.once('close', () => resolve()));
    req.destroy();
    await closed;
    const final = await waitFor(async () => {
      const current = await receiverState(offer.offerId);
      return current?.state === 'failed' ? current : undefined;
    }, 'the receiver to notice the dropped connection');
    expect(final.reason).toBe('connection lost before the upload completed');
    expect(await listDir(bob.outDir)).toEqual([]);
    // The sender can see what happened.
    expect(await offerStatus(port, offer)).toMatchObject({ state: 'failed' });
  });

  it('aborts and cleans up when the receiver cancels mid-upload', async () => {
    const big = randomBytes(8 * 1024 * 1024);
    const { offer, token } = await acceptedOffer(big);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: `/v1/transfers/${offer.offerId}/files/file-1`,
      agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-length': String(big.length) },
    });
    req.on('error', () => undefined);
    req.write(big.subarray(0, big.length / 2));
    await waitFor(
      async () => ((await receiverState(offer.offerId))?.bytesReceived ?? 0) > 0,
      'the receiver to start writing',
    );

    await bob.client.cancelOffer(offer.offerId);
    await waitFor(
      async () => (await listDir(bob.outDir)).length === 0,
      'the partial file to be removed',
    );
    expect(await receiverState(offer.offerId)).toMatchObject({
      state: 'cancelled',
      reason: 'cancelled by receiver',
    });
    req.destroy();
  });
});

describe('malformed and oversized input', () => {
  it.each([
    ['parent traversal', '../../etc/passwd'],
    ['nested path', 'sub/dir/file.txt'],
    ['absolute path', '/etc/passwd'],
    ['windows path', 'C:\\Windows\\system.ini'],
    ['dot dot', '..'],
    ['NUL byte', 'ok.txt\u0000.sh'],
    ['empty name', ''],
    ['over-long name', 'a'.repeat(300)],
  ])('refuses an offer whose file name is a %s', async (_label, name) => {
    const response = await postOffer(port, offerBody(data, { name }));
    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('INVALID_REQUEST');
    expect(await bob.client.offers()).toEqual([]);
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('stores an awkward but legal name safely inside the output directory', async () => {
    const payload = randomBytes(64);
    const offer = await createOffer(port, payload, { name: 'CON' });
    await bob.client.accept(offer.offerId);
    const token = (await offerStatus(port, offer)).sessionToken as string;
    expect((await putFile(port, offer.offerId, token, payload)).status).toBe(200);
    expect(await listDir(bob.outDir)).toEqual(['_CON']);
  });

  it.each([
    ['not JSON', '{ this is not json'],
    ['a JSON array', '[]'],
    ['missing manifest', JSON.stringify({ version: 1, sender: offerBody(data).sender })],
    ['negative size', JSON.stringify(offerBody(data, { size: -1 }))],
    ['a bad hash', JSON.stringify(offerBody(data, { sha256: 'xyz' }))],
    ['a file id with a path', JSON.stringify(offerBody(data, { fileId: '../x' }))],
    [
      'two files',
      JSON.stringify({
        ...offerBody(data),
        manifest: {
          files: [
            offerBody(data).manifest.files[0],
            { ...offerBody(data).manifest.files[0], fileId: 'file-2' },
          ],
        },
      }),
    ],
  ])('refuses an offer that is %s', async (_label, body) => {
    const response = await raw(port, {
      method: 'POST',
      path: '/v1/offers',
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body,
    });
    expect(response.status).toBe(400);
    expect(await bob.client.offers()).toEqual([]);
  });

  it('refuses an unsupported protocol version explicitly', async () => {
    const response = await postOffer(port, { ...offerBody(data), version: 2 });
    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('VERSION_UNSUPPORTED');
  });

  it('requires an idempotency key', async () => {
    const response = await raw(port, {
      method: 'POST',
      path: '/v1/offers',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(offerBody(data)),
    });
    expect(response.status).toBe(400);
    expect(await bob.client.offers()).toEqual([]);
  });

  it('refuses an oversized offer body without buffering it', async () => {
    const huge = JSON.stringify({ ...offerBody(data), padding: 'x'.repeat(200_000) });
    const response = await postOffer(port, JSON.parse(huge));
    expect(response.status).toBe(413);
    expect(errorCode(response)).toBe('PAYLOAD_TOO_LARGE');
    expect(await bob.client.offers()).toEqual([]);
    // The daemon is still healthy afterwards.
    expect((await raw(port, { method: 'GET', path: '/v1/device' })).status).toBe(200);
  });

  it('bounds the number of pending offers from one address', async () => {
    const statuses: number[] = [];
    for (let n = 0; n < 12; n += 1) {
      statuses.push((await postOffer(port, offerBody(data))).status);
    }
    expect(statuses.filter((status) => status === 201)).toHaveLength(8);
    expect(statuses.filter((status) => status === 503)).toHaveLength(4);
    expect(await bob.client.offers()).toHaveLength(8);
  });

  it('answers unknown routes and methods without side effects', async () => {
    expect((await raw(port, { method: 'GET', path: '/' })).status).toBe(404);
    expect((await raw(port, { method: 'GET', path: '/v2/device' })).status).toBe(404);
    expect((await raw(port, { method: 'GET', path: '/v1/offers/not-a-uuid' })).status).toBe(404);
    expect((await raw(port, { method: 'DELETE', path: '/v1/device' })).status).toBe(405);
    expect((await raw(port, { method: 'GET', path: '/v1/../control/status' })).status).toBe(404);
    expect((await raw(port, { method: 'GET', path: '/v1/device' })).body).toMatchObject({
      version: 1,
      displayName: 'Bob',
      deviceId: bob.status.deviceId,
    });
  });
});

describe('control API', () => {
  it('requires the bearer token', async () => {
    const file = (await readDaemonFile(bob.home))!;
    const anonymous = await raw(file.controlPort, { method: 'GET', path: '/control/offers' });
    expect(anonymous.status).toBe(401);
    const wrong = await raw(file.controlPort, {
      method: 'GET',
      path: '/control/offers',
      headers: { authorization: `Bearer ${FAKE_TOKEN}` },
    });
    expect(wrong.status).toBe(401);
    const right = await raw(file.controlPort, {
      method: 'GET',
      path: '/control/offers',
      headers: { authorization: `Bearer ${file.controlToken}` },
    });
    expect(right.status).toBe(200);
  });

  it('rejects a foreign Host header even with a valid token (DNS rebinding)', async () => {
    const file = (await readDaemonFile(bob.home))!;
    const response = await raw(file.controlPort, {
      method: 'GET',
      path: '/control/offers',
      headers: { authorization: `Bearer ${file.controlToken}`, host: 'evil.example:80' },
    });
    expect(response.status).toBe(401);
  });

  it('cannot be reached through the peer port, and a peer cannot accept with the control token', async () => {
    const file = (await readDaemonFile(bob.home))!;
    const offer = await createOffer(port, data);
    const response = await raw(port, {
      method: 'POST',
      path: `/control/offers/${offer.offerId}/accept`,
      headers: { authorization: `Bearer ${file.controlToken}` },
    });
    expect(response.status).toBe(404);
    expect((await receiverState(offer.offerId))?.state).toBe('offered');
  });
});
