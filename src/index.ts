import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import { attendance } from './db/attendance';
import { mark } from './modules/attendance/mark';
import { current, workDay, type Action } from './modules/attendance/status';
import { directory, type Setting } from './modules/employees/directory';
import { notify, remind } from './modules/notifications/delivery';
import { admin } from './telegram/admin';
import { list } from './telegram/list';
import { actions, arrivals, main, mainKeyboard, more, settings, workshops } from './telegram/menu';

import { sync } from './integrations/google-sheets/sync';
import { writeSheets, type Credentials } from './integrations/google-sheets/api';

interface Env extends Partial<Credentials> {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  TESTER_ID?: string;
  PRODUCTION_BOT_ID?: string;
}

function configured(env:Env) {
  if (env.PRODUCTION_BOT_ID===undefined) return Boolean(env.TESTER_ID);
  return env.TESTER_ID===undefined && /^\d+$/.test(env.PRODUCTION_BOT_ID) &&
    env.BOT_TOKEN.startsWith(`${env.PRODUCTION_BOT_ID}:`);
}

function delivery(bot:Bot) {
  return (id:number,text:string,day?:string) => {
    const menu = new InlineKeyboard();
    if (day) arrivals.forEach((label,i)=>menu.text(label,`arrival:${day}:${i}`).row());
    return bot.api.sendMessage(id,text,{reply_markup:day?menu:undefined});
  };
}

// Cache only resolved metadata, never a request's in-flight fetch or DB bindings.
let identity: {token:string; info:Bot['botInfo']} | undefined;

function application(env:Env) {
  const bot = new Bot(env.BOT_TOKEN,{botInfo:identity?.token===env.BOT_TOKEN ? identity.info : undefined});
  const employees = directory(env.DB);
  bot.use(async ctx=>{
    const from = ctx.from;
    if (!from || ctx.chat?.type!=='private' || ctx.chat.id!==from.id) return;
    const now = Date.now();
    const id = ctx.update.update_id;
    const text = ctx.message?.text ?? '';
    const data = ctx.callbackQuery?.data;
    if (data) await ctx.answerCallbackQuery().catch(()=>{
      console.warn('Telegram callback acknowledgement failed');
    });
    const invite = /^\/start ([a-zA-Z0-9_-]{1,64})$/.exec(text);
    if (invite) await employees.join(from.id,invite[1],id);
    const me = await employees.get(from.id);
    if (!me) return void await ctx.reply(invite
      ? 'Доступ закрыт. Ссылка недействительна или имя занято. Попросите администратора уточнить имя и выдать новую ссылку.'
      : 'Доступ закрыт. Попросите администратора выдать приглашение.');
    if (me.hidden && (text==='🟠 Опаздываю' || text==='🔄 Сменить цех')) return void await main(ctx,me);
    if (text==='🟠 Опаздываю') {
      return void await ctx.reply('Выберите время опоздания',{
        reply_markup:mainKeyboard(),
      });
    }
    if (invite || text==='/start' || text==='Назад' || data==='back') {
      if (!invite && me.is_admin) await employees.dialog(me.id,null,id);
      return void await main(ctx,me);
    }
    if (data==='refresh' || text==='/status' || text==='👥 Кто на месте?') {
      const body = await list(env.DB,now);
      const opts = {reply_markup:new InlineKeyboard().text('🔄 Обновить','refresh')};
      if (!data) await ctx.reply(body,opts);
      else if (ctx.callbackQuery?.message?.text!==body) await ctx.editMessageText(body,opts);
      return;
    }
    if (text==='⚙️ Ещё' || data==='more') {
      await ctx.reply('⚙️ Ещё',{reply_markup:more(me,env.SHEET_ID)});
      return;
    }
    if (text==='/help' || data==='help') {
      await ctx.reply('Отмечайте приход и уход кнопками. /status — список, /subscriptions — подписки, /reminder — напоминание. Сброс в 21:00 МСК.');
      return;
    }
    const toggle = /^toggle:(late|arrive|leave|reminder)$/.exec(data??'');
    const day = /^day:(all|[0-6])$/.exec(data??'');
    if (toggle || day || ['/subscriptions','/reminder'].includes(text) || data==='subscriptions' || data==='reminder') {
      if (day) await employees.reminderDay(me.id,day[1],id);
      if (toggle) await employees.toggle(me.id,toggle[1] as Setting,id);
      const updated = await employees.get(from.id);
      if (!updated) return;
      const panel = settings(updated,Boolean(day) || (toggle?.[1]??data??text.slice(1))==='reminder');
      if (toggle || day) {
        // Telegram rejects edits that leave the message and buttons unchanged.
        const original=ctx.callbackQuery?.message;
        const labels=original?.reply_markup?.inline_keyboard.flat().map(b=>b.text);
        const buttons=panel.keyboard.inline_keyboard.flat();
        if (original?.text===panel.text && labels?.length===buttons.length && labels.every((label,i)=>label===buttons[i].text)) return;
        await ctx.editMessageText(panel.text,{reply_markup:panel.keyboard});
      }
      else await ctx.reply(panel.text,{reply_markup:panel.keyboard});
      return;
    }
    if (text==='🔄 Сменить цех') {
      if (current(me.state,now).status!=='present') return void await main(ctx,me);
      const keyboard = new Keyboard().resized();
      for (const label of workshops) keyboard.text(label).row();
      await ctx.reply('Выберите цех',{reply_markup:keyboard.text('Назад')});
      return;
    }
    let action:Action|undefined = actions.get(text);
    // Keep handling inline choices from previously sent messages.
    const move = /^move:([012])$/.exec(data??'');
    if (move) action={type:'move',workshop:move[1]==='1'?1:move[1]==='2'?2:null};
    const arrival = /^arrival:([\d-]+):([012])$/.exec(data??'');
    if (arrival) {
      if (arrival[1]!==workDay(now)) return void await main(ctx,me);
      action=actions.get(arrivals[Number(arrival[2])]);
    }
    if (action) {
      const result = await mark(attendance(env.DB),from.id,action,now,id);
      const updated = await employees.get(from.id);
      if (!updated) return;
      if (result==='saved') await notify(env.DB,me.id,me.name,action,now,delivery(bot));
      await main(ctx,updated,result==='saved');
      return;
    }
    if (me.is_admin && (data || me.dialog)) await admin(ctx,employees,me);
  });
  return bot;
}

export default {
  async scheduled(event:ScheduledController, env:Env) {
    if (!configured(env)) throw new Error('Invalid Worker configuration');
    const {cron,scheduledTime} = event;
    if (cron==='30 5 * * *') {
      await Promise.all([
        remind(env.DB,scheduledTime,delivery(new Bot(env.BOT_TOKEN))),
        env.DB.prepare('DELETE FROM processed_updates WHERE processed_at < ?')
          .bind(Math.floor(scheduledTime/1000)-7*86400).run(),
      ]);
      return;
    }
    if (cron!=='*/5 * * * *') return;
    const {SHEET_ID, GOOGLE_EMAIL, GOOGLE_KEY} = env;
    if (!SHEET_ID || !GOOGLE_EMAIL || !GOOGLE_KEY) throw new Error('Invalid Sheets configuration');
    await sync(env.DB,scheduledTime,blocks=>writeSheets({SHEET_ID,GOOGLE_EMAIL,GOOGLE_KEY},blocks));
  },
  async fetch(request:Request, env:Env) {
    if (request.method!=='POST' || new URL(request.url).pathname!=='/telegram') return new Response(null,{status:404});
    if (!env.WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token')!==env.WEBHOOK_SECRET)
      return new Response(null,{status:403});
    try {
      const update = await request.json<Parameters<Bot['handleUpdate']>[0]>();
      const from = update.message?.from ?? update.callback_query?.from;
      if (!from) return new Response(null);
      if (!configured(env)) return new Response(null,{status:503});
      // Humans register by invitation in both environments. Only test bots may also participate.
      const testBot = from.is_bot===true && env.TESTER_ID?.split(',').includes(String(from.id));
      if (from.is_bot!==false && !testBot) return new Response(null);
      const bot = application(env);
      await bot.init();
      identity={token:env.BOT_TOKEN,info:bot.botInfo};
      await bot.handleUpdate(update);
      return new Response(null);
    } catch {
      return new Response(null,{status:503});
    }
  },
};
