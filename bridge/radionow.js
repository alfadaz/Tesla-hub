// What's playing on a radio station, for the hub's Radio panel.
//  1. BBC stations: the BBC's own now-playing feed (the one BBC Sounds uses). BBC streams carry no song details.
//  2. Other stations: the song title many stations send inside the stream ("ICY" metadata): we connect,
//     read just the first title block, then hang up.
//  3. Cover art for non-BBC songs: the iTunes search API (free, no key).
'use strict';
const http = require('http'), https = require('https'), dns = require('dns').promises;

const UA = 'CarHubBridge/1.0';
const cache = new Map();        // stream url → { at, value }
const artCache = new Map();     // "artist|title" → url

// BBC service ids, found from the stream address or the station's name
const BBC_NAMES = [
  [/radio\s*1\s*x\s*tra|1\s*xtra/i, 'bbc_1xtra'], [/radio\s*1\s*dance/i, 'bbc_radio_one_dance'], [/radio\s*1\s*relax/i, 'bbc_radio_one_relax'],
  [/radio\s*1\b|radio one\b/i, 'bbc_radio_one'], [/radio\s*2\b|radio two\b/i, 'bbc_radio_two'], [/radio\s*3\b|radio three\b/i, 'bbc_radio_three'],
  [/radio\s*4\s*extra/i, 'bbc_radio_four_extra'], [/radio\s*4\b|radio four\b/i, 'bbc_radio_fourfm'], [/5\s*live\s*sports?\s*extra/i, 'bbc_five_live_sports_extra'],
  [/5\s*live|five live/i, 'bbc_radio_five_live'], [/6\s*music/i, 'bbc_6music'], [/asian network/i, 'bbc_asian_network'],
  [/world service/i, 'bbc_world_service'], [/radio scotland/i, 'bbc_radio_scotland_fm'], [/radio wales/i, 'bbc_radio_wales_fm'],
  [/radio cymru/i, 'bbc_radio_cymru'], [/radio ulster/i, 'bbc_radio_ulster'], [/radio foyle/i, 'bbc_radio_foyle'],
];
function bbcService(url, name) {
  const m = String(url).match(/\b(bbc_[a-z0-9_]+?)(?:\.isml|\/|\.m3u8|&|$)/i);
  if (m) return m[1].toLowerCase();
  if (!/\bbbc\b/i.test(name || '') && !/bbc|bbci/i.test(url)) return null;
  for (const [re, id] of BBC_NAMES) if (re.test(name || '')) return id;
  return null;
}

async function getJson(url, timeout = 8000) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ac.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(t); }
}

async function bbcNow(service) {
  const j = await getJson('https://rms.api.bbc.co.uk/v2/services/' + service + '/segments/latest?experience=domestic&offset=0&limit=1');
  const s = j && Array.isArray(j.data) && j.data[0];
  if (!s || !s.titles || (s.offset && s.offset.now_playing === false)) return null;
  const artist = String(s.titles.primary || '').trim(), title = String(s.titles.secondary || '').trim();
  if (!artist && !title) return null;
  let art = s.image_url ? String(s.image_url).replace('{recipe}', '320x320') : '';
  if (/default|placeholder/i.test(art)) art = '';
  return { artist, title, art, from: 'bbc' };
}

// Read the first song title the station sends inside the stream
function icyTitle(target, isPrivateAddr, hops = 0) {
  return new Promise(async resolve => {
    let u; try { u = new URL(target); } catch { return resolve(null); }
    if (!/^https?:$/.test(u.protocol) || hops > 5) return resolve(null);
    const look = await dns.lookup(u.hostname).catch(() => null);
    if (!look || (isPrivateAddr(look.address) && process.env.CARHUB_TEST_ALLOW_LOCAL !== '1')) return resolve(null);
    let done = false, rq;
    const finish = v => { if (done) return; done = true; clearTimeout(guard); try { rq && rq.destroy(); } catch {} resolve(v); };
    const guard = setTimeout(() => finish(null), 10000);
    rq = (u.protocol === 'https:' ? https : http).get(u, { headers: { 'User-Agent': UA, 'Icy-MetaData': '1', Accept: '*/*' }, timeout: 8000 }, r => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location) {
        r.resume(); const next = new URL(r.headers.location, u).toString();
        done = true; clearTimeout(guard); try { rq.destroy(); } catch {}
        return icyTitle(next, isPrivateAddr, hops + 1).then(resolve);
      }
      const every = parseInt(r.headers['icy-metaint'], 10);
      if (r.statusCode !== 200 || !every || every > 1e6) { r.resume(); return finish(null); }
      let buf = Buffer.alloc(0);
      r.on('data', c => {
        buf = Buffer.concat([buf, c]);
        if (buf.length <= every) return;
        const len = buf[every] * 16;
        if (len === 0) return finish('');
        if (buf.length < every + 1 + len) return;
        const raw = buf.subarray(every + 1, every + 1 + len);
        let meta = raw.toString('utf8');
        if (meta.includes('�')) meta = raw.toString('latin1');
        meta = meta.replace(/\0+$/, '');
        const m = meta.match(/StreamTitle='(.*?)';/s);
        finish(m ? m[1].trim() : '');
      });
      r.on('error', () => finish(null)); r.on('end', () => finish(null));
    });
    rq.on('timeout', () => finish(null)); rq.on('error', () => finish(null));
  });
}

// Turn a stream title into artist + song, dropping station names, adverts and blanks
function parseTitle(t, station) {
  t = String(t || '').trim();
  if (!t) return null;
  // Some stations send key="value" pairs
  const kv = k => { const m = t.match(new RegExp(k + '="([^"]*)"', 'i')); return m ? m[1].trim() : ''; };
  let artist = '', title = '';
  if (/\b(title|artist)="/i.test(t)) { artist = kv('artist'); title = kv('title'); }
  else {
    const i = t.indexOf(' - ');
    if (i > 0) { artist = t.slice(0, i).trim(); title = t.slice(i + 3).trim(); } else title = t;
  }
  const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const st = norm(station || '');
  const both = norm(artist + title);
  if (!both || (st && (both === st || norm(title) === st || norm(artist) === st && !title))) return null;
  if (/^(advert|advertisement|commercial|ad break|adbreak|jingle|news|unknown|n\/a|-|live)$/i.test(title) && !artist) return null;
  if (/^(advert|commercial)/i.test(artist + ' ' + title)) return null;
  return { artist, title };
}

async function itunesArt(artist, title) {
  const k = (artist + '|' + title).toLowerCase();
  if (artCache.has(k)) return artCache.get(k);
  const j = await getJson('https://itunes.apple.com/search?media=music&entity=song&limit=1&country=GB&term=' + encodeURIComponent((artist + ' ' + title).trim()), 6000);
  const r = j && j.results && j.results[0];
  const art = r && r.artworkUrl100 ? r.artworkUrl100.replace(/100x100bb/, '300x300bb') : '';
  if (artCache.size > 300) artCache.clear();
  artCache.set(k, art);
  return art;
}

module.exports = function radioNow({ isPrivateAddr }) {
  return async function nowPlaying(url, name) {
    if (!url) return null;
    const key = url + '|' + (name || '');
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 15000) return hit.value;
    let value = null;
    const svc = bbcService(url, name);
    if (svc) value = await bbcNow(svc);
    else {
      const t = await icyTitle(url, isPrivateAddr);
      const p = parseTitle(t, name);
      if (p) value = { ...p, art: p.artist ? await itunesArt(p.artist, p.title) : '', from: 'stream' };
    }
    if (cache.size > 100) cache.clear();
    cache.set(key, { at: Date.now(), value });
    return value;
  };
};
module.exports._test = { bbcService, parseTitle, icyTitle };
