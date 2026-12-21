import { describe, expect, it } from 'vitest';
import { meetingName } from './meeting-name.js';

const A = 'A'.repeat(52);
const B = 'B'.repeat(52);
const C = 'C'.repeat(52);

describe('meetingName', () => {
  it('is the same whichever device asks', async () => {
    expect(await meetingName(A, B)).toBe(await meetingName(B, A));
  });

  it('is 52 base32 characters and does not contain either id', async () => {
    const name = await meetingName(A, B);
    expect(name).toMatch(/^[A-Z2-7]{52}$/);
    expect(name).not.toBe(A);
    expect(name).not.toBe(B);
  });

  it('differs for every pair', async () => {
    const names = new Set([
      await meetingName(A, B),
      await meetingName(A, C),
      await meetingName(B, C),
    ]);
    expect(names.size).toBe(3);
  });

  it('refuses anything that is not two different device ids', async () => {
    await expect(meetingName(A, A)).rejects.toThrow(TypeError);
    await expect(meetingName(A, 'short')).rejects.toThrow(TypeError);
    await expect(meetingName('', B)).rejects.toThrow(TypeError);
  });
});
