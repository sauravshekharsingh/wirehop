import { MAX_JSON_BODY_BYTES, ProtocolError, errorBodySchema } from '@wirehop/protocol';
import type { z } from 'zod';
import { LIMITS } from '../limits.js';

export interface JsonRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface JsonResponse {
  status: number;
  body: unknown;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Makes a peer-supplied string safe to print: control characters (including
 * terminal escape sequences) are removed and the length is capped.
 */
export function sanitizeForDisplay(text: string, maxLength = 200): string {
  return Array.from(text.replace(CONTROL_CHARS, ' ')).slice(0, maxLength).join('');
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ProtocolError('BAD_PEER_RESPONSE', 'response body is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A small JSON-over-HTTP request with a deadline and a response size cap.
 * Redirects are refused: a peer must not be able to point us somewhere else.
 * Network failures surface as the underlying fetch error, not a ProtocolError.
 */
export async function requestJson(url: string, request: JsonRequest = {}): Promise<JsonResponse> {
  const signals = [AbortSignal.timeout(request.timeoutMs ?? LIMITS.requestTimeoutMs)];
  if (request.signal) signals.push(request.signal);
  const hasBody = request.body !== undefined;
  const response = await fetch(url, {
    method: request.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...request.headers,
    },
    ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
    redirect: 'error',
    signal: AbortSignal.any(signals),
  });
  const text = await readCapped(response, request.maxBytes ?? MAX_JSON_BODY_BYTES);
  if (text.length === 0) return { status: response.status, body: null };
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new ProtocolError('BAD_PEER_RESPONSE', 'response is not valid JSON');
  }
}

/** Turns a non-2xx response into the ProtocolError the other side reported. */
export function errorFromResponse(response: JsonResponse): ProtocolError {
  const parsed = errorBodySchema.safeParse(response.body);
  if (!parsed.success) {
    return new ProtocolError('BAD_PEER_RESPONSE', `unexpected HTTP status ${response.status}`);
  }
  return new ProtocolError(parsed.data.error.code, sanitizeForDisplay(parsed.data.error.message));
}

/** Validates a response against a schema, or throws what the other side reported. */
export function parseResponse<S extends z.ZodType>(response: JsonResponse, schema: S): z.infer<S> {
  if (response.status < 200 || response.status >= 300) throw errorFromResponse(response);
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new ProtocolError('BAD_PEER_RESPONSE', 'response does not match the protocol');
  }
  return parsed.data;
}
