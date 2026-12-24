import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { decodeSetupCode, encodeSetupPair } from '@wirehop/web-core';
import { showPaired, showTextEntry } from './ui.js';

// Pairing, unpairing and the check that ties a device's key to the connection. Codes travel
// as text between separate browser profiles; no server relays anything.

async function open(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('show-code')).toBeEnabled();
  return page;
}

async function profile(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ permissions: ['camera'] });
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

test('pairing needs both devices, survives a reload and can be undone', async ({ browser }) => {
  const contextA = await profile(browser);
  const contextB = await profile(browser);
  let a = await open(contextA);
  let b = await open(contextB);
  await connect(a, b);

  // Nobody has confirmed anything yet.
  await expect(a.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'no');
  await expect(a.getByTestId('their-trust')).toHaveAttribute('data-paired', 'no');
  await expect(a.getByTestId('trusted-list').locator('li')).toHaveCount(0);

  // One side confirms: that side trusts, the other is told, and nothing more.
  await a.getByTestId('peer-name').fill('  Tablet\u0007 in   the kitchen ');
  await a.getByTestId('pair').click();
  await expect(a.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'yes');
  await expect(a.getByTestId('peer-trust')).toContainText('"Tablet in the kitchen"');
  await expect(a.getByTestId('pair')).toBeHidden();
  await expect(a.getByTestId('their-trust')).toHaveAttribute('data-paired', 'no');
  await expect(b.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');
  await expect(b.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'no');
  await expect(b.getByTestId('trusted-list').locator('li')).toHaveCount(0);

  await b.getByTestId('pair').click();
  await expect(b.getByTestId('peer-trust')).toContainText('"Unnamed device"');
  await expect(a.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');

  // After a reload both recognise each other without asking again.
  await a.close();
  await b.close();
  a = await open(contextA);
  b = await open(contextB);
  await expect(a.getByTestId('trusted-list').locator('li')).toHaveCount(1);
  await connect(a, b);
  await expect(a.getByTestId('status-detail')).toContainText('Tablet in the kitchen');
  await expect(a.getByTestId('pair')).toBeHidden();
  await expect(a.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');
  await expect(b.getByTestId('their-trust')).toHaveAttribute('data-paired', 'yes');

  // Unpairing on one side removes its record and tells the other; the other's record stays.
  await showPaired(a);
  await a.getByTestId('unpair').click();
  await expect(a.getByTestId('trusted-list').locator('li')).toHaveCount(0);
  await expect(a.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'no');
  await expect(a.getByTestId('pair')).toBeVisible();
  await expect(b.getByTestId('their-trust')).toHaveAttribute('data-paired', 'no');
  await expect(b.getByTestId('peer-trust')).toHaveAttribute('data-paired', 'yes');

  await a.reload();
  await expect(a.getByTestId('show-code')).toBeEnabled();
  await expect(a.getByTestId('trusted-list').locator('li')).toHaveCount(0);
});

// A page under the test's control that speaks plain WebRTC, standing between two devices.
// Scanned codes hold two attempts at the link. The page in the middle uses the second of each
// (the one on which the replying device starts at once) and fills the other slot with an
// attempt that leads nowhere.
type Side = 'towardsFirst' | 'towardsSecond' | 'spareFirst' | 'spareSecond';

async function gathered(page: Page, side: Side): Promise<string> {
  return page.evaluate(async (which) => {
    const peers = (window as unknown as { peers: Record<string, RTCPeerConnection> }).peers;
    const peer = peers[which];
    if (peer === undefined) throw new Error('no such peer');
    if (peer.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        peer.addEventListener('icegatheringstatechange', () => {
          if (peer.iceGatheringState === 'complete') resolve();
        });
      });
    }
    const sdp = peer.localDescription?.sdp ?? '';
    if (which.startsWith('spare')) peer.close();
    return sdp;
  }, side);
}

/** Puts `middle` between `first` and `second`, each of which believes it scanned the other. */
async function intercept(first: Page, second: Page, middle: Page, relay: boolean): Promise<void> {
  await first.getByTestId('show-code').click();
  const offers = decodeSetupCode(await shownCode(first));
  expect(offers).toHaveLength(2);

  await middle.evaluate(
    async ({ spareOffer, usedOffer, forward }) => {
      const algorithm: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' };
      const certificates = [await RTCPeerConnection.generateCertificate(algorithm)];
      const make = (): RTCPeerConnection => new RTCPeerConnection({ iceServers: [], certificates });
      const [towardsFirst, towardsSecond, spareFirst, spareSecond] = [
        make(),
        make(),
        make(),
        make(),
      ];
      (window as unknown as { peers: object }).peers = {
        towardsFirst,
        towardsSecond,
        spareFirst,
        spareSecond,
      };
      const outgoing = towardsSecond.createDataChannel('wirehop', { ordered: true });
      spareSecond.createDataChannel('wirehop', { ordered: true });
      // Whatever one device says is handed to the other, held until that side is open.
      let incoming: RTCDataChannel | undefined;
      const forFirst: string[] = [];
      const forSecond: string[] = [];
      const flush = (): void => {
        if (incoming?.readyState === 'open') for (const t of forFirst.splice(0)) incoming.send(t);
        if (outgoing.readyState === 'open') for (const t of forSecond.splice(0)) outgoing.send(t);
      };
      outgoing.onopen = flush;
      outgoing.onmessage = (event: MessageEvent<string>) => {
        if (forward) forFirst.push(event.data);
        flush();
      };
      towardsFirst.ondatachannel = ({ channel }) => {
        incoming = channel;
        channel.onopen = flush;
        channel.onmessage = (event: MessageEvent<string>) => {
          if (forward) forSecond.push(event.data);
          flush();
        };
        flush();
      };
      await towardsFirst.setRemoteDescription({ type: 'offer', sdp: usedOffer });
      await towardsFirst.setLocalDescription(await towardsFirst.createAnswer());
      await spareFirst.setRemoteDescription({ type: 'offer', sdp: spareOffer });
      await spareFirst.setLocalDescription(await spareFirst.createAnswer());
      await towardsSecond.setLocalDescription(await towardsSecond.createOffer());
      await spareSecond.setLocalDescription(await spareSecond.createOffer());
    },
    { spareOffer: offers[0]?.sdp ?? '', usedOffer: offers[1]?.sdp ?? '', forward: relay },
  );

  await paste(
    second,
    encodeSetupPair('offer', [
      await gathered(middle, 'spareSecond'),
      await gathered(middle, 'towardsSecond'),
    ]),
  );
  const answers = decodeSetupCode(await shownCode(second));
  await middle.evaluate(async (sdp) => {
    const peers = (window as unknown as { peers: Record<string, RTCPeerConnection> }).peers;
    await peers.towardsSecond?.setRemoteDescription({ type: 'answer', sdp });
  }, answers[1]?.sdp ?? '');
  await paste(
    first,
    encodeSetupPair('answer', [
      await gathered(middle, 'spareFirst'),
      await gathered(middle, 'towardsFirst'),
    ]),
  );
}

test('a relay in the middle that passes the key check along is detected by both devices', async ({
  browser,
}) => {
  const first = await open(await profile(browser));
  const second = await open(await profile(browser));
  const middle = await open(await profile(browser));
  await intercept(first, second, middle, true);

  for (const page of [first, second]) {
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'failed');
    await expect(page.getByTestId('status')).toContainText(/could not prove who it is/i);
    await expect(page.locator('#peer-box')).toBeHidden();
  }
});

test('a device that never identifies itself is dropped', async ({ browser }) => {
  const first = await open(await profile(browser));
  const second = await open(await profile(browser));
  const middle = await open(await profile(browser));
  await intercept(first, second, middle, false);

  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'verifying');
  await expect(first.locator('#peer-box')).toBeHidden();
  for (const page of [first, second]) {
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'failed', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('status')).toContainText(/could not prove who it is/i);
  }
});

test('a device that sends nonsense after identifying itself is dropped', async ({ browser }) => {
  const first = await open(await profile(browser));
  const context = await profile(browser);
  // Nothing in the page sends such a message, so keep hold of the data channel it creates.
  await context.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with `this` below
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (...args) {
      const channel = create.apply(this, args);
      (window as unknown as { testChannel: RTCDataChannel }).testChannel = channel;
      return channel;
    };
  });
  const rogue = await open(context);
  await connect(rogue, first);

  await rogue.evaluate(() => {
    (window as unknown as { testChannel: RTCDataChannel }).testChannel.send('{"v":1,"t":"offer"}');
  });
  await expect(first.getByTestId('status')).toHaveAttribute('data-state', 'failed');
  await expect(first.getByTestId('status')).toContainText(/does not understand/i);
  await expect(first.locator('#peer-box')).toBeHidden();
});
