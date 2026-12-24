import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { showTextEntry } from './ui.js';

// Two separate browser profiles stand in for two devices. The setup codes are carried between
// them as text: the fallback for when the relay cannot be reached (see relay.spec.ts for the
// default). Nothing relays anything in these tests.

const FINGERPRINT = /^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/;

async function device(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ permissions: ['camera'] });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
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

interface PairCode {
  v: number;
  t: string;
  f: string;
  s: number;
  m: string;
  a: [string, string, [string, number][]][];
}

/** The same code with one attempt's addresses pointed at a port where nothing answers. */
function withDeadAttempt(code: string, index: 0 | 1): string {
  const parsed = JSON.parse(code) as PairCode;
  const attempt = parsed.a[index];
  if (attempt === undefined) throw new Error('not a code with two attempts');
  attempt[2] = attempt[2].map(([host]) => [host, 9]);
  return JSON.stringify(parsed);
}

async function connectedOn(page: Page): Promise<string> {
  await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'connected');
  await expect(page.getByTestId('details')).toContainText(/attempt [12]: ice connected/);
  const details = (await page.getByTestId('details').textContent()) ?? '';
  return [...details.matchAll(/attempt ([12]): ice connected/g)].map((m) => m[1]).join(',');
}

test('when only the attempt with a silent second device can work, it is the one used', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.getByTestId('show-code').click();
  // Neither device can reach the other on the second attempt.
  await paste(second, withDeadAttempt(await shownCode(first), 1));
  await paste(first, withDeadAttempt(await shownCode(second), 1));
  expect(await connectedOn(first)).toBe('1');
  expect(await connectedOn(second)).toBe('1');
  await expect(first.getByTestId('peer-id')).toHaveText(
    (await second.getByTestId('device-id').textContent()) ?? '',
  );
});

test('when only the attempt where the second device starts at once can work, it is the one used', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.getByTestId('show-code').click();
  await paste(second, await shownCode(first));
  // The first device cannot reach the second on the first attempt, and the second stays
  // silent on it, so only the second attempt can come up.
  await paste(first, withDeadAttempt(await shownCode(second), 0));
  expect(await connectedOn(first)).toBe('2');
  expect(await connectedOn(second)).toBe('2');
  await expect(second.getByTestId('peer-id')).toHaveText(
    (await first.getByTestId('device-id').textContent()) ?? '',
  );
});

test('a code with one attempt, as older pages made, is refused with a reason', async ({
  browser,
}) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.getByTestId('show-code').click();
  const pair = JSON.parse(await shownCode(first)) as PairCode;
  const [u, p, c] = pair.a[0] ?? [];
  const single = JSON.stringify({ v: 1, t: pair.t, u, p, f: pair.f, s: pair.s, m: pair.m, c });
  await paste(second, single);
  await expect(second.getByTestId('status')).toContainText(/older version/i);
  await expect(second.getByTestId('my-code')).toBeHidden();

  // A reply with one attempt does not complete an exchange that asked for two.
  await paste(second, await shownCode(first));
  const reply = JSON.parse(await shownCode(second)) as PairCode;
  const [ru, rp, rc] = reply.a[1] ?? [];
  await paste(
    first,
    JSON.stringify({ v: 1, t: 'a', u: ru, p: rp, f: reply.f, s: reply.s, m: reply.m, c: rc }),
  );
  await expect(first.getByTestId('status')).toContainText(/older version/i);
  await expect(first.getByTestId('status')).not.toHaveAttribute('data-state', 'connected');
});

test('two devices connect by exchanging codes', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  expect(await first.getByTestId('device-id').textContent()).not.toBe(
    await second.getByTestId('device-id').textContent(),
  );

  await first.getByTestId('show-code').click();
  const offer = await shownCode(first);
  // One code holds two attempts at the link, with one fingerprint between them.
  expect(offer).toMatch(/^\{"v":2,/);
  expect(offer.length).toBeLessThan(600);

  await paste(second, offer);
  const answer = await shownCode(second);
  expect(answer).not.toBe(offer);

  await paste(first, answer);
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'connected');
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'connected');

  // Each side learned the other's identity from the key check, not from the setup codes.
  await expect(first.getByTestId('peer-id')).toHaveText(
    (await second.getByTestId('device-id').textContent()) ?? '',
  );
  await expect(second.getByTestId('peer-id')).toHaveText(
    (await first.getByTestId('device-id').textContent()) ?? '',
  );
  await expect(first.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'no');

  // The details panel names the addresses tried and holds no secrets from the setup code.
  await expect(first.getByTestId('details')).toContainText(/state: connected[\s\S]*succeeded/);
  const details = (await first.getByTestId('details').textContent()) ?? '';
  expect(details).toContain('state: connected');
  expect(details).toMatch(/my addresses:\n {2}\S+:\d+ udp host/);
  expect(details).toMatch(/-> \S+: succeeded/);
  expect(details).toMatch(/events:\n(?: {2}.+\n)* {2}\d+\.\ds attempt [12]: ice connected/);
  // The camera is opened once, before the first code, is not restarted for the reply, and
  // closes once connected.
  await expect(first.getByTestId('details')).toContainText('camera closed');
  const events = ((await first.getByTestId('details').textContent()) ?? '')
    .split('events:')[1]
    ?.split('\n')
    .map((line) => line.replace(/^\s*[\d.]+s /, ''))
    .filter((line) => /^(camera|state (preparing|connected))/.test(line))
    // "connected" is reported again when the other device's pairing status arrives.
    .slice(0, 4);
  expect(events).toEqual(['camera opened', 'state preparing', 'state connected', 'camera closed']);
  expect(details.match(/camera opened/g)).toHaveLength(1);
  const attempts = (JSON.parse(offer) as PairCode).a;
  expect(attempts).toHaveLength(2);
  for (const [username, password] of attempts) {
    expect(details).not.toContain(username);
    expect(details).not.toContain(password);
  }

  // Ending one side is noticed by the other.
  await first.getByTestId('reset').click();
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'idle');
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'failed', {
    timeout: 20_000,
  });
});

test('the fingerprint survives a reload', async ({ browser }) => {
  const page = await device(browser);
  const before = await page.getByTestId('device-id').textContent();
  await page.reload();
  await expect(page.getByTestId('device-id')).toHaveText(FINGERPRINT);
  expect(await page.getByTestId('device-id').textContent()).toBe(before);
});

test('text that is not a code is refused with a message', async ({ browser }) => {
  const page = await device(browser);
  for (const text of [
    'hello',
    '{"v":1}',
    `{"v":1,"t":"o","u":"a\\r\\nb","p":"x","f":"","s":0,"m":"0","c":[]}`,
  ]) {
    await paste(page, text);
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'error');
    await expect(page.getByTestId('status')).toContainText(/setup code/i);
  }
  await expect(page.getByTestId('show-code')).toBeEnabled();
});

test('a reply code on a device that has not started is explained', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  await first.getByTestId('show-code').click();
  await paste(second, await shownCode(first));
  const answer = await shownCode(second);

  const third = await device(browser);
  await paste(third, answer);
  await expect(third.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(third.getByTestId('status')).toContainText(/reply code/i);
});

test('when both devices show a first code, the one that scans replies instead', async ({
  browser,
}) => {
  const first = await device(browser);
  const other = await device(browser);
  await first.getByTestId('show-code').click();
  await other.getByTestId('show-code').click();
  const abandoned = await shownCode(first);
  const offer = await shownCode(other);

  await paste(first, offer);
  await expect(first.locator('#code-title')).toContainText(/step 2/i);
  await expect(first.getByTestId('my-code')).not.toHaveValue(abandoned);
  await paste(other, await shownCode(first));
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'connected');
  await expect(other.getByTestId('status')).toHaveAttribute('data-state', 'connected');
});

test('a first code is refused once this device is showing a reply', async ({ browser }) => {
  const first = await device(browser);
  const second = await device(browser);
  const third = await device(browser);
  await first.getByTestId('show-code').click();
  await third.getByTestId('show-code').click();
  await paste(second, await shownCode(first));
  await expect(second.locator('#code-title')).toContainText(/step 2/i);
  await paste(second, await shownCode(third));
  await expect(second.getByTestId('status')).toHaveAttribute('data-state', 'error');
  await expect(second.getByTestId('status')).toContainText(/start again/i);
});

test('the built page carries a restrictive content security policy', async ({ browser }) => {
  const page = await device(browser);
  const policy = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toContain('unsafe');
});
