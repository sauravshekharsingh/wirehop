import { describe, expect, it } from 'vitest';
import {
  IllegalTransitionError,
  LOCAL_TRANSFER_STATES,
  assertTransition,
  canTransition,
  isTerminal,
  nextStates,
  type LocalTransferState,
} from './state-machine.js';

// The complete set of legal edges. Any edge not listed here must be refused.
const LEGAL: [LocalTransferState, LocalTransferState][] = [
  ['preparing', 'offered'],
  ['preparing', 'failed'],
  ['preparing', 'cancelled'],
  ['offered', 'accepted'],
  ['offered', 'rejected'],
  ['offered', 'expired'],
  ['offered', 'cancelled'],
  ['offered', 'failed'],
  ['accepted', 'transferring'],
  ['accepted', 'cancelled'],
  ['accepted', 'expired'],
  ['accepted', 'failed'],
  ['transferring', 'verifying'],
  ['transferring', 'failed'],
  ['transferring', 'cancelled'],
  ['verifying', 'completed'],
  ['verifying', 'failed'],
];
const key = (from: string, to: string): string => `${from}->${to}`;
const legal = new Set(LEGAL.map(([from, to]) => key(from, to)));

describe('transfer state machine', () => {
  it.each(LEGAL)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  it('refuses every other edge', () => {
    let checked = 0;
    for (const from of LOCAL_TRANSFER_STATES) {
      for (const to of LOCAL_TRANSFER_STATES) {
        if (legal.has(key(from, to))) continue;
        checked += 1;
        expect(canTransition(from, to), key(from, to)).toBe(false);
        expect(() => assertTransition(from, to), key(from, to)).toThrow(IllegalTransitionError);
      }
    }
    expect(checked).toBe(LOCAL_TRANSFER_STATES.length ** 2 - LEGAL.length);
  });

  it('never lets an upload start without acceptance', () => {
    expect(canTransition('offered', 'transferring')).toBe(false);
    expect(canTransition('preparing', 'transferring')).toBe(false);
    expect(canTransition('rejected', 'transferring')).toBe(false);
    expect(canTransition('expired', 'accepted')).toBe(false);
  });

  it('never completes without verifying', () => {
    for (const from of LOCAL_TRANSFER_STATES) {
      expect(canTransition(from, 'completed')).toBe(from === 'verifying');
    }
  });

  it('has exactly five terminal states with no way out', () => {
    const terminal = LOCAL_TRANSFER_STATES.filter(isTerminal).sort();
    expect(terminal).toEqual(['cancelled', 'completed', 'expired', 'failed', 'rejected']);
    for (const state of terminal) expect(nextStates(state)).toEqual([]);
  });

  it('reports the offending edge', () => {
    try {
      assertTransition('completed', 'transferring');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(IllegalTransitionError);
      expect((error as IllegalTransitionError).from).toBe('completed');
      expect((error as IllegalTransitionError).to).toBe('transferring');
    }
  });
});
