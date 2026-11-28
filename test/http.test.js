// The hosted endpoint: the free tier, its limits, the pay-per-call proxy and
// callers' own keys, and which key each call runs on.
//
//   npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpHandler } from '../src/http.js';

const SAFE = {
  url: 'https://github.com/x', final_url: 'https://github.com/x', recommendation: 'allow', risk_score: 0, risk_level: 'safe',
  summary: 'No red flags found', signals: [], redirects: { count: 0 }, domain: { name: 'github.com' },
};
const PAGE = {
  url: 'https://a.example/login', final_url: 'https://a.example/login', intent: 'login', recommendation: 'allow', safe_to_enter: true,
  advice: 'No red flags found.', brand: {}, warnings: [], notes: [], page: { checked: false }, link: { risk_level: 'safe', risk_score: 0, signals: [] },
};
const PAID = 'https://scanify.mcp.xpay.sh/mcp';

const seen = [];
const servers = [];
async function start(opts) {
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization, client: init.headers['X-Scanify-Client'], end: init.headers['X-Scanify-End-Caller'] });
    return new Response(JSON.stringify(url.includes('/check/') ? PAGE : SAFE), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const handler = createHttpHandler({ apiUrl: 'http://api.test/v1', fetchImpl, ...opts });
  const server = http.createServer((req, res) => { handler(req, res); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
test.after(() => servers.forEach(s => s.close()));

const PARTNER = { proxyToken: 'proxy-secret-123', partnerKey: 'sfy_partnerkey000000', paidUrl: PAID };

async function connect(base, { token, ip } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (ip) headers['X-Forwarded-For'] = ip;
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
  return client;
}
const link = (c, url = 'https://github.com/x') => c.callTool({ name: 'check_link', arguments: { url } });
const login = c => c.callTool({ name: 'check_before_login', arguments: { url: 'https://a.example/login', brand: 'Acme' } });

test('no key needed: free calls run on the partner key and name the end user', async () => {
  const base = await start(PARTNER);
  seen.length = 0;
  const c = await connect(base, { ip: '198.51.100.1' });
  const r = await link(c);
  await c.close();
  assert.match(r.content[0].text, /^ALLOW/);
  assert.equal(seen[0].auth, 'Bearer sfy_partnerkey000000');
  assert.match(seen[0].client, /\(free\)$/);
  assert.match(seen[0].end, /^[A-Za-z0-9_-]{16}$/);
});

test('each user gets their own daily allowance, then is pointed to the paid address', async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 2, page: 1, total: 1000 } });
  const a = await connect(base, { ip: '198.51.100.2' });
  assert.match((await link(a)).content[0].text, /^ALLOW/);
  assert.match((await link(a)).content[0].text, /^ALLOW/);
  const over = await link(a);
  assert.equal(over.isError, true);
  assert.match(over.content[0].text, /used today's free Scanify checks \(2 link checks and 1 page check a day\)/);
  assert.ok(over.content[0].text.includes(PAID), 'names the paid address');
  assert.match(over.content[0].text, /treat the link as unchecked/);
  // Page checks have their own allowance.
  assert.match((await login(a)).content[0].text, /^ALLOW/);
  assert.equal((await login(a)).isError, true);
  await a.close();
  // Someone else still has theirs.
  const b = await connect(base, { ip: '198.51.100.3' });
  assert.match((await link(b)).content[0].text, /^ALLOW/);
  await b.close();
});

test('the allowance follows the address Railway adds, not one the caller writes', async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 1, page: 1, total: 1000 } });
  const a = await connect(base, { ip: '203.0.113.9' });
  await link(a);
  await a.close();
  const spoofed = await connect(base, { ip: '10.9.9.9, 203.0.113.9' });
  assert.equal((await link(spoofed)).isError, true);
  await spoofed.close();
});

test('all free use together is capped', async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 10, page: 10, total: 2 } });
  for (const ip of ['192.0.2.1', '192.0.2.2']) { const c = await connect(base, { ip }); await link(c); await c.close(); }
  const c = await connect(base, { ip: '192.0.2.3' });
  const r = await link(c);
  await c.close();
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /used up for today\. For unlimited checks, connect to/);
});

test('listing tools is free and never counted', async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 1, page: 1, total: 1 } });
  const c = await connect(base, { ip: '192.0.2.50' });
  for (let i = 0; i < 3; i++) assert.equal((await c.listTools()).tools.length, 4);
  assert.match((await link(c)).content[0].text, /^ALLOW/);
  await c.close();
});

test('the proxy token has no allowance and runs on the partner key', async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 1, page: 1, total: 1 } });
  seen.length = 0;
  const c = await connect(base, { token: 'proxy-secret-123', ip: '192.0.2.60' });
  for (let i = 0; i < 3; i++) assert.match((await link(c)).content[0].text, /^ALLOW/);
  await c.close();
  assert.ok(seen.every(s => s.auth === 'Bearer sfy_partnerkey000000' && /\(proxy\)$/.test(s.client)));
});

test("a caller's own key is used for their checks, with no allowance", async () => {
  const base = await start({ ...PARTNER, freeLimits: { link: 1, page: 1, total: 1 } });
  seen.length = 0;
  const c = await connect(base, { token: 'sfy_callerkey1234567' });
  for (let i = 0; i < 2; i++) assert.match((await link(c)).content[0].text, /^ALLOW/);
  await c.close();
  assert.ok(seen.every(s => s.auth === 'Bearer sfy_callerkey1234567' && s.end === undefined));
});

test('a token that is neither a key nor the proxy secret is refused', async () => {
  const base = await start(PARTNER);
  await assert.rejects(connect(base, { token: 'proxy-secret-124' }));
});

test('without a partner key there is no free tier', async () => {
  const base = await start({ proxyToken: '', partnerKey: '' });
  const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(r.status, 401);
  assert.match((await r.json()).error.message, /developers\/agents#local-install/);
});

test('health says which ways in are on', async () => {
  const base = await start(PARTNER);
  const r = await (await fetch(base + '/health')).json();
  assert.equal(r.free, true);
  assert.equal(r.proxy, true);
});
