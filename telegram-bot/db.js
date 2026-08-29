// db.js — SQLite слой (better-sqlite3)
const path = require('path');
const Database = require('better-sqlite3');

const db = new Database(path.join(__dirname, 'database.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    parent_id INTEGER,
    FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    thumb_file_id TEXT,
    type TEXT NOT NULL,
    caption TEXT,
    tags TEXT,
    uploader_id INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS users (
    telegram_id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    tokens INTEGER NOT NULL DEFAULT 10,
    rank TEXT NOT NULL DEFAULT 'user',
    referred_by INTEGER,
    last_bonus_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS unlocks (
    user_id INTEGER NOT NULL,
    media_id INTEGER NOT NULL,
    unlocked_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, media_id)
  );

  CREATE TABLE IF NOT EXISTS favorites (
    user_id INTEGER NOT NULL,
    media_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, media_id)
  );

  CREATE TABLE IF NOT EXISTS pending_uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uploader_id INTEGER NOT NULL,
    file_id TEXT NOT NULL,
    type TEXT NOT NULL,
    caption TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    category_id INTEGER,
    reward INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    reviewed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS promo_codes (
    code TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL,
    max_uses INTEGER NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT
  );

  CREATE TABLE IF NOT EXISTS promo_redemptions (
    code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    redeemed_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (code, user_id)
  );

  CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    stars INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_id);
  CREATE INDEX IF NOT EXISTS idx_media_category ON media(category_id);
  CREATE INDEX IF NOT EXISTS idx_unlocks_user ON unlocks(user_id);
  CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id);
  CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_uploads(status);
`);

// Миграция со старой схемы media (CHECK-constraint / без новых колонок)
(function migrate() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='media'").get();
  const cols = db.prepare('PRAGMA table_info(media)').all().map((c) => c.name);
  const needsRebuild = row && /CHECK\s*\(\s*type\s+IN/i.test(row.sql);
  if (needsRebuild) {
    db.exec(`
      ALTER TABLE media RENAME TO media_old_migration;
      CREATE TABLE media (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category_id INTEGER NOT NULL,
        file_id TEXT NOT NULL,
        thumb_file_id TEXT,
        type TEXT NOT NULL,
        caption TEXT,
        tags TEXT,
        uploader_id INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
      );
      INSERT INTO media (id, category_id, file_id, type, caption, created_at)
        SELECT id, category_id, file_id, type, caption, created_at FROM media_old_migration;
      DROP TABLE media_old_migration;
    `);
  } else {
    if (!cols.includes('thumb_file_id')) db.exec('ALTER TABLE media ADD COLUMN thumb_file_id TEXT');
    if (!cols.includes('tags')) db.exec('ALTER TABLE media ADD COLUMN tags TEXT');
    if (!cols.includes('uploader_id')) db.exec('ALTER TABLE media ADD COLUMN uploader_id INTEGER');
  }
})();

const ALLOWED_TYPES = ['photo', 'video', 'document', 'link'];
const UNLOCK_COST = 1;

function mediaCode(id) {
  return 'B' + id.toString(36).toUpperCase();
}
function codeToId(code) {
  const m = /^B([0-9A-Z]+)$/i.exec(code.trim());
  if (!m) return null;
  const id = parseInt(m[1], 36);
  return Number.isFinite(id) ? id : null;
}

const s = {
  getTopCategories: db.prepare('SELECT * FROM categories WHERE parent_id IS NULL ORDER BY name COLLATE NOCASE'),
  getSubcategories: db.prepare('SELECT * FROM categories WHERE parent_id = ? ORDER BY name COLLATE NOCASE'),
  getCategoryById: db.prepare('SELECT * FROM categories WHERE id = ?'),
  findCatByNameParent: db.prepare(
    'SELECT * FROM categories WHERE name = ? AND ((parent_id IS NULL AND ? IS NULL) OR parent_id = ?)'
  ),
  insertCategory: db.prepare('INSERT INTO categories (name, parent_id) VALUES (?, ?)'),
  deleteCategory: db.prepare('DELETE FROM categories WHERE id = ?'),

  insertMedia: db.prepare(
    'INSERT INTO media (category_id, file_id, thumb_file_id, type, caption, tags, uploader_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ),
  getMediaById: db.prepare('SELECT * FROM media WHERE id = ?'),
  getMediaByCategory: db.prepare('SELECT * FROM media WHERE category_id = ? ORDER BY created_at DESC'),
  deleteMedia: db.prepare('DELETE FROM media WHERE id = ?'),
  countMediaByCategory: db.prepare('SELECT COUNT(*) c FROM media WHERE category_id = ?'),
  allMedia: db.prepare('SELECT * FROM media ORDER BY created_at DESC'),

  getUser: db.prepare('SELECT * FROM users WHERE telegram_id = ?'),
  insertUser: db.prepare(
    'INSERT INTO users (telegram_id, username, first_name, referred_by) VALUES (?, ?, ?, ?)'
  ),
  touchUser: db.prepare('UPDATE users SET username = ?, first_name = ? WHERE telegram_id = ?'),
  addTokens: db.prepare('UPDATE users SET tokens = tokens + ? WHERE telegram_id = ?'),
  spendTokenStmt: db.prepare('UPDATE users SET tokens = tokens - ? WHERE telegram_id = ? AND tokens >= ?'),
  setRank: db.prepare('UPDATE users SET rank = ? WHERE telegram_id = ?'),
  setLastBonus: db.prepare('UPDATE users SET last_bonus_at = ? WHERE telegram_id = ?'),

  isUnlocked: db.prepare('SELECT 1 FROM unlocks WHERE user_id = ? AND media_id = ?'),
  insertUnlock: db.prepare('INSERT OR IGNORE INTO unlocks (user_id, media_id) VALUES (?, ?)'),
  unlockedIds: db.prepare('SELECT media_id FROM unlocks WHERE user_id = ?'),
  countUnlocksByUser: db.prepare('SELECT COUNT(*) c FROM unlocks WHERE user_id = ?'),

  isFavorite: db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND media_id = ?'),
  addFavorite: db.prepare('INSERT OR IGNORE INTO favorites (user_id, media_id) VALUES (?, ?)'),
  removeFavorite: db.prepare('DELETE FROM favorites WHERE user_id = ? AND media_id = ?'),
  favoriteIds: db.prepare('SELECT media_id FROM favorites WHERE user_id = ?'),

  insertPending: db.prepare(
    'INSERT INTO pending_uploads (uploader_id, file_id, type, caption) VALUES (?, ?, ?, ?)'
  ),
  getPending: db.prepare('SELECT * FROM pending_uploads WHERE id = ?'),
  setPendingStatus: db.prepare(
    "UPDATE pending_uploads SET status = ?, category_id = ?, reward = ?, reviewed_at = datetime('now') WHERE id = ?"
  ),
  countTodayUploads: db.prepare(
    "SELECT COUNT(*) c FROM pending_uploads WHERE uploader_id = ? AND created_at >= datetime('now', '-1 day')"
  ),

  getPromo: db.prepare('SELECT * FROM promo_codes WHERE code = ?'),
  insertPromo: db.prepare('INSERT INTO promo_codes (code, tokens, max_uses, expires_at) VALUES (?, ?, ?, ?)'),
  bumpPromoUse: db.prepare('UPDATE promo_codes SET used_count = used_count + 1 WHERE code = ?'),
  hasRedeemed: db.prepare('SELECT 1 FROM promo_redemptions WHERE code = ? AND user_id = ?'),
  insertRedemption: db.prepare('INSERT INTO promo_redemptions (code, user_id) VALUES (?, ?)'),

  insertPurchase: db.prepare(
    'INSERT INTO purchases (user_id, type, description, stars) VALUES (?, ?, ?, ?)'
  ),
};

function serializeMedia(m) {
  return {
    id: m.id,
    type: m.type,
    caption: m.caption,
    tags: m.tags,
    code: mediaCode(m.id),
    file_id: m.file_id,
    thumb_file_id: m.thumb_file_id,
  };
}

module.exports = {
  db,
  ALLOWED_TYPES,
  UNLOCK_COST,
  mediaCode,
  codeToId,

  // categories
  getTopCategories: () => s.getTopCategories.all(),
  getSubcategories: (id) => s.getSubcategories.all(id),
  getCategoryById: (id) => s.getCategoryById.get(id),
  createCategory(name, parentId = null) {
    const trimmed = name.trim();
    const existing = s.findCatByNameParent.get(trimmed, parentId, parentId);
    if (existing) return existing;
    const info = s.insertCategory.run(trimmed, parentId);
    return s.getCategoryById.get(info.lastInsertRowid);
  },
  deleteCategory: (id) => s.deleteCategory.run(id),

  // media
  addMedia(categoryId, fileId, type, caption = null, thumbFileId = null, tags = null, uploaderId = null) {
    if (!ALLOWED_TYPES.includes(type)) throw new Error('bad type');
    const info = s.insertMedia.run(categoryId, fileId, thumbFileId, type, caption, tags, uploaderId);
    return s.getMediaById.get(info.lastInsertRowid);
  },
  getMediaById: (id) => s.getMediaById.get(id),
  getMediaByCategory: (id) => s.getMediaByCategory.all(id),
  deleteMedia: (id) => s.deleteMedia.run(id),
  countMediaByCategory: (id) => s.countMediaByCategory.get(id).c,
  serializeMedia,

  getFullTree(userId) {
    const unlockedSet = userId ? new Set(s.unlockedIds.all(userId).map((r) => r.media_id)) : new Set();
    const favSet = userId ? new Set(s.favoriteIds.all(userId).map((r) => r.media_id)) : new Set();
    const dress = (m) => ({
      ...serializeMedia(m),
      unlocked: unlockedSet.has(m.id),
      liked: favSet.has(m.id),
    });
    const top = s.getTopCategories.all();
    return top.map((cat) => ({
      id: cat.id,
      name: cat.name,
      media: s.getMediaByCategory.all(cat.id).map(dress),
      subcategories: s.getSubcategories.all(cat.id).map((sub) => ({
        id: sub.id,
        name: sub.name,
        media: s.getMediaByCategory.all(sub.id).map(dress),
      })),
    }));
  },

  searchMedia(query, userId) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const byCode = codeToId(query);
    const unlockedSet = userId ? new Set(s.unlockedIds.all(userId).map((r) => r.media_id)) : new Set();
    const favSet = userId ? new Set(s.favoriteIds.all(userId).map((r) => r.media_id)) : new Set();
    const all = s.allMedia.all();
    const results = all.filter((m) => {
      if (byCode && m.id === byCode) return true;
      if ((m.caption || '').toLowerCase().includes(q)) return true;
      if ((m.tags || '').toLowerCase().includes(q)) return true;
      return false;
    });
    return results.slice(0, 60).map((m) => ({
      ...serializeMedia(m),
      unlocked: unlockedSet.has(m.id),
      liked: favSet.has(m.id),
      category_id: m.category_id,
    }));
  },

  // users
  getOrCreateUser(telegramId, username, firstName, referredBy = null) {
    let user = s.getUser.get(telegramId);
    if (!user) {
      s.insertUser.run(telegramId, username || null, firstName || null, referredBy);
      user = s.getUser.get(telegramId);
    } else {
      s.touchUser.run(username || null, firstName || null, telegramId);
      user = s.getUser.get(telegramId);
    }
    return user;
  },
  getUser: (id) => s.getUser.get(id),
  addTokens: (id, amount) => s.addTokens.run(amount, id),
  spendToken(id, amount = UNLOCK_COST) {
    const info = s.spendTokenStmt.run(amount, id, amount);
    return info.changes > 0;
  },
  setRank: (id, rank) => s.setRank.run(rank, id),
  claimBonus(id, amount, cooldownHours) {
    const user = s.getUser.get(id);
    if (!user) return { ok: false, reason: 'no_user' };
    if (user.last_bonus_at) {
      const last = new Date(user.last_bonus_at + 'Z').getTime();
      const diffH = (Date.now() - last) / 3600000;
      if (diffH < cooldownHours) {
        return { ok: false, reason: 'cooldown', hoursLeft: Math.ceil(cooldownHours - diffH) };
      }
    }
    s.addTokens.run(amount, id);
    s.setLastBonus.run(new Date().toISOString().slice(0, 19).replace('T', ' '), id);
    return { ok: true, amount };
  },

  // unlocks
  isUnlocked: (userId, mediaId) => !!s.isUnlocked.get(userId, mediaId),
  unlock: (userId, mediaId) => s.insertUnlock.run(userId, mediaId),
  countUnlocksByUser: (userId) => s.countUnlocksByUser.get(userId).c,

  // favorites
  toggleFavorite(userId, mediaId) {
    const existing = s.isFavorite.get(userId, mediaId);
    if (existing) {
      s.removeFavorite.run(userId, mediaId);
      return false;
    }
    s.addFavorite.run(userId, mediaId);
    return true;
  },

  // pending uploads (user moderation queue)
  createPendingUpload(uploaderId, fileId, type, caption) {
    const info = s.insertPending.run(uploaderId, fileId, type, caption);
    return s.getPending.get(info.lastInsertRowid);
  },
  getPending: (id) => s.getPending.get(id),
  setPendingStatus: (id, status, categoryId, reward) => s.setPendingStatus.run(status, categoryId, reward, id),
  countTodayUploads: (userId) => s.countTodayUploads.get(userId).c,

  // promo codes
  createPromo(code, tokens, maxUses, expiresAt) {
    s.insertPromo.run(code.toUpperCase(), tokens, maxUses, expiresAt);
  },
  redeemPromo(code, userId) {
    const promo = s.getPromo.get(code.toUpperCase());
    if (!promo) return { ok: false, reason: 'not_found' };
    if (promo.expires_at && new Date(promo.expires_at) < new Date()) return { ok: false, reason: 'expired' };
    if (promo.used_count >= promo.max_uses) return { ok: false, reason: 'exhausted' };
    if (s.hasRedeemed.get(promo.code, userId)) return { ok: false, reason: 'already_used' };
    s.insertRedemption.run(promo.code, userId);
    s.bumpPromoUse.run(promo.code);
    s.addTokens.run(promo.tokens, userId);
    return { ok: true, tokens: promo.tokens };
  },

  // purchases / stats
  addPurchase: (userId, type, description, stars) => s.insertPurchase.run(userId, type, description, stars),
  getStats() {
    const usersCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
    const tokensTotal = db.prepare('SELECT COALESCE(SUM(tokens),0) c FROM users').get().c;
    const unlocksTotal = db.prepare('SELECT COUNT(*) c FROM unlocks').get().c;
    const starsTotal = db.prepare('SELECT COALESCE(SUM(stars),0) c FROM purchases').get().c;
    const topCategories = db
      .prepare(
        `SELECT c.name, COUNT(u.media_id) cnt FROM unlocks u
         JOIN media m ON m.id = u.media_id
         JOIN categories c ON c.id = m.category_id
         GROUP BY c.id ORDER BY cnt DESC LIMIT 5`
      )
      .all();
    return { usersCount, tokensTotal, unlocksTotal, starsTotal, topCategories };
  },
  getTopSpenders(limit = 10) {
    return db
      .prepare(
        `SELECT u.telegram_id, u.username, u.first_name, COUNT(x.media_id) cnt
         FROM unlocks x JOIN users u ON u.telegram_id = x.user_id
         GROUP BY u.telegram_id ORDER BY cnt DESC LIMIT ?`
      )
      .all(limit);
  },
  getTopUploaders(limit = 10) {
    return db
      .prepare(
        `SELECT uploader_id, COUNT(*) cnt FROM media WHERE uploader_id IS NOT NULL
         GROUP BY uploader_id ORDER BY cnt DESC LIMIT ?`
      )
      .all(limit);
  },
};
