import { MAX_FILE_NAME_BYTES } from '@wirehop/protocol';

// Characters that are illegal in Windows file names, plus all control characters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f<>:"|?*]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const FALLBACK_NAME = 'unnamed';
/** Room kept free for a collision suffix such as " (999)". */
const SUFFIX_RESERVE_BYTES = 8;
const MAX_EXTENSION_BYTES = 32;

/** Prefix of the temporary files the receiver writes. Never a legal final name. */
export const TEMP_PREFIX = '.wirehop-';

const byteLength = (value: string): number => Buffer.byteLength(value, 'utf8');

export function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { stem: name, extension: '' };
  const extension = name.slice(dot);
  if (byteLength(extension) > MAX_EXTENSION_BYTES) return { stem: name, extension: '' };
  return { stem: name.slice(0, dot), extension };
}

function truncateUtf8(value: string, maxBytes: number): string {
  let output = '';
  let used = 0;
  // Iterating a string yields whole code points, so no surrogate pair is split.
  for (const char of value) {
    const size = byteLength(char);
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return output;
}

/**
 * Turns a peer-supplied display name into a single safe path component for the
 * local filesystem. The result never contains a separator, is never `.` or
 * `..`, and is valid on Windows, macOS and Linux.
 *
 * The protocol schema already refuses names with separators. This function is
 * the second, independent line of defence and must not rely on that.
 */
export function safeFileName(input: string): string {
  let name = input.normalize('NFC');
  // Keep only the last path segment, whichever separator style was used.
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(FORBIDDEN_CHARS, '_');
  // Windows silently drops trailing dots and spaces, which makes names ambiguous.
  name = name.replace(/[. ]+$/u, '').trimStart();
  if (name === '' || name === '.' || name === '..') name = FALLBACK_NAME;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  if (name.startsWith(TEMP_PREFIX)) name = `_${name}`;

  const limit = MAX_FILE_NAME_BYTES - SUFFIX_RESERVE_BYTES;
  if (byteLength(name) > limit) {
    const { stem, extension } = splitExtension(name);
    const shortened = truncateUtf8(stem, limit - byteLength(extension)).replace(/[. ]+$/u, '');
    name = `${shortened.length > 0 ? shortened : FALLBACK_NAME}${extension}`;
  }
  return name;
}

/** `photo.jpg`, `photo (1).jpg`, `photo (2).jpg`, ... */
export function collisionCandidate(name: string, attempt: number): string {
  if (attempt === 0) return name;
  const { stem, extension } = splitExtension(name);
  return `${stem} (${attempt})${extension}`;
}
