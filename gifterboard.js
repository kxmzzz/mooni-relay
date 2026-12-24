/**
 * ท็อปคนส่งของขวัญรวมทั้งแอป Mooni (โอเวอร์เลย์ "ท็อป 3 Uplimit" + หน้าต่างดูท็อป) — ทุกเครื่องเห็นชุดเดียวกัน
 *
 *   POST /stats/gifters  แอปส่ง {uid, token, tiktok, days:{YYYY-MM-DD:{ช่อง:{ยูส:[ชื่อ, เพชร]}}}, faces:{ยูส:dataURI}, have:[รหัสรูปที่มีแล้ว], rev}
 *                        ตอบ   {ok, now, rev, week:{top,endsAt}, month:{top,endsAt}, faces:{รหัส:dataURI}, want:[ยูสที่ยังไม่มีรูป]}
 *                        อันดับไม่เปลี่ยนจาก rev ที่แอปมี = ตอบแค่ {ok, same:true, want} (ประหยัดเน็ต)
 *
 * ค่าในวัน = "ยอดสะสมของวันนั้น" ส่งซ้ำได้ ไม่บวกซ้ำ · ส่ง/ดูได้เฉพาะยศ Uplimit
 * สัปดาห์ = จันทร์ 00:00 · เดือน = วันที่ 1 00:00 (เวลาไทย) — ขึ้นรอบใหม่เริ่มนับใหม่เอง ไม่มีการล้างด้วยมือ
 *
 * Upstash: hash mooni:gifters:<วัน> field <uid>|<ช่อง> → [[ยูส,ชื่อ,เพชร]] · hash mooni:gifters:faces:<เดือน> ยูส → dataURI
 */
const crypto = require('crypto');

const DAY = 86400000;
const TH_OFFSET = 7 * 3600000;
const TTL_SEC = 45 * 86400;
const RELOAD_MS = 10 * 60000;    // วันนี้/เมื่อวาน อ่านจาก Upstash มารวมซ้ำ (ช่วง deploy มีสองโปรเซสเขียนพร้อมกันได้)
const FLUSH_MS = 2 * 60000;
const CACHE_MS = 3000;           // คำนวณอันดับซ้ำไม่ถี่กว่านี้
const BACK_DAYS = 7;             // รับยอดย้อนหลัง (เน็ตหลุดแล้วส่งตามมา)
const MAX_PEOPLE = 200;          // ต่อช่อง ต่อวัน
const SHOW = 10;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIKTOK_RE = /^[a-z0-9._-]{1,40}$/;
const UID_RE = /^\d{5,25}$/;
// รับเฉพาะรูปย่อที่ฝังมาในตัว ไม่รับลิงก์ (เครื่องอื่นจะได้ไม่ต้องไปเปิดลิงก์ที่คนอื่นส่งมา)
const FACE_RE = /^data:image\/webp;base64,[A-Za-z0-9+/]{20,24000}={0,2}$/;

const clip = (s, n = 40) => [...String(s ?? '').replace(/[\u0000-\u001f|]/g, '').trim()].slice(0, n).join('');
const coinsOf = (v) => Math.max(0, Math.min(1e9, Math.round(Number(v) || 0))) || 0;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const thDay = (t) => iso(t + TH_OFFSET);
const realDay = (d) => DAY_RE.test(d) && !Number.isNaN(Date.parse(d)) && iso(Date.parse(d)) === d;
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

/** วันแรกของรอบนี้ + เวลาที่รอบถัดไปเริ่ม */
function periodOf(kind, t) {
  const today = thDay(t);
  if (kind === 'month') {
    const [y, m] = today.split('-').map(Number);
    return { from: today.slice(0, 8) + '01', endsAt: Date.UTC(y, m, 1) - TH_OFFSET };
  }
  const d = Date.parse(today);
  const monday = d - ((new Date(d).getUTCDay() + 6) % 7) * DAY;
  return { from: iso(monday), endsAt: monday + 7 * DAY - TH_OFFSET };
}

function createGifterBoard({ upstash = null, verifySession, isUplimit, now = Date.now, log = console } = {}) {
  const days = new Map();       // วัน → { at, map: Map('uid|ช่อง' → Map(ยูส → [ชื่อ, เพชร])) }
  const dirty = new Map();      // วัน → Set('uid|ช่อง')
  const faces = new Map();      // เดือน → { map: Map(ยูส → dataURI), dirty: Set }
  let cache = null;
  let flushTimer = null;

  const hasStore = () => typeof upstash === 'function';
  async function redis(cmd) {
    const r = await upstash(cmd);
    if (r && r.error) throw new Error('upstash: ' + r.error);
    return r || {};
  }

  /** ยอดสะสมมีแต่เพิ่ม — ของเก่าที่มาทีหลังห้ามทับยอดที่มากกว่า · คืนค่า true = มีอะไรเปลี่ยน */
  function merge(rec, rows) {
    let changed = false;
    for (const [user, name, coins] of rows) {
      const old = rec.get(user);
      if (old && old[1] >= coins) continue;
      rec.set(user, [name || old?.[0] || user, coins]);
      changed = true;
    }
    return changed;
  }

  async function dayMap(day) {
    let d = days.get(day);
    const fresh = Date.parse(thDay(now())) - Date.parse(day) <= DAY;
    if (d && (!hasStore() || !fresh || now() - d.at < RELOAD_MS)) return d.map;
    const stored = hasStore() ? (await redis(['HGETALL', `mooni:gifters:${day}`])).result || [] : [];
    d = days.get(day) || { at: 0, map: new Map() };
    for (let i = 0; i < stored.length; i += 2) {
      let rows; try { rows = JSON.parse(stored[i + 1]); } catch { continue; }
      if (!Array.isArray(rows)) continue;
      if (!d.map.has(stored[i])) d.map.set(stored[i], new Map());
      merge(d.map.get(stored[i]), rows);
    }
    d.at = now();
    days.set(day, d);
    return d.map;
  }

  async function faceMap() {
    const month = thDay(now()).slice(0, 7);
    let f = faces.get(month);
    if (f) return f;
    const stored = hasStore() ? (await redis(['HGETALL', `mooni:gifters:faces:${month}`])).result || [] : [];
    f = faces.get(month) || { map: new Map(), dirty: new Set() };
    for (let i = 0; i < stored.length; i += 2) if (!f.map.has(stored[i])) f.map.set(stored[i], stored[i + 1]);
    // เดือนใหม่: ยกรูปที่มีอยู่มาใช้ต่อ (รายสัปดาห์คร่อมเดือนได้)
    for (const old of faces.values()) for (const [u, v] of old.map) if (!f.map.has(u)) { f.map.set(u, v); f.dirty.add(u); }
    faces.clear();
    faces.set(month, f);
    return f;
  }

  /* ---------- อันดับ ---------- */

  async function rank(kind) {
    const { from, endsAt } = periodOf(kind, now());
    const total = new Map();
    for (let t = Date.parse(from); t <= Date.parse(thDay(now())); t += DAY) {
      // ช่องเดียวกันเปิดสองเครื่อง = ของขวัญชุดเดียวกัน → ต่อช่องต่อวันใช้ยอดที่มากกว่าของแต่ละคน ไม่บวกซ้ำ
      const byChannel = new Map();
      for (const [field, rec] of await dayMap(iso(t))) {
        const ch = field.slice(field.indexOf('|') + 1);
        if (!byChannel.has(ch)) byChannel.set(ch, new Map());
        merge(byChannel.get(ch), [...rec].map(([u, [n, c]]) => [u, n, c]));
      }
      for (const rec of byChannel.values()) for (const [u, [n, c]] of rec) {
        const g = total.get(u) || { user: u, name: n, coins: 0 };
        g.name = n || g.name; g.coins += c;
        total.set(u, g);
      }
    }
    const top = [...total.values()].sort((a, b) => b.coins - a.coins || (a.user < b.user ? -1 : 1)).slice(0, SHOW);
    return { top, endsAt };
  }

  async function board() {
    if (cache && now() - cache.at < CACHE_MS && now() < cache.until) return cache.data;
    const f = (await faceMap()).map;
    const out = { week: await rank('week'), month: await rank('month') };
    const pics = {};
    const want = new Set();
    for (const k of ['week', 'month']) for (const g of out[k].top) {
      const v = f.get(g.user);
      g.face = v ? sha(v) : '';
      if (v) pics[g.face] = v; else want.add(g.user);
    }
    const data = { ...out, rev: sha(JSON.stringify(out)), pics, want: [...want] };
    cache = { at: now(), until: Math.min(out.week.endsAt, out.month.endsAt), data };
    return data;
  }

  /* ---------- แอปส่งมา + ขออันดับ (คำขอเดียวกัน) ---------- */

  async function handle(b) {
    const uid = String(b?.uid || '');
    if (!UID_RE.test(uid)) return { code: 400, body: { ok: false, error: 'bad uid' } };
    const s = verifySession(b.token);
    if (!s || String(s.uid) !== uid) return { code: 401, body: { ok: false, error: 'session' } };
    if (!(await isUplimit(uid))) return { code: 403, body: { ok: false, error: 'not_uplimit' } };

    const today = thDay(now());
    const oldest = iso(Date.parse(today) - BACK_DAYS * DAY);
    let changed = false;
    for (const [day, byTk] of Object.entries(b.days && typeof b.days === 'object' ? b.days : {}).slice(0, BACK_DAYS + 1)) {
      if (!realDay(day) || day > today || day < oldest || !byTk || typeof byTk !== 'object') continue;
      const map = await dayMap(day);
      for (const [tk, people] of Object.entries(byTk).slice(0, 5)) {
        if (!TIKTOK_RE.test(tk) || !people || typeof people !== 'object') continue;
        const rows = Object.entries(people)
          .map(([u, v]) => (Array.isArray(v) ? [clip(u).toLowerCase(), clip(v[0]), coinsOf(v[1])] : []))
          .filter((x) => x[0] && x[2] > 0).sort((x, y) => y[2] - x[2]).slice(0, MAX_PEOPLE);
        if (!rows.length) continue;
        const field = `${uid}|${tk === '-' ? '-' + uid : tk}`;   // ไม่รู้ชื่อช่อง → แยกตามคน
        if (!map.has(field)) map.set(field, new Map());
        if (!merge(map.get(field), rows)) continue;
        if (!dirty.has(day)) dirty.set(day, new Set());
        dirty.get(day).add(field);
        changed = true;
      }
    }
    if (changed) cache = null;

    // รูป: รับเฉพาะคนที่ติดอันดับอยู่และยังไม่มีรูป
    const sent = Object.entries(b.faces && typeof b.faces === 'object' ? b.faces : {}).slice(0, SHOW * 2);
    if (sent.length) {
      const want = new Set((await board()).want);
      const f = await faceMap();
      for (const [u, v] of sent) {
        const user = clip(u).toLowerCase();
        if (!want.has(user) || typeof v !== 'string' || !FACE_RE.test(v)) continue;
        f.map.set(user, v); f.dirty.add(user);
        cache = null; changed = true;
      }
    }
    if (changed) later();

    const d = await board();
    if (b.rev && b.rev === d.rev) return { code: 200, body: { ok: true, same: true, now: now(), want: d.want } };
    const have = new Set(Array.isArray(b.have) ? b.have.slice(0, 200).map(String) : []);
    return {
      code: 200,
      body: { ok: true, now: now(), rev: d.rev, week: d.week, month: d.month, want: d.want, faces: Object.fromEntries(Object.entries(d.pics).filter(([k]) => !have.has(k))) },
    };
  }

  /* ---------- เขียนลง Upstash ---------- */

  function later() {
    if (flushTimer || !hasStore()) return;
    flushTimer = setTimeout(() => { flushTimer = null; flush().catch((e) => { log.error?.('[gifterboard] flush:', e.message); later(); }); }, FLUSH_MS);
    flushTimer.unref?.();
  }

  async function flush() {
    if (!hasStore()) { dirty.clear(); return; }
    for (const [day, fields] of [...dirty]) {
      const list = [...fields];
      for (let i = 0; i < list.length; i += 20) {
        const part = list.slice(i, i + 20);
        for (const f of part) fields.delete(f);
        const args = part.flatMap((f) => [f, JSON.stringify([...days.get(day).map.get(f)].map(([u, [n, c]]) => [u, n, c]).sort((x, y) => y[2] - x[2]).slice(0, MAX_PEOPLE))]);
        try { await redis(['HSET', `mooni:gifters:${day}`, ...args]); }
        catch (e) { for (const f of part) fields.add(f); throw e; }
      }
      await redis(['EXPIRE', `mooni:gifters:${day}`, String(TTL_SEC)]);
      if (!fields.size) dirty.delete(day);
    }
    for (const [month, f] of faces) {
      if (!f.dirty.size) continue;
      const list = [...f.dirty].slice(0, 20);
      await redis(['HSET', `mooni:gifters:faces:${month}`, ...list.flatMap((u) => [u, f.map.get(u)])]);
      await redis(['EXPIRE', `mooni:gifters:faces:${month}`, String(TTL_SEC)]);
      for (const u of list) f.dirty.delete(u);
      if (f.dirty.size) later();
    }
    // วันที่พ้นเดือนนี้และสัปดาห์นี้ไปแล้ว ไม่ต้องค้างในหน่วยความจำ
    const keep = [periodOf('week', now()).from, periodOf('month', now()).from, iso(Date.parse(thDay(now())) - BACK_DAYS * DAY)].sort()[0];
    for (const day of days.keys()) if (day < keep && !dirty.has(day)) days.delete(day);
  }

  return { handle, board, flush };
}

module.exports = { createGifterBoard, periodOf };
