import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { sheetsApi } from '../src/integrations/google-sheets/api.ts';

const config='wrangler.prod.jsonc';
const db='funtaz-prod';
const read=path=>readFileSync(path,'utf8');
const json=path=>JSON.parse(read(path));
function wrangler(...args) {
  return execFileSync('node_modules/.bin/wrangler',[...args,'--config',config],{
    encoding:'utf8',stdio:'pipe',timeout:120000,env:{...process.env,NO_COLOR:'1',WRANGLER_SEND_METRICS:'false'},
  });
}

let stage='проверка ресурсов';
async function deploy() {
  if (execFileSync('git',['status','--porcelain']).length) throw Error();
  const worker=json(config);
  stage='сверка расписания с тестовым окружением';
  if (JSON.stringify(worker.triggers.crons)!==JSON.stringify(json('wrangler.jsonc').triggers.crons)) throw Error();
  stage='проверка ресурсов';
  const [binding]=worker.d1_databases;
  const test=json('.secrets/test.json');
  const pins=json('.secrets/prod/pins.json');
  const env=parseEnv(read('.secrets/prod/.env'));
  const token=env.TELEGRAM_BOT_TOKEN;
  if (worker.name!==db || worker.routes || worker.route || worker.d1_databases.length!==1 ||
      binding.binding!=='DB' || binding.database_name!==db || worker.vars?.TESTER_ID ||
      !JSON.parse(wrangler('d1','list','--json')).some(d=>d.name===db && d.uuid===binding.database_id) ||
      !pins.sheet || pins.sheet===test.sheet || pins.sheet!==env.GOOGLE_PROD_SPREADSHEET_ID ||
      test.ids.includes(Number(pins.bot)) || !token.startsWith(`${pins.bot}:`) ||
      !/^[a-f0-9]{64}$/.test(pins.secret) || pins.secret===test.secret) throw Error();

  async function telegram(method,body={}) {
    const response=await fetch(`https://api.telegram.org/bot${token}/${method}`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(15000),
    });
    const data=await response.json();
    if (!data.ok) throw Error();
    return data.result;
  }
  stage='проверка Telegram';
  const bot=await telegram('getMe');
  const previous=(await telegram('getWebhookInfo')).url;
  if (String(bot.id)!==pins.bot || (previous && !/^https:\/\/funtaz-prod\.[\w-]+\.workers\.dev\/telegram$/.test(previous))) throw Error();
  stage='проверка Google Sheets';
  const key=json(env.GOOGLE_SERVICE_ACCOUNT_FILE);
  const google={SHEET_ID:pins.sheet,GOOGLE_EMAIL:key.client_email,GOOGLE_KEY:key.private_key};
  const sheets=await sheetsApi(google);
  if ((await sheets('?fields=spreadsheetId')).spreadsheetId!==pins.sheet) throw Error();

  stage='миграции D1';
  wrangler('d1','migrations','apply',db,'--remote');
  stage='деплой Worker';
  const path='.secrets/prod/deploy.json';
  writeFileSync(path,JSON.stringify({...google,BOT_TOKEN:token,PRODUCTION_BOT_ID:pins.bot,WEBHOOK_SECRET:pins.secret}),{flag:'wx',mode:0o600});
  let output;
  try { output=wrangler('deploy','--secrets-file',path); }
  finally { unlinkSync(path); }
  stage='проверка HTTPS';
  const origin=output.match(/https:\/\/funtaz-prod\.[\w-]+\.workers\.dev\b/)?.[0];
  if (!origin) throw Error();
  const url=`${origin}/telegram`;
  if (previous && previous!==url) throw Error();
  for (let i=0;i<12;i++) {
    const result=await fetch(url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(5000)}).catch(()=>null);
    if (result?.status===403) break;
    if (i===11) throw Error();
    await sleep(5000);
  }
  stage='регистрация webhook';
  await telegram('setWebhook',{url,secret_token:pins.secret,allowed_updates:['message','callback_query']});
  if ((await telegram('getWebhookInfo')).url!==url) throw Error();
  console.log('Production: D1, Worker и webhook готовы');
}

// External errors may include a URL containing credentials.
deploy().catch(()=>{console.error(`Деплой остановлен: ${stage}`);process.exitCode=1;});
