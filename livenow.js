/**
 * LIVE NOW — ช่องที่กำลังไลฟ์ผ่าน Mooni ตอนนี้
 *
 *   POST /live/now {uid, token, view, me}
 *     me   = {tiktok, nick, avatar, viewers}  กำลังไลฟ์ (แอปส่งซ้ำทุก ~30 วิ) · {off:true} = ลงไลฟ์แล้ว เอาออกทันที · ไม่ส่ง = แค่ขอดู
 *     view = true → คืนรายชื่อทั้งหมด · ไม่งั้นคืนแค่จำนวน (ตัวเลขข้างเมนู)
 *
 * เก็บในหน่วยความจำอย่างเดียว: relay รีสตาร์ท แอปที่ไลฟ์อยู่ส่งมาใหม่ภายในครึ่งนาที
 * แอปปิด/เน็ตหลุดไม่ได้บอกลา → หายเองเมื่อเงียบเกิน TTL
 */
const TTL_MS = 100000;
const PER_USER = 4;             // บัญชี Discord เดียวใช้หลายเครื่องได้ แต่ไม่เกินเท่านี้ช่อง
const MAX = 2000;
const NAME_RE = /^[a-z0-9._]{2,24}$/;
const PIC_RE = /^https:\/\/[a-z0-9.-]+\.(tiktokcdn(-[a-z0-9]+)?|ibyteimg|byteimg|ibytedtos|muscdn)\.com\//i;

function createLiveNow({ verifySession, now = Date.now } = {}) {
  const rooms = new Map();      // `${uid}|${tiktok}` → {uid, tiktok, nick, avatar, viewers, at}

  const sweep = () => { for (const [k, r] of rooms) if (now() - r.at > TTL_MS) rooms.delete(k); };
  const drop = (uid, tiktok) => rooms.delete(`${uid}|${tiktok}`);

  function put(uid, me) {
    const tiktok = String(me.tiktok || '').trim().replace(/^@/, '').toLowerCase();
    if (!NAME_RE.test(tiktok)) return;
    if (me.off) return void drop(uid, tiktok);
    const key = `${uid}|${tiktok}`;
    rooms.delete(key);
    const mine = [...rooms.entries()].filter(([, r]) => r.uid === uid);
    if (mine.length >= PER_USER) rooms.delete(mine[0][0]);
    if (rooms.size >= MAX) return;
    const pic = String(me.avatar || '');
    rooms.set(key, {
      uid, tiktok, at: now(),
      nick: String(me.nick || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) || tiktok,
      avatar: pic.length < 1500 && PIC_RE.test(pic) ? pic : '',
      viewers: Math.min(1e8, Math.max(0, Math.floor(Number(me.viewers) || 0))),
    });
  }

  /** ช่องเดียวกันเปิดสองเครื่อง = โชว์ครั้งเดียว (ตัวที่ส่งมาล่าสุด) · คนดูเยอะอยู่บน */
  function list(uid) {
    const by = new Map();
    for (const r of rooms.values()) if (!by.has(r.tiktok) || by.get(r.tiktok).at <= r.at) by.set(r.tiktok, r);
    return [...by.values()].sort((a, b) => b.viewers - a.viewers || a.tiktok.localeCompare(b.tiktok))
      .map((r) => ({ tiktok: r.tiktok, nick: r.nick, avatar: r.avatar, viewers: r.viewers, me: r.uid === uid }));
  }

  function handle(b = {}) {
    const s = verifySession(b.token);
    if (!s || !s.uid || String(s.uid) !== String(b.uid)) return { code: 401, body: { ok: false, error: 'ต้องล็อกอินก่อน' } };
    sweep();
    if (b.me && typeof b.me === 'object') put(String(s.uid), b.me);
    const all = list(String(s.uid));
    return { code: 200, body: b.view ? { ok: true, n: all.length, list: all } : { ok: true, n: all.length } };
  }

  return { handle };
}

module.exports = { createLiveNow, TTL_MS };
