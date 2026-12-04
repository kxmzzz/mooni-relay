const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlayStats, periodInfo, periodOf, shiftPeriod } = require('../playstats');

const UID = '123456789012345';
const sessions = { good: { uid: UID }, other: { uid: '999999999999' } };
// 2026-12-05 12:00 เวลาไทย
const NOW = Date.UTC(2026, 11, 5, 5, 0, 0);

function make(opts = {}) {
  const ps = createPlayStats({
    verifySession: (t) => sessions[t] || null,
    isUplimit: async (uid) => uid === UID,
    now: () => NOW,
    ...opts,
  });
  return { ps };
}

const body = (over = {}) => ({
  uid: UID, token: 'good', name: 'Rage_B', tiktok: 'thisisboyd', live: true,
  active: [{ id: 'up_laundry', n: 'UP-LAUNDRY' }],
  days: {
    '2026-12-01': { thisisboyd: { 'mn-run': { n: 'MN-RUN', ms: 180000, coins: 2500 } } },
    '2026-12-05': { thisisboyd: { up_laundry: { n: 'UP-LAUNDRY', ms: 300000, coins: 6000 } } },
  },
  ...over,
});

test('weeks follow the day of the month: 1-7, 8-14, 15-21, 22-28, 29-end', () => {
  assert.equal(periodOf('week', '2026-12-07'), '2026-12-w1');
  assert.equal(periodOf('week', '2026-12-08'), '2026-12-w2');
  assert.equal(periodOf('week', '2026-12-31'), '2026-12-w5');
  assert.equal(periodInfo('week', '2026-12-w1').label, '1/12/2569 - 7/12/2569');
  assert.equal(periodInfo('week', '2026-12-w5').label, '29/12/2569 - 31/12/2569');
  assert.equal(periodInfo('week', '2027-02-w5'), null);            // ก.พ. 28 วัน ไม่มีสัปดาห์ที่ 5
  assert.equal(periodInfo('month', '2026-12').label, '1/12/2569 - 31/12/2569');
  assert.equal(shiftPeriod('week', '2026-12-w1', -1), '2026-11-w5');
  assert.equal(shiftPeriod('week', '2027-02-w4', 1), '2027-03-w1');
  assert.equal(shiftPeriod('week', '2027-03-w1', -1), '2027-02-w4');
  assert.equal(shiftPeriod('month', '2026-12', 1), '2027-01');
});

test('rejects a bad session, another uid and non-Uplimit members', async () => {
  const { ps } = make();
  assert.equal((await ps.ingest(body({ token: 'nope' }))).code, 401);
  assert.equal((await ps.ingest(body({ token: 'other' }))).code, 401);
  sessions.other2 = { uid: '999999999999' };
  assert.equal((await ps.ingest(body({ uid: '999999999999', token: 'other2' }))).code, 403);
});

test('a week row matches the sheet layout and re-sending does not double count', async () => {
  const { ps } = make();
  assert.equal((await ps.ingest(body())).code, 200);
  assert.equal((await ps.ingest(body())).code, 200);   // ส่งซ้ำ = ทับ ไม่บวก
  const rep = await ps.report('week', '2026-12-w1');
  assert.equal(rep.rows.length, 1);
  const r = rep.rows[0];
  assert.equal(r.discord, 'Rage_B');
  assert.equal(r.tiktok, '@thisisboyd');
  assert.deepEqual(r.games['mn-run'], { ms: 180000, coins: 2500 });
  assert.deepEqual(r.games.up_laundry, { ms: 300000, coins: 6000 });
  assert.equal(r.coins, 8500);
  assert.equal(r.playing, true);
  assert.equal(rep.live[0].games[0], 'UP-LAUNDRY');
});

test('without a store, closing the game keeps the data (memory is the store)', async () => {
  const { ps } = make();
  await ps.ingest(body({ active: [] }));   // ไม่มีเกมเปิด → flush ทันที
  await ps.flush();
  const rep = await ps.report('week', '2026-12-w1');
  assert.equal(rep.rows.length, 1);
  assert.equal(rep.rows[0].coins, 8500);
  assert.equal(rep.rows[0].playing, false);
});

test('month sums the weeks; other weeks stay out', async () => {
  const { ps } = make();
  await ps.ingest(body());
  await ps.ingest(body({ days: { '2026-11-30': { thisisboyd: { 'mn-run': { n: 'MN-RUN', ms: 60000, coins: 10 } } } } }));
  assert.equal((await ps.report('month', '2026-12')).rows[0].coins, 8500);
  assert.equal((await ps.report('week', '2026-11-w5')).rows[0].coins, 10);
  assert.equal((await ps.report('week', '2026-12-w2')).rows.length, 0);
});

test('ignores future days and junk keys', async () => {
  const { ps } = make();
  const out = await ps.ingest(body({ days: {
    '2026-12-06': { thisisboyd: { x: { ms: 1, coins: 1 } } },
    'bad': {},
    '2026-12-02': { 'Bad Handle!': { x: { ms: 1, coins: 1 } }, ok: { 'bad id!': { ms: 1 } } },
  } }));
  assert.equal(out.body.saved, 0);
});

test('writes to the store in batches and reads it back', async () => {
  const store = new Map();
  const upstash = async ([cmd, key, ...rest]) => {
    if (cmd === 'HSET') { const h = store.get(key) || new Map(); for (let i = 0; i < rest.length; i += 2) h.set(rest[i], rest[i + 1]); store.set(key, h); return { result: rest.length / 2 }; }
    if (cmd === 'HGETALL') return { result: [...(store.get(key) || new Map())].flat() };
    if (cmd === 'GET') return { result: store.get(key) ?? null };
    if (cmd === 'SET') { store.set(key, rest[0]); return { result: 'OK' }; }
    return { result: null };
  };
  const a = make({ upstash });
  await a.ps.ingest(body());
  await a.ps.flush();
  assert.equal(store.get('mooni:play:2026-12').size, 2);
  assert.equal(JSON.parse(store.get('mooni:play:users').get(UID)).name, 'Rage_B');
  const b = make({ upstash });   // เซิร์ฟเวอร์รีสตาร์ท
  const rep = await b.ps.report('week', '2026-12-w1');
  assert.equal(rep.rows[0].discord, 'Rage_B');
  assert.equal(rep.rows[0].coins, 8500);
});

test('sheet key is checked against the SHA-256 only', () => {
  const crypto = require('node:crypto');
  const key = 'secret-sheet-key';
  const { ps } = make({ sheetKeyHash: crypto.createHash('sha256').update(key).digest('hex') });
  assert.equal(ps.sheetKeyOk(key), true);
  assert.equal(ps.sheetKeyOk('wrong'), false);
  assert.equal(ps.sheetKeyOk(''), false);
  assert.equal(make().ps.sheetKeyOk(key), false);   // ไม่ได้ตั้งค่า = ปิด
});

test('sheet data: last 4 weeks + last 2 months, rows without uid', async () => {
  const { ps } = make();
  await ps.ingest(body());
  await ps.ingest(body({ days: { '2026-11-24': { thisisboyd: { 'mn-run': { n: 'MN-RUN', ms: 60000, coins: 10 } } } } }));
  const d = await ps.sheetData();
  assert.deepEqual(d.weeks.map((w) => w.period), ['2026-11-w3', '2026-11-w4', '2026-11-w5', '2026-12-w1']);
  assert.deepEqual(d.months.map((m) => m.period), ['2026-11', '2026-12']);
  assert.deepEqual(d.weeks[1].rows, [{ discord: 'Rage_B', tiktok: '@thisisboyd', games: { 'mn-run': { ms: 60000, coins: 10 } } }]);
  assert.equal(d.weeks[3].label, '1/12/2569 - 7/12/2569');
  assert.equal(d.weeks[3].rows[0].games.up_laundry.coins, 6000);
  assert.equal(d.months[1].rows[0].discord, 'Rage_B');
});
