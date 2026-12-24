import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { showPaired } from './ui.js';

// Paired devices connect again without a code: both ask the relay for the meeting named after
// the pair.

const FINGERPRINT = /^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/;

async function device(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera'], acceptDownloads: true });
  // Lets a test cut the direct link from outside, as a network drop would, without the page
  // being told first.
  await context.addInitScript(() => {
    const links: RTCPeerConnection[] = [];
    const Original = RTCPeerConnection;
    class Tracked extends Original {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        links.push(this);
      }
    }
    window.RTCPeerConnection = Tracked;
    (window as unknown as { cutLink: () => void }).cutLink = () => links.at(-1)?.close();
  });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
  return page;
}

async function connected(...pages: Page[]): Promise<void> {
  for (const page of pages)
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'connected');
}

/** Connects two devices with a room code, pairs them on both sides and disconnects them. */
async function pair(first: Page, second: Page, names: [string, string]): Promise<void> {
  await first.getByTestId('host').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'waiting');
  await second
    .getByTestId('join-code')
    .fill((await first.getByTestId('room-code').textContent()) ?? '');
  await second.getByTestId('join').click();
  await connected(first, second);
  await first.getByTestId('peer-name').fill(names[1]);
  await first.getByTestId('pair').click();
  await second.getByTestId('peer-name').fill(names[0]);
  await second.getByTestId('pair').click();
  await expect(first.getByTestId('their-trust')).toContainText(/has paired with this one/i);
  await expect(second.getByTestId('their-trust')).toContainText(/has paired with this one/i);
}

async function disconnect(...pages: Page[]): Promise<void> {
  for (const page of pages) {
    // A device that noticed the other one leave is already waiting to meet it again.
    await page.getByTestId('reset').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'idle');
  }
}

/** Offers 96 MiB of random bytes, from a file because the test runner caps in-memory files. */
async function offerLargeFile(page: Page): Promise<Buffer> {
  const content = randomBytes(96 * 1024 * 1024);
  const path = test.info().outputPath('film.bin');
  await writeFile(path, content);
  await page.getByTestId('file-input').setInputFiles(path);
  await page.getByTestId('send-file').click();
  return content;
}

function connectButton(page: Page, name: string) {
  return page
    .getByTestId('trusted-list')
    .locator('li', { hasText: name })
    .getByTestId('connect-paired');
}

test('paired devices connect again with a tap on each and no code', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  await pair(first, second, ['Alpha', 'Beta']);
  await disconnect(first, second);

  await showPaired(first);
  await connectButton(first, 'Beta').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'waiting');
  await expect(first.getByTestId('status')).toContainText('Waiting for "Beta"');
  // No code is shown: there is nothing to scan or type.
  await expect(first.locator('#room-box')).toBeHidden();
  await expect(first.locator('#code-box')).toBeHidden();

  await showPaired(second);
  await connectButton(second, 'Alpha').click();
  await connected(first, second);
  await expect(first.getByTestId('peer-trust')).toContainText('Paired on this device as "Beta"');
  await expect(second.getByTestId('peer-trust')).toContainText('Paired on this device as "Alpha"');
  await expect(first.getByTestId('details')).toContainText('relay meeting as host');
  await expect(second.getByTestId('details')).toContainText('relay meeting as guest');
});

test('pairings survive a reload, and a device whose link dropped waits to meet again', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await pair(first, second, ['Alpha', 'Beta']);

  // The first device goes away without warning. The second notices and waits for it by itself.
  await first.reload();
  await expect(first.getByTestId('device-id')).toHaveText(FINGERPRINT);
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'waiting', {
    timeout: 20_000,
  });
  await expect(second.getByTestId('status')).toContainText('Waiting for "Alpha"');
  await expect(second.getByTestId('details')).toContainText('meeting the paired device again');

  // One tap on the device that came back is enough.
  await showPaired(first);
  await connectButton(first, 'Beta').click();
  await connected(first, second);
  await expect(second.getByTestId('peer-trust')).toContainText('Paired on this device as "Alpha"');
});

test('a device that is not paired does not wait to meet again when the link drops', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.getByTestId('host').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'waiting');
  await second
    .getByTestId('join-code')
    .fill((await first.getByTestId('room-code').textContent()) ?? '');
  await second.getByTestId('join').click();
  await connected(first, second);
  await first.getByTestId('reset').click();
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'failed', {
    timeout: 20_000,
  });
  await expect(second.getByTestId('trusted-list').locator('li')).toHaveCount(0);
});

test('a different device that turns up at the meeting is refused', async ({ browser }) => {
  test.setTimeout(60_000);
  const first = await device(browser);
  const second = await device(browser);
  const third = await device(browser);
  await pair(first, second, ['Alpha', 'Beta']);
  await disconnect(first, second);
  await pair(first, third, ['Alpha', 'Gamma']);
  await disconnect(first, third);

  // The meeting name is no secret. Learn the one for Alpha and Beta, then end that meeting.
  const asked = second.waitForRequest(/\/relay\/rooms\/[A-Z2-7]{52}\/meet$/);
  await showPaired(second);
  await connectButton(second, 'Alpha').click();
  const name = /rooms\/([A-Z2-7]{52})\/meet/.exec((await asked).url())?.[1] ?? '';
  expect(name).toHaveLength(52);
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'waiting');
  await disconnect(second);

  // Gamma, a real device with its own key, goes to that meeting instead of its own.
  await third.route(/\/relay\/rooms\/[A-Z2-7]{52}(\/|$)/, (route) =>
    route.continue({
      url: route
        .request()
        .url()
        .replace(/rooms\/[A-Z2-7]{52}/, `rooms/${name}`),
    }),
  );
  await showPaired(third);
  await connectButton(third, 'Alpha').click();
  await expect(third.getByTestId('status')).toHaveAttribute('data-state', 'waiting');

  // Alpha asks for Beta and finds Gamma there. The key check tells them apart.
  await showPaired(first);
  await connectButton(first, 'Beta').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(first.getByTestId('status')).toContainText(/a different device answered/i);
  await expect(first.locator('#peer-box')).toBeHidden();
  await expect(first.locator('#transfer-box')).toBeHidden();
  await expect(first.getByTestId('host')).toBeEnabled();
});

test('unpairing removes the way to connect without a code', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  await pair(first, second, ['Alpha', 'Beta']);
  await disconnect(first, second);
  await showPaired(first);
  await first.getByTestId('unpair').click();
  await expect(first.getByTestId('trusted-list').locator('li')).toHaveCount(0);
  await expect(first.getByTestId('connect-paired')).toHaveCount(0);
});

test('a transfer interrupted by a dropped link continues by itself and arrives intact', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const sender = await device(browser);
  const receiver = await device(browser);
  await pair(sender, receiver, ['Alpha', 'Beta']);

  const content = await offerLargeFile(sender);
  await receiver.getByTestId('incoming-accept').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'transferring');
  await expect(receiver.getByTestId('incoming-text')).toContainText(/MiB so far/);

  // The link is cut under both pages. Nobody touches either device from here on.
  await sender.evaluate(() => (window as unknown as { cutLink: () => void }).cutLink());
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'paused');
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'paused', {
    timeout: 30_000,
  });
  const pausedAt = (await receiver.getByTestId('incoming-text').textContent()) ?? '';
  expect(pausedAt).toMatch(/paused at \d/);
  expect(pausedAt).not.toContain('paused at 0 bytes');

  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'completed', {
    timeout: 90_000,
  });
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'completed');
  await connected(sender, receiver);
  for (const page of [sender, receiver])
    await expect(page.getByTestId('details')).toContainText('meeting the paired device again');

  const link = receiver.getByTestId('save-file');
  await expect(link).toHaveAttribute('href', /^blob:/);
  const [download] = await Promise.all([receiver.waitForEvent('download'), link.click()]);
  const received = await readFile(await download.path());
  expect(received.byteLength).toBe(content.byteLength);
  expect(createHash('sha256').update(received).digest('hex')).toBe(
    createHash('sha256').update(content).digest('hex'),
  );
  // Exactly one file: the interrupted one was continued, not started over next to itself.
  await expect(receiver.getByTestId('received-list').locator('li')).toHaveCount(1);
});

test('cancelling a paused transfer deletes the partial file', async ({ browser }) => {
  test.setTimeout(90_000);
  const sender = await device(browser);
  const receiver = await device(browser);
  await pair(sender, receiver, ['Alpha', 'Beta']);
  await offerLargeFile(sender);
  await receiver.getByTestId('incoming-accept').click();
  await expect(receiver.getByTestId('incoming-text')).toContainText(/MiB so far/);

  // The receiver's network is gone for good: it cannot reach the relay either.
  await receiver.route('**/relay/**', (route) => route.abort());
  await receiver.evaluate(() => (window as unknown as { cutLink: () => void }).cutLink());
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'paused');
  await expect(receiver.getByTestId('status')).toContainText(/could not be reached/i);

  await receiver.getByTestId('incoming-cancel').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'stopped');
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-reason', 'cancelled-here');
  const left = await receiver.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('incoming');
    const names: string[] = [];
    for await (const name of directory.keys()) names.push(name);
    return names.filter((name) => name.endsWith('.part'));
  });
  expect(left).toEqual([]);
  await expect(receiver.getByTestId('received-list').locator('li')).toHaveCount(0);
});
