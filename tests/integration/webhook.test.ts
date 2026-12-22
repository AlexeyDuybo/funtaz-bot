import { env, applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { directory, type Change } from '../../src/modules/employees/directory';
import { notify, remind } from '../../src/modules/notifications/delivery';
import worker from '../../src';
import { attendance } from '../../src/db/attendance';
import { mark } from '../../src/modules/attendance/mark';

const bindings = { DB: env.DB, TESTER_ID:'42', BOT_TOKEN:'123:fake', WEBHOOK_SECRET:'local' };
const user = {id:42,first_name:'Tester',is_bot:true};
const message = {from:user,chat:{type:'private',id:42},message_id:7,date:1,text:'🟢 Пришёл — Цех №1'};
const calls: string[] = [];

beforeEach(async () => {
  await env.DB.exec(`DROP TABLE IF EXISTS audit;
    DROP TABLE IF EXISTS invitations;
    DROP TABLE IF EXISTS employees;
    DROP TABLE IF EXISTS attendance_history;
    DROP TABLE IF EXISTS processed_updates;
    DROP TABLE IF EXISTS d1_migrations;`);
  await applyD1Migrations(env.DB, env.MIGRATIONS);
  await env.DB.prepare("INSERT INTO employees(telegram_id,name,name_key,is_admin) VALUES (42,'Тест','тест',1)").run();
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    const method = String(url).split('/').pop()!;
    calls.push(method);
    return Response.json({ok:true,result:method === 'getMe' ? {...user,id:123,username:'test_bot'} : true});
  });
});
afterEach(() => vi.unstubAllGlobals());

function send(update: object, secret='local') {
  return worker.fetch(new Request('https://local/telegram', {
    method:'POST', headers:{'X-Telegram-Bot-Api-Secret-Token':secret}, body:JSON.stringify(update),
  }), bindings);
}

test('invalid secret and strangers never reach Telegram API', async () => {
  expect((await send({update_id:1,message}, 'wrong')).status).toBe(403);
  await send({update_id:2,message:{...message,from:{...user,id:99}}});
  expect(calls).toEqual([]);
});

test('one history event on concurrent delivery; stale arrival cannot undo departure', async () => {
  const update = {update_id:1,message};
  const responses = await Promise.all([send(update),send(update)]);
  expect(responses.map(r=>r.status)).toEqual([200,200]);
  expect(calls).toContain('sendMessage');
  await send({update_id:2,message:{...message,text:'🔴 Я ушёл'}});
  await send(update);
  expect((await attendance(env.DB).find(42))?.state?.status).toBe('left');
  expect((await env.DB.prepare('SELECT action FROM attendance_history ORDER BY id').all()).results)
    .toEqual([{action:'arrive'},{action:'leave'}]);
});

test('emulated refresh answers callback and updates the list', async () => {
  const response = await send({update_id:3,callback_query:{id:'query',from:user,message,data:'refresh',chat_instance:'1'}});
  expect(response.status).toBe(200);
  expect(calls).toContain('answerCallbackQuery');
  expect(calls).toContain('editMessageText');
});

test('history failure rolls back both state and update claim', async () => {
  const store = attendance(env.DB);
  await env.DB.prepare('DROP TABLE attendance_history').run();
  await expect(mark(store,42,{type:'late'},1,4)).rejects.toThrow();
  expect((await store.find(42))?.state).toBeNull();
  expect(await env.DB.prepare('SELECT * FROM processed_updates').first()).toBeNull();
});

test('only one activation wins; registered users, stale links and conflicting names are rejected', async () => {
  const people = directory(env.DB);
  const admin = (await people.get(42))!;
  expect(await people.invite(admin.id,'  ТЕст ',1)).toBeNull();
  const link = (await people.invite(admin.id,'  Механик  ',2))!;
  const second = (await people.invite(admin.id,'МЕХАНИК',3))!;
  expect(await people.join(42,link,4)).toBe(false);
  const winners = await Promise.all([people.join(43,link,5),people.join(44,link,6)]);
  expect(winners.filter(Boolean)).toHaveLength(1);
  expect(await people.join(45,link,7)).toBe(false);
  expect(await people.join(45,second,8)).toBe(false);
  const user = (await people.get(winners[0]?43:44))!;
  expect(user.name).toBe('Механик');
  expect(await people.invite(user.id,'Другой',9)).toBeNull();
  expect(await people.list(user.id)).toEqual([]);
  expect(await env.DB.prepare('SELECT count(*) FROM audit').first('count(*)')).toBe(3);
});

test('confirmation binds target and permissions; history survives removal; rejoin starts clean', async () => {
  const people=directory(env.DB);
  const admin=(await people.get(42))!;
  const token=(await people.invite(admin.id,'Механик',1))!;
  await people.join(43,token,2);
  const user=(await people.get(43))!;
  await people.toggle(user.id,'late',3);
  await mark(attendance(env.DB),43,{type:'late'},1,4);
  let update=5;
  async function change(kind:Change, target:number, name?:string) {
    const row=(await people.get(target))!;
    await people.dialog(admin.id,{kind,target:row.id,admin:row.is_admin,previous:row.name,confirmation:'ok',name});
    return people.confirm(admin.id,'ok',update++);
  }
  expect(await change('remove',42)).toBe(false);
  expect(await change('demote',42)).toBe(false);
  expect(await change('rename',43,'тЕСт')).toBe(false);
  expect(await change('rename',43,'Мастер')).toBe(true);
  expect(await people.confirm(admin.id,'ok',update++)).toBe(false);
  expect(await change('promote',43)).toBe(true);
  expect(await change('demote',43)).toBe(true);
  expect(await change('promote',43)).toBe(true);
  expect(await change('remove',43)).toBe(true);
  expect(await people.get(43)).toBeNull();
  expect(await people.list(user.id)).toEqual([]);
  expect(await env.DB.prepare('SELECT name FROM attendance_history').first('name')).toBe('Механик');
  expect(await env.DB.prepare('SELECT target FROM audit ORDER BY id DESC').first('target')).toBe('Мастер');
  await people.join(43,(await people.invite(admin.id,'Мастер',update++))!,update++);
  expect(await people.get(43)).toMatchObject({is_admin:0,late:0,state:null});
});

test('notifications exclude sender and moves, isolate failures, deduplicate settings and reminders',async()=>{
  await env.DB.exec("INSERT INTO employees(telegram_id,name,name_key,late,reminder) VALUES (43,'A','a',1,1),(44,'B','b',1,1)");
  const people=directory(env.DB);
  const admin=(await people.get(42))!;
  await people.toggle(admin.id,'late',1);
  await people.toggle(admin.id,'late',1);
  expect((await people.get(42))?.late).toBe(1);
  const now=Date.parse('2026-12-26T05:30:00Z');
  const sent:number[]=[];
  const deliver=async(id:number)=>{sent.push(id);if(id===43) throw Error('offline');};
  await notify(env.DB,admin.id,admin.name,{type:'late'},now,deliver);
  await notify(env.DB,admin.id,admin.name,{type:'move',workshop:1},now,deliver);
  expect(sent.sort()).toEqual([43,44]);
  sent.length=0;
  await remind(env.DB,now-60000,deliver);
  expect(sent).toHaveLength(0);
  await remind(env.DB,now,deliver);
  await remind(env.DB,now,deliver);
  expect(sent.sort()).toEqual([43,44]);
});

test('old reminder cannot mark attendance and a duplicate callback cannot toggle twice', async()=>{
  const callback=(data:string)=>({id:'cb',from:user,message,data,chat_instance:'1'});
  await send({update_id:1,callback_query:callback('arrival:2020-01-01:1')});
  expect((await attendance(env.DB).find(42))?.state).toBeNull();
  const update={update_id:2,callback_query:callback('toggle:arrive')};
  expect((await send(update)).status).toBe(200);
  await send(update);
  expect((await directory(env.DB).get(42))?.arrive).toBe(1);
});
