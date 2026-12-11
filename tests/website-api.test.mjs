/* server/website-api.js, the read-only relay between the Website section
   and the website's service API (admin-service-*).

   The website is never contacted here: a stand-in fetch answers, and it
   records every request so the tests can prove what was (and was not)
   sent: the key goes only in the one header, nothing the browser chose
   goes upstream except the few declared, valid parameters, a non-staff
   caller reaches nothing, and every failure is an error, never an empty
   list or a zero. All data is made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const mock = require('../server/website-mock.js');

const KEY = 'test-read-key-0123456789abcdef-0123456789';       /* made up, test only */
const BASE = 'https://website.example.invalid/api';
const LIST = { WEBSITE_SECTION_EMAILS: 'staff@example.test' };                 /* fake address, test only */
const ENV = { WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: KEY, NODE_ENV: 'test', ...LIST };
const CID = 'ca0000000000000000000001';

/* a requireStaff with the same three answers as the real one */
function requireStaff(handler) {
  return async (req, res) => {
    const who = req.headers['x-test-user'];
    if (!who) return res.status(401).json({ error: 'Sign in to continue.', auth: 'required' });
    if (who !== 'staff' && who !== 'staff2') return res.status(403).json({ error: 'no access', auth: 'forbidden' });
    req.session = { email: who === 'staff' ? 'staff@example.test' : 'other-staff@example.test' };
    return handler(req, res);
  };
}

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

const series = (n) => ({ total: 10 * n, today: n, thisWeek: 2 * n, thisMonth: 3 * n,
  daily: [{ date: '2026-12-02', count: 1 }, { date: '2026-12-03', count: n }],
  weekly: [{ weekStart: '2026-11-23', count: 4 }, { weekStart: '2026-11-30', count: 2 * n }],
  monthly: [{ month: '2026-11', count: 7 }, { month: '2026-12', count: 3 * n }], truncated: false });
const PAGE = { page: 1, pageSize: 25, total: 1, totalPages: 1 };
const GOOD = {
  overview: { asOf: '2026-12-02T16:30:00.000Z', timezone: 'Asia/Seoul', weekStartsOn: 'Monday', includeTest: false, creators: series(1), applications: series(2), activeCreators: { status: 'not tracked yet' } },
  creators: { ...PAGE, activeMeaning: 'seen in the last 30 days', items: [{ username: 'sample_creator_001', nationality: 'Sample country X', residence: 'Sample country K', joinedAt: '2026-11-30T03:00:00.000Z', isTest: false, applicationCounts: { total: 2, byStatus: { pending: 1, selected: 1 } }, activeStatus: 'not tracked yet' }] },
  applications: { ...PAGE, items: [{ id: 'ab0000000000000000000001', campaignId: CID, campaignTitle: 'Sample campaign A', status: 'pending', appliedAt: '2026-12-01T03:00:00.000Z', reviewedAt: '', creatorUsername: 'sample_creator_001' }] },
  campaigns: { ...PAGE, items: [{ id: CID, title: 'Sample campaign A', brand: 'Sample Brand A', category: 'Skincare', status: 'published', isActive: null, deadline: '2026-12-20T03:00:00.000Z', createdAt: '2026-11-01T03:00:00.000Z', updatedAt: '2026-11-02T03:00:00.000Z', applicationCount: 2 }] }
};
const nameOf = (url) => new URL(url).pathname.replace('/api/admin-service-', '');

/* A started app + a recording fetch. `answer(name, init, url)` decides the reply. */
async function boot({ env = ENV, answer, now, cacheMs } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const name = nameOf(url);
    return answer ? answer(name, init, url) : jsonRes(GOOD[name]);
  };
  const app = express();
  api.mountWebsiteApi(app, { requireStaff, env, fetchImpl, now, cacheMs });
  app.get('*', (req, res) => res.status(200).send('PAGE'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const call = (path, { method = 'GET', headers = { 'x-test-user': 'staff' } } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text: b, json: j }); });
    });
    r.on('error', reject); r.end();
  });
  return { calls, call, close: () => server.close() };
}
const quiet = async (fn) => { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };

/* ---- settings fail closed ---------------------------------------------- */

test('settings: missing URL and/or key means off, naming the setting (never a value)', () => {
  assert.deepEqual(api.readConfig({}).missing, ['WEBSITE_API_URL', 'WEBSITE_SERVICE_KEY_READ']);
  assert.deepEqual(api.readConfig({ WEBSITE_API_URL: BASE }).missing, ['WEBSITE_SERVICE_KEY_READ']);
  assert.deepEqual(api.readConfig({ WEBSITE_SERVICE_KEY_READ: KEY }).missing, ['WEBSITE_API_URL']);
  assert.equal(api.readConfig({ WEBSITE_API_URL: '   ', WEBSITE_SERVICE_KEY_READ: KEY }).mode, 'off');
});

test('settings: a bad address or a weak key is off, not "close enough"', () => {
  const bad = (url) => api.readConfig({ WEBSITE_API_URL: url, WEBSITE_SERVICE_KEY_READ: KEY, NODE_ENV: 'production' });
  for (const u of ['not a url', 'http://website.example.invalid/x', 'ftp://x.example.invalid', 'https://user:pw@website.example.invalid/x',
    'https://website.example.invalid/x?a=1', 'https://website.example.invalid/x#frag', 'javascript:alert(1)']) {
    assert.equal(bad(u).mode, 'off', u);
  }
  assert.equal(api.readConfig({ WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'short' }).reason, 'weak_key');
  assert.equal(api.readConfig({ WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'x'.repeat(31) }).reason, 'weak_key', 'the website itself needs 32 or more');
  assert.equal(api.readConfig({ WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'has a space in it 0123456789012345678' }).reason, 'weak_key');
});

test('settings: http is accepted only for a loopback address outside production', () => {
  const dev = { WEBSITE_API_URL: 'http://127.0.0.1:9999/api', WEBSITE_SERVICE_KEY_READ: KEY };
  assert.equal(api.readConfig(dev).mode, 'live');
  assert.equal(api.readConfig({ ...dev, NODE_ENV: 'production' }).mode, 'off');
  assert.equal(api.readConfig({ ...dev, RENDER: 'true' }).mode, 'off');
  assert.equal(api.readConfig({ ...dev, WEBSITE_API_URL: 'http://website.example.invalid/api' }).mode, 'off');
});

test('settings: a good config is live and a trailing slash is tidied', () => {
  const c = api.readConfig({ ...ENV, WEBSITE_API_URL: BASE + '///' });
  assert.equal(c.mode, 'live'); assert.equal(c.base, BASE);
});

test('mock: honoured in development, ignored when NODE_ENV=production or RENDER=true', () => {
  assert.equal(api.readConfig({ WEBSITE_API_MOCK: '1' }).mode, 'mock');
  assert.equal(api.readConfig({ WEBSITE_API_MOCK: '1', NODE_ENV: 'development' }).mode, 'mock');
  for (const prod of [{ NODE_ENV: 'production' }, { RENDER: 'true' }, { NODE_ENV: 'Production' }]) {
    const c = api.readConfig({ WEBSITE_API_MOCK: '1', ...prod });
    assert.equal(c.mode, 'off', JSON.stringify(prod)); assert.equal(c.mockIgnored, true);
  }
  assert.equal(api.readConfig({ WEBSITE_API_MOCK: 'yes' }).mode, 'off', 'only exactly 1 turns it on');
});

test('missing settings: every data route answers 503 "not set up" and the website is never called', async () => {
  const t = await boot({ env: { ...LIST } });
  try {
    for (const n of ['overview', 'creators', 'applications', 'campaigns']) {
      const r = await quiet(() => t.call('/api/website/' + n));
      assert.equal(r.status, 503, n); assert.equal(r.json.ok, false); assert.equal(r.json.code, 'not_configured');
      assert.equal(r.json.items, undefined); assert.equal(r.json.data, undefined);
    }
    assert.equal(t.calls.length, 0);
    assert.equal((await t.call('/api/website/status')).json.mode, 'off');
  } finally { t.close(); }
});

/* ---- who may ask --------------------------------------------------------- */

test('access: no session is 401, a signed-in non-staff account is 403, and neither reaches the website', async () => {
  const t = await boot();
  try {
    for (const p of ['/api/website/overview', '/api/website/creators', '/api/website/applications', '/api/website/campaigns', '/api/website/status', '/api/website/anything']) {
      assert.equal((await t.call(p, { headers: {} })).status, 401, p);
      const r = await t.call(p, { headers: { 'x-test-user': 'creator' } });
      assert.equal(r.status, 403, p); assert.doesNotMatch(r.text, /sample_creator/);
    }
    assert.equal((await t.call('/api/website/creators', { method: 'POST', headers: {} })).status, 401);
    assert.equal((await t.call('/api/website/creators', { method: 'POST', headers: { 'x-test-user': 'creator' } })).status, 403);
    assert.equal(t.calls.length, 0, 'the website was never asked');
  } finally { t.close(); }
});

test('read only: staff cannot write through it; unknown paths are JSON 404s, not the page', async () => {
  const t = await boot();
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await t.call('/api/website/campaigns', { method });
      assert.equal(r.status, 405, method); assert.equal(r.json.code, 'read_only'); assert.equal(r.headers.allow, 'GET');
    }
    const r = await t.call('/api/website/approve'); assert.equal(r.status, 404); assert.equal(r.json.code, 'not_found');
    assert.equal(t.calls.length, 0);
  } finally { t.close(); }
});

/* ---- what is sent to the website ----------------------------------------- */

test('request: GET to the allow-listed path, the key only in x-vively-service-key, no redirects, a timeout, no body', async () => {
  const t = await boot();
  try {
    const r = await t.call('/api/website/overview', {
      headers: { 'x-test-user': 'staff', 'x-vively-service-key': 'browser-supplied', cookie: 'vively_session=abc', authorization: 'Bearer browser' } });
    assert.equal(r.status, 200);
    assert.equal(t.calls.length, 1);
    const c = t.calls[0];
    assert.equal(c.url, BASE + '/admin-service-overview');
    assert.equal(c.init.method, 'GET'); assert.equal(c.init.redirect, 'error'); assert.ok(c.init.signal, 'has a timeout signal');
    assert.equal(c.init.headers[api.KEY_HEADER], KEY);
    assert.deepEqual(Object.keys(c.init.headers).sort(), ['accept', api.KEY_HEADER, 'user-agent'].sort(), 'nothing from the browser is forwarded');
    assert.equal(c.init.body, undefined);
    assert.ok(!r.text.includes(KEY), 'the key is never in the browser response');
  } finally { t.close(); }
});

test('request: only declared, valid parameters are forwarded (sorted, canonical); the rest is refused with 400 and never sent', async () => {
  const t = await boot();
  try {
    const ok = await t.call(`/api/website/applications?sort=created_asc&status=pending&page=2&pageSize=10&campaignId=${CID}&includeTest=1`);
    assert.equal(ok.status, 200);
    assert.equal(t.calls[0].url, `${BASE}/admin-service-applications?campaignId=${CID}&includeTest=true&page=2&pageSize=10&sort=created_asc&status=pending`);
    const n = t.calls.length;
    const bad = [
      '/api/website/applications?foo=1', '/api/website/applications?status=bogus', '/api/website/applications?status[$ne]=x', '/api/website/applications?status=a&status=b',
      '/api/website/applications?page=0', '/api/website/applications?page=101', '/api/website/applications?pageSize=51', '/api/website/applications?page=1e3',
      '/api/website/applications?campaignId=notanid', '/api/website/applications?campaignId=%24ne', '/api/website/applications?includeTest=maybe',
      '/api/website/creators?username=Bad%20Name', '/api/website/creators?username=' + 'a'.repeat(31), '/api/website/creators?username=%7B%22%24ne%22%3Anull%7D',
      '/api/website/creators?sort=password_desc', '/api/website/campaigns?status=%24where', '/api/website/overview?page=1', '/api/website/overview?includeTest=',
      '/api/website/overview?fresh=2', '/api/website/overview?path=../admin&url=https://evil.example.invalid'
    ];
    for (const p of bad) { const r = await t.call(p); assert.equal(r.status, 400, p); assert.equal(r.json.code, 'bad_request', p); }
    assert.equal(t.calls.length, n, 'a refused request never reaches the website');
  } finally { t.close(); }
});

test('request: legacy campaign status and a username prefix are allowed values', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('/api/website/campaigns?status=legacy')).status, 200);
    assert.equal((await t.call('/api/website/creators?username=sample_c.1')).status, 200);
  } finally { t.close(); }
});

test('request: the write key is never read or sent', async () => {
  const t = await boot({ env: { ...ENV, WEBSITE_SERVICE_KEY_WRITE: 'write-key-should-never-be-used-1234567890123' } });
  try {
    await t.call('/api/website/creators');
    assert.ok(!JSON.stringify(t.calls).includes('write-key-should-never'));
  } finally { t.close(); }
});

/* ---- what comes back ------------------------------------------------------ */

test('allow-list: fields the website should not send (email, phone, real name, message, hashes) never reach the browser', async () => {
  const LEAK = { email: 'leak-email@example.invalid', phone: '010-0000-0000', realName: 'Leak Realname', fullName: 'Leak Fullname', message: 'leak-message-text', passwordHash: 'leak-hash', token: 'leak-token', birthday: '1990-01-01', instagram: 'leak_ig' };
  const answer = (name) => {
    const g = JSON.parse(JSON.stringify(GOOD[name]));
    if (g.items) {
      g.items = g.items.map((x) => ({ ...x, ...LEAK, applicationCounts: x.applicationCounts ? { ...x.applicationCounts, ...LEAK, byStatus: { ...x.applicationCounts.byStatus, ...LEAK } } : undefined }));
      Object.assign(g, LEAK);
    } else {
      Object.assign(g, LEAK);
      for (const k of ['creators', 'applications']) { g[k] = { ...g[k], ...LEAK }; g[k].daily = g[k].daily.map((d) => ({ ...d, ...LEAK })); g[k].weekly = g[k].weekly.map((d) => ({ ...d, ...LEAK })); }
      g.activeCreators = { ...g.activeCreators, ...LEAK };
    }
    return jsonRes(g);
  };
  const t = await boot({ answer });
  try {
    for (const n of ['overview', 'creators', 'applications', 'campaigns']) {
      const r = await t.call('/api/website/' + n);
      assert.equal(r.status, 200, n);
      for (const v of Object.values(LEAK)) assert.ok(!r.text.includes(v), n + ' leaked ' + v);
      for (const k of Object.keys(LEAK)) assert.ok(!r.text.includes('"' + k + '"'), n + ' leaked key ' + k);
    }
    const d = (n) => t.call('/api/website/' + n).then((r) => r.json.data);
    assert.deepEqual(Object.keys((await d('creators')).items[0]).sort(), ['activeStatus', 'applications', 'isTest', 'joinedAt', 'nationality', 'residence', 'username']);
    assert.deepEqual(Object.keys((await d('applications')).items[0]).sort(), ['appliedAt', 'campaignId', 'campaignRemoved', 'campaignTitle', 'id', 'reviewedAt', 'status', 'username']);
    assert.deepEqual(Object.keys((await d('campaigns')).items[0]).sort(), ['applicants', 'approved', 'brand', 'category', 'deadline', 'id', 'isActive', 'live', 'paused', 'spots', 'status', 'title']);
  } finally { t.close(); }
});

test('free-text residence and nationality: phone-like and email-like text is shown as [hidden]', () => {
  const P = { page: 1, pageSize: 25, total: 5, totalPages: 1 };
  const r = api.shapeCreators({ ...P, items: [
    { residence: '+82 10 1234 5678' }, { residence: 'call 010-1234-5678 now' }, { residence: 'me@example.test' },
    { residence: 'Sample country K', nationality: '(02) 123 4567 89' }, { residence: 'Seoul 06236' }] }).items;
  assert.deepEqual(r.map((x) => x.residence), ['[hidden]', '[hidden]', '[hidden]', 'Sample country K', 'Seoul 06236']);
  assert.equal(r[3].nationality, '[hidden]');
});

test('allow-list: an email or phone number typed into a text field is hidden, not passed on', () => {
  const P = { page: 1, pageSize: 25, total: 3, totalPages: 1 };
  const r = api.shapeCreators({ ...P, items: [{ username: 'someone@example.invalid' }, { username: '010 1234 5678' }, { username: 'sample_creator_9', nationality: 'a@b.invalid' }] });
  assert.equal(r.items[0].username, '[hidden]'); assert.equal(r.items[1].username, '[hidden]');
  assert.equal(r.items[2].username, 'sample_creator_9'); assert.equal(r.items[2].nationality, '[hidden]');
  const camp = api.shapeCampaigns({ ...P, items: [{ title: 'Launch 2026-12-01 event', brand: 'x', status: 'bogus', deadline: '2026-13-45' }] }).items[0];
  assert.equal(camp.title, 'Launch 2026-12-01 event', 'a date inside a title is not a phone number');
  assert.equal(camp.status, 'unknown'); assert.equal(camp.deadline, '');
});

test('shapes: strings capped and cleaned, counts whole non-negative numbers, timestamps moved to Korea time, pages capped at 50 rows', () => {
  const P = { page: 1, pageSize: 25, total: 1, totalPages: 1 };
  const r = api.shapeApplications({ ...P, items: [{ creatorUsername: 'a\u0000b\n\tc' + 'x'.repeat(200), status: 'selected', appliedAt: '2026-12-01T16:30:00.000Z' }] }).items[0];
  assert.ok(r.username.length <= 40); assert.ok(!/[\u0000-\u001f]/.test(r.username));
  assert.equal(r.appliedAt, '2026-12-02', '16:30 UTC is already the next day in Korea');
  assert.equal(api.shapeApplications({ ...P, items: [{ status: 'DROP TABLE' }] }).items[0].status, 'unknown');
  const cr = api.shapeCreators({ ...P, items: [{ applicationCounts: { total: -4 } }, { applicationCounts: { total: 3, byStatus: { pending: 1.9, hacked: 5, selected: 'x' } } }] }).items;
  assert.equal(cr[0].applications.total, null);
  assert.deepEqual(cr[1].applications, { total: 3, byStatus: { pending: 1 } });
  const big = api.shapeCreators({ ...P, items: Array.from({ length: 200 }, (_, i) => ({ username: 'u' + i })) });
  assert.equal(big.items.length, 50);
});

test('overview: shaped series, Korea-day as-of date, and an honest "not tracked yet" (null) for active creators', async () => {
  const t = await boot();
  try {
    const r = await t.call('/api/website/overview');
    assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.source, 'website'); assert.equal(r.json.cached, false);
    const d = r.json.data;
    assert.equal(d.activeCreators, null);
    assert.equal(d.asOfDate, '2026-12-03', '16:30 UTC on Dec 2 is Dec 3 in Korea');
    assert.equal(d.creators.total, 10); assert.equal(d.applications.today, 2); assert.equal(d.creators.weekly.length, 2); assert.equal(d.creators.monthly[1].month, '2026-12');
    assert.match(r.headers['cache-control'], /no-store/);
  } finally { t.close(); }
  const tracked = await boot({ answer: () => jsonRes({ ...GOOD.overview, activeCreators: { status: 'tracked', last24h: 1, last7d: 4, last30d: 9 } }) });
  try { assert.deepEqual((await tracked.call('/api/website/overview')).json.data.activeCreators, { last24h: 1, last7d: 4, last30d: 9 }); } finally { tracked.close(); }
});

test('overview: new aggregate counts pass the allow-list; absent or malformed ones become null, never an error', async () => {
  const keys = ['east_asia', 'southeast_asia', 'south_asia', 'europe', 'americas', 'elsewhere'];
  const groups = ['instagram_only', 'instagram_tiktok', 'tiktok_only', 'other', 'not_set'];
  const full = { ...GOOD.overview, campaigns: series(3),
    nationalities: { unrecognised: 2, items: [{ name: 'Japan', count: 4, email: 'a@b.co' }, { name: 'a@b.co', count: 1 }, { name: '<b>x</b>', count: 1 }, { name: 'Vietnam', count: 'many' }] },
    regions: keys.map((region) => ({ region, count: 1, who: 'x' })), campaignPlatforms: groups.map((group) => ({ group, count: 2 })) };
  const d = api.shapeOverview(full);
  assert.deepEqual(d.nationalities, { items: [{ name: 'Japan', count: 4 }], unrecognised: 2 });
  assert.deepEqual(d.regions[0], { region: 'east_asia', count: 1 });
  assert.equal(d.campaignPlatforms.length, 5); assert.equal(d.campaigns.total, 30);
  const old = api.shapeOverview(GOOD.overview);
  for (const k of ['campaigns', 'nationalities', 'regions', 'campaignPlatforms']) assert.equal(old[k], null, k);
  const bad = api.shapeOverview({ ...GOOD.overview, campaigns: { total: 'x' }, nationalities: { items: 'x' }, regions: [{ region: 'mars', count: 1 }], campaignPlatforms: {} });
  for (const k of ['campaigns', 'nationalities', 'regions', 'campaignPlatforms']) assert.equal(bad[k], null, k);
});

/* ---- failures are errors, never zero ------------------------------------- */

async function failureCase(answer, status, code) {
  const t = await boot({ answer });
  try {
    for (const n of ['overview', 'creators', 'applications', 'campaigns']) {
      const r = await quiet(() => t.call('/api/website/' + n));
      assert.equal(r.status, status, n + ' status'); assert.equal(r.json.ok, false, n); assert.equal(r.json.code, code, n);
      assert.equal(r.json.data, undefined, n + ': no data on failure');
      assert.ok(typeof r.json.error === 'string' && r.json.error.length > 5);
      assert.ok(!r.text.includes(KEY) && !r.text.includes('example.invalid'), 'no key or upstream address in the error');
    }
    const before = t.calls.length;
    await quiet(() => t.call('/api/website/creators'));
    assert.equal(t.calls.length, before + 1, 'a failure is not cached: the next request asks again');
  } finally { t.close(); }
}
test('failure: website 500 -> 502 upstream_error', () => failureCase(() => jsonRes({ error: 'secret internals' }, 500), 502, 'upstream_error'));
test('failure: website refuses the key -> 502 upstream_refused', () => failureCase(() => jsonRes({}, 401), 502, 'upstream_refused'));
test('failure: website 403 -> 502 upstream_refused', () => failureCase(() => jsonRes({}, 403), 502, 'upstream_refused'));
test('failure: website 429 -> 502 upstream_busy', () => failureCase(() => jsonRes({}, 429), 502, 'upstream_busy'));
test('failure: website 400 or 503 -> upstream_error', () => failureCase(() => jsonRes({ error: 'Service unavailable' }, 503), 502, 'upstream_error'));
test('failure: timeout -> 504 timeout', () => failureCase(() => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }, 504, 'timeout'));
test('failure: network error -> 502 unreachable', () => failureCase(() => { throw new TypeError('fetch failed: getaddrinfo ENOTFOUND website.example.invalid'); }, 502, 'unreachable'));
test('failure: not JSON -> 502 bad_response', () => failureCase(() => jsonRes('<html>maintenance</html>'), 502, 'bad_response'));
test('failure: JSON of the wrong shape is an error, not "zero rows"', async () => {
  for (const body of [{}, [], null, 'x', { items: 'nope' }, { items: [] }, { ...PAGE }, { items: [], page: 1, pageSize: 25, total: 'many', totalPages: 1 }]) {
    const t = await boot({ answer: () => jsonRes(body) });
    try {
      for (const n of ['creators', 'applications', 'campaigns']) {
        const r = await quiet(() => t.call('/api/website/' + n)); assert.equal(r.json.code, 'bad_response', n + ' ' + JSON.stringify(body));
      }
    } finally { t.close(); }
  }
  const bads = [{}, { asOf: 'nope', creators: series(1), applications: series(1) }, { ...GOOD.overview, creators: undefined }, { ...GOOD.overview, applications: { ...series(1), daily: 'x' } },
    { ...GOOD.overview, creators: { ...series(1), total: 'many' } }, { ...GOOD.overview, creators: { ...series(1), daily: [{ nonsense: 1 }] } }, { ...GOOD.overview, applications: { ...series(1), monthly: [{ month: '2026-13', count: 1 }] } }];
  for (const body of bads) {
    const t = await boot({ answer: () => jsonRes(body) });
    try { const r = await quiet(() => t.call('/api/website/overview')); assert.equal(r.json.code, 'bad_response', JSON.stringify(body).slice(0, 80)); } finally { t.close(); }
  }
});
test('failure: an oversized answer is refused', async () => {
  const t = await boot({ answer: () => ({ ok: true, status: 200, headers: new Map([['content-length', String(50 * 1024 * 1024)]]), text: async () => '{}' }) });
  try { assert.equal((await quiet(() => t.call('/api/website/creators'))).json.code, 'bad_response'); } finally { t.close(); }
});
test('an empty page from a healthy website is a real empty answer (ok: true, total 0), distinct from an error', async () => {
  const t = await boot({ answer: () => jsonRes({ ...PAGE, total: 0, items: [] }) });
  try { const r = await t.call('/api/website/creators'); assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.deepEqual(r.json.data.items, []); assert.equal(r.json.data.total, 0); } finally { t.close(); }
});

/* ---- cache ---------------------------------------------------------------- */

test('cache: a few minutes, one upstream call per distinct query; Refresh only every 10 seconds; time expires it', async () => {
  let clock = 1_000_000;
  const t = await boot({ now: () => clock });
  try {
    const a = await t.call('/api/website/campaigns'); assert.equal(a.json.cached, false);
    clock += 3_000;
    const forcedTooSoon = await t.call('/api/website/campaigns?fresh=1'); assert.equal(forcedTooSoon.json.cached, true, 'refresh inside the gap is served from cache');
    assert.equal(t.calls.length, 1);
    clock += 57_000;
    const b = await t.call('/api/website/campaigns'); assert.equal(b.json.cached, true); assert.equal(t.calls.length, 1);
    const other = await t.call('/api/website/campaigns?page=2'); assert.equal(other.json.cached, false); assert.equal(t.calls.length, 2, 'a different query is a different entry');
    clock += 5 * 60_000;
    const c = await t.call('/api/website/campaigns'); assert.equal(c.json.cached, false); assert.equal(t.calls.length, 3, 'expired after the cache time');
    clock += 11_000;
    const d = await t.call('/api/website/campaigns?fresh=1'); assert.equal(d.json.cached, false); assert.equal(t.calls.length, 4, 'a real refresh asks again');
    const e = await t.call('/api/website/campaigns?status=draft&page=1'); const f = await t.call('/api/website/campaigns?page=1&status=draft');
    assert.equal(f.json.cached, true, 'parameter order does not matter'); void e;
  } finally { t.close(); }
});

test('cache: simultaneous requests share one upstream call', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const t = await boot({ answer: async (name) => { await gate; return jsonRes(GOOD[name]); } });
  try {
    const all = [t.call('/api/website/creators'), t.call('/api/website/creators'), t.call('/api/website/creators')];
    await new Promise((r) => setTimeout(r, 100)); release();
    const rs = await Promise.all(all);
    assert.ok(rs.every((r) => r.status === 200)); assert.equal(t.calls.length, 1);
  } finally { t.close(); }
});

test('cache: bounded, so a crafted run of different queries cannot grow memory without limit', async () => {
  const t = await boot();
  try {
    for (let p = 1; p <= 100; p++) for (const s of ['created_desc', 'created_asc', 'title_asc']) await t.call(`/api/website/campaigns?page=${p}&sort=${s}`);
    const before = t.calls.length;
    await t.call('/api/website/campaigns?page=1&sort=created_desc');
    assert.equal(t.calls.length, before + 1, 'the oldest entry was evicted (cache holds at most 200)');
  } finally { t.close(); }
});

/* ---- mock mode ------------------------------------------------------------- */

test('mock: development with WEBSITE_API_MOCK=1 serves FAKE data labelled sample, without any website', async () => {
  const t = await boot({ env: { ...LIST, WEBSITE_API_MOCK: '1', NODE_ENV: 'development' } });
  try {
    const st = await t.call('/api/website/status'); assert.equal(st.json.mode, 'sample');
    for (const n of ['overview', 'creators', 'applications', 'campaigns']) {
      const r = await t.call('/api/website/' + n);
      assert.equal(r.status, 200, n); assert.equal(r.json.source, 'sample', n);
      assert.ok(!/@/.test(r.text), n + ': no email-like text in sample data');
    }
    const ov = (await t.call('/api/website/overview')).json.data;
    assert.ok(ov.creators.total > 20 && ov.asOfDate);
    assert.equal(ov.activeCreators, null);
    const ovT = (await t.call('/api/website/overview?includeTest=true')).json.data;
    assert.ok(ovT.creators.total > ov.creators.total && ovT.includeTest === true, 'test accounts only when asked');
    const cr = (await t.call('/api/website/creators?includeTest=true&pageSize=50')).json.data.items;
    assert.ok(cr.some((c) => c.isTest) && cr.every((c) => /^(sample_creator|test_account)_/.test(c.username)));
    assert.ok(!(await t.call('/api/website/creators?pageSize=50')).json.data.items.some((c) => c.isTest), 'test accounts hidden by default');
    assert.equal(t.calls.length, 0, 'no network call in mock mode');
  } finally { t.close(); }
});

test('mock: it follows the same paging, sort and filter rules as the website', async () => {
  const t = await boot({ env: { ...LIST, WEBSITE_API_MOCK: '1' } });
  try {
    const p1 = (await t.call('/api/website/creators?pageSize=10&sort=username_asc')).json.data;
    assert.equal(p1.items.length, 10); assert.equal(p1.page, 1); assert.ok(p1.totalPages > 1);
    const names = p1.items.map((c) => c.username); assert.deepEqual(names, names.slice().sort());
    const p2 = (await t.call('/api/website/creators?pageSize=10&sort=username_asc&page=2')).json.data;
    assert.ok(p2.items[0].username > names[9]);
    const pre = (await t.call('/api/website/creators?username=sample_creator_00')).json.data;
    assert.ok(pre.total > 0 && pre.items.every((c) => c.username.startsWith('sample_creator_00')));
    const pend = (await t.call('/api/website/applications?status=pending&pageSize=50')).json.data;
    assert.ok(pend.total > 0 && pend.items.every((a) => a.status === 'pending'));
    const camp = (await t.call('/api/website/campaigns?status=draft')).json.data;
    assert.equal(camp.total, 1); assert.equal(camp.items[0].status, 'draft');
  } finally { t.close(); }
});

test('mock: the sample figures agree with each other (one set of records)', () => {
  const now = new Date('2026-12-03T05:00:00Z');
  const all = (n, q) => { const first = mock.payload(n, now, { ...q, pageSize: '50' }); let items = first.items; for (let p = 2; p <= first.totalPages; p++) items = items.concat(mock.payload(n, now, { ...q, pageSize: '50', page: String(p) }).items); return { total: first.total, items }; };
  const ov = mock.payload('overview', now, {}), cr = all('creators', {}), ap = all('applications', {}), cp = all('campaigns', {});
  assert.equal(ov.creators.total, cr.total);
  assert.equal(ov.applications.total, ap.total);
  assert.equal(cr.items.reduce((a, c) => a + c.applicationCounts.total, 0), ap.total);
  assert.equal(cp.items.reduce((a, c) => a + c.applicationCount, 0), ap.total);
  assert.equal(ov.creators.daily.length, 30); assert.equal(ov.creators.weekly.length, 12); assert.equal(ov.creators.monthly.length, 12);
  assert.equal(ov.creators.daily[29].date, '2026-12-03');
  assert.equal(ov.creators.today, ov.creators.daily[29].count);
  const withTest = mock.payload('overview', now, { includeTest: 'true' });
  assert.ok(withTest.creators.total > ov.creators.total);
});

test('mock: in production it is ignored and the routes say "not set up" instead of inventing numbers', async () => {
  const t = await boot({ env: { ...LIST, WEBSITE_API_MOCK: '1', NODE_ENV: 'production' } });
  try {
    const r = await quiet(() => t.call('/api/website/overview'));
    assert.equal(r.status, 503); assert.equal(r.json.code, 'not_configured'); assert.doesNotMatch(r.text, /Sample/);
    assert.equal((await t.call('/api/website/status')).json.mode, 'off');
  } finally { t.close(); }
});

/* ---- who may use the section (named list, enforced on the server) --------- */

test('named list: parsing accepts comma, space and semicolon, quotes and capitals; things without @ are dropped', () => {
  assert.deepEqual(api.parseAllowList('A@example.test, b@example.test;"C@Example.test"  d@example.test'), ['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test']);
  assert.deepEqual(api.parseAllowList(''), []); assert.deepEqual(api.parseAllowList(undefined), []); assert.deepEqual(api.parseAllowList('nobody, none'), []);
});

test('named list: unset, empty or unreadable means NOBODY, even valid staff and even in sample mode; the website is never called', async () => {
  for (const extra of [{}, { WEBSITE_SECTION_EMAILS: '' }, { WEBSITE_SECTION_EMAILS: '   ' }, { WEBSITE_SECTION_EMAILS: 'no-at-sign' }]) {
    for (const env of [{ ...ENV, ...extra, WEBSITE_SECTION_EMAILS: extra.WEBSITE_SECTION_EMAILS }, { WEBSITE_API_MOCK: '1', ...extra }]) {
      if (env.WEBSITE_SECTION_EMAILS === undefined) delete env.WEBSITE_SECTION_EMAILS;
      const t = await boot({ env });
      try {
        for (const p of ['/api/website/status', '/api/website/overview', '/api/website/creators', '/api/website/applications', '/api/website/campaigns', '/api/website/nothing']) {
          const r = await quiet(() => t.call(p));
          assert.equal(r.status, 403, p + ' ' + JSON.stringify(extra)); assert.equal(r.json.code, 'no_access');
          assert.equal(r.json.error, 'You do not have access to the Website section.'); assert.equal(r.json.data, undefined);
        }
        assert.equal(t.calls.length, 0);
      } finally { t.close(); }
    }
  }
});

test('named list: a listed account is served; another staff account gets the plain refusal on every route and method', async () => {
  const t = await boot({ env: { ...ENV, WEBSITE_SECTION_EMAILS: ' STAFF@example.test ; someone-else@example.test' } });
  try {
    assert.equal((await t.call('/api/website/status')).json.mode, 'live');
    assert.equal((await t.call('/api/website/creators')).status, 200);
    const n = t.calls.length;
    for (const p of ['/api/website/status', '/api/website/overview', '/api/website/creators?page=1', '/api/website/applications', '/api/website/campaigns', '/api/website/other']) {
      const r = await t.call(p, { headers: { 'x-test-user': 'staff2' } });
      assert.equal(r.status, 403, p); assert.equal(r.json.code, 'no_access'); assert.doesNotMatch(r.text, /sample_creator/);
      assert.match(r.headers['cache-control'], /no-store/);
    }
    for (const method of ['POST', 'DELETE']) assert.equal((await t.call('/api/website/campaigns', { method, headers: { 'x-test-user': 'staff2' } })).status, 403, method);
    assert.equal(t.calls.length, n, 'the other staff account caused no call to the website');
    assert.equal((await t.call('/api/website/creators', { headers: {} })).status, 401, 'no session is still 401');
    assert.equal((await t.call('/api/website/creators', { headers: { 'x-test-user': 'creator' } })).json.auth, 'forbidden', 'non-staff still refused by the staff guard first');
  } finally { t.close(); }
});

test('named list: it does not matter that an address is staff; only the named list counts', async () => {
  const t = await boot({ env: { ...ENV, WEBSITE_SECTION_EMAILS: 'other-staff@example.test' } });
  try {
    assert.equal((await t.call('/api/website/creators')).status, 403);                                   /* staff@ is not on the list */
    assert.equal((await t.call('/api/website/creators', { headers: { 'x-test-user': 'staff2' } })).status, 200);
  } finally { t.close(); }
});
