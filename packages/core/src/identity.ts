import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { deviceIdSchema } from '@wirehop/protocol';
import { z } from 'zod';

/**
 * Prototype identity: a random installation id plus a display name. Neither is
 * authenticated. Anyone on the network can claim any id or name, so nothing
 * may be trusted on the strength of them.
 */
export interface Identity {
  deviceId: string;
  displayName: string;
  platform: string;
}

const identityFileSchema = z.object({ deviceId: deviceIdSchema });

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function normaliseDisplayName(raw: string): string {
  const cleaned = Array.from(raw.replace(CONTROL_CHARS, '').trim()).slice(0, 64).join('');
  return cleaned.length > 0 ? cleaned : 'WireHop device';
}

export async function loadOrCreateIdentity(home: string, displayName?: string): Promise<Identity> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = join(home, 'identity.json');
  let deviceId: string;
  try {
    const parsed = identityFileSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (!parsed.success) {
      throw new Error(`${file} is not a valid identity file; delete it to generate a new identity`);
    }
    deviceId = parsed.data.deviceId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (error instanceof SyntaxError) {
        throw new Error(`${file} is not valid JSON; delete it to generate a new identity`, {
          cause: error,
        });
      }
      throw error;
    }
    deviceId = randomUUID();
    await writeFile(file, `${JSON.stringify({ deviceId }, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
  }
  return {
    deviceId,
    displayName: normaliseDisplayName(displayName ?? hostname()),
    platform: process.platform,
  };
}
