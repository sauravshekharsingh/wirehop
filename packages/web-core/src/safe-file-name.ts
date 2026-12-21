/**
 * Turns a name supplied by another device into one safe file name: no path separators, never
 * `.` or `..`, valid on Windows, macOS, Linux, Android and iOS. Same rules as the
 * engine's `safeFileName`.
 */

// Characters that are illegal in Windows file names, plus all control characters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩<>:"|?*]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const FALLBACK_NAME = 'unnamed';
export const MAX_FILE_NAME_BYTES = 255;
const MAX_EXTENSION_BYTES = 32;

const encoder = new TextEncoder();
const byteLength = (value: string): number => encoder.encode(value).byteLength;

function splitExtension(name: string): { stem: string; extension: string } {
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

export function safeFileName(input: string): string {
  let name = input.normalize('NFC');
  // Keep only the last path segment, whichever separator style was used.
  name = name.split(/[\\/]/).pop() ?? '';
  // Also removes the direction-override characters that can disguise an extension.
  name = name.replace(FORBIDDEN_CHARS, '_');
  // Windows silently drops trailing dots and spaces, which makes names ambiguous.
  name = name.replace(/[. ]+$/u, '').trimStart();
  if (name === '' || name === '.' || name === '..') name = FALLBACK_NAME;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  // A leading dot hides the file on most systems.
  if (name.startsWith('.')) name = `_${name}`;

  if (byteLength(name) > MAX_FILE_NAME_BYTES) {
    const { stem, extension } = splitExtension(name);
    const shortened = truncateUtf8(stem, MAX_FILE_NAME_BYTES - byteLength(extension)).replace(
      /[. ]+$/u,
      '',
    );
    name = `${shortened.length > 0 ? shortened : FALLBACK_NAME}${extension}`;
  }
  return name;
}
