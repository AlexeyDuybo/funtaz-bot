import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkSheets, credentials } from './sheets.mjs';
import { config, connect, ask, cursor } from './telegram.mjs';

const db = 'funtaz-test';
const uuid = '2dabc887-3729-480f-88c9-9b4fcd1123cd';
function wrangler(...args) {
  try {
    return execFileSync('node_modules/.bin/wrangler', args, {
      encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:90000,
      env: { ...process.env, NO_COLOR:'1', WRANGLER_SEND_METRICS:'false' },
    });
  } catch (error) {
    const code = error.stderr?.match(/code: (\d+)/)?.[1];
    throw Error(`Wrangler ${args[0]} failed: ${code ?? error.status}`);
  }
}
function query(sql) {
  const output = wrangler('d1','execute',db,'--remote','--json','--command',sql);
  return JSON.parse(output)[0].results;
}

async function checkDialogs(bots,employee) {
  const panel=await ask(employee,'/reminder');
  if (!panel.text.includes('08:30 МСК · выключено') ||
    !panel.reply_markup?.inline_keyboard.flat().some(b=>b.callback_data==='toggle:reminder'))
    throw Error('New employee reminder is not disabled');

  // Prepare the state normally entered via the inline rename button.
  const admin=bots.tester.id;
  const member=bots.mechanic.id;
  query(`UPDATE employees SET dialog=(SELECT json_object('kind','rename','target',id,
    'previous',name,'admin',is_admin) FROM employees WHERE telegram_id=${member})
    WHERE telegram_id=${admin} AND is_admin=1`);
  const prompt=await ask(bots,'Мастер E2E');
  const buttons=prompt.reply_markup?.inline_keyboard.flat() ?? [];
  if (!prompt.text.includes('Механик E2E → Мастер E2E') ||
    !buttons.some(b=>b.callback_data?.startsWith('yes:')) || !buttons.some(b=>b.callback_data==='cancel'))
    throw Error('Missing rename confirmation');
  await sleep(1100);
  await ask(bots,'/start');
  const [result]=query(`SELECT dialog IS NULL AS cleared,
    EXISTS(SELECT 1 FROM employees WHERE telegram_id=${member} AND name='Механик E2E') AS unchanged
    FROM employees WHERE telegram_id=${admin}`);
  if (!result?.cleared || !result.unchanged) throw Error('Rename was not cancelled');
  console.log('Меню напоминания, подтверждение имени и отмена через /start OK');
}

function checkList(text,heading,name) {
  const groups=text.split('\n\n').slice(1).map(group=>group.split('\n'));
  const size=groups.reduce((n,g)=>n+g.length-1,0);
  const present=groups.filter(([label])=>/^(🔧|🟢)/u.test(label)).reduce((n,g)=>n+g.length-1,0);
  if (!text.includes(`На месте: ${present} из ${size}\n`) ||
      !groups.some(g=>g[0].startsWith(heading) && g.includes(`• ${name}`)))
    throw Error('Wrong attendance group or total');
}

async function run() {
  const bots = await connect();
  const {app, tester, mechanic, stranger} = bots;
  if (process.argv[2] === 'chat') {
    const text = process.argv[3] || '/status';
    if (!['/start','/status','🔄 Сменить цех','Цех №1','Цех №2','Без цеха','Назад','🟢 Пришёл — Цех №1','🟢 Пришёл — Цех №2','🟢 Пришёл без цеха','🔴 Я ушёл','🟠 Опаздываю','10','15','30+'].includes(text))
      throw Error('Unsupported test command');
    const role = process.argv[4] ?? 'tester';
    if (!['tester','mechanic','stranger'].includes(role)) throw Error('Unknown test role');
    console.log((await ask({app,tester:bots[role]}, text)).text);
    return;
  }
  if (!config.sheet || config.sheet !== process.env.GOOGLE_TEST_SPREADSHEET_ID) throw Error('Unexpected spreadsheet');
  const worker = JSON.parse(await readFile('wrangler.jsonc','utf8'));
  const [binding] = worker.d1_databases;
  if (worker.name !== db || worker.routes || worker.route || binding.database_id !== uuid ||
      binding.database_name !== db || !JSON.parse(wrangler('d1','list','--json')).some(d=>d.name===db && d.uuid===uuid))
    throw Error('Test resource mismatch');
  if (process.argv[2] === 'deploy') {
    console.log('D1: миграции');
    wrangler('d1','migrations','apply',db,'--remote');
    query(`INSERT INTO employees(telegram_id,name,name_key,is_admin) VALUES (${tester.id},'Тестовый механик','тестовый механик',1)
      ON CONFLICT(telegram_id) DO UPDATE SET name_key='тестовый механик',is_admin=1 WHERE name='Тестовый механик'`);
    const allowed=[tester.id,mechanic.id,stranger.id];
    const path = '.secrets/deploy.json';
    await writeFile(path, JSON.stringify({
      ...await credentials(config.sheet),
      BOT_TOKEN:app.token, TESTER_ID:allowed.join(','), WEBHOOK_SECRET:config.secret,
    }), {flag:'wx',mode:0o600});
    let output;
    try {
      console.log('Worker: деплой');
      output = wrangler('deploy','--secrets-file',path);
    } finally {
      await rm(path);
    }
    const origin = output.match(/https:\/\/funtaz-test\.[\w-]+\.workers\.dev\b/)?.[0];
    if (!origin) throw Error('No workers.dev deployment');
    const url = `${origin}/telegram`;
    await app.call('setWebhook',{url,secret_token:config.secret,allowed_updates:['message','callback_query']});
    if ((await app.call('getWebhookInfo')).url !== url) throw Error('Webhook mismatch');
    console.log('Webhook OK');
    await sleep(4000);
  }
  // Reset only the synthetic member. The unregistered actor must never join.
  if (query(`SELECT 1 FROM employees WHERE telegram_id=${stranger.id}`).length)
    throw Error('Stranger unexpectedly registered');
  query(`DELETE FROM employees WHERE telegram_id=${mechanic.id} AND name='Механик E2E'`);
  const historyFor = id => `employee_id=(SELECT id FROM employees WHERE telegram_id=${id})`;
  const start = await ask(bots,'/start');
  if (start.text.startsWith('Вы на работе')) {
    await sleep(1100);
    await ask(bots,'🔴 Я ушёл');
  }
  const before = query('SELECT coalesce(max(id),0) AS id FROM attendance_history')[0].id;
  for (const [text, expected] of [
    ['🟢 Пришёл — Цех №1','✅ Вы на работе · Цех №1'],
    ['/status','🔧 Цех №1 — '],
    ['🔴 Я ушёл','✅ Вы ушли'],
    ['/status','🔴 Ушли — '],
    ['/subscriptions','О чём сообщать?'],
    ['/reminder','08:30 МСК'],
    ['⚙️ Ещё','⚙️ Ещё'],
  ]) {
    await sleep(1100);
    const reply = await ask(bots,text);
    if (!reply.text.includes(expected)) throw Error(`Unexpected response: ${text}`);
    if (text === '⚙️ Ещё' && !reply.reply_markup?.inline_keyboard.flat().some(b=>b.callback_data==='invite'))
      throw Error('Admin menu missing');
    if (text === '/status') checkList(reply.text,expected,'Тестовый механик');
    if (text === '/status' && reply.reply_markup?.inline_keyboard[0][0].callback_data !== 'refresh')
      throw Error('No refresh button');
  }
  const events = query(`SELECT id,action FROM attendance_history WHERE id>${before} AND ${historyFor(tester.id)} ORDER BY id`);
  if (events.map(e=>e.action).join() !== 'arrive,leave') throw Error('Wrong D1 actions');
  console.log('Telegram → Worker → D1 → Telegram OK');
  const guest = {app,tester:stranger};
  const employee = {app,tester:mechanic};
  const denied = async text => {
    const reply = await ask(guest,text);
    if (!reply.text.startsWith('Доступ закрыт.') || reply.reply_markup) throw Error('Stranger has access');
    if (text.startsWith('/start ') && !reply.text.includes('новую ссылку')) throw Error('Missing invite guidance');
  };
  await denied('/status');
  // Simulate only the inline selections: open the invite dialog and subscribe the admin.
  query(`UPDATE employees SET dialog='{"kind":"invite"}', late=1, arrive=1, leave=1
    WHERE telegram_id=${tester.id} AND is_admin=1`);
  const conflict = await ask(bots,'  ТЕСТОВЫЙ МЕХАНИК  ');
  if (!conflict.text.includes('Имя уже занято') || conflict.text.includes('?start='))
    throw Error('Name conflict not rejected');
  await sleep(1100);
  const invitation = await ask(bots,'Механик E2E');
  const token = invitation.text.match(/https:\/\/t\.me\/funtaz_test_bot\?start=([a-f0-9]{32})$/)?.[1];
  if (!token) throw Error('Invite was not issued');
  const startCommand = `/start ${token}`;
  if (!(await ask(employee,startCommand)).text.includes('Не отмечались')) throw Error('Join failed');
  await denied(startCommand);
  await sleep(1100);
  const menu = await ask(employee,'⚙️ Ещё');
  const buttons = menu.reply_markup?.inline_keyboard.flat();
  if (!buttons?.some(b=>b.callback_data==='subscriptions') ||
    buttons.some(b=>['invite','people'].includes(b.callback_data))) throw Error('Incorrect employee menu');
  console.log('Посторонний, одноразовая регистрация и меню ролей OK');

  await sleep(1100);
  await checkDialogs(bots,employee);
  const offset = await cursor(tester);
  for (const [command,expected] of [
    ['🟠 Опаздываю','Выберите время опоздания'],
    ['10','✅ Вы опаздываете на 10 мин'],
    ['🟢 Пришёл — Цех №1','✅ Вы на работе · Цех №1'],
    ['🔄 Сменить цех','Выберите цех'],
    ['Цех №2','✅ Вы на работе · Цех №2'],
    ['Цех №2','Вы на работе · Цех №2'],
    ['/status','🔧 Цех №2 — '],
    ['15','✅ Вы опаздываете на 15 мин'],
    ['15','Вы опаздываете на 15 мин'],
    ['🟢 Пришёл — Цех №2','✅ Вы на работе · Цех №2'],
    ['🔴 Я ушёл','✅ Вы ушли'],
    ['🔄 Сменить цех','Вы ушли'],
    ['30+','✅ Вы опаздываете на 30+ мин'],
    ['/status','• Механик E2E 30+'],
    ['🟢 Пришёл без цеха','✅ Вы на работе · Без цеха'],
  ]) {
    await sleep(1100);
    const {text} = await ask(employee,command);
    if (expected.startsWith('🔧')) checkList(text,expected,'Механик E2E');
    if (expected.startsWith('•')) checkList(text,'🟠 Опаздывают — ','Механик E2E 30+');
    if (!text.includes(expected) || text.startsWith('✅')!==expected.startsWith('✅'))
      throw Error(`Unexpected employee response: ${command}`);
  }
  const notifications = (await tester.call('getUpdates',{offset}))
    .map(u=>u.message).filter(m=>m?.from.id===app.id && m.chat.type==='private' && m.text?.includes('Механик E2E'));
  const expected = ['🟠 Механик E2E опаздывает на 10 мин','🟢 Механик E2E на месте · Цех №1',
    '🟠 Механик E2E опаздывает на 15 мин','🟢 Механик E2E на месте · Цех №2',
    '🔴 Механик E2E ушёл','🟠 Механик E2E опаздывает на 30+ мин','🟢 Механик E2E на месте · Без цеха'];
  if (notifications.length!==expected.length || expected.some((s,i)=>!notifications[i].text?.startsWith(s)))
    throw Error(`Unexpected subscriber notifications: ${notifications.length}`);
  const status = await ask(bots,'/status');
  checkList(status.text,'🟢 Без цеха — ','Механик E2E');
  const audit = query("SELECT id,action FROM audit WHERE target='Механик E2E' ORDER BY id DESC LIMIT 2").reverse();
  if (audit.length!==2 || audit[0].action!=='Выдача приглашения' || audit[1].action!=='Активация приглашения')
    throw Error('Unexpected audit');
  const moves = query(`SELECT id,action,workshop FROM attendance_history WHERE id>${events[1].id} AND ${historyFor(mechanic.id)} ORDER BY id`);
  if (moves.map(e=>e.action).join()!=='late,arrive,move,late,arrive,leave,late,arrive' || moves[2].workshop!==2)
    throw Error('Unexpected role history');
  console.log('Семь уведомлений, общий список и аудит D1 OK');
  console.log('Ожидание синхронизации D1 → Sheets');
  await checkSheets(config.sheet,[...events,...moves],audit);
  console.log('Google Sheets: статусы, десять отметок и два события аудита OK');
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
