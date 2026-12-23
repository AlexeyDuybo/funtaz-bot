import { workDay, type Action } from '../attendance/status';

type Deliver = (id:number,text:string,day?:string)=>Promise<unknown>;

export function clock(now:number) {
  return new Date(now).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'});
}

export async function notify(db:D1Database, actor:number, name:string, action:Action, now:number, send:Deliver) {
  if (action.type==='move') return;
  let text: string;
  if (action.type==='late') text = `🟠 ${name} опаздывает на ${action.delay} мин`;
  else if (action.type==='leave') text = `🔴 ${name} ушёл · ${clock(now)}`;
  else {
    const place = action.workshop ? `Цех №${action.workshop}` : 'Без цеха';
    text = `🟢 ${name} на месте · ${place} · ${clock(now)}`;
  }
  const {results} = await db.prepare(`SELECT telegram_id FROM employees WHERE id<>?
    AND CASE ? WHEN 'late' THEN late WHEN 'arrive' THEN arrive WHEN 'leave' THEN leave END=1`)
    .bind(actor,action.type).all<{telegram_id:number}>();
  const deliveries = await Promise.allSettled(results.map(async e=>send(e.telegram_id,text)));
  const failed = deliveries.filter(d=>d.status==='rejected').length;
  if (failed) console.warn('Telegram notification failures:',failed);
}

export async function remind(db:D1Database, now:number, send:Deliver) {
  if (clock(now)!=='08:30') return;
  const day = workDay(now);
  // At 08:30 Moscow it is 05:30 on the same UTC date. Monday is bit zero.
  const weekday = (new Date(now).getUTCDay()+6)%7;
  const {results} = await db.prepare(`UPDATE employees SET reminded_on=?
    WHERE reminder=1 AND (reminder_days & ?)<>0 AND reminded_on IS NOT ?
    RETURNING id,telegram_id,hidden`).bind(day,1 << weekday,day).all<{id:number;telegram_id:number;hidden:number}>();
  const deliveries = await Promise.allSettled(results.map(async e=>e.hidden
    ? send(e.telegram_id,'Доброе утро! Вы скрыты из списка. Отметки недоступны.')
    : send(e.telegram_id,'Доброе утро! Не забудьте отметиться.',day)));
  // Reserve before sending to exclude concurrent runs. Release only failed recipients.
  const failed = results.filter((_,i)=>deliveries[i].status==='rejected').map(e=>e.id);
  if (failed.length) {
    await db.prepare(`UPDATE employees SET reminded_on=NULL
      WHERE reminded_on=? AND id IN (SELECT value FROM json_each(?))`).bind(day,JSON.stringify(failed)).run();
    throw new Error(`Telegram reminder failures: ${failed.length}`);
  }
}
