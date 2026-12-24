import { describe, expect, it } from 'vitest';
import { deviceKindFromName, ownDeviceKind, sceneFor } from './scene.js';

describe('the picture for a status', () => {
  it.each([
    ['idle', 'idle'],
    ['closed', 'idle'],
    ['preparing', 'waiting'],
    ['showing-code', 'waiting'],
    ['waiting', 'waiting'],
    ['connecting', 'connecting'],
    ['verifying', 'connecting'],
    ['connected', 'connected'],
    ['failed', 'failed'],
    ['error', 'failed'],
    ['something new', 'idle'],
  ])('%s is drawn as %s', (status, scene) => {
    expect(sceneFor(status)).toBe(scene);
  });
});

describe("this device's icon", () => {
  it.each([
    [
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36',
      'phone',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      'phone',
    ],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', 'tablet'],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0',
      'laptop',
    ],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0', 'laptop'],
    ['', 'laptop'],
  ])('%s', (userAgent, kind) => {
    expect(ownDeviceKind(userAgent)).toBe(kind);
  });
});

describe("another device's icon, guessed from its name", () => {
  it.each([
    ['My phone', 'phone'],
    ['Pixel 9', 'phone'],
    ['Work MacBook', 'laptop'],
    ['Office PC', 'laptop'],
    ['Tablet in the kitchen', 'tablet'],
    ['iPad', 'tablet'],
    ['Alpha', 'device'],
    ['Unnamed device', 'device'],
    // A telling word inside another word does not count.
    ['Stable', 'device'],
    ['Macaroni', 'device'],
    [undefined, 'device'],
  ])('%s', (name, kind) => {
    expect(deviceKindFromName(name)).toBe(kind);
  });
});
