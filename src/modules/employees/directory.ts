import type { State } from '../attendance/status';

export type Setting = 'late' | 'arrive' | 'leave' | 'reminder';
export type Change = 'promote' | 'demote' | 'remove' | 'rename' | 'hide' | 'show';
export const labels = {
  promote:'Назначить администратором', demote:'Снять права администратора',
  hide:'Скрыть из списка', show:'Показать в списке',
  remove:'Удалить сотрудника', rename:'Изменить имя',
};
export interface Dialog {
  kind: Change | 'invite';
  target?: number;
  previous?: string;
  admin?: number;
  name?: string;
  confirmation?: string;
}
export interface Member extends Record<Setting,number> {
  id: number;
  name: string;
  is_admin: number;
  hidden: number;
  reminder_days: number;
  dialog: Dialog | null;
  state: State | null;
}

export function displayName(input:string) {
  const name=input.trim().normalize('NFC');
  return name && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) && Array.from(name).length<=64 ? name : null;
}

function normalize(name: string) {
  return name.trim().normalize('NFC').toLowerCase();
}

async function hash(token: string) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('');
}

export function directory(db: D1Database) {
  const sql = (text:string,...values:unknown[]) => db.prepare(text).bind(...values);
  const admin = 'EXISTS (SELECT 1 FROM employees WHERE id=? AND is_admin=1)';
  // Each mutation is guarded by a unique operation id, not changes() across D1 statements.
  const allowed = 'EXISTS (SELECT 1 FROM audit WHERE op=?)';
  const fresh = 'EXISTS (SELECT 1 FROM processed_updates WHERE id=? AND attempt=?)';
  const claim = (id:number,op:string) => sql('INSERT OR IGNORE INTO processed_updates VALUES (?,?,unixepoch())',id,op);

  async function get(telegramId:number):Promise<Member|null> {
    const row = await sql('SELECT * FROM employees WHERE telegram_id=?',telegramId)
      .first<Omit<Member,'state'|'dialog'> & {state:string|null;dialog:string|null}>();
    return row && {...row,state:JSON.parse(row.state ?? 'null'),dialog:JSON.parse(row.dialog ?? 'null')};
  }

  return {
    get,
    async list(actor:number) {
      return (await sql(`SELECT id,name,is_admin,hidden,state FROM employees WHERE ${admin} ORDER BY name_key`,actor)
        .all<{id:number;name:string;is_admin:number;hidden:number;state:string|null}>()).results;
    },
    async dialog(actor:number, value:Dialog|null, update:number) {
      const op = crypto.randomUUID();
      const [,changed] = await db.batch([
        claim(update,op),
        sql(`UPDATE employees SET dialog=? WHERE id=? AND is_admin=1 AND ${fresh} RETURNING id`,
          value ? JSON.stringify(value) : null,actor,update,op),
      ]);
      return changed.results.length===1;
    },
    async invite(actor:number, input:string, update:number) {
      const name = displayName(input);
      if (!name) return null;
      const key = normalize(name);
      const token = crypto.randomUUID().replaceAll('-','');
      const op = crypto.randomUUID();
      const [,audit] = await db.batch([
        claim(update,op),
        sql(`INSERT INTO audit(op,at,actor,action,target,details)
          SELECT ?,?,name,'Выдача приглашения',?,''
          FROM employees WHERE id=? AND is_admin=1 AND ${fresh}
          AND NOT EXISTS (SELECT 1 FROM employees WHERE name_key=?) RETURNING id`,
          op,Date.now(),name,actor,update,op,key),
        sql(`INSERT INTO invitations SELECT ?,?,?,? WHERE ${allowed}`,await hash(token),name,key,actor,op),
        sql(`UPDATE employees SET dialog=NULL WHERE id=? AND ${allowed}`,actor,op),
      ]);
      return audit.results.length ? token : null;
    },
    async join(telegramId:number, token:string, update:number) {
      const digest = await hash(token);
      const op = crypto.randomUUID();
      const [,audit] = await db.batch([
        claim(update,op),
        sql(`INSERT INTO audit(op,at,actor,action,target,details)
          SELECT ?,?,name,'Активация приглашения',name,'' FROM invitations i
          WHERE hash=? AND ${fresh} AND NOT EXISTS
          (SELECT 1 FROM employees e WHERE e.telegram_id=? OR e.name_key=i.name_key) RETURNING id`,
          op,Date.now(),digest,update,op,telegramId),
        sql(`INSERT INTO employees(telegram_id,name,name_key)
          SELECT ?,name,name_key FROM invitations WHERE hash=? AND ${allowed}`,telegramId,digest,op),
        sql(`DELETE FROM invitations WHERE hash=? AND ${allowed}`,digest,op),
        // /start with a payload shares the activation's update claim.
        sql(`UPDATE employees SET dialog=NULL WHERE telegram_id=? AND is_admin=1 AND ${fresh}`,telegramId,update,op),
      ]);
      return audit.results.length === 1;
    },
    async confirm(actor:number, confirmation:string, update:number) {
      const row = await sql('SELECT dialog FROM employees WHERE id=? AND is_admin=1',actor).first<{dialog:string}>();
      if (!row?.dialog) return false;
      const d:Dialog = JSON.parse(row.dialog);
      if (!confirmation || d.confirmation !== confirmation || !d.target || d.kind==='invite') return false;
      const visibility = d.kind==='hide' || d.kind==='show';
      if (actor===d.target && d.kind!=='rename' && !visibility) return false;
      const name = displayName(d.name ?? '');
      if (d.kind==='rename' && !name) return false;
      if (d.kind==='promote' && d.admin || d.kind==='demote' && !d.admin) return false;
      const key = normalize(name ?? '');
      const op = crypto.randomUUID();
      let details = d.admin ? 'Администратор → Сотрудник' : 'Сотрудник → Администратор';
      if (d.kind==='rename') details=`${d.previous} → ${name}`;
      if (d.kind==='remove') details='';
      if (visibility) details=d.kind==='hide'?'В списке → Скрыт':'Скрыт → В списке';
      const condition = ` WHERE id=? AND ${allowed}`;
      let change: D1PreparedStatement;
      if (d.kind==='remove') change=sql(`DELETE FROM employees${condition}`,d.target,op);
      else if (d.kind==='rename') change=sql(`UPDATE employees SET name=?,name_key=?${condition}`,name,key,d.target,op);
      else if (visibility) change=sql(`UPDATE employees SET hidden=?,state=NULL,action=NULL,changed_at=NULL,
        revision=revision+1${condition}`,Number(d.kind==='hide'),d.target,op);
      else change=sql(`UPDATE employees SET is_admin=?,dialog=NULL${condition}`,Number(d.kind==='promote'),d.target,op);
      const [,audit] = await db.batch([
        claim(update,op),
        sql(`INSERT INTO audit(op,at,actor,action,target,details)
          SELECT ?,?,a.name,?,t.name,? FROM employees a,employees t
          WHERE a.id=? AND a.is_admin=1 AND a.dialog=? AND t.id=? AND t.name=? AND t.is_admin=?
          AND t.hidden IS NOT ? AND ${fresh}
          AND NOT EXISTS(SELECT 1 FROM employees WHERE name_key=? AND id<>t.id) RETURNING id`,
          op,Date.now(),labels[d.kind],details,actor,row.dialog,d.target,d.previous,d.admin,
          visibility?Number(d.kind==='hide'):null,update,op,key),
        change,
        sql('UPDATE employees SET dialog=NULL WHERE id=? AND dialog=?',actor,row.dialog),
      ]);
      return audit.results.length===1;
    },
    async reminderDay(actor:number, day:string, update:number) {
      if (!/^(all|[0-6])$/.test(day)) return;
      const op = crypto.randomUUID();
      const bit = day==='all' ? 0 : 1 << Number(day);
      // SQLite has no XOR. Subtract the selected bit twice when it was already set.
      await db.batch([claim(update,op),sql(`UPDATE employees SET reminder_days=
        CASE WHEN ?=0 THEN 127 ELSE reminder_days + ? - 2*(reminder_days & ?) END
        WHERE id=? AND reminder=1 AND ${fresh}`,bit,bit,bit,actor,update,op)]);
    },
    async toggle(actor:number, setting:Setting, update:number) {
      if (!['late','arrive','leave','reminder'].includes(setting)) return;
      const op = crypto.randomUUID();
      await db.batch([claim(update,op),sql(`UPDATE employees SET ${setting}=1-${setting} WHERE id=? AND ${fresh}`,
        actor,update,op)]);
    },
  };
}

export type Directory = ReturnType<typeof directory>;
