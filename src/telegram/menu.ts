import { InlineKeyboard, Keyboard, type Context } from 'grammy';
import { current, delays, type Action } from '../modules/attendance/status';
import { clock } from '../modules/notifications/delivery';
import type { Member } from '../modules/employees/directory';

export const arrivals = ['🟢 Пришёл — Цех №1','🟢 Пришёл — Цех №2','🟢 Пришёл без цеха'];
export const workshops = ['Цех №1','Цех №2','Без цеха'];
const lateButtons = delays.map(delay=>[delay,{type:'late',delay}] as const);
export const actions = new Map<string, Action>([
  ['🟢 Пришёл', { type:'arrive', workshop:null }],
  ['Цех 1', { type:'arrive', workshop:1 }],
  ['Цех 2', { type:'arrive', workshop:2 }],
  [arrivals[0], { type:'arrive', workshop:1 }],
  [arrivals[1], { type:'arrive', workshop:2 }],
  [arrivals[2], { type:'arrive', workshop:null }],
  ...lateButtons,
  ...lateButtons.map(([delay,action])=>[`🟠 ${delay} мин`,action] as const), // Previous keyboard.
  ['🔴 Я ушёл', { type:'leave' }],
  [workshops[0], { type:'move', workshop:1 }],
  [workshops[1], { type:'move', workshop:2 }],
  [workshops[2], { type:'move', workshop:null }],
]);

export function mainKeyboard(present:boolean) {
  const menu = new Keyboard().resized().persistent();
  if (present) menu.text('🔴 Я ушёл').row().text('🔄 Сменить цех').row();
  else menu.text('🟢 Пришёл').text('Цех 1').text('Цех 2').row();
  menu.text('🟠 Опаздываю');
  for (const delay of delays) menu.text(delay);
  menu.row();
  menu.text('👥 Кто на месте?').row().text('⚙️ Ещё');
  return menu;
}

export function main(ctx:Context, me:Member, saved=false) {
  if (me.hidden) return ctx.reply('Вы скрыты из списка. Отметки недоступны.',{
    reply_markup:new Keyboard().resized().persistent().text('👥 Кто на месте?').row().text('⚙️ Ещё'),
  });
  const state = current(me.state,Date.now());
  let text = 'Не отмечались';
  if (state.status==='late') text=state.delay ? `Вы опаздываете на ${state.delay} мин` : 'Вы опаздываете';
  if (state.status==='left') text=`Вы ушли · ${clock(state.leftAt)}`;
  if (state.status==='present') {
    const place=state.workshop?`Цех №${state.workshop}`:'Без цеха';
    text=`Вы на работе · ${place} · ${clock(state.arrivedAt)}`;
  }
  return ctx.reply(`${saved?'✅ ':''}${text}`,{reply_markup:mainKeyboard(state.status==='present')});
}

export function more(me:Member, sheet?:string) {
  const menu = new InlineKeyboard().text('🔔 Подписки','subscriptions').row().text('⏰ Моё напоминание','reminder').row();
  if (sheet) menu.url('📊 Открыть таблицу',`https://docs.google.com/spreadsheets/d/${sheet}`).row();
  if (me.is_admin) {
    menu.text(me.hidden?'Показать меня в списке':'Скрыть меня из списка',`${me.hidden?'show':'hide'}:${me.id}`).row();
    menu.text('➕ Добавить сотрудника','invite').row().text('👥 Управление сотрудниками','people').row();
  }
  return menu.text('❓ Помощь','help').row().text('⬅️ Назад','back');
}

export function settings(me:Member, reminder:boolean) {
  const menu = new InlineKeyboard();
  let text='🔔 О чём сообщать?';
  if (reminder) {
    text=`⏰ 08:30 МСК · ${me.reminder?'включено':'выключено'}`;
    menu.text(me.reminder?'Выключить':'Включить','toggle:reminder');
    if (me.reminder) {
      text+=me.reminder_days?'\nВыберите дни недели:':'\nДни не выбраны. Напоминания не придут.';
      menu.row().text(me.reminder_days===127?'✅ Все дни':'Все дни','day:all');
      const days=['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
      days.forEach((label,i)=>{
        if (i===0 || i===4) menu.row();
        menu.text(`${me.reminder_days & (1<<i)?'✅':'⬜'} ${label}`,`day:${i}`);
      });
    }
  } else {
    for (const [k,v] of [['late','Опоздания'],['arrive','Приходы'],['leave','Уходы']] as const)
      menu.text(`${me[k]?"✅":"⬜"} ${v}`,`toggle:${k}`).row();
  }
  return {text,keyboard:menu.row().text('⬅️ Назад','more')};
}
