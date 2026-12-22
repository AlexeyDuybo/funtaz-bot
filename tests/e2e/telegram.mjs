import { readFile } from 'node:fs/promises';

export const config = JSON.parse(await readFile('.secrets/test.json', 'utf8'));

function api(token) {
  return async (method, body = {}) => {
    const request = () => fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
    // Retry transport errors on reads only. A lost sendMessage reply may mean delivery succeeded.
    let response = await request().catch(() => null);
    if (!response && method.startsWith('get')) response = await request().catch(() => null);
    if (!response) throw Error(`Telegram unavailable: ${method}`);
    const data = await response.json();
    if (!data.ok) throw Error(`${method}: HTTP ${response.status}`);
    return data.result;
  };
}

export async function connect() {
  const manager = api(process.env.TELEGRAM_MANAGER_BOT_TOKEN);
  const names = ['funtaz_test_bot', 'funtaz_tester_bot'];
  const bots = [];
  for (const [i, name] of names.entries()) {
    const id = config.ids[i];
    const token = await manager('getManagedBotToken', {user_id:id});
    const call = api(token);
    const me = await call('getMe');
    if (me.username !== name || me.id !== id) throw Error('Unexpected bot');
    bots.push({ id, token, call });
  }
  const [app, tester] = bots;
  if ((await tester.call('getWebhookInfo')).url) throw Error('Tester has a webhook');
  return {app, tester};
}

export async function ask({app, tester}, text) {
  const previous = await tester.call('getUpdates', {offset:-1});
  let offset = (previous.at(-1)?.update_id ?? -1) + 1;
  await tester.call('sendMessage', {chat_id:'@funtaz_test_bot', text});
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    for (const update of await tester.call('getUpdates', {offset, timeout:2})) {
      offset = update.update_id + 1;
      const m = update.message;
      if (m?.from.id === app.id && m.chat.type === 'private' && m.text) return m;
    }
  }
  const info = await app.call('getWebhookInfo');
  throw Error(`Telegram timeout; pending: ${info.pending_update_count}; webhook status: ` +
    (info.last_error_message?.match(/\b[45]\d\d\b/)?.[0] ?? 'unknown'));
}
