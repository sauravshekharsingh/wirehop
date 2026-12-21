import { describe, expect, it } from 'vitest';
import {
  MAX_ADDRESSES,
  MAX_SETUP_PACKET_CHARS,
  SetupPacketError,
  decodeSetupCode,
  decodeSetupPacket,
  encodeSetupPacket,
  encodeSetupPair,
} from './setup-packet.js';
import type { SessionDescription, SetupPacketErrorCode } from './setup-packet.js';

const FINGERPRINT = Array.from({ length: 32 }, (_, i) =>
  (i * 7 + 3).toString(16).padStart(2, '0').toUpperCase(),
).join(':');

function sdp(candidates: string[], overrides: Record<string, string | null> = {}): string {
  const attributes: Record<string, string | null> = {
    'ice-ufrag': 'IHu+',
    'ice-pwd': 'q9Fv2n0cPz8mW1xRkT7yLbA4',
    fingerprint: `sha-256 ${FINGERPRINT}`,
    setup: 'actpass',
    mid: '0',
    ...overrides,
  };
  return [
    'v=0',
    'o=- 7668865910506622424 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...candidates.map((c) => `a=${c}`),
    ...Object.entries(attributes).flatMap(([key, value]) =>
      value === null ? [] : [`a=${key}:${value}`],
    ),
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    '',
  ].join('\r\n');
}

const chromeHost = (host: string, port: number): string =>
  `candidate:1488494961 1 udp 2113937151 ${host} ${port} typ host generation 0 network-cost 999`;

const offer = (
  candidates: string[],
  overrides?: Record<string, string | null>,
): SessionDescription => ({
  type: 'offer',
  sdp: sdp(candidates, overrides),
});

function codeOf(run: () => unknown): SetupPacketErrorCode | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SetupPacketError) return error.code;
    throw error;
  }
  return undefined;
}

const validPacket = (): Record<string, unknown> =>
  JSON.parse(encodeSetupPacket(offer([chromeHost('192.168.1.4', 50178)]))) as Record<
    string,
    unknown
  >;

describe('encodeSetupPacket', () => {
  it('round-trips the fields a peer needs', () => {
    const text = encodeSetupPacket(offer([chromeHost('192.168.1.4', 50178)]));
    const decoded = decodeSetupPacket(text);
    expect(decoded.type).toBe('offer');
    expect(decoded.sdp).toContain('a=ice-ufrag:IHu+\r\n');
    expect(decoded.sdp).toContain('a=ice-pwd:q9Fv2n0cPz8mW1xRkT7yLbA4\r\n');
    expect(decoded.sdp).toContain(`a=fingerprint:sha-256 ${FINGERPRINT}\r\n`);
    expect(decoded.sdp).toContain('a=setup:actpass\r\n');
    expect(decoded.sdp).toContain(' 192.168.1.4 50178 typ host\r\n');
    expect(decoded.sdp.endsWith('\r\n')).toBe(true);
  });

  it('stays small enough for a QR code', () => {
    const text = encodeSetupPacket(
      offer([
        chromeHost('192.168.1.4', 50178),
        chromeHost('2401:4900:8839:80eb:7095:858b:a508:9474', 55754),
        chromeHost('139c156c-adda-4467-885f-33a9d11865a0.local', 65178),
        chromeHost('100.64.0.1', 51480),
      ]),
    );
    expect(text.length).toBeLessThan(320);
  });

  it('carries an answer and its setup role', () => {
    const decoded = decodeSetupPacket(
      encodeSetupPacket({
        type: 'answer',
        sdp: sdp([chromeHost('192.168.1.3', 59480)], { setup: 'active' }),
      }),
    );
    expect(decoded.type).toBe('answer');
    expect(decoded.sdp).toContain('a=setup:active\r\n');
  });

  it('reads Firefox-style candidate lines and bare line feeds', () => {
    const text = encodeSetupPacket({
      type: 'offer',
      sdp: sdp(['candidate:0 1 UDP 2122252543 192.168.1.2 49152 typ host']).replaceAll(
        '\r\n',
        '\n',
      ),
    });
    expect(decodeSetupPacket(text).sdp).toContain(' 192.168.1.2 49152 typ host');
  });

  it('puts private LAN addresses first and tunnel addresses last', () => {
    const packet = JSON.parse(
      encodeSetupPacket(
        offer([
          chromeHost('100.64.0.1', 1001),
          chromeHost('fc00::6440:1', 1002),
          chromeHost('139c156c-adda-4467-885f-33a9d11865a0.local', 1003),
          chromeHost('192.168.1.4', 1004),
        ]),
      ),
    ) as { c: [string, number][] };
    expect(packet.c.map(([host]) => host)).toEqual([
      '192.168.1.4',
      '139c156c-adda-4467-885f-33a9d11865a0.local',
      'fc00::6440:1',
      '100.64.0.1',
    ]);
  });

  it('keeps at most MAX_ADDRESSES and never drops the LAN address', () => {
    const many = Array.from({ length: 12 }, (_, i) => chromeHost(`100.64.0.${i + 1}`, 2000 + i));
    const packet = JSON.parse(
      encodeSetupPacket(offer([...many, chromeHost('10.0.0.7', 3000)])),
    ) as {
      c: [string, number][];
    };
    expect(packet.c).toHaveLength(MAX_ADDRESSES);
    expect(packet.c[0]).toEqual(['10.0.0.7', 3000]);
  });

  it('ignores TCP, relayed and reflexive candidates and duplicates', () => {
    const packet = JSON.parse(
      encodeSetupPacket(
        offer([
          'candidate:1 1 tcp 1518280447 192.168.1.4 9 typ host tcptype active',
          'candidate:2 1 udp 1677729535 203.0.113.9 40000 typ srflx raddr 192.168.1.4 rport 50178',
          chromeHost('192.168.1.4', 50178),
          chromeHost('192.168.1.4', 50178),
        ]),
      ),
    ) as { c: unknown[] };
    expect(packet.c).toEqual([['192.168.1.4', 50178]]);
  });

  it('reports a browser that offered no address', () => {
    expect(codeOf(() => encodeSetupPacket(offer([])))).toBe('NO_ADDRESSES');
  });

  it.each(['ice-ufrag', 'ice-pwd', 'fingerprint', 'setup'])(
    'reports a description without %s',
    (attribute) => {
      expect(
        codeOf(() =>
          encodeSetupPacket(offer([chromeHost('192.168.1.4', 1)], { [attribute]: null })),
        ),
      ).toBe('INCOMPLETE_DESCRIPTION');
    },
  );

  it('refuses a fingerprint that is not SHA-256 sized', () => {
    expect(
      codeOf(() =>
        encodeSetupPacket(
          offer([chromeHost('192.168.1.4', 1)], { fingerprint: 'sha-256 AA:BB:CC' }),
        ),
      ),
    ).toBe('INCOMPLETE_DESCRIPTION');
  });
});

describe('decodeSetupPacket', () => {
  it.each(['', 'hello', '{', 'null', '[]', '42', '"text"', '{}', '{"t":"o"}'])(
    'rejects %j as not a packet',
    (text) => {
      expect(codeOf(() => decodeSetupPacket(text))).toBe('NOT_A_PACKET');
    },
  );

  it('rejects text over the length limit before parsing it', () => {
    expect(codeOf(() => decodeSetupPacket(' '.repeat(MAX_SETUP_PACKET_CHARS + 1)))).toBe(
      'TOO_LONG',
    );
  });

  it('rejects another version', () => {
    expect(codeOf(() => decodeSetupPacket(JSON.stringify({ ...validPacket(), v: 3 })))).toBe(
      'UNSUPPORTED_VERSION',
    );
  });

  it.each<[string, Record<string, unknown>]>([
    ['unknown type', { t: 'x' }],
    ['line break in the ICE username', { u: 'ab\r\na=setup:active' }],
    ['space in the ICE password', { p: 'abc def' }],
    ['empty ICE username', { u: '' }],
    ['non-string ICE password', { p: 12345 }],
    ['media id with punctuation', { m: '0\r\nx' }],
    ['setup role out of range', { s: 3 }],
    ['fractional setup role', { s: 0.5 }],
    ['fingerprint of the wrong length', { f: 'AAAA' }],
    ['fingerprint with bad characters', { f: '!'.repeat(43) }],
    ['address list that is not a list', { c: 'x' }],
    ['too many addresses', { c: Array.from({ length: MAX_ADDRESSES + 1 }, () => ['10.0.0.1', 1]) }],
    ['address entry of the wrong shape', { c: [['10.0.0.1']] }],
    ['address with a space', { c: [['10.0.0.1 typ relay', 1]] }],
    ['address with a line break', { c: [['10.0.0.1\r\na=x', 1]] }],
    ['port zero', { c: [['10.0.0.1', 0]] }],
    ['port above range', { c: [['10.0.0.1', 65536]] }],
    ['port as text', { c: [['10.0.0.1', '80']] }],
  ])('rejects %s', (_name, change) => {
    expect(codeOf(() => decodeSetupPacket(JSON.stringify({ ...validPacket(), ...change })))).toBe(
      'INVALID_FIELD',
    );
  });

  it('rejects an empty address list', () => {
    expect(codeOf(() => decodeSetupPacket(JSON.stringify({ ...validPacket(), c: [] })))).toBe(
      'NO_ADDRESSES',
    );
  });

  it('never lets packet content add a line to the description', () => {
    const decoded = decodeSetupPacket(encodeSetupPacket(offer([chromeHost('192.168.1.4', 50178)])));
    const lines = decoded.sdp.trimEnd().split('\r\n');
    expect(lines).toHaveLength(15);
    expect(lines.every((line) => /^[a-z]=/.test(line))).toBe(true);
  });

  it('ignores unknown extra fields', () => {
    expect(decodeSetupPacket(JSON.stringify({ ...validPacket(), extra: 'ignored' })).type).toBe(
      'offer',
    );
  });
});

describe('a code with two connection attempts', () => {
  const first = sdp([chromeHost('192.168.1.20', 50001)]);
  const second = sdp([chromeHost('192.168.1.20', 50002), chromeHost('10.9.9.9', 50003)], {
    'ice-ufrag': 'Zz9+',
    'ice-pwd': 'B4yLk7TRx1Wm8zPc0n2vF9qA',
  });
  const pair = (): Record<string, unknown> =>
    JSON.parse(encodeSetupPair('offer', [first, second])) as Record<string, unknown>;

  it('round-trips both attempts in order, with one fingerprint', () => {
    const text = encodeSetupPair('offer', [first, second]);
    expect(text.match(/"f":/g)).toHaveLength(1);
    const [a, b] = decodeSetupCode(text);
    expect(a?.type).toBe('offer');
    expect(b?.type).toBe('offer');
    expect(a?.sdp).toContain('a=ice-ufrag:IHu+');
    expect(a?.sdp).toContain('192.168.1.20 50001 typ host');
    expect(a?.sdp).not.toContain('50002');
    expect(b?.sdp).toContain('a=ice-ufrag:Zz9+');
    expect(b?.sdp).toContain('192.168.1.20 50002 typ host');
    expect(b?.sdp).toContain('10.9.9.9 50003 typ host');
    for (const description of [a, b]) {
      expect(description?.sdp).toContain(`a=fingerprint:sha-256 ${FINGERPRINT}`);
    }
  });

  it('is smaller than two single packets', () => {
    const singles =
      encodeSetupPacket({ type: 'offer', sdp: first }).length +
      encodeSetupPacket({ type: 'offer', sdp: second }).length;
    expect(encodeSetupPair('offer', [first, second]).length).toBeLessThan(singles);
  });

  it('carries answers', () => {
    const active = { setup: 'active' };
    const text = encodeSetupPair('answer', [
      sdp([chromeHost('192.168.1.20', 1)], active),
      sdp([chromeHost('192.168.1.20', 2)], active),
    ]);
    expect(decodeSetupCode(text).map((d) => d.type)).toEqual(['answer', 'answer']);
    expect(decodeSetupCode(text)[1]?.sdp).toContain('a=setup:active');
  });

  it('stays within the length limit with every address slot full on both attempts', () => {
    const full = (base: number): string =>
      sdp(
        Array.from({ length: MAX_ADDRESSES }, (_, i) =>
          chromeHost(
            `0f3a9c1e-7b2d-4e5f-8a6b-${String(base + i).padStart(12, '0')}.local`,
            50000 + i,
          ),
        ),
      );
    expect(encodeSetupPair('offer', [full(0), full(100)]).length).toBeLessThanOrEqual(
      MAX_SETUP_PACKET_CHARS,
    );
  });

  it('refuses two attempts made with different certificates', () => {
    const other = sdp([chromeHost('192.168.1.20', 2)], {
      fingerprint: `sha-256 ${FINGERPRINT.replace(/^../, 'FF')}`,
    });
    expect(codeOf(() => encodeSetupPair('offer', [first, other]))).toBe('INCOMPLETE_DESCRIPTION');
  });

  it('reports an attempt for which the browser offered no address', () => {
    expect(codeOf(() => encodeSetupPair('offer', [first, sdp([])]))).toBe('NO_ADDRESSES');
  });

  it('is not accepted where a single packet is expected', () => {
    expect(codeOf(() => decodeSetupPacket(encodeSetupPair('offer', [first, second])))).toBe(
      'UNSUPPORTED_VERSION',
    );
  });

  it('decodes a single packet as one description', () => {
    expect(decodeSetupCode(encodeSetupPacket({ type: 'offer', sdp: first }))).toHaveLength(1);
  });

  it.each<[string, (k: Record<string, unknown>) => unknown]>([
    ['one attempt only', (k) => ({ ...k, a: [(k.a as unknown[])[0]] })],
    ['three attempts', (k) => ({ ...k, a: [...(k.a as unknown[]), (k.a as unknown[])[0]] })],
    ['attempts that are not a list', (k) => ({ ...k, a: 'x' })],
    ['an attempt of the wrong shape', (k) => ({ ...k, a: [['u', 'p'], (k.a as unknown[])[1]] })],
    [
      'a line break in the second ICE username',
      (k) => ({
        ...k,
        a: [(k.a as unknown[])[0], ['ab\r\na=setup:active', 'pw', [['10.0.0.1', 1]]]],
      }),
    ],
    [
      'a bad address in the second attempt',
      (k) => ({ ...k, a: [(k.a as unknown[])[0], ['ab', 'pw', [['10.0.0.1 typ relay', 1]]]] }),
    ],
    [
      'too many addresses in one attempt',
      (k) => ({
        ...k,
        a: [
          (k.a as unknown[])[0],
          ['ab', 'pw', Array.from({ length: MAX_ADDRESSES + 1 }, () => ['10.0.0.1', 1])],
        ],
      }),
    ],
  ])('rejects %s', (_name, change) => {
    expect(codeOf(() => decodeSetupCode(JSON.stringify(change(pair()))))).toBe('INVALID_FIELD');
  });

  it('rejects an attempt with no address', () => {
    const k = pair();
    const broken = { ...k, a: [(k.a as unknown[])[0], ['ab', 'pw', []]] };
    expect(codeOf(() => decodeSetupCode(JSON.stringify(broken)))).toBe('NO_ADDRESSES');
  });
});
