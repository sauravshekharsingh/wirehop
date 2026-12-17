import { z } from 'zod';
import {
  MAX_FILES_PER_OFFER,
  MAX_FILE_NAME_BYTES,
  MAX_FILE_SIZE_BYTES,
  PROTOCOL_VERSION,
} from './constants.js';
import { ERROR_CODE_NAMES } from './errors.js';

// Everything in this file validates data that crossed a trust boundary. Unknown
// object keys are stripped, so later protocol versions can add fields.

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

const noControlChars = (value: string): boolean => !CONTROL_CHARS.test(value);

export const deviceIdSchema = z.uuid();
export const offerIdSchema = z.uuid();

export const displayNameSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(noControlChars, 'must not contain control characters');

export const portSchema = z.number().int().min(1).max(65535);
export const platformSchema = z.string().min(1).max(32).refine(noControlChars);
export const capabilitiesSchema = z.array(z.string().min(1).max(32).refine(noControlChars)).max(16);

/** Opaque, URL-safe file identifier chosen by the sender. Never a path. */
export const fileIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
/** Bearer credentials: 32 random bytes, base64url encoded. */
export const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);

/**
 * A display name for one file. It is deliberately not a path: separators and
 * the special names `.` and `..` are refused outright. The receiver still
 * sanitises the name again for its own filesystem before writing.
 */
export const fileNameSchema = z
  .string()
  .min(1)
  .max(MAX_FILE_NAME_BYTES)
  .refine((name) => encoder.encode(name).length <= MAX_FILE_NAME_BYTES, 'name is too long')
  .refine(noControlChars, 'must not contain control characters')
  .refine((name) => !/[\\/]/.test(name), 'must not contain path separators')
  .refine((name) => name !== '.' && name !== '..', 'reserved name');

// --- Discovery -------------------------------------------------------------

export const announcePacketSchema = z.object({
  type: z.literal('announce'),
  version: z.literal(PROTOCOL_VERSION),
  deviceId: deviceIdSchema,
  displayName: displayNameSchema,
  platform: platformSchema,
  port: portSchema,
  capabilities: capabilitiesSchema,
});

export const departPacketSchema = z.object({
  type: z.literal('depart'),
  version: z.literal(PROTOCOL_VERSION),
  deviceId: deviceIdSchema,
});

export const discoveryPacketSchema = z.discriminatedUnion('type', [
  announcePacketSchema,
  departPacketSchema,
]);

// --- Device ----------------------------------------------------------------

export const deviceInfoSchema = z.object({
  version: z.literal(PROTOCOL_VERSION),
  deviceId: deviceIdSchema,
  displayName: displayNameSchema,
  platform: platformSchema,
  capabilities: capabilitiesSchema,
});

// --- Offers ----------------------------------------------------------------

export const fileEntrySchema = z.object({
  fileId: fileIdSchema,
  name: fileNameSchema,
  size: z.number().int().min(0).max(MAX_FILE_SIZE_BYTES),
  sha256: sha256Schema,
  mediaType: z.string().min(1).max(127).refine(noControlChars).optional(),
});

export const manifestSchema = z.object({
  files: z
    .array(fileEntrySchema)
    .min(1)
    .max(MAX_FILES_PER_OFFER)
    .refine(
      (files) => new Set(files.map((file) => file.fileId)).size === files.length,
      'file ids must be unique',
    ),
});

/** Used to tell "wrong version" apart from "malformed" before full validation. */
export const versionEnvelopeSchema = z.object({ version: z.number() });

export const offerRequestSchema = z.object({
  version: z.literal(PROTOCOL_VERSION),
  sender: z.object({ deviceId: deviceIdSchema, displayName: displayNameSchema }),
  manifest: manifestSchema,
});

export const TRANSFER_STATES = [
  'offered',
  'accepted',
  'rejected',
  'expired',
  'cancelled',
  'transferring',
  'verifying',
  'completed',
  'failed',
] as const;

export const transferStateSchema = z.enum(TRANSFER_STATES);

const reasonSchema = z.string().max(500);

export const offerCreatedSchema = z.object({
  offerId: offerIdSchema,
  /** Pre-acceptance credential. It only lets the sender poll and cancel. */
  offerSecret: credentialSchema,
  state: transferStateSchema,
  expiresAt: z.number().int().nonnegative(),
});

export const offerStatusSchema = z.object({
  offerId: offerIdSchema,
  state: transferStateSchema,
  reason: reasonSchema.optional(),
  expiresAt: z.number().int().nonnegative(),
  bytesReceived: z.number().int().nonnegative(),
  /** Present only while the offer is accepted and waiting for the upload. */
  sessionToken: credentialSchema.optional(),
});

export const uploadResultSchema = z.object({
  offerId: offerIdSchema,
  state: z.literal('completed'),
  bytes: z.number().int().nonnegative(),
  sha256: sha256Schema,
});

export const cancelResultSchema = z.object({
  offerId: offerIdSchema,
  state: transferStateSchema,
  reason: reasonSchema.optional(),
});

export const errorBodySchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODE_NAMES),
    message: z.string().max(500),
  }),
});

export type AnnouncePacket = z.infer<typeof announcePacketSchema>;
export type DepartPacket = z.infer<typeof departPacketSchema>;
export type DiscoveryPacket = z.infer<typeof discoveryPacketSchema>;
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;
export type FileEntry = z.infer<typeof fileEntrySchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type OfferRequest = z.infer<typeof offerRequestSchema>;
export type OfferCreated = z.infer<typeof offerCreatedSchema>;
export type OfferStatus = z.infer<typeof offerStatusSchema>;
export type UploadResult = z.infer<typeof uploadResultSchema>;
export type CancelResult = z.infer<typeof cancelResultSchema>;
export type TransferState = z.infer<typeof transferStateSchema>;
