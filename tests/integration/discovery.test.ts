import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TERMINAL,
  cleanup,
  listDir,
  makeFixture,
  sha256File,
  startPeer,
  tempDir,
  waitFor,
  waitForOffer,
  waitForSend,
} from './harness.js';

afterEach(cleanup);

// Real UDP multicast, but joined and sent on the loopback interface only, so
// the test never puts traffic on the LAN. Verified on macOS. On other
// platforms loopback multicast may be unavailable; the test then skips with
// the reason rather than failing or passing vacuously.
const STRICT = process.platform === 'darwin';

describe('multicast discovery on the loopback interface', () => {
  it('two daemons find each other, transfer without manual connect, and notice departure', async (ctx) => {
    // A random port keeps this test away from any real instance on 53317.
    const discoveryPort = String(40_000 + Math.floor(Math.random() * 20_000));
    const args = ['--loopback-discovery', '--discovery-port', discoveryPort];
    const [alice, bob] = await Promise.all([startPeer('Alice', args), startPeer('Bob', args)]);

    if (alice.status.discovery !== 'loopback' || bob.status.discovery !== 'loopback') {
      if (STRICT) throw new Error(`discovery did not start:\n${alice.logs()}\n${bob.logs()}`);
      ctx.skip(`loopback multicast unavailable on ${process.platform}`);
      return;
    }
    expect(alice.status).toMatchObject({ peerHost: '127.0.0.1', mode: 'loopback' });

    let discovered;
    try {
      discovered = await waitFor(
        async () => {
          const [fromAlice, fromBob] = await Promise.all([
            alice.client.peers(),
            bob.client.peers(),
          ]);
          return fromAlice.length === 1 && fromBob.length === 1
            ? { fromAlice, fromBob }
            : undefined;
        },
        'mutual discovery',
        8_000,
      );
    } catch (error) {
      if (STRICT) throw error;
      ctx.skip(`loopback multicast did not deliver on ${process.platform}`);
      return;
    }
    expect(discovered.fromAlice[0]).toMatchObject({
      deviceId: bob.status.deviceId,
      displayName: 'Bob',
      host: '127.0.0.1',
      port: bob.status.peerPort,
      source: 'multicast',
    });
    expect(discovered.fromBob[0]).toMatchObject({
      deviceId: alice.status.deviceId,
      displayName: 'Alice',
      port: alice.status.peerPort,
    });

    // Being discovered grants nothing: a transfer still needs explicit acceptance.
    const fixture = await makeFixture(await tempDir('src'), 'found.bin', 100_000);
    const send = await alice.client.send(bob.status.deviceId.slice(0, 8), fixture.path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');
    expect(await listDir(bob.outDir)).toEqual([]);
    await bob.client.accept(offer.offerId);
    expect((await waitForSend(alice, send.id, (s) => TERMINAL.has(s.state))).state).toBe(
      'completed',
    );
    expect(await sha256File(join(bob.outDir, 'found.bin'))).toBe(fixture.sha256);

    // A graceful shutdown announces departure, well before the 10 s expiry.
    await bob.stop();
    await waitFor(async () => (await alice.client.peers()).length === 0, 'the departure', 3_000);
  });

  it('an abruptly killed peer expires from the list', async (ctx) => {
    const discoveryPort = String(40_000 + Math.floor(Math.random() * 20_000));
    const args = ['--loopback-discovery', '--discovery-port', discoveryPort];
    const [alice, bob] = await Promise.all([startPeer('Alice', args), startPeer('Bob', args)]);
    try {
      await waitFor(async () => (await alice.client.peers()).length === 1, 'discovery', 8_000);
    } catch (error) {
      if (STRICT) throw error;
      ctx.skip(`loopback multicast did not deliver on ${process.platform}`);
      return;
    }
    await bob.kill();
    const started = Date.now();
    await waitFor(
      async () => (await alice.client.peers()).length === 0,
      'the peer to expire',
      14_000,
    );
    // No departure was sent, so this is the TTL at work, not a goodbye message.
    expect(Date.now() - started).toBeGreaterThan(5_000);
  });
});
