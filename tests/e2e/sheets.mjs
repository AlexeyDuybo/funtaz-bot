import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { sheetsApi } from '../../src/integrations/google-sheets/api.ts';

export async function credentials(id) {
  if (!id || id !== process.env.GOOGLE_TEST_SPREADSHEET_ID) throw Error('Wrong spreadsheet');
  const key = JSON.parse(await readFile(process.env.GOOGLE_SERVICE_ACCOUNT_FILE,'utf8'));
  return {SHEET_ID:id, GOOGLE_EMAIL:key.client_email, GOOGLE_KEY:key.private_key};
}

export async function checkSheets(id,firstEvent,firstAudit) {
  const sheets = await sheetsApi(await credentials(id));
  const deadline = Date.now()+120000;
  const ranges = ['Сейчас!A2:E3',`История!A${firstEvent+1}:E${firstEvent+7}`,`Аудит!A${firstAudit+1}:F${firstAudit+2}`];
  const query = new URLSearchParams();
  for (const range of ranges) query.append('ranges',range);
  while (Date.now()<deadline) {
    const meta = await sheets('?fields=sheets(properties(title))');
    if (ranges.every(range=>meta.sheets.some(s=>s.properties.title===range.split('!')[0]))) {
      const result = await sheets(`/values:batchGet?${query}`);
      const [people,history,audit] = result.valueRanges.map(r=>r.values??[]);
      if (people.some(r=>r[0]==='Механик E2E' && r[1]==='На месте') &&
        people.some(r=>r[0]==='Тестовый механик' && r[1]==='Ушёл') &&
        history.map(r=>r[3]).join() === 'Приход,Уход,Опоздание,Приход,Смена цеха,Уход,Приход' &&
        history[0][4]==='Цех №1' && history[3][4]==='Цех №1' && history[4][4]==='Цех №2' &&
        audit[0]?.[3]==='Выдача приглашения' && audit[1]?.[3]==='Активация приглашения' &&
        audit.every(r=>r[4]==='Механик E2E')) return;
    }
    await sleep(5000);
  }
  throw Error('Sheets sync timeout');
}
