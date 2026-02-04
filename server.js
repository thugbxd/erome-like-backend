const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const https = require('https');

// =====================
// Bunny Storage Upload (optional)
// =====================
// Configure with env vars:
// - BUNNY_STORAGE_ZONE: your Storage Zone name (e.g. "mystorage")
// - BUNNY_STORAGE_KEY: API AccessKey for Storage Zone
// - BUNNY_STORAGE_ENDPOINT: storage endpoint host (default: "storage.bunnycdn.com")
//   (some regions use e.g. "ny.storage.bunnycdn.com", see Storage Zone "FTP & API Access")
// - BUNNY_PUBLIC_BASE: public base URL for delivery (recommended Pull Zone / CDN),
//   e.g. "https://mypullzone.b-cdn.net" (no trailing slash)
//
// When configured, uploaded videos/albums will be pushed to Bunny and the DB will store public URLs.
// If not configured, uploads stay local in /uploads.
function getBunnyCfg() {
  const zone = String(process.env.BUNNY_STORAGE_ZONE || '').trim();
  const key = String(process.env.BUNNY_STORAGE_KEY || '').trim();
  if (!zone || !key) return null;
  const endpoint = String(process.env.BUNNY_STORAGE_ENDPOINT || 'storage.bunnycdn.com').trim();
  const publicBase = String(process.env.BUNNY_PUBLIC_BASE || '').trim().replace(/\/$/, '');
  return { zone, key, endpoint, publicBase };
}

function bunnyPutFile({ cfg, remotePath, localFilePath, contentType }) {
  return new Promise((resolve, reject) => {
    const stat = fs.statSync(localFilePath);
    const bodyStream = fs.createReadStream(localFilePath);

    // Bunny Storage Upload File API:
    // PUT /{storageZoneName}/{path}/{fileName}  (body is raw bytes)
    // Docs: https://docs.bunny.net/api-reference/storage/manage-files/upload-file
    const urlPath = `/${encodeURIComponent(cfg.zone)}/${remotePath.replace(/^\/+/, '')}`; // already includes filename
    const opts = {
      method: 'PUT',
      hostname: cfg.endpoint,
      path: urlPath,
      headers: {
        'AccessKey': cfg.key,
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Length': stat.size
      }
    };

    const req = https.request(opts, (res) => {
      let data = '';
      res.on('data', (d) => data += d);
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) return resolve(true);
        reject(new Error(`Bunny upload failed (${res.statusCode}): ${data || 'no body'}`));
      });
    });

    req.on('error', reject);
    bodyStream.on('error', reject);
    bodyStream.pipe(req);
  });
}

function bunnyPublicUrl(cfg, remotePath) {
  if (cfg.publicBase) return cfg.publicBase + '/' + remotePath.replace(/^\/+/, '');
  // Fallback: if user didn't set a Pull Zone, we still return empty and rely on local URLs.
  return '';
}
// NOTE: Captcha foi removido para a etapa "auth simples".

const app = express();
const PORT = 3000;

// =====================
// Admin Panel Login (separado do sistema de usuários)
// =====================
// Você pode sobrescrever via variáveis de ambiente em produção.
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'thugbxd';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'bxdfogo8635';


// =====================
// Paths
// =====================
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const AVATAR_DIR = path.join(UPLOAD_DIR, 'avatars');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR);


// =====================
// Compat/Migration (older zips)
// =====================
// If a legacy db.json exists at project root, prefer it when data/db.json is missing
// or when data/db.json looks empty (common after upgrades).
const LEGACY_DB = path.join(__dirname, 'db.json');
if (fs.existsSync(LEGACY_DB)) {
  try {
    const legacy = JSON.parse(fs.readFileSync(LEGACY_DB, 'utf-8'));
    const hasLegacyData = (legacy && (Array.isArray(legacy.videos) && legacy.videos.length) || (Array.isArray(legacy.users) && legacy.users.length));

    if (!fs.existsSync(DB_PATH)) {
      if (hasLegacyData) fs.copyFileSync(LEGACY_DB, DB_PATH);
    } else {
      const current = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
      const hasCurrentData = (current && (Array.isArray(current.videos) && current.videos.length) || (Array.isArray(current.users) && current.users.length));
      if (hasLegacyData && !hasCurrentData) {
        fs.copyFileSync(LEGACY_DB, DB_PATH);
      }
    }
  } catch(e) {}
}

// If there are legacy media files at project root, move them into /uploads
try {
  const rootFiles = fs.readdirSync(__dirname);
  for (const f of rootFiles) {
    if (f.toLowerCase().endsWith('.mp4')) {
      const from = path.join(__dirname, f);
      const to = path.join(UPLOAD_DIR, f);
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.renameSync(from, to);
      }
    }
  }
} catch(e) {}

// If there's a legacy /avatars folder, move its files into /uploads/avatars
const LEGACY_AVATARS = path.join(__dirname, 'avatars');
if (fs.existsSync(LEGACY_AVATARS)) {
  try {
    const avs = fs.readdirSync(LEGACY_AVATARS);
    for (const f of avs) {
      const from = path.join(LEGACY_AVATARS, f);
      const to = path.join(AVATAR_DIR, f);
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.renameSync(from, to);
      }
    }
  } catch(e) {}
}

// =====================
// Helpers DB
// =====================
function loadDB() {
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, JSON.stringify({ users: [], sessions: {}, adminSessions: {}, videos: [], albums: [], follows: [], reports: [], bans: [], adminAudit: [] }, null, 2));
  }
  const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));

  // Cleanup expired sessions (MVP)
  const now = Date.now();
  if (!db.sessions || Array.isArray(db.sessions)) db.sessions = {};
  if (!Array.isArray(db.follows)) db.follows = [];
  if (!Array.isArray(db.videos)) db.videos = [];
  if (!Array.isArray(db.albums)) db.albums = [];
  if (!Array.isArray(db.reports)) db.reports = [];
  if (!Array.isArray(db.bans)) db.bans = [];

  for (const [sid, sess] of Object.entries(db.sessions)) {
    if (!sess || !sess.exp || sess.exp < now) delete db.sessions[sid];
  }

  // Admin sessions (separado)
  if (!db.adminSessions || Array.isArray(db.adminSessions)) db.adminSessions = {};
  for (const [asid, sess] of Object.entries(db.adminSessions)) {
    if (!sess || !sess.exp || sess.exp < now) delete db.adminSessions[asid];
  }
  if (!Array.isArray(db.adminAudit)) db.adminAudit = [];
  if (!db.videos) db.videos = [];
  if (!db.users) db.users = [];

  // Normalize users (settings/preferences)
  for (const u of db.users) {
    if (!u) continue;
    if (typeof u.bio !== 'string') u.bio = '';
    if (!u.options || typeof u.options !== 'object') u.options = {};
    if (typeof u.options.disableComments !== 'boolean') u.options.disableComments = false;
    if (typeof u.options.disableDownload !== 'boolean') u.options.disableDownload = false;
    if (typeof u.options.blockChatRequests !== 'boolean') u.options.blockChatRequests = false;
    if (typeof u.isAdmin !== 'boolean') u.isAdmin = false;
    if (typeof u.isBanned !== 'boolean') u.isBanned = false;
    if (typeof u.isShadowBanned !== 'boolean') u.isShadowBanned = false;
    if (typeof u.canUpload !== 'boolean') u.canUpload = true;
    if (!Array.isArray(u.blockedUserIds)) u.blockedUserIds = [];
    if (typeof u.fid !== 'string') u.fid = '';
  }

  // Normalize videos (backward-compatible)
  const now2 = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  for (const v of db.videos) {
    if (!v) continue;
    if (typeof v.views !== 'number') v.views = 0; // total views
    if (!Array.isArray(v.views24h)) v.views24h = []; // [{ viewerId, ts }]
    // purge old 24h entries
    v.views24h = v.views24h.filter(e => e && e.ts && (now2 - e.ts) <= dayMs);
    if (!Array.isArray(v.likes)) v.likes = []; // userIds
    if (!Array.isArray(v.comments)) v.comments = [];
    if (typeof v.isHidden !== 'boolean') v.isHidden = false;
    if (!v.hiddenReason) v.hiddenReason = '';
    if (!v.hiddenBy) v.hiddenBy = '';
    if (!v.hiddenAt) v.hiddenAt = 0; // {id,userId,username,text,createdAt}
  }

  // Normalize albums (draft/private/cover/order)
  for (const a of db.albums) {
    if (!a) continue;
    if (typeof a.views !== 'number') a.views = 0;
    if (!Array.isArray(a.views24h)) a.views24h = [];
    // purge old 24h entries
    const nowA = Date.now();
    const dayMsA = 24 * 60 * 60 * 1000;
    a.views24h = a.views24h.filter(e => e && e.ts && (nowA - e.ts) <= dayMsA);
    if (!Array.isArray(a.likes)) a.likes = [];
    if (!Array.isArray(a.favorites)) a.favorites = [];
    if (!Array.isArray(a.comments)) a.comments = [];
    if (!Array.isArray(a.tags)) a.tags = [];
    if (typeof a.isPrivate !== 'boolean') a.isPrivate = false;
    // Visibility: public | unlisted | private (migrates from isPrivate)
    if (!a.visibility) a.visibility = a.isPrivate ? 'private' : 'public';
    if (!['public','unlisted','private'].includes(a.visibility)) a.visibility = 'public';
    if (typeof a.isDraft !== 'boolean') a.isDraft = false;
    if (typeof a.isHidden !== 'boolean') a.isHidden = false;
    if (!a.hiddenReason) a.hiddenReason = '';
    if (!a.hiddenBy) a.hiddenBy = '';
    if (!a.hiddenAt) a.hiddenAt = 0;
    if (!Array.isArray(a.items)) a.items = [];
    // Ensure positions are contiguous
    a.items.sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
    a.items.forEach((it, idx) => {
      if (!it) return;
      if (typeof it.position !== 'number') it.position = idx;
    });
    // Ensure coverItemId is valid
    if (a.coverItemId && !a.items.some(it => it && it.id === a.coverItemId)) {
      a.coverItemId = a.items[0] ? a.items[0].id : undefined;
    }
    if (!a.coverItemId && a.items[0]) a.coverItemId = a.items[0].id;
  }
  return db;
}

function saveDB(db) {
  // Ensure data dir exists
  try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}

  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
    return;
  } catch (e) {
    // Fallback: try legacy db.json at project root
    try {
      fs.writeFileSync(LEGACY_DB, JSON.stringify(db, null, 2));
      return;
    } catch (e2) {
      // Re-throw original for error handler to surface
      throw e;
    }
  }
}

// =====================
// Auth helpers
// =====================
function newId() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
}

function verifyPassword(password, user) {
  try {
    if (!user || !user.salt) return false;

    // Suporta dois formatos de usuário:
    // 1) { salt, hash } (hex)
    // 2) { salt, pw: { iters, keylen, digest, hash } } (hex)
    const iters = user.pw?.iters || 120000;
    const keylen = user.pw?.keylen || 32;
    const digest = user.pw?.digest || 'sha256';

    const expected = user.hash || user.pw?.hash;
    if (!expected) return false;

    const computed = crypto.pbkdf2Sync(String(password || ''), user.salt, iters, keylen, digest).toString('hex');

    // timingSafeEqual throws if buffers differ in length
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(computed, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function parseCookies(req) {
  const list = {};
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return list;

  cookieHeader.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const key = parts.shift().trim();
    const val = parts.join('=');
    try {
      list[key] = decodeURIComponent(val);
    } catch {
      list[key] = val;
    }
  });
  return list;
}

function setSidCookie(res, sid, maxAgeSeconds = 60 * 60 * 24 * 7) {
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `sid=${sid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isProd) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSidCookie(res) {
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

// Viewer id cookie for unique view counting (works for logged-in and anonymous)
function getViewerId(req) {
  const cookies = parseCookies(req);
  return cookies.vid || null;
}

function setViewerCookie(res, vid) {
  // Not HttpOnly so front-end can read if needed later, but fine either way.
  // We'll keep HttpOnly to reduce JS tampering.
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `vid=${vid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${60 * 60 * 24 * 365}` // 1 year
  ];
  if (isProd) attrs.push('Secure');

  // If another Set-Cookie already exists, append
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', attrs.join('; '));
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, attrs.join('; ')]);
  } else {
    res.setHeader('Set-Cookie', [existing, attrs.join('; ')]);
  }
}

function getAuthContext(req) {
  const cookies = parseCookies(req);
  const sid = cookies.sid;
  if (!sid) return null;

  const db = loadDB();
  const sess = db.sessions[sid];
  if (!sess) return null;

  const user = (db.users || []).find(u => u && u.id === sess.userId);
  if (!user) return null;

  return { sid, user, db };
}

function getOptionalAuth(req) {
  try { return getAuthContext(req); } catch { return null; }
}

// =====================
// Admin auth (painel)
// =====================
function getAdminContext(req) {
  const cookies = parseCookies(req);
  const asid = cookies.asid;
  if (!asid) return null;
  const db = loadDB();
  const sess = db.adminSessions && db.adminSessions[asid];
  if (!sess || !sess.exp || sess.exp < Date.now()) return null;
  return { asid };
}

function requireAdminOnly(req, res, next) {
  const ctx = getAdminContext(req);
  if (!ctx) return res.status(401).json({ error: 'Admin não autenticado.' });
  req.admin = ctx;
  next();
}

function requireAdminAccess(req, res, next) {
  // aceita admin-session OU usuário logado com isAdmin
  const adminCtx = getAdminContext(req);
  if (adminCtx) {
    // No modo "admin-session" não existe usuário logado, mas vários endpoints
    // do painel dependem de req.auth.db. Garantimos um ctx compatível.
    const db = loadDB();
    req.admin = adminCtx;
    req.auth = { db, user: null, sid: null, adminSession: true };
    return next();
  }
  const userCtx = getOptionalAuth(req);
  if (userCtx && userCtx.user && userCtx.user.isAdmin) { req.auth = userCtx; return next(); }
  return res.status(401).json({ error: 'Sem acesso ao painel.' });
}

function adminAudit(db, action, meta) {
  try {
    db.adminAudit = Array.isArray(db.adminAudit) ? db.adminAudit : [];
    db.adminAudit.push({ id: newId(), action, meta: meta || {}, at: Date.now() });
    // keep last 500
    if (db.adminAudit.length > 500) db.adminAudit = db.adminAudit.slice(db.adminAudit.length - 500);
  } catch(e) {}
}


function requireAuth(req, res, next) {
  const ctx = getAuthContext(req);
  if (!ctx) return res.status(401).json({ error: 'Not logged in' });
  if (ctx.user && ctx.user.isBanned) return res.status(403).json({ error: 'Conta banida.' });
  req.auth = ctx;
  next();
}


function requireAdmin(req, res, next) {
  const ctx = getAuthContext(req);
  if (!ctx) return res.status(401).json({ error: 'Not logged in' });
  if (ctx.user && ctx.user.isBanned) return res.status(403).json({ error: 'Conta banida.' });
  if (!ctx.user || !ctx.user.isAdmin) return res.status(403).json({ error: 'Acesso restrito.' });
  req.auth = ctx;
  next();
}


// =====================
// Visibility helpers (shadowban + block)
// =====================
function getUserById(db, id) {
  return (db.users || []).find(u => u && u.id === id) || null;
}

function canSeeUser(viewer, target) {
  if (!target) return false;
  if (target.isBanned) return false;
  if (target.isShadowBanned) {
    // only self or admin can see
    if (!viewer) return false;
    if (viewer.id === target.id) return true;
    if (viewer.isAdmin) return true;
    return false;
  }
  return true;
}

function isBlockedBetween(db, viewerId, otherId) {
  if (!viewerId || !otherId) return false;
  const me = getUserById(db, viewerId);
  const other = getUserById(db, otherId);
  if (!me || !other) return false;
  const a = Array.isArray(me.blockedUserIds) ? me.blockedUserIds : [];
  const b = Array.isArray(other.blockedUserIds) ? other.blockedUserIds : [];
  return a.includes(otherId) || b.includes(viewerId);
}

function filterContentByVisibility(db, items, viewer) {
  const viewerId = viewer ? viewer.id : null;
  return (items || []).filter(item => {
    const authorId = item.userId;
    const author = getUserById(db, authorId);
    if (!canSeeUser(viewer, author)) return false;
    if (viewerId && isBlockedBetween(db, viewerId, authorId)) return false;
    // Hidden content: only author or admin can see
    if (item && item.isHidden) {
      if (!(viewer && (viewer.isAdmin || viewer.id === authorId))) return false;
    }
    return true;
  });
}

// =====================
// Rate limit + anti-spam (MVP)
// =====================
// Em produção, o ideal é usar Redis (rate-limiter-flexible) e regras por edge/CDN.
// Aqui fazemos um limiter simples em memória para evitar spam e travamentos.

const RL = {
  buckets: new Map(),
  // short-lived cooldowns (per user/ip)
  cooldown: new Map(),
  // dedupe actions (comments/reports)
  dedupe: new Map(),
  // progressive penalties
  strikes: new Map(),
};

function getClientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf && typeof xf === 'string') return xf.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function nowMs() { return Date.now(); }

function rateLimit({ name, windowMs, max, keyFn, blockMs = 0 }) {
  return (req, res, next) => {
    const key = `${name}:${(keyFn ? keyFn(req) : getClientIp(req))}`;
    const t = nowMs();

    let b = RL.buckets.get(key);
    if (!b) {
      b = { start: t, count: 0, blockedUntil: 0 };
      RL.buckets.set(key, b);
    }

    // still blocked
    if (b.blockedUntil && b.blockedUntil > t) {
      const retryAfter = Math.ceil((b.blockedUntil - t) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Muitas requisições. Tente novamente em instantes.' });
    }

    // reset window
    if ((t - b.start) > windowMs) {
      b.start = t;
      b.count = 0;
      b.blockedUntil = 0;
    }

    b.count += 1;
    if (b.count > max) {
      // Progressive penalty: repeated violations increase block time.
      const sKey = `${name}:strike:${(keyFn ? keyFn(req) : getClientIp(req))}`;
      const prev = RL.strikes.get(sKey) || { n: 0, last: 0 };
      const resetAfter = 30 * 60 * 1000; // 30 min
      const n = (t - prev.last) > resetAfter ? 1 : (prev.n + 1);
      RL.strikes.set(sKey, { n, last: t });

      const base = blockMs || Math.min(windowMs, 60 * 1000);
      const mult = Math.min(8, Math.pow(2, Math.max(0, n - 1))); // 1x,2x,4x,8x
      b.blockedUntil = t + (base * mult);
      const retryAfter = Math.ceil((b.blockedUntil - t) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Você está rápido demais. Aguarde um pouco e tente novamente.' });
    }

    next();
  };
}

function cooldown({ name, ms, keyFn }) {
  // Cooldown com penalidade progressiva: se a mesma ação é repetida rápido demais,
  // o tempo de espera cresce (1x,2x,4x,8x) por um período.
  return (req, res, next) => {
    const baseKey = (keyFn ? keyFn(req) : getClientIp(req));
    const key = `${name}:${baseKey}`;
    const t = nowMs();
    const until = RL.cooldown.get(key) || 0;

    if (until > t) {
      // Progressive penalty for cooldown hammering
      const sKey = `${name}:cdstrike:${baseKey}`;
      const prev = RL.strikes.get(sKey) || { n: 0, last: 0 };
      const resetAfter = 10 * 60 * 1000; // 10 min
      const n = (t - prev.last) > resetAfter ? 1 : (prev.n + 1);
      RL.strikes.set(sKey, { n, last: t });

      const mult = Math.min(8, Math.pow(2, Math.max(0, n - 1))); // 1x,2x,4x,8x
      const newUntil = t + (ms * mult);
      // extend cooldown to discourage repeated hits
      RL.cooldown.set(key, Math.max(until, newUntil));

      const retryAfter = Math.ceil((RL.cooldown.get(key) - t) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Aguarde um momento antes de repetir esta ação.' });
    }

    RL.cooldown.set(key, t + ms);
    next();
  };
}

function dedupe({ name, ttlMs, keyFn }) {
  // evita enviar exatamente a mesma ação em sequência (ex.: mesmo comentário / mesma denúncia)
  return (req, res, next) => {
    const t = nowMs();
    const key = `${name}:${keyFn(req)}`;
    const prev = RL.dedupe.get(key);
    if (prev && (t - prev) < ttlMs) {
      return res.status(429).json({ error: 'Ação duplicada detectada. Aguarde e tente novamente.' });
    }
    RL.dedupe.set(key, t);
    next();
  };
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    avatar: user.avatar,
    email: user.email,
    isAdmin: !!user.isAdmin,
    bio: user.bio || '',
    options: user.options || {
      disableComments: false,
      disableDownload: false,
      blockChatRequests: false,
    },
  };
}

function shapeAlbumForClient(album, db) {
  const author = (db.users || []).find(u => u && u.id === album.userId) || null;
  const authorAvatar = (author && author.avatar) ? author.avatar : '/images/default-avatar.png';
  const authorOptions = (author && author.options) ? author.options : {
    disableComments: false,
    disableDownload: false,
    blockChatRequests: false,
  };

  const items = Array.isArray(album.items) ? album.items : [];
  const photosCount = items.filter(it => it.type === 'photo').length;
  const videosCount = items.filter(it => it.type === 'video').length;

  const cover = (album.coverItemId ? items.find(it => it.id === album.coverItemId) : null) || items[0] || null;
  const coverUrl = cover ? (cover.url || ('/uploads/' + cover.filename)) : '';
  const coverType = cover ? cover.type : 'video';

  return {
    id: album.id,
    kind: 'album',
    userId: album.userId,
    username: album.username,
    title: album.title,
    description: album.description || '',
    tags: Array.isArray(album.tags) ? album.tags : [],
    isDraft: !!album.isDraft,
    visibility: album.visibility || (album.isPrivate ? 'private' : 'public'),
    isPrivate: !!album.isPrivate,
    createdAt: album.createdAt,
    authorAvatar,
    authorOptions,
    views: album.views || 0,
    likes: Array.isArray(album.likes) ? album.likes.length : 0,
    favorites: Array.isArray(album.favorites) ? album.favorites.length : 0,
    comments: Array.isArray(album.comments) ? album.comments.length : 0,
    photosCount,
    videosCount,
    coverType,
    coverUrl,
    items: items.map(it => ({
      id: it.id,
      type: it.type,
      url: it.url || ('/uploads/' + it.filename),
      filename: it.filename,
      mimetype: it.mimetype,
      size: it.size,
      position: it.position
    }))
  };
}


// =====================
// Helpers: treat "single-video albums" as video posts (Erome-style)
// =====================
function getAlbumMediaCounts(album){
  const items = Array.isArray(album.items) ? album.items : [];
  const photosCount = items.filter(it => (it.type === 'photo') || ((it.mimetype||'').startsWith('image/'))).length;
  const videosCount = items.filter(it => (it.type === 'video') || ((it.mimetype||'').startsWith('video/'))).length;
  return { items, photosCount, videosCount };
}

function isSingleVideoAlbum(album){
  const { photosCount, videosCount } = getAlbumMediaCounts(album);
  return photosCount === 0 && videosCount === 1;
}

function shapeAlbumAsVirtualVideo(album, db){
  const author = (db.users || []).find(u => u && u.id === album.userId) || null;
  const authorAvatar = (author && author.avatar) ? author.avatar : '/images/default-avatar.png';
  const authorOptions = (author && author.options) ? author.options : {
    disableComments: false,
    disableDownload: false,
    blockChatRequests: false,
  };

  const { items } = getAlbumMediaCounts(album);
  // pick the single video item
  const vidItem = items.find(it => (it.type === 'video') || ((it.mimetype||'').startsWith('video/'))) || items[0] || null;
  const playUrl = vidItem ? (vidItem.url || ('/uploads/' + vidItem.filename)) : '';
  return {
    id: 'a_' + album.id,
    kind: 'video',
    // keep reference to album for debugging/compat
    albumId: album.id,
    userId: album.userId,
    username: album.username,
    title: album.title,
    description: album.description || '',
    tags: Array.isArray(album.tags) ? album.tags : [],
    visibility: album.visibility || (album.isPrivate ? 'private' : 'public'),
    createdAt: album.createdAt,
    authorAvatar,
    authorOptions,
    photosCount: 0,
    videosCount: 1,
    views: album.views || 0,
    likes: Array.isArray(album.likes) ? album.likes.length : 0,
    favorites: Array.isArray(album.favorites) ? album.favorites.length : 0,
    comments: Array.isArray(album.comments) ? album.comments.length : 0,
    coverType: 'video',
    coverUrl: playUrl,
    playUrl
  };
}

function resolveVirtualVideo(db, id){
  const sid = String(id || '');
  if (sid.startsWith('a_')){
    const albumId = sid.slice(2);
    const album = (db.albums || []).find(a => a && a.id === albumId);
    if (!album) return null;
    if (!isSingleVideoAlbum(album)) return null;
    const { items } = getAlbumMediaCounts(album);
    const vidItem = items.find(it => (it.type === 'video') || ((it.mimetype||'').startsWith('video/'))) || items[0] || null;
    return { kind: 'album_single_video', album, item: vidItem };
  }
  return null;
}

// =====================
// CAPTCHA (removido)
// =====================
// Nesta versão o login/cadastro é simples (sem captcha e sem e-mail obrigatório).

// =====================
// Middleware
// =====================
app.use(express.json());

// Ensure every visitor has a viewer id cookie (for unique view counting)
app.use((req, res, next) => {
  const vid = getViewerId(req);
  if (!vid) {
    setViewerCookie(res, newId());
  }
  next();
});


// Protect admin panel page (basic gate)
app.get('/pages/admin.html', (req, res) => {
  const adminCtx = getAdminContext(req);
  const userCtx = getOptionalAuth(req);
  if (adminCtx || (userCtx && userCtx.user && userCtx.user.isAdmin)) {
    return res.sendFile(path.join(__dirname, 'pages', 'admin.html'));
  }
  return res.redirect('/admin/login');
});

app.use(express.static(__dirname)); // serve root (index.html, /pages, /css, /js)

app.use('/uploads', express.static(UPLOAD_DIR));

// Root route (some setups need this explicitly)
app.get('/', (req, res) => {
  res.status(200).json({
    ok: true,
    service: 'erome-like-backend',
    status: 'running'
  });
});


// =====================
// Multer (Avatar Upload)
// =====================
const avatarStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, AVATAR_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${newId().slice(0, 8)}${ext}`);
  }
});

const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Formato inválido (use JPG/PNG/WEBP).'), ok);
  }
});

// =====================
// Multer (Video Upload)
// =====================
const videoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.mp4';
    cb(null, `${Date.now()}-${newId().slice(0, 8)}${ext}`);
  }
});

const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB (MVP)
  fileFilter: (req, file, cb) => {
    // Accept common video mimetypes
    const ok = (file.mimetype || '').startsWith('video/');




    cb(ok ? null : new Error('Envie um arquivo de vídeo.'), ok);
  }
});


// =====================
// Multer (Album Upload)
// =====================
const albumStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '';
    cb(null, `${Date.now()}-${newId().slice(0, 8)}${ext}`);
  }
});

const uploadAlbum = multer({
  storage: albumStorage,
  limits: { fileSize: 500 * 1024 * 1024, files: 20 }, // 500MB por arquivo, até 20 arquivos por álbum (MVP)
  fileFilter: (req, file, cb) => {
    const mt = (file.mimetype || '');
    const ok = mt.startsWith('video/') || mt.startsWith('image/');
    cb(ok ? null : new Error('Envie vídeos e/ou fotos.'), ok);
  }
});

// =====================
// API REGISTER
// =====================
app.post(
  '/api/register',
  rateLimit({ name: 'reg:ip', windowMs: 10 * 60 * 1000, max: 8, blockMs: 10 * 60 * 1000 }),
  cooldown({ name: 'reg:cool', ms: 1500 }),
  (req, res) => {
  const { username, email, password } = req.body;
  const db = loadDB();

  const fid = getFingerprint(req) || 'nofid';
  // Limit registrations per device fingerprint (MVP): max 2 per 24h
  const dayMs = 24 * 60 * 60 * 1000;
  const since = Date.now() - dayMs;
  const recentSameFid = (db.users || []).filter(u => u && u.fid === fid && (u.createdAt || 0) >= since).length;
  if (recentSameFid >= 2) {
    return res.status(429).json({ error: 'Limite de cadastros atingido para este dispositivo. Tente novamente mais tarde.' });
  }


  const u = String(username || '').trim();
  const p = String(password || '');
  const e = String(email || '').trim();

  if (!u || !p) {
    return res.status(400).json({ error: 'Informe usuário e senha.' });
  }

  if (u.length < 3 || u.length > 24) {
    return res.status(400).json({ error: 'Usuário deve ter 3 a 24 caracteres.' });
  }
  if (!/^[a-zA-Z0-9_]+$/.test(u)) {
    return res.status(400).json({ error: 'Use apenas letras, números e _.' });
  }
  if (p.length < 6) {
    return res.status(400).json({ error: 'Senha muito curta (mín. 6).' });
  }

  if (db.users.find(x => (x.username || '').toLowerCase() === u.toLowerCase())) {
    return res.status(409).json({ error: 'Usuário já existe.' });
  }

  // E-mail é opcional nesta etapa (auth simples). Se enviar, validamos e garantimos unicidade.
  if (e) {
    if (!isValidEmail(e)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (db.users.find(x => (x.email || '').toLowerCase() === e.toLowerCase())) {
      return res.status(409).json({ error: 'E-mail já existe.' });
    }
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);

  const hasAdmin = db.users.some(x => x && x.isAdmin);
  const user = {
    id: newId(),
    username: u,
    email: e || '',
    salt,
    hash,
    avatar: '/images/default-avatar.png',
    bio: '',
    options: { disableComments: false, disableDownload: false, blockChatRequests: false },
    isAdmin: !hasAdmin && db.users.length === 0,
    isBanned: false
  };

  db.users.push(user);
  saveDB(db);

  res.json({ ok: true });
});

// =====================
// API LOGIN
// =====================
app.post(
  '/api/login',
  rateLimit({ name: 'login:ip', windowMs: 10 * 60 * 1000, max: 25, blockMs: 10 * 60 * 1000 }),
  cooldown({ name: 'login:cool', ms: 800 }),
  (req, res) => {
  const { username, password } = req.body;
  const db = loadDB();

  const u = String(username || '').trim();
  const p = String(password || '');

  if (!u || !p) return res.status(400).json({ error: 'Informe usuário e senha.' });

  const user = db.users.find(x => (x.username || '').toLowerCase() === u.toLowerCase());
  if (!user || !verifyPassword(password, user)) {
    return res.status(401).json({ error: 'Credenciais inválidas.' });
  }

  const sid = newId();
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  db.sessions[sid] = { userId: user.id, exp };
  saveDB(db);

  setSidCookie(res, sid);
  res.json({ ok: true });
});

// =====================
// API LOGOUT
// =====================
app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req);
  const sid = cookies.sid;

  if (sid) {
    const db = loadDB();
    delete db.sessions[sid];
    saveDB(db);
  }

  clearSidCookie(res);
  res.json({ ok: true });

});
 // =====================
 // Admin Login (separado)
 // =====================
app.get('/admin/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'pages', 'admin-login.html'));
});

app.get('/api/admin/me', (req, res) => {
  const adminCtx = getAdminContext(req);
  if (adminCtx) return res.json({ ok: true, mode: 'admin-session' });
  const userCtx = getOptionalAuth(req);
  if (userCtx && userCtx.user && userCtx.user.isAdmin) return res.json({ ok: true, mode: 'user-admin' });
  return res.status(401).json({ ok: false });
});

app.post('/api/admin/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Dados inválidos.' });
  if (username !== ADMIN_LOGIN || password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Login inválido.' });

  const db = loadDB();
  const asid = newId();
  const ttlMs = 7 * 24 * 60 * 60 * 1000; // 7 dias
  db.adminSessions[asid] = { exp: Date.now() + ttlMs };
  adminAudit(db, 'admin_login', { username });
  saveDB(db);

  res.setHeader('Set-Cookie', `asid=${asid}; Path=/; HttpOnly; SameSite=Lax`);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  const cookies = parseCookies(req);
  const asid = cookies.asid;
  if (asid) {
    const db = loadDB();
    if (db.adminSessions && db.adminSessions[asid]) delete db.adminSessions[asid];
    adminAudit(db, 'admin_logout', {});
    saveDB(db);
  }
  res.setHeader('Set-Cookie', 'asid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  res.json({ ok: true });
});


// =====================
// API CURRENT USER
// =====================
app.get('/api/me', (req, res) => {
  const ctx = getAuthContext(req);
  if (!ctx) return res.status(401).json({ error: 'Not logged in' });

  res.json({ user: publicUser(ctx.user) });
});

// =====================
// API USER SETTINGS (auth)
// =====================

function isValidEmail(email) {
  const e = String(email || '').trim();
  if (!e || e.length > 254) return false;
  // Simple but effective email sanity check
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

// Update username (must be unique)
app.post('/api/me/username', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const next = String(req.body.username || '').trim();
  if (!next) return res.status(400).json({ error: 'Informe um username.' });
  if (next.length < 3 || next.length > 24) return res.status(400).json({ error: 'Username deve ter 3 a 24 caracteres.' });
  if (!/^[a-zA-Z0-9_]+$/.test(next)) return res.status(400).json({ error: 'Use apenas letras, números e _.' });

  const exists = db.users.find(u => u.username.toLowerCase() === next.toLowerCase() && u.id !== user.id);
  if (exists) return res.status(409).json({ error: 'Este username já está sendo usado.' });

  const old = user.username;
  user.username = next;

  // Update denormalized username references
  for (const v of db.videos || []) {
    if (!v) continue;
    if (v.userId === user.id) v.username = next;
    if (Array.isArray(v.comments)) {
      for (const c of v.comments) {
        if (c && c.userId === user.id) c.username = next;
      }
    }
  }

  saveDB(db);
  res.json({ ok: true, username: user.username, oldUsername: old });
});

// Update bio
app.post('/api/me/bio', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const bio = String(req.body.bio || '').trim();
  if (bio.length > 500) return res.status(400).json({ error: 'Bio muito longa (máx. 500).' });
  user.bio = bio;
  saveDB(db);
  res.json({ ok: true, bio: user.bio });
});

// Update email (requires password)
app.post('/api/me/email', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  if (!isValidEmail(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  if (!verifyPassword(password, user)) return res.status(401).json({ error: 'Senha incorreta.' });

  const exists = db.users.find(u => (u.email || '').toLowerCase() === email.toLowerCase() && u.id !== user.id);
  if (exists) return res.status(409).json({ error: 'Este e-mail já está sendo usado.' });

  user.email = email;
  saveDB(db);
  res.json({ ok: true, email: user.email });
});

// Update password (requires current password)
app.post('/api/me/password', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const current = String(req.body.currentPassword || '');
  const next = String(req.body.newPassword || '');
  const confirm = String(req.body.confirmPassword || '');

  if (!verifyPassword(current, user)) return res.status(401).json({ error: 'Senha atual incorreta.' });
  if (!next || next.length < 6) return res.status(400).json({ error: 'Nova senha muito curta (mín. 6).' });
  if (next !== confirm) return res.status(400).json({ error: 'Confirmação de senha não confere.' });

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(next, salt);
  user.salt = salt;
  user.hash = hash;

  saveDB(db);
  res.json({ ok: true });
});

// Update options/preferences
app.post('/api/me/options', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  if (!user.options || typeof user.options !== 'object') user.options = {};

  const disableComments = !!req.body.disableComments;
  const disableDownload = !!req.body.disableDownload;
  const blockChatRequests = !!req.body.blockChatRequests;

  user.options.disableComments = disableComments;
  user.options.disableDownload = disableDownload;
  user.options.blockChatRequests = blockChatRequests;

  saveDB(db);
  res.json({ ok: true, options: user.options });
});

// Delete account (requires password)
app.delete('/api/me', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const password = String(req.body.password || '');
  if (!verifyPassword(password, user)) return res.status(401).json({ error: 'Senha incorreta.' });

  // Remove user's sessions
  for (const [sid, sess] of Object.entries(db.sessions || {})) {
    if (sess && sess.userId === user.id) delete db.sessions[sid];
  }

  // Remove videos owned by user
  db.videos = (db.videos || []).filter(v => v && v.userId !== user.id);

  // Remove follows referencing user
  db.follows = (db.follows || []).filter(f => f && f.followerId !== user.id && f.followingId !== user.id);

  // Remove likes/comments authored by user from remaining videos
  for (const v of db.videos || []) {
    if (!v) continue;
    if (Array.isArray(v.likes)) v.likes = v.likes.filter(uid => uid !== user.id);
    if (Array.isArray(v.comments)) v.comments = v.comments.filter(c => c && c.userId !== user.id);
  }

  // Remove user
  db.users = (db.users || []).filter(u => u && u.id !== user.id);

  saveDB(db);
  clearSidCookie(res);
  res.json({ ok: true });
});

// =====================
// API UPLOAD AVATAR (auth)
// =====================
app.post(
  '/api/avatar',
  requireAuth,
  rateLimit({ name: 'avatar:user', windowMs: 60 * 60 * 1000, max: 30, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'avatar:cool', ms: 1500, keyFn: (req) => req.auth.user.id }),
  uploadAvatar.single('avatar'),
  (req, res) => {
  const { db, user } = req.auth;
  if (!req.file) return res.status(400).json({ error: 'Selecione uma imagem.' });

  user.avatar = '/uploads/avatars/' + req.file.filename;
  saveDB(db);

  res.json({ ok: true, avatar: user.avatar });
});

// Remove avatar (volta para padrão)
app.post('/api/avatar/remove', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  user.avatar = '/images/default-avatar.png';
  saveDB(db);
  res.json({ ok: true, avatar: user.avatar });
});

// =====================
// API CREATE VIDEO (auth)
// =====================
app.post(
  '/api/videos',
  requireAuth,
  rateLimit({ name: 'uploadVideo:user', windowMs: 60 * 60 * 1000, max: 20, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'uploadVideo:cool', ms: 2000, keyFn: (req) => req.auth.user.id }),
  uploadVideo.fields([{ name: 'file', maxCount: 1 }, { name: 'video', maxCount: 1 }]),
  async (req, res) => {
  const { db, user } = req.auth;
  if (user && user.canUpload === false) return res.status(403).json({ error: 'Uploads bloqueados para esta conta.' });
  const title = String(req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Informe um título.' });
  const up = (req.files && (req.files.file || req.files.video) && (req.files.file[0] || req.files.video[0])) || null;
  if (!up) return res.status(400).json({ error: 'Selecione um arquivo.' });

  // Optional: push uploaded file to Bunny Storage (if configured)
  let playUrl = '/uploads/' + up.filename;
  const bunnyCfg = getBunnyCfg();
  if (bunnyCfg) {
    try {
      // Store videos under /videos/<userid>/filename for easier cleanup
      const remotePath = `videos/${user.id}/${up.filename}`;
      await bunnyPutFile({
        cfg: bunnyCfg,
        remotePath,
        localFilePath: path.join(UPLOAD_DIR, up.filename),
        contentType: up.mimetype || 'application/octet-stream'
      });

      const pub = bunnyPublicUrl(bunnyCfg, remotePath);
      if (pub) playUrl = pub;

      // Optionally remove local file to save disk (keep if you prefer local fallback)
      try { fs.unlinkSync(path.join(UPLOAD_DIR, up.filename)); } catch (e) {}
    } catch (err) {
      console.error('[BUNNY] upload failed, keeping local file:', err && err.message ? err.message : err);
      // keep local playUrl
    }
  }

  const video = {
    id: newId(),
    userId: user.id,
    username: user.username,
    title,
    filename: up.filename,
    size: up.size,
    mimetype: up.mimetype,
    playUrl,
    createdAt: Date.now(),
    fid: (user.fid || ''),
    views: 0
  };

  db.videos.push(video);
  saveDB(db);

  res.json({
    ok: true,
    video: {
      ...video,
      playUrl: video.playUrl || ('/uploads/' + video.filename)
    }
  });
});
app.post(
  '/api/albums',
  requireAuth,
  rateLimit({ name: 'uploadAlbum:user', windowMs: 60 * 60 * 1000, max: 20, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'uploadAlbum:cool', ms: 2000, keyFn: (req) => req.auth.user.id }),
  uploadAlbum.array('files', 20),
  async (req, res) => {
  const { db, user } = req.auth;
  if (user && user.canUpload === false) return res.status(403).json({ error: 'Uploads bloqueados para esta conta.' });
  const title = String(req.body.title || '').trim();
  const description = String(req.body.description || '').trim();
  const tagsRaw = String(req.body.tags || '').trim();
  const tags = tagsRaw
    ? tagsRaw.split(/\s+/g).map(t => t.trim()).filter(Boolean).map(t => t.startsWith('#') ? t.slice(1) : t)
    : [];
  const visReq = String(req.body.visibility || '').toLowerCase().trim();
  const isPrivate = String(req.body.isPrivate || '').trim() === '1';
  const visibility = ['public','unlisted','private'].includes(visReq)
    ? visReq
    : (isPrivate ? 'private' : 'public');
  const coverIndex = Math.max(0, parseInt(req.body.coverIndex || '0', 10) || 0);
  if (!title) return res.status(400).json({ error: 'Informe um título.' });

  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Selecione pelo menos um arquivo.' });

  // Optional: push uploaded album media to Bunny Storage (if configured)
  const bunnyCfg = getBunnyCfg();
  const uploadedUrlsByFilename = {};
  if (bunnyCfg) {
    for (const f of files) {
      try {
        const remotePath = `albums/${user.id}/${f.filename}`;
        await bunnyPutFile({
          cfg: bunnyCfg,
          remotePath,
          localFilePath: path.join(UPLOAD_DIR, f.filename),
          contentType: f.mimetype || 'application/octet-stream'
        });
        const pub = bunnyPublicUrl(bunnyCfg, remotePath);
        if (pub) uploadedUrlsByFilename[f.filename] = pub;
        try { fs.unlinkSync(path.join(UPLOAD_DIR, f.filename)); } catch (e) {}
      } catch (err) {
        console.error('[BUNNY] album upload failed for', f.filename, err && err.message ? err.message : err);
      }
    }
  }

  const items = files.map((f, idx) => ({
    id: newId(),
    type: (f.mimetype || '').startsWith('image/') ? 'photo' : 'video',
    filename: f.filename,
    url: uploadedUrlsByFilename[f.filename] || '',
    originalName: f.originalname,
    size: f.size,
    status: 'ready',
    duration: null,
    mimetype: f.mimetype,
    position: idx,
    createdAt: Date.now()
  }));

  const album = {
    id: newId(),
    userId: user.id,
    username: user.username,
    title,
    description,
    tags,
    visibility,
    isPrivate: visibility === 'private',
    createdAt: Date.now(),
    views: 0,
    likes: [],
    favorites: [],
    comments: [],
    items
  };

  // Cover selection (fallback: first item)
  if (items[coverIndex]) album.coverItemId = items[coverIndex].id;

  db.albums.unshift(album);
  saveDB(db);

  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Create draft album (auto-save on upload). Drafts are NOT shown in feed.
app.post(
  '/api/albums/draft',
  requireAuth,
  rateLimit({ name: 'draftAlbum:user', windowMs: 60 * 60 * 1000, max: 60, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'draftAlbum:cool', ms: 1500, keyFn: (req) => req.auth.user.id }),
  uploadAlbum.array('files', 20),
  (req, res) => {
  const { db, user } = req.auth;
  const title = String(req.body.title || '').trim();
  const tagsRaw = String(req.body.tags || '').trim();
  const tags = tagsRaw
    ? tagsRaw.split(/\s+/g).map(t => t.trim()).filter(Boolean).map(t => t.startsWith('#') ? t.slice(1) : t)
    : [];

  const visReq = String(req.body.visibility || '').toLowerCase().trim();
  const visibility = ['public','unlisted','private'].includes(visReq) ? visReq : 'public';

  const files = req.files || [];

  const items = files.map((f, idx) => ({
    id: newId(),
    type: (f.mimetype || '').startsWith('image/') ? 'photo' : 'video',
    filename: f.filename,
    originalName: f.originalname,
    size: f.size,
    status: 'ready',
    createdAt: Date.now(),
    duration: null,
    mimetype: f.mimetype,
    position: idx,
    createdAt: Date.now()
  }));

  const album = {
    id: newId(),
    userId: user.id,
    username: user.username,
    title: title || '',
    description: '',
    tags,
    visibility,
    isPrivate: visibility === 'private',
    isDraft: true,
    createdAt: Date.now(),
    views: 0,
    likes: [],
    favorites: [],
    comments: [],
    items
  };
  if (items[0]) album.coverItemId = items[0].id;
  db.albums.unshift(album);
  saveDB(db);
  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Update album metadata (title/tags/private) and optionally publish draft
app.put('/api/album/:id', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });
  const owner = getUserById(db, album.userId);
  if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });
  if (album.userId !== user.id) return res.status(403).json({ error: 'Sem permissão.' });

  if (typeof req.body.title === 'string') album.title = String(req.body.title || '').trim();
  if (typeof req.body.tags === 'string') {
    const tagsRaw = String(req.body.tags || '').trim();
    album.tags = tagsRaw
      ? tagsRaw.split(/\s+/g).map(t => t.trim()).filter(Boolean).map(t => t.startsWith('#') ? t.slice(1) : t)
      : [];
  }
  if (typeof req.body.visibility === 'string') {
    const vis = String(req.body.visibility || '').toLowerCase();
    if (['public','unlisted','private'].includes(vis)) album.visibility = vis;
  }
  if (typeof req.body.isPrivate !== 'undefined') {
    // backward-compat toggle
    album.isPrivate = String(req.body.isPrivate) === '1' || req.body.isPrivate === true;
    album.visibility = album.isPrivate ? 'private' : (album.visibility || 'public');
  }
  if (!album.visibility) album.visibility = album.isPrivate ? 'private' : 'public';
  if (!['public','unlisted','private'].includes(album.visibility)) album.visibility = 'public';
  album.isPrivate = album.visibility === 'private';
  if (typeof req.body.publish !== 'undefined') {
    const pub = String(req.body.publish) === '1' || req.body.publish === true;
    if (pub) album.isDraft = false;
  }

  // Ensure cover
  if (album.coverItemId && !album.items.some(it => it && it.id === album.coverItemId)) {
    album.coverItemId = album.items[0] ? album.items[0].id : undefined;
  }
  if (!album.coverItemId && album.items[0]) album.coverItemId = album.items[0].id;

  saveDB(db);
  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Add items to an existing album
app.post(
  '/api/album/:id/items',
  requireAuth,
  rateLimit({ name: 'albumItems:user', windowMs: 60 * 60 * 1000, max: 60, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'albumItems:cool', ms: 1500, keyFn: (req) => req.auth.user.id }),
  uploadAlbum.array('files', 20),
  (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (album.userId !== user.id) return res.status(403).json({ error: 'Sem permissão.' });

  const existing = Array.isArray(album.items) ? album.items : [];
  const startPos = existing.length;
  const files = req.files || [];
  const newItems = files.map((f, idx) => ({
    id: newId(),
    type: (f.mimetype || '').startsWith('image/') ? 'photo' : 'video',
    filename: f.filename,
    originalName: f.originalname,
    size: f.size,
    status: 'ready',
    duration: null,
    mimetype: f.mimetype,
    position: startPos + idx,
    createdAt: Date.now()
  }));
  album.items = [...existing, ...newItems];
  if (!album.coverItemId && album.items[0]) album.coverItemId = album.items[0].id;
  saveDB(db);
  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Set cover
app.post('/api/album/:id/cover', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (album.userId !== user.id) return res.status(403).json({ error: 'Sem permissão.' });
  const itemId = String(req.body.itemId || '');
  if (!album.items.some(it => it && it.id === itemId)) return res.status(400).json({ error: 'Item inválido.' });
  album.coverItemId = itemId;
  saveDB(db);
  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Reorder items (expects itemIds array)
app.post('/api/album/:id/reorder', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (album.userId !== user.id) return res.status(403).json({ error: 'Sem permissão.' });
  const order = Array.isArray(req.body.itemIds) ? req.body.itemIds.map(String) : [];
  if (!order.length) return res.status(400).json({ error: 'Ordem inválida.' });

  const map = new Map();
  for (const it of album.items || []) if (it) map.set(it.id, it);
  const newList = [];
  for (const id2 of order) {
    const it = map.get(id2);
    if (it) newList.push(it);
  }
  // Append any missing items to end
  for (const it of album.items || []) {
    if (it && !order.includes(it.id)) newList.push(it);
  }
  newList.forEach((it, idx) => { it.position = idx; });
  album.items = newList;
  if (!album.coverItemId && album.items[0]) album.coverItemId = album.items[0].id;
  saveDB(db);
  const shaped = shapeAlbumForClient(album, db);
  const meId = user && user.id ? user.id : null;
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

// Delete album
app.delete('/api/album/:id', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const idx = (db.albums || []).findIndex(a => a && a.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Álbum não encontrado.' });
  const album = db.albums[idx];
  if (album.userId !== user.id) return res.status(403).json({ error: 'Sem permissão.' });
  deleteAlbumAndFiles(db, id);
  saveDB(db);
  res.json({ ok: true });
});

app.get('/api/album/:id', (req, res) => {
  const db = loadDB();
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });

  // Visibility/privacy (owner can view drafts/private)
  const ctx = getOptionalAuth(req);
  const meId = (ctx && ctx.user) ? ctx.user.id : null;
  const isOwner = meId && meId === album.userId;
  const viewer = (ctx && ctx.user) ? ctx.user : null;
  const author = getUserById(db, album.userId);
  if (!canSeeUser(viewer, author)) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, album.userId)) return res.status(404).json({ error: 'Álbum não encontrado.' });
  const vis = album.visibility || (album.isPrivate ? 'private' : 'public');
  if (album.isDraft && !isOwner) return res.status(403).json({ error: 'Álbum indisponível.' });
  if (vis === 'private' && !isOwner) return res.status(403).json({ error: 'Álbum privado.' });
  // Hidden content (admin/owner only)
  if (album.isHidden && !(isOwner || (viewer && viewer.isAdmin))) return res.status(404).json({ error: 'Álbum não encontrado.' });


  // Unique view count within 24h (by viewer id)
  const viewerId = getViewerId(req) || 'anon';
  const nowV = Date.now();
  const dayMsV = 24 * 60 * 60 * 1000;
  if (!Array.isArray(album.views24h)) album.views24h = [];
  album.views24h = album.views24h.filter(e => e && e.ts && (nowV - e.ts) <= dayMsV);
  if (!album.views24h.some(e => e && e.viewerId === viewerId)) {
    album.views24h.push({ viewerId, ts: nowV });
    album.views = (album.views || 0) + 1;
  }
  saveDB(db);

  const shaped = shapeAlbumForClient(album, db);
  // meId already computed from optional auth context above
  const viewerLiked = meId ? (Array.isArray(album.likes) && album.likes.includes(meId)) : false;
  const viewerFavorited = meId ? (Array.isArray(album.favorites) && album.favorites.includes(meId)) : false;

  res.json({ ok: true, album: shaped, viewerLiked, viewerFavorited });
});

app.post('/api/album/:id/like', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });

  album.likes = Array.isArray(album.likes) ? album.likes : [];
  const i = album.likes.indexOf(user.id);
  if (i >= 0) album.likes.splice(i, 1);
  else album.likes.push(user.id);

  saveDB(db);
  res.json({ ok: true, liked: album.likes.includes(user.id), likes: album.likes.length });
});

app.post('/api/album/:id/favorite', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const album = (db.albums || []).find(a => a && a.id === id);
  if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });

  album.favorites = Array.isArray(album.favorites) ? album.favorites : [];
  const i = album.favorites.indexOf(user.id);
  if (i >= 0) album.favorites.splice(i, 1);
  else album.favorites.push(user.id);

  saveDB(db);
  res.json({ ok: true, favorited: album.favorites.includes(user.id), favorites: album.favorites.length });
});


// =====================
// API FEED
// =====================
// Tabs:
// - Novos: /api/feed?tab=new&offset=0&limit=12
// - Populares (HOT): /api/feed?tab=hot&offset=0&limit=12
app.get('/api/feed', (req, res) => {
  const db = loadDB();

  // Optional auth (used to compute authorIsFollowing without requiring login)
  const ctx = getOptionalAuth(req);
  const meId = (ctx && ctx.user) ? ctx.user.id : null;

  const tab = String(req.query.tab || 'new').toLowerCase();
  const isHot = (tab === 'hot' || tab === 'popular' || tab === 'populares');

  // Pagination ("Load more" style)
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const limitRaw = parseInt(req.query.limit || '12', 10) || 12;
  // Explore grid is capped at 36 for now
  const limit = Math.min(36, Math.max(1, limitRaw));

  const now = Date.now();
  const windowMs = 24 * 60 * 60 * 1000; // "do momento": últimas 24h
  const windowStart = now - windowMs;

  let list = [];
  const legacyVideos = Array.isArray(db.videos) ? db.videos : [];
  const albums = Array.isArray(db.albums) ? db.albums : [];
  list = [
    ...albums.map(a => ({ ...a, kind: 'album' })),
    ...legacyVideos.map(v => ({ ...v, kind: 'video' }))
  ];

  // Hide drafts/private/unlisted from public feed (owner can still see private in some contexts)
  list = list.filter(item => {
    if (item.kind !== 'album') return true;
    const vis = item.visibility || (item.isPrivate ? 'private' : 'public');
    if (item.isDraft) return false;
    if (vis === 'unlisted') return false;
    if (vis !== 'private') return true;
    return meId && meId === item.userId;
  });

  // Hide shadowbanned authors and blocked relationships from feed
  list = filterContentByVisibility(db, list, ctx ? ctx.user : null);

  if (isHot) {
    // HOT: score baseado em views únicas nas últimas 24h, com leve decay por idade
    // Se ficar muito vazio (poucos vídeos recentes), usa o catálogo inteiro mesmo.
    const recent = list.filter(v => (v.createdAt || 0) >= (now - 30 * 24 * 60 * 60 * 1000));
    if (recent.length >= 3) list = recent;

    const score = (v) => {
      const views24h = Array.isArray(v.views24h) ? v.views24h.length : 0;
      const likes = Array.isArray(v.likes) ? v.likes.length : 0;
      const comments = Array.isArray(v.comments) ? v.comments.length : 0;
      const ageHours = Math.max(0, (now - (v.createdAt || now)) / (60 * 60 * 1000));
      return (views24h * 1.0) + (likes * 4.0) + (comments * 2.5) - (ageHours * 0.15);
    };

    list.sort((a, b) => {
      const s = score(b) - score(a);
      if (s !== 0) return s;
      // desempate: mais views 24h, depois mais novo
      const v24 = (Array.isArray(b.views24h) ? b.views24h.length : 0) - (Array.isArray(a.views24h) ? a.views24h.length : 0);
      if (v24 !== 0) return v24;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
  } else {
    // novos
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  const total = list.length;

  const page = list.slice(offset, offset + limit).map(p => {
    const author = (db.users || []).find(u => u && u.id === p.userId) || null;
    const authorAvatar = (author && author.avatar) ? author.avatar : '/images/default-avatar.png';

    // Album (Erome-style): if it's a single-video album, expose it as a virtual video post (id: a_<albumId>)
    if (p.items && Array.isArray(p.items)) {
      if (isSingleVideoAlbum(p)) {
        const vv = shapeAlbumAsVirtualVideo(p, db);
        // keep the author's avatar computed above (fast path)
        vv.authorAvatar = authorAvatar;
        return vv;
      }
      const items = p.items;
      const photosCount = items.filter(it => it.type === 'photo' || (it.mimetype||'').startsWith('image/')).length;
      const videosCount = items.filter(it => it.type === 'video' || (it.mimetype||'').startsWith('video/')).length;
      const cover = (p.coverItemId ? items.find(it => it && it.id === p.coverItemId) : null) || items[0] || null;
      const coverType = cover ? (cover.type || ((cover.mimetype||'').startsWith('image/') ? 'photo' : 'video')) : 'video';
      const coverUrl = cover ? ((cover.url) || ('/uploads/' + cover.filename)) : '';

      return {
        id: p.id,
        kind: 'album',
        title: p.title,
        username: p.username,
        authorAvatar,
        photosCount,
        videosCount,
        createdAt: p.createdAt,
        views: p.views || 0,
        views24h: 0,
        likes: Array.isArray(p.likes) ? p.likes.length : 0,
        favorites: Array.isArray(p.favorites) ? p.favorites.length : 0,
        comments: Array.isArray(p.comments) ? p.comments.length : 0,
        coverType,
        coverUrl,
        playUrl: coverUrl,
      };
    }

// Legacy single video
    return {
      id: p.id,
      kind: 'video',
      title: p.title,
      username: p.username,
      authorAvatar,
      photosCount: 0,
      videosCount: 1,
      createdAt: p.createdAt,
      views: p.views || 0,
      views24h: Array.isArray(p.views24h) ? p.views24h.length : 0,
      likes: Array.isArray(p.likes) ? p.likes.length : 0,
      comments: Array.isArray(p.comments) ? p.comments.length : 0,
      coverType: 'video',
      coverUrl: (p.playUrl || ('/uploads/' + p.filename)),
      playUrl: (p.playUrl || ('/uploads/' + p.filename))
    };
  });

  const nextOffset = offset + page.length;
  const hasMore = nextOffset < total;

  res.json({
    tab: isHot ? 'hot' : 'new',
    videos: page,
    paging: { offset, limit, nextOffset, hasMore, total }
  });
});


// =====================
// API VIDEO BY ID
// =====================

// Delete video (owner)
app.delete('/api/video/:id', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
  const v = (db.videos || []).find(x => x && x.id === id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (String(v.userId || '') !== String(user.id || '')) return res.status(403).json({ error: 'Sem permissão.' });

  deleteVideoAndFile(db, id);
  saveDB(db);
  res.json({ ok: true });
});

app.get('/api/video/:id', (req, res) => {
  const db = loadDB();
  const id = String(req.params.id || '');

// Virtual video: single-video albums are exposed as id "a_<albumId>"
const vref = resolveVirtualVideo(db, id);
if (vref && vref.kind === 'album_single_video') {
  const album = vref.album;

  const ctx = getOptionalAuth(req);
  const viewer = (ctx && ctx.user) ? ctx.user : null;
  const viewerIdOpt = viewer ? viewer.id : null;
  const isOwner = viewer && viewer.id === album.userId;

  const owner = getUserById(db, album.userId);
  if (!canSeeUser(viewer, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, album.userId)) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Visibility/privacy (owner can view drafts/private)
  const vis = album.visibility || (album.isPrivate ? 'private' : 'public');
  if (album.isDraft && !isOwner) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (vis === 'unlisted') return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (vis === 'private' && !isOwner && !(viewer && viewer.isAdmin)) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Unique views 24h (same as album)
  const viewerKey = getViewerId(req) || 'anon';
  const nowV = Date.now();
  const dayMsV = 24 * 60 * 60 * 1000;
  if (!Array.isArray(album.views24h)) album.views24h = [];
  album.views24h = album.views24h.filter(e => e && e.ts && (nowV - e.ts) <= dayMsV);
  if (!album.views24h.some(e => e && e.viewerId === viewerKey)) {
    album.views24h.push({ viewerId: viewerKey, ts: nowV });
    album.views = (album.views || 0) + 1;
    saveDB(db);
  }

  const base = shapeAlbumAsVirtualVideo(album, db);

  const shaped = {
    ...base,
    liked: viewerIdOpt ? (Array.isArray(album.likes) && album.likes.includes(viewerIdOpt)) : false,
    favorited: viewerIdOpt ? (Array.isArray(album.favorites) && album.favorites.includes(viewerIdOpt)) : false,
    authorIsFollowing: viewerIdOpt ? (Array.isArray(owner?.followers) && owner.followers.includes(viewerIdOpt)) : false
  };

  return res.json({ video: shaped, owner });
}

  const v = (db.videos || []).find(x => x && x.id === id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const ctx = getOptionalAuth(req);
  const viewer = (ctx && ctx.user) ? ctx.user : null;
  const viewerIdOpt = viewer ? viewer.id : null;
  const isOwner = viewer && viewer.id === v.userId;

  const owner = getUserById(db, v.userId);
  if (!canSeeUser(viewer, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, v.userId)) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Hidden content (admin/owner only)
  if (v.isHidden && !(isOwner || (viewer && viewer.isAdmin))) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Unique view count within 24h (by viewer id)
  const viewerKey = getViewerId(req) || 'anon';
  const nowV = Date.now();
  const dayMsV = 24 * 60 * 60 * 1000;
  v.views24h = (v.views24h || []).filter(e => e && e.ts && (nowV - e.ts) <= dayMsV);

  // Avoid counting views from shadowbanned/blocked users (anti-boost)
  if (!(viewer && (viewer.isShadowBanned || isBlockedBetween(db, viewer.id, v.userId)))) {
    if (!v.views24h.some(e => e.viewerId === viewerKey)) {
      v.views24h.push({ viewerId: viewerKey, ts: nowV });
      v.views = (v.views || 0) + 1;
      saveDB(db);
    }
  }

  // Shape for client (IMPORTANT: v.likes/v.favorites are arrays in DB)
  const likesCount = Array.isArray(v.likes) ? v.likes.length : (typeof v.likes === 'number' ? v.likes : 0);
  const favCount   = Array.isArray(v.favorites) ? v.favorites.length : (typeof v.favorites === 'number' ? v.favorites : 0);
  const commCount  = Array.isArray(v.comments) ? v.comments.length : (typeof v.comments === 'number' ? v.comments : 0);

  const shaped = {
    ...v,
    likes: likesCount,
    favorites: favCount,
    comments: commCount,
    liked: viewerIdOpt ? (Array.isArray(v.likes) && v.likes.includes(viewerIdOpt)) : false,
    favorited: viewerIdOpt ? (Array.isArray(v.favorites) && v.favorites.includes(viewerIdOpt)) : false,
    authorIsFollowing: viewerIdOpt ? (Array.isArray(owner?.followers) && owner.followers.includes(viewerIdOpt)) : false
  };

  return res.json({ video: shaped, owner });
});

app.post('/api/video/:id/like', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
const vref = resolveVirtualVideo(db, id);
if (vref && vref.kind === 'album_single_video') {
  const album = vref.album;
  // author visibility
  const owner = getUserById(db, album.userId);
  if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });

  if (!Array.isArray(album.likes)) album.likes = [];
  const has = album.likes.includes(user.id);
  if (has) album.likes = album.likes.filter(x => x !== user.id);
  else album.likes.push(user.id);
  saveDB(db);
  return res.json({ ok: true, liked: !has, likes: album.likes.length });
}

  const v = db.videos.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (!Array.isArray(v.likes)) v.likes = [];

  const idx = v.likes.indexOf(user.id);
  let liked = false;
  if (idx >= 0) {
    v.likes.splice(idx, 1);
    liked = false;
  } else {
    v.likes.push(user.id);
    liked = true;
  }
  saveDB(db);
  res.json({ ok: true, liked, likes: v.likes.length });
});

// =====================
// API FAVORITE (auth)
// =====================
app.post('/api/video/:id/favorite', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');
const vref = resolveVirtualVideo(db, id);
if (vref && vref.kind === 'album_single_video') {
  const album = vref.album;
  const owner = getUserById(db, album.userId);
  if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });

  if (!Array.isArray(album.favorites)) album.favorites = [];
  const has = album.favorites.includes(user.id);
  if (has) album.favorites = album.favorites.filter(x => x !== user.id);
  else album.favorites.push(user.id);
  saveDB(db);
  return res.json({ ok: true, favorited: !has, favorites: album.favorites.length });
}

  const v = db.videos.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (!Array.isArray(v.favorites)) v.favorites = [];

  const idx = v.favorites.indexOf(user.id);
  let favorited = false;
  if (idx >= 0) {
    v.favorites.splice(idx, 1);
    favorited = false;
  } else {
    v.favorites.push(user.id);
    favorited = true;
  }
  saveDB(db);
  res.json({ ok: true, favorited, favorites: v.favorites.length });
});

// =====================
// API LISTS (auth)
// =====================
app.get('/api/me/liked', requireAuth, (req, res) => {
  const { db, user } = req.auth;

  const meId = user.id;

  const likedVideos = (db.videos || [])
    .filter(v => v && Array.isArray(v.likes) && v.likes.includes(meId))
    .map(v => ({
      kind: 'video',
      id: v.id,
      title: v.title,
      username: v.username,
      authorAvatar: (db.users.find(u => u.id === v.userId) || {}).avatar,
      photosCount: Array.isArray(v.photos) ? v.photos.length : (v.photosCount || 0),
      videosCount: 1,
      createdAt: v.createdAt,
      views: v.views || 0,
      likes: Array.isArray(v.likes) ? v.likes.length : 0,
      favorites: Array.isArray(v.favorites) ? v.favorites.length : 0,
      comments: Array.isArray(v.comments) ? v.comments.length : 0,
      coverType: 'video',
      playUrl: (v.playUrl || ('/uploads/' + v.filename))
    }));

  const likedAlbums = (db.albums || [])
    .filter(a => a && Array.isArray(a.likes) && a.likes.includes(meId))
    .map(a => {
      const shaped = (isSingleVideoAlbum(a) ? shapeAlbumAsVirtualVideo(a, db) : shapeAlbumForClient(a, db));
      return {
        kind: 'album',
        id: shaped.id,
        title: shaped.title,
        username: shaped.username,
        authorAvatar: shaped.authorAvatar,
        photosCount: shaped.photosCount,
        videosCount: shaped.videosCount,
        createdAt: shaped.createdAt,
        views: shaped.views,
        likes: shaped.likes,
        favorites: shaped.favorites,
        comments: shaped.comments,
        coverType: shaped.coverType,
        playUrl: shaped.coverUrl
      };
    });

  const items = [...likedAlbums, ...likedVideos]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  res.json({ items });
});

app.get('/api/me/favorites', requireAuth, (req, res) => {
  const { db, user } = req.auth;

  const meId = user.id;

  const favVideos = (db.videos || [])
    .filter(v => v && Array.isArray(v.favorites) && v.favorites.includes(meId))
    .map(v => ({
      kind: 'video',
      id: v.id,
      title: v.title,
      username: v.username,
      authorAvatar: (db.users.find(u => u.id === v.userId) || {}).avatar,
      photosCount: Array.isArray(v.photos) ? v.photos.length : (v.photosCount || 0),
      videosCount: 1,
      createdAt: v.createdAt,
      views: v.views || 0,
      likes: Array.isArray(v.likes) ? v.likes.length : 0,
      favorites: Array.isArray(v.favorites) ? v.favorites.length : 0,
      comments: Array.isArray(v.comments) ? v.comments.length : 0,
      coverType: 'video',
      playUrl: (v.playUrl || ('/uploads/' + v.filename))
    }));

  const favAlbums = (db.albums || [])
    .filter(a => a && Array.isArray(a.favorites) && a.favorites.includes(meId))
    .map(a => {
      const shaped = (isSingleVideoAlbum(a) ? shapeAlbumAsVirtualVideo(a, db) : shapeAlbumForClient(a, db));
      return {
        kind: 'album',
        id: shaped.id,
        title: shaped.title,
        username: shaped.username,
        authorAvatar: shaped.authorAvatar,
        photosCount: shaped.photosCount,
        videosCount: shaped.videosCount,
        createdAt: shaped.createdAt,
        views: shaped.views,
        likes: shaped.likes,
        favorites: shaped.favorites,
        comments: shaped.comments,
        coverType: shaped.coverType,
        playUrl: shaped.coverUrl
      };
    });

  const items = [...favAlbums, ...favVideos]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  res.json({ items });
});

// =====================
// API COMMENTS
// =====================
app.get('/api/video/:id/comments', (req, res) => {
  const db = loadDB();

const id = String(req.params.id || '');
const vref = resolveVirtualVideo(db, id);
if (vref && vref.kind === 'album_single_video') {
  const album = vref.album;

  const ctx = getOptionalAuth(req);
  const viewer = (ctx && ctx.user) ? ctx.user : null;
  const meId = viewer ? viewer.id : null;
  const isOwner = meId && meId === album.userId;

  const author = getUserById(db, album.userId);
  if (!canSeeUser(viewer, author)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, album.userId)) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const vis = album.visibility || (album.isPrivate ? 'private' : 'public');
  if (album.isDraft && !isOwner) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (vis === 'unlisted') return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (vis === 'private' && !isOwner && !(viewer && viewer.isAdmin)) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Respect author's settings
  if (author?.options?.disableComments) {
    return res.json({ comments: [], paging: { offset: 0, limit: 0, nextOffset: 0, hasMore: false, total: 0 } });
  }

  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const limitRaw = parseInt(req.query.limit || '20', 10) || 20;
  const limit = Math.min(100, Math.max(1, limitRaw));

  const list = Array.isArray(album.comments) ? [...album.comments] : [];
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const total = list.length;
  const page = list.slice(offset, offset + limit).map(c => ({
    id: c.id,
    username: c.username,
    text: c.text,
    createdAt: c.createdAt
  }));
  const nextOffset = offset + page.length;
  return res.json({ comments: page, paging: { offset, limit, nextOffset, hasMore: nextOffset < total, total } });
}

  const v = db.videos.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const limitRaw = parseInt(req.query.limit || '20', 10) || 20;
  const limit = Math.min(100, Math.max(1, limitRaw));

  const list = Array.isArray(v.comments) ? [...v.comments] : [];
  // newest first
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const total = list.length;
  const page = list.slice(offset, offset + limit).map(c => ({
    id: c.id,
    username: c.username,
    text: c.text,
    createdAt: c.createdAt
  }));
  const nextOffset = offset + page.length;
  res.json({ comments: page, paging: { offset, limit, nextOffset, hasMore: nextOffset < total, total } });
});

app.post(
  '/api/video/:id/comments',
  requireAuth,
  rateLimit({ name: 'cmtVideo:user', windowMs: 10 * 60 * 1000, max: 60, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'cmtVideo:cool', ms: 2500, keyFn: (req) => req.auth.user.id }),
  dedupe({
    name: 'cmtVideo:dedupe',
    ttlMs: 60 * 1000,
    keyFn: (req) => {
      const uid = req.auth.user.id;
      const vid = String(req.params.id || '');
      const txt = String(req.body.text || '').trim().toLowerCase().slice(0, 200);
      return `${uid}:${vid}:${txt}`;
    }
  }),
  (req, res) => {
  const { db, user } = req.auth;

const id = String(req.params.id || '');
const vref = resolveVirtualVideo(db, id);
if (vref && vref.kind === 'album_single_video') {
  const album = vref.album;

  const owner = db.users.find(u => u && u.id === album.userId);
  if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });
  if (owner?.options?.disableComments) {
    return res.status(403).json({ error: 'Comentários estão desativados para este álbum.' });
  }

  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Digite um comentário.' });
  if (text.length > 500) return res.status(400).json({ error: 'Comentário muito longo (máx. 500).' });
  const linkCount = (text.match(/https?:\/\//gi) || []).length + (text.match(/www\./gi) || []).length;
  if (linkCount > 2) return res.status(400).json({ error: 'Muitos links no comentário.' });
  if (linkCount >= 1 && text.length < 20) return res.status(400).json({ error: 'Comentário muito curto com link (anti-spam).' });

  if (!Array.isArray(album.comments)) album.comments = [];
  const c = {
    id: crypto.randomBytes(8).toString('hex'),
    userId: user.id,
    username: user.username,
    text,
    createdAt: Date.now()
  };
  album.comments.push(c);
  saveDB(db);
  return res.json({ ok: true, comment: { id: c.id, username: c.username, text: c.text, createdAt: c.createdAt } });
}

  const v = db.videos.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  // Respect author's settings
  const owner = db.users.find(u => u && u.id === v.userId);
  if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
  if (isBlockedBetween(db, user.id, v.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });
  if (owner?.options?.disableComments) {
    return res.status(403).json({ error: 'Comentários estão desativados para este álbum.' });
  }
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Digite um comentário.' });
  if (text.length > 500) return res.status(400).json({ error: 'Comentário muito longo (máx. 500).'});
  // anti-spam simples
  const linkCount = (text.match(/https?:\/\//gi) || []).length + (text.match(/www\./gi) || []).length;
  if (linkCount > 2) return res.status(400).json({ error: 'Muitos links no comentário.' });
  if (linkCount >= 1 && text.length < 20) return res.status(400).json({ error: 'Comentário muito curto com link (anti-spam).' });
  if (!Array.isArray(v.comments)) v.comments = [];
    if (typeof v.isHidden !== 'boolean') v.isHidden = false;
    if (!v.hiddenReason) v.hiddenReason = '';
    if (!v.hiddenBy) v.hiddenBy = '';
    if (!v.hiddenAt) v.hiddenAt = 0;

  const comment = {
    id: newId(),
    userId: user.id,
    username: user.username,
    text,
    createdAt: Date.now()
  };
  v.comments.push(comment);
  saveDB(db);
  res.json({ ok: true, comment: { id: comment.id, username: comment.username, text: comment.text, createdAt: comment.createdAt }, comments: v.comments.length });
});

// =====================
// API COMMENTS (ALBUM)
// =====================
app.get('/api/album/:id/comments', (req, res) => {
  const db = loadDB();
  const a = (db.albums || []).find(x => x && x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Álbum não encontrado.' });

  const ctx = getOptionalAuth(req);
  const viewer = ctx && ctx.user ? ctx.user : null;
  const owner = getUserById(db, a.userId);
  if (!canSeeUser(viewer, owner)) return res.status(404).json({ error: 'Álbum não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, a.userId)) return res.status(404).json({ error: 'Álbum não encontrado.' });

  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const limitRaw = parseInt(req.query.limit || '20', 10) || 20;
  const limit = Math.min(100, Math.max(1, limitRaw));

  const list = Array.isArray(a.comments) ? [...a.comments] : [];
  list.sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
  const total = list.length;
  const page = list.slice(offset, offset + limit).map(c => ({
    id: c.id,
    username: c.username,
    text: c.text,
    createdAt: c.createdAt
  }));
  const nextOffset = offset + page.length;
  res.json({ comments: page, paging: { offset, limit, nextOffset, hasMore: nextOffset < total, total } });
});


// POST comment on album
app.post(
  '/api/album/:id/comments',
  requireAuth,
  rateLimit({ name: 'cmtAlbum:user', windowMs: 10 * 60 * 1000, max: 60, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'cmtAlbum:cool', ms: 2500, keyFn: (req) => req.auth.user.id }),
  dedupe({
    name: 'cmtAlbum:dedupe',
    ttlMs: 60 * 1000,
    keyFn: (req) => {
      const uid = req.auth.user.id;
      const aid = String(req.params.id || '');
      const txt = String(req.body.text || '').trim().toLowerCase().slice(0, 200);
      return `${uid}:${aid}:${txt}`;
    }
  }),
  (req, res) => {
    const { db, user } = req.auth;
    const id = String(req.params.id || '');
    const album = (db.albums || []).find(a => a && a.id === id);
    if (!album) return res.status(404).json({ error: 'Álbum não encontrado.' });

    // Visibility and blocks
    const owner = db.users.find(u => u && u.id === album.userId);
    if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Álbum não encontrado.' });
    if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });

    const vis = album.visibility || (album.isPrivate ? 'private' : 'public');
    const isOwner = user.id === album.userId;
    if (album.isDraft && !isOwner) return res.status(404).json({ error: 'Álbum não encontrado.' });
    if (vis === 'unlisted') return res.status(404).json({ error: 'Álbum não encontrado.' });
    if (vis === 'private' && !isOwner && !(user && user.isAdmin)) return res.status(404).json({ error: 'Álbum não encontrado.' });

    // Respect author's settings
    if (owner?.options?.disableComments) {
      return res.status(403).json({ error: 'Comentários estão desativados para este álbum.' });
    }

    const text = String(req.body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Digite um comentário.' });
    if (text.length > 500) return res.status(400).json({ error: 'Comentário muito longo (máx. 500).' });

    const linkCount = (text.match(/https?:\/\//gi) || []).length + (text.match(/www\./gi) || []).length;
    if (linkCount > 2) return res.status(400).json({ error: 'Muitos links no comentário.' });
    if (linkCount >= 1 && text.length < 20) return res.status(400).json({ error: 'Comentário muito curto com link (anti-spam).' });

    if (!Array.isArray(album.comments)) album.comments = [];
    const c = {
      id: crypto.randomBytes(8).toString('hex'),
      userId: user.id,
      username: user.username,
      text,
      createdAt: Date.now()
    };
    album.comments.push(c);
    saveDB(db);
    return res.json({ ok: true, comment: { id: c.id, username: c.username, text: c.text, createdAt: c.createdAt } });
  }
);



app.post(
  '/api/album/:id/comments',
  requireAuth,
  rateLimit({ name: 'cmtAlbum:user', windowMs: 10 * 60 * 1000, max: 60, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'cmtAlbum:cool', ms: 2500, keyFn: (req) => req.auth.user.id }),
  dedupe({
    name: 'cmtAlbum:dedupe',
    ttlMs: 60 * 1000,
    keyFn: (req) => {
      const uid = req.auth.user.id;
      const aid = String(req.params.id || '');
      const txt = String(req.body.text || '').trim().toLowerCase().slice(0, 200);
      return `${uid}:${aid}:${txt}`;
    }
  }),
  (req, res) => {
  const { db, user } = req.auth;
  const a = (db.albums || []).find(x => x && x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Álbum não encontrado.' });

  // Respect author's settings
  const owner = (db.users || []).find(u => u && u.id === a.userId);
  if (owner?.options?.disableComments) {
    return res.status(403).json({ error: 'Comentários estão desativados para este álbum.' });
  }

  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Digite um comentário.' });
  if (text.length > 500) return res.status(400).json({ error: 'Comentário muito longo (máx. 500).'});
  // anti-spam simples
  const linkCount = (text.match(/https?:\/\//gi) || []).length + (text.match(/www\./gi) || []).length;
  if (linkCount > 2) return res.status(400).json({ error: 'Muitos links no comentário.' });
  if (linkCount >= 1 && text.length < 20) return res.status(400).json({ error: 'Comentário muito curto com link (anti-spam).' });
  if (!Array.isArray(a.comments)) a.comments = [];

  const comment = {
    id: newId(),
    userId: user.id,
    username: user.username,
    text,
    createdAt: Date.now()
  };
  a.comments.push(comment);
  saveDB(db);
  res.json({ ok: true, comment: { id: comment.id, username: comment.username, text: comment.text, createdAt: comment.createdAt }, comments: a.comments.length });
});

// =====================
// API USER PROFILE (public)
// =====================
app.get('/api/users/:username', (req, res) => {
  const db = loadDB();
  const user = db.users.find(u => u.username === req.params.username);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

  const ctx = getOptionalAuth(req);
  const viewer = ctx && ctx.user ? ctx.user : null;
  if (!canSeeUser(viewer, user)) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, user.id)) return res.status(404).json({ error: 'Usuário não encontrado.' });

  const vids = db.videos.filter(v => v.userId === user.id);
  const views = vids.reduce((acc, v) => acc + (v.views || 0), 0);

  const meId = viewer ? viewer.id : null;
  const followers = Array.isArray(db.follows) ? db.follows.filter(f => f && f.followingId === user.id).length : 0;
  const isFollowing = (meId && Array.isArray(db.follows)) ? db.follows.some(f => f && f.followerId === meId && f.followingId === user.id) : false;

  res.json({
    profile: {
      username: user.username,
      avatar: user.avatar,
      bio: user.bio || '',
      albums: vids.length ? 1 : 0,
      views,
      followers,
      isFollowing,
      isBlocked: (viewer && Array.isArray(viewer.blockedUserIds) ? viewer.blockedUserIds.includes(user.id) : false)
    }
  });
});


// =====================
// API FOLLOW / UNFOLLOW (auth)
// =====================
app.post(
  '/api/users/:username/follow',
  requireAuth,
  rateLimit({ name: 'follow:user', windowMs: 60 * 60 * 1000, max: 200, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'follow:cool', ms: 800, keyFn: (req) => req.auth.user.id }),
  (req, res) => {
  const { db, user: me } = req.auth;
  const targetName = String(req.params.username || '').toLowerCase();
  const target = (db.users || []).find(u => u && String(u.username || '').toLowerCase() === targetName);
  if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (target.id === me.id) return res.status(400).json({ error: 'Você não pode seguir você mesmo.' });
  if (isBlockedBetween(db, me.id, target.id)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });


  if (!Array.isArray(db.follows)) db.follows = [];
  if (!Array.isArray(db.videos)) db.videos = [];
  if (!Array.isArray(db.albums)) db.albums = [];
  const idx = db.follows.findIndex(f => f && f.followerId === me.id && f.followingId === target.id);
  let isFollowing = false;

  if (idx >= 0) {
    db.follows.splice(idx, 1);
    isFollowing = false;
  } else {
    db.follows.push({ followerId: me.id, followingId: target.id, ts: Date.now() });
    isFollowing = true;
  }

  saveDB(db);
  const followers = db.follows.filter(f => f && f.followingId === target.id).length;
  res.json({ ok: true, isFollowing, followers });
});


// =====================
// API BLOCK / UNBLOCK (auth)
// =====================
app.post(
  '/api/users/:username/block',
  requireAuth,
  rateLimit({ name: 'block:user', windowMs: 60 * 60 * 1000, max: 200, keyFn: (req) => req.auth.user.id }),
  cooldown({ name: 'block:cool', ms: 800, keyFn: (req) => req.auth.user.id }),
  (req, res) => {
    const { db, user: me } = req.auth;
    const target = (db.users || []).find(u => u && u.username === req.params.username);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });
    if (target.id === me.id) return res.status(400).json({ error: 'Você não pode bloquear você mesmo.' });

    if (!Array.isArray(me.blockedUserIds)) me.blockedUserIds = [];
    const idx = me.blockedUserIds.indexOf(target.id);
    let isBlocked = false;

    if (idx >= 0) {
      me.blockedUserIds.splice(idx, 1);
      isBlocked = false;
    } else {
      me.blockedUserIds.push(target.id);
      isBlocked = true;

      // Optional: remove follows in both directions
      if (Array.isArray(db.follows)) {
        db.follows = db.follows.filter(f => {
          if (!f) return false;
          const a = (f.followerId === me.id && f.followingId === target.id);
          const b = (f.followerId === target.id && f.followingId === me.id);
          return !(a || b);
        });
      }
    }

    saveDB(db);
    res.json({ ok: true, isBlocked });
  }
);

app.get('/api/users/:username/videos', (req, res) => {
  const db = loadDB();

  // Auth opcional (para calcular authorIsFollowing)
  const ctx = getOptionalAuth(req);
  const meId = ctx && ctx.user ? ctx.user.id : null;
  const viewer = ctx && ctx.user ? ctx.user : null;

  const user = (db.users || []).find(u => u && u.username === req.params.username);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (!canSeeUser(viewer, user)) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (viewer && isBlockedBetween(db, viewer.id, user.id)) return res.status(404).json({ error: 'Usuário não encontrado.' });

  const authorAvatar = user.avatar || '/images/default-avatar.png';

  const albums = (db.albums || [])
    .filter(a => a && a.userId === user.id)
    .filter(a => !a.isDraft)
    .filter(a => !a.isPrivate || (meId && meId === a.userId))
    .map(a => (isSingleVideoAlbum(a) ? shapeAlbumAsVirtualVideo(a, db) : shapeAlbumForClient(a, db)));

  const legacy = (db.videos || [])
    .filter(v => v && v.userId === user.id)
    .map(v => ({
      id: v.id,
      kind: 'video',
      title: v.title,
      username: v.username,
      authorAvatar,
      photosCount: 0,
      videosCount: 1,
      createdAt: v.createdAt,
      views: v.views || 0,
      likes: Array.isArray(v.likes) ? v.likes.length : 0,
      favorites: Array.isArray(v.favorites) ? v.favorites.length : 0,
      comments: Array.isArray(v.comments) ? v.comments.length : 0,
      coverType: 'video',
      coverUrl: (v.playUrl || ('/uploads/' + v.filename)),
      playUrl: (v.playUrl || ('/uploads/' + v.filename))
    }));

  const videos = [...albums, ...legacy].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  res.json({ videos });
});



// =====================
// Search (users, albums, videos, tags)
// =====================
app.get('/api/search', (req, res) => {
  const db = loadDB();
  const q = String(req.query.q || '').trim().toLowerCase();
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));

  const ctx = getOptionalAuth(req);
  const meId = (ctx && ctx.user) ? ctx.user.id : null;
  const viewer = (ctx && ctx.user) ? ctx.user : null;

  if (!q) return res.json({ q: '', users: [], albums: [], videos: [], tags: [] });

  const users = (db.users || [])
    .filter(u => u && canSeeUser(viewer, u))
    .filter(u => !viewer || !isBlockedBetween(db, viewer.id, u.id) || viewer.id === u.id)
    .filter(u => (u.username || '').toLowerCase().includes(q))
    .slice(0, limit)
    .map(u => ({ username: u.username, avatar: u.avatar || '/images/default-avatar.png', bio: u.bio || '' }));

  // Helper to check album visibility for listing/search
  function canSeeAlbum(a) {
    if (!a || a.isDraft) return false;
    const vis = a.visibility || (a.isPrivate ? 'private' : 'public');
    if (vis === 'public') return true;
    if (vis === 'unlisted') return false; // searchable? keep off by default
    return meId && meId === a.userId;
  }

  const albums = (db.albums || [])
    .filter(canSeeAlbum)
    .filter(a => {
      const author = getUserById(db, a.userId);
      if (!canSeeUser(viewer, author)) return false;
      if (viewer && isBlockedBetween(db, viewer.id, a.userId)) return false;
      return true;
    })
    .filter(a => (a.title || '').toLowerCase().includes(q) || (a.username || '').toLowerCase().includes(q) || (Array.isArray(a.tags) && a.tags.some(t => String(t||'').toLowerCase().includes(q))))
    .sort((a,b) => ((b.createdAt||0)-(a.createdAt||0)))
    .slice(0, limit)
    .map(a => (isSingleVideoAlbum(a) ? shapeAlbumAsVirtualVideo(a, db) : shapeAlbumForClient(a, db)));

  const videos = (db.videos || [])
    .filter(v => v && (v.title || '').toLowerCase().includes(q))
    .filter(v => {
      const author = getUserById(db, v.userId);
      if (!canSeeUser(viewer, author)) return false;
      if (viewer && isBlockedBetween(db, viewer.id, v.userId)) return false;
      return true;
    })
    .sort((a,b) => ((b.createdAt||0)-(a.createdAt||0)))
    .slice(0, limit)
    .map(v => ({
      id: v.id,
      kind: 'video',
      title: v.title,
      username: v.username,
      createdAt: v.createdAt,
      views: v.views || 0,
      likes: Array.isArray(v.likes) ? v.likes.length : 0,
      comments: Array.isArray(v.comments) ? v.comments.length : 0,
      coverType: 'video',
      coverUrl: (v.playUrl || ('/uploads/' + v.filename)),
      playUrl: (v.playUrl || ('/uploads/' + v.filename))
    }));

  // Tags (aggregate from visible albums)
  const tagSet = new Set();
  for (const a of (db.albums || [])) {
    if (!canSeeAlbum(a)) continue;
    for (const t of (a.tags || [])) {
      if (!t) continue;
      const tt = String(t).toLowerCase();
      if (tt.includes(q)) tagSet.add(tt);
    }
  }
  const tags = Array.from(tagSet).slice(0, limit);

  res.json({ q, users, albums, videos, tags });
});

// =====================
// Tag feed (public)
// =====================
app.get('/api/tag/:tag', (req, res) => {
  const db = loadDB();
  const tag = String(req.params.tag || '').toLowerCase().trim();
  if (!tag) return res.status(400).json({ error: 'Tag inválida.' });

  const ctx = getOptionalAuth(req);
  const meId = (ctx && ctx.user) ? ctx.user.id : null;
  const viewer = (ctx && ctx.user) ? ctx.user : null;

  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const limitRaw = parseInt(req.query.limit || '12', 10) || 12;
  const limit = Math.min(36, Math.max(1, limitRaw));

  const items = (db.albums || [])
    .filter(a => a && !a.isDraft)
    .filter(a => {
      const vis = a.visibility || (a.isPrivate ? 'private' : 'public');
      if (vis === 'unlisted') return false;
      if (vis === 'private') return meId && meId === a.userId;
      return true;
    })
    .filter(a => {
      const author = getUserById(db, a.userId);
      if (!canSeeUser(viewer, author)) return false;
      if (viewer && isBlockedBetween(db, viewer.id, a.userId)) return false;
      return true;
    })
    .filter(a => Array.isArray(a.tags) && a.tags.some(t => String(t||'').toLowerCase() === tag))
    .sort((a,b) => ((b.createdAt||0)-(a.createdAt||0)));

  const page = items.slice(offset, offset + limit).map(a => (isSingleVideoAlbum(a) ? shapeAlbumAsVirtualVideo(a, db) : shapeAlbumForClient(a, db)));
  res.json({ tag, items: page, total: items.length, offset, limit });
});

// =====================
// Reports & Moderation (MVP)
// =====================
app.post(
  '/api/report',
  rateLimit({ name: 'report:ip', windowMs: 60 * 60 * 1000, max: 40, blockMs: 60 * 60 * 1000 }),
  cooldown({ name: 'report:cool', ms: 1500 }),
  dedupe({
    name: 'report:dedupe',
    ttlMs: 24 * 60 * 60 * 1000,
    keyFn: (req) => {
      const ctx = getOptionalAuth(req);
      const uid = ctx?.user?.id || 'anon';
      const ip = getClientIp(req);
      const type = String(req.body.type || '');
      const targetId = String(req.body.targetId || '');
      return `${uid}:${ip}:${type}:${targetId}`;
    }
  }),
  (req, res) => {
  const db = loadDB();
  const ctx = getOptionalAuth(req);
  const me = (ctx && ctx.user) ? ctx.user : null;

  const kind = String(req.body.kind || '').toLowerCase(); // album | video | comment
  const targetId = String(req.body.targetId || '').trim();
  const reason = String(req.body.reason || '').trim().slice(0, 120);
  const details = String(req.body.details || '').trim().slice(0, 2000);

  if (!kind || !targetId) return res.status(400).json({ error: 'Reporte inválido.' });
  if (!['album','video','comment'].includes(kind)) return res.status(400).json({ error: 'Tipo inválido.' });

  const r = {
    id: newId(),
    kind,
    targetId,
    reason: reason || 'sem motivo',
    details,
    reporterUserId: me ? me.id : null,
    reporterUsername: me ? me.username : 'anon',
    createdAt: Date.now(),
    status: 'open'
  };
  db.reports.push(r);
  saveDB(db);
  res.json({ ok: true, report: r });
});

app.get('/api/admin/reports', requireAdminAccess, (req, res) => {
  const db = loadDB();
  const status = String(req.query.status || 'open').toLowerCase();
  const list = (db.reports || []).filter(r => (!status || status === 'all') ? true : (r.status === status));
  // newest first
  list.sort((a,b) => (b.createdAt||0) - (a.createdAt||0));
  res.json({ reports: list.slice(0, 200) });
});

app.get('/api/admin/users', requireAdminAccess, (req, res) => {
  const { db } = req.auth;
  const q = String(req.query.q || '').toLowerCase().trim();
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));

  let users = (db.users || []).filter(u => u);
  if (q) users = users.filter(u => (u.username || '').toLowerCase().includes(q));
  users.sort((a,b) => (a.username || '').localeCompare(b.username || ''));

  res.json({
    users: users.slice(0, limit).map(u => ({
      id: u.id,
      username: u.username,
      isAdmin: !!u.isAdmin,
      isBanned: !!u.isBanned,
      isShadowBanned: !!u.isShadowBanned,
      canUpload: u.canUpload !== false,
      createdAt: u.createdAt || 0,
      blockedCount: Array.isArray(u.blockedUserIds) ? u.blockedUserIds.length : 0
    }))
  });
});

app.post('/api/admin/users/:id/action', requireAdminAccess, (req, res) => {
  const { db } = req.auth;
  const id = String(req.params.id || '').trim();
  const action = String(req.body.action || '').toLowerCase();

  const u = (db.users || []).find(x => x && x.id === id);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });

  if (action === 'shadowban') u.isShadowBanned = true;
  else if (action === 'unshadowban') u.isShadowBanned = false;
  else if (action === 'ban') u.isBanned = true;
  else if (action === 'unban') u.isBanned = false;
  else if (action === 'block_uploads') u.canUpload = false;
  else if (action === 'unblock_uploads') u.canUpload = true;
  else return res.status(400).json({ error: 'Ação inválida.' });

  saveDB(db);
  return res.json({ ok: true, user: { id: u.id, username: u.username, isBanned: !!u.isBanned, isShadowBanned: !!u.isShadowBanned, canUpload: u.canUpload !== false } });
});

app.delete('/api/admin/users/:id', requireAdminAccess, (req, res) => {
  const { db } = req.auth;
  const id = String(req.params.id || '').trim();
  const u = (db.users || []).find(x => x && x.id === id);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });

  const deleteContent = req.body && typeof req.body.deleteContent !== 'undefined' ? !!req.body.deleteContent : true;

  const out = deleteUserAndContent(db, id, { deleteContent });
  adminAudit(db, 'admin_delete_user', { userId: id, deleteContent });
  saveDB(db);
  return res.json({ ok: true, result: out });
});

function deleteAlbumAndFiles(db, albumId) {
  const idx = (db.albums || []).findIndex(a => a && a.id === albumId);
  if (idx === -1) return false;
  const album = db.albums[idx];
  // delete physical files
  try {
    for (const it of (album.items || [])) {
      const fp = path.join(UPLOAD_DIR, it.filename || '');
      if (it.filename && fs.existsSync(fp)) fs.unlinkSync(fp);
    }
  } catch(e) {}
  db.albums.splice(idx, 1);
  return true;
}
function deleteVideoAndFile(db, videoId) {
  const idx = (db.videos || []).findIndex(v => v && v.id === videoId);
  if (idx === -1) return false;
  const v = db.videos[idx];
  try {
    const fp = path.join(UPLOAD_DIR, v.filename || '');
    if (v.filename && fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch(e) {}
  db.videos.splice(idx, 1);
  return true;
}

function deleteUserAndContent(db, userId, opts = {}) {
  const deleteContent = opts.deleteContent !== false; // default true
  const uid = String(userId || '');
  if (!uid) return { ok:false, error:'userId inválido' };

  // Remove user sessions
  try {
    for (const [sid, sess] of Object.entries(db.sessions || {})) {
      if (sess && sess.userId === uid) delete db.sessions[sid];
    }
  } catch(e) {}

  // Remove follows referencing user
  db.follows = (db.follows || []).filter(f => f && f.followerId !== uid && f.followingId !== uid);

  // Remove reports referencing user or their content
  db.reports = (db.reports || []).filter(r => r && r.reporterId !== uid && r.targetUserId !== uid);

  // Remove bans entries referencing user (optional legacy)
  db.bans = (db.bans || []).filter(b => b && b.userId !== uid);

  // Remove likes/favorites/comments authored by user from remaining content
  for (const v of (db.videos || [])) {
    if (!v) continue;
    if (Array.isArray(v.likes)) v.likes = v.likes.filter(x => x !== uid);
    if (Array.isArray(v.comments)) v.comments = v.comments.filter(c => c && c.userId !== uid);
  }
  for (const a of (db.albums || [])) {
    if (!a) continue;
    if (Array.isArray(a.likes)) a.likes = a.likes.filter(x => x !== uid);
    if (Array.isArray(a.favorites)) a.favorites = a.favorites.filter(x => x !== uid);
    if (Array.isArray(a.comments)) a.comments = a.comments.filter(c => c && c.userId !== uid);
  }

  if (deleteContent) {
    // Delete albums and their files
    const albumIds = (db.albums || []).filter(a => a && a.userId === uid).map(a => a.id);
    for (const aid of albumIds) deleteAlbumAndFiles(db, aid);

    // Delete videos and their file
    const videoIds = (db.videos || []).filter(v => v && v.userId === uid).map(v => v.id);
    for (const vid of videoIds) deleteVideoAndFile(db, vid);

    // Also remove any reports pointing to now-deleted content
    db.reports = (db.reports || []).filter(r => r && !(r.targetType === 'album' && albumIds.includes(r.targetId)) && !(r.targetType === 'video' && videoIds.includes(r.targetId)));
  } else {
    // Keep content but anonymize author (rare use)
    for (const v of (db.videos || [])) {
      if (v && v.userId === uid) { v.userId = 'deleted'; v.username = 'deleted'; }
    }
    for (const a of (db.albums || [])) {
      if (a && a.userId === uid) { a.userId = 'deleted'; a.username = 'deleted'; }
    }
  }

  // Remove user
  const before = (db.users || []).length;
  db.users = (db.users || []).filter(u => u && u.id !== uid);
  const after = db.users.length;

  return { ok:true, removed: before - after };
}


// Hide / Unhide specific content (album/video) without banning user (shadow-hide)
app.post('/api/admin/content/hide', requireAdminAccess, (req, res) => {
  const db = loadDB();
  const type = String(req.body.type || '').toLowerCase(); // 'album' | 'video'
  const id = String(req.body.id || '');
  const hidden = !!req.body.hidden;
  const reason = String(req.body.reason || '').slice(0, 200);
  const admin = getOptionalAuth(req)?.user;

  let target = null;
  if (type === 'album') target = (db.albums || []).find(a => a && a.id === id);
  if (type === 'video') target = (db.videos || []).find(v => v && v.id === id);

  if (!target) return res.status(404).json({ error: 'Conteúdo não encontrado.' });

  target.isHidden = hidden;
  target.hiddenReason = hidden ? reason : '';
  target.hiddenAt = hidden ? Date.now() : 0;
  target.hiddenBy = hidden && admin ? admin.id : '';

  saveDB(db);
  return res.json({ ok: true, type, id, hidden });
});
app.post('/api/admin/content/delete', requireAdminAccess, (req, res) => {
  const db = loadDB();
  const type = String(req.body.type || '').toLowerCase(); // album | video
  const id = String(req.body.id || '');
  if (!id) return res.status(400).json({ error: 'ID inválido.' });

  let ok = false;
  if (type === 'album') ok = deleteAlbumAndFiles(db, id);
  else if (type === 'video') ok = deleteVideoAndFile(db, id);
  else return res.status(400).json({ error: 'Tipo inválido.' });

  if (!ok) return res.status(404).json({ error: 'Conteúdo não encontrado.' });

  // remove reports pointing to it
  db.reports = (db.reports || []).filter(r => r && !(String(r.targetType||'').toLowerCase() === type && String(r.targetId||'') === id));

  adminAudit(db, 'admin_delete_content', { type, id });
  saveDB(db);
  return res.json({ ok: true, type, id });
});


app.post('/api/admin/reports/:id/action', requireAdminAccess, (req, res) => {
  const { db } = req.auth;
  const id = String(req.params.id || '');
  const report = (db.reports || []).find(r => r && r.id === id);
  if (!report) return res.status(404).json({ error: 'Reporte não encontrado.' });

  const action = String(req.body.action || '').toLowerCase(); // close | remove_target | ban_user
  if (!action) return res.status(400).json({ error: 'Ação inválida.' });

  if (action === 'close') {
    report.status = 'closed';
    report.closedAt = Date.now();
  } else if (action === 'remove_target') {
    if (report.kind === 'album') deleteAlbumAndFiles(db, report.targetId);
    if (report.kind === 'video') deleteVideoAndFile(db, report.targetId);
    report.status = 'resolved';
    report.resolvedAt = Date.now();
    report.resolution = 'removed';
  } else if (action === 'ban_user') {
    const uid = String(req.body.userId || '').trim() || report.reportedUserId;
    const u = (db.users || []).find(x => x && x.id === uid);
    if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
    u.isBanned = true;
    report.status = 'resolved';
    report.resolvedAt = Date.now();
    report.resolution = 'banned';
    report.bannedUserId = u.id;
  } else {
    return res.status(400).json({ error: 'Ação inválida.' });
  }

  saveDB(db);
  res.json({ ok: true, report });
});
// =====================
// Error handler (avoid 500 sem mensagem)
// =====================
app.use((err, req, res, next) => {
  // Better error reporting for common cases (multer, validation).
  console.error('Erro:', err);

  if (res.headersSent) return next(err);

  // Multer errors (file too large, invalid type etc.)
  if (err && (err.name === 'MulterError' || err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_UNEXPECTED_FILE')) {
    return res.status(400).json({ error: err.message || 'Upload inválido.' });
  }

  // Custom thrown errors with message
  const msg = (err && typeof err.message === 'string') ? err.message.trim() : '';
  if (msg) {
    // Heuristic: treat "Formato inválido" / "Envie" etc as 400
    if (/formato|envie|selecione|arquivo|tamanho|limite|invalid|inval/i.test(msg)) {
      return res.status(400).json({ error: msg });
    }
  }

  res.status(500).json({ error: 'Erro interno.' });
});

// =====================
// START SERVER
// =====================
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log('Servidor rodando na porta', PORT);
});

function getFingerprintId(req) {
  const cookies = parseCookies(req);
  return cookies.fid || null;
}

function setFingerprintCookie(res, fid) {
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `fid=${fid}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${60 * 60 * 24 * 365}` // 1 year
  ];
  if (isProd) attrs.push('Secure');

  const existing = res.getHeader('Set-Cookie');
  if (!existing) res.setHeader('Set-Cookie', attrs.join('; '));
  else if (Array.isArray(existing)) res.setHeader('Set-Cookie', [...existing, attrs.join('; ')]);
  else res.setHeader('Set-Cookie', [existing, attrs.join('; ')]);
}

function getFingerprint(req) {
  // A lightweight device-ish fingerprint cookie (MVP). Not a strong anti-fraud signal.
  return getFingerprintId(req);

// =====================
// API VIDEO COMMENTS (auth)
// =====================
app.post('/api/video/:id/comments', requireAuth, (req, res) => {
  const { db, user } = req.auth;
  const id = String(req.params.id || '');

  const text = String((req.body && req.body.text) || '').trim();
  if (!text) return res.status(400).json({ error: 'Comentário vazio.' });

  const vref = resolveVirtualVideo(db, id);
  if (vref && vref.kind === 'album_single_video') {
    const album = vref.album;

    const owner = getUserById(db, album.userId);
    if (!canSeeUser(user, owner)) return res.status(404).json({ error: 'Vídeo não encontrado.' });
    if (isBlockedBetween(db, user.id, album.userId)) return res.status(403).json({ error: 'Ação indisponível (bloqueio).' });

    // respect author option
    const authorOptions = (owner && owner.options) ? owner.options : { disableComments:false };
    if (authorOptions.disableComments) return res.status(403).json({ error: 'Comentários desativados.' });

    if (!Array.isArray(album.comments)) album.comments = [];
    album.comments.push({
      id: uid(),
      userId: user.id,
      username: user.username,
      text,
      createdAt: Date.now()
    });
    saveDB(db);
    return res.json({ ok: true });
  }

  const v = (db.videos || []).find(x => x && x.id === id);
  if (!v) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const owner = getUserById(db, v.userId);
  const authorOptions = (owner && owner.options) ? owner.options : { disableComments:false };
  if (authorOptions.disableComments) return res.status(403).json({ error: 'Comentários desativados.' });

  if (!Array.isArray(v.comments)) v.comments = [];
  v.comments.push({
    id: uid(),
    userId: user.id,
    username: user.username,
    text,
    createdAt: Date.now()
  });
  saveDB(db);
  res.json({ ok: true });
});

}
