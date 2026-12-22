const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveNow, TTL_MS } = require('../livenow');

const PIC = 'https://p16-sign-sg.tiktokcdn.com/x.webp?a=1';
function make() {
  const clock = { t: 1e6 };
  const ln = createLiveNow({ verifySession: (t) => ({ a: { uid: '1' }, b: { uid: '2' } }[t] || null), now: () => clock.t });
  const call = (uid, token, me, view = true) => ln.handle({ uid, token, me, view });
  return { clock, call };
}

test('must be logged in, and only as yourself', () => {
  const { call } = make();
  assert.equal(call('1', 'x').code, 401);
  assert.equal(call('1', 'b').code, 401);
  assert.equal(call('1', 'a').code, 200);
});

test('shows who is live, most viewers first; count-only reply carries no names', () => {
  const { call } = make();
  call('1', 'a', { tiktok: '@Alpha', nick: 'อัลฟ่า', avatar: PIC, viewers: 12 });
  const r = call('2', 'b', { tiktok: 'beta', viewers: 340.9 }).body;
  assert.deepEqual(r.list, [
    { tiktok: 'beta', nick: 'beta', avatar: '', viewers: 340, me: true },
    { tiktok: 'alpha', nick: 'อัลฟ่า', avatar: PIC, viewers: 12, me: false },
  ]);
  assert.deepEqual(call('1', 'a', undefined, false).body, { ok: true, n: 2 });
});

test('leaves at once when the live ends, and by itself when the app goes silent', () => {
  const { call, clock } = make();
  call('1', 'a', { tiktok: 'alpha', viewers: 1 });
  call('2', 'b', { tiktok: 'beta', viewers: 1 });
  call('2', 'b', { tiktok: 'alpha', off: true });               // เอาของคนอื่นออกไม่ได้
  assert.equal(call('1', 'a').body.n, 2);
  assert.equal(call('1', 'a', { tiktok: 'alpha', off: true }).body.n, 1);
  clock.t += TTL_MS + 1;
  assert.equal(call('1', 'a').body.n, 0);
});

test('same channel on two PCs shows once; odd names and picture links are refused', () => {
  const { call } = make();
  call('1', 'a', { tiktok: 'alpha', viewers: 5 });
  call('2', 'b', { tiktok: 'alpha', viewers: 6 });
  call('1', 'a', { tiktok: 'a/../b?x', viewers: 5 });
  call('1', 'a', { tiktok: 'gamma', viewers: -3, avatar: 'https://evil.com/p.tiktokcdn.com/x.png' });
  const { list } = call('1', 'a').body;
  assert.deepEqual(list.map((x) => [x.tiktok, x.viewers, x.avatar]), [['alpha', 6, ''], ['gamma', 0, '']]);
  for (let i = 0; i < 9; i++) call('1', 'a', { tiktok: 'many' + i, viewers: 1 });
  assert.ok(call('2', 'b').body.list.filter((x) => x.tiktok.startsWith('many')).length <= 4);
});
