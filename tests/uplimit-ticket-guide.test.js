const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');

const { isJoinTicket, sendJoinGuide, JOIN_GUIDE_TEXT, JOIN_GUIDE_IMAGE } = require('../uplimit/ticket');
const { getMessages } = require('../uplimit/store');

test('only the "สนใจเข้าสังกัด" button gets the invite-code guide', () => {
  const [join, problem] = getMessages().ticket.buttons;
  assert.equal(isJoinTicket(join, 0), true);
  assert.equal(isJoinTicket(problem, 1), false);
  assert.equal(isJoinTicket(null, 0), true);    // config missing → first button
  assert.equal(isJoinTicket(null, 1), false);
});

test('sends the exact text first, then the original image file', async () => {
  const sent = [];
  await sendJoinGuide({ send: async (msg) => { sent.push(msg); } });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].content, 'สวัสดีครับรบกวนส่งรหัสตรงนี้ให้หน่อยครับ');
  assert.equal(JOIN_GUIDE_TEXT, sent[0].content);
  assert.equal(sent[1].content, undefined);
  assert.equal(sent[1].files.length, 1);
  assert.equal(sent[1].files[0].attachment, JOIN_GUIDE_IMAGE);
  assert.equal(sent[1].files[0].name, 'invite-code-guide.webp');

  // the file the admin sent, byte for byte
  const md5 = createHash('md5').update(readFileSync(JOIN_GUIDE_IMAGE)).digest('hex');
  assert.equal(md5, '562300ee8f40b9cb5d5d938afd625e9d');
});
