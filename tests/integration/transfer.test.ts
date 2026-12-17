import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TERMINAL,
  cleanup,
  cliProcess,
  listDir,
  makeFixture,
  runCli,
  sha256File,
  startPeer,
  tempDir,
  waitFor,
  waitForOffer,
  waitForSend,
  type TestPeer,
} from './harness.js';

const MIB = 1024 * 1024;
const LARGE = process.env.WIREHOP_LARGE === '1';

afterEach(cleanup);

async function pair(receiverArgs: string[] = []): Promise<{ alice: TestPeer; bob: TestPeer }> {
  const [alice, bob] = await Promise.all([startPeer('Alice'), startPeer('Bob', receiverArgs)]);
  await alice.client.connect('127.0.0.1', bob.status.peerPort);
  return { alice, bob };
}

describe('two CLI peers on loopback', () => {
  it.each([
    ['a zero-byte file', 0],
    ['a 1 MiB file', MIB],
    ['a 64 MiB file', 64 * MIB],
  ])('transfers %s with exact size and SHA-256 after explicit acceptance', async (_label, size) => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'sample.bin', size);

    const send = cliProcess(alice.home, ['send', '--peer', bob.status.deviceId, fixture.path]);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');
    expect(offer).toMatchObject({ senderName: 'Alice', totalBytes: size });
    expect(offer.files[0]).toMatchObject({ name: 'sample.bin', size, sha256: fixture.sha256 });
    // Nothing is written while the offer is merely pending.
    expect(await listDir(bob.outDir)).toEqual([]);

    const accepted = await runCli(bob.home, ['accept', offer.offerId.slice(0, 8)]);
    expect(accepted.code).toBe(0);

    const result = await send.result;
    expect(result.stderr + result.stdout).toContain('completed');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`(${size} bytes)`);
    expect(result.stdout).toContain(fixture.sha256);

    const received = join(bob.outDir, 'sample.bin');
    expect(await listDir(bob.outDir)).toEqual(['sample.bin']);
    expect((await stat(received)).size).toBe(size);
    expect(await sha256File(received)).toBe(fixture.sha256);

    const final = (await bob.client.offers())[0];
    expect(final).toMatchObject({ state: 'completed', bytesReceived: size });
    expect((await alice.client.sends())[0]).toMatchObject({ state: 'completed', bytesSent: size });
  });

  it.runIf(LARGE)(
    'transfers a 1 GiB file (set WIREHOP_LARGE=1)',
    async () => {
      const { alice, bob } = await pair();
      const size = 1024 * MIB;
      const fixture = await makeFixture(await tempDir('src'), 'large.bin', size);
      const send = cliProcess(alice.home, ['send', '--peer', bob.status.deviceId, fixture.path]);
      const offer = await waitForOffer(bob, (o) => o.state === 'offered');
      await bob.client.accept(offer.offerId);
      const result = await send.result;
      expect(result.code).toBe(0);
      const received = join(bob.outDir, 'large.bin');
      expect((await stat(received)).size).toBe(size);
      expect(await sha256File(received)).toBe(fixture.sha256);
      // Printed for reference; not asserted, because it depends on the machine.
      console.log(`[1 GiB] ${result.stdout.trim().split('\n')[0]}`);
    },
    300_000,
  );

  it('writes nothing when the receiver rejects', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'unwanted.bin', MIB);

    const send = cliProcess(alice.home, ['send', '--peer', bob.status.deviceId, fixture.path]);
    const offer = await waitForOffer(bob);
    expect((await runCli(bob.home, ['reject', offer.offerId])).code).toBe(0);

    const result = await send.result;
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('rejected');
    expect(result.stdout).toContain('rejected by receiver');
    expect(await listDir(bob.outDir)).toEqual([]);
    expect((await alice.client.sends())[0]).toMatchObject({ state: 'rejected', bytesSent: 0 });
  });

  it('writes nothing when the offer expires undecided', async () => {
    const { alice, bob } = await pair(['--offer-ttl-ms', '400']);
    const fixture = await makeFixture(await tempDir('src'), 'ignored.bin', MIB);

    const result = await runCli(alice.home, ['send', '--peer', bob.status.deviceId, fixture.path]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('expired');
    expect((await bob.client.offers())[0]).toMatchObject({
      state: 'expired',
      reason: 'offer expired before it was accepted',
    });
    expect(await listDir(bob.outDir)).toEqual([]);
    // Too late to change one's mind.
    expect((await runCli(bob.home, ['accept', (await bob.client.offers())[0]!.offerId])).code).toBe(
      1,
    );
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('keeps both files when the same name arrives twice', async () => {
    const { alice, bob } = await pair();
    const dir = await tempDir('src');
    const first = await makeFixture(dir, 'photo.jpg', 2000);
    await sendAndAccept(alice, bob, first.path);
    const second = await makeFixture(dir, 'photo.jpg', 3000);
    await sendAndAccept(alice, bob, second.path);

    expect(await listDir(bob.outDir)).toEqual(['photo (1).jpg', 'photo.jpg']);
    expect(await sha256File(join(bob.outDir, 'photo.jpg'))).toBe(first.sha256);
    expect(await sha256File(join(bob.outDir, 'photo (1).jpg'))).toBe(second.sha256);
  });

  it('does not overwrite a file the user already had', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'notes.txt', 500);
    await sendAndAccept(alice, bob, fixture.path);
    // The first copy is now "the user's file"; send again.
    await sendAndAccept(alice, bob, fixture.path);
    expect(await listDir(bob.outDir)).toEqual(['notes (1).txt', 'notes.txt']);
  });

  it('lets the sender cancel a pending offer', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'changed-my-mind.bin', MIB);
    const send = await alice.client.send(bob.status.deviceId, fixture.path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');

    const cancelled = await runCli(alice.home, ['cancel', send.id]);
    expect(cancelled.code).toBe(0);
    expect(await alice.client.getSend(send.id)).toMatchObject({
      state: 'cancelled',
      reason: 'cancelled by sender',
    });
    expect((await bob.client.offers())[0]).toMatchObject({
      offerId: offer.offerId,
      state: 'cancelled',
      reason: 'cancelled by sender',
    });
    // Accepting a withdrawn offer is refused, and nothing is written.
    expect((await runCli(bob.home, ['accept', offer.offerId])).code).toBe(1);
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('tells the sender when the receiver cancels a pending offer', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'withdrawn.bin', MIB);
    const send = await alice.client.send(bob.status.deviceId, fixture.path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');
    await bob.client.cancelOffer(offer.offerId);
    const final = await waitForSend(alice, send.id, (s) => TERMINAL.has(s.state));
    expect(final).toMatchObject({ state: 'cancelled', reason: 'cancelled by receiver' });
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('fails cleanly for a missing file, a directory and an unknown peer', async () => {
    const { alice, bob } = await pair();
    const dir = await tempDir('src');

    const missing = await runCli(alice.home, [
      'send',
      '--peer',
      bob.status.deviceId,
      join(dir, 'nope.bin'),
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain('source file not found');

    const directory = await runCli(alice.home, ['send', '--peer', bob.status.deviceId, dir]);
    expect(directory.code).toBe(1);
    expect(directory.stdout).toContain('not a regular file');

    const fixture = await makeFixture(dir, 'ok.bin', 10);
    const unknown = await runCli(alice.home, ['send', '--peer', 'ffffffff', fixture.path]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('NOT_FOUND');

    expect(await bob.client.offers()).toEqual([]);
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('refuses to upload a source that changed after it was offered', async () => {
    const { alice, bob } = await pair();
    const dir = await tempDir('src');
    const path = join(dir, 'draft.txt');
    await writeFile(path, 'first version');
    const send = await alice.client.send(bob.status.deviceId, path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');

    await writeFile(path, 'second version, longer than the first');
    await bob.client.accept(offer.offerId);

    const final = await waitForSend(alice, send.id, (s) => TERMINAL.has(s.state));
    expect(final).toMatchObject({ state: 'failed', bytesSent: 0 });
    expect(final.reason).toContain('source file changed');
    // The receiver is told, rather than left waiting for an upload.
    await waitFor(
      async () => (await bob.client.offers())[0]?.state === 'cancelled',
      'receiver to see the cancellation',
    );
    expect(await listDir(bob.outDir)).toEqual([]);
  });

  it('reports the receiver as unreachable when it has gone away', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'orphan.bin', 1000);
    await bob.stop();
    const result = await runCli(alice.home, ['send', '--peer', bob.status.deviceId, fixture.path]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('failed');
  });

  it('survives an abrupt sender death mid-transfer without leaving a corrupt file', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'big.bin', 256 * MIB);
    await alice.client.send(bob.status.deviceId, fixture.path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');
    await bob.client.accept(offer.offerId);

    // Kill the sender as soon as bytes are flowing. Loopback is fast, so the
    // transfer may occasionally finish first; both outcomes must be safe.
    await waitFor(async () => {
      const current = (await bob.client.offers())[0];
      return current && (current.bytesReceived > 0 || TERMINAL.has(current.state));
    }, 'the upload to start');
    await alice.kill();

    const final = await waitFor(async () => {
      const current = (await bob.client.offers())[0];
      return current && TERMINAL.has(current.state) ? current : undefined;
    }, 'the receiver to settle');
    const files = await listDir(bob.outDir);
    if (final.state === 'completed') {
      expect(files).toEqual(['big.bin']);
      expect(await sha256File(join(bob.outDir, 'big.bin'))).toBe(fixture.sha256);
    } else {
      expect(final.state).toBe('failed');
      expect(final.reason).toBe('connection lost before the upload completed');
      // No final file and no leftover temporary file.
      expect(files).toEqual([]);
    }
    console.log(`[sender killed mid-transfer] receiver ended ${final.state}`);
  });

  it('removes the partial file when the receiver shuts down gracefully mid-transfer', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'big.bin', 256 * MIB);
    const send = await alice.client.send(bob.status.deviceId, fixture.path);
    const offer = await waitForOffer(bob, (o) => o.state === 'offered');
    await bob.client.accept(offer.offerId);
    await waitForSend(alice, send.id, (s) => s.bytesSent > 0 || TERMINAL.has(s.state));
    await bob.stop();

    const final = await waitForSend(alice, send.id, (s) => TERMINAL.has(s.state));
    const files = await listDir(bob.outDir);
    if (final.state === 'completed') {
      expect(files).toEqual(['big.bin']);
      expect(await sha256File(join(bob.outDir, 'big.bin'))).toBe(fixture.sha256);
    } else {
      expect(final.state).toBe('failed');
      expect(files).toEqual([]);
    }
    console.log(
      `[receiver stopped mid-transfer] sender ended ${final.state}: ${final.reason ?? ''}`,
    );
  });
});

async function sendAndAccept(alice: TestPeer, bob: TestPeer, path: string): Promise<void> {
  const send = await alice.client.send(bob.status.deviceId, path);
  const offer = await waitForOffer(bob, (o) => o.state === 'offered');
  await bob.client.accept(offer.offerId);
  const final = await waitForSend(alice, send.id, (s) => TERMINAL.has(s.state));
  expect(final.state).toBe('completed');
}

describe('daemon lifecycle', () => {
  it('binds to loopback, keeps discovery off and stores its state owner-only by default', async () => {
    const peer = await startPeer('Solo');
    expect(peer.status).toMatchObject({
      peerHost: '127.0.0.1',
      mode: 'loopback',
      discovery: 'off',
    });
    expect(peer.logs()).not.toContain('WARNING');
    if (process.platform !== 'win32') {
      expect((await stat(join(peer.home, 'daemon.json'))).mode & 0o777).toBe(0o600);
      expect((await stat(peer.home)).mode & 0o777).toBe(0o700);
    }
  });

  it('never logs credentials', async () => {
    const { alice, bob } = await pair();
    const fixture = await makeFixture(await tempDir('src'), 'quiet.bin', 1000);
    await sendAndAccept(alice, bob, fixture.path);
    const { readDaemonFile } = await import('@wirehop/core');
    for (const peer of [alice, bob]) {
      const file = await readDaemonFile(peer.home);
      expect(file).toBeDefined();
      expect(peer.logs()).not.toContain(file!.controlToken);
      expect(peer.logs()).not.toMatch(/Bearer|sessionToken|offerSecret/);
    }
  });

  it('refuses non-loopback peers unless --insecure-dev-lan was given', async () => {
    const peer = await startPeer('Careful');
    // 192.0.2.0/24 is reserved for documentation; nothing is contacted.
    const result = await runCli(peer.home, ['connect', '192.0.2.1:53318']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--insecure-dev-lan');
    expect(await peer.client.peers()).toEqual([]);
  });

  it('refuses a second daemon on the same home and removes daemon.json on stop', async () => {
    const peer = await startPeer('Only');
    const second = await runCli(peer.home, ['start', '--port', '0', '--out', peer.outDir]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('already running');

    expect((await runCli(peer.home, ['stop'])).code).toBe(0);
    await waitFor(() => peer.process.exitCode !== null, 'the daemon to exit');
    expect(peer.process.exitCode).toBe(0);
    expect(await listDir(peer.home)).toEqual(['identity.json']);
    const after = await runCli(peer.home, ['peers']);
    expect(after.code).toBe(1);
    expect(after.stderr).toContain('no WireHop daemon is running');
  });

  it('reports a killed daemon as not running, and lets a new one start', async () => {
    const peer = await startPeer('Doomed');
    await peer.kill();
    // The kill gave the daemon no chance to clean up after itself.
    expect(await listDir(peer.home)).toContain('daemon.json');

    const result = await runCli(peer.home, ['peers']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('no WireHop daemon is running');

    const again = cliProcess(peer.home, ['start', '--port', '0', '--out', peer.outDir]);
    const { ControlClient } = await import('@wirehop/core');
    await waitFor(
      () =>
        ControlClient.fromHome(peer.home)
          .then((client) => client.status())
          .catch(() => undefined),
      'the replacement daemon',
    );
    expect((await runCli(peer.home, ['stop'])).code).toBe(0);
    expect((await again.result).code).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'shuts down cleanly when its terminal closes (SIGHUP)',
    async () => {
      const peer = await startPeer('Hangup');
      peer.process.kill('SIGHUP');
      await waitFor(() => peer.process.exitCode !== null, 'the daemon to exit');
      expect(peer.process.exitCode).toBe(0);
      expect(await listDir(peer.home)).toEqual(['identity.json']);
    },
  );

  it('keeps the same device id across restarts', async () => {
    const first = await startPeer('Stable');
    const id = first.status.deviceId;
    await first.stop();
    const again = cliProcess(first.home, ['start', '--port', '0', '--out', first.outDir, '--json']);
    const status = await waitFor(async () => {
      const { ControlClient } = await import('@wirehop/core');
      return ControlClient.fromHome(first.home)
        .then((client) => client.status())
        .catch(() => undefined);
    }, 'the restarted daemon');
    expect(status.deviceId).toBe(id);
    expect((await runCli(first.home, ['stop'])).code).toBe(0);
    expect((await again.result).code).toBe(0);
  });

  it('prints usage errors without touching a daemon', async () => {
    const home = await tempDir('nohome');
    expect((await runCli(home, ['--help'])).stdout).toContain('Usage: wirehop');
    const unknownCommand = await runCli(home, ['frobnicate']);
    expect(unknownCommand.code).toBe(2);
    expect(unknownCommand.stderr).toContain('unknown command');
    const unknownFlag = await runCli(home, ['peers', '--bogus']);
    expect(unknownFlag.code).toBe(2);
    const missingArgument = await runCli(home, ['send', 'file.bin']);
    expect(missingArgument.code).toBe(2);
    expect(missingArgument.stderr).toContain('--peer');
  });
});
