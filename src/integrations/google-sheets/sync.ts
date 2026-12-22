import { current, workDay, type Action, type Delay } from '../../modules/attendance/status';
import { clock } from '../../modules/notifications/delivery';
import type { Block } from './api';

const date = (at:number) => new Date(at).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'});
const workshop = (value:number|null) => value ? `Цех №${value}` : '';
const actions = {arrive:'Приход',move:'Смена цеха',leave:'Уход',late:'Опоздание'};
const statuses = {present:'На месте',left:'Ушёл',late:'Опаздывает',unmarked:'Не отмечался'};

interface Progress { version:number; history_id:number; audit_id:number }
interface Event { id:number; at:number; action:Action['type']; name:string; workshop:number|null; delay:Delay|null }
interface Audit { id:number; at:number; actor:string; action:string; target:string; details:string }

function journal(title:string, cursor:number, header:string[], rows:string[][]):Block {
  return cursor ? {title,start:cursor+1,rows} : {title,start:0,rows:[header,...rows]};
}

export async function sync(db:D1Database, now:number, write:(blocks:Block[])=>Promise<void>) {
  const day=workDay(now);
  const lease=crypto.randomUUID();
  const p = await db.prepare(`UPDATE sheet_progress SET lease=?,expires=?
    WHERE expires<=? AND (version<>synced OR day IS NOT ?) RETURNING *`)
    .bind(lease,now+120000,now,day).first<Progress>();
  if (!p) return;
  try {
    type Person = {name:string;state:string|null};
    const [employees,history,audit] = await db.batch<Person | Event | Audit>([
      db.prepare('SELECT name,state FROM employees WHERE hidden=0 ORDER BY name_key'),
      db.prepare('SELECT * FROM attendance_history WHERE id>? ORDER BY id LIMIT 250').bind(p.history_id),
      db.prepare('SELECT * FROM audit WHERE id>? ORDER BY id LIMIT 250').bind(p.audit_id),
    ]);
    // D1 batch returns the results in statement order, with one shared row type.
    const people = employees.results as Person[];
    const events = history.results as Event[];
    const records = audit.results as Audit[];
    const rows = people.map(e=>{
      const s=current(JSON.parse(e.state??'null'),now);
      const status=s.status==='late' && s.delay ? `Опаздывает на ${s.delay} мин` : statuses[s.status];
      return [e.name,status,s.status==='present'?workshop(s.workshop):'',
        'arrivedAt' in s?clock(s.arrivedAt):'',s.status==='left'?clock(s.leftAt):''];
    });
    await write([
      {title:'Сейчас',start:0,rows:[['Сотрудник','Статус','Цех','Приход','Уход'],...rows]},
      journal('История',p.history_id,['Дата','Время','Сотрудник','Действие','Цех'],
        events.map(e=>[date(e.at),clock(e.at),e.name,e.delay ? `Опоздание на ${e.delay} мин` : actions[e.action],workshop(e.workshop)])),
      journal('Аудит',p.audit_id,['Дата','Время','Кто','Действие','Над кем','Детали'],
        records.map(e=>[date(e.at),clock(e.at),e.actor,e.action,e.target,e.details])),
    ]);
    // Journals are append-only. A retry writes the same range, even if the HTTP response was lost.
    const pending = events.length===250 || records.length===250;
    // Delete only through committed cursors, never a newer batch or an unconfirmed lease.
    await db.batch([
      db.prepare(`UPDATE sheet_progress SET history_id=?,audit_id=?,synced=?,day=?,expires=0,lease=NULL WHERE lease=?`)
        .bind(events.at(-1)?.id??p.history_id,records.at(-1)?.id??p.audit_id,pending?-1:p.version,day,lease),
      db.prepare('DELETE FROM attendance_history WHERE id <= (SELECT history_id FROM sheet_progress WHERE id=1)'),
      db.prepare('DELETE FROM audit WHERE id <= (SELECT audit_id FROM sheet_progress WHERE id=1)'),
    ]);
  } catch (error) {
    await db.prepare('UPDATE sheet_progress SET expires=0,lease=NULL WHERE lease=?').bind(lease).run();
    throw error;
  }
}
