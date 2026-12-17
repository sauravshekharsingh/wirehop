/**
 * Structured error codes shared by both sides of the wire.
 *
 * `status` is the HTTP status the peer API answers with. `retryable` says
 * whether repeating the same request later can succeed without a new offer.
 */
export const ERROR_CODES = {
  INVALID_REQUEST: { status: 400, retryable: false },
  VERSION_UNSUPPORTED: { status: 400, retryable: false },
  SIZE_MISMATCH: { status: 400, retryable: false },
  UNAUTHORIZED: { status: 401, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  METHOD_NOT_ALLOWED: { status: 405, retryable: false },
  TIMEOUT: { status: 408, retryable: true },
  CONFLICT: { status: 409, retryable: false },
  NOT_ACCEPTED: { status: 409, retryable: false },
  REJECTED: { status: 409, retryable: false },
  CANCELLED: { status: 409, retryable: false },
  SOURCE_CHANGED: { status: 409, retryable: false },
  EXPIRED: { status: 410, retryable: false },
  LENGTH_REQUIRED: { status: 411, retryable: false },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  HASH_MISMATCH: { status: 422, retryable: false },
  INTERNAL: { status: 500, retryable: false },
  BAD_PEER_RESPONSE: { status: 502, retryable: false },
  PEER_UNREACHABLE: { status: 502, retryable: true },
  BUSY: { status: 503, retryable: true },
  DISK_FULL: { status: 507, retryable: false },
} as const satisfies Record<string, { status: number; retryable: boolean }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export const ERROR_CODE_NAMES = Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

export function errorStatus(code: ErrorCode): number {
  return ERROR_CODES[code].status;
}

export function isRetryable(code: ErrorCode): boolean {
  return ERROR_CODES[code].retryable;
}

/**
 * An error that is safe to put on the wire. The message must never contain
 * credentials, file contents or local absolute paths.
 */
export class ProtocolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

export function toErrorBody(error: ProtocolError): ErrorBody {
  return { error: { code: error.code, message: error.message } };
}
