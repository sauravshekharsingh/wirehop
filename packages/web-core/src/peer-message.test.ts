import { describe, expect, it } from 'vitest';
import { MAX_PEER_MESSAGE_CHARS } from './peer-auth.js';
import {
  MAX_FILE_BYTES,
  PeerMessageError,
  decodePeerMessage,
  encodePeerMessage,
  encodeTrustStatus,
  isTransferId,
  newTransferId,
} from './peer-message.js';
import type { PeerMessage, PeerMessageErrorCode } from './peer-message.js';

describe('peer messages', () => {
  it('round-trips the trust status', () => {
    expect(decodePeerMessage(encodeTrustStatus(true))).toEqual({ type: 'trust', paired: true });
    expect(decodePeerMessage(encodeTrustStatus(false))).toEqual({ type: 'trust', paired: false });
  });

  const id = 'abcdefghijklmnopqrstu-';
  const hash = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

  it.each<PeerMessage>([
    { type: 'offer', id, name: 'holiday photo.jpg', size: 0 },
    { type: 'offer', id, name: 'x', size: MAX_FILE_BYTES },
    { type: 'accept', id },
    { type: 'reject', id, reason: 'too-large' },
    { type: 'cancel', id },
    { type: 'ack', id, bytes: 262144 },
    {
      type: 'offer',
      id,
      name: 'in a batch',
      size: 5,
      batch: { id, count: 64, totalBytes: 2 ** 40 * 64, index: 63 },
    },
    { type: 'resume', id, bytes: 0 },
    { type: 'resume', id, bytes: 5 * 1024 * 1024 },
    { type: 'done', id, sha256: hash },
    { type: 'received', id },
    { type: 'fail', id, reason: 'hash-mismatch' },
  ])('round-trips $type', (message) => {
    expect(decodePeerMessage(encodePeerMessage(message))).toEqual(message);
  });

  it('makes transfer ids that are valid and different', () => {
    const one = newTransferId();
    expect(isTransferId(one)).toBe(true);
    expect(newTransferId()).not.toBe(one);
    expect(isTransferId('short')).toBe(false);
    expect(isTransferId(`${id}=`)).toBe(false);
  });

  it.each<[string, string, PeerMessageErrorCode]>([
    ['text that is not JSON', 'trust', 'NOT_A_MESSAGE'],
    ['an array', '[1]', 'NOT_A_MESSAGE'],
    ['null', 'null', 'NOT_A_MESSAGE'],
    ['another version', '{"v":2,"t":"trust","p":true}', 'UNSUPPORTED_VERSION'],
    ['a second hello', '{"v":1,"t":"hello","k":"x","s":"y"}', 'UNKNOWN_TYPE'],
    ['an unknown type', '{"v":1,"t":"chunk"}', 'UNKNOWN_TYPE'],
    ['a numeric type', '{"v":1,"t":5}', 'UNKNOWN_TYPE'],
    ['an offer without an id', '{"v":1,"t":"offer","n":"x","z":1}', 'INVALID_FIELD'],
    ['an id of the wrong shape', '{"v":1,"t":"accept","i":"../../x"}', 'INVALID_FIELD'],
    ['an offer without a name', `{"v":1,"t":"offer","i":"${id}","n":"","z":1}`, 'INVALID_FIELD'],
    [
      'a name that is too long',
      `{"v":1,"t":"offer","i":"${id}","n":"${'n'.repeat(256)}","z":1}`,
      'INVALID_FIELD',
    ],
    ['a negative size', `{"v":1,"t":"offer","i":"${id}","n":"x","z":-1}`, 'INVALID_FIELD'],
    ['a fractional size', `{"v":1,"t":"offer","i":"${id}","n":"x","z":1.5}`, 'INVALID_FIELD'],
    [
      'a size beyond the limit',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":${2 ** 40 + 1}}`,
      'INVALID_FIELD',
    ],
    ['a size given as text', `{"v":1,"t":"offer","i":"${id}","n":"x","z":"1"}`, 'INVALID_FIELD'],
    ['a resume without a byte count', `{"v":1,"t":"resume","i":"${id}"}`, 'INVALID_FIELD'],
    ['a resume from a negative offset', `{"v":1,"t":"resume","i":"${id}","b":-1}`, 'INVALID_FIELD'],
    [
      'a batch with no count',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"g":"${id}","y":1,"k":0}`,
      'INVALID_FIELD',
    ],
    [
      'a batch of one',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"g":"${id}","c":1,"y":1,"k":0}`,
      'INVALID_FIELD',
    ],
    [
      'a batch of too many',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"g":"${id}","c":65,"y":1,"k":0}`,
      'INVALID_FIELD',
    ],
    [
      'a position outside the batch',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"g":"${id}","c":2,"y":1,"k":2}`,
      'INVALID_FIELD',
    ],
    [
      'a batch smaller than its file',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":2,"g":"${id}","c":2,"y":1,"k":0}`,
      'INVALID_FIELD',
    ],
    [
      'a batch with a bad id',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"g":"nope","c":2,"y":1,"k":0}`,
      'INVALID_FIELD',
    ],
    [
      'a batch position without a batch',
      `{"v":1,"t":"offer","i":"${id}","n":"x","z":1,"k":0}`,
      'INVALID_FIELD',
    ],
    ['an unknown reject reason', `{"v":1,"t":"reject","i":"${id}","r":"because"}`, 'INVALID_FIELD'],
    ['an unknown fail reason', `{"v":1,"t":"fail","i":"${id}","r":"declined"}`, 'INVALID_FIELD'],
    ['a short hash', `{"v":1,"t":"done","i":"${id}","h":"AAAA"}`, 'INVALID_FIELD'],
    [
      'a hash that is not base64',
      `{"v":1,"t":"done","i":"${id}","h":"${'!'.repeat(44)}"}`,
      'INVALID_FIELD',
    ],
    ['a status that is not a boolean', '{"v":1,"t":"trust","p":"yes"}', 'INVALID_FIELD'],
    ['a message that is too long', ' '.repeat(MAX_PEER_MESSAGE_CHARS + 1), 'TOO_LONG'],
  ])('refuses %s', (_name, text, code) => {
    let caught: unknown;
    try {
      decodePeerMessage(text);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PeerMessageError);
    expect((caught as PeerMessageError).code).toBe(code);
  });
});
