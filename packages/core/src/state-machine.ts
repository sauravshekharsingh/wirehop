import type { TransferState } from '@wirehop/protocol';

/**
 * `preparing` exists only on the sending side, before an offer has been made
 * (the source file is being hashed). Every other state is shared by both
 * sides and appears on the wire.
 */
export type LocalTransferState = 'preparing' | TransferState;

/**
 * The single source of truth for legal transfer state changes.
 *
 * Two sets of transitions are deliberate:
 *  - `accepted -> expired`: an accepted offer whose upload never starts must
 *    not hold a live session token for ever.
 *  - `offered -> failed` and `accepted -> failed`: a side can hit an
 *    unrecoverable local error (for example the receiver became unreachable)
 *    before any bytes move.
 */
const TRANSITIONS: Readonly<Record<LocalTransferState, readonly LocalTransferState[]>> = {
  preparing: ['offered', 'failed', 'cancelled'],
  offered: ['accepted', 'rejected', 'expired', 'cancelled', 'failed'],
  accepted: ['transferring', 'cancelled', 'expired', 'failed'],
  transferring: ['verifying', 'failed', 'cancelled'],
  verifying: ['completed', 'failed'],
  completed: [],
  rejected: [],
  expired: [],
  cancelled: [],
  failed: [],
};

export const LOCAL_TRANSFER_STATES = Object.keys(TRANSITIONS) as LocalTransferState[];

export class IllegalTransitionError extends Error {
  readonly from: LocalTransferState;
  readonly to: LocalTransferState;

  constructor(from: LocalTransferState, to: LocalTransferState) {
    super(`illegal transfer state transition: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function nextStates(from: LocalTransferState): readonly LocalTransferState[] {
  return TRANSITIONS[from];
}

export function canTransition(from: LocalTransferState, to: LocalTransferState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: LocalTransferState, to: LocalTransferState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export function isTerminal(state: LocalTransferState): boolean {
  return TRANSITIONS[state].length === 0;
}
