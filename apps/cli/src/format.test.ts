import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatDuration,
  formatPercent,
  formatRate,
  goodput,
  parseEndpoint,
  table,
} from './format.js';

describe('formatting', () => {
  it('formats byte counts in binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KiB');
    expect(formatBytes(1024 ** 2)).toBe('1.0 MiB');
    expect(formatBytes(5_000_000)).toBe('4.8 MiB');
    expect(formatBytes(1024 ** 3)).toBe('1.0 GiB');
    expect(formatBytes(150 * 1024 ** 2)).toBe('150 MiB');
  });

  it('computes goodput and refuses to divide by zero', () => {
    expect(goodput(1024 ** 2, 1000)).toBe(1024 ** 2);
    expect(goodput(1024 ** 2, 500)).toBe(2 * 1024 ** 2);
    expect(goodput(100, 0)).toBeUndefined();
    expect(formatRate(goodput(1024 ** 2, 1000))).toBe('1.0 MiB/s');
    expect(formatRate(undefined)).toBe('-');
  });

  it('formats durations and percentages', () => {
    expect(formatDuration(24)).toBe('24 ms');
    expect(formatDuration(1500)).toBe('1.5 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(formatPercent(0, 0)).toBe('100%');
    expect(formatPercent(1, 3)).toBe('33%');
    expect(formatPercent(999, 1000)).toBe('99%');
    expect(formatPercent(2000, 1000)).toBe('100%');
  });

  it('renders an aligned table', () => {
    expect(
      table(
        ['ID', 'NAME'],
        [
          ['abcd1234', 'Bob'],
          ['ef', 'Alexandria'],
        ],
      ),
    ).toBe(['ID        NAME', 'abcd1234  Bob', 'ef        Alexandria'].join('\n'));
  });
});

describe('parseEndpoint', () => {
  it('parses ip:port and localhost:port', () => {
    expect(parseEndpoint('192.168.1.20:53318')).toEqual({ host: '192.168.1.20', port: 53318 });
    expect(parseEndpoint(' localhost:8080 ')).toEqual({ host: 'localhost', port: 8080 });
  });

  it.each([
    '192.168.1.20',
    ':53318',
    '192.168.1.20:0',
    '192.168.1.20:65536',
    'http://x:1',
    'a b:1',
    '[::1]:80',
    '',
  ])('rejects %j', (input) => {
    expect(() => parseEndpoint(input)).toThrow(/expected <ip>:<port>/);
  });
});
