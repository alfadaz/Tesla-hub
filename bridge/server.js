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
  setTimeout(() => getAsr().catch(e => log('Talk to text unavailable:', e.message)), 5000);
  setTimeout(() => { try { if (IS_WIN) ttsWorker(); } catch {} }, 3000);
});
client.on('auth_failure', m => { state = 'auth_failure'; log('Linking failed:', m); });
client.on('disconnected', reason => { state = 'disconnected'; log('Disconnected:', reason); scheduleRestart(); });
/* ---------- Live updates to the hub (Server-Sent Events) ---------- */
const sseClients = new Set();
function emit(type, data) {
  const msg = 'event: ' + type + '\ndata: ' + JSON.stringify(data || {}) + '\n\n';
  for (const res of sseClients) { try { res.write(msg); } catch {} }
}
const chatOf = m => {
  const r = m && m.id && m.id.remote;
  return typeof r === 'string' ? r : (r && r._serialized) || (m && (m.fromMe ? m.to : m.from)) || null;
};
client.on('message', m => { chatCache = null; emit('message', { chatId: chatOf(m), fromMe: false }); });
client.on('message_create', m => { chatCache = null; if (m && m.fromMe) emit('message', { chatId: chatOf(m), fromMe: true }); });
client.on('message_ack', m => { emit('ack', { chatId: chatOf(m) }); });
client.on('message_revoke_everyone', m => { chatCache = null; emit('message', { chatId: chatOf(m) }); });
client.on('unread_count', c => { chatCache = null; emit('chats', { chatId: c && c.id ? c.id._serialized : null }); });
setInterval(() => { for (const res of sseClients) { try { res.write(': ping\n\n'); } catch {} } }, 25000);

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
function locOf(m) {
  const l = m.location || {}, d = m._data || {};
  const lat = Number(l.latitude != null ? l.latitude : d.lat), lon = Number(l.longitude != null ? l.longitude : d.lng);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  const desc = String(l.description || d.loc || '').split('\n');
  return { lat, lon, name: l.name || desc[0] || '', address: l.address || desc.slice(1).join(', ') || '' };
}
const looksLikeData = s => typeof s === 'string' && s.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(s);

function textOf(m) {
  if (!m) return null;
  if (m.type === 'chat') return m.body || '';
  if (HIDDEN_TYPES.has(m.type)) return null;
  const label = TYPE_LABELS[m.type] || 'Message';
  const d = m._data || {};
  let extra = d.caption || '';
  if (!extra && ['image', 'video'].includes(m.type) && m.body && !looksLikeData(m.body)) extra = m.body;
  if (m.type === 'location') {
    const l = locOf(m);
    return '📍 ' + ((l && (l.name || l.address)) || 'Location');
  }
  if (m.type === 'document') {
    const cap = captionOf(m);
    return '📄 ' + (d.filename || 'Document') + (cap ? ': ' + cap : '');
  }
  return extra ? label + ': ' + extra : label;
}

/* ---------- Data access ---------- */
let chatCache = null, chatCacheAt = 0;
async function listChats() {
  if (chatCache && Date.now() - chatCacheAt < 3000) return chatCache;
  const chats = await client.getChats();
  const top = chats
    .filter(c => !c.archived && c.id && c.id._serialized !== 'status@broadcast')
    .sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || ((b.timestamp || 0) - (a.timestamp || 0)))
    .slice(0, 40);
  chatCache = await Promise.all(top.map(async c => ({
    id: c.id._serialized,
    name: c.name || c.id.user,
    isGroup: !!c.isGroup,
    unread: c.unreadCount || 0,
    ts: c.timestamp || 0,
    pinned: !!c.pinned,
    muted: !!c.isMuted,
    last: c.lastMessage ? {
      text: textOf(c.lastMessage),
      fromMe: !!c.lastMessage.fromMe,
      author: c.isGroup && !c.lastMessage.fromMe ? await authorName(c.lastMessage).catch(() => null) : null,
    } : null,
  })));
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

// Group senders: WhatsApp's newer IDs are long numbers, so look up their real names (cached)
const nameCache = new Map();
async function authorName(m) {
  const d = m._data || {};
  const id = String(m.author || '');
  if (!id) return null;
  const hit = nameCache.get(id);
  if (hit && Date.now() - hit.at < 3600000) return hit.name;
  let name = null;
  try { const c = await client.getContactById(id); name = c.name || c.pushname || c.verifiedName || null; } catch {}
  if (!name) { try { const c = await m.getContact(); name = c.name || c.pushname || c.verifiedName || null; } catch {} }
  name = name || d.notifyName || (id.endsWith('@c.us') ? '+' + id.split('@')[0] : 'Someone');
  nameCache.set(id, { name, at: Date.now() });
  return name;
}

const MEDIA_TYPES = new Set(['image', 'video', 'ptt', 'audio', 'sticker', 'gif', 'document']);
function thumbOf(m) {
  const d = m._data || {};
  for (const s of [d.body, m.body, d.thumbnail]) {
    if (looksLikeData(s)) return 'data:image/jpeg;base64,' + s.replace(/\s/g, '');
  }
  return null;
}
function captionOf(m) {
  const d = m._data || {};
  if (d.caption) return d.caption;
  if (['image', 'video'].includes(m.type) && m.body && !looksLikeData(m.body)) return m.body;
  if (m.type === 'document' && m.body && !looksLikeData(m.body) && m.body !== d.filename) return m.body;
  return '';
}

async function getMessages(rawId, limit, withThumbs) {
  const id = await resolveId(rawId);
  let chat = null;
  try { chat = await client.getChatById(id); } catch {}
  if (!chat) {
    let name = id.split('@')[0];
    try { const c = await client.getContactById(id); name = c.name || c.pushname || name; } catch {}
    return { id, name, isGroup: false, messages: [] };
  }
  // The same message can be listed twice under WhatsApp's old and new contact IDs: keep the fuller copy
  const byKey = new Map();
  for (const m of await chat.fetchMessages({ limit })) {
    if (textOf(m) === null) continue;
    const key = (m.fromMe ? 'me:' : 'them:') + (m.id && (m.id.id || m.id._serialized));
    const prev = byKey.get(key);
    const detail = x => (captionOf(x) ? 2 : 0) + (x.hasMedia ? 1 : 0) + String(x.body || '').length / 100000;
    if (!prev || detail(m) > detail(prev)) byKey.set(key, m);
  }
  const msgs = [...byKey.values()].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const out = [];
  for (const m of msgs) {
    const d = m._data || {};
    const media = m.hasMedia && MEDIA_TYPES.has(m.type) ? m.type : null;
    out.push({
      id: m.id && m.id._serialized,
      fromMe: !!m.fromMe,
      ts: m.timestamp || 0,
      text: textOf(m),
      author: chat.isGroup && !m.fromMe ? await authorName(m) : null,
      ack: m.ack,
      media,
      caption: media ? captionOf(m) : undefined,
      duration: media && d.duration ? Number(d.duration) || null : undefined,
      thumb: media && media !== 'document' && withThumbs ? thumbOf(m) : undefined,
      filename: media === 'document' ? (d.filename || 'Document') : undefined,
      loc: m.type === 'location' ? locOf(m) : undefined,
      mime: media === 'document' ? (d.mimetype || '') : undefined,
      size: media === 'document' ? (Number(d.size) || null) : undefined,
    });
  }
  return { id: chat.id._serialized, name: chat.name || chat.id.user, isGroup: !!chat.isGroup, messages: out };
}

/* ---------- Photos, videos and voice messages (cached on disk for a week) ---------- */
const MEDIA_DIR = path.join(DIR, 'media-cache');
const MAX_MEDIA = 80 * 1024 * 1024;
try { fs.mkdirSync(MEDIA_DIR, { recursive: true }); } catch {}
function cleanMediaCache() {
  const cutoff = Date.now() - 7 * 86400000;
  try {
    for (const f of fs.readdirSync(MEDIA_DIR)) {
      const p = path.join(MEDIA_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}
cleanMediaCache(); setInterval(cleanMediaCache, 6 * 3600000);

async function getMedia(msgId) {
  const key = crypto.createHash('sha1').update(msgId).digest('hex');
  const bin = path.join(MEDIA_DIR, key + '.bin'), meta = path.join(MEDIA_DIR, key + '.json');
  try { return { type: JSON.parse(fs.readFileSync(meta, 'utf8')).type, data: fs.readFileSync(bin) }; } catch {}
  const m = await client.getMessageById(msgId);
  if (!m || !m.hasMedia) { const e = new Error('No photo or video in that message'); e.status = 404; throw e; }
  const media = await m.downloadMedia();
  if (!media || !media.data) { const e = new Error('This file is no longer available on your phone'); e.status = 404; throw e; }
  const data = Buffer.from(media.data, 'base64');
  if (data.length > MAX_MEDIA) { const e = new Error('This file is too large to show in the car'); e.status = 413; throw e; }
  const type = (media.mimetype || 'application/octet-stream').split(';')[0];
  try { fs.writeFileSync(bin, data); fs.writeFileSync(meta, JSON.stringify({ type })); } catch {}
  return { type, data };
}

/* ---------- Talk to text (Whisper speech model, runs on this PC) ---------- */
let asrPromise = null;
function getAsr() {
  if (!asrPromise) asrPromise = (async () => {
    let mod;
    try { mod = await import('@huggingface/transformers'); }
    catch { const e = new Error('Talk to text needs an update on the PC: run "npm.cmd install" in the bridge folder'); e.status = 501; throw e; }
    mod.env.cacheDir = path.join(DIR, '.cache', 'models');
    const model = config.speechModel || 'Xenova/whisper-base.en';
    log('Loading talk-to-text model ' + model + ' (the first time downloads about 80 MB)…');
    const p = await mod.pipeline('automatic-speech-recognition', model, { dtype: 'q8' });
    log('Talk to text ready.');
    return p;
  })().catch(e => { asrPromise = null; throw e; });
  return asrPromise;
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > max) { reject(Object.assign(new Error('Recording is too long'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// Body: 16 kHz mono 16-bit PCM (little-endian), prepared by the hub
async function transcribe(req) {
  const buf = await readRaw(req, 3 * 1024 * 1024);
  if (buf.length < 16000) { const e = new Error('That was too short — hold on a moment longer'); e.status = 400; throw e; }
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length & ~1));
  const i16 = new Int16Array(ab);
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
  const asr = await getAsr();
  const out = await asr(f32, { chunk_length_s: 30, stride_length_s: 5 });
  return String((out && out.text) || '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')   // drop "[BLANK_AUDIO]", "(wind blowing)" etc.
    .replace(/\s+/g, ' ').trim();
}

/* ---------- Spotify sign-in, kept on this PC ----------
 * The hub hands over Spotify's renewal token once; from then on only this PC renews it
 * (Spotify accepts each renewal token once) and gives any browser a fresh hourly token.
 */
const SPOTIFY_FILE = path.join(DIR, 'spotify.json');
let sp = null, spAccess = null, spExpires = 0, spRenewing = null;
try { sp = JSON.parse(fs.readFileSync(SPOTIFY_FILE, 'utf8')); } catch {}
const saveSp = () => { try { if (sp) fs.writeFileSync(SPOTIFY_FILE, JSON.stringify(sp, null, 2)); else fs.unlinkSync(SPOTIFY_FILE); } catch {} };
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

async function spotifyToken() {
  if (!sp || !sp.refresh_token || !sp.client_id) throw httpError(404, "Spotify isn't connected on the PC yet");
  if (spAccess && Date.now() < spExpires) return;
  if (!spRenewing) spRenewing = (async () => {
    let r;
    try {
      r = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: sp.refresh_token, client_id: sp.client_id }),
      });
    } catch { throw httpError(502, "The PC can't reach Spotify right now"); }
    if (!r.ok) {
      if (r.status === 400 || r.status === 401) {
        log('Spotify refused the saved sign-in; it needs connecting again.');
        sp = null; spAccess = null; saveSp();
        throw httpError(404, 'Spotify needs connecting again');
      }
      throw httpError(502, 'Spotify sign-in failed (' + r.status + ')');
    }
    const j = await r.json();
    spAccess = j.access_token;
    spExpires = Date.now() + ((j.expires_in || 3600) - 120) * 1000;
    if (j.refresh_token) { sp.refresh_token = j.refresh_token; saveSp(); }
  })().finally(() => { spRenewing = null; });
  await spRenewing;
}

/* ---------- Read aloud (Windows voices on this PC) ---------- */
const { execFile, spawn } = require('child_process');
const IS_WIN = process.platform === 'win32' || process.env.CARHUB_FAKE_WIN === '1';
const os = require('os');
const TTS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  "$all = @($s.GetInstalledVoices() | Where-Object { $_.Enabled }); $v = $null; if ($env:HUB_TTS_VOICE) { $v = $all | Where-Object { $_.VoiceInfo.Name -like ('*' + $env:HUB_TTS_VOICE + '*') } | Select-Object -First 1 }; if (-not $v) { $v = $all | Where-Object { $_.VoiceInfo.Culture.Name -eq 'en-GB' } | Select-Object -First 1 }; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }",
  '$s.Rate = 0',
  '$s.SetOutputToWaveFile($env:HUB_TTS_OUT)',
  '$s.Speak($env:HUB_TTS_TEXT)',
  '$s.Dispose()',
].join('; ');
// One PowerShell process stays running with the voice loaded, so each message only needs the speaking itself
const TTS_WORKER = [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  "$all = @($s.GetInstalledVoices() | Where-Object { $_.Enabled }); $v = $null; if ($env:HUB_TTS_VOICE) { $v = $all | Where-Object { $_.VoiceInfo.Name -like ('*' + $env:HUB_TTS_VOICE + '*') } | Select-Object -First 1 }; if (-not $v) { $v = $all | Where-Object { $_.VoiceInfo.Culture.Name -eq 'en-GB' } | Select-Object -First 1 }; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }",
  "[Console]::Out.WriteLine('VOICES|' + (($all | ForEach-Object { $_.VoiceInfo.Name }) -join ', ')); [Console]::Out.WriteLine('READY|' + $s.Voice.Name); [Console]::Out.Flush()",
  "while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; $p = $line.Split('|'); " +
    "try { $t = [IO.File]::ReadAllText($p[0], [Text.Encoding]::UTF8); $s.SetOutputToWaveFile($p[1]); $s.Speak($t); $s.SetOutputToNull(); [Console]::Out.WriteLine('OK|' + $p[1]) } " +
    "catch { try { $s.SetOutputToNull() } catch {}; [Console]::Out.WriteLine('ERR|' + $p[1]) }; [Console]::Out.Flush() }",
].join('; ');
let ttsProc = null, ttsBuf = '';
const ttsWaiting = new Map();
function ttsWorker() {
  if (ttsProc) return ttsProc;
  const exe = process.env.CARHUB_FAKE_WIN === '1' ? (process.env.CARHUB_FAKE_PS || 'powershell.exe') : 'powershell.exe';
  const proc = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', TTS_WORKER], { windowsHide: true, env: { ...process.env, HUB_TTS_VOICE: config.voice || '' } });
  ttsProc = proc;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    ttsBuf += d;
    let i;
    while ((i = ttsBuf.indexOf('\n')) >= 0) {
      const line = ttsBuf.slice(0, i).trim(); ttsBuf = ttsBuf.slice(i + 1);
      const bar = line.indexOf('|'); if (bar < 0) continue;
      const status = line.slice(0, bar), out = line.slice(bar + 1);
      if (status === 'VOICES') { log('Voices the bridge can use: ' + (out || 'none')); continue; }
      if (status === 'READY') { log('Read-aloud voice ready: ' + (out || 'default') + (config.voice ? ' (asked for "' + config.voice + '")' : '')); continue; }
      const w = ttsWaiting.get(out);
      if (w) { ttsWaiting.delete(out); status === 'OK' ? w.resolve() : w.reject(new Error('speech failed')); }
    }
  });
  proc.stdin.on('error', () => {});
  proc.on('error', () => {});
  proc.on('exit', () => {
    if (ttsProc === proc) ttsProc = null;
    for (const w of ttsWaiting.values()) w.reject(new Error('speech process stopped'));
    ttsWaiting.clear();
  });
  return proc;
}
async function speakFast(text) {
  const base = path.join(os.tmpdir(), 'carhub-tts-' + crypto.randomBytes(6).toString('hex'));
  const inFile = base + '.txt', out = base + '.wav';
  fs.writeFileSync(inFile, text, 'utf8');
  try {
    await new Promise((resolve, reject) => {
      ttsWaiting.set(out, { resolve, reject });
      setTimeout(() => { if (ttsWaiting.delete(out)) { reject(new Error('speech timed out')); try { ttsProc && ttsProc.kill(); } catch {} } }, 20000);
      ttsWorker().stdin.write(inFile + '|' + out + '\n');
    });
    return fs.readFileSync(out);
  } finally {
    try { fs.unlinkSync(inFile); } catch {}
    try { fs.unlinkSync(out); } catch {}
  }
}
// Microsoft Azure neural voices (e.g. Sonia) when a key is set in config.json
const xmlEsc = t => String(t).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
async function speakAzure(text) {
  const voice = config.azureVoice || 'en-GB-SoniaNeural';
  const lang = voice.split('-').slice(0, 2).join('-') || 'en-GB';
  const ssml = "<speak version='1.0' xml:lang='" + lang + "'><voice name='" + xmlEsc(voice) + "'>" + xmlEsc(text) + '</voice></speak>';
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch('https://' + config.azureSpeechRegion + '.tts.speech.microsoft.com/cognitiveservices/v1', {
      method: 'POST', signal: ctl.signal,
      headers: {
        'Ocp-Apim-Subscription-Key': config.azureSpeechKey,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'CarHubBridge',
      },
      body: ssml,
    });
    if (!r.ok) throw new Error('Azure speech returned ' + r.status + (r.status === 401 ? ' (check azureSpeechKey and azureSpeechRegion)' : r.status === 429 ? ' (free allowance used up or too many requests)' : ''));
    return { data: Buffer.from(await r.arrayBuffer()), type: 'audio/mpeg' };
  } finally { clearTimeout(timer); }
}
if (config.azureSpeechKey && config.azureSpeechRegion) log('Read-aloud uses the Azure voice ' + (config.azureVoice || 'en-GB-SoniaNeural') + ' (Windows voice as backup).');

async function speak(text) {
  if (config.azureSpeechKey && config.azureSpeechRegion) {
    try { return await speakAzure(text); }
    catch (e) { log('Azure voice failed (' + e.message + '), using the Windows voice.'); }
  }
  if (!IS_WIN) throw httpError(501, 'Reading aloud needs the bridge on Windows');
  try { return { data: await speakFast(text), type: 'audio/wav' }; }
  catch (e) { log('Fast speech failed (' + e.message + '), using the slower method.'); return { data: await speakOnce(text), type: 'audio/wav' }; }
}
function speakOnce(text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(httpError(501, 'Reading aloud needs the bridge on Windows'));
    const out = path.join(os.tmpdir(), 'carhub-tts-' + crypto.randomBytes(6).toString('hex') + '.wav');
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', TTS_SCRIPT],
      { env: { ...process.env, HUB_TTS_OUT: out, HUB_TTS_TEXT: text, HUB_TTS_VOICE: config.voice || '' }, timeout: 30000, windowsHide: true }, err => {
        if (err) { try { fs.unlinkSync(out); } catch {} return reject(httpError(500, "Couldn't create the speech on the PC")); }
        try { const data = fs.readFileSync(out); fs.unlinkSync(out); resolve(data); }
        catch { reject(httpError(500, "Couldn't create the speech on the PC")); }
      });
    if (child.stdin) child.stdin.end();
  });
}

/* ---------- Radio relay: lets the hub play http-only stations over its secure connection ---------- */
const dns = require('dns').promises;
const net = require('net');
const httpsMod = require('https');
function isPrivateAddr(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  if (l.startsWith('::ffff:')) return isPrivateAddr(l.slice(7));
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}
async function relayRadio(target, req, res, hops = 0) {
  let u;
  try { u = new URL(target); } catch { throw httpError(400, 'Bad station address'); }
  if (!/^https?:$/.test(u.protocol)) throw httpError(400, 'Bad station address');
  if (hops > 5) throw httpError(502, 'The station redirected too many times');
  const { address } = await dns.lookup(u.hostname).catch(() => { throw httpError(502, "Couldn't find the station's server"); });
  if (isPrivateAddr(address) && process.env.CARHUB_TEST_ALLOW_LOCAL !== '1') throw httpError(403, 'That address is not allowed');
  const mod = u.protocol === 'https:' ? httpsMod : http;
  await new Promise((resolve, reject) => {
    const up = mod.get(u, { headers: { 'User-Agent': 'CarHubBridge/1.0', 'Icy-MetaData': '0', Accept: '*/*' }, timeout: 15000 }, ur => {
      if ([301, 302, 303, 307, 308].includes(ur.statusCode) && ur.headers.location) {
        ur.resume();
        return relayRadio(new URL(ur.headers.location, u).toString(), req, res, hops + 1).then(resolve, reject);
      }
      if (ur.statusCode !== 200) { ur.resume(); return reject(httpError(502, 'The station is not answering (' + ur.statusCode + ')')); }
      res.writeHead(200, { 'Content-Type': ur.headers['content-type'] || 'audio/mpeg', 'Cache-Control': 'no-store' });
      ur.pipe(res);
      const stop = () => { try { up.destroy(); } catch {} resolve(); };
      req.on('close', stop); ur.on('end', stop); ur.on('error', stop);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', e => { if (!res.headersSent) reject(httpError(502, "Couldn't connect to the station")); else resolve(); });
  });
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

const radioNow = require('./radionow')({ isPrivateAddr });
const tesla = require('./tesla')({ DIR, config, log, httpError, readBody, send });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (url.pathname === '/') return send(res, 200, 'Car Hub WhatsApp bridge is running.', 'text/plain');
    if (await tesla.handlePublic(req, res, url)) return;

    if (!authorised(req, url)) { await sleep(1500); return send(res, 401, { error: 'Wrong bridge password' }); }

    if (url.pathname === '/pair') return send(res, 200, await pairPage(), 'text/html');
    if (url.pathname === '/api/status') return send(res, 200, { state, me });
    if (await tesla.handle(req, res, url)) return;
    if (url.pathname === '/api/radio/now' && req.method === 'GET') return send(res, 200, { now: await radioNow(url.searchParams.get('u') || '', url.searchParams.get('name') || '').catch(() => null) });
    if (url.pathname === '/api/radio' && req.method === 'GET') { await relayRadio(url.searchParams.get('u') || '', req, res); return; }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n\nevent: hello\ndata: {"state":"' + state + '"}\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (url.pathname === '/api/transcribe' && req.method === 'POST') return send(res, 200, { text: await transcribe(req) });

    if (url.pathname === '/api/speak' && req.method === 'POST') {
      const { text } = await readBody(req);
      const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
      if (!clean) return send(res, 400, { error: 'Nothing to read' });
      const audio = await speak(clean);
      res.writeHead(200, { 'Content-Type': audio.type, 'Content-Length': audio.data.length, 'Cache-Control': 'no-store' });
      return res.end(audio.data);
    }
    if (url.pathname === '/api/spotify/token' && req.method === 'GET') {
      await spotifyToken();
      return send(res, 200, { access_token: spAccess, expires_in: Math.max(0, Math.floor((spExpires - Date.now()) / 1000)), scope_v: sp.scope_v || null });
    }
    if (url.pathname === '/api/spotify/token' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.refresh_token || !b.client_id) return send(res, 400, { error: 'Missing Spotify details' });
      sp = { refresh_token: String(b.refresh_token), client_id: String(b.client_id), scope_v: b.scope_v ? String(b.scope_v) : null, saved: new Date().toISOString() };
      saveSp();
      spAccess = b.access_token ? String(b.access_token) : null;
      spExpires = spAccess ? Date.now() + Math.max(0, (Number(b.expires_in) || 0) - 120) * 1000 : 0;
      log('Spotify sign-in saved on the PC.');
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/spotify/forget' && req.method === 'POST') {
      sp = null; spAccess = null; spExpires = 0; saveSp();
      log('Spotify sign-in removed from the PC.');
      return send(res, 200, { ok: true });
    }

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
      return send(res, 200, await getMessages(decodeURIComponent(m[1]), limit, url.searchParams.get('thumbs') === '1'));
    }
    if ((m = url.pathname.match(/^\/api\/media\/([^/]+)$/)) && req.method === 'GET') {
      const media = await getMedia(decodeURIComponent(m[1]));
      res.writeHead(200, { 'Content-Type': media.type, 'Content-Length': media.data.length, 'Cache-Control': 'private, max-age=86400' });
      return res.end(media.data);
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
