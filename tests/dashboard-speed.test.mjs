import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

/* Dashboard speed changes (branch perf/dashboard): applicant pages read in parallel, the short
   /summary route, the applicants answer carrying the brand-link summary, refresh with rows, and the
   revision-checked read-only workspace copy. Fake Mongo, stand-in website relay, no network. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CD = require('../server/campaign-dash.js');
const SEL = require('../server/campaign-select.js');
const { createWorkspaceCache, deepFreeze } = require('../server/workspace-cache.js');

const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx0 = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx0);
const helpers = { statusOf: ctx0.api.partnerStatusOf, visitSlot: ctx0.api.partnerVisitSlot, contentUrl: ctx0.api.partnerContentUrl, safeUrl: ctx0.api.partnerSafeUrl };


/* ---------------- a fake Mongo with the operations these modules use ---------------- */
const dupErr = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
class Col {
  constructor(name, log) { this.name = name; this.docs = new Map(); this.log = log; this.n = 0; this.failInsert = false; }
  _m(d, f) {
    return Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && '$exists' in v) ? ((d[k] !== undefined) === v.$exists) : d[k] === v);
  }
  async findOne(f) { for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d)); return { toArray: async () => out }; }
  async createIndex() {}
  async insertOne(doc) {
    if (this.failInsert) throw new Error('boom');
    const d = structuredClone(doc); if (d._id === undefined) d._id = this.name + '_' + (++this.n);
    if (this.docs.has(d._id)) throw dupErr();
    for (const o of this.docs.values()) if (this.name === 'client_links' && (o.tokenHash === d.tokenHash || o.campaignId === d.campaignId)) throw dupErr();
    this.docs.set(d._id, d); this.log.push(this.name + '.insert'); return {};
  }
  async updateOne(f, u, o) {
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const next = Object.assign({}, d, structuredClone(u.$set || {}));
      for (const [k, v] of Object.entries(u.$inc || {})) next[k] = (next[k] || 0) + v;
      this.docs.set(id, next); this.log.push(this.name + '.update'); return { matchedCount: 1 };
    }
    if (o && o.upsert) { if (this.docs.has(f._id)) throw dupErr(); this.docs.set(f._id, Object.assign({ _id: f._id }, structuredClone(u.$set || {}))); this.log.push(this.name + '.upsert'); }
    return { matchedCount: 0 };
  }
  async deleteOne(f) { for (const [id, d] of this.docs) if (this._m(d, f)) { this.docs.delete(id); this.log.push(this.name + '.delete'); return { deletedCount: 1 }; } return { deletedCount: 0 }; }
}
function fakeMongo() {
  const log = [], cols = {};
  return { log, cols, client: { db: () => ({ collection: (n) => (cols[n] = cols[n] || new Col(n, log)) }) } };
}

const CAMP = 'cmp_sel', WID = 'a1b2c3d4e5f60718293a4b5c';
const hex = (n) => n.toString(16).padStart(24, '0');
const workspace = () => ({
  campaigns: [{ id: CAMP, brand: 'Sample Brand', name: 'Sample Cafe Moon', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 3, websiteCampaignId: WID }],
  creators: [], participants: [], socialContent: []
});
const app = (n, over) => Object.assign({
  id: hex(n), appliedAt: '2026-12-0' + (1 + (n % 8)) + 'T10:00:00.000Z', status: 'applied', campaignRemoved: false,
  fullName: 'SENT_full' + n, nationality: 'SENT_nat' + n, visitDate: '', visitTime: '', instagram: '@sample_handle' + n, instagramFollowers: 1000 * n,
  tiktok: '', youtube: '', phone: 'SENT_phone' + n, email: 'SENT_mail' + n + '@example.test', gender: 'f', contentType: 'Reel', isTest: false,
  preferredVisitDate: '2026-12-11', preferredVisitTime: '14:00', kakaoId: '', otherSns: '', creatorContentTypes: ['Reel'], secondaryUsage: false,
  secondaryUsageBonusKrw: 0, termsVersion: 'v1', termsAgreedAt: '2026-12-01T00:00:00.000Z'
}, over || {});
const quietLog = { error() {}, warn() {}, log() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function harness(opts) {
  opts = opts || {};
  const m = fakeMongo();
  const order = [];
  const stats = { inflight: 0, maxInflight: 0, pages: [], wsFull: 0, wsMeta: 0, wsRead: 0 };
  let revision = 7, savedAt = '2026-12-09T01:00:00Z';
  const db = workspace();
  const apps = opts.apps || Array.from({ length: opts.n || 8 }, (_, i) => app(i + 1));
  const relay = {
    approver: () => true,
    read: async () => ({ ok: false, status: 400, code: 'bad_request', error: 'no' }),
    people: async (req, raw) => {
      order.push('people:' + raw.page); stats.pages.push(raw.page);
      stats.inflight++; stats.maxInflight = Math.max(stats.maxInflight, stats.inflight);
      try {
        await sleep(opts.pageMs || 0);
        if (opts.throwPage === raw.page) throw new Error('boom');
        if (opts.failPage === raw.page) return { ok: false, status: 502, code: 'upstream_error', error: 'The website returned an error.' };
        const size = 50, list = apps.slice((raw.page - 1) * size, raw.page * size);
        return { ok: true, data: { page: raw.page, pageSize: size, total: opts.fakeTotalPages ? opts.fakeTotalPages * 50 : apps.length, totalPages: 'badTotalPages' in opts ? opts.badTotalPages : opts.fakeTotalPages || Math.max(1, Math.ceil(apps.length / size)), items: structuredClone(list) } };
      } finally { stats.inflight--; }
    }
  };
  const getMongoClient = async () => ({ db: () => ({ collection: (n) => { const col = m.client.db().collection(n); if (n === 'campaign_audit' && !col._wrapped) { col._wrapped = true; const ins = col.insertOne.bind(col); col.insertOne = async (d) => { order.push('audit:' + d.action); return ins(d); }; } return col; } }) });
  const loadFull = async () => { stats.wsFull++; return structuredClone({ db, revision, savedAt, settings: {} }); };
  const cache = createWorkspaceCache({ readMeta: async () => { stats.wsMeta++; return { revision, savedAt }; }, readFull: loadFull });
  const readOnly = opts.noCache ? undefined : async () => { stats.wsRead++; return cache.get(); };
  function staff(handler) {
    return async (req, res) => { if (!req.headers['x-test-user']) return res.status(401).json({ error: 'Sign in' }); req.session = { email: 'staff-person@example.test' }; return handler(req, res); };
  }
  let select = null;
  const cv = CV.createClientViews({
    getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', loadWorkspaceDoc: loadFull, loadWorkspaceDocRead: readOnly, getWorkspaceRevision: async () => revision,
    requireStaff: staff, rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: ROOT + 'client.html', log: quietLog,
    onLinkGone: (id) => (select ? select.onLinkGone(id) : Promise.resolve())
  });
  select = SEL.createCampaignSelect({ getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews: cv, rateLimiter: () => () => true, clientIp: () => 'ip', log: quietLog });
  const dash = CD.createCampaignDash({
    select, getWebsite: () => relay, getMongoClient, MONGODB_DB: 't', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: loadFull, loadWorkspaceDocRead: readOnly,
    saveWorkspaceDoc: async () => { cache.invalidate(); revision++; savedAt = 'later' + revision; cache.invalidate(); return { status: 200, json: { ok: true, savedAt, revision } }; },
    requireStaff: staff, helpers, pageFile: ROOT + 'client.html', log: quietLog
  });
  const server = express(); server.use(express.json({ limit: '10mb' })); cv.mount(server); select.mountBrand(server); dash.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const st = async (path, o) => {
    o = o || {};
    const r = await fetch(base + path, { method: o.method || 'GET', headers: { 'content-type': 'application/json', 'x-test-user': 'staff' }, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* page */ }
    return { status: r.status, json, text };
  };
  const raw = (path) => fetch(base + path);
  const bump = (patch) => { if (patch.db) Object.assign(db, patch.db); revision++; savedAt = 'edited' + revision; };
  return { m, order, stats, st, raw, cache, bump, getDb: () => db, mint: () => st('/api/client-links', { method: 'POST', body: { campaignId: CAMP, open: true } }), close: () => listener.close() };
}

/* ================= applicant pages ================= */
test('PAGES: page 1 first, the rest in parallel but never more than 4 at once, joined in page order', async () => {
  const h = await harness({ n: 420, pageMs: 25 });                 /* 9 pages of 50 */
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.rows.length, 420);
    assert.deepEqual(r.json.rows.map((x) => x.id), Array.from({ length: 420 }, (_, i) => hex(i + 1)), 'rows are in website order, whichever page answered first');
    assert.equal(r.json.truncated, false);
    assert.equal(h.order[0], 'audit:campaign.applicants.view', 'the access record comes before any read');
    assert.equal(h.order[1], 'people:1', 'page 1 is asked first (it says how many pages there are)');
    assert.deepEqual([...h.stats.pages].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9], 'each page once');
    assert.ok(h.stats.maxInflight >= 2 && h.stats.maxInflight <= 4, 'bounded parallelism: ' + h.stats.maxInflight);
  } finally { h.close(); }
});

test('PAGES: more than 10 pages is cut at 10 and flagged truncated, exactly as before; one page is one request', async () => {
  const h = await harness({ n: 600, pageMs: 1, fakeTotalPages: 12 });
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.truncated, true);
    assert.equal(h.stats.pages.length, 10);
    assert.ok(!h.stats.pages.includes(11));
  } finally { h.close(); }
  const one = await harness({ n: 3 });
  try { await one.st('/api/campaign-dash/' + CAMP + '/applicants'); assert.deepEqual(one.stats.pages, [1]); } finally { one.close(); }
});

test('PAGES: a failing page fails the whole read (no half table), and no more pages are started after it', async () => {
  const h = await harness({ n: 500, pageMs: 10, failPage: 3 });    /* 10 pages */
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 502, r.text);
    assert.equal(r.json.rows, undefined);
    assert.ok(h.stats.pages.length < 10, 'it stopped asking: ' + h.stats.pages.length + ' requests');
  } finally { h.close(); }
  const first = await harness({ n: 200, failPage: 1 });
  try { assert.equal((await first.st('/api/campaign-dash/' + CAMP + '/applicants')).status, 502); assert.deepEqual(first.stats.pages, [1]); } finally { first.close(); }
});

test('PAGES: if the access record cannot be written, nothing at all is read (audit still first)', async () => {
  const h = await harness({ n: 60 });
  try {
    h.m.cols.campaign_audit = new Col('campaign_audit', h.m.log); h.m.cols.campaign_audit.failInsert = true;
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 502);
    assert.deepEqual(h.stats.pages, [], 'no website call');
  } finally { h.close(); }
});

/* ================= one answer carries the summary ================= */
test('LOAD: the applicants answer carries the brand-link summary and booked visits (no second request needed), same as GET /campaign-dash/:id', async () => {
  const h = await harness({ n: 8 });
  try {
    await h.mint();
    const a = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(a.status, 200, a.text);
    assert.ok(a.json.selection && a.json.selection.hasLink === true, 'selection came with the rows');
    assert.ok(Array.isArray(a.json.booked));
    const full = await h.st('/api/campaign-dash/' + CAMP);
    const sum = await h.st('/api/campaign-dash/' + CAMP + '/summary');
    assert.equal(sum.status, 200, sum.text);
    assert.deepEqual(sum.json.selection, full.json.selection, 'the short route and the full read agree');
    assert.deepEqual(sum.json.booked, full.json.booked);
    assert.deepEqual(a.json.selection, full.json.selection);
    assert.deepEqual(Object.keys(sum.json).sort(), ['booked', 'ok', 'revision', 'selection']);
  } finally { h.close(); }
});

test('SUMMARY: staff only, unknown campaign 404, and it carries no applicant detail', async () => {
  const h = await harness({ n: 4 });
  try {
    assert.equal((await h.raw('/api/campaign-dash/' + CAMP + '/summary')).status, 401, 'no session, no answer');
    assert.equal((await h.st('/api/campaign-dash/nope/summary')).status, 404);
    const r = await h.st('/api/campaign-dash/' + CAMP + '/summary');
    assert.equal(r.status, 200);
    assert.ok(!/SENT_/.test(r.text));
    assert.deepEqual(h.stats.pages, [], 'it never calls the website');
  } finally { h.close(); }
});

test('REFRESH with rows: one website read serves the check and the table; the record is written first and says so; without the flag it is unchanged', async () => {
  const h = await harness({ n: 150 });
  try {
    await h.mint();
    const plain = await h.st('/api/campaign-dash/' + CAMP + '/applicants/refresh', { method: 'POST', body: {} });
    assert.equal(plain.status, 200, plain.text);
    assert.equal(plain.json.rows, undefined, 'no rows unless asked');
    assert.equal(h.stats.pages.length, 3);
    h.stats.pages.length = 0; h.order.length = 0;
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants/refresh', { method: 'POST', body: { withRows: true } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.rows.length, 150);
    assert.equal(h.stats.pages.length, 3, 'three pages once, not twice');
    assert.equal(h.order[0], 'audit:campaign.applicants.refresh');
    const rec = [...h.m.cols.campaign_audit.docs.values()].filter((x) => x.action === 'campaign.applicants.refresh');
    assert.equal(rec[rec.length - 1].withRows, true);
    assert.ok(!JSON.stringify(rec).includes('SENT_'), 'the record holds no personal detail');
    assert.ok(r.json.selection && Array.isArray(r.json.booked));
    assert.match(r.json.rows[0].key, SEL.KEY_RE);
    /* the rows match what a separate load would give */
    const again = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.deepEqual(r.json.rows, again.json.rows);
    /* a non-boolean flag is not "true" */
    h.stats.pages.length = 0;
    const odd = await h.st('/api/campaign-dash/' + CAMP + '/applicants/refresh', { method: 'POST', body: { withRows: 'yes' } });
    assert.equal(odd.json.rows, undefined);
  } finally { h.close(); }
});

/* ================= read-only workspace copy ================= */
test('CACHE: a second read asks only for the revision; a changed revision or save time reads the whole again; invalidate drops it', async () => {
  let rev = 1, at = 'a', full = 0, meta = 0;
  const c = createWorkspaceCache({ readMeta: async () => { meta++; return { revision: rev, savedAt: at }; }, readFull: async () => { full++; return { db: { campaigns: [{ id: 'x' }] }, revision: rev, savedAt: at }; } });
  const d1 = await c.get(), d2 = await c.get();
  assert.equal(full, 1); assert.equal(meta, 2); assert.equal(d1, d2, 'the same held object');
  rev = 2; await c.get(); assert.equal(full, 2, 'a new revision is read again at once');
  at = 'b'; await c.get(); assert.equal(full, 3, 'a new save time with the same revision is read again too');
  await c.get(); assert.equal(full, 3);
  c.invalidate(); await c.get(); assert.equal(full, 4);
});

test('CACHE: a held copy is frozen (a caller that changes it fails loudly), and it is dropped after maxAge even when nothing changed', async () => {
  let t = 0, full = 0;
  const c = createWorkspaceCache({ readMeta: async () => ({ revision: 1, savedAt: 'a' }), readFull: async () => { full++; return { db: { campaigns: [{ id: 'x', tags: ['t'] }] }, revision: 1, savedAt: 'a' }; }, now: () => t, maxAgeMs: 1000 });
  const d = await c.get();
  assert.throws(() => { d.db.campaigns[0].id = 'y'; }, TypeError);
  assert.throws(() => { d.db.campaigns[0].tags.push('u'); }, TypeError);
  assert.throws(() => { d.db.campaigns.push({}); }, TypeError);
  t = 500; await c.get(); assert.equal(full, 1);
  t = 1500; await c.get(); assert.equal(full, 2, 'a hand edit that did not move the revision is seen within maxAge');
});

test('CACHE: keyed by the document it really read, not by the small read before it (a save landing between the two reads)', async () => {
  /* meta says 5, then a save lands, the whole read returns 6 */
  const c2 = createWorkspaceCache({
    readMeta: async () => ({ revision: 5, savedAt: 'five' }),
    readFull: async () => ({ db: { campaigns: [] }, revision: 6, savedAt: 'six' })
  });
  const d = await c2.get();
  assert.equal(d.revision, 6, 'the caller gets the newer document');
  /* the stored copy is labelled 6, so a reader that sees meta 5 does not get it labelled as 5 */
  assert.equal(c2.stats.misses, 1);
  await c2.get(); assert.equal(c2.stats.misses, 2, 'meta still says 5 while the held copy is 6: not a hit');
});

test('CACHE: two readers at once share one whole read; a failed read is not kept; a missing document is not held', async () => {
  let full = 0, fail = true;
  const c = createWorkspaceCache({ readMeta: async () => ({ revision: 1, savedAt: 'a' }), readFull: async () => { full++; await sleep(20); if (fail) throw new Error('db down'); return { db: {}, revision: 1, savedAt: 'a' }; } });
  const both = await Promise.allSettled([c.get(), c.get()]);
  assert.equal(full, 1, 'one read for two readers');
  assert.ok(both.every((x) => x.status === 'rejected'));
  fail = false; await c.get(); assert.equal(full, 2, 'the failure was not remembered');
  const none = createWorkspaceCache({ readMeta: async () => null, readFull: async () => null });
  assert.equal(await none.get(), null);
});

test('CACHE: invalidate while a read is under way: the in-flight document is not stored (a write may have replaced it)', async () => {
  let full = 0;
  const c = createWorkspaceCache({ readMeta: async () => ({ revision: 1, savedAt: 'a' }), readFull: async () => { full++; await sleep(30); return { db: {}, revision: 1, savedAt: 'a' }; } });
  const p = c.get(); await sleep(5); c.invalidate(); await p;
  await c.get(); assert.equal(full, 2);
});

test('CACHE in the routes: GET /campaign-dash/:id and Open this campaign read the whole workspace once, then only the revision; a save is seen at once', async () => {
  const h = await harness({ n: 4 });
  try {
    const link = await h.mint();
    h.stats.wsFull = 0; h.stats.wsMeta = 0;
    for (let i = 0; i < 3; i++) assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/summary')).status, 200);
    assert.equal(h.stats.wsFull, 0, 'the mint above already filled the held copy; no whole read');
    assert.equal(h.stats.wsMeta, 3);
    const open = await h.st('/api/client-links/' + link.json.link.id + '/open', { method: 'POST', body: { campaignId: CAMP, open: false } });
    assert.equal(open.status, 200, open.text);
    const reopen = await h.st('/api/client-links/' + link.json.link.id + '/open', { method: 'POST', body: { campaignId: CAMP, open: true } });
    assert.equal(reopen.status, 200, reopen.text);
    assert.equal(h.stats.wsFull, 0, 'Open this campaign did not read the whole workspace again');
    /* somebody saves: the campaign is renamed; the next read shows it at once */
    h.getDb().campaigns[0].name = 'Renamed Place';
    h.bump({});
    const view = await h.st('/api/campaign-dash/' + CAMP);
    assert.equal(view.json.campaign.name, 'Renamed Place');
    assert.equal(h.stats.wsFull, 1);
  } finally { h.close(); }
});

test('CACHE: only read-only routes use the copy; routes that change the workspace keep the plain read', () => {
  const dash = fs.readFileSync(new URL('../server/campaign-dash.js', import.meta.url), 'utf8');
  const cv = fs.readFileSync(new URL('../server/client-views.js', import.meta.url), 'utf8');
  /* by-website POST and PUT details mutate the document: they must call deps.loadWorkspaceDoc */
  const post = dash.slice(dash.indexOf('app.post("/api/campaign-dash/by-website/:wid"'), dash.indexOf('app.get("/api/campaign-dash/:id"'));
  assert.match(post, /deps\.loadWorkspaceDoc\(\)/); assert.doesNotMatch(post, /readWorkspace\(\)/);
  const put = dash.slice(dash.indexOf('app.put("/api/campaign-dash/:id/details"'), dash.indexOf('app.post("/api/campaign-dash/:id/export-log"'));
  assert.match(put, /deps\.loadWorkspaceDoc\(\)/); assert.doesNotMatch(put, /readWorkspace\(\)/);
  /* rebuild keeps the plain read */
  assert.match(cv.slice(cv.indexOf('app.post("/api/client-links/rebuild"')), /deps\.loadWorkspaceDoc\(\)/);
  /* server.js drops the held copy around the one workspace write */
  const s = src.slice(src.indexOf('function writeWorkspaceCas('), src.indexOf('function writeWorkspaceCas(') + 260);
  assert.match(s, /invalidate\(\)[\s\S]*writeWorkspaceCasRaw[\s\S]*invalidate\(\)/);
});

test('FREEZE: the real team and brand view builders do not change the workspace they are given (a frozen copy still builds)', () => {
  const db = deepFreeze({ campaigns: workspace().campaigns, creators: [{ id: 'c1', handle: '@h', followers: 10, nationality: 'Korea', name: 'N' }],
    participants: [{ id: 'p1', campaignId: CAMP, creatorId: 'c1', stage: 'confirmed', importedStatus: 'Confirmed', confirmedVisitAt: '2026-12-02 14:00' }, { id: 'p2', campaignId: CAMP, creatorId: 'c1', stage: 'live', importedStatus: 'Uploaded' }],
    socialContent: [{ participantId: 'p2', url: 'https://www.instagram.com/reel/abc/', postedAt: '2026-12-05', format: 'Reel', views: 10 }] });
  assert.ok(CD.buildTeamView(db, CAMP, helpers));
  assert.ok(CV.buildClientView(db, CAMP, helpers));
});

/* ================= the page (campaign-team.js) ================= */
async function pageHarness(answer) {
  const window = {}, fetches = [];
  const AID = hex(1), CID = WID;
  const row = { id: AID, instagram: '@sample', igUrl: '', fullName: 'Sample', status: 'pending', followers: 0, tiktok: '', youtube: '', tiktokFollowers: null,
    youtubeSubscribers: null, teamFields: [], sent: false, canSend: true, brandChoice: 'none' };
  const sandbox = { window, location: { pathname: '/campaign/cmp_x', origin: 'https://dash.example.invalid' }, navigator: {}, confirm: () => true, setTimeout,
    encodeURIComponent, Date, Number, String, Object, Promise, Array, isNaN, RegExp, Math, JSON,
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init: init || {} });
      return { ok: true, status: 200, json: async () => answer(String(url), init || {}, row) };
    } };
  vm.runInContext(fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8'), vm.createContext(sandbox));
  let html = '', handlers = {};
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const el = (key, attrs) => ({ addEventListener: (type, fn) => { handlers[key] = () => fn(); }, getAttribute: (a) => (attrs || {})[a], focus() {}, select() {} });
  const root = {
    querySelector: (s) => (html.includes('id="' + s.slice(1) + '"') ? el(s) : null),
    querySelectorAll: (s) => { const name = s.slice(1, -1); return [...html.matchAll(new RegExp(name + '="([^"]*)"', 'g'))].map((m) => el(name + '=' + m[1], { [name]: m[1] })); }
  };
  const msgs = [];
  const ctx = { esc, data: { campaign: { websiteCampaignId: CID, headcount: 1 }, selection: null, booked: [] }, safeUrl: () => '', icon: () => '', announce: (m) => msgs.push(m),
    rerender: () => { html = window.VivelyTeam.applicantsHtml(ctx); handlers = {}; window.VivelyTeam.bindApplicants(root, ctx); } };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  ctx.rerender(); await settle();
  return { ctx, fetches, handlers: () => handlers, html: () => html, settle, row, AID };
}
const sumUrls = (f) => f.map((x) => x.url).filter((u) => /campaign-dash\/cmp_x(\/summary)?$/.test(u));

test('PAGE: Load applicants uses the summary that comes with the rows: one request, no second round trip', async () => {
  const SELN = { hasLink: true, state: 'open', sentCount: 2, counts: { accept: 0, optional: 0, reject: 0, none: 1 } };
  const p = await pageHarness((url, init, row) => (/\/applicants$/.test(url) ? { ok: true, staff: 'abcd', rows: [row], selection: SELN, booked: [{ handle: '@x', visitDate: '2026-12-02', visitTime: '14:00' }] } : { ok: true }));
  p.handlers()['#apLoad'](); await p.settle();
  assert.deepEqual(p.fetches.filter((f) => /campaign-dash/.test(f.url)).map((f) => f.url), ['/api/campaign-dash/cmp_x/applicants']);
  assert.deepEqual(p.ctx.data.selection, SELN); assert.equal(p.ctx.data.booked.length, 1);
});

test('PAGE: an older answer without the summary falls back to the short /summary route (never the whole campaign)', async () => {
  const p = await pageHarness((url, init, row) => (/\/applicants$/.test(url) ? { ok: true, staff: 'abcd', rows: [row] } : /\/summary$/.test(url) ? { ok: true, selection: { hasLink: false }, booked: [] } : { ok: true }));
  p.handlers()['#apLoad'](); await p.settle();
  assert.deepEqual(sumUrls(p.fetches), ['/api/campaign-dash/cmp_x/summary']);
  assert.equal(p.ctx.data.selection.hasLink, false);
});

test('PAGE: Check brand list statuses sends withRows and takes the table from that one answer (no second website read)', async () => {
  const p = await pageHarness((url, init, row) => {
    if (/\/applicants\/refresh$/.test(url)) return { ok: true, count: 1, rows: [Object.assign({}, row, { status: 'approved' })], staff: 'abcd', selection: { hasLink: true }, booked: [] };
    return /\/applicants$/.test(url) ? { ok: true, staff: 'abcd', rows: [row], selection: null, booked: [] } : { ok: true };
  });
  p.handlers()['#apLoad'](); await p.settle();
  p.fetches.length = 0;
  p.handlers()['#apRefresh'](); await p.settle();
  const calls = p.fetches.filter((f) => /campaign-dash/.test(f.url));
  assert.deepEqual(calls.map((f) => f.url), ['/api/campaign-dash/cmp_x/applicants/refresh']);
  assert.deepEqual(JSON.parse(calls[0].init.body), { withRows: true });
  assert.match(p.html(), /Approved/);
});

test('PAGE: Send to brand refreshes only the summary (short route), and shows Working text at once', async () => {
  const p = await pageHarness((url, init, row) => {
    if (/\/shortlist$/.test(url)) return { ok: true, changed: 1, skipped: 0, sentIds: [row.id] };
    if (/\/summary$/.test(url)) return { ok: true, selection: { hasLink: true, sentCount: 1 }, booked: [] };
    return /\/applicants$/.test(url) ? { ok: true, staff: 'abcd', rows: [row], selection: null, booked: [] } : { ok: true };
  });
  p.handlers()['#apLoad'](); await p.settle();
  p.fetches.length = 0;
  p.handlers()['data-send=1'](); 
  assert.match(p.html(), /Sending to the brand list\./, 'the button shows its working state before the answer');
  await p.settle();
  assert.deepEqual(p.fetches.filter((f) => /campaign-dash/.test(f.url)).map((f) => f.url), ['/api/campaign-dash/cmp_x/shortlist', '/api/campaign-dash/cmp_x/summary']);
  assert.equal(p.ctx.data.selection.sentCount, 1);
});

test('EDITOR (create from a brand form): status, campaign and the brand-form sheet are all asked before the first wait, then used in the old order', () => {
  const t = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url), 'utf8');
  const a = t.indexOf('async function renderEdit(');
  const body = t.slice(a, a + 3000);
  const firstAwait = body.indexOf('await ');
  const asks = ['const statusP = loadStatus()', "getJson('brand-forms')", "getJson('campaign?id=' + idOrNew)"].map((x) => body.indexOf(x));
  assert.ok(asks.every((i) => i > 0 && i < firstAwait), 'every read starts before the first await: ' + asks.join());
  assert.equal((body.match(/getJson\('brand-forms'\)/g) || []).length, 1, 'the sheet is read once');
});

test('PAGES (review 175): a page count that is missing, text, negative or fractional fails the load; 0 with rows is shown but marked cut short; 0 with no rows is an empty list', async () => {
  for (const bad of [undefined, 'many', -1, 2.5, null, NaN]) {
    const h = await harness({ n: 60, badTotalPages: bad });
    try {
      const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
      assert.equal(r.status, 502, String(bad) + ' -> ' + r.text);
      assert.equal(r.json.rows, undefined, 'no list shown for a count that could not be read');
      assert.deepEqual(h.stats.pages, [1], 'no further pages guessed at');
    } finally { h.close(); }
  }
  const odd = await harness({ n: 60, badTotalPages: 0 });
  try {
    const r = await odd.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 200); assert.equal(r.json.truncated, true); assert.equal(r.json.rows.length, 50);
  } finally { odd.close(); }
  const empty = await harness({ apps: [], badTotalPages: 0 });
  try {
    const r = await empty.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 200); assert.equal(r.json.truncated, false); assert.equal(r.json.rows.length, 0);
  } finally { empty.close(); }
});

test('PAGES (review 175): a relay that throws on one page stops the others and fails the load (no half table)', async () => {
  const h = await harness({ n: 500, pageMs: 10, throwPage: 3 });
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 502, r.text);
    assert.equal(r.json.rows, undefined);
    assert.ok(h.stats.pages.length < 10, 'it stopped asking: ' + h.stats.pages.length);
  } finally { h.close(); }
});
