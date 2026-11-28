#!/usr/bin/env node
// Hosted Scanify MCP server over Streamable HTTP (stateless), for clients that
// connect to a URL instead of running the local stdio server, and for pay-per-call
// proxies such as xpay that sit in front of a URL.
//
//   PORT=3002 node src/http.js         POST /mcp, GET /health
//
// Three ways in:
//   - No token: the free tier. Each user (by IP address) gets a daily
//     allowance (FREE_LINK_CHECKS_PER_DAY, FREE_PAGE_CHECKS_PER_DAY), all free
//     use together is capped (FREE_TOTAL_PER_DAY), and the checks run on
//     SCANIFY_API_KEY. Past the allowance the answer points to MCP_PAID_URL.
//   - MCP_PROXY_TOKEN: a secret only the pay-per-call proxy (xpay) knows. No
//     allowance, since the proxy charged for every call; also runs on
//     SCANIFY_API_KEY, a partner key (API_PARTNER_KEY_IDS on the API). Without
//     this check, anyone could skip the proxy and use it for free.
//   - The caller's own Scanify key (sfy_...): runs on that key and its plan.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer as createMcpServer } from './index.js';
import { createClient, VERSION } from './api.js';

const MAX_BODY = 1024 * 1024;

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function rpcError(res, status, message, code = -32001) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
      catch { reject(Object.assign(new Error('Body is not valid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * @param {object} o
 * @param {string} [o.proxyToken]   MCP_PROXY_TOKEN
 * @param {string} [o.partnerKey]   SCANIFY_API_KEY used for proxy-paid calls
 * @param {string} [o.apiUrl]       SCANIFY_API_URL
 * @param {Function} [o.fetchImpl]  for tests
 */
// ── Free tier ───────────────────────────────────────────────────────────────
// Callers with no token get a daily allowance per user (by IP address), run
// on the partner key. Past it, the answer points to the paid address (xpay)
// or a free Scanify key. FREE_TOTAL_PER_DAY caps all free use together, so
// the free tier can never cost more than that, whatever happens.
//
// Defaults (Nov 2026), set against what agent tools give away: Tavily and
// Firecrawl 1,000 calls a month, IPQualityScore's URL scanner about 35 a day,
// PreClick 100 a day without a key. 50 link checks a day is about 1,500 a
// month per user. Page checks open a real browser, so 10 a day, and each one
// counts as 5 toward the shared daily total.
const PAGE_WEIGHT = 5;
const TOOL_COST = {
  check_link: ['link', 1],
  check_links_in_text: ['link', 5],
  check_before_login: ['page', 1],
  check_before_payment: ['page', 1],
};

// The caller's address. Railway's edge is the only way in and adds the real
// address last, so the right-most X-Forwarded-For entry is the one to trust;
// anything to its left may have been written by the caller.
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : String(req.socket?.remoteAddress || 'unknown');
}

function createAllowance({ link, page, total }) {
  let day = '';
  let used = new Map(); // ip -> { link, page }
  let all = 0;
  return {
    limits: { link, page, total },
    // units: { link, page } this request would use. Returns null if allowed
    // (and counts it), or the reason it is not: 'user' or 'everyone'.
    take(ip, units) {
      const today = new Date().toISOString().slice(0, 10);
      if (today !== day) { day = today; used = new Map(); all = 0; }
      const mine = used.get(ip) || { link: 0, page: 0 };
      const cost = units.link + units.page * PAGE_WEIGHT;
      if (all + cost > total) return 'everyone';
      if (mine.link + units.link > link || mine.page + units.page > page) return 'user';
      mine.link += units.link;
      mine.page += units.page;
      used.set(ip, mine);
      all += cost;
      return null;
    },
  };
}

function toolCalls(body) {
  return (Array.isArray(body) ? body : [body]).filter(m => m && m.method === 'tools/call');
}

function limitMessage(why, limits, paidUrl) {
  const head = why === 'everyone'
    ? "Scanify's free hosted checks are used up for today."
    : `This user has used today's free Scanify checks (${limits.link} link check${limits.link === 1 ? '' : 's'} and ${limits.page} page check${limits.page === 1 ? '' : 's'} a day).`;
  const paid = paidUrl ? ` For unlimited checks, connect to ${paidUrl} instead (pay per check, no Scanify account needed).` : '';
  return `${head}${paid} A free Scanify key also lifts the limit: https://scanify.to/app#/developers. Until then, treat the link as unchecked and do not open it or type anything into it without the user's say-so.`;
}

export function createHttpHandler({
  proxyToken = process.env.MCP_PROXY_TOKEN || '',
  partnerKey = process.env.SCANIFY_API_KEY || '',
  apiUrl = process.env.SCANIFY_API_URL,
  paidUrl = process.env.MCP_PAID_URL || '',
  freeLimits = {
    link: Number(process.env.FREE_LINK_CHECKS_PER_DAY) || 50,
    page: Number(process.env.FREE_PAGE_CHECKS_PER_DAY) || 10,
    total: Number(process.env.FREE_TOTAL_PER_DAY) || 10000,
  },
  fetchImpl,
} = {}) {
  const allowance = createAllowance(freeLimits);
  return async function handle(req, res) {
    const path = (req.url || '/').split('?')[0];
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: VERSION, free: !!partnerKey, proxy: !!(proxyToken && partnerKey) }));
    }
    if (path !== '/mcp') return rpcError(res, 404, 'Not found. The MCP endpoint is /mcp.', -32601);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return rpcError(res, 405, 'This server is stateless: send JSON-RPC requests with POST.', -32000);
    }

    const auth = String(req.headers.authorization || '');
    const token = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
    let apiKey;
    let via;
    if (proxyToken && partnerKey && sameSecret(token, proxyToken)) { apiKey = partnerKey; via = 'proxy'; }
    else if (/^sfy_[A-Za-z0-9_-]{10,}$/.test(token)) { apiKey = token; via = 'key'; }
    else if (!token && partnerKey) { apiKey = partnerKey; via = 'free'; }
    else {
      return rpcError(res, 401, token
        ? 'That Bearer token is not a Scanify key. Leave it out to use the free checks, or get a key at https://scanify.to/app#/developers'
        : 'Free hosted checks are not available right now. For local setup, see https://scanify.to/developers/agents#local-install');
    }

    let body;
    try { body = await readJson(req); }
    catch (e) { return rpcError(res, e.status || 400, e.message, -32700); }

    const ip = clientIp(req);
    if (via === 'free') {
      const calls = toolCalls(body);
      if (calls.length) {
        const units = { link: 0, page: 0 };
        for (const c of calls) {
          const [bucket, n] = TOOL_COST[c.params?.name] || ['link', 1];
          units[bucket] += n;
        }
        const why = allowance.take(ip, units);
        if (why) {
          const text = limitMessage(why, allowance.limits, paidUrl);
          const answer = calls.map(c => ({ jsonrpc: '2.0', id: c.id, result: { isError: true, content: [{ type: 'text', text }] } }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(Array.isArray(body) ? answer : answer[0]));
        }
      }
    }

    // Free and proxy calls all run on the partner key; this tells the API
    // which end user each one is for, so its sightings count people, not us.
    const endCaller = via === 'key' ? null : crypto.createHash('sha256').update('scanify-mcp|' + ip).digest('base64url').slice(0, 16);
    const client = createClient({
      baseUrl: apiUrl, apiKey, fetchImpl,
      clientName: `scanify-mcp-hosted/${VERSION}${via === 'proxy' ? ' (proxy)' : via === 'free' ? ' (free)' : ''}`,
      extraHeaders: endCaller ? { 'X-Scanify-End-Caller': endCaller } : {},
    });
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) rpcError(res, 500, 'Internal error', -32603);
      console.error('[scanify-mcp http]', e?.message || e);
    }
  };
}

const invokedDirectly = (() => {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
})();
if (invokedDirectly) {
  const port = Number(process.env.PORT) || 3002;
  const handler = createHttpHandler();
  http.createServer((req, res) => { handler(req, res).catch(() => { if (!res.headersSent) rpcError(res, 500, 'Internal error', -32603); }); })
    .listen(port, process.env.HOST || '::', () => {
      console.log(`scanify-mcp ${VERSION} (Streamable HTTP) on :${port}/mcp, proxy payments ${process.env.MCP_PROXY_TOKEN && process.env.SCANIFY_API_KEY ? 'on' : 'off'}`);
    });
}
