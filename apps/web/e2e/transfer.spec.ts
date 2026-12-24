import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { showPaired, showTextEntry } from './ui.js';

// Offers, consent and transfer between two browser profiles, through the built page with its
// content security policy. File contents are random bytes made for each test.

async function device(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera'], acceptDownloads: true });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('show-code')).toBeEnabled();
  return page;
}

async function shownCode(page: Page): Promise<string> {
  const code = page.getByTestId('my-code');
  await expect(code).toHaveValue(/^\{.+\}$/);
  return code.inputValue();
}

async function paste(page: Page, text: string): Promise<void> {
  await showTextEntry(page);
  await page.getByTestId('paste-code').fill(text);
  await page.getByTestId('use-paste').click();
}

async function connect(first: Page, second: Page): Promise<void> {
  await first.getByTestId('show-code').click();
  await paste(second, await shownCode(first));
  await paste(first, await shownCode(second));
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'connected');
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'connected');
}

async function pairedDevices(browser: Browser): Promise<{ sender: Page; receiver: Page }> {
  const sender = await device(browser);
  const receiver = await device(browser);
  await connect(sender, receiver);
  await sender.getByTestId('pair').click();
  await receiver.getByTestId('pair').click();
  await expect(sender.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');
  await expect(receiver.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');
  return { sender, receiver };
}

async function offer(page: Page, name: string, content: Buffer): Promise<void> {
  await page
    .getByTestId('file-input')
    .setInputFiles({ name, mimeType: 'application/octet-stream', buffer: content });
  await page.getByTestId('send-file').click();
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

async function saved(page: Page): Promise<{ name: string; content: Buffer }> {
  const link = page.getByTestId('save-file');
  await expect(link).toHaveAttribute('href', /^blob:/);
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  return { name: download.suggestedFilename(), content: await readFile(await download.path()) };
}

for (const [label, size] of [
  ['an empty file', 0],
  ['a small file', 1234],
  ['a file several windows long', 20 * 1024 * 1024],
] as const) {
  test(`${label} arrives intact after the receiver accepts`, async ({ browser }) => {
    const { sender, receiver } = await pairedDevices(browser);
    const content = randomBytes(size);
    await offer(sender, 'synthetic test file.bin', content);

    // Consent: the receiver is asked, and nothing is received until it says yes.
    await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'offered');
    await expect(receiver.getByTestId('incoming-text')).toContainText('synthetic test file.bin');
    await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'offered');
    await expect(receiver.locator('#received-box')).toBeHidden();

    await receiver.getByTestId('incoming-accept').click();
    await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'completed', {
      timeout: 60_000,
    });
    await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'completed');
    await expect(receiver.getByTestId('received-list').locator('li')).toHaveCount(1);

    const file = await saved(receiver);
    expect(file.name).toBe('synthetic test file.bin');
    expect(file.content.byteLength).toBe(size);
    expect(sha256(file.content)).toBe(sha256(content));

    await receiver.getByTestId('remove-file').click();
    await expect(receiver.locator('#received-box')).toBeHidden();
  });
}

test('a declined offer sends nothing', async ({ browser }) => {
  const { sender, receiver } = await pairedDevices(browser);
  await offer(sender, 'unwanted.bin', randomBytes(5000));
  await receiver.getByTestId('incoming-decline').click();
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-reason', 'declined');
  await expect(sender.getByTestId('outgoing-text')).toContainText(/declined/i);
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-reason', 'declined');
  await expect(receiver.locator('#received-box')).toBeHidden();
});

test('a withdrawn offer can no longer be accepted', async ({ browser }) => {
  const { sender, receiver } = await pairedDevices(browser);
  await offer(sender, 'second thoughts.bin', randomBytes(5000));
  await expect(receiver.getByTestId('incoming-accept')).toBeVisible();
  await sender.getByTestId('outgoing-cancel').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-reason', 'cancelled-there');
  await expect(receiver.getByTestId('incoming-accept')).toBeHidden();
  await expect(receiver.locator('#received-box')).toBeHidden();
});

test('a device that is not paired cannot offer, and is not shown a way to', async ({ browser }) => {
  const one = await device(browser);
  const two = await device(browser);
  await connect(one, two);
  await expect(one.locator('#send-form')).toBeHidden();
  await expect(one.getByTestId('transfer-note')).toContainText(/pair with the other device/i);
});

test('an offer from a device this one has not paired with is refused without asking', async ({
  browser,
}) => {
  const sender = await device(browser);
  const receiver = await device(browser);
  await connect(sender, receiver);
  // Only the sender has confirmed; the receiver has not.
  await sender.getByTestId('pair').click();
  await expect(sender.getByTestId('transfer-note')).toContainText(/will refuse files/i);
  await offer(sender, 'pushy.bin', randomBytes(100));
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-reason', 'not-paired');
  await expect(receiver.getByTestId('incoming')).toBeHidden();
  await expect(receiver.locator('#received-box')).toBeHidden();
});

test('unpairing withdraws a waiting offer', async ({ browser }) => {
  const { sender, receiver } = await pairedDevices(browser);
  await offer(sender, 'pending.bin', randomBytes(100));
  await expect(receiver.getByTestId('incoming-accept')).toBeVisible();
  await showPaired(receiver);
  await receiver.getByTestId('unpair').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-reason', 'unpaired');
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-reason', 'cancelled-there');
});

test('a dropped connection ends a waiting offer on the other device', async ({ browser }) => {
  const { sender, receiver } = await pairedDevices(browser);
  await offer(sender, 'interrupted.bin', randomBytes(100));
  await expect(receiver.getByTestId('incoming-accept')).toBeVisible();
  await sender.getByTestId('reset').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-reason', 'link-lost', {
    timeout: 20_000,
  });
  await expect(receiver.getByTestId('incoming-accept')).toBeHidden();
});

test('a browser without a private file system receives into memory', async ({ browser }) => {
  const sender = await device(browser);
  const context = await browser.newContext({ permissions: ['camera'], acceptDownloads: true });
  await context.addInitScript(() => {
    Object.defineProperty(navigator.storage, 'getDirectory', {
      value: () => Promise.reject(new Error('not available in this test')),
    });
  });
  const receiver = await context.newPage();
  await receiver.goto('/');
  await expect(receiver.getByTestId('show-code')).toBeEnabled();
  await connect(sender, receiver);
  await sender.getByTestId('pair').click();
  await receiver.getByTestId('pair').click();
  await expect(sender.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');

  const content = randomBytes(700_000);
  await offer(sender, 'in memory.bin', content);
  await receiver.getByTestId('incoming-accept').click();
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'completed');
  const file = await saved(receiver);
  expect(sha256(file.content)).toBe(sha256(content));
});

test('several files chosen together are accepted once and each arrive intact', async ({
  browser,
}) => {
  const { sender, receiver } = await pairedDevices(browser);
  const files = [
    { name: 'one.bin', content: randomBytes(300_000) },
    { name: 'empty.txt', content: Buffer.alloc(0) },
    { name: 'three.bin', content: randomBytes(5 * 1024 * 1024) },
  ];
  await sender.getByTestId('file-input').setInputFiles(
    files.map((file) => ({
      name: file.name,
      mimeType: 'application/octet-stream',
      buffer: file.content,
    })),
  );
  await sender.getByTestId('send-file').click();

  // One question, with the number of files and the total size in it.
  await expect(receiver.getByTestId('incoming-text')).toContainText(
    /wants to send 3 files, 5\.3 MiB in total\. The first is "one\.bin"/,
  );
  await expect(receiver.getByTestId('incoming-accept')).toHaveText('Accept all 3');
  await expect(sender.getByTestId('outgoing-text')).toContainText(/Offered 3 files/);
  await receiver.getByTestId('incoming-accept').click();

  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'completed');
  await expect(sender.getByTestId('outgoing-text')).toContainText(/Sent all 3 files/);
  await expect(receiver.getByTestId('incoming-text')).toContainText(/Received all 3 files/);
  // The receiver was never asked again.
  await expect(receiver.getByTestId('incoming-accept')).toBeHidden();

  const items = receiver.getByTestId('received-list').locator('li');
  await expect(items).toHaveCount(3);
  for (const [index, file] of files.entries()) {
    const item = items.nth(index);
    await expect(item).toContainText(file.name);
    const link = item.getByTestId('save-file');
    await expect(link).toHaveAttribute('href', /^blob:/);
    const [download] = await Promise.all([receiver.waitForEvent('download'), link.click()]);
    expect(download.suggestedFilename()).toBe(file.name);
    expect(sha256(await readFile(await download.path()))).toBe(sha256(file.content));
  }
});

test('declining a batch sends none of its files', async ({ browser }) => {
  const { sender, receiver } = await pairedDevices(browser);
  await sender.getByTestId('file-input').setInputFiles([
    { name: 'a.bin', mimeType: 'application/octet-stream', buffer: randomBytes(1000) },
    { name: 'b.bin', mimeType: 'application/octet-stream', buffer: randomBytes(1000) },
  ]);
  await sender.getByTestId('send-file').click();
  await expect(receiver.getByTestId('incoming-accept')).toHaveText('Accept all 2');
  await receiver.getByTestId('incoming-decline').click();
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-reason', 'declined');
  await expect(sender.getByTestId('outgoing-text')).toContainText(/files after it were not sent/);
  await expect(receiver.locator('#received-box')).toBeHidden();
});
