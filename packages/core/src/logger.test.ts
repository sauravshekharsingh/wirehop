import { describe, expect, it } from 'vitest';
import { createConsoleLogger, createMemoryLogger, redact } from './logger.js';

describe('logger', () => {
  it('redacts credential-like fields at any depth', () => {
    const redacted = redact({
      offerId: 'abc',
      sessionToken: 'super-secret',
      nested: { Authorization: 'Bearer xyz', offerSecret: 's', list: [{ password: 'p', ok: 1 }] },
    });
    expect(redacted).toEqual({
      offerId: 'abc',
      sessionToken: '[redacted]',
      nested: {
        Authorization: '[redacted]',
        offerSecret: '[redacted]',
        list: [{ password: '[redacted]', ok: 1 }],
      },
    });
  });

  it('never writes a secret value to the output', () => {
    const lines: string[] = [];
    const logger = createConsoleLogger({ level: 'debug', write: (line) => lines.push(line) });
    logger.info('accepted', { controlToken: 'tok_12345', credential: 'cred_67890', bytes: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('tok_12345');
    expect(lines[0]).not.toContain('cred_67890');
    expect(lines[0]).toContain('"bytes":10');
  });

  it('honours the level threshold', () => {
    const lines: string[] = [];
    const logger = createConsoleLogger({ level: 'warn', write: (line) => lines.push(line) });
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    expect(lines).toEqual(['[warn] w', '[error] e']);
  });

  it('bounds recursion on deeply nested input', () => {
    const deep = { a: { b: { c: { d: { e: { token: 'x' } } } } } };
    expect(JSON.stringify(redact(deep))).toContain('[truncated]');
  });

  it('memory logger stores redacted entries', () => {
    const logger = createMemoryLogger();
    logger.warn('oops', { secret: 'value' });
    expect(logger.entries).toEqual([
      { level: 'warn', message: 'oops', fields: { secret: '[redacted]' } },
    ]);
  });
});
