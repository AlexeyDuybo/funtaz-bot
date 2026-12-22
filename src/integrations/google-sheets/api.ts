export interface Credentials {
  SHEET_ID: string;
  GOOGLE_EMAIL: string;
  GOOGLE_KEY: string;
}

function encode(bytes:Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}

async function accessToken(email:string, pem:string) {
  const alg = {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'};
  const der = atob(pem.replace(/-----[^-]+-----|\s/g,''));
  const key = await crypto.subtle.importKey('pkcs8',Uint8Array.from(der,c=>c.charCodeAt(0)),alg,false,['sign']);
  const iat = Math.floor(Date.now()/1000);
  const aud = 'https://oauth2.googleapis.com/token';
  const encoder = new TextEncoder();
  const data = [{alg:'RS256',typ:'JWT'},{
    iss:email,scope:'https://www.googleapis.com/auth/spreadsheets',aud,iat,exp:iat+600,
  }].map(value=>encode(encoder.encode(JSON.stringify(value)))).join('.');
  const signature = await crypto.subtle.sign(alg.name,key,encoder.encode(data));
  const assertion = `${data}.${encode(new Uint8Array(signature))}`;
  const response = await fetch(aud,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
  if (!response.ok) throw Error('Google OAuth failed');
  return (await response.json<{access_token:string}>()).access_token;
}

export async function sheetsApi(env:Credentials) {
  const token = await accessToken(env.GOOGLE_EMAIL,env.GOOGLE_KEY);
  return async (path:string, requests?:unknown[])=>{
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.SHEET_ID)}${path}`;
    const response = await fetch(url,{
      method:requests?'POST':'GET',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:requests?JSON.stringify({requests}):undefined,
    });
    if (!response.ok) throw Error(`Sheets HTTP ${response.status}`);
    return response.json();
  };
}

export interface Block {
  title:string;
  start:number;
  rows:string[][];
}

interface Properties { title:string; sheetId:number; gridProperties:{rowCount:number} }

export async function writeSheets(env:Credentials, blocks:Block[]) {
  const api = await sheetsApi(env);
  const meta = await api('?fields=sheets(properties(sheetId,title,gridProperties(rowCount)))') as {
    sheets:{properties:Properties}[]
  };
  const requests:unknown[] = [];
  for (const {title,start,rows} of blocks) {
    if (!rows.length) continue;
    const existing = meta.sheets.find(s=>s.properties.title===title)?.properties;
    const sheetId = existing?.sheetId ?? crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
    const end = start+rows.length;
    if (!existing) {
      if (start!==0) throw Error('Missing journal');
      requests.push({addSheet:{properties:{title,sheetId,gridProperties:{rowCount:Math.max(end,1000),columnCount:10}}}});
    } else if (existing.gridProperties.rowCount<end) {
      requests.push({appendDimension:{sheetId,dimension:'ROWS',length:end-existing.gridProperties.rowCount}});
    }
    // A range without an end row clears obsolete employees. Logs only touch their new rows.
    requests.push({updateCells:{
      range:{sheetId,startRowIndex:start,endRowIndex:title==='Сейчас'?undefined:end,
        startColumnIndex:0,endColumnIndex:rows[0].length},
      fields:'userEnteredValue',
      rows:rows.map(row=>({values:row.map(stringValue=>({userEnteredValue:{stringValue}}))})),
    }});
  }
  await api(':batchUpdate',requests);
}
