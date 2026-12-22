import { readFile } from 'node:fs/promises';
import { randomUUID, sign } from 'node:crypto';

// Local connectivity probe. No Google credentials are passed to the Worker.
export async function checkSheets(id, events) {
  if (!id || id !== process.env.GOOGLE_TEST_SPREADSHEET_ID) throw Error('Wrong spreadsheet');
  const key = JSON.parse(await readFile(process.env.GOOGLE_SERVICE_ACCOUNT_FILE,'utf8'));
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const iat = Math.floor(Date.now()/1000);
  const aud = 'https://oauth2.googleapis.com/token';
  const data = encode({alg:'RS256',typ:'JWT'}) + '.' + encode({
    iss:key.client_email, scope:'https://www.googleapis.com/auth/spreadsheets', aud, iat, exp:iat+600,
  });
  const assertion = data + '.' + sign('RSA-SHA256',Buffer.from(data),key.private_key).toString('base64url');
  const auth = await fetch(aud,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
  if (!auth.ok) throw Error('Google OAuth failed');
  const token = (await auth.json()).access_token;
  async function sheets(path, method, body) {
    const response = await fetch('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+path,{
      method,redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    if (!response.ok) throw Error('Google Sheets HTTP '+response.status);
    return response.json();
  }
  const batch = request => sheets(':batchUpdate','POST',{requests:[request]});
  const title = 'E2E_' + randomUUID().replaceAll('-','');
  const added = await batch({addSheet:{properties:{title}}});
  const {sheetId} = added.replies[0].addSheet.properties;
  try {
    const path = '/values/'+title+'!A1:B2';
    const values = events.map(e=>[String(e.id),e.action]);
    await sheets(path+'?valueInputOption=RAW','PUT',{values});
    const result = await sheets(path,'GET');
    if (JSON.stringify(result.values)!==JSON.stringify(values)) throw Error('Sheets mismatch');
  } finally {
    await batch({deleteSheet:{sheetId}});
  }
}
