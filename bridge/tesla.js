'use strict';
/*
 * Car Hub – Tesla Fleet API support for the bridge.
 *  - Keeps the Tesla sign-in on this PC (tokens renewed here, one renewal at a time).
 *  - Hosts the app's public key at /.well-known/appspecific/com.tesla.3p.public-key.pem
 *  - Reads car data and nearby Superchargers directly from the Fleet API.
 *  - Sends car commands through Tesla's signing proxy (tesla-http-proxy), which it runs itself.
 *  - Sends destinations with the "share" (navigation_request) command.
 * Settings in config.json: teslaClientId, teslaClientSecret, teslaDomain
 * Optional: teslaVin, teslaRegion ("eu" default, or "na"), teslaProxyPath
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');

module.exports = function createTesla({ DIR, config, log, httpError, readBody, send }) {
  const TDIR = path.join(DIR, 'tesla');
  try { fs.mkdirSync(TDIR, { recursive: true }); } catch {}
  const STATE_FILE = path.join(TDIR, 'tesla.json');
  const FLEET_KEY = path.join(TDIR, 'fleet-key.pem');
  const PUBLIC_KEY = path.join(TDIR, 'public-key.pem');
  const TLS_KEY = path.join(TDIR, 'tls-key.pem');
  const TLS_CERT = path.join(TDIR, 'tls-cert.pem');
  const PROXY_PORT = Number(config.teslaProxyPort) || 4443;

  const BASE = config.teslaApiBase || (config.teslaRegion === 'na'
    ? 'https://fleet-api.prd.na.vn.cloud.tesla.com'
    : 'https://fleet-api.prd.eu.vn.cloud.tesla.com');
  const AUTHORIZE = config.teslaAuthorizeUrl || 'https://auth.tesla.com/oauth2/v3/authorize';
  const TOKEN = config.teslaTokenUrl || 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
  const SCOPES = 'openid offline_access user_data vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds';

  const enabled = () => !!(config.teslaClientId && config.teslaClientSecret && config.teslaDomain);
  const domain = () => String(config.teslaDomain || '').replace(/^https?:\/\//, '').replace(/[/:].*$/, '').toLowerCase();
  const redirectUri = () => 'https://' + domain() + '/tesla/callback';
  const pairUrl = () => 'https://tesla.com/_ak/' + domain();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  let st = {};
  try { st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  const save = () => { try { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); } catch {} };

  /* ---------- Keys ---------- */
  function ensureKeys() {
    if (fs.existsSync(FLEET_KEY) && fs.existsSync(PUBLIC_KEY)) return;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    fs.writeFileSync(FLEET_KEY, privateKey.export({ type: 'sec1', format: 'pem' }));
    fs.writeFileSync(PUBLIC_KEY, publicKey.export({ type: 'spki', format: 'pem' }));
    log('Tesla: created the app key pair (tesla\\fleet-key.pem stays private on this PC).');
  }
  function ensureTls() {
    if (fs.existsSync(TLS_KEY) && fs.existsSync(TLS_CERT)) return true;
    let selfsigned;
    try { selfsigned = require('selfsigned'); }
    catch { log('Tesla: run "npm.cmd install" in the bridge folder to enable car commands.'); return false; }
    const pems = selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
      days: 3650, keySize: 2048, algorithm: 'sha256',
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] }],
    });
    fs.writeFileSync(TLS_KEY, pems.private);
    fs.writeFileSync(TLS_CERT, pems.cert);
    return true;
  }

  /* ---------- Tesla's signing proxy (tesla-http-proxy) ---------- */
  let proxy = null, proxyLines = [];
  function proxyExe() {
    const c = [config.teslaProxyPath, path.join(TDIR, 'tesla-http-proxy.exe'), path.join(TDIR, 'tesla-http-proxy')].filter(Boolean);
    return c.find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  }
  function startProxy() {
    if (proxy) return true;
    if (!enabled()) return false;
    const exe = proxyExe();
    if (!exe || !ensureTls()) return false;
    ensureKeys();
    const p = spawn(exe, ['-tls-key', TLS_KEY, '-cert', TLS_CERT, '-key-file', FLEET_KEY, '-port', String(PROXY_PORT), '-host', '127.0.0.1'], { windowsHide: true });
    proxy = p;
    const keep = d => String(d).split(/\r?\n/).filter(Boolean).forEach(l => { proxyLines.push(l); if (proxyLines.length > 20) proxyLines.shift(); });
    p.stdout.on('data', keep); p.stderr.on('data', keep);
    p.on('error', e => { log('Tesla command proxy could not start: ' + e.message); });
    p.on('exit', code => {
      if (proxy === p) proxy = null;
      log('Tesla command proxy stopped (' + code + '). Last output: ' + (proxyLines.slice(-2).join(' | ') || 'none'));
      setTimeout(startProxy, 15000);
    });
    log('Tesla: command proxy started (' + exe + ').');
    return true;
  }
  function proxyRequest(p, method, token, body) {
    return new Promise((resolve, reject) => {
      const data = body ? Buffer.from(JSON.stringify(body)) : null;
      const req = https.request({
        hostname: '127.0.0.1', port: PROXY_PORT, path: p, method,
        ca: fs.readFileSync(TLS_CERT), servername: 'localhost', timeout: 90000,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': data.length } : {}) },
      }, res => {
        let s = ''; res.setEncoding('utf8');
        res.on('data', c => { s += c; });
        res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch {} resolve({ status: res.statusCode, json: j, text: s }); });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('timeout')));
      if (data) req.write(data);
      req.end();
    });
  }

  /* ---------- Sign-in ---------- */
  let renewing = null;
  async function accessToken() {
    if (!st.refresh_token) throw httpError(409, 'Tesla is not connected yet');
    if (st.access_token && Date.now() < (st.expires_at || 0)) return st.access_token;
    if (!renewing) renewing = (async () => {
      let r;
      try {
        r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: config.teslaClientId, refresh_token: st.refresh_token }) });
      } catch { throw httpError(502, "The PC can't reach Tesla right now"); }
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        if (r.status === 400 || r.status === 401) {
          log('Tesla sign-in was refused (' + r.status + '): ' + t.slice(0, 200));
          st.refresh_token = null; st.access_token = null; save();
          throw httpError(409, 'Tesla needs connecting again');
        }
        throw httpError(502, 'Tesla sign-in failed (' + r.status + ')');
      }
      const j = await r.json();
      st.access_token = j.access_token;
      st.expires_at = Date.now() + ((j.expires_in || 28800) - 300) * 1000;
      if (j.refresh_token) st.refresh_token = j.refresh_token;   // single use: always keep the newest
      save();
    })().finally(() => { renewing = null; });
    await renewing;
    return st.access_token;
  }

  async function registerPartner() {
    const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: config.teslaClientId, client_secret: config.teslaClientSecret,
        scope: 'openid vehicle_device_data vehicle_cmds vehicle_charging_cmds', audience: BASE }) });
    if (!r.ok) throw new Error('partner token ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const { access_token } = await r.json();
    const r2 = await fetch(BASE + '/api/1/partner_accounts', { method: 'POST',
      headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ domain: domain() }) });
    const t = await r2.text();
    if (!r2.ok) throw new Error('register ' + r2.status + ' ' + t.slice(0, 300));
    st.registered = domain(); save();
    log('Tesla: app registered for ' + domain() + '.');
  }

  /* ---------- Fleet API ---------- */
  async function fleet(p, method = 'GET', body) {
    const tok = await accessToken();
    let r;
    try {
      r = await fetch(BASE + p, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined });
    } catch { throw httpError(502, "The PC can't reach Tesla right now"); }
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
    if (r.status === 401) { st.expires_at = 0; save(); }
    return { status: r.status, json: j, text: t };
  }
  const why = r => (r.json && (r.json.error_description || r.json.error || (r.json.response && r.json.response.reason))) || ('status ' + r.status);

  async function vin() {
    if (config.teslaVin) return config.teslaVin;
    if (st.vin) return st.vin;
    const r = await fleet('/api/1/vehicles');
    if (r.status !== 200) throw httpError(502, 'Could not list your Tesla vehicles (' + why(r) + ')');
    const v = (r.json.response || [])[0];
    if (!v) throw httpError(404, 'No vehicles found on this Tesla account');
    st.vin = v.vin; st.vname = v.display_name; save();
    return v.vin;
  }
  async function vehicleState(v) {
    const r = await fleet('/api/1/vehicles/' + v);
    return r.json && r.json.response ? r.json.response.state : null;
  }
  async function wake(v) {
    if (await vehicleState(v) === 'online') return;
    await fleet('/api/1/vehicles/' + v + '/wake_up', 'POST');
    for (let i = 0; i < 18; i++) {
      await sleep(2000);
      if (await vehicleState(v) === 'online') return;
    }
    throw httpError(504, "The car didn't wake up — try again in a moment");
  }

  /* ---------- Car data (cached; Tesla limits data requests per day) ---------- */
  let cache = null, cacheAt = 0;
  function summarise(d) {
    const cs = d.charge_state || {}, cl = d.climate_state || {}, vs = d.vehicle_state || {}, ds = d.drive_state || {}, gs = d.gui_settings || {};
    const km = /km/i.test(gs.gui_distance_units || '');
    const dist = mi => (mi == null ? null : Math.round(km ? mi * 1.609344 : mi));
    const mins = cs.minutes_to_full_charge != null ? cs.minutes_to_full_charge
      : (cs.time_to_full_charge ? Math.round(cs.time_to_full_charge * 60) : null);
    if (d.display_name) st.vname = d.display_name;
    return {
      name: d.display_name || vs.vehicle_name || st.vname || 'Tesla', asleep: false, at: Date.now(),
      battery: cs.battery_level != null ? cs.battery_level : cs.usable_battery_level,
      range: dist(cs.battery_range), unit: km ? 'km' : 'mi',
      charging: { state: cs.charging_state || null, limit: cs.charge_limit_soc, minutesToFull: mins, power: cs.charger_power, portOpen: !!cs.charge_port_door_open },
      climate: { on: !!cl.is_climate_on, inside: cl.inside_temp, outside: cl.outside_temp, set: cl.driver_temp_setting,
        min: cl.min_avail_temp || 15, max: cl.max_avail_temp || 28, seatL: cl.seat_heater_left || 0, seatR: cl.seat_heater_right || 0,
        wheel: !!cl.steering_wheel_heater, fahrenheit: gs.gui_temperature_units === 'F' },
      locked: vs.locked, sentry: !!vs.sentry_mode, odometer: dist(vs.odometer), software: vs.car_version || null,
      location: ds.latitude != null ? { lat: ds.latitude, lon: ds.longitude } : null,
      driving: !!(ds.shift_state && ds.shift_state !== 'P'),
      heading: ds.heading != null ? ds.heading : null, speed: ds.speed != null ? ds.speed : null,
      // Extra state for the "All controls" section of the Car panel
      x: {
        frunk: vs.ft, boot: vs.rt, windowsOpen: !!(vs.fd_window || vs.fp_window || vs.rd_window || vs.rp_window),
        sunroof: !!(d.vehicle_config || {}).sun_roof_installed, valet: !!vs.valet_mode, homelink: !!vs.homelink_nearby,
        speedLimit: vs.speed_limit_mode ? { active: !!vs.speed_limit_mode.active, mph: vs.speed_limit_mode.current_limit_mph, min: vs.speed_limit_mode.min_limit_mph, max: vs.speed_limit_mode.max_limit_mph } : null,
        update: vs.software_update ? { status: vs.software_update.status || '', version: vs.software_update.version || '' } : null,
        bioweapon: !!cl.bioweapon_mode, cop: cl.cabin_overheat_protection || null, copTemp: cl.cop_activation_temperature || null,
        keeper: cl.climate_keeper_mode || 'off', defrost: !!cl.is_front_defroster_on || cl.defrost_mode > 0,
        seatRL: cl.seat_heater_rear_left || 0, seatRC: cl.seat_heater_rear_center || 0, seatRR: cl.seat_heater_rear_right || 0,
        rearSeats: !!(d.vehicle_config || {}).rear_seat_heaters, seatCooling: !!(d.vehicle_config || {}).has_seat_cooling,
        autoSeatL: !!cl.auto_seat_climate_left, autoSeatR: !!cl.auto_seat_climate_right, autoWheel: !!cl.auto_steering_wheel_heat, wheelLevel: cl.steering_wheel_heat_level,
        amps: cs.charge_current_request, ampsMax: cs.charge_current_request_max, chargeMode: cs.charge_limit_soc_std != null && cs.charge_limit_soc === cs.charge_limit_soc_max ? 'max' : 'standard',
        schedCharge: { on: cs.scheduled_charging_mode === 'StartAt', time: cs.scheduled_charging_start_time_minutes != null ? cs.scheduled_charging_start_time_minutes : null },
        schedDepart: { on: cs.scheduled_departure_time_minutes != null && cs.scheduled_charging_mode === 'DepartBy', time: cs.scheduled_departure_time_minutes != null ? cs.scheduled_departure_time_minutes : null },
        chargeSchedules: ((d.charge_schedule_data || {}).charge_schedules || []).map(c => ({ id: c.id, name: c.name || '', start: c.start_enabled ? c.start_time : null, end: c.end_enabled ? c.end_time : null, days: c.days_of_week, enabled: !!c.enabled, oneTime: !!c.one_time })),
        preconSchedules: ((d.preconditioning_schedule_data || {}).precondition_schedules || []).map(c => ({ id: c.id, name: c.name || '', time: c.precondition_time, days: c.days_of_week, enabled: !!c.enabled, oneTime: !!c.one_time })),
        volume: vs.media_info ? vs.media_info.audio_volume : null, volumeMax: vs.media_info ? vs.media_info.audio_volume_max : 11,
        nowPlaying: vs.media_info ? [vs.media_info.now_playing_title, vs.media_info.now_playing_artist].filter(Boolean).join(' · ') : '',
      },
    };
  }
  async function vehicleData(force) {
    const v = await vin();
    if (!force && cache && Date.now() - cacheAt < 120000) return cache;
    const r = await fleet('/api/1/vehicles/' + v + '/vehicle_data?endpoints=' +
      encodeURIComponent('charge_state;climate_state;drive_state;location_data;vehicle_state;gui_settings;vehicle_config;charge_schedule_data;preconditioning_schedule_data'));
    if (r.status === 408) {                                  // asleep: keep the last known values
      cache = { ...(cache || { name: st.vname || 'Tesla' }), asleep: true, checkedAt: Date.now() };
      cacheAt = Date.now();
      return cache;
    }
    if (r.status !== 200 || !r.json || !r.json.response) throw httpError(502, 'Could not read the car (' + why(r) + ')');
    cache = summarise(r.json.response); cacheAt = Date.now(); save();
    return cache;
  }

  async function restCommand(cmd, body) {
    const v = await vin();
    await wake(v);
    const r = await fleet('/api/1/vehicles/' + v + '/command/' + cmd, 'POST', body);
    const resp = r.json && r.json.response;
    if (r.status === 200 && resp && (resp.result || OK_REASONS.test(resp.reason || ''))) { cacheAt = 0; return { ok: true, note: resp.reason || '', data: resp }; }
    const text = (r.json && (r.json.error || (resp && resp.reason))) || r.text || '';
    if (/vehicle_command_protocol|signed|unsigned/i.test(text)) throw httpError(502, 'Your car needs this command signed, and Tesla\'s proxy on the PC can\'t sign it yet');
    throw httpError(502, 'The car said: ' + (String(text).slice(0, 160) || ('error ' + r.status)));
  }

  /* ---------- Commands (signed through the proxy) ---------- */
  const num = (x, lo, hi) => Math.min(hi, Math.max(lo, Number(x)));
  const COMMANDS = {
    climate_on: ['auto_conditioning_start'],
    climate_off: ['auto_conditioning_stop'],
    set_temp: ['set_temps', p => ({ driver_temp: num(p.temp, 15, 28), passenger_temp: num(p.temp, 15, 28) })],
    seat_heater: ['remote_seat_heater_request', p => ({ seat_position: Number(p.seat) === 1 ? 1 : 0, level: Math.round(num(p.level, 0, 3)) })],
    wheel_heater: ['remote_steering_wheel_heater_request', p => ({ on: !!p.on })],
    charge_limit: ['set_charge_limit', p => ({ percent: Math.round(num(p.percent, 50, 100)) })],
    charge_start: ['charge_start'],
    charge_stop: ['charge_stop'],
    lock: ['door_lock'],
    unlock: ['door_unlock'],
  };
  // Every command on Tesla's Fleet API list can be sent as-is (simple values only)
  const TESLA_COMMANDS = new Set(('actuate_trunk add_charge_schedule add_precondition_schedule adjust_volume auto_conditioning_start auto_conditioning_stop ' +
    'cancel_software_update charge_max_range charge_port_door_close charge_port_door_open charge_standard charge_start charge_stop clear_pin_to_drive_admin ' +
    'door_lock door_unlock erase_user_data flash_lights guest_mode honk_horn media_next_fav media_next_track media_prev_fav media_prev_track ' +
    'media_toggle_playback media_volume_down media_volume_up navigation_gps_request navigation_request navigation_sc_request navigation_waypoints_request ' +
    'parental_controls_activate parental_controls_clear_pin_admin parental_controls_deactivate parental_controls_enable_setting parental_controls_set_speed_limit ' +
    'remote_auto_seat_climate_request remote_auto_steering_wheel_heat_climate_request remote_boombox remote_seat_cooler_request remote_seat_heater_request ' +
    'remote_start_drive remote_steering_wheel_heat_level_request remote_steering_wheel_heater_request remove_charge_schedule remove_precondition_schedule ' +
    'reset_pin_to_drive_pin reset_valet_pin schedule_software_update set_bioweapon_mode set_cabin_overheat_protection set_charge_limit set_charging_amps ' +
    'set_climate_keeper_mode set_cop_temp set_pin_to_drive set_preconditioning_max set_scheduled_charging set_scheduled_departure set_sentry_mode set_temps ' +
    'set_valet_mode set_vehicle_name speed_limit_activate speed_limit_clear_pin speed_limit_clear_pin_admin speed_limit_deactivate speed_limit_set_limit ' +
    'sun_roof_control trigger_homelink upcoming_calendar_entries window_control').split(' '));
  // These aren't signed by Tesla's proxy, so they go to Tesla's servers directly
  const REST_COMMANDS = new Set(['navigation_gps_request', 'navigation_sc_request', 'navigation_waypoints_request', 'upcoming_calendar_entries',
    'remote_boombox', 'sun_roof_control', 'remote_steering_wheel_heat_level_request', 'remote_auto_steering_wheel_heat_climate_request']);
  const cleanParams = p => {
    const out = {};
    for (const [k, v] of Object.entries(p || {})) if (/^[a-z_]{1,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) out[k] = typeof v === 'string' ? v.slice(0, 500) : v;
    return out;
  };
  const OK_REASONS = /already_set|is_charging|not_charging|complete|requested/;
  async function command(name, params) {
    const c = COMMANDS[name] || (TESLA_COMMANDS.has(name) ? [name, cleanParams] : null);
    if (!c) throw httpError(400, 'Unknown car command');
    if (REST_COMMANDS.has(c[0])) return restCommand(c[0], c[1] ? c[1](params || {}) : {});
    if (!startProxy()) throw httpError(501, 'Car controls need Tesla\'s command proxy on the PC — see "Tesla" in the setup guide');
    const v = await vin();
    await wake(v);
    const tok = await accessToken();
    const body = c[1] ? c[1](params || {}) : {};
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { r = await proxyRequest('/api/1/vehicles/' + v + '/command/' + c[0], 'POST', tok, body); break; }
      catch (e) { if (attempt) throw httpError(502, "Couldn't reach Tesla's command proxy on the PC"); await sleep(2000); }
    }
    // An older proxy that doesn't know a command: try Tesla's servers instead
    if (r.status === 400 && /invalid_command|not implemented|unrecognized/i.test(r.text || JSON.stringify(r.json || ''))) return restCommand(c[0], body);
    const resp = r.json && r.json.response;
    if (r.status === 200 && resp && (resp.result || OK_REASONS.test(resp.reason || ''))) {
      cacheAt = 0;
      return { ok: true, note: resp.reason || '' };
    }
    const text = (r.json && (r.json.error || (resp && resp.reason))) || r.text || '';
    if (/key|not paired|unknown.*public|unauthori[sz]ed|session/i.test(text)) {
      throw httpError(403, 'The car hasn\'t accepted the hub\'s key yet — add it with the pairing link in the Car panel');
    }
    throw httpError(502, 'The car said: ' + (String(text).slice(0, 160) || ('error ' + r.status)));
  }

  async function navigate(b) {
    let share = b.text ? String(b.text) : '';
    if (b.lat != null && b.lon != null) share = (b.name ? b.name + '\n\n' : '') + 'https://maps.google.com/?q=' + Number(b.lat) + ',' + Number(b.lon);
    share = share.trim().slice(0, 500);
    if (!share) throw httpError(400, 'Nothing to navigate to');
    const v = await vin();
    await wake(v);
    const body = { type: 'share_ext_content_raw', locale: 'en-GB', timestamp_ms: String(Date.now()), value: { 'android.intent.extra.TEXT': share } };
    const r = await fleet('/api/1/vehicles/' + v + '/command/navigation_request', 'POST', body);
    if (r.status === 200 && r.json && r.json.response && r.json.response.result) return { ok: true };
    if (startProxy()) {                                    // some cars only accept it through the proxy
      const r2 = await proxyRequest('/api/1/vehicles/' + v + '/command/navigation_request', 'POST', await accessToken(), body).catch(() => null);
      if (r2 && r2.status === 200 && r2.json && r2.json.response && r2.json.response.result) return { ok: true };
    }
    throw httpError(502, "The car didn't accept the destination (" + why(r) + ')');
  }

  async function chargers() {
    const v = await vin();
    const r = await fleet('/api/1/vehicles/' + v + '/nearby_charging_sites?count=6&radius=50&detail=true');
    if (r.status === 408) throw httpError(409, 'The car is asleep — wake it to see nearby Superchargers');
    if (r.status !== 200 || !r.json) throw httpError(502, 'Could not get nearby Superchargers (' + why(r) + ')');
    const km = cache && cache.unit === 'km';
    const sc = ((r.json.response || {}).superchargers || []).map(s => ({
      name: s.name, dist: s.distance_miles != null ? Math.round((km ? s.distance_miles * 1.609344 : s.distance_miles) * 10) / 10 : null,
      unit: km ? 'km' : 'mi', free: s.available_stalls, total: s.total_stalls, closed: !!s.site_closed,
      lat: s.location ? s.location.lat : null, lon: s.location ? (s.location.long != null ? s.location.long : s.location.lon) : null,
    }));
    return { superchargers: sc };
  }

  /* ---------- Login flow ---------- */
  const pendingLogins = new Map();   // state → { ret, at }
  function loginRedirect(url, res) {
    if (!enabled()) throw httpError(501, 'Add teslaClientId, teslaClientSecret and teslaDomain to config.json first');
    const state = crypto.randomBytes(16).toString('hex');
    let ret = url.searchParams.get('return') || '';
    if (!/^https?:\/\//i.test(ret)) ret = '';
    pendingLogins.set(state, { ret, at: Date.now() });
    const q = new URLSearchParams({ response_type: 'code', client_id: config.teslaClientId, redirect_uri: redirectUri(),
      scope: SCOPES, state, prompt_missing_scopes: 'true', locale: 'en-GB' });
    res.writeHead(302, { Location: AUTHORIZE + '?' + q });
    res.end();
  }
  const page = (title, body) => '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<title>' + title + '</title><style>body{font-family:sans-serif;background:#0d0f12;color:#f2f4f7;max-width:640px;margin:60px auto;padding:0 20px;font-size:20px}' +
    'a{color:#1ed760}</style></head><body>' + body + '</body></html>';
  async function callback(url, res) {
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    const p = state && pendingLogins.get(state);
    if (!p || Date.now() - p.at > 15 * 60000) return send(res, 400, page('Tesla', '<h2>This sign-in link has expired</h2><p>Go back to the hub and tap Connect Tesla again.</p>'), 'text/html');
    pendingLogins.delete(state);
    if (!code) return send(res, 400, page('Tesla', '<h2>Tesla sign-in was cancelled</h2><p>' + (url.searchParams.get('error_description') || '') + '</p>'), 'text/html');
    const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: config.teslaClientId, client_secret: config.teslaClientSecret,
        code, audience: BASE, redirect_uri: redirectUri() }) });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      log('Tesla code exchange failed (' + r.status + '): ' + t.slice(0, 300));
      return send(res, 502, page('Tesla', '<h2>Tesla sign-in failed</h2><p>Check bridge.log on the PC for details.</p>'), 'text/html');
    }
    const j = await r.json();
    st.access_token = j.access_token; st.refresh_token = j.refresh_token;
    st.expires_at = Date.now() + ((j.expires_in || 28800) - 300) * 1000;
    st.vin = null; save();
    log('Tesla: signed in.');
    if (st.registered !== domain()) { try { await registerPartner(); } catch (e) { log('Tesla registration failed: ' + e.message); } }
    try { await vin(); } catch (e) { log('Tesla: ' + e.message); }
    startProxy();
    if (p.ret) { res.writeHead(302, { Location: p.ret + (p.ret.includes('?') ? '&' : '?') + 'tesla=connected' }); return res.end(); }
    return send(res, 200, page('Tesla', '<h2>✅ Tesla connected</h2><p>You can close this page and go back to the hub.</p>'), 'text/html');
  }

  /* ---------- HTTP routes ---------- */
  // Routes Tesla (or anyone) must reach without the bridge password
  async function handlePublic(req, res, url) {
    if (url.pathname === '/.well-known/appspecific/com.tesla.3p.public-key.pem') {
      if (!enabled()) { send(res, 404, 'Not found', 'text/plain'); return true; }
      ensureKeys();
      res.writeHead(200, { 'Content-Type': 'application/x-pem-file', 'Cache-Control': 'public, max-age=300' });
      res.end(fs.readFileSync(PUBLIC_KEY));
      return true;
    }
    if (url.pathname === '/tesla/callback') { await callback(url, res); return true; }
    return false;
  }
  // Routes that need the bridge password (checked by server.js first)
  async function handle(req, res, url) {
    const p = url.pathname;
    if (p === '/tesla/login') { loginRedirect(url, res); return true; }
    if (!p.startsWith('/api/tesla/')) return false;
    if (p === '/api/tesla/status') {
      send(res, 200, { configured: enabled(), connected: !!st.refresh_token, registered: st.registered === domain(),
        proxy: !!proxyExe(), proxyRunning: !!proxy, pairUrl: enabled() ? pairUrl() : null, vehicle: st.vname || null });
      return true;
    }
    if (!enabled()) throw httpError(501, 'Tesla isn\'t set up on the PC yet');
    if (p === '/api/tesla/vehicle' && req.method === 'GET') { send(res, 200, await vehicleData(url.searchParams.get('refresh') === '1')); return true; }
    if (p === '/api/tesla/wake' && req.method === 'POST') { await wake(await vin()); cacheAt = 0; send(res, 200, await vehicleData(true)); return true; }
    if (p === '/api/tesla/command' && req.method === 'POST') { const b = await readBody(req); send(res, 200, await command(b.cmd, b.params)); return true; }
    if (p === '/api/tesla/navigate' && req.method === 'POST') { send(res, 200, await navigate(await readBody(req))); return true; }
    if (p === '/api/tesla/chargers' && req.method === 'GET') { send(res, 200, await chargers()); return true; }
    if (p === '/api/tesla/register' && req.method === 'POST') { await registerPartner(); send(res, 200, { ok: true }); return true; }
    if (p === '/api/tesla/disconnect' && req.method === 'POST') {
      st = { registered: st.registered }; save(); cache = null;
      send(res, 200, { ok: true }); return true;
    }
    return false;
  }

  if (enabled()) {
    ensureKeys();
    log('Tesla: set up for ' + domain() + (st.refresh_token ? ' (signed in)' : ' (not signed in yet)') + '.');
    if (st.refresh_token) startProxy();
    if (!proxyExe()) log('Tesla: command proxy not found in the tesla folder — car data works, controls need it (see the setup guide).');
  }
  return { handlePublic, handle };
};
