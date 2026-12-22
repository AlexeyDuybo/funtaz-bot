import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { sheetsApi } from '../../src/integrations/google-sheets/api.ts';

export async function credentials(id) {
  if (!id || id !== process.env.GOOGLE_TEST_SPREADSHEET_ID) throw Error('Wrong spreadsheet');
  const key = JSON.parse(await readFile(process.env.GOOGLE_SERVICE_ACCOUNT_FILE,'utf8'));
  return {SHEET_ID:id, GOOGLE_EMAIL:key.client_email, GOOGLE_KEY:key.private_key};
}

export async function checkSheets(id,events,records) {
  const sheets = await sheetsApi(await credentials(id));
  const deadline = Date.now()+120000;
  const ranges = ['Сейчас!A2:E',...events.map(e=>`История!A${e.id+1}:E${e.id+1}`),
    ...records.map(e=>`Аудит!A${e.id+1}:F${e.id+1}`)];
  const query = new URLSearchParams();
  for (const range of ranges) query.append('ranges',range);
  while (Date.now()<deadline) {
    const meta = await sheets('?fields=sheets(properties(title))');
    if (ranges.every(range=>meta.sheets.some(s=>s.properties.title===range.split('!')[0]))) {
      const result = await sheets(`/values:batchGet?${query}`);
      const [people,...rows] = result.valueRanges.map(r=>r.values??[]);
      const history=rows.slice(0,events.length).flat();
      const audit=rows.slice(events.length).flat();
      if (people.some(r=>r[0]==='Механик E2E' && r[1]==='На месте') &&
        people.some(r=>r[0]==='Тестовый механик' && r[1]==='Ушёл') &&
        history.map(r=>r[3]).join() === 'Приход,Уход,Опоздание на 10 мин,Приход,Смена цеха,Опоздание на 15 мин,Приход,Уход,Опоздание на 30+ мин,Приход' &&
        history[0][4]==='Цех №1' && history[3][4]==='Цех №1' && history[4][4]==='Цех №2' &&
        audit[0]?.[3]==='Выдача приглашения' && audit[1]?.[3]==='Активация приглашения' &&
        audit.every(r=>r[4]==='Механик E2E')) return;
    }
    await sleep(5000);
  }
  throw Error('Sheets sync timeout');
}
