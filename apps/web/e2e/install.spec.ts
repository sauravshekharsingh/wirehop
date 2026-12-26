import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { showTextEntry } from './ui.js';

// The page is saved on the device and opens with no server, and where
// there is no relay it offers only what needs none.

const FINGERPRINT = /^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/;

async function open(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
  return page;
}

/** A device whose page was served by a host of plain files: no relay answers there. */
async function withoutRelay(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    permissions: ['camera'],
    acceptDownloads: true,
    serviceWorkers: 'block',
  });
  // Such a host answers an unknown path with an error page, or with the page itself.
  await context.route('**/relay/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>x</title>',
    }),
  );
  // Lets a test cut every direct link from outside, as a network drop would.
  await context.addInitScript(() => {
    const links: RTCPeerConnection[] = [];
    const Original = RTCPeerConnection;
    class Tracked extends Original {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        links.push(this);
      }
    }
    Tracked.generateCertificate = Original.generateCertificate.bind(Original);
    window.RTCPeerConnection = Tracked;
    (window as unknown as { cutLinks: () => void }).cutLinks = () => {
      for (const link of links.splice(0)) link.close();
    };
  });
  return open(context);
}

async function shownCode(page: Page): Promise<string> {
  const code = page.getByTestId('my-code');
  // Hidden, the box still holds the code of an earlier exchange.
  await expect(page.locator('#code-box')).toBeVisible();
  await expect(code).toHaveValue(/^\{.+\}$/);
  return code.inputValue();
}

async function paste(page: Page, text: string): Promise<void> {
  await showTextEntry(page);
  await page.getByTestId('paste-code').fill(text);
  await page.getByTestId('use-paste').click();
}

async function exchangeCodes(first: Page, second: Page): Promise<void> {
  await first.getByTestId('show-code').click();
  await paste(second, await shownCode(first));
  await paste(first, await shownCode(second));
  for (const page of [first, second])
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'connected');
}

test('the page names a manifest and icons that the server provides', async ({
  browser,
  request,
}) => {
  const page = await open(await browser.newContext());
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    'href',
    '/manifest.webmanifest',
  );

  const response = await request.get('/manifest.webmanifest');
  expect(response.headers()['content-type']).toContain('application/manifest+json');
  const manifest = (await response.json()) as {
    start_url: string;
    display: string;
    icons: { src: string; sizes: string }[];
  };
  expect(manifest.start_url).toBe('/');
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.map((icon) => icon.sizes)).toEqual(
    expect.arrayContaining(['192x192', '512x512']),
  );
  for (const icon of manifest.icons) {
    const image = await request.get(icon.src);
    expect(image.status()).toBe(200);
    expect(image.headers()['content-type']).toBe('image/png');
  }
});

test('the troubleshooting panel shows only when the page is opened as /debug', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await open(context);
  await expect(page.locator('#debug-box')).toBeHidden();
  await expect(page.getByText('Development build')).toHaveCount(0);

  for (const address of ['/debug', '/?debug']) {
    const asked = await context.newPage();
    await asked.goto(address);
    await expect(asked.getByTestId('device-id')).toHaveText(FINGERPRINT);
    await expect(asked.locator('#debug-box')).toBeVisible();
  }
});

test('the published scripts carry no source map', async ({ browser, request }) => {
  const page = await open(await browser.newContext());
  const scripts = await page
    .locator('script[src]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('src') ?? ''));
  expect(scripts.length).toBeGreaterThan(0);
  for (const src of scripts) {
    const script = await request.get(src);
    expect(script.status()).toBe(200);
    expect(await script.text()).not.toContain('sourceMappingURL');
    expect((await request.get(`${src}.map`)).status()).toBe(404);
  }
});

test('the worker is checked for changes on each visit and saves only the page itself', async ({
  request,
}) => {
  const worker = await request.get('/sw.js');
  expect(worker.status()).toBe(200);
  expect(worker.headers()['cache-control']).toBe('no-cache');
  const source = await worker.text();
  const files = JSON.parse(/const FILES = (\[.*\]);/.exec(source)?.[1] ?? '[]') as string[];
  // The page itself is saved under the address people open.
  expect(files).toContain('/');
  expect(files).not.toContain('/index.html');
  expect(files).toContain('/manifest.webmanifest');
  expect(files.some((file) => /^\/assets\/index-.+\.js$/.test(file))).toBe(true);
  expect(files.filter((file) => /\.map$|_headers|sw\.js/.test(file))).toEqual([]);
  // The settings for a host of plain files are not served as part of the page.
  expect((await request.get('/_headers')).status()).toBe(404);
});

test('once visited, the page opens and connects with the server out of reach', async ({
  browser,
}) => {
  const contexts = [
    await browser.newContext({ permissions: ['camera'] }),
    await browser.newContext({ permissions: ['camera'] }),
  ];
  const pages = [];
  for (const context of contexts) {
    const page = await open(context);
    await expect(page.getByTestId('offline-note')).toHaveAttribute('data-state', 'saved');
    await expect(page.getByTestId('offline-note')).toContainText(/opens without the internet/);
    pages.push(page);
  }
  const [first, second] = pages as [Page, Page];
  const id = await first.getByTestId('device-id').textContent();

  // Every request that leaves the browser now fails, as with the server switched off. The
  // test tool's own "offline" mode is not used because it also blocks direct links.
  for (const context of contexts) await context.route('**/*', (route) => route.abort());
  for (const page of pages) {
    await page.reload();
    await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
    // No relay can be found, so only the exchange of codes is offered.
    await expect(page.getByTestId('relay-box')).toBeHidden();
    await expect(page.getByTestId('show-code')).toBeEnabled();
  }
  // The same device as before: the key did not depend on the server either.
  await expect(first.getByTestId('device-id')).toHaveText(id ?? '');

  await exchangeCodes(first, second);
  await expect(first.getByTestId('peer-id')).toHaveText(
    (await second.getByTestId('device-id').textContent()) ?? '',
  );
});

test('with a relay, the connection service is offered beside the codes', async ({ browser }) => {
  const page = await open(await browser.newContext({ permissions: ['camera'] }));
  await expect(page.getByTestId('relay-box')).toBeVisible();
  await expect(page.getByTestId('host')).toBeEnabled();
  await expect(page.getByTestId('show-code')).toBeVisible();
  await expect(page.getByTestId('details')).not.toContainText('connection service not found');
});

test('without a relay, a dropped transfer continues once the devices exchange codes again', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const sender = await withoutRelay(browser);
  const receiver = await withoutRelay(browser);
  for (const page of [sender, receiver]) await expect(page.getByTestId('relay-box')).toBeHidden();

  await exchangeCodes(sender, receiver);
  await sender.getByTestId('peer-name').fill('Beta');
  await sender.getByTestId('pair').click();
  await receiver.getByTestId('peer-name').fill('Alpha');
  await receiver.getByTestId('pair').click();
  await expect(sender.getByTestId('their-trust')).toContainText(/has paired with this one/i);
  await expect(receiver.getByTestId('their-trust')).toContainText(/has paired with this one/i);
  // Connecting with no code needs a relay, so it is not offered.
  await expect(sender.getByTestId('trusted-list').locator('li')).toHaveCount(1);
  await expect(sender.getByTestId('connect-paired')).toBeHidden();

  const content = randomBytes(96 * 1024 * 1024);
  const path = test.info().outputPath('film.bin');
  await writeFile(path, content);
  await sender.getByTestId('file-input').setInputFiles(path);
  await sender.getByTestId('send-file').click();
  await receiver.getByTestId('incoming-accept').click();
  await expect(receiver.getByTestId('incoming-text')).toContainText(/MiB so far/);

  await sender.evaluate(() => (window as unknown as { cutLinks: () => void }).cutLinks());
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'paused');
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'paused', {
    timeout: 30_000,
  });
  // Nothing tries to meet: both devices say the link dropped and wait to be connected again.
  for (const page of [sender, receiver]) {
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'failed');
    await expect(page.getByTestId('status-detail')).toContainText(/connect again to carry on/i);
    await expect(page.getByTestId('details')).not.toContainText('meeting the paired device');
  }

  // No "Start again" in between: that would give the paused file up.
  await exchangeCodes(receiver, sender);
  await expect(sender.getByTestId('outgoing')).toHaveAttribute('data-state', 'completed', {
    timeout: 90_000,
  });
  await expect(receiver.getByTestId('incoming')).toHaveAttribute('data-state', 'completed');

  const link = receiver.getByTestId('save-file');
  const [download] = await Promise.all([receiver.waitForEvent('download'), link.click()]);
  const received = await readFile(await download.path());
  expect(createHash('sha256').update(received).digest('hex')).toBe(
    createHash('sha256').update(content).digest('hex'),
  );
  await expect(receiver.getByTestId('received-list').locator('li')).toHaveCount(1);
});
