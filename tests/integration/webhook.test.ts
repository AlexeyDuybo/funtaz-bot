import { env, applyD1Migrations } from 'cloudflare:test';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { directory, type Change } from '../../src/modules/employees/directory';
import { notify, remind } from '../../src/modules/notifications/delivery';
import { sync } from '../../src/integrations/google-sheets/sync';
import { writeSheets, type Block } from '../../src/integrations/google-sheets/api';
import worker from '../../src';
import { attendance } from '../../src/db/attendance';
import { workDay } from '../../src/modules/attendance/status';
import { mark } from '../../src/modules/attendance/mark';

const bindings = { DB: env.DB, TESTER_ID:'42', BOT_TOKEN:'123:fake', WEBHOOK_SECRET:'local' };
const user = {id:42,first_name:'Tester',is_bot:true};
const message = {from:user,chat:{type:'private',id:42},message_id:7,date:1,text:'Цех 1'};
const calls: string[] = [];

beforeEach(async () => {
  await env.DB.exec(`DROP TABLE IF EXISTS sheet_progress;
    DROP TABLE IF EXISTS audit;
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

function send(update: object, secret='local', config:Parameters<typeof worker.fetch>[1]=bindings) {
  return worker.fetch(new Request('https://local/telegram', {
    method:'POST', headers:{'X-Telegram-Bot-Api-Secret-Token':secret}, body:JSON.stringify(update),
  }), config);
}

test('invalid secret and unlisted bots never reach Telegram API', async () => {
  expect((await send({update_id:1,message}, 'wrong')).status).toBe(403);
  await send({update_id:2,message:{...message,from:{...user,id:99}}});
  expect(calls).toEqual([]);
});

test.each(['test','production'])('human invitation and revocation in %s',async mode=>{
  const config=mode==='test'?bindings:{DB:env.DB,BOT_TOKEN:'123:fake',WEBHOOK_SECRET:'local',PRODUCTION_BOT_ID:'123'};
  const people=directory(env.DB);
  const admin=(await people.get(42))!;
  const token=await people.invite(admin.id,'Гость',1);
  expect(token).toBeTruthy();
  let update=1;
  async function visit(text:string,is_bot=false) {
    const guest={...message,text,from:{...user,id:88,is_bot},chat:{...message.chat,id:88}};
    expect((await send({update_id:++update,message:guest},'local',config)).status).toBe(200);
  }
  const start=`/start ${token}`;
  await visit(start,true);
  expect(calls).toEqual([]);
  await visit(message.text);
  await visit('/start invalid');
  expect(await people.get(88)).toBeNull();
  await visit(start);
  const guest=(await people.get(88))!;
  expect(guest).toMatchObject({name:'Гость',is_admin:0,state:null});
  await visit(message.text);
  expect((await people.get(88))?.state?.status).toBe('present');
  await people.dialog(admin.id,{kind:'remove',target:guest.id,previous:guest.name,admin:0,confirmation:'ok'},++update);
  expect(await people.confirm(admin.id,'ok',++update)).toBe(true);
  await visit(start);
  await visit(message.text);
  expect(await people.get(88)).toBeNull();
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM attendance_history').first('n')).toBe(1);
});

test('production requires a matching bot, excludes bots and still requires registration',async()=>{
  const prod={DB:env.DB,BOT_TOKEN:'123:fake',WEBHOOK_SECRET:'local',PRODUCTION_BOT_ID:'123'};
  const human={...message,from:{...user,is_bot:false}};
  const update={update_id:1,message:human};
  for (const config of [{...prod,PRODUCTION_BOT_ID:'999'},{...prod,TESTER_ID:'42'}]) {
    expect((await send(update,'local',config)).status).toBe(503);
  }
  await send({update_id:2,message},'local',prod);
  expect(calls).toEqual([]);
  const guest={...human,from:{...human.from,id:88},chat:{...human.chat,id:88}};
  await send({update_id:3,message:guest},'local',prod);
  expect(await directory(env.DB).get(88)).toBeNull();
  expect(await env.DB.prepare('SELECT * FROM attendance_history').first()).toBeNull();
  await send(update,'local',prod);
  expect((await directory(env.DB).get(42))?.state?.status).toBe('present');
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

test('workshop keyboard, back, removal, legacy callback and stale choices', async()=>{
  const replies: {reply_markup:{keyboard:{text:string}[][]}}[]=[];
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    if (url.endsWith('/sendMessage')) replies.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,result:url.endsWith('/getMe')?{...user,id:123,username:'test_bot'}:true});
  });
  let id=0;
  const press=async(text:string)=>{
    expect((await send({update_id:++id,message:{...message,text}})).status).toBe(200);
    const rows=replies.at(-1)!.reply_markup.keyboard.map(row=>row.map(b=>b.text));
    if (!rows.flat().includes('Назад')) expect(rows).toEqual([
      ['🟢 Пришёл','Цех 1','Цех 2'],
      ['🔴 Я ушёл','🔄 Сменить цех'],
      ['🟠 Опаздываю','10','15','30+'],
      ['👥 Кто на месте?'],
      ['⚙️ Ещё'],
    ]);
    return rows.flat();
  };
  await press('/start');
  await press('🔴 Я ушёл');
  expect(await press('🔄 Сменить цех')).toContain(message.text);
  expect(await env.DB.prepare('SELECT id FROM attendance_history').first()).toBeNull();
  expect(await press(message.text)).toContain('🟠 Опаздываю');
  expect(await press('🟠 Опаздываю')).toContain('🔴 Я ушёл');
  expect((await attendance(env.DB).find(42))?.state?.status).toBe('present');
  expect(await press('🔄 Сменить цех')).toEqual(['Цех №1','Цех №2','Без цеха','Назад']);
  expect(await press('Назад')).toContain('🔴 Я ушёл');
  await send({update_id:++id,callback_query:{id:'old',from:user,message,data:'move:2',chat_instance:'1'}});
  await press('🔄 Сменить цех');
  expect(await press('Без цеха')).toContain('🔴 Я ушёл');
  expect(await press('🔴 Я ушёл')).toContain('10');
  expect(await press('Цех №1')).toContain(message.text);
  expect(await press('10')).toContain('🟠 Опаздываю');
  await press(message.text);
  expect(await press('10')).toContain('🔄 Сменить цех');
  await press('🟠 10 мин');
  await press('🟢 Пришёл');
  await press('Цех 2');
  expect((await attendance(env.DB).find(42))?.state).toMatchObject({status:'present',workshop:null});
  expect(await env.DB.prepare("SELECT count(*) AS n FROM attendance_history WHERE action='late'").first('n')).toBe(2);
  const history=await env.DB.prepare('SELECT workshop FROM attendance_history WHERE action=\'move\' ORDER BY id').all();
  expect(history.results).toEqual([{workshop:2},{workshop:null}]);
});

test('delay estimates share one group and only a changed estimate adds history',async()=>{
  await env.DB.prepare("INSERT INTO employees(telegram_id,name,name_key) VALUES (43,'Костя','костя')").run();
  const store=attendance(env.DB);
  const now=Date.now();
  await mark(store,43,{type:'late',delay:'30+'},now,1);
  await mark(store,42,{type:'late',delay:'15'},now,2);
  await mark(store,42,{type:'late',delay:'10'},now,3);
  await mark(store,42,{type:'late',delay:'10'},now,4);
  const {interact}=telegramDialog();
  const reply=await interact('/status',false);
  expect(reply?.text).toContain('🟠 Опаздывают — 2\n• Костя 30+\n• Тест 10');
  const history=await env.DB.prepare('SELECT delay FROM attendance_history ORDER BY id').raw();
  expect(history).toEqual([['30+'],['15'],['10']]);
});

test('emulated refresh answers callback and updates the list', async () => {
  const response = await send({update_id:3,callback_query:{id:'query',from:user,message,data:'refresh',chat_instance:'1'}});
  expect(response.status).toBe(200);
  expect(calls).toContain('answerCallbackQuery');
  expect(calls).toContain('editMessageText');
});

test('expired callback and failed edit do not lose or repeat a toggle',async()=>{
  const config={...bindings,BOT_TOKEN:'987:fake'};
  let edits=0;
  vi.stubGlobal('fetch',async(url:string)=>{
    const method=url.split('/').pop()!;
    calls.push(method);
    if (method==='answerCallbackQuery' || (method==='editMessageText' && ++edits===1))
      return Response.json({ok:false,error_code:400,description:'Bad Request'});
    return Response.json({ok:true,result:method==='getMe'?{...user,id:987,username:'other_bot'}:true});
  });
  const update={update_id:1,callback_query:{id:'query',from:user,message,data:'toggle:late',chat_instance:'1'}};
  for (const status of [503,200]) {
    expect((await send(update,'local',config)).status).toBe(status);
    expect((await directory(env.DB).get(42))?.late).toBe(1);
  }
  expect(edits).toBe(2);
  expect(calls.filter(c=>c==='getMe')).toHaveLength(1);
  await send({update_id:2,message});
  expect(calls.filter(c=>c==='getMe')).toHaveLength(2);
});

test('history failure rolls back both state and update claim', async () => {
  const store = attendance(env.DB);
  await env.DB.prepare('DROP TABLE attendance_history').run();
  await expect(mark(store,42,{type:'late',delay:'15'},1,4)).rejects.toThrow();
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
  await mark(attendance(env.DB),43,{type:'late',delay:'15'},1,4);
  let update=5;
  async function change(kind:Change, target:number, name?:string) {
    const row=(await people.get(target))!;
    await people.dialog(admin.id,{kind,target:row.id,admin:row.is_admin,previous:row.name,confirmation:'ok',name},update++);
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

function telegramDialog() {
  type Reply = {text:string;reply_markup?:{inline_keyboard?:{callback_data:string}[][]}};
  const replies:Reply[]=[];
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    if (url.endsWith('/sendMessage') || url.endsWith('/editMessageText'))
      replies.push(JSON.parse(String(init.body)));
    return Response.json({ok:true,result:url.endsWith('/getMe')?{...user,id:123,username:'test_bot'}:true});
  });
  let update_id=0;
  async function interact(input:string,button=true) {
    replies.length=0;
    update_id++;
    const response=await send(button
      ? {update_id,callback_query:{id:String(update_id),from:user,message,data:input,chat_instance:'1'}}
      : {update_id,message:{...message,text:input}});
    expect(response.status).toBe(200);
    return replies.at(-1);
  }
  async function confirmation(input:string,button=true) {
    const reply=await interact(input,button);
    const buttons=reply?.reply_markup?.inline_keyboard?.flat().map(b=>b.callback_data);
    expect(buttons).toContain('cancel');
    const yes=buttons?.find(b=>b.startsWith('yes:'));
    if (!yes) throw Error('Missing confirmation');
    return yes;
  }
  return {interact,confirmation};
}

test('names stay on one line and typed text cannot trigger admin callbacks',async()=>{
  const {interact}=telegramDialog();
  await interact('invite');
  for (const name of ['А'.repeat(65),'А\nБ','А\u2028Б']) {
    expect((await interact(name,false))?.text).toContain('одной строкой');
  }
  await interact('people',false);
  expect(await env.DB.prepare('SELECT name FROM invitations').first('name')).toBe('people');
  const people=directory(env.DB);
  const admin=(await people.get(42))!;
  await people.dialog(admin.id,{kind:'rename',name:'А\nБ',target:admin.id,previous:admin.name,admin:1,confirmation:'ok'},98);
  expect(await people.confirm(admin.id,'ok',99)).toBe(false);
  expect((await people.get(42))?.name).toBe(admin.name);
});

test('hidden admin keeps subscriptions, reminders and management but cannot mark',async()=>{
  const {interact,confirmation}=telegramDialog();
  const me=(await directory(env.DB).get(42))!;
  await env.DB.exec('UPDATE employees SET reminder=1,arrive=1');
  await interact('Цех 1',false);
  const hide=await confirmation(`hide:${me.id}`);
  const hidden=await interact(hide);
  expect(hidden?.text).toContain('Вы скрыты');
  expect(JSON.stringify(hidden?.reply_markup)).not.toContain('Пришёл');
  await interact(hide);
  expect((await interact('/status',false))?.text).toContain('На месте: 0 из 0');
  expect((await interact(`card:${me.id}`))?.text).toContain('Скрыт');
  for (const command of ['10','Цех 1','🔴 Я ушёл','Цех №2','🔄 Сменить цех','🟠 Опаздываю'])
    expect((await interact(command,false))?.text).toContain('Отметки недоступны');
  await interact(`arrival:${workDay(Date.now())}:0`);
  await interact('move:2');
  const now=Date.parse('2026-12-26T05:30:00Z');
  const sent=vi.fn(async (_id:number,_text:string,_day?:string)=>{});
  await remind(env.DB,now,sent);
  await notify(env.DB,99,'Коллега',{type:'arrive',workshop:1},now,sent);
  expect(sent.mock.calls.map(c=>c[0])).toEqual([42,42]);
  expect(sent.mock.calls[0][2]).toBeUndefined();
  expect(await directory(env.DB).get(42)).toMatchObject({hidden:1,state:null,reminder:1,arrive:1});
  await sync(env.DB,now,async blocks=>{
    expect(blocks[0].rows).toHaveLength(1);
    expect(blocks[1].rows).toHaveLength(2);
    expect(blocks[2].rows).toHaveLength(2);
  });
  expect((await interact(await confirmation(`show:${me.id}`)))?.text).toBe('Не отмечались');
  expect((await interact('Цех 1',false))?.text).toContain('✅');
});

test('only admins can change visibility, including for another employee',async()=>{
  const {interact,confirmation}=telegramDialog();
  await env.DB.exec("INSERT INTO employees(telegram_id,name,name_key) VALUES (43,'Мастер','мастер')");
  const db=directory(env.DB);
  const target=(await db.get(43))!.id;
  expect(JSON.stringify(await interact(`card:${target}`))).toContain(`hide:${target}`);
  await interact(await confirmation(`hide:${target}`));
  expect((await interact('/status',false))?.text).not.toContain('Мастер');
  expect((await interact('people'))?.reply_markup?.inline_keyboard?.flat()).toContainEqual(
    expect.objectContaining({callback_data:`card:${target}`}));
  const action={type:'arrive',workshop:1} as const;
  expect(await mark(attendance(env.DB),43,action,Date.now(),101)).not.toBe('saved');
  const stale=await confirmation(`show:${target}`);
  await env.DB.exec('UPDATE employees SET is_admin=0 WHERE telegram_id=42');
  await interact(stale);
  expect(await interact(`show:${target}`)).toBeUndefined();
  expect((await db.get(43))?.hidden).toBe(1);
  await env.DB.exec('UPDATE employees SET is_admin=1 WHERE telegram_id=42');
  await interact(await confirmation(`show:${target}`));
  expect(await mark(attendance(env.DB),43,action,Date.now(),101)).not.toBe('saved');
  expect(await mark(attendance(env.DB),43,action,Date.now(),102)).toBe('saved');
  expect(await env.DB.prepare('SELECT action FROM audit ORDER BY id').raw()).toEqual([['Скрыть из списка'],['Показать в списке']]);
});

test.each(['/start','/start invalid','cancel','invite','back','Назад'])('redelivered %s preserves a newer rename',async input=>{
  const people=directory(env.DB);
  const admin=(await people.get(42))!;
  const {interact,confirmation}=telegramDialog();
  const button=!input.startsWith('/') && input!=='Назад';
  await interact(input,button);
  await interact(`rename:${admin.id}`);
  const original=button
    ? {update_id:1,callback_query:{id:'1',from:user,message,data:input,chat_instance:'1'}}
    : {update_id:1,message:{...message,text:input}};
  expect((await send(original)).status).toBe(200);
  expect((await people.get(42))?.dialog?.kind).toBe('rename');
  await confirmation('Новое имя',false);
  await interact('invite');
  await send({update_id:3,message:{...message,text:'Новое имя'}});
  expect((await people.get(42))?.dialog?.kind).toBe('invite');
  expect(await env.DB.prepare('SELECT name FROM invitations').first()).toBeNull();
});

test('admin callbacks bind confirmation to the current card and recheck privileges',async()=>{
  await env.DB.exec("INSERT INTO employees(telegram_id,name,name_key) VALUES (43,'Механик','механик')");
  const people=directory(env.DB);
  const target=(await people.get(43))!.id;
  const {interact,confirmation}=telegramDialog();
  expect((await interact('people'))?.reply_markup?.inline_keyboard?.flat()).toContainEqual(
    expect.objectContaining({callback_data:`card:${target}`}));
  expect((await interact(`card:${target}`))?.text).toBe('Механик\nСотрудник\nНе отмечался');
  const stale=await confirmation(`remove:${target}`);
  await interact('cancel');
  await interact(`rename:${target}`);
  const rename=await confirmation('Мастер',false);
  await interact(stale);
  expect((await people.get(43))?.name).toBe('Механик');
  await interact(rename);
  await interact(rename);
  expect((await people.get(43))?.name).toBe('Мастер');
  await interact(await confirmation(`promote:${target}`));
  expect((await people.get(43))?.is_admin).toBe(1);
  const remove=await confirmation(`remove:${target}`);
  await env.DB.exec('UPDATE employees SET is_admin=0 WHERE telegram_id=42');
  expect(await interact(remove)).toBeUndefined();
  expect(await interact('people')).toBeUndefined();
  expect(await people.get(43)).not.toBeNull();
  const audit=await env.DB.prepare('SELECT details FROM audit ORDER BY id').all();
  expect(audit.results).toEqual([{details:'Механик → Мастер'},{details:'Сотрудник → Администратор'}]);
});

test('reminder switches persist and a current reminder cannot move an employee already present',async()=>{
  const {interact}=telegramDialog();
  const panel=()=>interact('/reminder',false);
  expect((await panel())?.text).toContain('08:30 МСК · выключено');
  await interact('toggle:reminder');
  expect((await panel())?.text).toContain('08:30 МСК · включено');
  await interact('toggle:reminder');
  expect((await panel())?.text).toContain('08:30 МСК · выключено');
  const day=workDay(Date.now());
  await interact(`arrival:${day}:0`);
  await interact(`arrival:${day}:1`);
  expect((await directory(env.DB).get(42))?.state).toMatchObject({status:'present',workshop:1});
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM attendance_history').first('n')).toBe(1);
});

test('weekday buttons persist, select all never clears, and disabled settings ignore stale buttons',async()=>{
  const {interact}=telegramDialog();
  const days=async()=> (await directory(env.DB).get(42))?.reminder_days;
  expect(JSON.stringify(await interact('toggle:reminder'))).toContain('✅ Все дни');
  await interact('day:all');
  expect(await days()).toBe(127);
  expect(JSON.stringify(await interact('day:6'))).toContain('⬜ Вс');
  expect(await days()).toBe(63);
  await interact('toggle:reminder');
  await interact('day:all');
  expect(JSON.stringify(await interact('/reminder',false))).not.toContain('day:');
  expect(JSON.stringify(await interact('toggle:reminder'))).toContain('⬜ Вс');
  for (let i=0;i<6;i++) await interact(`day:${i}`);
  expect(await days()).toBe(0);
  expect((await interact('/reminder',false))?.text).toContain('Дни не выбраны');
  const sent=vi.fn(async()=>{});
  await remind(env.DB,Date.parse('2026-12-21T05:30:00Z'),sent);
  expect(sent).not.toHaveBeenCalled();
  await interact('day:all');
  await interact('day:0');
  expect(await days()).toBe(126);
  const db=directory(env.DB);
  const actor=(await db.get(42))!.id;
  await db.reminderDay(actor,'0',501);
  await db.reminderDay(actor,'0',501);
  expect(await days()).toBe(127);
});

test('each weekday only reaches its own subscribers from Monday through Sunday',async()=>{
  const monday=Date.parse('2026-12-21T05:30:00Z');
  for(let i=0;i<7;i++) {
    await env.DB.prepare('INSERT INTO employees(telegram_id,name,name_key,reminder,reminder_days) VALUES (?,?,?,1,?)')
      .bind(100+i,String(i),String(i),1<<i).run();
  }
  for(let i=0;i<7;i++) {
    const ids:number[]=[];
    await remind(env.DB,monday+i*86400000,async id=>ids.push(id));
    expect(ids).toEqual([100+i]);
  }
});

test('weekend reminders cover all statuses once each day, excluding opted-out employees',async()=>{
  const saturday=Date.parse('2026-12-26T05:30:00Z');
  await env.DB.exec("INSERT INTO employees(telegram_id,name,name_key,reminder) VALUES (43,'A','a',1),(44,'B','b',1),(45,'C','c',1),(46,'D','d',1)");
  const store=attendance(env.DB);
  await mark(store,44,{type:'late',delay:'15'},saturday-60000,1);
  await mark(store,45,{type:'arrive',workshop:2},saturday-60000,2);
  await mark(store,46,{type:'arrive',workshop:null},saturday-60000,3);
  await mark(store,46,{type:'leave'},saturday-1000,4);
  for (const now of [saturday,saturday+86400000]) {
    const sent:number[]=[];
    const deliver=async(id:number)=>{sent.push(id);};
    await remind(env.DB,now-60000,deliver);
    expect(sent).toHaveLength(0);
    await Promise.all([remind(env.DB,now,deliver),remind(env.DB,now,deliver)]);
    expect(sent.sort()).toEqual([43,44,45,46]);
  }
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
  await notify(env.DB,admin.id,admin.name,{type:'late',delay:'15'},now,deliver);
  await notify(env.DB,admin.id,admin.name,{type:'move',workshop:1},now,deliver);
  expect(sent.sort()).toEqual([43,44]);
  sent.length=0;
  await remind(env.DB,now-60000,deliver);
  expect(sent).toHaveLength(0);
  await expect(remind(env.DB,now,deliver)).rejects.toThrow('Telegram reminder failures: 1');
  expect(sent.sort()).toEqual([43,44]);
  sent.length=0;
  const recovered=async(id:number)=>{sent.push(id);};
  await Promise.all([remind(env.DB,now,recovered),remind(env.DB,now,recovered)]);
  expect(sent).toEqual([43]);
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

test('morning cron sends reminders without Google and removes only updates older than seven days',async()=>{
  const scheduledTime=Date.parse('2026-12-26T05:30:00Z');
  const cutoff=scheduledTime/1000-7*86400;
  await env.DB.prepare('UPDATE employees SET reminder=1').run();
  await env.DB.prepare("INSERT INTO processed_updates VALUES (1,'old',?),(2,'boundary',?)").bind(cutoff-1,cutoff).run();
  const event={scheduledTime,cron:'30 5 * * *',noRetry(){}};
  await worker.scheduled(event,bindings);
  expect(calls.filter(c=>c==='sendMessage')).toHaveLength(1);
  expect(await env.DB.prepare('SELECT id FROM processed_updates').raw()).toEqual([[2]]);
  await expect(worker.scheduled({...event,cron:'*/5 * * * *'},bindings)).rejects.toThrow('Invalid Sheets configuration');
});

test.each([249,250,251,501])('Sheets drains %i events across consecutive runs',async count=>{
  const numbers = 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)';
  await env.DB.batch([
    env.DB.prepare(`${numbers} INSERT INTO attendance_history(employee_id,name,action,at)
      SELECT 1,'E'||n,'leave',1 FROM seq`).bind(count),
    env.DB.prepare(`${numbers} INSERT INTO audit(op,at,actor,action,target,details)
      SELECT 'op'||n,1,'A'||n,'change','target','' FROM seq`).bind(751-count),
  ]);
  const journals:string[][]=[[],[]];
  const now=Date.now();
  for (let i=0;i<4;i++) await sync(env.DB,now+i*300000,async blocks=>{
    for (const [j,block] of blocks.slice(1).entries()) {
      if (!block.rows.length) continue;
      expect(block.start).toBe(journals[j].length);
      journals[j].push(...block.rows.map(row=>row[2]));
    }
  });
  for (const [j,size] of [count,751-count].entries()) {
    expect(journals[j].slice(1)).toEqual(Array.from({length:size},(_,i)=>(j?'A':'E')+(i+1)));
  }
  expect(await env.DB.prepare('SELECT history_id,audit_id,version=synced FROM sheet_progress').raw())
    .toEqual([[count,751-count,1]]);
  expect(await env.DB.prepare('SELECT id FROM attendance_history UNION ALL SELECT id FROM audit').first()).toBeNull();
});

test('events added during upload survive cleanup and retain their row numbers',async()=>{
  const store=attendance(env.DB);
  const now=Date.now();
  await mark(store,42,{type:'late',delay:'10'},now,1);
  await sync(env.DB,now,async()=>{
    await mark(store,42,{type:'arrive',workshop:1},now,2);
  });
  expect(await env.DB.prepare('SELECT id FROM attendance_history').raw()).toEqual([[2]]);
  await sync(env.DB,now+300000,async blocks=>{
    expect(blocks[1].start).toBe(2);
    expect(blocks[1].rows[0][3]).toBe('Приход');
  });
  expect(await env.DB.prepare('SELECT id FROM attendance_history').first()).toBeNull();
});

test('lost Sheets response rewrites the same rows; no work without changes; daily reset has no event', async()=>{
  const now=Date.parse('2026-12-22T17:59:00Z');
  const store=attendance(env.DB);
  await mark(store,42,{type:'arrive',workshop:1},now,11);
  await directory(env.DB).invite((await store.find(42))!.id,'=1+1',12);
  const writes:Block[][]=[];
  const write=async(blocks:Block[])=>{writes.push(blocks);};
  await expect(sync(env.DB,now,async blocks=>{
    await write(blocks);
    throw Error('timeout');
  })).rejects.toThrow('timeout');
  expect(await env.DB.prepare('SELECT id FROM attendance_history').raw()).toEqual([[1]]);
  expect(await env.DB.prepare('SELECT id FROM audit').raw()).toEqual([[1]]);
  await Promise.all([sync(env.DB,now,write),sync(env.DB,now,write)]);
  await sync(env.DB,now,write);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(await env.DB.prepare('SELECT id FROM attendance_history').first()).toBeNull();
  expect(await env.DB.prepare('SELECT id FROM audit').first()).toBeNull();
  expect(writes[0][0].rows[1]).toEqual(['Тест','На месте','Цех №1','20:59','']);
  expect(writes[0][2].rows[1][4]).toBe('=1+1');
  await sync(env.DB,now+60000,write);
  expect(writes[2][0].rows[1]).toEqual(['Тест','Не отмечался','','','']);
  expect(writes[2][1].rows).toHaveLength(0);
  await mark(store,42,{type:'late',delay:'15'},now+61000,13);
  await sync(env.DB,now+120000,write);
  expect(writes[3][1].start).toBe(2);
  expect(writes[3][0].rows[1][1]).toBe('Опаздывает на 15 мин');
  expect(writes[3][1].rows[0][3]).toBe('Опоздание на 15 мин');
});

test('Workers accepts Google requests, does not follow redirects and writes names as literal strings', async()=>{
  const keys=await crypto.subtle.generateKey({
    name:'RSASSA-PKCS1-v1_5',hash:'SHA-256',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),
  },true,['sign','verify']);
  if (!('privateKey' in keys)) throw Error('Expected RSA key pair');
  const bytes=await crypto.subtle.exportKey('pkcs8',keys.privateKey);
  if (!(bytes instanceof ArrayBuffer)) throw Error('Expected PKCS8 bytes');
  const credentials={SHEET_ID:'local',GOOGLE_EMAIL:'test@example.invalid',
    GOOGLE_KEY:btoa(String.fromCharCode(...new Uint8Array(bytes)))};
  let body='';
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    const request=new Request(url,init);
    expect(request.redirect).toBe('manual');
    if (url.endsWith('/token')) return Response.json({access_token:'fake'});
    if (request.method==='GET') return Response.json({sheets:[]});
    body=await request.text();
    return Response.json({});
  });
  await writeSheets(credentials,[{title:'Сейчас',start:0,rows:[['=1+1']]}]);
  expect(body).toContain('"stringValue":"=1+1"');
  expect(body).not.toContain('formulaValue');
  vi.stubGlobal('fetch',async()=>new Response(null,{status:302}));
  await expect(writeSheets(credentials,[])).rejects.toThrow('Google OAuth failed');
});
