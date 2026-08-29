// index.js — Telegram-бот (grammY) + Express API для Web App
require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Bot, InlineKeyboard } = require('grammy');
const db = require('./db');
const { verifyInitData } = require('./auth');

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = (process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean).map(Number);
const PORT = process.env.PORT || 3000;
const WEBAPP_URL = process.env.WEBAPP_URL || `http://localhost:${PORT}`;

if (!BOT_TOKEN) { console.error('❌ Не задан BOT_TOKEN'); process.exit(1); }

const bot = new Bot(BOT_TOKEN);
let BOT_USERNAME = 'bot';

const isAdmin = (id) => ADMIN_IDS.includes(id);
const TYPE_ICON = { photo: '🖼️', video: '🎬', document: '📦', link: '🔗' };
const TYPE_LABEL = { photo: 'Фото', video: 'Видео', document: 'Документ/архив', link: 'Ссылка' };

// ------------------------- Константы экономики -------------------------
const START_TOKENS = 10;
const UNLOCK_COST = db.UNLOCK_COST;
const DAILY_BONUS_TOKENS = 2;
const DAILY_BONUS_COOLDOWN_H = 24;
const MAX_UPLOADS_PER_DAY = 10;
const REFERRAL_FIRST_PURCHASE_BONUS = 5;
const TOKEN_PACKAGES = [
  { tokens: 10, stars: 50 },
  { tokens: 30, stars: 120 },
  { tokens: 100, stars: 350 },
];
const RANK_BAZA_PLUS = { code: 'baza_plus', label: 'Baza+', stars: 300, bonusTokens: 20 };
const DONATE_TIERS = [50, 100, 300];
const PACK_PRICE_STARS = 500;

// ------------------------- Состояние в памяти -------------------------
const activeTarget = new Map();   // userId -> {id,name} — куда льётся загрузка админа
const uploadQueue = new Map();    // userId -> [{fileId,type,caption,thumb}]
const pendingInput = new Map();   // userId -> {action, ...}
const packSelection = new Map();  // userId -> Set<categoryId>

// ------------------------- Общие утилиты -------------------------
async function ensureUser(from, referredByRaw) {
  const existing = db.getUser(from.id);
  const referredBy = !existing && referredByRaw && referredByRaw !== from.id ? referredByRaw : null;
  return db.getOrCreateUser(from.id, from.username || null, from.first_name || null, referredBy);
}

bot.use(async (ctx, next) => {
  if (ctx.from) {
    let referredBy = null;
    if (ctx.message?.text?.startsWith('/start')) {
      const parts = ctx.message.text.split(' ');
      if (parts[1] && parts[1].startsWith('ref_')) referredBy = Number(parts[1].slice(4)) || null;
    }
    await ensureUser(ctx.from, referredBy);
  }
  await next();
});

function mainMenuKeyboard() {
  return {
    keyboard: [
      [{ text: '🗂 Открыть каталог', web_app: { url: WEBAPP_URL } }],
      [{ text: '👤 Профиль' }, { text: '⬆️ Загрузка' }],
      [{ text: '🛍 Магазин' }, { text: '🎁 Бонус' }],
    ],
    resize_keyboard: true,
  };
}

async function deliverMedia(chatId, media) {
  const opts = media.caption ? { caption: media.caption } : {};
  switch (media.type) {
    case 'photo': return bot.api.sendPhoto(chatId, media.file_id, opts);
    case 'video': return bot.api.sendVideo(chatId, media.file_id, opts);
    case 'document': return bot.api.sendDocument(chatId, media.file_id, opts);
    case 'link': return bot.api.sendMessage(chatId, media.file_id);
    default: return bot.api.sendMessage(chatId, 'Неизвестный тип файла.');
  }
}

async function notifyAdmins(text) {
  for (const id of ADMIN_IDS) {
    try { await bot.api.sendMessage(id, text); } catch (e) { /* админ мог не запускать бота */ }
  }
}

// =========================================================================
// /start
// =========================================================================
bot.command('start', async (ctx) => {
  await ctx.reply(
    `Привет! У тебя ${db.getUser(ctx.from.id).tokens} токенов на старте — трать их на разблокировку контента в каталоге.\n` +
      'Открывай каталог, смотри профиль, загружай своё за награду и заходи за бонусом каждый день 👇',
    { reply_markup: mainMenuKeyboard() }
  );
  if (isAdmin(ctx.from.id)) {
    await ctx.reply(
      'Команды администратора:\n' +
        '/upload — выбрать категорию и загружать в неё файлы\n' +
        '/done — закончить загрузку\n' +
        '/manage — управление каталогом (удаление)\n' +
        '/queue — очередь модерации загрузок пользователей\n' +
        '/promo КОД ТОКЕНЫ МАКС_ИСПОЛЬЗОВАНИЙ — создать промокод\n' +
        '/stats — статистика\n' +
        '/top — топы'
    );
  }
});

// =========================================================================
// Профиль
// =========================================================================
async function sendProfile(ctx) {
  const u = db.getUser(ctx.from.id);
  const unlocks = db.countUnlocksByUser(ctx.from.id);
  const refLink = `https://t.me/${BOT_USERNAME}?start=ref_${ctx.from.id}`;
  const rankLabel = u.rank === 'baza_plus' ? '⭐ Baza+' : 'Обычный пользователь';
  const text =
    `👤 ${ctx.from.first_name || ''}${ctx.from.username ? ' (@' + ctx.from.username + ')' : ''}\n` +
    `Ранг: ${rankLabel}\n` +
    `Токены: ${u.tokens}\n` +
    `Разблокировано контента: ${unlocks}\n\n` +
    `🔗 Твоя реферальная ссылка:\n${refLink}`;
  try {
    const photos = await bot.api.getUserProfilePhotos(ctx.from.id, { limit: 1 });
    if (photos.total_count > 0) {
      await ctx.replyWithPhoto(photos.photos[0][photos.photos[0].length - 1].file_id, { caption: text });
      return;
    }
  } catch { /* нет доступа к фото — просто текстом */ }
  await ctx.reply(text);
}
bot.hears('👤 Профиль', sendProfile);

// =========================================================================
// Бонус
// =========================================================================
bot.hears('🎁 Бонус', async (ctx) => {
  const res = db.claimBonus(ctx.from.id, DAILY_BONUS_TOKENS, DAILY_BONUS_COOLDOWN_H);
  if (res.ok) await ctx.reply(`🎁 +${res.amount} токена! Возвращайся через ${DAILY_BONUS_COOLDOWN_H}ч.`);
  else await ctx.reply(`Бонус уже забран. Попробуй через ${res.hoursLeft}ч.`);
});

// =========================================================================
// Промокоды: /promo (админ создаёт), promo CODE (юзер вводит текстом)
// =========================================================================
bot.command('promo', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const args = ctx.message.text.split(' ').slice(1);
  if (args.length < 3) return ctx.reply('Формат: /promo КОД ТОКЕНЫ МАКС_ИСПОЛЬЗОВАНИЙ [ЧЧ:ММ ДД.ММ.ГГГГ]');
  const [code, tokensStr, maxUsesStr] = args;
  const tokens = parseInt(tokensStr, 10);
  const maxUses = parseInt(maxUsesStr, 10);
  if (!tokens || !maxUses) return ctx.reply('Токены и макс. использований должны быть числами.');
  db.createPromo(code, tokens, maxUses, null);
  await ctx.reply(`✅ Промокод «${code.toUpperCase()}» создан: +${tokens} токенов, ${maxUses} использований.`);
});

// =========================================================================
// Общая логика загрузки в каталог (для админа)
// =========================================================================
function buildCategoriesKeyboard() {
  const kb = new InlineKeyboard();
  db.getTopCategories().forEach((c) => kb.text(`📁 ${c.name}`, `cat:${c.id}`).row());
  kb.text('➕ Создать категорию', 'newcat');
  return kb;
}
function buildCategoryMenuKeyboard(categoryId) {
  const kb = new InlineKeyboard();
  db.getSubcategories(categoryId).forEach((s) => kb.text(`📂 ${s.name}`, `sub:${s.id}`).row());
  kb.text('📥 Загружать прямо сюда (без подкатегории)', `usecat:${categoryId}`).row();
  kb.text('➕ Создать подкатегорию', `newsub:${categoryId}`).row();
  kb.text('⬅️ Назад к категориям', 'back:top');
  return kb;
}

async function handleIncomingAdminMedia(ctx, fileId, type, caption, thumb) {
  const userId = ctx.from.id;
  const target = activeTarget.get(userId);
  if (target) {
    db.addMedia(target.id, fileId, type, caption, thumb, null, null);
    const total = db.countMediaByCategory(target.id);
    await ctx.reply(`✅ Сохранено в «${target.name}» (всего элементов: ${total})`);
    return;
  }
  const queue = uploadQueue.get(userId) || [];
  queue.push({ fileId, type, caption, thumb });
  uploadQueue.set(userId, queue);
  if (queue.length === 1) {
    const categories = db.getTopCategories();
    if (categories.length === 0) {
      pendingInput.set(userId, { action: 'create_category' });
      await ctx.reply('Категорий пока нет. Введите название новой категории:');
    } else {
      await ctx.reply('Получен файл. Выберите категорию (или создайте новую):', { reply_markup: buildCategoriesKeyboard() });
    }
  }
}
function flushQueue(userId, targetId) {
  const queue = uploadQueue.get(userId) || [];
  queue.forEach((item) => db.addMedia(targetId, item.fileId, item.type, item.caption, item.thumb, null, null));
  uploadQueue.delete(userId);
  return queue.length;
}
async function activateTarget(ctx, target) {
  activeTarget.set(ctx.from.id, { id: target.id, name: target.name });
  const savedCount = flushQueue(ctx.from.id, target.id);
  await ctx.reply(
    `📥 Активная категория: «${target.name}».${savedCount ? ` Сохранено накопленных: ${savedCount}.` : ''}\n` +
      'Присылайте файлы — сохраняются автоматически. Сменить — /upload. Закончить — /done.'
  );
}

bot.command(['upload', 'category'], async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const categories = db.getTopCategories();
  if (categories.length === 0) {
    pendingInput.set(ctx.from.id, { action: 'create_category' });
    return ctx.reply('Категорий пока нет. Введите название новой категории:');
  }
  await ctx.reply('Выберите категорию для загрузки (или создайте новую):', { reply_markup: buildCategoriesKeyboard() });
});
bot.command(['done', 'stop'], async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  activeTarget.delete(ctx.from.id);
  await ctx.reply('Активная категория сброшена.');
});

// Обработчик кнопки "Загрузка" — раздельно для админа и обычного пользователя
bot.hears('⬆️ Загрузка', async (ctx) => {
  if (isAdmin(ctx.from.id)) {
    const categories = db.getTopCategories();
    if (categories.length === 0) {
      pendingInput.set(ctx.from.id, { action: 'create_category' });
      return ctx.reply('Категорий пока нет. Введите название новой категории:');
    }
    return ctx.reply('Выберите категорию для загрузки (или создайте новую):', { reply_markup: buildCategoriesKeyboard() });
  }
  await ctx.reply(
    `Пришли фото или видео прямо сюда — я отправлю его на проверку админу.\n` +
      `После одобрения ты получишь награду токенами! (лимит ${MAX_UPLOADS_PER_DAY} загрузок в сутки)`
  );
});

// =========================================================================
// Приём фото/видео/документов
// =========================================================================
bot.on(['message:photo', 'message:video'], async (ctx) => {
  let fileId, type, thumb;
  if (ctx.message.photo) {
    const photos = ctx.message.photo;
    fileId = photos[photos.length - 1].file_id;
    thumb = photos[0].file_id;
    type = 'photo';
  } else {
    fileId = ctx.message.video.file_id;
    thumb = ctx.message.video.thumbnail?.file_id || ctx.message.video.thumb?.file_id || null;
    type = 'video';
  }

  if (isAdmin(ctx.from.id)) {
    await handleIncomingAdminMedia(ctx, fileId, type, ctx.message.caption || null, thumb);
    return;
  }

  // Обычный пользователь — отправка на модерацию
  const todayCount = db.countTodayUploads(ctx.from.id);
  if (todayCount >= MAX_UPLOADS_PER_DAY) {
    await ctx.reply(`Превышен дневной лимит загрузок (${MAX_UPLOADS_PER_DAY}/сутки). Попробуй завтра.`);
    return;
  }
  const pending = db.createPendingUpload(ctx.from.id, fileId, type, ctx.message.caption || null);
  await ctx.reply('✅ Отправлено на проверку админу. Как только рассмотрят — пришлю результат.');

  const kb = new InlineKeyboard().text('✅ Принять', `pacc:${pending.id}`).text('❌ Отказать', `pdec:${pending.id}`);
  const caption =
    `Новая заявка на загрузку #${pending.id}\n` +
    `От: ${ctx.from.first_name || ''}${ctx.from.username ? ' (@' + ctx.from.username + ')' : ''} [ID ${ctx.from.id}]`;
  for (const adminId of ADMIN_IDS) {
    try {
      if (type === 'photo') await bot.api.sendPhoto(adminId, fileId, { caption, reply_markup: kb });
      else await bot.api.sendVideo(adminId, fileId, { caption, reply_markup: kb });
    } catch { /* админ не начинал диалог с ботом */ }
  }
});

bot.on('message:document', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return; // документы принимаем в модерацию только от админа как каталожный тип
  const doc = ctx.message.document;
  await handleIncomingAdminMedia(ctx, doc.file_id, 'document', ctx.message.caption || doc.file_name || null, null);
});

// =========================================================================
// Текст: pendingInput (создание категорий / награда / промокод), ссылки, поиск
// =========================================================================
bot.on('message:text', async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();
  const waiting = pendingInput.get(userId);

  if (waiting) {
    if (!text) { await ctx.reply('Пусто, попробуйте ещё раз:'); return; }

    if (waiting.action === 'create_category') {
      const category = db.createCategory(text, null);
      pendingInput.delete(userId);
      await ctx.reply(`Категория «${category.name}» создана. Что дальше?`, { reply_markup: buildCategoryMenuKeyboard(category.id) });
      return;
    }
    if (waiting.action === 'create_subcategory') {
      const sub = db.createCategory(text, waiting.parentId);
      pendingInput.delete(userId);
      await activateTarget(ctx, { id: sub.id, name: sub.name });
      return;
    }
    if (waiting.action === 'pending_newcat') {
      const category = db.createCategory(text, null);
      pendingInput.set(userId, { action: 'pending_reward', pendingId: waiting.pendingId, categoryId: category.id });
      await ctx.reply(`Категория «${category.name}» создана. Сколько токенов дать в награду?`);
      return;
    }
    if (waiting.action === 'pending_reward') {
      const reward = parseInt(text, 10);
      if (!Number.isFinite(reward) || reward < 0) { await ctx.reply('Введите число токенов (0 или больше):'); return; }
      const pending = db.getPending(waiting.pendingId);
      pendingInput.delete(userId);
      if (!pending || pending.status !== 'pending') { await ctx.reply('Заявка уже обработана.'); return; }
      db.addMedia(waiting.categoryId, pending.file_id, pending.type, pending.caption, null, null, pending.uploader_id);
      db.setPendingStatus(pending.id, 'accepted', waiting.categoryId, reward);
      db.addTokens(pending.uploader_id, reward);
      await ctx.reply(`✅ Заявка #${pending.id} принята, начислено ${reward} токенов.`);
      try {
        await bot.api.sendMessage(pending.uploader_id, `🎉 Твой контент одобрен! Начислено ${reward} токенов.`);
      } catch {}
      return;
    }
    if (waiting.action === 'donate_amount') {
      const amount = parseInt(text, 10);
      pendingInput.delete(userId);
      if (!Number.isFinite(amount) || amount < 1) { await ctx.reply('Введите положительное число звёзд.'); return; }
      await sendStarsInvoice(ctx, 'Поддержать бота', 'Донат без каких-либо привилегий — просто спасибо!', JSON.stringify({ type: 'donate', amount }), amount);
      return;
    }
  }

  // Поиск по коду/тегу текстом (например "найти B3F" или просто код)
  if (/^https?:\/\/\S+$/i.test(text)) {
    if (isAdmin(userId) && activeTarget.get(userId)) {
      await handleIncomingAdminMedia(ctx, text, 'link', null, null);
    }
    return;
  }
  if (/^\/?promo\s+/i.test(text) && !isAdmin(userId)) {
    const code = text.replace(/^\/?promo\s+/i, '').trim();
    const res = db.redeemPromo(code, userId);
    if (res.ok) await ctx.reply(`🎉 Промокод принят! +${res.tokens} токенов.`);
    else {
      const map = { not_found: 'Такого промокода нет.', expired: 'Промокод истёк.', exhausted: 'Промокод исчерпан.', already_used: 'Вы уже использовали этот промокод.' };
      await ctx.reply(map[res.reason] || 'Не удалось применить промокод.');
    }
  }
});

// =========================================================================
// Callback-и: категории/подкатегории (загрузка админа)
// =========================================================================
bot.callbackQuery(/^cat:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const id = Number(ctx.match[1]);
  const category = db.getCategoryById(id);
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(`Категория: ${category.name}\nЧто дальше?`, { reply_markup: buildCategoryMenuKeyboard(id) });
});
bot.callbackQuery('back:top', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  await ctx.editMessageText('Выберите категорию:', { reply_markup: buildCategoriesKeyboard() });
});
bot.callbackQuery('newcat', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  pendingInput.set(ctx.from.id, { action: 'create_category' });
  await ctx.reply('Введите название новой категории:');
});
bot.callbackQuery(/^usecat:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const category = db.getCategoryById(Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  await activateTarget(ctx, { id: category.id, name: category.name });
});
bot.callbackQuery(/^newsub:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  pendingInput.set(ctx.from.id, { action: 'create_subcategory', parentId: Number(ctx.match[1]) });
  await ctx.reply('Введите название новой подкатегории:');
});
bot.callbackQuery(/^sub:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const sub = db.getCategoryById(Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  await activateTarget(ctx, { id: sub.id, name: sub.name });
});

// =========================================================================
// /manage — просмотр и удаление
// =========================================================================
function buildManageKeyboard(nodeId) {
  const kb = new InlineKeyboard();
  const children = nodeId === null ? db.getTopCategories() : db.getSubcategories(nodeId);
  children.forEach((c) => kb.text(`📁 ${c.name}`, `mnode:${c.id}`).row());
  const media = nodeId === null ? [] : db.getMediaByCategory(nodeId);
  media.forEach((m) => {
    const label = m.caption ? m.caption.slice(0, 24) : `${TYPE_LABEL[m.type] || m.type} #${m.id}`;
    kb.text(`${TYPE_ICON[m.type] || '📄'} ${label}`, `mmedia:${m.id}`).row();
  });
  if (nodeId !== null) {
    kb.text('🗑 Удалить эту категорию (и всё внутри)', `mdelcat:${nodeId}`).row();
    const current = db.getCategoryById(nodeId);
    kb.text('⬅️ Назад', current?.parent_id ? `mnode:${current.parent_id}` : 'mnode:root');
  }
  return kb;
}
function manageHeaderText(nodeId) {
  if (nodeId === null) return db.getTopCategories().length === 0 ? 'Каталог пуст.' : 'Категории верхнего уровня:';
  const cat = db.getCategoryById(nodeId);
  return `Категория: ${cat ? cat.name : '—'}`;
}
bot.command(['manage', 'delete'], async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await ctx.reply(manageHeaderText(null), { reply_markup: buildManageKeyboard(null) });
});
bot.callbackQuery(/^mnode:(root|\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const nodeId = ctx.match[1] === 'root' ? null : Number(ctx.match[1]);
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(manageHeaderText(nodeId), { reply_markup: buildManageKeyboard(nodeId) });
});
bot.callbackQuery(/^mdelcat:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const id = Number(ctx.match[1]);
  const cat = db.getCategoryById(id);
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard().text('✅ Да, удалить', `mdelcat_yes:${id}`).row().text('❌ Отмена', `mnode:${id}`);
  await ctx.editMessageText(`Удалить «${cat.name}» вместе со всем внутри?`, { reply_markup: kb });
});
bot.callbackQuery(/^mdelcat_yes:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const id = Number(ctx.match[1]);
  const cat = db.getCategoryById(id);
  const parentId = cat ? cat.parent_id : null;
  db.deleteCategory(id);
  for (const [uid, t] of activeTarget.entries()) if (t.id === id) activeTarget.delete(uid);
  await ctx.answerCallbackQuery({ text: 'Удалено' });
  await ctx.editMessageText(manageHeaderText(parentId), { reply_markup: buildManageKeyboard(parentId) });
});
bot.callbackQuery(/^mmedia:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const media = db.getMediaById(Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard().text('👁 Показать', `msend:${media.id}`).row().text('🗑 Удалить', `mdelmedia:${media.id}`).row().text('⬅️ Назад', `mnode:${media.category_id}`);
  await ctx.editMessageText(`${TYPE_ICON[media.type] || '📄'} ${TYPE_LABEL[media.type] || media.type} — код ${db.mediaCode(media.id)}`, { reply_markup: kb });
});
bot.callbackQuery(/^msend:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const media = db.getMediaById(Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  if (media) await deliverMedia(ctx.from.id, media);
});
bot.callbackQuery(/^mdelmedia:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const media = db.getMediaById(Number(ctx.match[1]));
  const categoryId = media.category_id;
  db.deleteMedia(media.id);
  await ctx.answerCallbackQuery({ text: 'Удалено' });
  await ctx.editMessageText(manageHeaderText(categoryId), { reply_markup: buildManageKeyboard(categoryId) });
});

// =========================================================================
// Модерация загрузок пользователей: Принять/Отказать
// =========================================================================
bot.callbackQuery(/^pacc:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const pendingId = Number(ctx.match[1]);
  const pending = db.getPending(pendingId);
  await ctx.answerCallbackQuery();
  if (!pending || pending.status !== 'pending') return ctx.reply('Заявка уже обработана.');
  const kb = new InlineKeyboard();
  db.getTopCategories().forEach((c) => kb.text(`📁 ${c.name}`, `padminc:${pendingId}:${c.id}`).row());
  kb.text('➕ Новая категория', `padminnewcat:${pendingId}`);
  await ctx.reply(`Заявка #${pendingId}: выберите категорию для файла:`, { reply_markup: kb });
});
bot.callbackQuery(/^pdec:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const pendingId = Number(ctx.match[1]);
  const pending = db.getPending(pendingId);
  await ctx.answerCallbackQuery({ text: 'Отклонено' });
  if (!pending || pending.status !== 'pending') return;
  db.setPendingStatus(pendingId, 'declined', null, null);
  try { await bot.api.sendMessage(pending.uploader_id, '😔 Твой контент не прошёл проверку.'); } catch {}
});
bot.callbackQuery(/^padminc:(\d+):(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  const [, pendingId, categoryId] = ctx.match;
  await ctx.answerCallbackQuery();
  pendingInput.set(ctx.from.id, { action: 'pending_reward', pendingId: Number(pendingId), categoryId: Number(categoryId) });
  await ctx.reply('Сколько токенов дать в награду?');
});
bot.callbackQuery(/^padminnewcat:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  pendingInput.set(ctx.from.id, { action: 'pending_newcat', pendingId: Number(ctx.match[1]) });
  await ctx.reply('Введите название новой категории:');
});
bot.command('queue', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const row = db.db.prepare("SELECT COUNT(*) c FROM pending_uploads WHERE status='pending'").get();
  await ctx.reply(`В очереди на проверку: ${row.c} заявок. Они приходят отдельными сообщениями с кнопками.`);
});

// =========================================================================
// Магазин (Telegram Stars)
// =========================================================================
async function sendStarsInvoice(ctx, title, description, payload, stars) {
  await bot.api.sendInvoice(ctx.from.id, {
    title, description, payload, provider_token: '', currency: 'XTR',
    prices: [{ label: title, amount: stars }],
  });
}

bot.hears('🛍 Магазин', async (ctx) => {
  const kb = new InlineKeyboard()
    .text('🎯 Токены', 'shop:tokens').row()
    .text('⭐ Ранг Baza+', 'shop:rank').row()
    .text('❤️ Поддержать бота', 'shop:donate').row()
    .text('📦 Пак контента', 'shop:pack');
  await ctx.reply('Магазин:', { reply_markup: kb });
});
bot.callbackQuery('shop:tokens', async (ctx) => {
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard();
  TOKEN_PACKAGES.forEach((p) => kb.text(`${p.tokens} токенов — ${p.stars}⭐`, `buy:tokens:${p.tokens}:${p.stars}`).row());
  await ctx.reply('Выберите пакет токенов:', { reply_markup: kb });
});
bot.callbackQuery('shop:rank', async (ctx) => {
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard().text(`${RANK_BAZA_PLUS.label} — ${RANK_BAZA_PLUS.stars}⭐`, 'buy:rank');
  await ctx.reply(`${RANK_BAZA_PLUS.label} даёт увеличенный бонус и дополнительные плюшки.`, { reply_markup: kb });
});
bot.callbackQuery('shop:donate', async (ctx) => {
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard();
  DONATE_TIERS.forEach((s) => kb.text(`${s}⭐`, `buy:donate:${s}`).row());
  kb.text('Другая сумма', 'buy:donate:custom');
  await ctx.reply('Поддержать бота (без привилегий, просто спасибо ❤️):', { reply_markup: kb });
});
bot.callbackQuery('shop:pack', async (ctx) => {
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard().text(`Купить пак — ${PACK_PRICE_STARS}⭐`, 'buy:pack');
  await ctx.reply('После оплаты выберете, какие категории хотите в паке — админ соберёт и пришлёт.', { reply_markup: kb });
});

bot.callbackQuery(/^buy:tokens:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const [, tokens, stars] = ctx.match;
  await sendStarsInvoice(ctx, `${tokens} токенов`, 'Пополнение баланса токенов', JSON.stringify({ type: 'tokens', tokens: Number(tokens) }), Number(stars));
});
bot.callbackQuery('buy:rank', async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendStarsInvoice(ctx, RANK_BAZA_PLUS.label, 'Повышенный ранг с бонусами', JSON.stringify({ type: 'rank' }), RANK_BAZA_PLUS.stars);
});
bot.callbackQuery(/^buy:donate:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const stars = Number(ctx.match[1]);
  await sendStarsInvoice(ctx, 'Поддержать бота', 'Донат без привилегий — спасибо!', JSON.stringify({ type: 'donate', amount: stars }), stars);
});
bot.callbackQuery('buy:donate:custom', async (ctx) => {
  await ctx.answerCallbackQuery();
  pendingInput.set(ctx.from.id, { action: 'donate_amount' });
  await ctx.reply('Введите сумму в звёздах (целое число):');
});
bot.callbackQuery('buy:pack', async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendStarsInvoice(ctx, 'Пак контента', 'Полноценный пак фото/видео по вашим темам', JSON.stringify({ type: 'pack' }), PACK_PRICE_STARS);
});

bot.on('pre_checkout_query', async (ctx) => {
  await ctx.answerPreCheckoutQuery(true);
});

bot.on('message:successful_payment', async (ctx) => {
  const sp = ctx.message.successful_payment;
  let payload = {};
  try { payload = JSON.parse(sp.invoice_payload); } catch {}
  const userId = ctx.from.id;
  const stars = sp.total_amount;
  const isFirstPurchase = db.db.prepare('SELECT COUNT(*) c FROM purchases WHERE user_id = ?').get(userId).c === 0;

  let description = 'Покупка';
  if (payload.type === 'tokens') {
    db.addTokens(userId, payload.tokens);
    description = `+${payload.tokens} токенов`;
    await ctx.reply(`✅ Начислено ${payload.tokens} токенов!`);
  } else if (payload.type === 'rank') {
    db.setRank(userId, RANK_BAZA_PLUS.code);
    db.addTokens(userId, RANK_BAZA_PLUS.bonusTokens);
    description = `Ранг ${RANK_BAZA_PLUS.label}`;
    await ctx.reply(`⭐ Теперь у тебя ранг ${RANK_BAZA_PLUS.label}! Бонус: +${RANK_BAZA_PLUS.bonusTokens} токенов.`);
  } else if (payload.type === 'donate') {
    description = `Донат ${payload.amount || stars}⭐`;
    await ctx.reply('❤️ Спасибо большое за поддержку!');
  } else if (payload.type === 'pack') {
    description = 'Покупка пака контента';
    packSelection.set(userId, new Set());
    const kb = new InlineKeyboard();
    db.getTopCategories().forEach((c) => kb.text(`☐ ${c.name}`, `packtoggle:${c.id}`).row());
    kb.text('✅ Готово', 'packdone');
    await ctx.reply('Оплата получена! Выбери категории, которые хочешь в паке:', { reply_markup: kb });
  }

  db.addPurchase(userId, payload.type || 'unknown', description, stars);

  const user = db.getUser(userId);
  if (isFirstPurchase && user.referred_by) {
    db.addTokens(user.referred_by, REFERRAL_FIRST_PURCHASE_BONUS);
    try { await bot.api.sendMessage(user.referred_by, `🎉 Твой реферал совершил первую покупку! +${REFERRAL_FIRST_PURCHASE_BONUS} токенов.`); } catch {}
  }

  await notifyAdmins(
    `💰 Новая покупка!\nID: ${userId}\nНик: ${ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name}\nУслуга: ${description}\nСумма: ${stars}⭐`
  );
});

bot.callbackQuery(/^packtoggle:(\d+)$/, async (ctx) => {
  const catId = Number(ctx.match[1]);
  const set = packSelection.get(ctx.from.id) || new Set();
  if (set.has(catId)) set.delete(catId); else set.add(catId);
  packSelection.set(ctx.from.id, set);
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard();
  db.getTopCategories().forEach((c) => kb.text(`${set.has(c.id) ? '✅' : '☐'} ${c.name}`, `packtoggle:${c.id}`).row());
  kb.text('✅ Готово', 'packdone');
  await ctx.editMessageReplyMarkup({ reply_markup: kb });
});
bot.callbackQuery('packdone', async (ctx) => {
  await ctx.answerCallbackQuery();
  const set = packSelection.get(ctx.from.id) || new Set();
  const names = [...set].map((id) => db.getCategoryById(id)?.name).filter(Boolean);
  packSelection.delete(ctx.from.id);
  await ctx.editMessageText(`Спасибо! Передал админу твои пожелания: ${names.join(', ') || 'без предпочтений'}.`);
  await notifyAdmins(
    `📦 Заявка на пак от ID ${ctx.from.id} (${ctx.from.username ? '@' + ctx.from.username : ctx.from.first_name}).\nЖелаемые категории: ${names.join(', ') || 'без предпочтений'}`
  );
});

// =========================================================================
// /stats и /top (админ)
// =========================================================================
bot.command('stats', async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const st = db.getStats();
  const cats = st.topCategories.map((c) => `  ${c.name}: ${c.cnt}`).join('\n') || '  нет данных';
  await ctx.reply(
    `📊 Статистика\nПользователей: ${st.usersCount}\nТокенов в обороте: ${st.tokensTotal}\nВсего разблокировок: ${st.unlocksTotal}\nВсего звёзд получено: ${st.starsTotal}⭐\n\nТоп категорий по разблокировкам:\n${cats}`
  );
});
bot.command('top', async (ctx) => {
  const spenders = db.getTopSpenders(10);
  const list = spenders.map((u, i) => `${i + 1}. ${u.username ? '@' + u.username : u.first_name || u.telegram_id} — ${u.cnt}`).join('\n') || 'пока пусто';
  await ctx.reply(`🏆 Топ по разблокировкам:\n${list}`);
});

// =========================================================================
// Web App data (устаревший канал, оставлен как fallback) + основная логика через API ниже
// =========================================================================
bot.on('message:web_app_data', async (ctx) => {
  try {
    const payload = JSON.parse(ctx.message.web_app_data.data);
    if (payload.mediaId) {
      const media = db.getMediaById(payload.mediaId);
      if (media) await deliverMedia(ctx.from.id, media);
    }
  } catch (err) { console.error(err); }
});

bot.catch((err) => console.error('Ошибка бота:', err));

// =========================================================================
// Express: Web App + API
// =========================================================================
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function authMiddleware(req, res, next) {
  const initData = req.header('x-telegram-init-data') || '';
  const user = verifyInitData(initData, BOT_TOKEN);
  req.tgUser = user; // может быть null — вызывающий код должен это учитывать
  next();
}
app.use(authMiddleware);

app.get('/api/categories', (req, res) => {
  try {
    const userId = req.tgUser?.id || null;
    if (userId) db.getOrCreateUser(userId, req.tgUser.username, req.tgUser.first_name);
    res.json({ tree: db.getFullTree(userId), tokens: userId ? db.getUser(userId).tokens : null });
  } catch (err) { console.error(err); res.status(500).json({ error: 'internal_error' }); }
});

app.get('/api/search', (req, res) => {
  const userId = req.tgUser?.id || null;
  const q = String(req.query.q || '');
  res.json({ results: db.searchMedia(q, userId) });
});

app.post('/api/unlock', async (req, res) => {
  if (!req.tgUser) return res.status(401).json({ error: 'auth_required' });
  const userId = req.tgUser.id;
  const mediaId = Number(req.body.mediaId);
  const media = db.getMediaById(mediaId);
  if (!media) return res.status(404).json({ error: 'not_found' });

  if (db.isUnlocked(userId, mediaId)) {
    await deliverMedia(userId, media);
    return res.json({ ok: true, alreadyUnlocked: true, balance: db.getUser(userId).tokens });
  }
  const ok = db.spendToken(userId, UNLOCK_COST);
  if (!ok) return res.status(402).json({ error: 'not_enough_tokens', balance: db.getUser(userId).tokens });
  db.unlock(userId, mediaId);
  await deliverMedia(userId, media);
  res.json({ ok: true, balance: db.getUser(userId).tokens });
});

app.post('/api/favorite', (req, res) => {
  if (!req.tgUser) return res.status(401).json({ error: 'auth_required' });
  const liked = db.toggleFavorite(req.tgUser.id, Number(req.body.mediaId));
  res.json({ ok: true, liked });
});

app.post('/api/send-selected', async (req, res) => {
  if (!req.tgUser) return res.status(401).json({ error: 'auth_required' });
  const userId = req.tgUser.id;
  const ids = Array.isArray(req.body.mediaIds) ? req.body.mediaIds.map(Number) : [];
  let sent = 0;
  for (const id of ids) {
    if (!db.isUnlocked(userId, id)) continue;
    const media = db.getMediaById(id);
    if (!media) continue;
    await deliverMedia(userId, media);
    sent++;
  }
  res.json({ ok: true, sent, total: ids.length });
});

app.post('/api/promo', (req, res) => {
  if (!req.tgUser) return res.status(401).json({ error: 'auth_required' });
  const result = db.redeemPromo(String(req.body.code || ''), req.tgUser.id);
  res.json(result);
});

app.get('/api/profile', (req, res) => {
  if (!req.tgUser) return res.status(401).json({ error: 'auth_required' });
  const u = db.getUser(req.tgUser.id);
  res.json({
    tokens: u.tokens,
    rank: u.rank,
    unlocks: db.countUnlocksByUser(u.telegram_id),
    referralLink: `https://t.me/${BOT_USERNAME}?start=ref_${u.telegram_id}`,
  });
});

app.get('/api/file/:fileId', async (req, res) => {
  try {
    const file = await bot.api.getFile(req.params.fileId);
    res.redirect(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`);
  } catch (err) { res.status(404).send('Файл не найден'); }
});

async function boot() {
  const me = await bot.api.getMe();
  BOT_USERNAME = me.username;
  app.listen(PORT, () => console.log(`🌐 Сервер: http://localhost:${PORT}`));
  bot.start();
  console.log(`🤖 Бот @${BOT_USERNAME} запущен`);
}
boot();
