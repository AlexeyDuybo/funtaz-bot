export type Workshop = 1 | 2 | null;
export const delays = ['10','15','30+'] as const;
export type Delay = typeof delays[number];
export type Action =
  | { type: 'arrive' | 'move'; workshop: Workshop }
  | { type: 'late'; delay: Delay }
  | { type: 'leave' };

export type State = { day: string } & (
  | { status: 'unmarked' }
  | { status: 'late'; delay?: Delay } // Older marks have no estimate.
  | { status: 'present'; arrivedAt: number; workshop: Workshop }
  | { status: 'left'; arrivedAt: number; leftAt: number }
);

// Day key is the UTC date of the opening boundary (21:00 Moscow = 18:00 UTC).
export function workDay(now: number): string {
  return new Date(now - 18 * 3600_000).toISOString().slice(0, 10);
}

export function current(saved: State | null, now: number): State {
  const day = workDay(now);
  return saved?.day === day ? saved : { day, status: 'unmarked' };
}

// null means no write, history entry or notification.
export function transition(saved: State | null, action: Action, now: number) {
  const state = current(saved, now);
  const { day } = state;
  let next: State;
  switch (action.type) {
    case 'late':
      if (state.status === 'late' && state.delay === action.delay) return null;
      next = { day, status: 'late', delay: action.delay };
      break;
    case 'arrive':
      if (state.status === 'present') return null;
      next = { day, status: 'present', arrivedAt: now, workshop: action.workshop };
      break;
    case 'move':
      if (state.status !== 'present' || action.workshop === state.workshop) return null;
      next = { ...state, workshop: action.workshop };
      break;
    case 'leave':
      if (state.status !== 'present') return null;
      next = { day, status: 'left', arrivedAt: state.arrivedAt, leftAt: now };
      break;
  }
  return { next, notification: action.type === 'move' ? null : action.type };
}
