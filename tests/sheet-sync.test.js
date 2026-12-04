// ทดสอบสคริปต์ Google Sheet (sheet-sync.gs) กับชีตจำลอง — หน้าตาเดียวกับ "ชีต3" ของแอดมิน
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'sheet-sync.gs'), 'utf8');

function fakeSheet(rows = []) {
  const g = rows.map((r) => r.slice());
  const cell = (r, c) => (g[r - 1] && g[r - 1][c - 1] !== undefined ? g[r - 1][c - 1] : '');
  const put = (r, c, v) => { while (g.length < r) g.push([]); const row = g[r - 1]; while (row.length < c) row.push(''); row[c - 1] = v; };
  const sh = {
    grid: g, merges: [], getSheetId: () => 777,
    getLastRow: () => { for (let r = g.length; r > 0; r--) if (g[r - 1].some((v) => v !== '' && v != null)) return r; return 0; },
    getLastColumn: () => Math.max(0, ...g.map((row) => { for (let c = row.length; c > 0; c--) if (row[c - 1] !== '' && row[c - 1] != null) return c; return 0; })),
    writes: 0,
    clear: () => { g.length = 0; sh.writes++; },
    autoResizeColumns: () => {},
    insertRowsBefore: (r, n) => { g.splice(r - 1, 0, ...Array.from({ length: n }, () => [])); },
    getRange: (r, c, nr = 1, nc = 1) => {
      const range = {
        getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => cell(r + i, c + j))),
        setValues: (vals) => { assert.equal(vals.length, nr); vals.forEach((row, i) => { assert.equal(row.length, nc); row.forEach((v, j) => put(r + i, c + j, v)); }); return range; },
        getValue: () => cell(r, c),
        setValue: (v) => { put(r, c, v); return range; },
        merge: () => { sh.merges.push([r, c, nr, nc]); return range; },
        setHorizontalAlignment: () => range,
        setFontWeight: () => range,
        setFontSize: () => range,
        setBackground: () => range,
      };
      return range;
    },
  };
  return sh;
}

function load({ sheets = {}, response }) {
  const triggers = [];
  const fetched = [];
  const ctx = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getUrl: () => 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit', getSheetByName: (n) => sheets[n] || null, insertSheet: (n) => (sheets[n] = fakeSheet()) }) },
    UrlFetchApp: { fetch: (url, opts) => { fetched.push({ url, opts }); return { getResponseCode: () => response.code || 200, getContentText: () => JSON.stringify(response.body) }; } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    Utilities: { formatDate: () => '5/12 01:30' },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ everyMinutes: (m) => ({ create: () => triggers.push({ getHandlerFunction: () => fn, m }) }) }) }),
    },
  };
  vm.createContext(ctx);
  const code = SRC.replace('{{RELAY}}', 'https://relay.test').replace('{{KEY}}', 'sheet-key-1');
  vm.runInContext(code + '\n;globalThis.__api = { setup, sync, stop };', ctx);
  return { api: ctx.__api, sheets, triggers, fetched };
}

const DATA = {
  updatedAt: 1796408000000,
  weeks: [
    { period: '2026-11-w4', label: '22/11/2569 - 28/11/2569', games: [{ id: 'up_laundry', name: 'UP-LAUNDRY' }],
      rows: [{ discord: 'NongPloy', tiktok: '@ploy_play', games: { up_laundry: { ms: 90 * 60000, coins: 22000 } } }] },
    { period: '2026-12-w1', label: '1/12/2569 - 7/12/2569',
      games: [{ id: 'up_laundry', name: 'UP-LAUNDRY' }, { id: 'up_flower', name: 'UP-FLOWER' }, { id: 'mn-run', name: 'MN-RUN' }, { id: 'mc:candy', name: 'MN CANDY BLOCK' }],
      rows: [
        { discord: 'Rage_B', tiktok: '@thisisboyd', games: { up_laundry: { ms: 87014, coins: 6000 }, 'mn-run': { ms: 60035, coins: 2500 } } },
        { discord: '=MintyLive', tiktok: '@minty.th', games: { up_flower: { ms: 76 * 60000, coins: 17050 } } },
        { discord: 'NongPloy', tiktok: '@ploy_play', games: { up_laundry: { ms: 62 * 60000, coins: 15320 }, 'mc:candy': { ms: 40 * 60000, coins: 3100 } } },
      ] },
  ],
  months: [],
};

// ชีต3 ตามภาพที่แอดมินส่งมา (มีแถวที่พิมพ์เองอยู่แล้ว 1 แถว + โน้ตคอลัมน์ J)
const sheet3 = () => fakeSheet([
  ['', '', '', 'MN-Run', '', 'UP-Laundry', '', 'UP-Flower', ''],
  ['ช่วงเวลา', 'บัญชี Discord', 'บัญชี Tiktok', 'นาที', 'มูลค่าของขวัญ', 'นาที', 'มูลค่าของขวัญ', 'นาที', 'มูลค่าของขวัญ'],
  ['1/12/2569 - 7/12/2569', 'Rage_B', '@thisisboyd', 3, 2500, 5, 6000, 0, 0, 'โน้ตของฉัน'],
]);

test('fills the existing ชีต3: same game columns, updates the matching row, new game appended', () => {
  const sh = sheet3();
  const { api, fetched } = load({ sheets: { 'ชีต3': sh }, response: { body: DATA } });
  api.sync();
  assert.equal(fetched[0].url, 'https://relay.test/stats/sheet');
  assert.equal(fetched[0].opts.headers['X-Sheet-Key'], 'sheet-key-1');
  assert.equal(fetched[0].opts.headers['X-Sheet-Url'], 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=777');
  const g = sh.grid;
  assert.equal(g[0][0], 'อัปเดต 5/12 01:30');
  assert.deepEqual(g[0].slice(3, 11), ['MN-Run', '', 'UP-Laundry', '', 'UP-Flower', '', '', 'MN CANDY BLOCK']);  // เกมใหม่ต่อจากคอลัมน์โน้ต
  assert.deepEqual(g[1].slice(10, 12), ['นาที', 'มูลค่าของขวัญ']);
  // แถว Rage_B เดิม เขียนทับในที่เดิม · โน้ต J3 ยังอยู่
  assert.deepEqual(g[2].slice(0, 12), ['1/12/2569 - 7/12/2569', 'Rage_B', '@thisisboyd', 1, 2500, 1, 6000, 0, 0, 'โน้ตของฉัน', 0, 0]);
  assert.equal(g.length, 6);
  assert.deepEqual(g[3].slice(0, 3), ['22/11/2569 - 28/11/2569', 'NongPloy', '@ploy_play']);
  assert.deepEqual(g[4].slice(0, 9), ['1/12/2569 - 7/12/2569', "'=MintyLive", '@minty.th', 0, 0, 0, 0, 76, 17050]);   // ชื่อขึ้นต้น = ไม่กลายเป็นสูตร
  assert.deepEqual(g[5].slice(0, 12), ['1/12/2569 - 7/12/2569', 'NongPloy', '@ploy_play', 0, 0, 62, 15320, 0, 0, '', 40, 3100]);
});

test('running again changes nothing and adds no rows', () => {
  const sh = sheet3();
  const { api } = load({ sheets: { 'ชีต3': sh }, response: { body: DATA } });
  api.sync();
  const once = JSON.stringify(sh.grid);
  api.sync();
  assert.equal(JSON.stringify(sh.grid), once);
});

test('creates the header on an empty tab', () => {
  const { api, sheets } = load({ response: { body: DATA } });
  api.sync();
  const g = sheets['ชีต3'].grid;
  assert.deepEqual(g[1].slice(0, 3), ['ช่วงเวลา', 'บัญชี Discord', 'บัญชี Tiktok']);
  assert.deepEqual(g[0].slice(3), ['UP-LAUNDRY', '', 'UP-FLOWER', '', 'MN-RUN', '', 'MN CANDY BLOCK']);
  assert.equal(g.length, 2 + 4);
});

test('setup leaves exactly one 1-minute trigger', () => {
  const { api, triggers } = load({ response: { body: DATA } });
  api.setup();
  api.setup();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].m, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'sync');
});

test('a wrong key fails loudly instead of wiping data', () => {
  const sh = sheet3();
  const before = JSON.stringify(sh.grid);
  const { api } = load({ sheets: { 'ชีต3': sh }, response: { code: 401, body: { error: 'bad key' } } });
  assert.throws(() => api.sync(), /relay 401/);
  assert.equal(JSON.stringify(sh.grid), before);
});

test('summary tab: one row per week/month with date range, totals and top games', () => {
  const data = JSON.parse(JSON.stringify(DATA));
  data.weeks[1].fromTh = '1/12/2569'; data.weeks[1].toTh = '7/12/2569';
  data.weeks[1].summary = { coins: 44470, ms: 239 * 60000, streamers: 3, topCoins: { name: 'UP-LAUNDRY', coins: 21320, ms: 0 }, topMs: { name: 'UP-FLOWER', coins: 0, ms: 76 * 60000 } };
  data.months = [{ label: '1/12/2569 - 31/12/2569', fromTh: '1/12/2569', toTh: '31/12/2569', games: [], rows: [], summary: { coins: 0, ms: 0, streamers: 0, topCoins: null, topMs: null } }];
  const { api, sheets } = load({ sheets: { 'ชีต3': sheet3() }, response: { body: data } });
  api.sync();
  api.sync();   // รอบสองไม่เพิ่มแถว
  const g = sheets['สรุป'].grid;
  assert.equal(g[0][0], 'ประเภท');
  assert.equal(g.length, 1 + 3);
  assert.deepEqual(g[2], ['สัปดาห์', '1/12/2569 - 7/12/2569', '1/12/2569', '7/12/2569', 44470, 3.98, 'UP-LAUNDRY', 21320, 'UP-FLOWER', 1.27, 3]);
  assert.deepEqual(g[3], ['เดือน', '1/12/2569 - 31/12/2569', '1/12/2569', '31/12/2569', 0, 0, '-', 0, '-', 0, 0]);
});

test('ชีต4: per-period blocks with Thai dates, each streamer top game, and top game/streamer at the end', () => {
  const data = JSON.parse(JSON.stringify(DATA));
  data.weeks[0].fromTh = '22/11/2569'; data.weeks[0].toTh = '28/11/2569';
  data.weeks[1].fromTh = '1/12/2569'; data.weeks[1].toTh = '7/12/2569';
  data.months = [{ period: '2026-12', label: '1/12/2569 - 31/12/2569', fromTh: '1/12/2569', toTh: '31/12/2569', games: [], rows: [] }];
  const { api, sheets } = load({ sheets: { 'ชีต3': sheet3() }, response: { body: data } });
  api.sync();
  const sh = sheets['ชีต4'];
  const g = sh.grid.map((r) => r.slice(0, 7));
  assert.deepEqual(g[0][0], 'สรุปสัปดาห์ วันที่ 1 ธ.ค. 2569 ถึง 7 ธ.ค. 2569');   // ล่าสุดก่อน
  assert.deepEqual(g[1], ['บัญชี Discord', 'บัญชี Tiktok', 'เกมที่เล่นเยอะสุด', 'เวลา', 'เพชรจากเกมนี้', 'เวลารวมทุกเกม', 'เพชรรวมทุกเกม']);
  assert.deepEqual(g[2], ['NongPloy', '@ploy_play', 'UP-LAUNDRY', '1 ชม. 2 นาที', 15320, '1 ชม. 42 นาที', 18420]);   // เรียงตามเพชรรวม
  assert.deepEqual(g[3], ["'=MintyLive", '@minty.th', 'UP-FLOWER', '1 ชม. 16 นาที', 17050, '1 ชม. 16 นาที', 17050]);
  assert.deepEqual(g[4], ['Rage_B', '@thisisboyd', 'UP-LAUNDRY', '1 นาที', 6000, '2 นาที', 8500]);
  assert.deepEqual(g[5].slice(0, 3), ['เกมที่เพชรเยอะสุด', 'UP-LAUNDRY', '21320 เพชร']);
  assert.deepEqual(g[6].slice(0, 3), ['เกมที่เวลานานที่สุด', 'UP-FLOWER', '1 ชม. 16 นาที']);
  assert.deepEqual(g[7].slice(0, 4), ['คนที่ทำเพชรเยอะสุด', 'NongPloy', '@ploy_play', '18420 เพชร']);
  assert.equal(g[9][0], 'สรุปสัปดาห์ วันที่ 22 พ.ย. 2569 ถึง 28 พ.ย. 2569');
  assert.deepEqual(g[11].slice(0, 5), ['NongPloy', '@ploy_play', 'UP-LAUNDRY', '1 ชม. 30 นาที', 22000]);
  const m = g.findIndex((r) => r[0] === 'สรุปเดือน ธันวาคม 2569');
  assert.ok(m > 11);
  assert.equal(g[m + 2][0], 'ยังไม่มีข้อมูล');
  assert.deepEqual(g[m + 3].slice(0, 2), ['เกมที่เพชรเยอะสุด', '-']);
  assert.deepEqual(g[m + 5].slice(0, 2), ['คนที่ทำเพชรเยอะสุด', '-']);
  // รอบต่อไปข้อมูลเดิม → ไม่เขียนใหม่ (ยกเว้นมีชื่อที่ต้องใส่ ' นำหน้า ซึ่งชีตจริงคืนค่าไม่มี ')
  const writes = sh.writes;
  data.weeks[1].rows[1].discord = 'MintyLive';
  api.sync(); const w2 = sh.writes; api.sync();
  assert.equal(sh.writes, w2);
  assert.ok(w2 >= writes);
});
