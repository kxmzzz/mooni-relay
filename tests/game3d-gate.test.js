const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createGame3dGate, readPem, TICKET_TTL_MS } = require('../game3d-gate');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const NONCE = 'a'.repeat(32);
const sessions = { good: { uid: '111', game3d: true } };
const verifySession = (t) => sessions[t] || null;

function gate(opts = {}) {
  return createGame3dGate({
    verifySession,
    roleOk: async (uid) => uid === '111',
    privateKey,
    ghToken: 'gh-test',
    repo: 'owner/games',
    now: () => 1_000_000,
    ...opts,
  });
}

test('signs a ticket that binds game, uid, nonce and expiry', async () => {
  const out = await gate().ticket({ uid: '111', token: 'good', game: 'up_boxsmash', nonce: NONCE });
  assert.equal(out.code, 200);
  assert.equal(out.body.payload, `mooni-ticket|1|up_boxsmash|111|${NONCE}|${1_000_000 + TICKET_TTL_MS}`);
  assert.equal(crypto.verify('sha256', Buffer.from(out.body.payload), publicKey, Buffer.from(out.body.sig, 'base64')), true);
  assert.equal(crypto.verify('sha256', Buffer.from(out.body.payload + 'x'), publicKey, Buffer.from(out.body.sig, 'base64')), false);
});

test('refuses tickets without a valid session or GAME 3D role', async () => {
  assert.equal((await gate().ticket({ uid: '111', token: 'forged', game: 'g', nonce: NONCE })).code, 401);
  assert.equal((await gate().ticket({ uid: '222', token: 'good', game: 'g', nonce: NONCE })).code, 401);   // uid ไม่ตรงบัตร
  const noRole = gate({ roleOk: async () => false });
  assert.equal((await noRole.ticket({ uid: '111', token: 'good', game: 'g', nonce: NONCE })).code, 403);
  const throws = gate({ roleOk: async () => { throw new Error('discord down'); } });
  assert.equal((await throws.ticket({ uid: '111', token: 'good', game: 'g', nonce: NONCE })).code, 403);
});

test('validates ticket input and reports missing key', async () => {
  assert.equal((await gate().ticket({ uid: '111', token: 'good', game: 'up_boxsmash', nonce: 'short' })).code, 400);
  assert.equal((await gate().ticket({ uid: '111', token: 'good', game: '../x', nonce: NONCE })).code, 400);
  assert.equal((await gate({ privateKey: null }).ticket({ uid: '111', token: 'good', game: 'g', nonce: NONCE })).code, 503);
});

test('download returns the short-lived GitHub asset link for allowed users only', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, accept: opts.headers.Accept, auth: opts.headers.Authorization });
    if (url.endsWith('/releases/tags/game3d-up-boxsmash-1.0.6')) {
      return new Response(JSON.stringify({ assets: [{ id: 42, name: 'UpBoxSmash.exe', size: 9 }] }), { status: 200 });
    }
    if (url.endsWith('/releases/assets/42')) return new Response(null, { status: 302, headers: { location: 'https://signed.example/x' } });
    return new Response('{}', { status: 404 });
  };
  const g = gate({ fetchImpl });
  const req = { uid: '111', token: 'good', tag: 'game3d-up-boxsmash-1.0.6', name: 'UpBoxSmash.exe' };
  const out = await g.download(req);
  assert.deepEqual(out, { code: 200, body: { ok: true, url: 'https://signed.example/x', size: 9 } });
  assert.equal(calls[1].accept, 'application/octet-stream');
  assert.equal(calls[0].auth, 'Bearer gh-test');
  assert.equal((await g.download({ ...req, name: 'Other.exe' })).code, 404);
  assert.equal((await g.download({ ...req, token: 'forged' })).code, 401);
  assert.equal((await g.download({ ...req, tag: 'server-4.2.2' })).code, 400);   // ไม่ใช่ไฟล์เกม
  assert.equal((await g.download({ ...req, name: '../secret' })).code, 400);
  assert.equal(calls.filter((c) => c.url.includes('/tags/')).length, 1);   // แคชรายการ release
});

test('readPem accepts raw, escaped-newline and base64 PEM', () => {
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.ok(readPem(pem));
  assert.ok(readPem(pem.replace(/\n/g, '\\n')));
  assert.ok(readPem(Buffer.from(pem).toString('base64')));
  assert.equal(readPem(''), null);
  assert.equal(readPem('garbage'), null);
});

test('Minecraft map downloads need the role of that exact map', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    if (url.includes('/releases/tags/')) return new Response(JSON.stringify({ assets: [{ id: 7, name: 'MooniServer-Farmer.zip', size: 5 }] }), { status: 200 });
    return new Response(null, { status: 302, headers: { location: 'https://signed.example/farmer' } });
  };
  // คนนี้มีแค่ยศ farmer
  const g = gate({ fetchImpl, roleOk: async (uid, s, role) => { seen.push(role); return role === 'farmer'; } });
  const base = { uid: '111', token: 'good', name: 'MooniServer-Farmer.zip' };
  assert.equal((await g.download({ ...base, tag: 'server-farmer-1.1' })).body.url, 'https://signed.example/farmer');
  assert.equal((await g.download({ ...base, tag: 'server-diamond-1.0' })).code, 403);
  assert.equal((await g.download({ ...base, tag: 'candy-4.6.0' })).code, 403);
  assert.equal((await g.download({ ...base, tag: 'game3d-up-drill-1.0.0' })).code, 403);
  assert.deepEqual(seen, ['farmer', 'diamond', 'candy', 'game3d']);
  assert.equal((await g.download({ ...base, tag: 'mooni-content' })).code, 400);   // ไม่ใช่ไฟล์ที่ให้โหลดทางนี้
});

test('roleForTag keeps parkour and parkourv2 apart', () => {
  const { roleForTag } = require('../game3d-gate');
  assert.equal(roleForTag('server-parkour-1.0'), 'parkour');
  assert.equal(roleForTag('server-parkourv2-1.0'), 'parkourv2');
  assert.equal(roleForTag('server-4.2.2'), '');
});
