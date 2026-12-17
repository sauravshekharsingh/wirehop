import { describe, expect, it } from 'vitest';
import { collisionCandidate, safeFileName, splitExtension } from './safe-name.js';

const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');

describe('safeFileName', () => {
  it.each(['report.pdf', 'no extension', '.hidden', 'ünïcödé 文件.txt', 'a (1).tar.gz'])(
    'leaves the ordinary name %s alone',
    (name) => {
      expect(safeFileName(name)).toBe(name);
    },
  );

  it.each([
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\Windows\\win.ini', 'win.ini'],
    ['/etc/shadow', 'shadow'],
    ['C:\\Users\\me\\secret.txt', 'secret.txt'],
    ['dir/sub/file.txt', 'file.txt'],
    ['mixed\\and/slashes.bin', 'slashes.bin'],
  ])('keeps only the last segment of %s', (input, expected) => {
    expect(safeFileName(input)).toBe(expected);
  });

  it.each(['', '.', '..', '...', '/', '\\', '../', '   ', ' . . '])(
    'falls back to a placeholder for %j',
    (input) => {
      expect(safeFileName(input)).toBe('unnamed');
    },
  );

  it('replaces control and Windows-forbidden characters', () => {
    expect(safeFileName('a\u0000b\nc.txt')).toBe('a_b_c.txt');
    expect(safeFileName('what?<is>:"this"|*.txt')).toBe('what__is___this___.txt');
    expect(safeFileName('escape\u001b[31m.txt')).toBe('escape_[31m.txt');
  });

  it('removes trailing dots and spaces, which Windows would drop silently', () => {
    expect(safeFileName('name.txt. . ')).toBe('name.txt');
    expect(safeFileName('  padded.txt')).toBe('padded.txt');
  });

  it.each(['CON', 'con', 'NUL.txt', 'com1', 'LPT9.log', 'aux.tar.gz', 'COM¹'])(
    'defuses the Windows device name %s',
    (input) => {
      expect(safeFileName(input)).toBe(`_${input}`);
    },
  );

  it('does not defuse names that merely start with a device name', () => {
    expect(safeFileName('console.log')).toBe('console.log');
    expect(safeFileName('com10.txt')).toBe('com10.txt');
  });

  it('never returns the receiver temporary-file prefix', () => {
    expect(safeFileName('.wirehop-abc.part')).toBe('_.wirehop-abc.part');
  });

  it('normalises to NFC so equal-looking names are equal', () => {
    const decomposed = 'cafe\u0301.txt';
    expect(safeFileName(decomposed)).toBe('caf\u00e9.txt');
  });

  it('caps the length in bytes, keeps the extension and never splits a character', () => {
    const long = `${'文'.repeat(200)}.jpeg`;
    const result = safeFileName(long);
    expect(bytes(result)).toBeLessThanOrEqual(247);
    expect(result.endsWith('.jpeg')).toBe(true);
    expect(result).not.toContain('\ufffd');
    expect(Buffer.from(result, 'utf8').toString('utf8')).toBe(result);
    // Room is left for a collision suffix within the 255-byte filesystem limit.
    expect(bytes(collisionCandidate(result, 999))).toBeLessThanOrEqual(255);
  });

  it('always returns a single non-special path component', () => {
    const hostile = [
      '../../../../etc/passwd',
      '..',
      'a/../../b',
      '\u0000',
      'x'.repeat(5000),
      '....//....//etc',
      'CON.',
      ' .. ',
      '\\\\server\\share\\file',
    ];
    for (const input of hostile) {
      const result = safeFileName(input);
      expect(result, input).not.toMatch(/[\\/]/);
      expect(result, input).not.toContain('\u0000');
      expect(result, input).not.toBe('.');
      expect(result, input).not.toBe('..');
      expect(result.length, input).toBeGreaterThan(0);
      expect(bytes(result), input).toBeLessThanOrEqual(247);
    }
  });
});

describe('collision naming', () => {
  it('splits a name into stem and extension', () => {
    expect(splitExtension('photo.jpg')).toEqual({ stem: 'photo', extension: '.jpg' });
    expect(splitExtension('archive.tar.gz')).toEqual({ stem: 'archive.tar', extension: '.gz' });
    expect(splitExtension('.hidden')).toEqual({ stem: '.hidden', extension: '' });
    expect(splitExtension('README')).toEqual({ stem: 'README', extension: '' });
    expect(splitExtension('trailing.')).toEqual({ stem: 'trailing.', extension: '' });
  });

  it('inserts the counter before the extension', () => {
    expect(collisionCandidate('photo.jpg', 0)).toBe('photo.jpg');
    expect(collisionCandidate('photo.jpg', 1)).toBe('photo (1).jpg');
    expect(collisionCandidate('README', 2)).toBe('README (2)');
    expect(collisionCandidate('.hidden', 1)).toBe('.hidden (1)');
  });
});
