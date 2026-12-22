import { current } from '../modules/attendance/status';

export async function list(db: D1Database, now: number) {
  const {results} = await db.prepare('SELECT name,state FROM employees WHERE hidden=0').all<{name:string;state:string|null}>();
  const groups = ['🔧 Цех №1','🔧 Цех №2','🟢 Без цеха','🟠 Опаздывают','🔴 Ушли','⚪ Не отмечались'];
  const names = groups.map(() => [] as string[]);
  let total = 0;
  for (const row of results) {
    const s = current(row.state && JSON.parse(row.state), now);
    if (s.status === 'present') total++;
    const i = s.status === 'present' ? (s.workshop ?? 3) - 1 : { late: 3, left: 4, unmarked: 5 }[s.status];
    names[i].push(s.status==='late' && s.delay ? `${row.name} ${s.delay}` : row.name);
  }
  const timeZone = 'Europe/Moscow';
  const date = new Date(now);
  const lines = [`👥 Сотрудники · ${date.toLocaleDateString('ru-RU', {timeZone})}`, `На месте: ${total} из ${results.length}`];
  names.forEach((group,i) => {
    if (group.length) lines.push('', `${groups[i]} — ${group.length}`, ...group.sort((a,b)=>a.localeCompare(b,'ru')).map(n=>`• ${n}`));
  });
  lines.push('', `Обновлено в ${date.toLocaleTimeString('ru-RU',{timeZone,hour:'2-digit',minute:'2-digit'})} МСК`);
  return lines.join('\n');
}
