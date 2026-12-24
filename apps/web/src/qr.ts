import qrcode from 'qrcode-generator';

const QUIET_ZONE = 4;
const MODULE_PIXELS = 8;

/** Draws text as a QR code. Byte mode, medium error correction, size chosen automatically. */
export function renderQr(canvas: HTMLCanvasElement, text: string): void {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  const count = code.getModuleCount();
  const size = (count + QUIET_ZONE * 2) * MODULE_PIXELS;
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('canvas is not available');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, size, size);
  context.fillStyle = '#000';
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (code.isDark(row, column)) {
        context.fillRect(
          (column + QUIET_ZONE) * MODULE_PIXELS,
          (row + QUIET_ZONE) * MODULE_PIXELS,
          MODULE_PIXELS,
          MODULE_PIXELS,
        );
      }
    }
  }
}

// BarcodeDetector is not in TypeScript's DOM library yet.
interface DetectedBarcode {
  readonly rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorConstructor {
  new (options: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}

async function nativeDetector(): Promise<BarcodeDetectorLike | undefined> {
  const constructor = (globalThis as { BarcodeDetector?: BarcodeDetectorConstructor })
    .BarcodeDetector;
  if (constructor === undefined) return undefined;
  try {
    if (!(await constructor.getSupportedFormats()).includes('qr_code')) return undefined;
    return new constructor({ formats: ['qr_code'] });
  } catch {
    return undefined;
  }
}

const SCAN_INTERVAL_MS = 120;
/** Frames are downscaled to this width for the JavaScript decoder, to bound work per frame. */
const MAX_DECODE_WIDTH = 960;

/**
 * Reads frames from a playing video until a QR code is seen, and returns its text.
 * Rejects with the signal's reason when aborted. Uses the browser's own detector where it
 * exists and a JavaScript decoder otherwise.
 */
export async function scanQr(video: HTMLVideoElement, signal: AbortSignal): Promise<string> {
  const detector = await nativeDetector();
  const decode = detector === undefined ? (await import('jsqr')).default : undefined;
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });

  for (;;) {
    signal.throwIfAborted();
    if (video.videoWidth > 0) {
      try {
        if (detector !== undefined) {
          const text = (await detector.detect(video))[0]?.rawValue;
          if (text) return text;
        } else if (decode !== undefined && context !== null) {
          const scale = Math.min(1, MAX_DECODE_WIDTH / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          const image = context.getImageData(0, 0, canvas.width, canvas.height);
          const text = decode(image.data, image.width, image.height)?.data;
          if (text) return text;
        }
      } catch {
        // A frame that cannot be read is skipped; the next one is tried.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, SCAN_INTERVAL_MS));
  }
}
