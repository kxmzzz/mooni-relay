const test = require('node:test');
const assert = require('node:assert/strict');
const { createGifterBoard, periodOf } = require('../gifterboard');

const A = '111111111111', B = '222222222222', OUT = '333333333333';
const th = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h - 7, mi);
const FACE = 'data:image/webp;base64,' + 'A'.repeat(40);

/** Upstash จำลอง */
function store() {
  const h = new Map();
  const fn = async ([cmd, key, ...a]) => {
    if (cmd === 'HGETALL') return { result: [...(h.get(key) || new Map())].flat() };
    if (cmd === 'HSET') { if (!h.has(key)) h.set(key, new Map()); for (let i = 0; i < a.length; i += 2) h.get(key).set(a[i], a[i + 1]); }
    return { result: 1 };
  };
  fn.h = h;
  return fn;
}
function make(opts = {}) {
  const clock = opts.clock || { t: th(2026, 12, 24, 20) };
  const gb = createGifterBoard({
    verifySession: (t) => ({ a: { uid: A }, b: { uid: B }, out: { uid: OUT } }[t] || null),
    isUplimit: async (uid) => uid !== OUT, now: () => clock.t, log: {}, upstash: opts.upstash,
  });
  const call = async (uid, token, days = {}, more = {}) => { clock.t += 4000; return gb.handle({ uid, token, days, ...more }); };
  return { gb, clock, call };
}
const names = (t) => t.top.map((g) => `${g.name}:${g.coins}`);

test('รอบ: จันทร์ 00:00 และวันที่ 1 เวลาไทย', () => {
  assert.deepEqual(periodOf('week', th(2026, 12, 27, 23, 59)), { from: '2026-12-21', endsAt: th(2026, 12, 28) });
  assert.deepEqual(periodOf('week', th(2026, 12, 28)), { from: '2026-12-28', endsAt: th(2027, 1, 4) });
  assert.deepEqual(periodOf('month', th(2026, 12, 31, 23, 59)), { from: '2026-12-01', endsAt: th(2027, 1, 1) });
});

test('เฉพาะยศ Uplimit', async () => {
  const { call } = make();
  assert.equal((await call(A, 'b')).code, 401);
  assert.equal((await call(OUT, 'out')).code, 403);
  assert.equal((await call('x', 'a')).code, 400);
});

test('รวมทุกช่อง ทุกเครื่องเห็นชุดเดียวกัน ส่งซ้ำไม่บวกซ้ำ', async () => {
  const { call } = make();
  const d = { '2026-12-24': { chana: { u1: ['หนึ่ง', 100], u2: ['สอง', 50] } } };
  await call(A, 'a', d); await call(A, 'a', d);
  const seenB = (await call(B, 'b', { '2026-12-24': { chanb: { u2: ['สอง', 200] } } })).body;
  assert.deepEqual(names(seenB.week), ['สอง:250', 'หนึ่ง:100']);
  const seenA = (await call(A, 'a')).body;
  assert.deepEqual(seenA.month, seenB.month);
  // สองคนเปิดช่องเดียวกัน = ของขวัญชุดเดียวกัน
  const same = (await call(B, 'b', { '2026-12-24': { chana: { u1: ['หนึ่ง', 100] } } })).body;
  assert.deepEqual(names(same.week), ['สอง:250', 'หนึ่ง:100']);
  // ยอดเก่ามาทีหลังไม่ทับ
  assert.deepEqual(names((await call(A, 'a', { '2026-12-24': { chana: { u1: ['หนึ่ง', 10] } } })).body.week), ['สอง:250', 'หนึ่ง:100']);
});

test('อันดับไม่เปลี่ยน = ตอบสั้น ๆ', async () => {
  const { call } = make();
  const one = (await call(A, 'a', { '2026-12-24': { c: { u: ['u', 5] } } })).body;
  const two = (await call(A, 'a', {}, { rev: one.rev })).body;
  assert.equal(two.same, true);
  assert.equal(two.week, undefined);
});

test('ขึ้นสัปดาห์ใหม่/เดือนใหม่เริ่มนับใหม่เอง', async () => {
  const { call, clock } = make();
  await call(A, 'a', { '2026-12-24': { c: { u: ['u', 5] } } });
  clock.t = th(2026, 12, 28, 0, 1);
  let r = (await call(A, 'a')).body;
  assert.deepEqual([names(r.week), names(r.month)], [[], ['u:5']]);
  await call(A, 'a', { '2026-12-31': { c: { u: ['u', 7] } } });   // วันในอนาคต ไม่รับ
  clock.t = th(2026, 12, 31, 12);
  await call(A, 'a', { '2026-12-31': { c: { u: ['u', 7] } } });
  clock.t = th(2027, 1, 1, 0, 1);
  r = (await call(A, 'a')).body;
  assert.deepEqual([names(r.week), names(r.month)], [['u:7'], []]);
  r = (await call(A, 'a', { '2026-12-20': { c: { u: ['u', 999] } } })).body;   // เก่าเกิน 7 วัน ไม่รับ
  assert.deepEqual(names(r.week), ['u:7']);
});

test('รูป: ขอเฉพาะคนติดอันดับที่ยังไม่มี รับแต่รูปฝัง และไม่ส่งซ้ำให้เครื่องที่มีแล้ว', async () => {
  const { call } = make();
  let r = (await call(A, 'a', { '2026-12-24': { c: { u: ['u', 5] } } })).body;
  assert.deepEqual(r.want, ['u']);
  r = (await call(A, 'a', {}, { faces: { u: 'https://evil.test/x.png', z: FACE } })).body;
  assert.deepEqual(r.want, ['u']);
  r = (await call(A, 'a', {}, { faces: { u: FACE } })).body;
  assert.deepEqual(r.want, []);
  const h = r.week.top[0].face;
  assert.equal(r.faces[h], FACE);
  assert.deepEqual((await call(B, 'b', {}, { have: [h] })).body.faces, {});
});

test('เครื่องกลางเปิดใหม่ ยอดกลับมาครบจากที่เก็บ', async () => {
  const upstash = store();
  const clock = { t: th(2026, 12, 24, 20) };
  const one = make({ upstash, clock });
  await one.call(A, 'a', { '2026-12-22': { c: { u: ['u', 5] } }, '2026-12-24': { c: { u: ['u', 6] } } });
  await one.call(A, 'a', {}, { faces: { u: FACE } });
  await one.gb.flush();
  const two = make({ upstash, clock });
  const r = (await two.call(B, 'b')).body;
  assert.deepEqual(names(r.month), ['u:11']);
  assert.equal(Object.values(r.faces)[0], FACE);
});
