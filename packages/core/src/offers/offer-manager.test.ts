import { beforeEach, describe, expect, it } from 'vitest';
import { ProtocolError, type ErrorCode, type OfferRequest } from '@wirehop/protocol';
import { FakeClock } from '../clock.js';
import { IllegalTransitionError } from '../state-machine.js';
import { OfferManager } from './offer-manager.js';

const SENDER = '00000000-0000-4000-8000-0000000000aa';
const ADDRESS = '192.168.1.20';
const KEY = 'idem-key-0001';

const request = (
  overrides: Partial<OfferRequest['manifest']['files'][number]> = {},
): OfferRequest => ({
  version: 1,
  sender: { deviceId: SENDER, displayName: 'Sender' },
  manifest: {
    files: [{ fileId: 'f1', name: 'data.bin', size: 100, sha256: 'a'.repeat(64), ...overrides }],
  },
});

const expectCode = (action: () => unknown, code: ErrorCode): void => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected ${code}`);
};

describe('OfferManager', () => {
  let clock: FakeClock;
  let manager: OfferManager;

  beforeEach(() => {
    clock = new FakeClock();
    manager = new OfferManager({
      clock,
      offerTtlMs: 60_000,
      sessionTtlMs: 30_000,
      maxPending: 4,
      maxPendingPerAddress: 2,
      maxRecords: 6,
    });
  });

  const offerAndAccept = () => {
    const { offer, offerSecret } = manager.create(request(), KEY, ADDRESS);
    manager.accept(offer.offerId);
    const token = manager.statusForSender(offer.offerId, offerSecret).sessionToken!;
    return { offerId: offer.offerId, offerSecret, token };
  };

  describe('consent', () => {
    it('creates an offer in the offered state with no session token', () => {
      const { offer, offerSecret, created } = manager.create(request(), KEY, ADDRESS);
      expect(created).toBe(true);
      expect(offer).toMatchObject({
        state: 'offered',
        senderName: 'Sender',
        remoteAddress: ADDRESS,
        totalBytes: 100,
        bytesReceived: 0,
        expiresAt: clock.now() + 60_000,
      });
      const status = manager.statusForSender(offer.offerId, offerSecret);
      expect(status.state).toBe('offered');
      expect(status).not.toHaveProperty('sessionToken');
    });

    it('refuses an upload before acceptance, whatever token is presented', () => {
      const { offer, offerSecret } = manager.create(request(), KEY, ADDRESS);
      expectCode(() => manager.beginUpload(offer.offerId, offerSecret, 'f1', 100), 'NOT_ACCEPTED');
      expectCode(
        () => manager.beginUpload(offer.offerId, 'x'.repeat(43), 'f1', 100),
        'NOT_ACCEPTED',
      );
      expect(manager.get(offer.offerId)?.state).toBe('offered');
    });

    it('issues a session token only after the local user accepts', () => {
      const { offer, offerSecret } = manager.create(request(), KEY, ADDRESS);
      manager.accept(offer.offerId);
      const status = manager.statusForSender(offer.offerId, offerSecret);
      expect(status.state).toBe('accepted');
      expect(status.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(status.sessionToken).not.toBe(offerSecret);
    });

    it('never exposes credentials in the local view', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      const dump = JSON.stringify([manager.get(offerId), manager.list()]);
      expect(dump).not.toContain(offerSecret);
      expect(dump).not.toContain(token);
    });

    it('refuses uploads for a rejected offer and reports the reason', () => {
      const { offer, offerSecret } = manager.create(request(), KEY, ADDRESS);
      manager.reject(offer.offerId);
      expectCode(() => manager.beginUpload(offer.offerId, offerSecret, 'f1', 100), 'REJECTED');
      expect(manager.statusForSender(offer.offerId, offerSecret)).toMatchObject({
        state: 'rejected',
        reason: 'rejected by receiver',
      });
    });

    it('cannot accept or reject twice, or change a decision', () => {
      const { offer } = manager.create(request(), KEY, ADDRESS);
      manager.reject(offer.offerId);
      expectCode(() => manager.accept(offer.offerId), 'CONFLICT');
      expectCode(() => manager.reject(offer.offerId), 'CONFLICT');
      expect(manager.get(offer.offerId)?.state).toBe('rejected');
    });
  });

  describe('upload authorisation', () => {
    it('starts an upload for the right token, file and length', () => {
      const { offerId, token } = offerAndAccept();
      const begun = manager.beginUpload(offerId, token, 'f1', 100);
      expect(begun.file.name).toBe('data.bin');
      expect(begun.signal.aborted).toBe(false);
      expect(manager.get(offerId)).toMatchObject({ state: 'transferring', startedAt: clock.now() });
    });

    it.each<
      [string, (ctx: { offerId: string; token: string; offerSecret: string }) => unknown, ErrorCode]
    >([
      [
        'a wrong token',
        (c) => manager.beginUpload(c.offerId, 'z'.repeat(43), 'f1', 100),
        'UNAUTHORIZED',
      ],
      [
        'the offer secret instead of the session token',
        (c) => manager.beginUpload(c.offerId, c.offerSecret, 'f1', 100),
        'UNAUTHORIZED',
      ],
      [
        'an unknown file id',
        (c) => manager.beginUpload(c.offerId, c.token, 'other', 100),
        'NOT_FOUND',
      ],
      [
        'a larger declared length',
        (c) => manager.beginUpload(c.offerId, c.token, 'f1', 101),
        'SIZE_MISMATCH',
      ],
      [
        'a smaller declared length',
        (c) => manager.beginUpload(c.offerId, c.token, 'f1', 99),
        'SIZE_MISMATCH',
      ],
    ])('refuses %s and leaves the offer accepted', (_label, attempt, code) => {
      const ctx = offerAndAccept();
      expectCode(() => attempt(ctx), code);
      expect(manager.get(ctx.offerId)?.state).toBe('accepted');
      // The legitimate upload still works afterwards.
      expect(() => manager.beginUpload(ctx.offerId, ctx.token, 'f1', 100)).not.toThrow();
    });

    it('refuses an unknown offer id', () => {
      expectCode(
        () => manager.beginUpload('00000000-0000-4000-8000-000000000000', 'x'.repeat(43), 'f1', 1),
        'NOT_FOUND',
      );
    });

    it('allows only one upload per accepted offer', () => {
      const { offerId, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      expectCode(() => manager.beginUpload(offerId, token, 'f1', 100), 'CONFLICT');
    });

    it('stops handing out the session token once the upload has begun', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      expect(manager.statusForSender(offerId, offerSecret)).not.toHaveProperty('sessionToken');
    });

    it('requires the offer secret to read status', () => {
      const { offerId, token } = offerAndAccept();
      expectCode(() => manager.statusForSender(offerId, 'q'.repeat(43)), 'UNAUTHORIZED');
      expectCode(() => manager.statusForSender(offerId, token), 'UNAUTHORIZED');
    });
  });

  describe('completion and failure', () => {
    it('walks transferring -> verifying -> completed', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      manager.recordProgress(offerId, 40);
      expect(manager.statusForSender(offerId, offerSecret).bytesReceived).toBe(40);
      manager.markVerifying(offerId);
      clock.advance(5);
      const done = manager.complete(offerId, '/out/data.bin', 100);
      expect(done).toMatchObject({
        state: 'completed',
        bytesReceived: 100,
        finalPath: '/out/data.bin',
        finishedAt: clock.now(),
      });
    });

    it('cannot complete without verifying first', () => {
      const { offerId, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      expect(() => manager.complete(offerId, '/out/data.bin', 100)).toThrow(IllegalTransitionError);
    });

    it('records a failure reason and aborts the upload signal', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      const { signal } = manager.beginUpload(offerId, token, 'f1', 100);
      manager.fail(offerId, 'connection lost before the upload completed');
      expect(signal.aborted).toBe(true);
      expect(manager.statusForSender(offerId, offerSecret)).toMatchObject({
        state: 'failed',
        reason: 'connection lost before the upload completed',
      });
    });

    it('does not let a late failure overwrite a terminal state', () => {
      const { offerId, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      manager.cancelLocal(offerId);
      manager.fail(offerId, 'should be ignored');
      expect(manager.get(offerId)).toMatchObject({
        state: 'cancelled',
        reason: 'cancelled by receiver',
      });
    });

    it('abortAll fails in-flight transfers and leaves others alone', () => {
      const active = offerAndAccept();
      const { signal } = manager.beginUpload(active.offerId, active.token, 'f1', 100);
      const waiting = manager.create(request(), 'idem-key-0002', ADDRESS).offer;
      manager.abortAll('receiver is shutting down');
      expect(signal.aborted).toBe(true);
      expect(manager.get(active.offerId)?.state).toBe('failed');
      expect(manager.get(waiting.offerId)?.state).toBe('offered');
    });
  });

  describe('expiry', () => {
    it('expires an undecided offer exactly at its deadline', () => {
      const { offer, offerSecret } = manager.create(request(), KEY, ADDRESS);
      clock.advance(59_999);
      expect(manager.get(offer.offerId)?.state).toBe('offered');
      clock.advance(1);
      expect(manager.statusForSender(offer.offerId, offerSecret)).toMatchObject({
        state: 'expired',
        reason: 'offer expired before it was accepted',
      });
      expectCode(() => manager.accept(offer.offerId), 'EXPIRED');
      expectCode(() => manager.beginUpload(offer.offerId, offerSecret, 'f1', 100), 'EXPIRED');
    });

    it('expires an accepted offer whose upload never starts and revokes its token', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      clock.advance(30_000);
      expectCode(() => manager.beginUpload(offerId, token, 'f1', 100), 'EXPIRED');
      const status = manager.statusForSender(offerId, offerSecret);
      expect(status.state).toBe('expired');
      expect(status).not.toHaveProperty('sessionToken');
    });

    it('does not expire a transfer that is already running', () => {
      const { offerId, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      clock.advance(3_600_000);
      manager.sweep();
      expect(manager.get(offerId)?.state).toBe('transferring');
    });

    it('sweep expires everything overdue in one pass', () => {
      const a = manager.create(request(), 'idem-key-000a', ADDRESS).offer;
      const b = manager.create(request(), 'idem-key-000b', '192.168.1.21').offer;
      clock.advance(60_000);
      manager.sweep();
      expect(manager.list().map((o) => o.state)).toEqual(['expired', 'expired']);
      expect([a.offerId, b.offerId]).toHaveLength(2);
    });
  });

  describe('cancellation', () => {
    it('lets the sender cancel with the offer secret, before or after acceptance', () => {
      const first = manager.create(request(), KEY, ADDRESS);
      expect(manager.cancelBySender(first.offer.offerId, first.offerSecret)).toMatchObject({
        state: 'cancelled',
        reason: 'cancelled by sender',
      });
      const second = manager.create(request(), 'idem-key-0002', ADDRESS);
      manager.accept(second.offer.offerId);
      expect(manager.cancelBySender(second.offer.offerId, second.offerSecret).state).toBe(
        'cancelled',
      );
      expectCode(
        () => manager.beginUpload(second.offer.offerId, 'x'.repeat(43), 'f1', 100),
        'CANCELLED',
      );
    });

    it('accepts the session token as a cancel credential while it is valid', () => {
      const { offerId, token } = offerAndAccept();
      expect(manager.cancelBySender(offerId, token).state).toBe('cancelled');
    });

    it('refuses to cancel with a wrong credential', () => {
      const { offer } = manager.create(request(), KEY, ADDRESS);
      expectCode(() => manager.cancelBySender(offer.offerId, 'w'.repeat(43)), 'UNAUTHORIZED');
      expect(manager.get(offer.offerId)?.state).toBe('offered');
    });

    it('aborts an in-flight upload when cancelled', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      const { signal } = manager.beginUpload(offerId, token, 'f1', 100);
      manager.cancelBySender(offerId, offerSecret);
      expect(signal.aborted).toBe(true);
    });

    it('is idempotent on a finished transfer and refused while finalising', () => {
      const { offerId, offerSecret, token } = offerAndAccept();
      manager.beginUpload(offerId, token, 'f1', 100);
      manager.markVerifying(offerId);
      expectCode(() => manager.cancelBySender(offerId, offerSecret), 'CONFLICT');
      manager.complete(offerId, '/out/data.bin', 100);
      expect(manager.cancelBySender(offerId, offerSecret).state).toBe('completed');
      expect(manager.cancelLocal(offerId).state).toBe('completed');
    });
  });

  describe('idempotency', () => {
    it('returns the same offer and secret for a repeated request', () => {
      const first = manager.create(request(), KEY, ADDRESS);
      const replay = manager.create(request(), KEY, ADDRESS);
      expect(replay.created).toBe(false);
      expect(replay.offer.offerId).toBe(first.offer.offerId);
      expect(replay.offerSecret).toBe(first.offerSecret);
      expect(manager.list()).toHaveLength(1);
    });

    it('a replay cannot undo a rejection or otherwise bypass consent', () => {
      const first = manager.create(request(), KEY, ADDRESS);
      manager.reject(first.offer.offerId);
      const replay = manager.create(request(), KEY, ADDRESS);
      expect(replay.offer.state).toBe('rejected');
      expect(replay.offer.offerId).toBe(first.offer.offerId);
      expectCode(
        () => manager.beginUpload(first.offer.offerId, replay.offerSecret, 'f1', 100),
        'REJECTED',
      );
    });

    it('refuses to reuse a key for a different manifest', () => {
      manager.create(request(), KEY, ADDRESS);
      expectCode(() => manager.create(request({ size: 999 }), KEY, ADDRESS), 'CONFLICT');
    });

    it('scopes keys to the sending device', () => {
      const first = manager.create(request(), KEY, ADDRESS);
      const other: OfferRequest = {
        ...request(),
        sender: { deviceId: '00000000-0000-4000-8000-0000000000bb', displayName: 'Other' },
      };
      const second = manager.create(other, KEY, '192.168.1.30');
      expect(second.created).toBe(true);
      expect(second.offer.offerId).not.toBe(first.offer.offerId);
    });
  });

  describe('limits', () => {
    it('caps pending offers per address and overall', () => {
      manager.create(request(), 'idem-key-0001', ADDRESS);
      manager.create(request(), 'idem-key-0002', ADDRESS);
      expectCode(() => manager.create(request(), 'idem-key-0003', ADDRESS), 'BUSY');
      manager.create(request(), 'idem-key-0004', '192.168.1.21');
      manager.create(request(), 'idem-key-0005', '192.168.1.21');
      expectCode(() => manager.create(request(), 'idem-key-0006', '192.168.1.22'), 'BUSY');
      expect(manager.list()).toHaveLength(4);
    });

    it('frees a pending slot when an offer is decided or expires', () => {
      const first = manager.create(request(), 'idem-key-0001', ADDRESS).offer;
      manager.create(request(), 'idem-key-0002', ADDRESS);
      manager.reject(first.offerId);
      expect(() => manager.create(request(), 'idem-key-0003', ADDRESS)).not.toThrow();
      clock.advance(60_000);
      expect(() => manager.create(request(), 'idem-key-0004', ADDRESS)).not.toThrow();
    });

    it('evicts the oldest finished records to stay within the record cap', () => {
      const ids: string[] = [];
      for (let n = 0; n < 10; n += 1) {
        const { offer } = manager.create(request(), `idem-key-10${n}`, ADDRESS);
        ids.push(offer.offerId);
        manager.reject(offer.offerId);
        clock.advance(10);
      }
      const remaining = manager.list().map((o) => o.offerId);
      expect(remaining).toHaveLength(6);
      expect(remaining).toEqual(ids.slice(4));
    });
  });

  describe('resolveId', () => {
    it('resolves a full id or an unambiguous prefix', () => {
      const { offer } = manager.create(request(), KEY, ADDRESS);
      expect(manager.resolveId(offer.offerId)).toBe(offer.offerId);
      expect(manager.resolveId(offer.offerId.slice(0, 8))).toBe(offer.offerId);
      expectCode(() => manager.resolveId(offer.offerId.slice(0, 3)), 'NOT_FOUND');
      expectCode(() => manager.resolveId('zzzzzzzz'), 'NOT_FOUND');
    });
  });
});
