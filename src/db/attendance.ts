import type { AttendanceStore, Employee } from '../modules/attendance/mark';

export function attendance(db: D1Database): AttendanceStore {
  return {
    async find(telegramId) {
      const row = await db.prepare('SELECT id,name,state,revision FROM employees WHERE telegram_id=?')
        .bind(telegramId).first<Omit<Employee, 'state'> & { state: string | null }>();
      return row && { ...row, state: row.state && JSON.parse(row.state) };
    },
    async save(employee, state, action, now, updateId) {
      // Even a rejected action must not become valid on redelivery.
      const attempt = crypto.randomUUID();
      const claim = db.prepare('INSERT OR IGNORE INTO processed_updates VALUES (?,?,unixepoch())').bind(updateId, attempt);
      if (!state) {
        await claim.run();
        return false;
      }
      const update = db.prepare(`UPDATE employees SET state=?, action=?, changed_at=?, revision=revision+1
        WHERE id=? AND hidden=0 AND revision=? AND EXISTS (SELECT 1 FROM processed_updates WHERE id=? AND attempt=?) RETURNING id`)
        .bind(JSON.stringify(state), action.type, now, employee.id, employee.revision, updateId, attempt);
      const [, result] = await db.batch([claim, update]);
      return result.results.length === 1;
    },
  };
}
