const test = require('node:test');
const assert = require('node:assert/strict');

const { installDiscordProxyFallback } = require('../dc-proxy-fallback');

const PROXY = 'https://proxy.example/key';

function withFake(handler, fn) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push(String(url)); return handler(String(url), init); };
  const state = installDiscordProxyFallback(PROXY, { log: () => {} });
  return Promise.resolve(fn(calls, state)).finally(() => { globalThis.fetch = orig; });
}

test('quota page from the proxy host falls back to discord.com and skips the proxy afterwards', () =>
  withFake((url) => url.startsWith(PROXY)
    ? new Response('This site has reached its hosting allowance. Please try again later.', { status: 429 })
    : Response.json({ user: { id: '1' } }), async (calls, state) => {
    const r = await fetch(PROXY + '/v10/users/@me/guilds/9/member', { headers: { a: 'b' } });
    assert.equal(r.status, 200);
    assert.deepEqual(calls, [PROXY + '/v10/users/@me/guilds/9/member', 'https://discord.com/api/v10/users/@me/guilds/9/member']);
    assert.equal(state.fallbacks, 1);
    await fetch(PROXY + '/v10/oauth2/token', { method: 'POST', body: 'x=1' });
    assert.equal(calls[2], 'https://discord.com/api/v10/oauth2/token');
  }));

test('a real Discord error through the proxy is returned untouched', () =>
  withFake(() => Response.json({ message: 'Unknown Member', code: 10007 }, { status: 404 }), async (calls, state) => {
    const r = await fetch(PROXY + '/v10/users/@me/guilds/9/member');
    assert.equal(r.status, 404);
    assert.equal((await r.json()).code, 10007);
    assert.equal(calls.length, 1);
    assert.equal(state.fallbacks, 0);
  }));

test('network error on the proxy falls back', () =>
  withFake((url) => { if (url.startsWith(PROXY)) throw new Error('ECONNRESET'); return new Response(null, { status: 204 }); },
    async (calls) => {
      const r = await fetch(PROXY + '/v10/channels/1', { method: 'DELETE' });
      assert.equal(r.status, 204);
      assert.equal(calls[1], 'https://discord.com/api/v10/channels/1');
    }));

test('other URLs are not touched', () =>
  withFake(() => new Response('ok'), async (calls) => {
    await fetch('https://api.ipify.org?format=json');
    assert.deepEqual(calls, ['https://api.ipify.org?format=json']);
  }));
