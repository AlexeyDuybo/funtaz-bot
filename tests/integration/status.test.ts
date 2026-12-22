import { expect, test } from 'vitest';
import { current, transition, type Action, type State } from '../../src/modules/attendance/status';

const start = Date.parse('2026-12-21T08:30:00+03:00');
const arrive = { type: 'arrive', workshop: 1 } as const;

test('five changes, four notifications, no previous departure on return', () => {
  const actions: Action[] = [
    { type: 'late', delay: '10' }, arrive, { type: 'move', workshop: 2 },
    { type: 'leave' }, { type: 'arrive', workshop: null },
  ];
  let state: State | null = null;
  const notifications = [];
  for (const [i, action] of actions.entries()) {
    const result: ReturnType<typeof transition> = transition(state, action, start + i);
    expect(result).not.toBeNull();
    state = result!.next;
    if (result!.notification) notifications.push(result!.notification);
    if (i === 3) expect(state).toMatchObject({ arrivedAt: start + 1, leftAt: start + 3 });
  }
  expect(notifications).toEqual(['late', 'arrive', 'leave', 'arrive']);
  expect(state).toEqual({ day: '2026-12-20', status: 'present', arrivedAt: start + 4, workshop: null });
});

test('reject repeats and stale keys; only an explicit move can change workshop', () => {
  const late = transition(null, { type: 'late', delay: '10' }, start)!.next;
  const present = transition(late, arrive, start)!.next;
  const left = transition(present, { type: 'leave' }, start)!.next;
  for (const state of [null, late, left]) {
    expect(transition(state, { type: 'leave' }, start)).toBeNull();
    expect(transition(state, { type: 'move', workshop: 1 }, start)).toBeNull();
  }
  expect(transition(late, { type: 'late', delay: '10' }, start)).toBeNull();
  for (const state of [present, left]) {
    expect(transition(state, { type: 'late', delay: '10' }, start)).toEqual({next:late,notification:'late'});
  }
  expect(transition(present, arrive, start + 1)).toBeNull();
  expect(transition(present, { type: 'arrive', workshop: 2 }, start + 1)).toBeNull();
  expect(transition(present, { type: 'move', workshop: 1 }, start + 1)).toBeNull();
  expect(transition(present, { type: 'move', workshop: null }, start + 1)?.next)
    .toMatchObject({ workshop: null, arrivedAt: start });
});

test('reset at 21:00 Moscow, not midnight', () => {
  const reset = Date.parse('2026-12-21T21:00:00+03:00');
  const before = transition(null, arrive, reset - 1)!.next;
  expect(current(before, reset)).toEqual({ day: '2026-12-21', status: 'unmarked' });
  expect(transition(before, { type: 'leave' }, reset)).toBeNull();
  const after = transition(before, arrive, reset)!.next;
  expect(current(after, reset + 3 * 3600_000)).toEqual(after);
});
