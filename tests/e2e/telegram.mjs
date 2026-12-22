import { readFile } from 'node:fs/promises';

export const config = JSON.parse(await readFile('.secrets/test.json', 'utf8'));

function api(token, name = 'manager') {
  return async (method, body = {}) => {
    const request = () => fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      // Avoid reusing a stale connection after the Worker deploy; never retry a send.
      headers: {'Content-Type': 'application/json', Connection: 'close'}, body: JSON.stringify(body),
    });
    // Retry transport errors on reads only. A lost sendMessage reply may mean delivery succeeded.
    let response = await request().catch(() => null);
    if (!response && method.startsWith('get')) response = await request().catch(() => null);
    if (!response) throw Error(`Telegram unavailable: ${method}`);
    const data = await response.json();
    if (!data.ok) {
      const reason = data.description?.includes('USER_BOT_TO_BOT_DISABLED') ? ' USER_BOT_TO_BOT_DISABLED' : '';
      throw Error(`${name} ${method}: HTTP ${response.status}${reason}`);
    }
    return data.result;
  };
}

export async function connect() {
  const manager = api(process.env.TELEGRAM_MANAGER_BOT_TOKEN);
  const names = ['funtaz_test_bot', 'funtaz_tester_bot', 'funtaz_mechanic_bot', 'funtaz_stranger_bot'];
  if (config.ids.length !== names.length || !config.ids.every(Number.isSafeInteger))
    throw Error('Expected four pinned test bot IDs');
  const bots = [];
  for (const [i, name] of names.entries()) {
    const id = config.ids[i];
    const token = await manager('getManagedBotToken', {user_id:id});
    const call = api(token, name);
    const me = await call('getMe');
    if (me.username !== name || me.id !== id) throw Error('Unexpected bot');
    bots.push({ id, token, call });
  }
  const [app, tester, mechanic, stranger] = bots;
  for (const actor of [tester, mechanic, stranger]) {
    if ((await actor.call('getWebhookInfo')).url) throw Error('Test actor has a webhook');
  }
  return {app, tester, mechanic, stranger};
}

export async function cursor(actor) {
  const previous = await actor.call('getUpdates', {offset:-1});
  return (previous.at(-1)?.update_id ?? -1) + 1;
}

export async function ask({app, tester}, text) {
  let offset = await cursor(tester);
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
