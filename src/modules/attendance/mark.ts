import { transition, type Action, type State } from './status';

export interface Employee {
  id: number;
  name: string;
  state: State | null;
  revision: number;
}

export interface AttendanceStore {
  find(telegramId: number): Promise<Employee | null>;
  save(employee: Employee, state: State | null, action: Action, now: number, updateId: number): Promise<boolean>;
}

export async function mark(store: AttendanceStore, telegramId: number, action: Action, now: number, updateId: number) {
  const employee = await store.find(telegramId);
  if (!employee) return 'denied';
  const change = transition(employee.state, action, now);
  const saved = await store.save(employee, change?.next ?? null, action, now, updateId);
  return saved ? 'saved' : 'unchanged';
}
