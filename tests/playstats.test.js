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

test('posts the finished week and month once, after 9am the next day', async () => {
  let now = Date.UTC(2026, 11, 7, 10, 0);   // 7 ธ.ค. 17:00 ไทย — สัปดาห์ยังไม่จบ
  const posts = [];
  const ps = createPlayStats({
    verifySession: (t) => sessions[t] || null, isUplimit: async () => true, channelId: '1578474315031126107',
    postDiscord: async (c, payload) => { posts.push({ c, payload }); return { ok: true }; },
    now: () => now,
  });
  await ps.ingest(body());
  assert.deepEqual(await ps.autoPost(), []);
  now = Date.UTC(2026, 11, 8, 1, 0);       // 8 ธ.ค. 08:00 ไทย — ยังไม่ 9 โมง
  assert.deepEqual(await ps.autoPost(), []);
  now = Date.UTC(2026, 11, 8, 2, 30);      // 8 ธ.ค. 09:30 ไทย
  const done = await ps.autoPost();
  assert.deepEqual(done.map((d) => d.tag), ['week:2026-12-w1']);
  assert.equal(posts[0].c, '1578474315031126107');
  assert.equal(posts[0].payload.embeds[0].title, '📊 ครบสัปดาห์ที่ 1 ของเดือนธันวาคม 2569 แล้ว มาดูผลลัพธ์กัน!');
  assert.match(posts[0].payload.embeds[0].description, /^📅 วันที่ 1 ธ\.ค\. 2569 ถึง 7 ธ\.ค\. 2569\n/);
  assert.match(posts[0].payload.embeds[0].description, /Rage_B\*\* @thisisboyd — UP-LAUNDRY 5 นาที \/ 6,000 เพชร · MN-RUN 3 นาที \/ 2,500 เพชร/);
  assert.deepEqual(await ps.autoPost(), []);   // ไม่โพสต์ซ้ำ
  now = Date.UTC(2027, 0, 1, 3, 0);        // 1 ม.ค. 10:00 ไทย → จบสัปดาห์ 29–31 ธ.ค. + จบเดือน ธ.ค.
  assert.deepEqual((await ps.autoPost()).map((d) => d.tag), ['week:2026-12-w5', 'month:2026-12']);
  assert.equal(posts[1].payload.embeds[0].title, '📊 ครบสัปดาห์ที่ 5 ของเดือนธันวาคม 2569 แล้ว มาดูผลลัพธ์กัน!');
  assert.equal(posts[2].payload.embeds[0].title, '📊 ครบเดือนธันวาคม 2569 แล้ว มาดูผลลัพธ์กัน!');
  assert.match(posts[2].payload.embeds[0].description, /วันที่ 1 ธ\.ค\. 2569 ถึง 31 ธ\.ค\. 2569/);
  const test = await ps.postReport('week', '2026-12-w1', { test: true });
  assert.equal(test.ok, true);
  assert.match(posts[3].payload.embeds[0].title, /ทดสอบ/);
});

test('post shows the date range, total diamonds and the top games by diamonds and hours', async () => {
  const posts = [];
  const { ps } = make({ channelId: '1', postDiscord: async (c, payload) => { posts.push(payload); return { ok: true }; } });
  await ps.ingest(body());
  const rep = await ps.report('week', '2026-12-w1');
  assert.equal(rep.topCoins.name, 'UP-LAUNDRY');
  assert.equal(rep.topMs.name, 'UP-LAUNDRY');
  await ps.postReport('week', '2026-12-w1');
  const e = posts[0].embeds[0];
  assert.match(e.description, /วันที่ 1 ธ\.ค\. 2569 ถึง 7 ธ\.ค\. 2569/);
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.equal(f['💎 เพชรรวม'], '8,500');
  assert.equal(f['🏆 เกมที่เพชรเยอะสุด'], 'UP-LAUNDRY — 6,000 เพชร');
  assert.equal(f['🕒 เกมที่ชั่วโมงเยอะสุด'], 'UP-LAUNDRY — 5 นาที');
  assert.equal(f['👑 คนที่ทำเพชรเยอะสุด'], 'Rage_B @thisisboyd — 8,500 เพชร');
  const d = await ps.sheetData();
  assert.equal(d.weeks[3].summary.topCoins.name, 'UP-LAUNDRY');
  assert.equal(d.weeks[3].toTh, '7/12/2569');
});

test('post links the Google Sheet the script reported (and ignores other URLs)', async () => {
  const posts = [];
  const { ps } = make({ channelId: '1', postDiscord: async (c, payload) => { posts.push(payload); return { ok: true }; } });
  await ps.postReport('week', '2026-12-w1');
  assert.equal(posts[0].components, undefined);                  // ยังไม่รู้ลิงก์ = ไม่มีปุ่ม
  assert.equal(await ps.setSheetUrl('https://evil.example/x'), false);
  const url = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=777';
  assert.equal(await ps.setSheetUrl(url), true);
  assert.equal(await ps.setSheetUrl(url), false);                // ไม่เปลี่ยน ไม่เขียนซ้ำ
  await ps.postReport('week', '2026-12-w1');
  const btn = posts[1].components[0].components[0];
  assert.equal(btn.style, 5);
  assert.equal(btn.url, url);
  assert.equal(btn.label, 'เปิด Google Sheet');
  assert.equal(posts[1].embeds[0].url, url);
});

test('admin correction sets the period total, survives app re-sends, later gifts still add, month follows', async () => {
  const { ps } = make();
  const lunar = (coins) => body({ days: { '2026-12-03': { thisisboyd: { up_boxsmash: { n: 'UP-BOXSMASH', ms: 116 * 60000, coins } } } } });
  await ps.ingest(lunar(23799));
  const out = await ps.adjust('week', '2026-12-w1', '@ThisIsBoyd', 'up-boxsmash', 2104);
  assert.equal(out.ok, true);
  assert.equal(out.before, 23799);
  assert.equal(out.after, 2104);
  const coinsOf = async (range, period) => (await ps.report(range, period)).rows[0].games.up_boxsmash.coins;
  assert.equal(await coinsOf('week', '2026-12-w1'), 2104);
  await ps.ingest(lunar(23799));                       // แอปส่งยอดเดิม (ที่ยังรวมของทดสอบ) มาทับ
  assert.equal(await coinsOf('week', '2026-12-w1'), 2104);
  await ps.ingest(lunar(23799 + 500));                 // ของขวัญจริงเข้ามาเพิ่ม 500
  assert.equal(await coinsOf('week', '2026-12-w1'), 2604);
  assert.equal(await coinsOf('month', '2026-12'), 2604);
  const rep = await ps.report('week', '2026-12-w1');
  assert.equal(rep.totals.coins, 6000 + 2500 + 2604 - 6000 - 2500);   // แถวนี้มีแค่ BOXSMASH ในรอบนี้
  assert.equal((await ps.adjust('week', '2026-12-w1', 'thisisboyd', 'UP-BOXSMASH', 2604)).before, 2604);   // แก้ซ้ำได้
  assert.equal((await ps.adjust('week', '2026-12-w1', 'nobody', 'UP-BOXSMASH', 1)).ok, false);
  assert.equal((await ps.adjust('week', '2026-12-w1', 'thisisboyd', 'UP-BOXSMASH', -5)).ok, false);
});
