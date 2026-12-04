/**
 * Mooni → Google Sheet: ดึงสถิติเกมของสตรีมเมอร์ (ยศ Uplimit) จาก relay มาใส่ชีตทุก 1 นาที
 *
 * วิธีใช้ (ครั้งเดียว):
 *   1. ในชีต: Extensions → Apps Script → ลบโค้ดเดิม → วางโค้ดนี้ทั้งหมด → กด Save
 *   2. เลือกฟังก์ชัน setup ด้านบน → กด Run → กดอนุญาตสิทธิ์ (บัญชี Google ของคุณ)
 *   จากนั้นชีตจะอัปเดตเองทุก 1 นาที (ไม่ต้องเปิดชีตค้างไว้) · อยากหยุด: Run ฟังก์ชัน stop
 *   KEY ด้านล่างเป็นรหัสลับของชีตนี้ — อย่าแชร์สคริปต์ให้คนอื่น
 *
 * การเขียนลงแท็บ:
 *   - หาแถวหัวตารางที่คอลัมน์ A เขียนว่า "ช่วงเวลา" (แถวบนสุดคือชื่อเกม รวม 2 ช่อง: นาที / มูลค่าของขวัญ)
 *   - ชื่อเกมที่มีอยู่แล้วใช้คอลัมน์เดิม (ไม่สนตัวพิมพ์เล็กใหญ่) · เกมใหม่ต่อท้ายให้เอง
 *   - หนึ่งแถว = ช่วงเวลา + บัญชี Tiktok (ไม่มี Tiktok ใช้ Discord) · มีอยู่แล้วเขียนทับเฉพาะคอลัมน์ของเกม ไม่มีเพิ่มแถวใหม่ท้ายตาราง
 *   - แถวอื่น ๆ และคอลัมน์อื่นของคุณไม่ถูกแตะ
 *   - แท็บ "สรุป": หนึ่งแถวต่อสัปดาห์/เดือน — วันที่ถึงวันที่ · เพชรรวม · ชั่วโมงรวม · เกมที่เพชรเยอะสุด · เกมที่ชั่วโมงเยอะสุด
 */
const RELAY = '{{RELAY}}';
const KEY = '{{KEY}}';
const WEEK_SHEET = 'ชีต3';   // แท็บรายสัปดาห์ (1–7, 8–14, 15–21, 22–28, 29–สิ้นเดือน)
const MONTH_SHEET = '';      // อยากได้ตารางรายคนรายเดือนด้วย ใส่ชื่อแท็บ เช่น 'รายเดือน' (ไม่มีจะสร้างให้)
const SUMMARY_SHEET = 'สรุป'; // ภาพรวมแต่ละสัปดาห์/เดือน (ใส่ '' ถ้าไม่ต้องการ)

const HEAD = ['ช่วงเวลา', 'บัญชี Discord', 'บัญชี Tiktok'];
const SUB = ['นาที', 'มูลค่าของขวัญ'];

/** กด Run ครั้งเดียว: ตั้งให้ sync ทำงานทุก 1 นาที แล้วดึงข้อมูลรอบแรกเลย */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sync') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(1).create();
  sync();
}

/** เลิกอัปเดตอัตโนมัติ */
function stop() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sync') ScriptApp.deleteTrigger(t);
  });
}

function sync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;   // รอบก่อนยังไม่เสร็จ
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const week = sheetOf(ss, WEEK_SHEET);
    // ส่งลิงก์ชีตนี้ไปด้วย — บอทแปะลิงก์นี้ในโพสต์สรุปทุกสัปดาห์/ทุกเดือนใน Discord
    const link = ss.getUrl() + '#gid=' + week.getSheetId();
    const res = UrlFetchApp.fetch(RELAY + '/stats/sheet', { headers: { 'X-Sheet-Key': KEY, 'X-Sheet-Url': link }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('relay ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
    const data = JSON.parse(res.getContentText());
    writeReports(week, data.weeks || [], data.updatedAt);
    if (MONTH_SHEET) writeReports(sheetOf(ss, MONTH_SHEET), data.months || [], data.updatedAt);
    if (SUMMARY_SHEET) writeSummary(sheetOf(ss, SUMMARY_SHEET), data.weeks || [], data.months || []);
  } finally {
    lock.releaseLock();
  }
}

function sheetOf(ss, name) {
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

/** ข้อความที่ขึ้นต้นด้วย = + - จะกลายเป็นสูตร — ใส่ ' นำหน้าให้เป็นข้อความ */
function text(v) {
  const s = String(v == null ? '' : v);
  return /^[=+\-]/.test(s) ? "'" + s : s;
}

const keyOf = function (label, tiktok, discord) {
  return String(label).trim() + '|' + String(tiktok || discord || '').trim().toLowerCase();
};

/** หาหัวตาราง (หรือสร้างใหม่) → { row: แถว "ช่วงเวลา", games: { ชื่อเกมตัวเล็ก: คอลัมน์ "นาที" } } */
function ensureHeader(sh) {
  const scan = Math.min(Math.max(sh.getLastRow(), 1), 10);
  const colA = sh.getRange(1, 1, scan, 1).getValues();
  let row = 0;
  for (let i = 0; i < colA.length; i++) if (String(colA[i][0]).trim() === HEAD[0]) { row = i + 1; break; }
  if (!row) {
    if (sh.getLastRow() > 0) sh.insertRowsBefore(1, 2);
    row = 2;
    sh.getRange(row, 1, 1, 3).setValues([HEAD]).setFontWeight('bold');
  } else if (row === 1) {
    sh.insertRowsBefore(1, 1);   // ต้องมีแถวชื่อเกมอยู่ด้านบน
    row = 2;
  }
  const games = {};
  const width = sh.getLastColumn();
  if (width >= 4) {
    const top = sh.getRange(row - 1, 4, 1, width - 3).getValues()[0];
    for (let i = 0; i < top.length; i++) {
      const name = String(top[i]).trim();
      if (name) games[name.toLowerCase()] = i + 4;
    }
  }
  return { row: row, games: games };
}

function ensureGame(sh, hdr, name) {
  const k = String(name).trim().toLowerCase();
  if (hdr.games[k]) return;
  // ต่อท้ายคอลัมน์สุดท้ายที่ใช้อยู่ (ไม่ทับคอลัมน์โน้ตของคุณที่อยู่ขวาสุด)
  let col = Math.max(4, sh.getLastColumn() + 1);
  Object.keys(hdr.games).forEach(function (g) { col = Math.max(col, hdr.games[g] + 2); });
  sh.getRange(hdr.row - 1, col).setValue(name);
  sh.getRange(hdr.row - 1, col, 1, 2).merge().setHorizontalAlignment('center').setFontWeight('bold');
  sh.getRange(hdr.row, col, 1, 2).setValues([SUB]).setFontWeight('bold');
  hdr.games[k] = col;
}

function writeReports(sh, reports, updatedAt) {
  const hdr = ensureHeader(sh);
  reports.forEach(function (rep) { rep.games.forEach(function (g) { ensureGame(sh, hdr, g.name); }); });

  let end = 3;   // คอลัมน์สุดท้ายที่เราเขียน (ชื่อเกมคู่สุดท้าย)
  Object.keys(hdr.games).forEach(function (g) { end = Math.max(end, hdr.games[g] + 1); });
  const first = hdr.row + 1;
  const last = sh.getLastRow();
  const values = last >= first ? sh.getRange(first, 1, last - first + 1, end).getValues() : [];
  const index = {};
  values.forEach(function (v, i) { if (String(v[0]).trim()) index[keyOf(v[0], v[2], v[1])] = i; });

  const touched = {};
  reports.forEach(function (rep) {
    rep.rows.forEach(function (r) {
      const k = keyOf(rep.label, r.tiktok, r.discord);
      let i = index[k];
      if (i === undefined) {
        i = values.length;
        values.push(new Array(end).fill(''));
        index[k] = i;
      }
      const line = values[i];
      line[0] = rep.label; line[1] = text(r.discord); line[2] = text(r.tiktok);
      Object.keys(hdr.games).forEach(function (gname) {
        const col = hdr.games[gname];
        let ms = 0, coins = 0;
        rep.games.forEach(function (g) {
          if (String(g.name).trim().toLowerCase() === gname && r.games[g.id]) { ms += r.games[g.id].ms || 0; coins += r.games[g.id].coins || 0; }
        });
        line[col - 1] = Math.round(ms / 60000);
        line[col] = coins;
      });
      touched[i] = true;
    });
  });

  // เขียนเฉพาะแถวที่มีข้อมูลจากแอป (แถวติดกันรวมเป็นก้อนเดียว)
  const rows = Object.keys(touched).map(Number).sort(function (a, b) { return a - b; });
  for (let s = 0; s < rows.length;) {
    let e = s;
    while (e + 1 < rows.length && rows[e + 1] === rows[e] + 1) e++;
    sh.getRange(first + rows[s], 1, e - s + 1, end).setValues(values.slice(rows[s], rows[e] + 1));
    s = e + 1;
  }

  // บอกเวลาที่อัปเดตล่าสุดไว้ที่ A1 (ถ้าช่องว่างหรือเป็นข้อความของเราเอง)
  const a1 = sh.getRange(1, 1);
  const cur = String(a1.getValue());
  if (hdr.row > 1 && (!cur || cur.indexOf('อัปเดต') === 0)) {
    a1.setValue('อัปเดต ' + Utilities.formatDate(new Date(updatedAt || Date.now()), 'Asia/Bangkok', 'd/M HH:mm'));
  }
}

const SUM_HEAD = ['ประเภท', 'ช่วงเวลา', 'ตั้งแต่วันที่', 'ถึงวันที่', 'เพชรรวม', 'ชั่วโมงรวม', 'เกมที่เพชรเยอะสุด', 'เพชร', 'เกมที่ชั่วโมงเยอะสุด', 'ชั่วโมง', 'สตรีมเมอร์'];
const hours = function (ms) { return Math.round((ms || 0) / 36000) / 100; };   // ชั่วโมง ทศนิยม 2 ตำแหน่ง

/** แท็บสรุป: หนึ่งแถวต่อสัปดาห์/เดือน (มีแล้วเขียนทับ ไม่มีเพิ่มท้าย) */
function writeSummary(sh, weeks, months) {
  if (sh.getLastRow() === 0) sh.getRange(1, 1, 1, SUM_HEAD.length).setValues([SUM_HEAD]).setFontWeight('bold');
  const last = sh.getLastRow();
  const values = last >= 2 ? sh.getRange(2, 1, last - 1, SUM_HEAD.length).getValues() : [];
  const index = {};
  values.forEach(function (v, i) { if (String(v[1]).trim()) index[String(v[0]).trim() + '|' + String(v[1]).trim()] = i; });
  const touched = {};
  [['สัปดาห์', weeks], ['เดือน', months]].forEach(function (pair) {
    pair[1].forEach(function (rep) {
      const s = rep.summary || {};
      const line = [pair[0], rep.label, rep.fromTh || '', rep.toTh || '', s.coins || 0, hours(s.ms),
        s.topCoins ? s.topCoins.name : '-', s.topCoins ? s.topCoins.coins : 0,
        s.topMs ? s.topMs.name : '-', s.topMs ? hours(s.topMs.ms) : 0, s.streamers || 0];
      const k = pair[0] + '|' + rep.label;
      let i = index[k];
      if (i === undefined) { i = values.length; index[k] = i; values.push(line); } else values[i] = line;
      touched[i] = true;
    });
  });
  const rows = Object.keys(touched).map(Number).sort(function (a, b) { return a - b; });
  for (let s = 0; s < rows.length;) {
    let e = s;
    while (e + 1 < rows.length && rows[e + 1] === rows[e] + 1) e++;
    sh.getRange(2 + rows[s], 1, e - s + 1, SUM_HEAD.length).setValues(values.slice(rows[s], rows[e] + 1));
    s = e + 1;
  }
}
