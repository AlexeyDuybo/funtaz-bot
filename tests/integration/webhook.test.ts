import { env, applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import worker from '../../src';
import { attendance } from '../../src/db/attendance';
import { mark } from '../../src/modules/attendance/mark';

const bindings = { DB: env.DB, TESTER_ID:'42', BOT_TOKEN:'123:fake', WEBHOOK_SECRET:'local' };
const user = {id:42,first_name:'Tester',is_bot:true};
const message = {from:user,chat:{type:'private',id:42},message_id:7,date:1,text:'🟢 Пришёл — Цех №1'};
const calls: string[] = [];

beforeEach(async () => {
  for (const table of ['employees', 'attendance_history', 'processed_updates', 'd1_migrations'])
    await env.DB.prepare('DROP TABLE IF EXISTS ' + table).run();
  await applyD1Migrations(env.DB, env.MIGRATIONS);
  await env.DB.prepare("INSERT INTO employees(telegram_id,name) VALUES (42,'Тест')").run();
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
