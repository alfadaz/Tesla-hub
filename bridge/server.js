'use strict';
/*
 * Car Hub – WhatsApp bridge
 * Runs WhatsApp (linked like WhatsApp Web) on this PC and gives the Car Hub page a small,
 * password-protected API: recent chats, messages, send, mark as read.
 * Listens on 127.0.0.1 only; Tailscale Funnel makes it reachable from the car over HTTPS.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

const DIR = __dirname;
const CONFIG_FILE = path.join(DIR, 'config.json');
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- Config: password + port, created on first run ---------- */
function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  let changed = false;
  if (!cfg.password) { cfg.password = crypto.randomBytes(18).toString('base64url'); changed = true; }
  if (!cfg.port) { cfg.port = 3210; changed = true; }
  if (changed) fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  return cfg;
}
const config = loadConfig();

/* ---------- Which browser WhatsApp runs in ----------
 * Order: "browserPath" in config.json → the browser downloaded by npm install →
 * Google Chrome → Microsoft Edge (installed on every Windows PC).
 */
function findChromeIn(dir, depth = 0) {
  if (depth > 5) return null;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && /^(chrome|chrome-headless-shell)\.exe$/i.test(e.name)) return path.join(dir, e.name);
  for (const e of entries) if (e.isDirectory()) { const f = findChromeIn(path.join(dir, e.name), depth + 1); if (f) return f; }
  return null;
}
function findBrowser() {
  if (config.browserPath) {
    if (fs.existsSync(config.browserPath)) return config.browserPath;
    log('browserPath in config.json not found:', config.browserPath);
  }
  const bundled = findChromeIn(path.join(DIR, '.cache', 'puppeteer'));
  if (bundled) return bundled;
  if (process.platform !== 'win32') return undefined;
  const bases = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA,
                 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean);
  const candidates = [];
  for (const b of bases) candidates.push(path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  for (const b of bases) candidates.push(path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  return candidates.find(f => { try { return fs.existsSync(f); } catch { return false; } });
}
const browserPath = findBrowser();
log('Using browser:', browserPath || '(Puppeteer default)');

/* ---------- WhatsApp client ---------- */
let state = 'starting';   // starting | qr | loading | ready | disconnected | auth_failure
let lastQr = null, me = null, restarting = false;

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(DIR, '.wwebjs_auth') }),
  puppeteer: {
    headless: true,
    ...(browserPath ? { executablePath: browserPath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check'],
  },
});

client.on('qr', async qr => {
  lastQr = qr; state = 'qr';
  log('Not linked yet. On your phone open WhatsApp → Settings → Linked devices → Link a device, and scan:');
  try { console.log(await QRCode.toString(qr, { type: 'terminal', small: true })); } catch {}
  log(`Or open http://localhost:${config.port}/pair?key=${config.password} in a browser on this PC.`);
});
client.on('authenticated', () => { lastQr = null; state = 'loading'; log('Linked. Loading chats…'); });
client.on('ready', () => {
  state = 'ready'; lastQr = null; chatCache = null;
  me = client.info && client.info.wid ? client.info.wid.user : null;
  log('WhatsApp ready' + (me ? ' as +' + me : '') + '.');
});
client.on('auth_failure', m => { state = 'auth_failure'; log('Linking failed:', m); });
client.on('disconnected', reason => { state = 'disconnected'; log('Disconnected:', reason); scheduleRestart(); });
client.on('message', () => { chatCache = null; });
client.on('message_create', () => { chatCache = null; });

function scheduleRestart(delay = 10000) {
  if (restarting) return;
  restarting = true;
  setTimeout(async () => {
    try { await client.destroy(); } catch {}
    try { state = 'starting'; await client.initialize(); restarting = false; }
    catch (e) { log('Restart failed:', e.message); restarting = false; scheduleRestart(30000); }
  }, delay);
}
client.initialize().catch(e => { log('Start failed:', e.message); scheduleRestart(); });

/* ---------- Turning WhatsApp messages into short text ---------- */
const TYPE_LABELS = {
  image: '📷 Photo', video: '🎥 Video', ptt: '🎤 Voice message', audio: '🎵 Audio', sticker: 'Sticker',
  document: '📄 Document', location: '📍 Location', vcard: '👤 Contact', multi_vcard: '👤 Contacts',
  revoked: 'This message was deleted', call_log: '📞 Call', poll_creation: '📊 Poll', gif: 'GIF',
};
const HIDDEN_TYPES = new Set(['e2e_notification', 'notification_template', 'gp2', 'protocol', 'ciphertext', 'notification']);
const looksLikeData = s => typeof s === 'string' && s.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(s);

function textOf(m) {
  if (!m) return null;
  if (m.type === 'chat') return m.body || '';
  if (HIDDEN_TYPES.has(m.type)) return null;
  const label = TYPE_LABELS[m.type] || 'Message';
  const d = m._data || {};
  let extra = d.caption || '';
  if (!extra && ['image', 'video'].includes(m.type) && m.body && !looksLikeData(m.body)) extra = m.body;
  if (m.type === 'document') extra = d.filename || extra;
  return extra ? label + ': ' + extra : label;
}

/* ---------- Data access ---------- */
let chatCache = null, chatCacheAt = 0;
async function listChats() {
  if (chatCache && Date.now() - chatCacheAt < 3000) return chatCache;
  const chats = await client.getChats();
  chatCache = chats
    .filter(c => !c.archived && c.id && c.id._serialized !== 'status@broadcast')
    .sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || ((b.timestamp || 0) - (a.timestamp || 0)))
    .slice(0, 40)
    .map(c => ({
      id: c.id._serialized,
      name: c.name || c.id.user,
      isGroup: !!c.isGroup,
      unread: c.unreadCount || 0,
      ts: c.timestamp || 0,
      pinned: !!c.pinned,
      last: c.lastMessage ? { text: textOf(c.lastMessage), fromMe: !!c.lastMessage.fromMe } : null,
    }));
  chatCacheAt = Date.now();
  return chatCache;
}

// "tel:447700900123" → WhatsApp chat id
async function resolveId(id) {
  if (!id.startsWith('tel:')) return id;
  const nid = await client.getNumberId(id.slice(4).replace(/\D/g, ''));
  if (!nid) { const e = new Error('That number is not on WhatsApp'); e.status = 404; throw e; }
  return nid._serialized;
}

async function getMessages(rawId, limit) {
  const id = await resolveId(rawId);
  let chat = null;
  try { chat = await client.getChatById(id); } catch {}
  if (!chat) {
    let name = id.split('@')[0];
    try { const c = await client.getContactById(id); name = c.name || c.pushname || name; } catch {}
    return { id, name, isGroup: false, messages: [] };
  }
  const msgs = await chat.fetchMessages({ limit });
  return {
    id: chat.id._serialized,
    name: chat.name || chat.id.user,
    isGroup: !!chat.isGroup,
    messages: msgs
      .map(m => ({
        id: m.id && m.id._serialized,
        fromMe: !!m.fromMe,
        ts: m.timestamp || 0,
        text: textOf(m),
        author: chat.isGroup && !m.fromMe ? ((m._data && m._data.notifyName) || String(m.author || '').split('@')[0]) : null,
        ack: m.ack,
      }))
      .filter(m => m.text !== null),
  };
}

/* ---------- HTTP ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function send(res, status, data, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}
function authorised(req, url) {
  const h = req.headers.authorization || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : (url.searchParams.get('key') || '');
  const a = Buffer.from(given), b = Buffer.from(config.password);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 20000) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); } });
  });
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function pairPage() {
  let body;
  if (state === 'ready') body = `<h2>✅ Linked${me ? ' as +' + esc(me) : ''}</h2><p>You can close this page.</p>`;
  else if (state === 'qr' && lastQr) body = `<h2>Link WhatsApp</h2>
    <p>On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan:</p>
    <img src="${await QRCode.toDataURL(lastQr, { margin: 2, width: 320 })}" alt="QR code">`;
  else body = `<h2>Status: ${esc(state)}</h2><p>Please wait…</p>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">
    <title>WhatsApp bridge</title><style>body{font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px}
    code{background:#eee;padding:4px 8px;border-radius:6px;font-size:16px;user-select:all}</style></head><body>
    ${body}<hr><p>Bridge password for the Car Hub: <code>${esc(config.password)}</code></p></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (url.pathname === '/') return send(res, 200, 'Car Hub WhatsApp bridge is running.', 'text/plain');

    if (!authorised(req, url)) { await sleep(1500); return send(res, 401, { error: 'Wrong bridge password' }); }

    if (url.pathname === '/pair') return send(res, 200, await pairPage(), 'text/html');
    if (url.pathname === '/api/status') return send(res, 200, { state, me });

    if (state !== 'ready') {
      const why = {
        starting: 'WhatsApp is starting up on the PC',
        loading: 'WhatsApp is loading your chats on the PC',
        qr: 'WhatsApp on the PC needs linking — open the bridge on the PC and scan the QR code',
        disconnected: 'WhatsApp on the PC lost its connection and is reconnecting',
        auth_failure: 'WhatsApp on the PC needs linking again — run "npm start" on the PC',
      }[state] || 'WhatsApp on the PC is not ready';
      return send(res, 503, { error: why, state });
    }

    let m;
    if (req.method === 'GET' && url.pathname === '/api/chats') {
      return send(res, 200, { chats: await listChats() });
    }
    if ((m = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages$/)) && req.method === 'GET') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 60);
      return send(res, 200, await getMessages(decodeURIComponent(m[1]), limit));
    }
    if ((m = url.pathname.match(/^\/api\/chats\/([^/]+)\/send$/)) && req.method === 'POST') {
      const { text } = await readBody(req);
      if (!text || typeof text !== 'string' || !text.trim()) return send(res, 400, { error: 'Message is empty' });
      const id = await resolveId(decodeURIComponent(m[1]));
      const sent = await client.sendMessage(id, text.trim().slice(0, 4000));
      chatCache = null;
      return send(res, 200, { ok: true, id: sent && sent.id ? sent.id._serialized : null, chatId: id });
    }
    if ((m = url.pathname.match(/^\/api\/chats\/([^/]+)\/read$/)) && req.method === 'POST') {
      const chat = await client.getChatById(await resolveId(decodeURIComponent(m[1])));
      await chat.sendSeen();
      chatCache = null;
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    log('Request failed:', req.method, url.pathname, e.message);
    return send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on the PC: ' + e.message });
  }
});

server.listen(config.port, '127.0.0.1', () => {
  log(`Bridge listening on http://localhost:${config.port}`);
  log(`Bridge password (enter this in the Car Hub): ${config.password}`);
});

process.on('unhandledRejection', e => log('Unhandled error:', e && e.message ? e.message : e));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  log('Shutting down…');
  try { await client.destroy(); } catch {}
  process.exit(0);
});
