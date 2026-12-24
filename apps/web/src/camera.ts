export type CameraResult =
  | { readonly ok: true; readonly stream: MediaStream }
  | { readonly ok: false; readonly reason: 'denied' | 'missing' | 'unavailable' };

/** Opens the camera, preferring the one facing away from the user. Video only, never audio. */
export async function openCamera(): Promise<CameraResult> {
  const devices = (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
  if (devices === undefined) return { ok: false, reason: 'unavailable' };
  try {
    const stream = await devices.getUserMedia({
      audio: false,
      video: { facingMode: 'environment', width: { ideal: 1280 } },
    });
    return { ok: true, stream };
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError')
      return { ok: false, reason: 'denied' };
    if (name === 'NotFoundError' || name === 'OverconstrainedError')
      return { ok: false, reason: 'missing' };
    return { ok: false, reason: 'unavailable' };
  }
}

export function closeCamera(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}
