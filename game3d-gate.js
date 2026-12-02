/**
 * ด่านเกม GAME 3D ฝั่ง relay — ของจริงที่ปลอมไม่ได้ (ฝั่งแอป/เกมเชื่อแค่ลายเซ็นจากที่นี่)
 *
 *   POST /game3d/ticket    {uid, token, game, nonce}  → ตั๋วที่เซ็นด้วย RSA (เกมตรวจด้วย public key ที่ฝังในเกม)
 *   POST /game3d/download  {uid, token, tag, name}    → ลิงก์โหลดไฟล์จาก repo ส่วนตัว (หมดอายุเองในไม่กี่นาที)
 *        tag game3d-*  = ไฟล์เกม GAME 3D → ต้องมียศ GAME 3D
 *        tag แมพ Minecraft (candy-*, server-farmer-* ฯลฯ) → ต้องมียศของแมพนั้น (ยศชื่อเดียวกับไอดีแมพ)
 *
 * ทุกทางต้องมีบัตรผ่าน Discord ที่ยังไม่หมดอายุ + ยศที่ยังใช้ได้ (เช็คสดเหมือน /auth/recheck)
 *
 * รูปแบบตั๋ว (ข้อความที่ถูกเซ็น — ห้ามเปลี่ยน ไม่งั้นเกมที่ปล่อยไปแล้วจะตรวจไม่ผ่าน):
 *   mooni-ticket|1|<game id>|<discord uid>|<nonce ที่เกมสุ่มมา>|<หมดอายุ ms>
 *   ลายเซ็น = RSA PKCS#1 v1.5 + SHA-256 (Godot Crypto.verify รองรับแบบนี้)
 */
const crypto = require('crypto');

const TICKET_TTL_MS = 10 * 60 * 1000;
const GAME_RE = /^[a-z0-9_]{1,40}$/;
const NONCE_RE = /^[a-f0-9]{32,64}$/;
const GAME3D_TAG_RE = /^game3d-[a-z0-9.-]{1,60}$/;
// แมพ Minecraft: tag ของ release -> ยศที่ต้องมี (parkour ต้องตามด้วยตัวเลข ไม่งั้นจะไปจับ parkourv2)
const MAP_TAGS = [
  [/^candy-[\d.]{1,20}$/, 'candy'],
  [/^server-farmer-[\d.]{1,20}$/, 'farmer'],
  [/^server-diamond-[\d.]{1,20}$/, 'diamond'],
  [/^server-parkour-[\d.]{1,20}$/, 'parkour'],
  [/^server-parkourv2-[\d.]{1,20}$/, 'parkourv2'],
  [/^server-speedrun-[\d.]{1,20}$/, 'speedrun'],
];
/** ยศที่ต้องมีเพื่อโหลด tag นี้ ('' = ไม่ใช่ไฟล์ที่ให้โหลดผ่านทางนี้) */
function roleForTag(tag) {
  if (GAME3D_TAG_RE.test(tag)) return 'game3d';
  const hit = MAP_TAGS.find(([re]) => re.test(tag));
  return hit ? hit[1] : '';
}
const NAME_RE = /^[\w.-]{1,80}$/;
const DENIED = 'ต้องมียศ GAME 3D หรือยศสมาชิก Uplimit — ทักแอดมินขอยศ';
const MAP_DENIED = 'ต้องมียศของแมพนี้ (หรือยศหมดอายุแล้ว) — ทักแอดมินขอยศ';

/** env เก็บ PEM ได้ทั้งแบบตรง ๆ, แบบที่ขึ้นบรรทัดเป็น \n, หรือ base64 ของทั้งไฟล์ (สะดวกตอนวางใน Render) */
function readPem(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const pem = s.includes('BEGIN') ? s.replace(/\\n/g, '\n') : Buffer.from(s, 'base64').toString('utf8');
  try { return crypto.createPrivateKey(pem); } catch { return null; }
}

function createGame3dGate({ verifySession, roleOk, privateKey, ghToken, repo, fetchImpl = fetch, now = Date.now }) {
  const releases = new Map();   // tag -> { at, data } — ไม่ต้องถาม GitHub ทุกครั้งที่มีคนกดโหลด

  async function authorize(data, role = 'game3d') {
    const uid = String(data.uid || '');
    const session = verifySession(String(data.token || ''));
    if (!session || !uid || session.uid !== uid) return { code: 401, body: { ok: false, reason: 'session', error: 'ล็อกอิน Discord ใหม่ในแอป Mooni' } };
    let ok = false;
    try { ok = await roleOk(uid, session, role); } catch { ok = false; }
    if (!ok) return { code: 403, body: { ok: false, reason: 'no_role', error: role === 'game3d' ? DENIED : MAP_DENIED } };
    return null;
  }

  async function ticket(data) {
    if (!privateKey) return { code: 503, body: { ok: false, error: 'GAME3D_TICKET_KEY is not configured' } };
    const game = String(data.game || '');
    const nonce = String(data.nonce || '').toLowerCase();
    if (!GAME_RE.test(game) || !NONCE_RE.test(nonce)) return { code: 400, body: { ok: false, error: 'bad ticket request' } };
    const denied = await authorize(data);
    if (denied) return denied;
    const exp = now() + TICKET_TTL_MS;
    const payload = ['mooni-ticket', '1', game, String(data.uid), nonce, String(exp)].join('|');
    const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), privateKey).toString('base64');
    return { code: 200, body: { ok: true, payload, sig, exp } };
  }

  async function gh(pathname, accept) {
    return fetchImpl(`https://api.github.com/repos/${repo}${pathname}`, {
      headers: { Authorization: `Bearer ${ghToken}`, 'User-Agent': 'mooni-relay', Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
  }

  async function releaseOf(tag) {
    const hit = releases.get(tag);
    if (hit && now() - hit.at < 5 * 60 * 1000) return hit.data;
    const r = await gh(`/releases/tags/${encodeURIComponent(tag)}`, 'application/vnd.github+json');
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('GitHub ' + r.status);
    const data = await r.json();
    releases.set(tag, { at: now(), data });
    return data;
  }

  async function download(data) {
    if (!ghToken || !repo) return { code: 503, body: { ok: false, error: 'GAME3D_GH_TOKEN is not configured' } };
    const tag = String(data.tag || '');
    const name = String(data.name || '');
    const role = roleForTag(tag);
    if (!role || !NAME_RE.test(name)) return { code: 400, body: { ok: false, error: 'bad download request' } };
    const denied = await authorize(data, role);
    if (denied) return denied;
    const rel = await releaseOf(tag);
    const asset = rel && (rel.assets || []).find((a) => a.name === name);
    if (!asset) return { code: 404, body: { ok: false, error: 'ไม่พบไฟล์เกม' } };
    // GitHub ตอบ 302 ไปลิงก์ที่เซ็นแล้ว (อายุสั้น) — ส่งลิงก์นั้นให้แอปโหลดตรง ไม่ต้องผ่าน relay
    const r = await gh(`/releases/assets/${asset.id}`, 'application/octet-stream');
    const url = r.headers.get('location');
    if (!url) return { code: 502, body: { ok: false, error: 'GitHub ' + r.status } };
    return { code: 200, body: { ok: true, url, size: asset.size } };
  }

  /** ตั้ง env ครบไหม (โชว์ใน /health — ไม่มีข้อมูลลับ) */
  const configured = () => ({ ticket: !!privateKey, download: !!(ghToken && repo) });

  return { ticket, download, configured };
}

module.exports = { createGame3dGate, readPem, roleForTag, TICKET_TTL_MS };
