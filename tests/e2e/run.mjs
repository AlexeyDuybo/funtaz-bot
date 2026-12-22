import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkSheets, credentials } from './sheets.mjs';
import { config, connect, ask } from './telegram.mjs';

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

async function run() {
  const bots = await connect();
  const {app, tester} = bots;
  if (process.argv[2] === 'chat') {
    const text = process.argv[3] || '/status';
    if (!['/start','/status','🟢 Пришёл — Цех №1','🟢 Пришёл — Цех №2','🟢 Пришёл без цеха','🔴 Я ушёл','🟠 Опаздываю'].includes(text))
      throw Error('Unsupported test command');
    console.log((await ask(bots, text)).text);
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
    const path = '.secrets/deploy.json';
    await writeFile(path, JSON.stringify({
      ...await credentials(config.sheet),
      BOT_TOKEN:app.token, TESTER_ID:String(tester.id), WEBHOOK_SECRET:config.secret,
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
  const count = () => query('SELECT COUNT(*) AS n FROM attendance_history')[0].n;
  const start = await ask(bots,'/start');
  if (start.text.startsWith('Вы на работе')) {
    await sleep(1100);
    await ask(bots,'🔴 Я ушёл');
  }
  const before = count();
  for (const [text, expected] of [
    ['🟢 Пришёл — Цех №1','✅ Вы на работе · Цех №1'],
    ['/status','На месте: 1 из 1'],
    ['🔴 Я ушёл','✅ Вы ушли'],
    ['/status','На месте: 0 из 1'],
    ['/subscriptions','О чём сообщать?'],
    ['/reminder','08:30 МСК'],
    ['⚙️ Ещё','⚙️ Ещё'],
  ]) {
    await sleep(1100);
    const reply = await ask(bots,text);
    if (!reply.text.includes(expected)) throw Error(`Unexpected response: ${text}`);
    if (text === '⚙️ Ещё' && !reply.reply_markup?.inline_keyboard.flat().some(b=>b.callback_data==='invite'))
      throw Error('Admin menu missing');
    if (text === '/status' && reply.reply_markup?.inline_keyboard[0][0].callback_data !== 'refresh')
      throw Error('No refresh button');
  }
  if (count() !== before + 2) throw Error('Unexpected D1 history');
  const events = query('SELECT id,action FROM attendance_history ORDER BY id DESC LIMIT 2').reverse();
  if (events.map(e=>e.action).join() !== 'arrive,leave') throw Error('Wrong D1 actions');
  console.log('Telegram → Worker → D1 → Telegram OK');
  console.log('Ожидание синхронизации D1 → Sheets');
  await checkSheets(config.sheet,events);
  console.log('Google Sheets: статус, история и заголовки аудита OK');
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
