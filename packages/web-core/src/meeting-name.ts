import { base32Encode } from './base32.js';
import { isDeviceId } from './device-id.js';

const LABEL = 'wirehop-meeting-v1';

/**
 * The name under which two paired devices meet at the relay without a room code. Both derive
 * the same name from the two device ids, whichever of them asks.
 *
 * The name is not a secret and not a credential: anyone who knows both ids can compute it.
 * All it gives is a place to exchange setup codes; the key check on the direct link decides
 * who is really there. Hashing keeps the ids themselves from the relay.
 */
export async function meetingName(deviceId: string, otherDeviceId: string): Promise<string> {
  if (!isDeviceId(deviceId) || !isDeviceId(otherDeviceId)) throw new TypeError('not a device id');
  if (deviceId === otherDeviceId) throw new TypeError('a device cannot meet itself');
  const [low, high] =
    deviceId < otherDeviceId ? [deviceId, otherDeviceId] : [otherDeviceId, deviceId];
  const bytes = new TextEncoder().encode(`${LABEL}\n${low}\n${high}`);
  return base32Encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
