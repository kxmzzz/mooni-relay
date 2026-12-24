/**
 * สถิติเล่นเกมของสตรีมเมอร์ในสังกัด (ยศ Uplimit) — แอป Mooni ส่งมา → Google Sheet ของแอดมินดึงไปทุก 1 นาที
 *
 *   POST /stats/play    แอปส่ง {uid, token, name, tiktok, live, active:[{id,n}], days:{YYYY-MM-DD:{tiktok:{game:{n,ms,coins}}}}}
 *                       ค่าในวัน = "ยอดสะสมของวันนั้น" (ส่งซ้ำได้ ทับของเดิม ไม่บวกซ้ำ)
 *   GET  /stats/sheet   Apps Script ในชีต (sheet-sync.gs) ดึง 4 สัปดาห์ล่าสุด + 2 เดือนล่าสุด · header X-Sheet-Key
 *                       รหัสตรวจกับ SHA-256 ที่ฝังไว้ (repo เปิดสาธารณะได้ ไม่มีรหัสจริงในโค้ด)
 *
 * สัปดาห์ = ตามวันที่ของเดือน: 1–7, 8–14, 15–21, 22–28, 29–สิ้นเดือน (period เช่น 2026-12-w1) · เดือน = 2026-12
 * เก็บที่ Upstash: hash mooni:play:<YYYY-MM> field <uid>|<tiktok>|<day> → {g:{game:{n,ms,coins}}}
 *                 hash mooni:play:users uid → {name, tiktok, at} · key mooni:play:posted → [รายงานที่โพสต์แล้ว]
 *
 * Discord: จบสัปดาห์/จบเดือน → บอทโพสต์สรุป + ปุ่มลิงก์ Google Sheet เข้าห้อง channelId (หลัง 9 โมงเช้าวันถัดไป เวลาไทย)
 * เขียน Upstash รวบทุก 5 นาที (และทันทีที่ปิดเกม) · ไม่มี Upstash = เก็บในหน่วยความจำอย่างเดียว
 */
const crypto = require('crypto');

const TH_OFFSET = 7 * 3600000;
const FLUSH_MS = 5 * 60000;
const LIVE_MS = 3 * 60000;          // ส่งมาภายในเท่านี้ = ยังออนไลน์อยู่
const UPLIMIT_TTL = 30 * 60000;     // จำผลเช็คยศ Uplimit
const POST_HOUR_TH = 9;             // โพสต์สรุปของช่วงที่จบแล้ว หลัง 9 โมงเช้าวันถัดไป (เวลาไทย)
const MAX_POST_AGE_DAYS = 3;        // ช่วงที่จบไปนานกว่านี้ไม่ไล่โพสต์ย้อนหลัง

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIKTOK_RE = /^[a-z0-9._-]{1,40}$/;
const GAME_RE = /^[a-z0-9:_-]{1,40}$/;
const UID_RE = /^\d{5,25}$/;
const ADJ = 'adj';                  // field ยอดแก้โดยแอดมิน (uid ของแอปเป็นตัวเลขล้วน ไม่ชนกัน)

const clip = (s, n = 40) => String(s ?? '').replace(/[\u0000-\u001f|]/g, '').trim().slice(0, n);
const num = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
const pad = (n) => String(n).padStart(2, '0');

/** วันที่ตามเวลาไทย (YYYY-MM-DD) */
function thDay(ts) {
  const d = new Date(ts + TH_OFFSET);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();   // m = 1..12

/** ช่วงวันของ period → { range, period, from, to, label } */
function periodInfo(range, period) {
  if (range === 'month') {
    const m = /^(\d{4})-(\d{2})$/.exec(period || '');
    if (!m) return null;
    const y = +m[1], mo = +m[2];
    if (mo < 1 || mo > 12) return null;
    const last = daysInMonth(y, mo);
    return { range, period, month: `${y}-${pad(mo)}`, from: `${y}-${pad(mo)}-01`, to: `${y}-${pad(mo)}-${pad(last)}`, label: `1/${mo}/${y + 543} - ${last}/${mo}/${y + 543}`, fromTh: `1/${mo}/${y + 543}`, toTh: `${last}/${mo}/${y + 543}` };
  }
  const m = /^(\d{4})-(\d{2})-w([1-5])$/.exec(period || '');
  if (!m) return null;
  const y = +m[1], mo = +m[2], w = +m[3];
  if (mo < 1 || mo > 12) return null;
  const last = daysInMonth(y, mo);
  const a = (w - 1) * 7 + 1;
  const b = w === 5 ? last : w * 7;
  if (a > last) return null;
  return { range: 'week', period, month: `${y}-${pad(mo)}`, from: `${y}-${pad(mo)}-${pad(a)}`, to: `${y}-${pad(mo)}-${pad(b)}`, label: `${a}/${mo}/${y + 543} - ${b}/${mo}/${y + 543}`, fromTh: `${a}/${mo}/${y + 543}`, toTh: `${b}/${mo}/${y + 543}` };
}

/** period ที่มีวันนั้นอยู่ */
function periodOf(range, day) {
  const [y, mo, d] = day.split('-').map(Number);
  if (range === 'month') return `${y}-${pad(mo)}`;
  return `${y}-${pad(mo)}-w${Math.min(5, Math.floor((d - 1) / 7) + 1)}`;
}

/** period ก่อนหน้า / ถัดไป */
function shiftPeriod(range, period, dir) {
  const p = periodInfo(range, period);
  if (!p) return '';
  const [y, mo] = p.month.split('-').map(Number);
  if (range === 'month') {
    const t = new Date(Date.UTC(y, mo - 1 + dir, 1));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}`;
  }
  const w = +period.slice(-1);
  const lastW = daysInMonth(y, mo) > 28 ? 5 : 4;
  if (dir < 0 && w > 1) return `${p.month}-w${w - 1}`;
  if (dir > 0 && w < lastW) return `${p.month}-w${w + 1}`;
  const t = new Date(Date.UTC(y, mo - 1 + dir, 1));
  const ny = t.getUTCFullYear(), nm = t.getUTCMonth() + 1;
  return `${ny}-${pad(nm)}-w${dir < 0 ? (daysInMonth(ny, nm) > 28 ? 5 : 4) : 1}`;
}

/** ยอดรวมต่อเกม + เกมที่เพชรเยอะสุด / เปิดนานสุด (null = ไม่มีข้อมูล) */
function tops(games, rows) {
  const per = games.map((g) => ({ name: g.name, ms: 0, coins: 0 }));
  for (const r of rows) games.forEach((g, i) => { per[i].ms += r.games[g.id]?.ms || 0; per[i].coins += r.games[g.id]?.coins || 0; });
  const best = (k) => per.filter((x) => x[k] > 0).sort((a, b) => b[k] - a[k])[0] || null;
  return { perGame: per, topCoins: best('coins'), topMs: best('ms') };
}

/** ms → "2 ชม. 5 นาที" / "45 นาที" */
function hm(ms) {
  const m = Math.round((ms || 0) / 60000);
  const h = Math.floor(m / 60);
  return h ? `${h} ชม.${m % 60 ? ` ${m % 60} นาที` : ''}` : `${m} นาที`;
}

function createPlayStats({ upstash = null, verifySession, isUplimit, sheetKeyHash = '', channelId = '', postDiscord = null, now = Date.now, log = console } = {}) {
  const months = new Map();      // 'YYYY-MM' → { at, map: Map(field → rec) }
  const dirty = new Map();       // 'YYYY-MM' → Map(field → rec) รอเขียน Upstash
  const users = new Map();       // uid → { name, tiktok, at, live, active }
  const uplimitCache = new Map();
  let usersLoaded = false;

  const hasStore = () => typeof upstash === 'function';
  async function redis(cmd) {
    if (!hasStore()) return { result: null };
    const r = await upstash(cmd);
    if (r && r.error) throw new Error('upstash: ' + r.error);
    return r || {};
  }
  const pairs = (arr) => {
    const out = new Map();
    for (let i = 0; arr && i < arr.length; i += 2) { try { out.set(arr[i], JSON.parse(arr[i + 1])); } catch { /* ข้าม */ } }
    return out;
  };

  async function monthMap(month) {
    let m = months.get(month);
    if (!m || (hasStore() && now() - m.at > 60000)) {
      const stored = hasStore() ? pairs((await redis(['HGETALL', `mooni:play:${month}`])).result) : (m?.map || new Map());
      for (const [f, rec] of dirty.get(month) || []) stored.set(f, rec);   // ของที่ยังไม่ได้เขียนชนะ
      m = { at: now(), map: stored };
      months.set(month, m);
    }
    return m.map;
  }

  async function loadUsers() {
    if (usersLoaded || !hasStore()) return;
    for (const [uid, u] of pairs((await redis(['HGETALL', 'mooni:play:users'])).result)) {
      if (!users.has(uid)) users.set(uid, { name: u.name || '', tiktok: u.tiktok || '', at: u.at || 0, live: false, active: [] });
    }
    usersLoaded = true;
  }

  async function uplimitOk(uid) {
    const hit = uplimitCache.get(uid);
    if (hit && now() - hit.at < UPLIMIT_TTL) return hit.ok;
    const ok = !!(await isUplimit(uid));
    // ไม่ผ่านจำแค่ 2 นาที (เผื่อ Discord สะดุด) — ผ่านแล้วจำ 30 นาที
    uplimitCache.set(uid, { ok, at: ok ? now() : now() - UPLIMIT_TTL + 120000 });
    return ok;
  }

  /* ---------- รับข้อมูลจากแอป ---------- */

  async function ingest(body) {
    const b = body || {};
    const uid = String(b.uid || '');
    if (!UID_RE.test(uid)) return { code: 400, body: { error: 'bad uid' } };
    const s = verifySession(b.token);
    if (!s || String(s.uid) !== uid) return { code: 401, body: { error: 'session' } };
    if (!(await uplimitOk(uid))) return { code: 403, body: { error: 'not_uplimit' } };

    const tiktokNow = TIKTOK_RE.test(String(b.tiktok || '')) ? b.tiktok : '';
    const active = (Array.isArray(b.active) ? b.active : []).slice(0, 5)
      .filter((g) => GAME_RE.test(String(g?.id || ''))).map((g) => ({ id: g.id, n: clip(g.n) || g.id }));
    const prev = users.get(uid);
    const u = { name: clip(b.name) || prev?.name || uid, tiktok: tiktokNow || prev?.tiktok || '', at: now(), live: !!b.live, active };
    users.set(uid, u);

    const today = thDay(now());
    let n = 0;
    const days = b.days && typeof b.days === 'object' ? Object.entries(b.days).slice(0, 40) : [];
    for (const [day, byTiktok] of days) {
      if (!DAY_RE.test(day) || day > today || !byTiktok || typeof byTiktok !== 'object') continue;
      const month = day.slice(0, 7);
      for (const [tk, games] of Object.entries(byTiktok).slice(0, 5)) {
        if (!(TIKTOK_RE.test(tk) || tk === '-') || !games || typeof games !== 'object') continue;
        const g = {};
        for (const [id, c] of Object.entries(games).slice(0, 30)) {
          if (!GAME_RE.test(id) || !c) continue;
          g[id] = { n: clip(c.n) || id, ms: num(c.ms, 86400000), coins: num(c.coins, 1e10) };
        }
        if (!Object.keys(g).length) continue;
        const field = `${uid}|${tk}|${day}`;
        const rec = { g };
        if (!dirty.has(month)) dirty.set(month, new Map());
        dirty.get(month).set(field, rec);
        const m = months.get(month);
        if (m) m.map.set(field, rec);
        n++;
      }
    }
    if (!dirty.has('users')) dirty.set('users', new Map());
    dirty.get('users').set(uid, { name: u.name, tiktok: u.tiktok, at: u.at });
    // ปิดเกม/ไม่มีเกมเปิด = จบรอบ → เขียนลงที่เก็บเลย ไม่ต้องรอรอบ 5 นาที
    if (!active.length && n) flush().catch((e) => log.error?.('[playstats] flush:', e.message));
    return { code: 200, body: { ok: true, saved: n } };
  }

  async function flush() {
    if (!hasStore()) {
      // ไม่มี Upstash: หน่วยความจำคือที่เก็บจริง — ย้ายของรอเขียนเข้าตารางเดือน (ห้ามทิ้ง)
      for (const [key, map] of dirty) {
        if (key === 'users') continue;
        if (!months.has(key)) months.set(key, { at: now(), map: new Map() });
        for (const [f, v] of map) months.get(key).map.set(f, v);
      }
      dirty.clear();
      return;
    }
    for (const [key, map] of [...dirty]) {
      if (!map.size) { dirty.delete(key); continue; }
      const flat = [];
      for (const [f, v] of map) flat.push(f, JSON.stringify(v));
      const hash = key === 'users' ? 'mooni:play:users' : `mooni:play:${key}`;
      await redis(['HSET', hash, ...flat]);
      // ระหว่างเขียนอาจมีของใหม่เข้ามา — ลบเฉพาะ field ที่ยังเป็นค่าเดิม
      const cur = dirty.get(key);
      for (const [f, v] of map) if (cur && cur.get(f) === v) cur.delete(f);
      if (cur && !cur.size) dirty.delete(key);
    }
  }

  /* ---------- แอดมินแก้ยอดเพชร ----------
   * ตั้งยอดเพชรของ (ช่อง TikTok + เกม) ในช่วงนั้นให้เป็น coins — เก็บเป็น "ส่วนต่าง" ไว้คนละ field กับของแอป
   * แอปส่งยอดสะสมของวันมาทับเมื่อไหร่ ส่วนต่างก็ยังอยู่ · ของขวัญจริงที่เข้ามาหลังจากนี้บวกต่อได้ปกติ */
  async function adjust(range, period, tiktok, game, coins) {
    const p = periodInfo(range === 'month' ? 'month' : 'week', String(period || ''));
    if (!p) return { ok: false, error: 'ช่วงเวลาไม่ถูกต้อง' };
    const tk = String(tiktok || '').trim().replace(/^@/, '').toLowerCase();
    const want = String(game || '').trim().toLowerCase();
    const target = Number(coins);
    if (!tk || !want || !Number.isFinite(target) || target < 0) return { ok: false, error: 'ข้อมูลไม่ครบ (tiktok, game, coins)' };
    const map = await monthMap(p.month);
    let current = 0, last = null;
    for (const [field, rec] of map) {
      const parts = field.split('|');
      const adj = parts[0] === ADJ;
      const [uid, ftk, day] = adj ? parts.slice(1) : parts;
      if (ftk !== tk || day < p.from || day > p.to) continue;
      for (const [id, c] of Object.entries(rec.g || {})) {
        if (id.toLowerCase() !== want && String(c.n || '').trim().toLowerCase() !== want) continue;
        current += c.coins || 0;
        if (!adj && (!last || day > last.day)) last = { uid, day, id, n: c.n || id };
      }
    }
    if (!last) return { ok: false, error: 'ไม่พบข้อมูลของ @' + tk + ' เกม ' + game + ' ในช่วงนี้' };
    const delta = Math.round(target) - current;
    const field = `${ADJ}|${last.uid}|${tk}|${last.day}`;
    const old = map.get(field) || { g: {} };
    const rec = { g: { ...old.g, [last.id]: { n: last.n, ms: 0, coins: ((old.g[last.id] && old.g[last.id].coins) || 0) + delta } } };
    map.set(field, rec);
    if (!dirty.has(p.month)) dirty.set(p.month, new Map());
    dirty.get(p.month).set(field, rec);
    await flush();
    log.log?.(`[playstats] แก้ยอด @${tk} ${last.n} ${p.period}: ${current} → ${Math.round(target)}`);
    return { ok: true, period: p.period, tiktok: '@' + tk, game: last.n, before: current, after: Math.round(target) };
  }

  /* ---------- รายงาน ---------- */

  async function report(range, period) {
    const p = periodInfo(range === 'month' ? 'month' : 'week', period || periodOf(range === 'month' ? 'month' : 'week', thDay(now())));
    if (!p) return null;
    await loadUsers();
    const map = await monthMap(p.month);
    const rows = new Map();          // uid|tiktok → row
    const gameNames = {};
    const gameTotal = {};
    for (const [field, rec] of map) {
      // field จากแอป = uid|tiktok|day · ยอดแก้โดยแอดมิน = adj|uid|tiktok|day (coins เป็นส่วนต่าง ติดลบได้)
      const parts = field.split('|');
      const [uid, tk, day] = parts[0] === ADJ ? parts.slice(1) : parts;
      if (day < p.from || day > p.to) continue;
      const key = `${uid}|${tk}`;
      let row = rows.get(key);
      if (!row) {
        const u = users.get(uid) || {};
        row = { uid, discord: u.name || uid, tiktok: tk === '-' ? '' : '@' + tk, games: {}, ms: 0, coins: 0 };
        rows.set(key, row);
      }
      for (const [id, c] of Object.entries(rec.g || {})) {
        const cell = (row.games[id] ||= { ms: 0, coins: 0 });
        cell.ms += c.ms || 0; cell.coins += c.coins || 0;
        row.ms += c.ms || 0; row.coins += c.coins || 0;
        gameNames[id] = c.n || gameNames[id] || id;
        gameTotal[id] = (gameTotal[id] || 0) + (c.coins || 0) + (c.ms || 0) / 60000;
      }
    }
    // ยอดแก้ไม่ทำให้ติดลบ
    for (const row of rows.values()) {
      for (const cell of Object.values(row.games)) if (cell.coins < 0) cell.coins = 0;
      row.coins = Object.values(row.games).reduce((s, c) => s + c.coins, 0);
    }
    const games = Object.keys(gameNames).sort((a, b) => gameTotal[b] - gameTotal[a]).map((id) => ({ id, name: gameNames[id] }));
    const t = now();
    const live = [...users].filter(([, u]) => t - u.at < LIVE_MS && u.active.length)
      .map(([uid, u]) => ({ uid, discord: u.name, tiktok: u.tiktok ? '@' + u.tiktok : '', live: u.live, games: u.active.map((g) => g.n) }));
    const list = [...rows.values()].sort((a, b) => b.coins - a.coins || b.ms - a.ms);
    for (const r of list) r.playing = live.some((l) => l.uid === r.uid);
    return {
      range: p.range, period: p.period, label: p.label, from: p.from, to: p.to, fromTh: p.fromTh, toTh: p.toTh,
      prev: shiftPeriod(p.range, p.period, -1), next: shiftPeriod(p.range, p.period, 1),
      current: periodOf(p.range, thDay(t)), games, rows: list, live,
      totals: { ms: list.reduce((s, r) => s + r.ms, 0), coins: list.reduce((s, r) => s + r.coins, 0), streamers: new Set(list.map((r) => r.uid)).size },
      ...tops(games, list),
      updatedAt: t,
    };
  }

  /* ---------- Google Sheet ---------- */

  /** รหัสของชีตถูกไหม — เทียบ SHA-256 ของรหัสกับค่าที่ฝังไว้ */
  function sheetKeyOk(key) {
    const want = Buffer.from(String(sheetKeyHash || '').toLowerCase(), 'hex');
    if (want.length !== 32 || !key) return false;
    const got = crypto.createHash('sha256').update(String(key)).digest();
    return crypto.timingSafeEqual(got, want);
  }

  /** ข้อมูลให้ชีต: 4 สัปดาห์ล่าสุด (สัปดาห์ก่อน ๆ ได้ยอดที่แอปส่งมาช้า) · 2 เดือนล่าสุด */
  async function sheetData() {
    const today = thDay(now());
    const slim = (r) => ({
      period: r.period, label: r.label, fromTh: r.fromTh, toTh: r.toTh, games: r.games,
      summary: { coins: r.totals.coins, ms: r.totals.ms, streamers: r.totals.streamers, topCoins: r.topCoins, topMs: r.topMs },
      rows: r.rows.map((x) => ({ discord: x.discord, tiktok: x.tiktok, games: x.games })),
    });
    const lastN = async (range, n) => {
      const list = [periodOf(range, today)];
      while (list.length < n) list.unshift(shiftPeriod(range, list[0], -1));
      const out = [];
      for (const p of list) out.push(slim(await report(range, p)));
      return out;
    };
    return { updatedAt: now(), weeks: await lastN('week', 4), months: await lastN('month', 2) };
  }

  /* ---------- Discord: สรุปทุกสัปดาห์ / ทุกเดือน ---------- */

  const minutes = (ms) => Math.round((ms || 0) / 60000);
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');

  /* ลิงก์ Google Sheet — สคริปต์ในชีตบอกมาเองทุกรอบที่ดึงข้อมูล (header X-Sheet-Url) */
  const SHEET_URL_RE = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]{20,100}\/[\w?=#&/.-]{0,120}$/;
  let sheetUrl = null;
  async function getSheetUrl() {
    if (sheetUrl === null) { try { sheetUrl = String((await redis(['GET', 'mooni:play:sheeturl'])).result || ''); } catch { sheetUrl = ''; } }
    return sheetUrl;
  }
  async function setSheetUrl(url) {
    const u = String(url || '').trim();
    if (!SHEET_URL_RE.test(u) || u === (await getSheetUrl())) return false;
    sheetUrl = u;
    await redis(['SET', 'mooni:play:sheeturl', u]);
    return true;
  }

  const TH_MONTH = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
  const TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  /** "1/12/2569" → "1 ธ.ค. 2569" */
  const thDate = (s) => { const p = String(s || '').split('/'); return p.length === 3 ? p[0] + ' ' + (TH_MON[+p[1] - 1] || p[1]) + ' ' + p[2] : String(s || ''); };
  /** "ครบสัปดาห์ที่ 1 ของเดือนธันวาคม 2569 แล้ว มาดูผลลัพธ์กัน!" / "ครบเดือนธันวาคม 2569 แล้ว มาดูผลลัพธ์กัน!" */
  function headline(rep) {
    const p = String(rep.fromTh || '').split('/');
    const month = 'เดือน' + (TH_MONTH[+p[1] - 1] || '') + ' ' + (p[2] || '');
    const w = /-w(\d)$/.exec(rep.period || '');
    return 'ครบ' + (rep.range === 'month' || !w ? month : 'สัปดาห์ที่ ' + w[1] + ' ของ' + month) + ' แล้ว มาดูผลลัพธ์กัน!';
  }

  function discordMessage(rep, test, link = '') {
    const star = rep.rows[0] && rep.rows[0].coins > 0 ? rep.rows[0] : null;   // rows เรียงตามเพชรรวมแล้ว
    const lines = rep.rows.map((r, i) => {
      const parts = rep.games.filter((g) => r.games[g.id]).map((g) => g.name + ' ' + hm(r.games[g.id].ms) + ' / ' + fmt(r.games[g.id].coins) + ' เพชร');
      return '**' + (i + 1) + '. ' + r.discord + '** ' + r.tiktok + ' — ' + parts.join(' · ');
    });
    let desc = lines.join('\n');
    if (desc.length > 3800) desc = desc.slice(0, 3800).replace(/\n[^\n]*$/, '') + '\n… ดูทั้งหมดใน Google Sheet';
    return {
      embeds: [{
        color: 0x5865f2,
        title: (test ? '🧪 (ทดสอบ) ' : '📊 ') + headline(rep),
        description: '📅 วันที่ ' + thDate(rep.fromTh) + ' ถึง ' + thDate(rep.toTh) + '\n\n' + (desc || 'ช่วงนี้ยังไม่มีสตรีมเมอร์ยศ Uplimit เปิดเกมระหว่างไลฟ์'),
        fields: [
          { name: '💎 เพชรรวม', value: fmt(rep.totals.coins), inline: true },
          { name: '⏱️ ชั่วโมงรวม', value: hm(rep.totals.ms), inline: true },
          { name: '👥 สตรีมเมอร์', value: String(rep.totals.streamers), inline: true },
          { name: '🏆 เกมที่เพชรเยอะสุด', value: rep.topCoins ? rep.topCoins.name + ' — ' + fmt(rep.topCoins.coins) + ' เพชร' : '-', inline: true },
          { name: '🕒 เกมที่ชั่วโมงเยอะสุด', value: rep.topMs ? rep.topMs.name + ' — ' + hm(rep.topMs.ms) : '-', inline: true },
          { name: '👑 คนที่ทำเพชรเยอะสุด', value: star ? star.discord + (star.tiktok ? ' ' + star.tiktok : '') + ' — ' + fmt(star.coins) + ' เพชร' : '-', inline: true },
        ],
        footer: { text: 'Mooni · มูลค่าของขวัญ = เพชรตามราคาของขวัญ · นาที = เปิดเกมระหว่างไลฟ์' },
        ...(link ? { url: link } : {}),
      }],
      // ปุ่มลิงก์เปิด Google Sheet (มีเมื่อสคริปต์ในชีตเคยบอกลิงก์มาแล้ว)
      ...(link ? { components: [{ type: 1, components: [{ type: 2, style: 5, label: 'เปิด Google Sheet', emoji: { name: '📄' }, url: link }] }] } : {}),
    };
  }

  /** โพสต์รายงานของช่วงนั้นเข้า Discord (test = ป้าย "ทดสอบ" — ใช้ตอนลองส่งเอง) */
  async function postReport(range, period, { test = false } = {}) {
    if (!channelId || !postDiscord) return { ok: false, error: 'ยังไม่ได้ตั้งห้อง Discord / บอท' };
    await flush().catch(() => {});
    const rep = await report(range, period);
    if (!rep) return { ok: false, error: 'ช่วงเวลาไม่ถูกต้อง' };
    const out = await postDiscord(channelId, discordMessage(rep, test, await getSheetUrl()));
    return out && out.ok ? { ok: true, period: rep.period, rows: rep.rows.length } : { ok: false, error: (out && out.error) || 'โพสต์ไม่สำเร็จ' };
  }

  let posted = null;
  async function postedList() {
    if (posted) return posted;
    try { posted = JSON.parse((await redis(['GET', 'mooni:play:posted'])).result || '[]'); } catch { posted = []; }
    if (!Array.isArray(posted)) posted = [];
    return posted;
  }

  /** เรียกทุก ~10 นาที: สัปดาห์/เดือนที่จบเมื่อวาน → โพสต์ครั้งเดียว (หลัง 9 โมงเช้าเวลาไทย) */
  async function autoPost() {
    if (!channelId || !postDiscord) return [];
    const t = now();
    if (new Date(t + TH_OFFSET).getUTCHours() < POST_HOUR_TH) return [];
    const yesterday = thDay(t - 86400000);
    const list = await postedList();
    const done = [];
    for (const range of ['week', 'month']) {
      const period = periodOf(range, yesterday);
      const p = periodInfo(range, period);
      // ต้องจบแล้ว (วันสุดท้าย <= เมื่อวาน) และไม่เก่าเกิน — deploy ครั้งแรกไม่ไล่โพสต์ย้อนหลัง
      if (!p || p.to > yesterday || p.to < thDay(t - MAX_POST_AGE_DAYS * 86400000)) continue;
      const tag = range + ':' + period;
      if (list.includes(tag)) continue;
      const out = await postReport(range, period);
      if (out.ok) {
        posted = [...list, tag].slice(-60);
        await redis(['SET', 'mooni:play:posted', JSON.stringify(posted)]);
      }
      done.push({ tag, ...out });
    }
    return done;
  }

  return { ingest, flush, uplimitOk, report, adjust, sheetKeyOk, sheetData, setSheetUrl, discordMessage, postReport, autoPost, FLUSH_MS };
}

module.exports = { createPlayStats, periodInfo, periodOf, shiftPeriod, thDay };
