import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { showTextEntry } from './ui.js';

// Two browser profiles stand in for two devices. Their setup codes travel through the relay
// that the preview server runs at the page's own origin.

const FINGERPRINT = /^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/;
const ROOM_CODE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

async function device(browser: Browser, path = '/'): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera'] });
  const page = await context.newPage();
  await page.goto(path);
  await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
  return page;
}

async function host(page: Page): Promise<string> {
  await page.getByTestId('host').click();
  await expect(page.getByTestId('room-code')).toHaveText(ROOM_CODE);
  await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'waiting');
  return (await page.getByTestId('room-code').textContent()) ?? '';
}

async function join(page: Page, code: string): Promise<void> {
  await page.getByTestId('join-code').fill(code);
  await page.getByTestId('join').click();
}

async function connected(...pages: Page[]): Promise<void> {
  for (const page of pages)
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'connected');
}

test('two devices connect with a typed room code', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  const code = await host(first);

  // Typed the way a person might: lower case, no dash.
  await join(second, code.replace('-', '').toLowerCase());
  await connected(first, second);

  // Identity still comes from the key check on the direct link, not from the relay.
  await expect(first.getByTestId('peer-id')).toHaveText(
    (await second.getByTestId('device-id').textContent()) ?? '',
  );
  await expect(second.getByTestId('peer-id')).toHaveText(
    (await first.getByTestId('device-id').textContent()) ?? '',
  );

  // Neither device showed a setup code, and the room is gone once the link is up.
  await expect(first.locator('#code-box')).toBeHidden();
  await expect(first.locator('#room-box')).toBeHidden();
  await expect(first.getByTestId('details')).toContainText('carrier: relay');
  for (const event of ['relay room opened', 'relay code received', 'relay code sent'])
    await expect(first.getByTestId('details')).toContainText(event);
  await expect(second.getByTestId('details')).toContainText('relay room joined');

  // The code cannot be used again.
  const third = await device(browser);
  await join(third, code);
  await expect(third.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(third.getByTestId('status')).toContainText(/no device is waiting/i);
});

test('opening the address from the QR code joins the room', async ({ browser }) => {
  const first = await device(browser);
  const code = (await host(first)).replace('-', '');
  const second = await device(browser, `/#j=${code}`);
  await connected(first, second);
  // The code does not stay in the address bar.
  expect(new URL(second.url()).hash).toBe('');
});

test('paired devices can send a file over a link made through the relay', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  await join(second, await host(first));
  await connected(first, second);
  for (const page of [first, second]) {
    await page.getByTestId('peer-name').fill('Other');
    await page.getByTestId('pair').click();
  }
  await expect(first.getByTestId('transfer-note')).toContainText(/accept/i);
  await first.getByTestId('file-input').setInputFiles({
    name: 'note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('synthetic test content'),
  });
  await first.getByTestId('send-file').click();
  await second.getByTestId('incoming-accept').click();
  await expect(first.getByTestId('outgoing')).toHaveAttribute('data-state', 'completed');
  await expect(second.getByTestId('incoming')).toHaveAttribute('data-state', 'completed');
});

test('a code nobody is waiting with, and a malformed one, are explained', async ({ browser }) => {
  const page = await device(browser);
  await join(page, '0000-0000');
  await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(page.getByTestId('status')).toContainText(/no device is waiting/i);
  await expect(page.getByTestId('host')).toBeEnabled();

  await join(page, 'abc');
  await expect(page.getByTestId('status')).toContainText(/not complete/i);
  await expect(page.getByTestId('host')).toBeEnabled();
});

test('a third device cannot enter a room that two are using', async ({ browser }) => {
  const first = await device(browser);
  const code = await host(first);
  // The second member joins but never sends anything, so the room stays open and full.
  const response = await first.request.post(`/relay/rooms/${code.replace('-', '')}/join`);
  expect(response.status()).toBe(200);

  const third = await device(browser);
  await join(third, code);
  await expect(third.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(third.getByTestId('status')).toContainText(/already using that code/i);
});

test('when the relay cannot be reached the page says so and the two-code way still works', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.route('**/relay/**', (route) => route.abort());
  await first.getByTestId('host').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(first.getByTestId('status')).toContainText(/could not be reached/i);
  await expect(first.getByTestId('status-detail')).toContainText(/show my code/i);

  await first.getByTestId('show-code').click();
  await expect(first.getByTestId('my-code')).toHaveValue(/^\{.+\}$/);
  await showTextEntry(second);
  await second.getByTestId('paste-code').fill(await first.getByTestId('my-code').inputValue());
  await second.getByTestId('use-paste').click();
  await expect(second.getByTestId('my-code')).toHaveValue(/^\{.+\}$/);
  await showTextEntry(first);
  await first.getByTestId('paste-code').fill(await second.getByTestId('my-code').inputValue());
  await first.getByTestId('use-paste').click();
  await connected(first, second);
  await expect(first.getByTestId('details')).toContainText('carrier: codes');
});

test('a host that gives up ends the room for the device that joins late', async ({ browser }) => {
  const first = await device(browser);
  const code = await host(first);
  await first.getByTestId('reset').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'idle');
  await expect(first.locator('#room-box')).toBeHidden();

  const second = await device(browser);
  await join(second, code);
  await expect(second.getByTestId('status')).toContainText(/no device is waiting/i);
});

test('the device that joined is told when the host leaves before answering', async ({
  browser,
}) => {
  const second = await device(browser);
  // A host that opens a room and never answers, as a page that lost its network might.
  const opened = await second.request.post('/relay/rooms');
  const room = (await opened.json()) as { code: string; token: string };
  await join(second, room.code);
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'connecting');
  await expect(second.getByTestId('details')).toContainText('relay code sent');

  // Then that host ends the room.
  const left = await second.request.delete(`/relay/rooms/${room.code}`, {
    headers: { authorization: `Bearer ${room.token}` },
  });
  expect(left.status()).toBe(204);
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(second.getByTestId('status')).toContainText(/stopped before connecting/i);
  await expect(second.getByTestId('host')).toBeEnabled();
});

test('a host that never answers is reported after the wait', async ({ browser }) => {
  test.setTimeout(60_000);
  const second = await device(browser);
  const opened = await second.request.post('/relay/rooms');
  const room = (await opened.json()) as { code: string };
  await join(second, room.code);
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'connecting');
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'error', {
    timeout: 30_000,
  });
  await expect(second.getByTestId('status')).toContainText(/did not answer/i);
  await expect(second.getByTestId('host')).toBeEnabled();
});

test('when the first try brings no link, the second try the other way round connects', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const first = await device(browser);
  const context = await browser.newContext({ permissions: ['camera'] });
  // Stands in for a device whose first packets never arrive: on the first try the joining
  // device is told no addresses, so, with the host silent by design, nobody speaks.
  await context.addInitScript(() => {
    let answers = 0;
    type Apply = (this: RTCPeerConnection, description: RTCSessionDescriptionInit) => Promise<void>;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with call below
    const original: Apply = RTCPeerConnection.prototype.setRemoteDescription;
    const patched: Apply = function (description) {
      const sdp = description.sdp ?? '';
      if (description.type !== 'answer' || (answers += 1) > 1)
        return original.call(this, description);
      const silenced = sdp
        .split('\r\n')
        .filter((line) => !line.startsWith('a=candidate:'))
        .join('\r\n');
      return original.call(this, { type: 'answer', sdp: silenced });
    };
    RTCPeerConnection.prototype.setRemoteDescription = patched;
  });
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByTestId('device-id')).toHaveText(FINGERPRINT);

  await join(second, await host(first));
  await expect(second.getByTestId('details')).toContainText('trying the other way round', {
    timeout: 15_000,
  });
  await connected(first, second);
  await expect(first.getByTestId('details')).toContainText('relay code received (try 2)');
  await expect(first.getByTestId('peer-id')).toHaveText(
    (await second.getByTestId('device-id').textContent()) ?? '',
  );
});
