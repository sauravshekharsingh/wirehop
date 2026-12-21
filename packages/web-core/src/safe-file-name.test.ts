import { describe, expect, it } from 'vitest';
import { MAX_FILE_NAME_BYTES, safeFileName } from './safe-file-name.js';

describe('safeFileName', () => {
  it.each([
    ['photo.jpg', 'photo.jpg'],
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\boot.ini', 'boot.ini'],
    ['/abs/path/file.txt', 'file.txt'],
    ['C:\\Users\\x\\file.txt', 'file.txt'],
    ['', 'unnamed'],
    ['.', 'unnamed'],
    ['..', 'unnamed'],
    ['dir/', 'unnamed'],
    ['a\u0000b\nc', 'a_b_c'],
    ['what?<>:"|*.txt', 'what_______.txt'],
    ['con', '_con'],
    ['NUL.txt', '_NUL.txt'],
    ['trailing. . ', 'trailing'],
    ['  leading', 'leading'],
    ['.hidden', '_.hidden'],
    ['invoice\u202Efdp.exe', 'invoice_fdp.exe'],
    ['日本語.txt', '日本語.txt'],
  ])('%j becomes %j', (input, expected) => {
    expect(safeFileName(input)).toBe(expected);
  });

  it('shortens long names and keeps the extension', () => {
    const name = safeFileName(`${'é'.repeat(300)}.jpeg`);
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(MAX_FILE_NAME_BYTES);
    expect(name.endsWith('.jpeg')).toBe(true);
    expect(safeFileName(name)).toBe(name);
  });

  it('never returns a separator', () => {
    for (const input of ['a/b', 'a\\b', '/', '\\', 'a/../b', '....//'])
      expect(safeFileName(input)).not.toMatch(/[\\/]/);
  });
});
