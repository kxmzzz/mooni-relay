/**
 * กันล็อกอินพังเพราะพร็อกซี่ดิสคอร์ด (DISCORD_API_BASE) ล่ม
 *
 * เคยเกิดจริง 2026-11-30: โฮสต์ฟรีของพร็อกซี่ตอบ 429 "This site has reached its hosting allowance"
 * → relay เช็คยศไม่ได้ → ทุกคนล็อกอินแอปไม่ได้ทั้งที่มียศ
 *
 * ตัวนี้ครอบ fetch: คำขอที่ยิงไปพร็อกซี่ ถ้าคำตอบ "ไม่ใช่ของดิสคอร์ดจริง"
 * (ต่อไม่ติด / 5xx / error ที่ไม่ใช่ JSON ของดิสคอร์ด) จะยิงตรงไป discord.com แทน
 * แล้วข้ามพร็อกซี่ไปสักพัก (ไม่ต้องเสียเวลารอมันพังซ้ำทุกคำขอ)
 * คำตอบ error ที่เป็น JSON ของดิสคอร์ดจริง (เช่น 404 ไม่ใช่สมาชิก) ส่งกลับตามเดิม
 */
const DIRECT_BASE = 'https://discord.com/api';
const SKIP_MS = 10 * 60 * 1000;

/** คำตอบนี้มาจากดิสคอร์ดจริงไหม — error ของดิสคอร์ดเป็น JSON เสมอ (มี message/code หรือ retry_after) */
async function isProxyFailure(res) {
  if (res.ok) return false;
  if (res.status >= 500) return true;
  let d = null;
  try { d = JSON.parse(await res.clone().text()); } catch { return true; }
  return !d || typeof d !== 'object' || !('message' in d || 'code' in d || 'retry_after' in d || 'error' in d);
}

function installDiscordProxyFallback(customBase, { directBase = DIRECT_BASE, log = console.log, skipMs = SKIP_MS } = {}) {
  const base = String(customBase || '').replace(/\/$/, '');
  const state = { skipUntil: 0, fallbacks: 0, lastReason: '', lastAt: 0 };
  if (!base) return state;
  const orig = globalThis.fetch;

  globalThis.fetch = async function fetchWithDiscordFallback(input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
    if (!url || !url.startsWith(base + '/')) return orig(input, init);
    const direct = directBase + url.slice(base.length);
    if (Date.now() < state.skipUntil) return orig(direct, init);

    let reason = '';
    try {
      const res = await orig(url, init);
      if (!(await isProxyFailure(res))) return res;
      reason = 'HTTP ' + res.status;
    } catch (e) {
      reason = 'network: ' + String(e?.message || e).slice(0, 80);
    }
    state.skipUntil = Date.now() + skipMs;
    state.fallbacks += 1;
    state.lastReason = reason;
    state.lastAt = Date.now();
    log('[discord] พร็อกซี่ใช้ไม่ได้ (' + reason + ') → ยิงตรง discord.com แทน ' + Math.round(skipMs / 60000) + ' นาที');
    return orig(direct, init);
  };
  return state;
}

module.exports = { installDiscordProxyFallback, isProxyFailure };
