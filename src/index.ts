import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { attendance } from './db/attendance';
import { mark } from './modules/attendance/mark';
import { current, type Action } from './modules/attendance/status';

interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  TESTER_ID: string;
}

const actions = new Map<string, Action>([
  ['🟢 Пришёл — Цех №1', { type: 'arrive', workshop: 1 }],
  ['🟢 Пришёл — Цех №2', { type: 'arrive', workshop: 2 }],
  ['🟢 Пришёл без цеха', { type: 'arrive', workshop: null }],
  ['🟠 Опаздываю', { type: 'late' }],
  ['🔴 Я ушёл', { type: 'leave' }],
]);

export default {
  async fetch(request: Request, env: Env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/telegram') return new Response(null, {status: 404});
    if (!env.WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET)
      return new Response(null, {status: 403});
    try {
      const update = await request.json<Parameters<Bot['handleUpdate']>[0]>();
      const from = update.message?.from ?? update.callback_query?.from;
      if (!from || String(from.id) !== env.TESTER_ID) return new Response(null);
      const store = attendance(env.DB);
      const bot = new Bot(env.BOT_TOKEN);
      bot.use(async (ctx, next) => {
        if (ctx.chat?.type === 'private' && ctx.chat.id === from.id) await next();
      });
      bot.on('message:text', async ctx => {
        const text = ctx.message.text;
        const action = actions.get(text);
        if (!action && !['/start', '/status', '👥 Кто на месте?'].includes(text)) return;
        const now = Date.now();
        const result = action && await mark(store, from.id, action, now, update.update_id);
        const employee = await store.find(from.id);
        if (!employee) return;
        if (text === '/status' || text === '👥 Кто на месте?') {
          await ctx.reply(await list(env.DB, now), {reply_markup: new InlineKeyboard().text('🔄 Обновить', 'refresh')});
          return;
        }
        const state = current(employee.state, now);
        const menu = new Keyboard().resized().persistent();
        for (const [label, candidate] of actions) {
          if (candidate.type === 'late' ? state.status === 'unmarked' :
              candidate.type === 'leave' ? state.status === 'present' : state.status !== 'present')
            menu.text(label).row();
        }
        menu.text('👥 Кто на месте?');
        const status = state.status === 'present' ? 'Вы на работе · ' + (state.workshop ? 'Цех №' + state.workshop : 'Без цеха')
          : state.status === 'left' ? 'Вы ушли' : state.status === 'late' ? 'Вы опаздываете' : 'Не отмечались';
        await ctx.reply((result === 'saved' ? '✅ ' : '') + status, {reply_markup: menu});
      });
      bot.callbackQuery('refresh', async ctx => {
        if (!await store.find(from.id)) return;
        await ctx.answerCallbackQuery();
        const text = await list(env.DB, Date.now());
        if (ctx.callbackQuery.message?.text !== text)
          await ctx.editMessageText(text, {reply_markup: new InlineKeyboard().text('🔄 Обновить', 'refresh')});
      });
      await bot.init();
      await bot.handleUpdate(update);
      return new Response(null);
    } catch {
      return new Response(null, {status: 503});
    }
  },
};

async function list(db: D1Database, now: number) {
  const {results} = await db.prepare('SELECT name,state FROM employees').all<{name:string;state:string|null}>();
  const groups = ['🔧 Цех №1','🔧 Цех №2','🟢 Без цеха','🟠 Опаздывают','🔴 Ушли','⚪ Не отмечались'];
  const names = groups.map(() => [] as string[]);
  let total = 0;
  for (const row of results) {
    const s = current(row.state && JSON.parse(row.state), now);
    if (s.status === 'present') total++;
    const i = s.status === 'present' ? (s.workshop ?? 3) - 1 : s.status === 'late' ? 3 : s.status === 'left' ? 4 : 5;
    names[i].push(row.name);
  }
  const timeZone = 'Europe/Moscow';
  const date = new Date(now);
  const lines = ['👥 Сотрудники · ' + date.toLocaleDateString('ru-RU', {timeZone}), `На месте: ${total} из ${results.length}`];
  names.forEach((group,i) => {
    if (group.length) lines.push('', groups[i] + ' — ' + group.length, ...group.sort((a,b)=>a.localeCompare(b,'ru')).map(n=>'• '+n));
  });
  lines.push('', 'Обновлено в ' + date.toLocaleTimeString('ru-RU',{timeZone,hour:'2-digit',minute:'2-digit'}) + ' МСК');
  return lines.join('\n');
}
