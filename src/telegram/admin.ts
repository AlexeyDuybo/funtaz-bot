import { InlineKeyboard, type Context } from 'grammy';
import { main } from './menu';
import { current } from '../modules/attendance/status';
import { displayName, labels, type Change, type Dialog, type Directory, type Member } from '../modules/employees/directory';

export async function admin(ctx: Context, db: Directory, me: Member) {
  const text = ctx.callbackQuery?.data ?? '';
  if (!me.is_admin) return;
  const reply = (message:string, keyboard?:InlineKeyboard) =>
    ctx.reply(message,{reply_markup:keyboard,link_preview_options:{is_disabled:true}});
  const setDialog = (value:Dialog|null) => db.dialog(me.id,value,ctx.update.update_id);
  const cancel = () => new InlineKeyboard().text('Отмена','cancel');
  const confirm = async (dialog:Dialog) => {
    if (dialog.kind==='invite') return;
    dialog.confirmation = crypto.randomUUID();
    if (!await setDialog(dialog)) return;
    const warning=dialog.kind==='hide'?'\nТекущая отметка сбросится. Подписки и напоминания сохранятся.':'';
    await reply(`${labels[dialog.kind]} · ${dialog.previous}${dialog.name?` → ${dialog.name}`:""}?${warning}`,
      new InlineKeyboard().text('Подтвердить',`yes:${dialog.confirmation}`).text('Отмена','cancel'));
  };

  if (text==='cancel') {
    if (!await setDialog(null)) return;
    return reply('Отменено');
  }
  if (text.startsWith('yes:')) {
    const ok = await db.confirm(me.id,text.slice(4),ctx.update.update_id);
    if (ok && me.dialog?.target===me.id && ['hide','show'].includes(me.dialog.kind)) {
      const updated=await db.get(ctx.from!.id);
      if (updated) return main(ctx,updated);
    }
    return reply(ok?'Готово':'Проверьте имя и откройте карточку заново.');
  }
  if (text==='invite') {
    if (!await setDialog({kind:'invite'})) return;
    return reply('Введите имя нового сотрудника.',cancel());
  }
  if (text==='people') {
    const menu = new InlineKeyboard();
    for (const e of await db.list(me.id)) menu.text(e.hidden?`🙈 ${e.name}`:e.name,`card:${e.id}`).row();
    return reply('Выберите сотрудника',menu);
  }
  const match = /^(card|promote|demote|remove|rename|hide|show):(\d+)$/.exec(text);
  if (match) {
    const target = (await db.list(me.id)).find(e=>e.id===Number(match[2]));
    if (!target) return reply('Сотрудник недоступен.');
    if (match[1]==='card') {
      const menu = new InlineKeyboard().text(labels.rename,`rename:${target.id}`);
      const visibility=target.hidden?'show':'hide';
      menu.row().text(labels[visibility],`${visibility}:${target.id}`);
      if (target.id!==me.id) {
        const role = target.is_admin?'demote':'promote';
        menu.row().text(labels[role],`${role}:${target.id}`).row().text(labels.remove,`remove:${target.id}`);
      }
      const state = current(JSON.parse(target.state??'null'),Date.now());
      const status = {unmarked:'Не отмечался',present:'На месте',left:'Ушёл',late:state.status==='late' && state.delay ? `Опаздывает на ${state.delay} мин` : 'Опаздывает'}[state.status];
      return reply([target.name,target.is_admin?'Администратор':'Сотрудник',target.hidden?'Скрыт из списка':status].join('\n'),menu);
    }
    const dialog:Dialog = {kind:match[1] as Change,target:target.id,previous:target.name,admin:target.is_admin};
    if (dialog.kind!=='rename') return confirm(dialog);
    if (!await setDialog(dialog)) return;
    return reply(`Введите новое имя для ${target.name}`,cancel());
  }
  if (ctx.callbackQuery || !me.dialog || me.dialog.confirmation) return;
  const name=displayName(ctx.message?.text ?? '');
  if (!name) return reply('Введите имя одной строкой, от 1 до 64 символов.',cancel());
  if (me.dialog.kind==='rename') return confirm({...me.dialog,name});
  if (me.dialog.kind==='invite') {
    const token = await db.invite(me.id,name,ctx.update.update_id);
    return token ? reply(`Передайте лично: https://t.me/${ctx.me.username}?start=${token}`) :
      reply('Имя уже занято. Уточните имя, чтобы получить новую ссылку.',cancel());
  }
}
