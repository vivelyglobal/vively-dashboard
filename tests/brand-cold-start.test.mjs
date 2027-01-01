import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { format } from 'node:util';

/* Brand page cold start (research/pm-next/395). Fake data only, fake Mongo, no network.
   1. the health route is tiny, open and needs no database
   2. boot order: the port opens first; the database connection and index checks start AFTER it; a brand request that arrives
      while the connection is still being made gets the normal, correct answer (it waits on the same connection)
   3. the booking indexes are ensured together, and one failure does not stop the others
   4. the brand data call reads its four independent sources together, reads every one of them FRESH on every request (no cache:
      security 316 F7), and a failure of one never fails the page or shows data that was not read */
const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRELOAD = path.join(ROOT, 'tests', 'helpers', 'fake-mongo-boot.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* a free port inside the range reserved for fixture servers (3300-3399) */
async function freePort() {
  for (let p = 3330; p < 3400; p++) {
    const ok = await new Promise((res) => { const s = net.createServer(); s.once('error', () => res(false)); s.listen(p, '127.0.0.1', () => s.close(() => res(true))); });
    if (ok) return p;
  }
  throw new Error('no free port in 3300-3399');
}
function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const r = http.request({ host: '127.0.0.1', port, path: p, headers, agent: false }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8'), ms: Date.now() - t0 }));
    });
    r.on('error', reject); r.end();
  });
}

/* boots the REAL server.js, with the fake database preloaded; returns what it printed, in order */
async function boot({ connectMs, rtt = 20 }) {
  const port = await freePort();
  const out = path.join(os.tmpdir(), 'vively-cold-' + port + '.json');
  const env = { PATH: process.env.PATH, PORT: String(port), MONGODB_URI: 'fake://fixture', MONGODB_DB: 'fx', STAFF_EMAILS: 'fixture@example.test',
    TWO_FACTOR_ENFORCE: 'on', FX_REPO: ROOT, FX_LINKS: '1', FX_N: '6', FX_RTT: String(rtt), FX_CONNECT: String(connectMs), FX_TRACE: '1', FX_OUT: out };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.NODE_PATH) env.NODE_PATH = process.env.NODE_PATH;
  const child = spawn(process.execPath, ['-r', PRELOAD, 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  child.stderr.on('data', () => {});
  child.stdout.on('data', (b) => String(b).split('\n').forEach((l) => { if (l) lines.push(l); }));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 30000);
    const iv = setInterval(() => { if (lines.some((l) => l.includes('VIVELY app listening on port'))) { clearInterval(iv); clearTimeout(t); resolve(); } }, 10);
    child.on('exit', () => reject(new Error('server exited early')));
  });
  return { port, lines, token: () => JSON.parse(fs.readFileSync(out, 'utf8')).tokens[0], stop() { child.kill(); try { fs.unlinkSync(out); } catch (e) { /* already gone */ } } };
}

test('health: GET /api/health is tiny JSON, needs no sign-in and no database', async () => {
  const s = await boot({ connectMs: 1500 });
  try {
    const r = await get(s.port, '/api/health');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /json/);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.ok(r.body.length < 300, 'tiny: ' + r.body.length + ' bytes');
    assert.deepEqual(Object.keys(j).sort(), ['database', 'notion', 'ok', 'service']);
    assert.ok(!/mongodb|token|secret|key/i.test(r.body.replace('"database":"configured"', '')), 'no secret-looking text');
    /* answered while the database connection (1500 ms here) was still being made: it does not wait for the database */
    assert.ok(!s.lines.some((l) => l.startsWith('FXCONNECTED')), 'the connection had not finished when health answered');
    assert.ok(r.ms < 1000, 'answered fast: ' + r.ms + ' ms');
  } finally { s.stop(); }
});

test('boot order: the port opens before any database work; a brand page opened during warm-up gets the correct answer', async () => {
  const s = await boot({ connectMs: 1500 });
  try {
    const at = (prefix) => s.lines.findIndex((l) => l.startsWith(prefix) || l.includes(prefix));
    const listen = at('VIVELY app listening on port');
    assert.ok(listen >= 0);
    /* nothing touched the database before the port was open (the fixture seeding line is not a database call) */
    const before = s.lines.slice(0, listen).filter((l) => l.startsWith('FXOP'));
    assert.deepEqual(before, [], 'no database operation before listen');
    /* ...and the warm-up starts right after it */
    await sleep(150);
    const conn = at('FXOP');
    assert.ok(conn > listen, 'the connection starts after listen');
    assert.ok(/client\.connect/.test(s.lines[conn]), 'the first database call is the connection');
    assert.ok(!s.lines.some((l) => l.startsWith('FXCONNECTED')), 'still connecting');
    /* a brand opens its page right now, during warm-up: it waits on the same connection, then gets the full, correct page data */
    const tok = s.token();
    const r = await get(s.port, '/api/client/' + tok);
    assert.equal(r.status, 200);
    const b = JSON.parse(r.body);
    assert.equal(b.ok, true);
    assert.equal(b.rows.length, 9, 'six workspace creators plus the three website creators Vively confirmed: the full list, not a partial one');
    assert.ok(r.ms >= 800, 'it really did wait for the connection: ' + r.ms + ' ms');
    /* the warm-up also ran the index checks once, all together (fewer waits than twelve in a row) */
    const idx = s.lines.filter((l) => /createIndex/.test(l)).length;
    assert.ok(idx >= 12, 'index checks ran: ' + idx);
    /* a wrong link during warm-up is still refused */
    const bad = await get(s.port, '/api/client/' + 'x'.repeat(43));
    assert.equal(bad.status, 404);
  } finally { s.stop(); }
});

test('indexes: the booking indexes start together; one failing does not stop the rest', async () => {
  const { ensureBookingIndexes } = require('../server/booking-routes.js');
  let live = 0, peak = 0; const tried = [];
  const client = { db: () => ({ collection: (name) => ({ createIndex: async (keys) => {
    tried.push(name + ':' + Object.keys(keys).join(','));
    live++; peak = Math.max(peak, live);
    await sleep(15); live--;
    if (name === 'post_submissions' && keys.bookingId) throw new Error('boom');
    return 'ok';
  } }) }) };
  const errors = []; const orig = console.error; console.error = (...a) => errors.push(a.join(' '));
  try { await ensureBookingIndexes(client, 'fx'); } finally { console.error = orig; }
  assert.equal(tried.length, 11, 'every index was attempted');
  assert.ok(peak >= 8, 'started together: peak ' + peak);
  assert.equal(errors.length, 1, 'the failure was logged once');
  assert.match(errors[0], /post_submissions/);
  /* no client: nothing happens, nothing throws */
  await ensureBookingIndexes(null, 'fx');
});

/* ---- the brand data call, on real express with a fake database ---- */
const express = require('express');
const CV = require('../server/client-views.js');
function brandApp(reads, extra) {
  const doc = (id, extra) => Object.assign({ _id: id }, extra);
  const link = doc('lnk_cold1', { campaignId: 'cmpA', tokenHash: CV.sha256Hex('tokenForCold0001'), createdAt: '2026-12-20T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', revokedAt: null,
    campaigns: [{ campaignId: 'cmpA', tab: 'tabaaaaa', name: 'A', open: true }] });
  const view = doc('lnk_cold1', { campaignId: 'cmpA', builtRevision: 1, builtAt: '2026-12-25T00:00:00Z', payload: { campaign: { name: 'A' }, counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 },
    rows: [{ handle: '@one_fx', bucket: 'confirmed', followers: 1000 }], regions: [] } });
  let live = 0;
  const track = (name, fn) => async (...a) => { live++; reads.peak = Math.max(reads.peak, live); reads.n[name] = (reads.n[name] || 0) + 1; await sleep(reads.slowMs && name === 'booked' ? reads.slowMs : 25); try { return await fn(...a); } finally { live--; } };
  const coll = (rows) => ({ createIndex: async () => 'ix', findOne: async (f) => structuredClone(rows.find((r) => Object.entries(f).every(([k, v]) => r[k] === v)) || null), updateOne: async () => ({}),
    find: () => ({ toArray: track('history', async () => { if (reads.failHistory) throw new Error('history down'); return structuredClone(reads.history); }) }) });
  const cols = { client_links: coll([link]), client_views: coll([view]), client_link_events: coll([]), client_view_history: coll([]) };
  const client = { db: () => ({ collection: (n) => cols[n] || coll([]) }) };
  const deps = { getMongoClient: async () => client, MONGODB_DB: 'fx', MONGODB_URI: 'fake://', loadWorkspaceDoc: async () => null, getWorkspaceRevision: async () => 1, requireStaff: (f) => f,
    rateLimiter: () => () => true, clientIp: () => '10.0.0.1', helpers: { statusOf: () => '', visitSlot: () => '', contentUrl: () => '', safeUrl: () => '' },
    pageFile: path.join(ROOT, 'client.html'), log: { error: (...a) => { reads.logged.push(format(...a)); }, warn() {}, log() {} },
    showCreatorMetrics: () => reads.metrics, showCreatorPics: () => false, creatorPics: {},
    creatorReach: track('reach', async () => { if (reads.failReach) throw new Error('reach down'); return structuredClone(reads.reach); }),
    bookedVisits: track('booked', async () => { if (reads.failBooked) throw new Error('booked down'); return structuredClone(reads.booked); }),
    confirmedApplicants: track('confirmed', async () => { if (reads.failConfirmed) throw new Error('confirmed down'); return structuredClone(reads.confirmed); }) };
  const cv = CV.createClientViews(Object.assign(deps, extra || {}));
  const app = express(); cv.mount(app); return app;
}
async function withApp(reads, fn, extra) {
  const app = brandApp(reads, extra); const port = await freePort();
  const srv = await new Promise((r) => { const s = app.listen(port, '127.0.0.1', () => r(s)); });
  try { await fn(port); } finally { srv.close(); srv.closeAllConnections(); }
}
const fresh = () => ({ peak: 0, n: {}, logged: [], metrics: true, history: [], booked: [{ handle: '@one_fx', igUrl: '', visitDate: '2027-01-05', visitTime: '14:00' }],
  confirmed: [{ handle: '@extra_fx', igUrl: '', followers: 500, visitDate: '', visitTime: '', nationality: '', tiktok: '', tiktokFollowers: 0, youtubeUrl: '', otherSns: [], contentTypes: [] }],
  reach: [{ handle: 'one_fx', views: [9000, 7000, 6000], readAt: new Date().toISOString().slice(0, 10) }] });
const URL_ = '/api/client/tokenForCold0001';

test('brand data call: the four independent reads run together, and every request reads them fresh (no cache)', async () => {
  const reads = fresh();
  await withApp(reads, async (port) => {
    const a = await get(port, URL_); const A = JSON.parse(a.body);
    assert.equal(a.status, 200);
    assert.equal(reads.peak, 4, 'booked, confirmed, reach and history in flight at the same time');
    assert.deepEqual(A.rows.map((r) => r.handle), ['@one_fx', '@extra_fx'], 'stored row plus the website creator Vively confirmed');
    assert.equal(A.booked.length, 1);
    assert.ok(A.showMetrics, 'numbers shown while the switch is on');
    assert.deepEqual(Object.assign({}, reads.n), { booked: 1, confirmed: 1, reach: 1, history: 1 });
    /* a second request reads everything again: a withdrawn reading, a changed list or a switch flip shows at once */
    reads.reach = []; reads.booked = []; reads.confirmed = [];
    const b = JSON.parse((await get(port, URL_)).body);
    assert.deepEqual(reads.n, { booked: 2, confirmed: 2, reach: 2, history: 2 });
    assert.deepEqual(b.rows.map((r) => r.handle), ['@one_fx'], 'the confirmed creator is gone on the very next read');
    assert.equal(b.booked, undefined);
    assert.equal(b.showMetrics, undefined, 'a withdrawn reading is gone on the very next read');
    reads.reach = fresh().reach; reads.metrics = false;
    const c = JSON.parse((await get(port, URL_)).body);
    assert.equal(c.showMetrics, undefined, 'switch off: numbers stop at once');
    assert.equal(reads.n.reach, 2, 'switch off: the reach store is not even read');
  });
});

test('brand data call: a failed read never fails the page and never invents data', async () => {
  for (const [flag, gone] of [['failBooked', 'booked'], ['failConfirmed', 'extra'], ['failReach', 'showMetrics'], ['failHistory', 'history']]) {
    const reads = fresh(); reads[flag] = true;
    reads.history = [{ day: '2026-11-20', n: 1, fol: 100, posted: 0 }];
    await withApp(reads, async (port) => {
      const r = await get(port, URL_); const B = JSON.parse(r.body);
      assert.equal(r.status, 200, flag);
      assert.equal(B.ok, true, flag);
      assert.ok(B.rows.some((x) => x.handle === '@one_fx'), flag + ': the stored rows are still there');
      if (gone === 'booked') assert.equal(B.booked, undefined);
      if (gone === 'extra') assert.ok(!B.rows.some((x) => x.handle === '@extra_fx'));
      if (gone === 'showMetrics') { assert.equal(B.showMetrics, undefined); assert.ok(!B.rows.some((x) => x.reach)); }
      if (gone === 'history') assert.equal(B.history, undefined);
      assert.ok(reads.logged.length >= 1, flag + ': the failure is logged');
      assert.ok(!reads.logged.some((l) => /tokenForCold/.test(l)), 'no token in the log');
    });
  }
});

test('brand data call: a revoked or unknown link is refused before any of the four reads start', async () => {
  const reads = fresh();
  await withApp(reads, async (port) => {
    const r = await get(port, '/api/client/tokenForOther001');
    assert.equal(r.status, 404);
    assert.deepEqual(reads.n, {}, 'nothing was read for a link that is not valid');
  });
});

/* ---- the picture route reads ONE creator's reading, not the whole document, and still checks every picture ---- */
const today = () => new Date().toISOString().slice(0, 10);
function picExtra(reads, withFor) {
  const e = Object.assign({
    showCreatorMetrics: () => true, showCreatorPics: () => true,
    creatorPics: { get: async (key) => (key === 'keyone00001' ? { handle: 'one_fx', bytes: Buffer.from([1, 2, 3]) } : key === 'keyother001' ? { handle: 'someone_else', bytes: Buffer.from([1]) } : null) }
  });
  if (withFor) e.creatorReachFor = async (h) => { reads.forCalls.push(h); return structuredClone(reads.reach).filter((x) => x.handle === h); };
  return e;
}
test('pictures: with a per-creator read, only that creator is asked for, on every picture; the same checks still refuse what they refused', async () => {
  const reads = fresh(); reads.forCalls = [];
  reads.reach = [{ handle: 'one_fx', views: [1, 2, 3], readAt: today(), avatarKey: 'keyone00001', thumbKeys: [] },
    { handle: 'someone_else', views: [1, 2, 3], readAt: today(), avatarKey: 'keyother001', thumbKeys: [] }];
  await withApp(reads, async (port) => {
    const ok = await get(port, URL_ + '/img/keyone00001');
    assert.equal(ok.status, 200);
    assert.deepEqual(reads.forCalls, ['one_fx'], 'asked for this creator only');
    await get(port, URL_ + '/img/keyone00001');
    assert.equal(reads.forCalls.length, 2, 'asked again on the second picture: nothing is kept');
    /* a picture of a creator who is NOT on this link's list is the same plain 404 */
    assert.equal((await get(port, URL_ + '/img/keyother001')).status, 404);
    /* a reading that is withdrawn (gone from the store) stops the picture on the very next request */
    reads.reach = [];
    assert.equal((await get(port, URL_ + '/img/keyone00001')).status, 404);
    /* a key that is no longer the creator's current one */
    reads.reach = [{ handle: 'one_fx', views: [1, 2, 3], readAt: today(), avatarKey: 'keynew000001', thumbKeys: [] }];
    assert.equal((await get(port, URL_ + '/img/keyone00001')).status, 404);
    /* an old reading */
    reads.reach = [{ handle: 'one_fx', views: [1, 2, 3], readAt: '2020-01-01', avatarKey: 'keyone00001', thumbKeys: [] }];
    assert.equal((await get(port, URL_ + '/img/keyone00001')).status, 404);
  }, picExtra(reads, true));
});
test('pictures: without a per-creator read the whole-list read still works (fallback)', async () => {
  const reads = fresh(); reads.forCalls = [];
  reads.reach = [{ handle: 'one_fx', views: [1, 2, 3], readAt: today(), avatarKey: 'keyone00001', thumbKeys: [] }];
  await withApp(reads, async (port) => {
    assert.equal((await get(port, URL_ + '/img/keyone00001')).status, 200);
    assert.equal(reads.n.reach, 1);
  }, picExtra(reads, false));
});

/* ---- the view build: one pass over the posts, same answer as the old scan ---- */
import fsx from 'node:fs'; import vm from 'node:vm'; import cryptoX from 'node:crypto';
test('view build: the first post record of a creator wins, gaps and duplicates behave as the scan did', () => {
  const src = fsx.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto: cryptoX, Buffer, Map, Number });
  vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) + '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx);
  const h = { statusOf: ctx.api.partnerStatusOf, visitSlot: ctx.api.partnerVisitSlot, contentUrl: ctx.api.partnerContentUrl, safeUrl: ctx.api.partnerSafeUrl, now: () => Date.now(), showGender: () => false, showNationality: () => false };
  const mk = (id, extra) => Object.assign({ id: 'p' + id, campaignId: 'c1', creatorId: 'cr' + id, stage: 'confirmed', importedStatus: 'Confirmed' }, extra);
  const db = { campaigns: [{ id: 'c1', brand: 'B', name: 'N', kind: 'Offline Visit', status: 'live' }],
    creators: [1, 2, 3, 4].map((i) => ({ id: 'cr' + i, handle: '@h' + i, followers: 1000 })),
    participants: [mk(1), mk(2), mk(3), mk(4, { content: { url: 'https://www.instagram.com/reel/FALLBACK4/' } })],
    socialContent: [null, { participantId: 'p1', url: 'https://www.instagram.com/reel/FIRST1/', postedAt: '2026-12-01', format: 'Reel', views: 10 },
      { participantId: 'p1', url: 'https://www.instagram.com/reel/SECOND1/', postedAt: '2026-12-02', format: 'Reel', views: 99 },
      { participantId: 'p3', postedAt: '2026-12-03', format: 'Story', views: 5 }, /* a record with no address: the scan stops at it, so no fallback to a later one */
      { participantId: 'p3', url: 'https://www.instagram.com/reel/LATER3/' }] };
  const b = CV.buildClientView(db, 'c1', h);
  const by = Object.fromEntries(b.rows.map((r) => [r.handle, r]));
  assert.equal(by['@h1'].contentUrl, 'https://www.instagram.com/reel/FIRST1/');
  assert.equal(by['@h1'].postedDate, '2026-12-01');
  assert.equal(by['@h2'].contentUrl, '', 'no record, no fallback: empty');
  assert.equal(by['@h3'].contentUrl, '', 'first record has no address: the later one is not used');
  assert.equal(by['@h3'].postedDate, '2026-12-03');
  assert.equal(by['@h4'].contentUrl, 'https://www.instagram.com/reel/FALLBACK4/', 'no record: the participant own address');
  assert.equal(b.rows.length, 4);
});

test('slow page: a brand page that takes over 3 s writes one timing line with numbers only, no token', async () => {
  const reads = fresh(); reads.slowMs = 3100;
  await withApp(reads, async (port) => {
    const r = await get(port, URL_);
    assert.equal(r.status, 200);
    const line = reads.logged.find((l) => /Brand page slow/.test(l));
    assert.ok(line, 'a slow-page line was logged');
    assert.match(line, /total \d{4} ms/);
    assert.ok(!/tokenForCold|one_fx/.test(line), 'no token and no handle in it');
  });
  const quick = fresh();
  await withApp(quick, async (port) => { await get(port, URL_); assert.ok(!quick.logged.some((l) => /Brand page slow/.test(l)), 'a normal open writes nothing'); });
});

test('store: readReachFor asks the database for one handle only and returns a list', async () => {
  const PERF = require('../server/perf-sync.js');
  const seen = [];
  const client = { db: () => ({ collection: () => ({ findOne: async (f, o) => { seen.push([f, o]); return { _id: 'creator_reach', entries: [{ handle: 'a_b' }] }; } }) }) };
  const store = PERF.makeMongoStore(async () => client, 'fx');
  assert.deepEqual(await store.readReachFor('a_b'), [{ handle: 'a_b' }]);
  assert.deepEqual(seen[0][0], { _id: 'creator_reach' });
  assert.deepEqual(seen[0][1], { projection: { entries: { $elemMatch: { handle: 'a_b' } } } });
  assert.deepEqual(await store.readReachFor(''), [], 'an empty handle reads nothing');
  assert.equal(seen.length, 1);
});
