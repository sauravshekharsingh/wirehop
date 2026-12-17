import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deviceIdSchema } from '@wirehop/protocol';
import { loadOrCreateIdentity, normaliseDisplayName } from './identity.js';

describe('identity', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'wirehop-identity-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('creates a UUID once and reuses it on later starts', async () => {
    const first = await loadOrCreateIdentity(home, 'Laptop');
    const second = await loadOrCreateIdentity(home, 'Renamed');
    expect(deviceIdSchema.safeParse(first.deviceId).success).toBe(true);
    expect(second.deviceId).toBe(first.deviceId);
    expect(second.displayName).toBe('Renamed');
    expect(first.platform).toBe(process.platform);
  });

  it.skipIf(process.platform === 'win32')('stores the identity file owner-only', async () => {
    await loadOrCreateIdentity(home);
    expect((await stat(join(home, 'identity.json'))).mode & 0o777).toBe(0o600);
  });

  it('refuses a corrupt identity file instead of silently replacing it', async () => {
    await writeFile(join(home, 'identity.json'), '{ not json');
    await expect(loadOrCreateIdentity(home)).rejects.toThrow(/not valid JSON/);
    await writeFile(join(home, 'identity.json'), JSON.stringify({ deviceId: 'nope' }));
    await expect(loadOrCreateIdentity(home)).rejects.toThrow(/not a valid identity file/);
  });

  it('cleans up display names', () => {
    expect(normaliseDisplayName('  Laptop \u001b[31m ')).toBe('Laptop [31m');
    expect(normaliseDisplayName('\u0000\n')).toBe('WireHop device');
    expect(Array.from(normaliseDisplayName('😀'.repeat(100)))).toHaveLength(64);
  });
});
