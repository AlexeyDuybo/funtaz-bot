import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { sheetsApi } from '../../src/integrations/google-sheets/api.ts';

export async function credentials(id) {
  if (!id || id !== process.env.GOOGLE_TEST_SPREADSHEET_ID) throw Error('Wrong spreadsheet');
  const key = JSON.parse(await readFile(process.env.GOOGLE_SERVICE_ACCOUNT_FILE,'utf8'));
  return {SHEET_ID:id, GOOGLE_EMAIL:key.client_email, GOOGLE_KEY:key.private_key};
}

export async function checkSheets(id,events) {
  const sheets = await sheetsApi(await credentials(id));
  const deadline = Date.now()+120000;
  const ranges = ['Сейчас!A2:E2',`История!A${events[0].id+1}:E${events[1].id+1}`,'Аудит!A1:F1'];
  const query = new URLSearchParams();
  for (const range of ranges) query.append('ranges',range);
  while (Date.now()<deadline) {
    const meta = await sheets('?fields=sheets(properties(title))');
    if (ranges.every(range=>meta.sheets.some(s=>s.properties.title===range.split('!')[0]))) {
      const result = await sheets(`/values:batchGet?${query}`);
      const [people,history,audit] = result.valueRanges.map(r=>r.values??[]);
      if (people[0]?.[1]==='Ушёл' && history[0]?.[3]==='Приход' && history[1]?.[3]==='Уход'
        && history[0][4]==='Цех №1' && audit[0]?.[3]==='Действие') return;
    }
    await sleep(5000);
  }
  throw Error('Sheets sync timeout');
}
