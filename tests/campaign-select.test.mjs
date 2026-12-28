import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

/* Campaign dashboard, slices 3 and 4: the website link, the staff applicants table, the brand-safe
   list, and the brand's Accept / Optional / Reject, send, lock and change request. Fake Mongo, a
   stand-in website relay, no network. Every person, handle and id is made up. Personal fields
   carry a sentinel so a leak anywhere is a failed assertion. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CD = require('../server/campaign-dash.js');
const SEL = require('../server/campaign-select.js');
const rateLimiter = require('../server/booking-routes.js').rateLimiter;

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

/* ---------------- fixtures ---------------- */
const SENT = [];
const S = (label) => { const v = 'SENT_' + label + '_' + crypto.randomBytes(3).toString('hex'); SENT.push(v); return v; };
const CAMP = 'cmp_sel', CAMP2 = 'cmp_two';
const WID = 'a1b2c3d4e5f60718293a4b5c', WID2 = 'b1b2c3d4e5f60718293a4b5d';
const hex = (n) => n.toString(16).padStart(24, '0');
const workspace = () => ({
  campaigns: [
    { id: CAMP, brand: 'Sample Brand', name: 'Sample Cafe Moon', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 3, websiteCampaignId: WID },
    { id: CAMP2, brand: 'Sample Brand', name: 'Sample Shop Two', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 2, websiteCampaignId: WID2 },
    { id: 'cmp_nolink', brand: 'B', name: 'No link', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 2 }
  ], creators: [], participants: [], socialContent: []
});
/* what the website relay returns for one application (the fields website-people.js lets through) */
const app = (n, over) => Object.assign({
  id: hex(n), appliedAt: '2026-12-0' + (1 + (n % 8)) + 'T10:00:00.000Z', status: 'applied', campaignRemoved: false,
  fullName: S('full' + n), nationality: S('nat' + n), visitDate: '', visitTime: '', instagram: '@sample_handle' + n, instagramFollowers: 1000 * n,
  tiktok: 'tt_' + S('tt' + n), youtube: '', phone: S('phone' + n), email: S('mail' + n) + '@example.test', gender: S('gender' + n), contentType: 'Reel', isTest: false,
  preferredVisitDate: '2026-12-1' + (n % 9), preferredVisitTime: '14:00', kakaoId: S('kakao' + n), otherSns: 'YouTube ' + S('yt' + n),
  creatorContentTypes: ['Reel', 'Stories'], secondaryUsage: n % 2 === 0, secondaryUsageBonusKrw: 0, termsVersion: 'v1', termsAgreedAt: '2026-12-01T00:00:00.000Z'
}, over || {});
const sampleApps = () => [app(1), app(2), app(3), app(4, { status: 'rejected' }), app(5, { status: 'withdrawn' }), app(6, { isTest: true }), app(7, { status: 'confirmed' }), app(8, { instagram: S('notahandle') + ' ' + S('realname') })];

const quietLog = { error() {}, warn() {}, log() {} };

async function harness(opts) {
  opts = opts || {};
  SENT.length = 0;
  const m = fakeMongo();
  const order = [];
  let clock = Date.parse('2026-12-09T02:00:00Z'), revision = 7;
  const db = opts.db || workspace();
  const apps = opts.apps || sampleApps();
  const relayCalls = [];
  const relay = {
    approver: () => !opts.notApprover,
    read: async (req, name, query) => {
      relayCalls.push({ kind: 'read', name, query });
      if (opts.readFail) return opts.readFail;
      if (name === 'campaign') return opts.campaignMissing ? { ok: false, status: 502, code: 'upstream_error', error: 'The website returned an error.' } : { ok: true, data: { id: query.id } };
      if (name === 'campaigns') return { ok: true, source: 'website', data: { page: 1, totalPages: 1, items: [{ id: WID, title: 'Sample Cafe Moon', brand: 'Sample Brand', status: 'published', applicants: 3, approved: 0, spots: 3 }, { id: 'not-a-valid-id', title: 'x', brand: 'x', status: 'draft' }] } };
      return { ok: false, status: 400, code: 'bad_request', error: 'no' };
    },
    people: async (req, raw) => {
      order.push('people'); relayCalls.push({ kind: 'people', raw });
      if (opts.peopleFail) return opts.peopleFail;
      const size = opts.pageSize || 50, page = raw.page, list = apps.slice((page - 1) * size, page * size);
      return { ok: true, data: { page, pageSize: size, total: apps.length, totalPages: Math.max(1, Math.ceil(apps.length / size)), items: structuredClone(list) } };
    }
  };
  const getMongoClient = async () => {
    const c = m.client;
    return { db: () => ({ collection: (n) => { const col = c.db().collection(n); if (n === 'campaign_audit' && !col._wrapped) { col._wrapped = true; const ins = col.insertOne.bind(col); col.insertOne = async (d) => { if (opts.auditDown) throw new Error('down'); order.push('audit'); return ins(d); }; } return col; } }) };
  };
  let select = null;
  const cv = CV.createClientViews({
    getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: async () => ({ db, revision, savedAt: '2026-12-09T01:00:00Z', settings: {} }), getWorkspaceRevision: async () => revision,
    requireStaff: (handler) => staff(handler), rateLimiter: () => () => true, clientIp: () => 'ip',
    helpers, pageFile: ROOT + 'client.html', now: () => clock, log: quietLog,
    onLinkGone: (id) => (select ? select.onLinkGone(id) : Promise.resolve())
  });
  function staff(handler) {
    return async (req, res) => {
      const u = req.headers['x-test-user'];
      if (!u) return res.status(401).json({ error: 'Sign in' });
      if (u !== 'staff') return res.status(403).json({ error: 'No' });
      req.session = { email: 'staff-person@example.test' };
      return handler(req, res);
    };
  }
  select = SEL.createCampaignSelect({
    getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews: cv,
    rateLimiter: opts.rateLimiter || (() => () => true), clientIp: (req) => String(req.headers['x-test-ip'] || '10.0.0.1'), now: () => clock, log: quietLog
  });
  const dash = CD.createCampaignDash({
    select, getWebsite: () => (opts.noWebsite ? null : relay),
    getMongoClient, MONGODB_DB: 't', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: async () => ({ db, revision, savedAt: '2026-12-09T01:00:00Z', settings: {} }),
    saveWorkspaceDoc: async (body) => { order.push('save'); revision++; return { status: 200, json: { ok: true, savedAt: 'x', revision } }; },
    requireStaff: staff, helpers, pageFile: ROOT + 'client.html', log: quietLog, now: () => clock
  });
  const server = express();
  /* the same body cap server.js puts in front of the brand's write routes */
  const sp = express.json({ limit: '4kb' });
  server.use('/api/client/:token/selection', (req, res, next) => sp(req, res, (err) => { if (!err) return next(); res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: 'x' }); }));
  server.use(express.json({ limit: '10mb' }));
  cv.mount(server); select.mountBrand(server); dash.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, o) => {
    o = o || {};
    const headers = Object.assign({}, o.raw ? {} : { 'content-type': o.ctype || 'application/json' }, o.user ? { 'x-test-user': o.user } : {}, o.headers || {});
    const r = await fetch(base + path, { method: o.method || 'GET', headers, body: o.raw ? o.raw : o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* page */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const st = (path, o) => call(path, Object.assign({ user: 'staff' }, o));
  /* opened at creation unless a test says otherwise: these tests are about the choosing; locking is in campaign-tabs.test.mjs */
  const mintLink = async (cid, extra) => (await st('/api/client-links', { method: 'POST', body: Object.assign({ campaignId: cid || CAMP, open: true }, extra || {}) })).json;
  const check = (cid) => st('/api/campaign-dash/' + (cid || CAMP) + '/applicants/refresh', { method: 'POST', body: {} });
  const load = (cid) => st('/api/campaign-dash/' + (cid || CAMP) + '/applicants');
  const send = (ids, sent, cid) => st('/api/campaign-dash/' + (cid || CAMP) + '/shortlist', { method: 'POST', body: { applicationIds: ids, sent: sent !== false } });
  /* the "ready" step of most tests: the status check (for its refusals), then Send to brand for every
     applicant still undecided */
  const refresh = async (cid) => {
    const first = await check(cid); if (first.status !== 200) return first;
    const a = await load(cid); if (a.status !== 200) return a;
    const s = await send(a.json.rows.filter((r) => r.canSend && r.status !== 'confirmed').map((r) => r.id), true, cid);
    if (s.status !== 200) return s;
    /* the list lock moves the version; tests count versions from a fresh brand list */
    const sels = m.cols.campaign_selections;
    if (sels) for (const [id, d] of sels.docs) if (d.state === 'open' && !Object.keys(d.choices || {}).length) sels.docs.delete(id);
    return check(cid);
  };
  /* a ready brand: link, refreshed list; returns the token and the brand's list */
  const ready = async () => {
    const link = await mintLink(); assert.ok(link.token, 'link minted');
    const r = await refresh(); assert.equal(r.status, 200, r.text);
    const g = await call('/api/client/' + link.token + '/selection');
    assert.equal(g.status, 200, g.text);
    return { token: link.token, linkId: link.link.id, list: g.json };
  };
  const put = (token, tail, body, o) => call('/api/client/' + token + '/selection' + (tail || ''), Object.assign({ method: 'POST', body }, o || {}));
  return { m, order, relayCalls, call, st, mintLink, refresh, check, load, send, ready, put, select, cv, clock: (ms) => { clock += ms; }, getDb: () => db, close: () => listener.close() };
}
const json = (x) => JSON.stringify(x);
const leaked = (x) => { const t = typeof x === 'string' ? x : json(x); return SENT.filter((s) => t.includes(s)); };
/* the stored lists and the pure list keep a creator's nationality as typed (founder 2026-12-28, for the brand roster and region counts); the brand's choose-list payload never does */
/* and the TikTok account (founder 2026-12-28: public handle and count), the same way */
const leakedStored = (x) => leaked(x).filter((s) => !/^SENT_(nat|tt)/.test(s));
const NO_PERSONAL = ['fullName', 'name', 'email', 'phone', 'contact', 'kakao', 'kakaoId', 'gender', 'nationality', 'address', 'residence', 'tiktok', 'youtube', 'id', 'applicationId', 'appliedAt', 'submitted'];
const keysDeep = (x, out = new Set()) => { if (Array.isArray(x)) x.forEach((v) => keysDeep(v, out)); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { out.add(k); keysDeep(v, out); } return out; };

/* ================= pure pieces ================= */
test('KEY: opaque, stable, per link; it does not contain or reveal the website id', () => {
  const a = SEL.applicantKey('salt-one', hex(1)), b = SEL.applicantKey('salt-one', hex(1)), c = SEL.applicantKey('salt-two', hex(1)), d = SEL.applicantKey('salt-one', hex(2));
  assert.equal(a, b, 'stable across refreshes');
  assert.notEqual(a, c, 'a different link gets a different key for the same application');
  assert.notEqual(a, d);
  assert.match(a, SEL.KEY_RE);
  assert.ok(!a.includes(hex(1).slice(0, 8)));
});

test('BRAND LIST (pure): handles and public numbers only, nothing else; test, rejected, withdrawn and removed are not on it; approved is marked', () => {
  SENT.length = 0;
  const items = sampleApps().concat([app(9, { campaignRemoved: true }), app(1)]);   /* a removed one, and a duplicate id */
  const list = SEL.buildBrandApplicants(items, 'salt');
  assert.deepEqual(list.map((a) => a.handle), ['@sample_handle1', '@sample_handle2', '@sample_handle3', '@sample_handle7', 'Applicant 5'], 'unreadable handle becomes a numbered label, duplicates dropped');
  list.forEach((a) => { assert.deepEqual(Object.keys(a).sort(), SEL.BRAND_APPLICANT_FIELDS.filter((k) => k !== 'choice').concat(['nationality', 'tiktok', 'tiktokFollowers']).sort()); });
  assert.deepEqual(leakedStored(list), [], 'no personal sentinel reached the brand list (nationality is kept server-side only)');
  assert.ok(list[0].nationality.startsWith('SENT_nat'), 'nationality is kept for the roster');
  const keys = keysDeep(list); NO_PERSONAL.filter((k) => k !== 'nationality' && k !== 'tiktok').forEach((k) => assert.ok(!keys.has(k), 'personal key on the brand list: ' + k));
  assert.deepEqual(list[0].otherSns.sort(), ['TikTok', 'YouTube'], 'other SNS is platform names only');
  assert.deepEqual(list[0].contentTypes, ['Reel', 'Story']);
  assert.equal(list[0].secondaryUsage, false); assert.equal(list[1].secondaryUsage, true);
  assert.equal(list[0].igUrl, 'https://www.instagram.com/sample_handle1/');
  assert.equal(list[4].igUrl, '', 'a label has no profile link');
  assert.deepEqual(list.map((a) => a.vivelyConfirmed), [false, false, false, true, false]);
  assert.ok(!json(list).includes('SENT_notahandle') && !json(list).includes('SENT_realname'), 'text that is not a handle never becomes one');
});

test('PARSE (pure): bodies are allow-listed; keys, choices, counts and versions are checked', () => {
  const k = 'AAAAAAAAAAAAAAAA';
  assert.equal(SEL.parseChange({ version: 0, changes: [{ key: k, choice: 'accept' }] }).ok, true);
  for (const bad of [null, [], 'x', {}, { version: 0 }, { version: -1, changes: [{ key: k, choice: 'accept' }] }, { version: 1.5, changes: [{ key: k, choice: 'accept' }] }, { version: '1', changes: [{ key: k, choice: 'accept' }] },
    { version: 0, changes: [] }, { version: 0, changes: [{ key: k, choice: 'maybe' }] }, { version: 0, changes: [{ key: 'short', choice: 'accept' }] }, { version: 0, changes: [{ key: k + 'x', choice: 'accept' }] },
    { version: 0, changes: [{ key: k, choice: 'accept' }, { key: k, choice: 'reject' }] }, { version: 0, changes: [{ key: k, choice: 'accept', extra: 1 }] },
    { version: 0, changes: [{ key: k, choice: 'accept' }], campaignId: 'cmp_two' }, { version: 0, changes: Array.from({ length: SEL.MAX_CHANGES + 1 }, (_, i) => ({ key: 'A'.repeat(15) + String.fromCharCode(65 + (i % 26)), choice: 'accept' })) }]) {
    assert.equal(SEL.parseChange(bad).ok, false, json(bad).slice(0, 80));
  }
  assert.equal(SEL.parseChange({ version: 0, changes: [{ key: k, choice: 'none' }] }).ok, true, '"none" clears a choice');
  assert.equal(SEL.parseVersionOnly({ version: 3 }).ok, true);
  assert.equal(SEL.parseVersionOnly({ version: 3, x: 1 }).ok, false);
  assert.equal(SEL.parseVersionOnly({}).ok, false);
});

/* ================= slice 3: website link on the Edit tab ================= */
test('LINK: the Edit list reads website campaigns through the relay (titles only); an id that is not 24 hex characters is dropped', async () => {
  const h = await harness();
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/website-campaigns');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.items.map((i) => i.id), [WID]);
    assert.deepEqual(h.relayCalls.map((c) => c.name), ['campaigns']);
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/website-campaigns')).status, 401);
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/website-campaigns', { user: 'other' })).status, 403);
  } finally { h.close(); }
  const off = await harness({ noWebsite: true });
  try { assert.equal((await off.st('/api/campaign-dash/' + CAMP + '/website-campaigns')).status, 503, 'no website connection means "not set up", not a crash'); } finally { off.close(); }
});

test('LINK: saving websiteCampaignId checks the format, asks the website, refuses a campaign another one already uses, and "" unlinks', async () => {
  const h = await harness();
  try {
    const body = (extra) => Object.assign({ revision: 7 }, extra);
    const put = (b) => h.st('/api/campaign-dash/cmp_nolink/details', { method: 'PUT', body: b });
    assert.equal((await put(body({ websiteCampaignId: 'nope' }))).status, 400);
    assert.equal((await put(body({ websiteCampaignId: 5 }))).status, 400);
    const dup = await put(body({ websiteCampaignId: WID }));
    assert.equal(dup.status, 400); assert.match(dup.json.errors.websiteCampaignId, /already uses/);
    assert.equal(h.relayCalls.length, 0, 'format and duplicate checks come before any website call');
    const fresh = 'c1b2c3d4e5f60718293a4b5e';
    const ok = await put(body({ websiteCampaignId: fresh }));
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(h.relayCalls.map((c) => [c.name, c.query.id]), [['campaign', fresh]]);
    assert.equal(h.getDb().campaigns.find((c) => c.id === 'cmp_nolink').websiteCampaignId, fresh);
    const aud = h.m.cols.campaign_audit.docs; assert.ok([...aud.values()].some((a) => a.fields && a.fields.includes('websiteCampaignId')));
    assert.ok(!json([...aud.values()]).includes(fresh), 'the audit row holds the field name, never the id');
    const un = await put(body({ revision: 8, websiteCampaignId: '' }));
    assert.equal(un.status, 200); assert.equal(h.getDb().campaigns.find((c) => c.id === 'cmp_nolink').websiteCampaignId, '');
    const before = h.order.filter((x) => x === 'save').length;
    h.relayCalls.length = 0;
    const miss = await h.st('/api/campaign-dash/cmp_nolink/details', { method: 'PUT', body: { revision: 9, websiteCampaignId: fresh } });
    assert.equal(h.relayCalls.length, 1);
    assert.equal(miss.status, 200);
    const h2 = await harness({ campaignMissing: true });
    try {
      const r = await h2.st('/api/campaign-dash/cmp_nolink/details', { method: 'PUT', body: { revision: 7, websiteCampaignId: fresh } });
      assert.equal(r.status, 502); assert.match(r.json.error, /Nothing was saved/);
      assert.equal(h2.order.filter((x) => x === 'save').length, 0, 'the website could not confirm it: no save');
    } finally { h2.close(); }
    void before;
  } finally { h.close(); }
});

/* ================= slice 3: staff applicants table ================= */
test('APPLICANTS (saved copy): view-saved is staff and approver only, records the view BEFORE answering, and returns no rows; the load answer names the account', async () => {
  const h = await harness();
  try {
    const url = '/api/campaign-dash/' + CAMP + '/applicants/view-saved';
    assert.equal((await h.call(url, { method: 'POST', body: {} })).status, 401);
    assert.equal((await h.call(url, { method: 'POST', body: {}, user: 'other' })).status, 403);
    assert.equal(h.m.cols.campaign_audit && [...h.m.cols.campaign_audit.docs.values()].length || 0, 0, 'refused calls wrote nothing');
    const r = await h.st(url, { method: 'POST', body: {} });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.json).sort(), ['ok', 'staff'], 'no rows, no personal details');
    assert.deepEqual(h.order, ['audit'], 'the record was written, and the website was not asked for anything');
    const a = [...h.m.cols.campaign_audit.docs.values()].find((x) => x.action === 'campaign.applicants.view-saved');
    assert.deepEqual([a.campaignId, a.by], [CAMP, 'staff-person@example.test']);
    const load = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(load.json.staff, r.json.staff, 'the same account id on load and on view-saved');
    assert.doesNotMatch(r.json.staff, /@/, 'an id, not an email address');
  } finally { h.close(); }
  const na = await harness({ notApprover: true });
  try {
    const r = await na.st('/api/campaign-dash/' + CAMP + '/applicants/view-saved', { method: 'POST', body: {} });
    assert.equal(r.status, 403); assert.equal(na.order.length, 0, 'no record and no read for a non-approver');
  } finally { na.close(); }
  const down = await harness({ auditDown: true });
  try {
    const r = await down.st('/api/campaign-dash/' + CAMP + '/applicants/view-saved', { method: 'POST', body: {} });
    assert.equal(r.status, 502); assert.equal(r.json.ok, undefined);
  } finally { down.close(); }
});

test('APPLICANTS (staff table): staff only; the access record is written BEFORE any personal detail is read; full details', async () => {
  const h = await harness();
  try {
    const link = await h.mintLink();
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/applicants')).status, 401);
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/applicants', { user: 'other' })).status, 403);
    assert.equal(h.relayCalls.length, 0);
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 200, r.text);
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.deepEqual(h.order, ['audit', 'people'], 'the audit row came first');
    const a = [...h.m.cols.campaign_audit.docs.values()].find((x) => x.action === 'campaign.applicants.view');
    assert.deepEqual([a.campaignId, a.by], [CAMP, 'staff-person@example.test']);
    assert.ok(leaked(a).length === 0, 'the audit row holds no personal detail');
    assert.equal(r.json.rows.length, 8, 'every status shows to the team (test applications stay hidden by the relay call)');
    const row = r.json.rows[0];
    assert.match(row.fullName, /^SENT_full1/); assert.match(row.email, /@example\.test$/); assert.match(row.phone, /^SENT_phone1/); assert.match(row.nationality, /^SENT_nat1/);
    assert.match(row.kakao, /^SENT_kakao1/); assert.equal(row.followers, 1000); assert.equal(row.preferredDate, '2026-12-11'); assert.equal(row.secondaryUsage, false);
    assert.equal(row.id, hex(1), 'staff get the application id: Send to brand and the approval page use it');
    assert.match(row.key, SEL.KEY_RE);
    assert.equal(r.json.rows.find((x) => x.status === 'rejected').canSend, false);
    assert.deepEqual([r.json.rows[0].canSend, r.json.rows[0].sent], [true, false]);
    /* the call to the relay: this campaign only, test applications hidden, a read action only */
    const c = h.relayCalls.find((x) => x.kind === 'people').raw;
    assert.deepEqual(c, { action: 'applications', forCampaign: WID, includeTest: false, sort: 'created_asc', page: 1 });
    /* the same key is what the brand will see for the same applicant */
    await h.refresh();
    const tokenList = await h.call('/api/client/' + link.token + '/selection');
    const keysB = tokenList.json.applicants.map((x) => x.key);
    assert.ok(keysB.every((k) => r.json.rows.some((x) => x.key === k)), 'brand keys are the team keys');
  } finally { h.close(); }
});

test('APPLICANTS: if the access record cannot be written NOTHING is read; no website campaign linked is a clear 409; relay errors pass through', async () => {
  const down = await harness({ auditDown: true });
  try {
    const r = await down.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.status, 502); assert.equal(down.relayCalls.length, 0); assert.deepEqual(leaked(r.text), []);
    const r2 = await down.refresh(); assert.equal(r2.status, 502); assert.equal(down.relayCalls.length, 0);
  } finally { down.close(); }
  const h = await harness();
  try {
    const none = await h.st('/api/campaign-dash/cmp_nolink/applicants');
    assert.equal(none.status, 409); assert.equal(none.json.code, 'no_link'); assert.equal(h.relayCalls.length, 0);
    assert.equal((await h.st('/api/campaign-dash/nope/applicants')).status, 404);
  } finally { h.close(); }
  for (const [fail, status] of [[{ ok: false, status: 403, code: 'not_approver', error: 'Only an approver can do this.' }, 403], [{ ok: false, status: 504, code: 'timeout', error: 'The website did not answer in time.' }, 504], [{ ok: false, status: 503, code: 'not_configured', error: 'not set up' }, 503]]) {
    const e = await harness({ peopleFail: fail });
    try {
      const r = await e.st('/api/campaign-dash/' + CAMP + '/applicants');
      assert.equal(r.status, status); assert.equal(r.json.ok, false); assert.equal(r.json.code, fail.code);
      assert.ok(!e.m.cols.campaign_applicants || e.m.cols.campaign_applicants.docs.size === 0, 'a read never stores anything');
    } finally { e.close(); }
  }
  const off = await harness({ noWebsite: true });
  try { assert.equal((await off.st('/api/campaign-dash/' + CAMP + '/applicants')).status, 503); } finally { off.close(); }
});

test('APPLICANTS: every page is read (up to ten), nothing is cached or written to disk by these modules', async () => {
  const many = Array.from({ length: 120 }, (_, i) => app(100 + i));
  const h = await harness({ apps: many, pageSize: 50 });
  try {
    const r = await h.st('/api/campaign-dash/' + CAMP + '/applicants');
    assert.equal(r.json.rows.length, 120);
    assert.deepEqual(h.relayCalls.filter((c) => c.kind === 'people').map((c) => c.raw.page), [1, 2, 3]);
  } finally { h.close(); }
  for (const f of ['server/campaign-select.js', 'server/campaign-dash.js']) {
    const t = fs.readFileSync(ROOT + f, 'utf8');
    assert.doesNotMatch(t, /require\(["']fs["']\)|require\(["']node:fs["']\)|writeFile|createWriteStream|appendFile|localStorage/, f + ' touches the disk');
    assert.doesNotMatch(t, /new Map\(\)|cache\s*=/i, f + ' keeps a cache');
  }
});

test('REFRESH: builds the brand-safe list and stores it; the stored copy holds no personal detail; needs a live brand link', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/applicants/refresh', { method: 'POST', body: {} })).status, 401);
    const noLink = await h.refresh();
    assert.equal(noLink.status, 409); assert.match(noLink.json.error, /no brand link/i);
    assert.equal((await h.refresh('cmp_nolink')).status, 409, 'a campaign with no website link');
    await h.mintLink();
    const r = await h.refresh();
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.count, 4, 'three readable open applicants plus the one with an unreadable handle; rejected, withdrawn, test and confirmed are off the list');
    assert.equal(r.json.truncated, false);
  } finally { h.close(); }
});

test('REFRESH: the stored list is the brand-safe list (sentinels absent from every stored document); a second refresh keeps the same keys', async () => {
  const h = await harness();
  try {
    const link = await h.mintLink();
    const r = await h.refresh();
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.count, 4);
    const stored = [...h.m.cols.campaign_shortlist.docs.values(), ...h.m.cols.campaign_pool.docs.values()];
    assert.equal(stored.length, 2);
    assert.deepEqual(leakedStored(stored), [], 'no personal sentinel in the stored lists (nationality aside)');
    const keys = keysDeep(stored); NO_PERSONAL.filter((k) => k !== 'id' && k !== 'nationality' && k !== 'tiktok').forEach((k) => assert.ok(!keys.has(k), 'personal key stored: ' + k));
    for (const col of Object.values(h.m.cols)) assert.deepEqual(leakedStored([...col.docs.values()]).filter((s) => !/SENT_brand/.test(s)), [], col.name + ' holds personal data');
    const first = stored[0].entries.map((e) => e.id);
    await h.refresh();
    assert.deepEqual([...h.m.cols.campaign_shortlist.docs.values()][0].entries.map((e) => e.id), first, 'the sent list survives a second check');
    const lk = [...h.m.cols.client_links.docs.values()][0];
    assert.ok(lk.keySalt && lk.keySalt.length >= 40, 'the salt lives on the link row only');
    const pub = await h.st('/api/client-links');
    assert.ok(!json(pub.json).includes(lk.keySalt), 'staff link list never carries the salt');
    assert.ok(!json(link).includes(lk.keySalt));
    /* a refresh also leaves one record, naming nobody's details */
    assert.ok([...h.m.cols.campaign_audit.docs.values()].some((a) => a.action === 'campaign.applicants.refresh'));
    /* a revoked link cannot be refreshed into */
    await h.st('/api/client-links/' + link.link.id + '/revoke', { method: 'POST', body: {} });
    assert.equal((await h.refresh()).status, 409);
  } finally { h.close(); }
});

/* ================= slice 4: the brand's selection ================= */
test('BRAND GET: needs a good token and a built list; the answer is exactly the pinned shape and holds no personal detail', async () => {
  const h = await harness();
  try {
    const link = await h.mintLink();
    assert.equal((await h.call('/api/client/' + link.token + '/selection')).status, 404, 'no list built yet');
    await h.refresh();
    assert.equal((await h.call('/api/client/' + 'x'.repeat(30) + '/selection')).status, 404, 'unknown token');
    assert.equal((await h.call('/api/client/short/selection')).status, 404);
    const r = await h.call('/api/client/' + link.token + '/selection');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /no-store/); assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    assert.deepEqual(Object.keys(r.json).sort(), [...SEL.BRAND_SELECTION_FIELDS].sort());
    assert.deepEqual(Object.keys(r.json.counts).sort(), [...SEL.BRAND_COUNT_FIELDS].sort());
    r.json.applicants.forEach((a) => assert.deepEqual(Object.keys(a).sort(), [...SEL.BRAND_APPLICANT_FIELDS].sort()));
    assert.deepEqual([r.json.version, r.json.state, r.json.headcount, r.json.sentAt, r.json.changeRequestedAt], [0, 'open', 3, null, null]);
    assert.deepEqual(r.json.counts, { accept: 0, optional: 0, reject: 0, none: 4 });
    assert.deepEqual(leaked(r.text), [], 'LEAK: a personal sentinel reached the brand');
    const keys = keysDeep(r.json); NO_PERSONAL.forEach((k) => assert.ok(!keys.has(k), 'personal key in brand selection: ' + k));
    assert.ok(!r.text.includes('cmp_sel') && !r.text.includes(WID), 'no campaign id or website id');
    assert.ok(!h.m.cols.campaign_selections || h.m.cols.campaign_selections.docs.size === 0, 'a read creates nothing');
    /* revoked: the same 404, and the brand list is deleted with the link */
    await h.st('/api/client-links/' + link.link.id + '/revoke', { method: 'POST', body: {} });
    assert.equal((await h.call('/api/client/' + link.token + '/selection')).status, 404);
    assert.equal(h.m.cols.campaign_applicants.docs.size, 0, 'the applicant list went with the link');
  } finally { h.close(); }
});

test('BRAND WRITE: choose, change, clear; the version moves by one each time; counts are right; the answer is small', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b, c] = list.applicants.map((x) => x.key);
    let r = await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] });
    assert.equal(r.status, 200, r.text); assert.deepEqual([r.json.version, r.json.state], [1, 'open']);
    assert.deepEqual(r.json.counts, { accept: 1, optional: 0, reject: 0, none: 3 });
    r = await h.put(token, '', { version: 1, changes: [{ key: b, choice: 'optional' }, { key: c, choice: 'reject' }] });
    assert.equal(r.status, 200); assert.equal(r.json.version, 2);
    assert.deepEqual(r.json.counts, { accept: 1, optional: 1, reject: 1, none: 1 });
    r = await h.put(token, '', { version: 2, changes: [{ key: a, choice: 'none' }] });
    assert.deepEqual(r.json.counts, { accept: 0, optional: 1, reject: 1, none: 2 });
    const g = await h.call('/api/client/' + token + '/selection');
    assert.equal(g.json.version, 3);
    assert.deepEqual(g.json.applicants.map((x) => x.choice), ['none', 'optional', 'reject', 'none']);
    assert.deepEqual(leaked(g.text), []);
    /* one event row per accepted write, written before the change, no personal detail */
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'set');
    assert.equal(ev.length, 3); assert.ok(ev.every((e) => e.by === 'brand' && e.outcome === 'attempt' && /^[a-f0-9]{16}$/.test(e.ipHash)));
    assert.ok(!json(ev).includes('10.0.0.1'), 'the address is stored as a hash only');
  } finally { h.close(); }
});

test('BRAND WRITE: refused for a creator not on THIS link\'s list, a bad enum, extra fields, too many changes, a stale version, the wrong content type, and a body over 4 KB', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const a = list.applicants[0].key;
    const bad = async (body, status, why) => { const r = await h.put(token, '', body); assert.equal(r.status, status, why + ': ' + r.text); return r; };
    await bad({ version: 0, changes: [{ key: 'ZZZZZZZZZZZZZZZZ', choice: 'accept' }] }, 400, 'a key that is not on the list');
    await bad({ version: 0, changes: [{ key: a, choice: 'confirmed' }] }, 400, 'an enum that is not allowed');
    await bad({ version: 0, changes: [{ key: a, choice: 'accept' }], campaignId: CAMP2 }, 400, 'a body that names a campaign');
    await bad({ version: 0, changes: [{ key: a, choice: 'accept', note: 'hi' }] }, 400, 'an extra field');
    await bad({ version: 0, changes: [] }, 400, 'no changes');
    await bad({ changes: [{ key: a, choice: 'accept' }] }, 400, 'no version');
    await bad({ version: 5, changes: [{ key: a, choice: 'accept' }] }, 409, 'a stale version');
    assert.equal((await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] }, { ctype: 'text/plain' })).status, 415);
    assert.equal((await h.put(token, '', undefined, { raw: JSON.stringify({ version: 0, changes: [{ key: a, choice: 'accept' }], pad: 'x'.repeat(5000) }), ctype: 'application/json', headers: { 'content-type': 'application/json' } })).status, 413);
    assert.equal((await h.put(token, '', undefined, { raw: '{not json', headers: { 'content-type': 'application/json' } })).status, 400);
    const g = await h.call('/api/client/' + token + '/selection');
    assert.equal(g.json.version, 0, 'nothing above changed anything');
    assert.deepEqual(g.json.counts, { accept: 0, optional: 0, reject: 0, none: 4 });
    /* an unknown token writes nothing and says the same thing as every other bad link */
    const u = await h.put('x'.repeat(30), '', { version: 0, changes: [{ key: a, choice: 'accept' }] });
    assert.equal(u.status, 404);
    assert.ok(!h.m.cols.selection_events || ![...h.m.cols.selection_events.docs.values()].some((e) => e.by === 'brand'), 'refused writes leave no attempt row');
  } finally { h.close(); }
});

test('BRAND WRITE: a brand can touch ONLY its own campaign: a key from another campaign\'s list is refused and changes nothing there', async () => {
  const h = await harness();
  try {
    const one = await h.ready();
    const link2 = await h.mintLink(CAMP2);
    const r2 = await h.refresh(CAMP2); assert.equal(r2.status, 200);
    const list2 = (await h.call('/api/client/' + link2.token + '/selection')).json;
    assert.notDeepEqual(one.list.applicants.map((x) => x.key), list2.applicants.map((x) => x.key), 'the same website applications get different keys on different links');
    const foreign = list2.applicants[0].key;
    const r = await h.put(one.token, '', { version: 0, changes: [{ key: foreign, choice: 'accept' }] });
    assert.equal(r.status, 400);
    const after2 = (await h.call('/api/client/' + link2.token + '/selection')).json;
    assert.equal(after2.version, 0); assert.deepEqual(after2.counts, { accept: 0, optional: 0, reject: 0, none: 4 });
    /* and its own key works only on its own token */
    const mine = await h.put(link2.token, '', { version: 0, changes: [{ key: foreign, choice: 'accept' }] });
    assert.equal(mine.status, 200);
    assert.equal((await h.call('/api/client/' + one.token + '/selection')).json.version, 0);
  } finally { h.close(); }
});

test('SEND: needs one accepted creator; locks the list; every brand write after that is 423; request-change is recorded; staff see it', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b] = list.applicants.map((x) => x.key);
    let r = await h.put(token, '/send', { version: 0 });
    assert.equal(r.status, 400); assert.match(r.json.error, /Accept at least one/);
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }, { key: b, choice: 'optional' }] });
    assert.equal((await h.put(token, '/send', { version: 0 })).status, 409, 'stale version');
    assert.equal((await h.put(token, '/send', { version: 1, extra: 1 })).status, 400);
    r = await h.put(token, '/send', { version: 1 });
    assert.equal(r.status, 200, r.text); assert.deepEqual([r.json.state, r.json.version], ['sent', 2]);
    /* locked: choose, clear, send again */
    for (const [tail, body] of [['', { version: 2, changes: [{ key: b, choice: 'accept' }] }], ['', { version: 2, changes: [{ key: a, choice: 'none' }] }], ['/send', { version: 2 }]]) {
      const l = await h.put(token, tail, body);
      assert.equal(l.status, 423, tail + ' ' + l.text); assert.equal(l.json.state, 'sent');
    }
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.equal(g.state, 'sent'); assert.ok(g.sentAt); assert.equal(g.counts.accept, 1); assert.equal(g.version, 2);
    /* the brand asks for a change; asking twice is harmless */
    r = await h.put(token, '/request-change', {});
    assert.equal(r.status, 200); assert.equal(r.json.state, 'change_requested');
    const again = await h.put(token, '/request-change', {});
    assert.equal(again.status, 200); assert.equal(again.json.already, true);
    assert.equal((await h.put(token, '/request-change', { note: 'x' })).status, 400, 'no free text');
    assert.equal((await h.put(token, '', { version: 3, changes: [{ key: b, choice: 'accept' }] })).status, 423, 'still locked after the request');
    const g2 = (await h.call('/api/client/' + token + '/selection')).json;
    assert.equal(g2.state, 'change_requested'); assert.ok(g2.changeRequestedAt);
    /* the team sees the request and the brand's recommendation */
    const team = await h.st('/api/campaign-dash/' + CAMP);
    assert.equal(team.json.selection.state, 'change_requested'); assert.deepEqual(team.json.selection.counts, { accept: 1, optional: 1, reject: 0, none: 2 });
    assert.ok(team.json.selection.changeRequestedAt && team.json.selection.sentAt && team.json.selection.hasSnapshot);
  } finally { h.close(); }
});

test('REQUEST CHANGE: refused with 409 while nothing has been sent', async () => {
  const h = await harness();
  try {
    const { token } = await h.ready();
    const r = await h.put(token, '/request-change', {});
    assert.equal(r.status, 409); assert.equal(r.json.state, 'open');
  } finally { h.close(); }
});

test('REOPEN: staff only; from sent or change_requested back to open; the brand can then choose again; an open list answers 409', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const a = list.applicants[0].key;
    const url = '/api/campaign-dash/' + CAMP + '/selection/reopen';
    assert.equal((await h.call(url, { method: 'POST', body: {} })).status, 401);
    assert.equal((await h.call(url, { method: 'POST', body: {}, user: 'other' })).status, 403);
    assert.equal((await h.st(url, { method: 'POST', body: {} })).status, 409, 'already open');
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] });
    await h.put(token, '/send', { version: 1 });
    await h.put(token, '/request-change', {});
    const r = await h.st(url, { method: 'POST', body: {} });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.state, 'open');
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.deepEqual([g.state, g.sentAt, g.changeRequestedAt, g.counts.accept], ['open', null, null, 1], 'the choices are kept');
    const w = await h.put(token, '', { version: g.version, changes: [{ key: a, choice: 'reject' }] });
    assert.equal(w.status, 200);
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'reopen');
    assert.equal(ev.length, 1); assert.equal(ev[0].by, 'staff-person@example.test');
    /* no website write and no email from any of this */
    assert.ok(h.relayCalls.every((c) => c.kind === 'people' ? c.raw.action === 'applications' : c.kind === 'read'), 'only reads reached the website relay');
  } finally { h.close(); }
});

test('RACE: two writes with the same version: exactly one wins; a choice and a send at once can never both land', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b] = list.applicants.map((x) => x.key);
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] });
    const [x, y] = await Promise.all([h.put(token, '', { version: 1, changes: [{ key: b, choice: 'accept' }] }), h.put(token, '', { version: 1, changes: [{ key: b, choice: 'reject' }] })]);
    assert.deepEqual([x.status, y.status].sort(), [200, 409]);
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.equal(g.version, 2);
    const [s, c] = await Promise.all([h.put(token, '/send', { version: 2 }), h.put(token, '', { version: 2, changes: [{ key: a, choice: 'reject' }] })]);
    assert.ok([s.status, c.status].filter((n) => n === 200).length === 1, 'exactly one of send and choose succeeded: ' + [s.status, c.status]);
    const fin = (await h.call('/api/client/' + token + '/selection')).json;
    assert.equal(fin.version, 3, 'the version moved once');
    if (s.status === 200) { assert.equal(fin.state, 'sent'); assert.ok([409, 423].includes(c.status)); }
    else { assert.equal(fin.state, 'open'); assert.ok([409, 423].includes(s.status)); }
  } finally { h.close(); }
});

test('AUDIT: no record, no change. If the event row cannot be written the brand write fails 502 and nothing moves; a refused change leaves a second row', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const a = list.applicants[0].key;
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] });   /* creates the events collection */
    h.m.cols.selection_events.failInsert = true;
    const r = await h.put(token, '', { version: 1, changes: [{ key: a, choice: 'reject' }] });
    assert.equal(r.status, 502);
    h.m.cols.selection_events.failInsert = false;
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.deepEqual([g.version, g.counts.accept, g.counts.reject], [1, 1, 0], 'the failed write changed nothing');
    /* the order: the attempt row exists before the change (checked through the shared log) */
    const log = h.m.log.filter((x) => /selection/.test(x));
    assert.ok(log.indexOf('selection_events.insert') < log.indexOf('campaign_selections.update'), 'event first, then the change: ' + log.join(','));
  } finally { h.close(); }
});

test('RATE LIMIT: the brand\'s writes are limited per link (20 a minute) and per address; reads are limited too; the answer is 429 with Retry-After', async () => {
  const h = await harness({ rateLimiter });
  try {
    const { token, list } = await h.ready();
    const a = list.applicants[0].key;
    let last, version = 0, tooMany = 0;
    for (let i = 0; i < 24; i++) {
      last = await h.put(token, '', { version, changes: [{ key: a, choice: i % 2 ? 'accept' : 'reject' }] }, { headers: { 'x-test-ip': '10.9.9.' + (i % 50) } });
      if (last.status === 200) version = last.json.version; else if (last.status === 429) { tooMany++; assert.ok(last.headers.get('retry-after')); }
    }
    assert.ok(tooMany >= 3, 'the per-link limit stopped the flood even from many addresses: ' + tooMany);
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.ok(g.version <= 20, 'at most 20 writes landed: ' + g.version);
  } finally { h.close(); }
});

test('WIRING: server.js gives the brand selection routes their own 4 KB parser BEFORE the global one, and mounts the modules', () => {
  const t = fs.readFileSync(ROOT + 'server.js', 'utf8');
  const small = t.indexOf('express.json({ limit: "4kb" })'), global = t.indexOf('app.use(express.json({ limit: "10mb" }))');
  assert.ok(small > 0 && small < global, 'the 4 KB parser is registered before the global parser');
  assert.match(t, /app\.use\("\/api\/client\/:token\/selection"/);
  assert.match(t, /campaignSelect\.mountBrand\(app\)/);
  assert.match(t, /getWebsite: \(\) => websiteRelay/);
  assert.match(t, /websiteRelay = websiteApi\.mountWebsiteApi\(app, \{ requireStaff,/);
});

test('FILES: the new server code and the page hold no email address, no hard-coded site address and no website write route', () => {
  for (const f of ['server/campaign-select.js', 'server/campaign-dash.js', 'campaign-team.js', 'client.html']) {
    const t = fs.readFileSync(ROOT + f, 'utf8');
    assert.doesNotMatch(t, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, f + ' has an email-like string');
    assert.doesNotMatch(t, /https?:\/\/(?!www\.w3\.org|www\.instagram\.com|www\.tiktok\.com|res\.cloudinary\.com)[a-z0-9.-]+\.(com|kr|app|io|net|co)/i, f + ' has a hard-coded address');
  }
  for (const f of ['server/campaign-select.js', 'server/campaign-dash.js']) {
    const t = fs.readFileSync(ROOT + f, 'utf8');
    assert.doesNotMatch(t, /action:\s*["'](decide|brand-decide|brand-suspend)["']|admin-service-campaign-write|\/api\/website\/edit|sendMail|brevo|nodemailer/i, f + ' could write a decision or send mail');
  }
});

/* ================= several campaigns on one link: lists and choices are kept apart ================= */
test('TABS + CHOICES: each campaign of a link has its own list, choices and version; a locked tab refuses everything; the team sees members and which link a free campaign could join', async () => {
  const h = await harness();
  try {
    const one = await h.mintLink(CAMP);
    /* a campaign on no link yet: the team page is told which links it could join */
    const free = await h.st('/api/campaign-dash/' + CAMP2);
    assert.equal(free.json.selection.hasLink, false);
    assert.deepEqual(free.json.selection.joinable.map((j) => [j.linkId, j.label, j.campaigns]), [[one.link.id, 'Sample Cafe Moon', 1]]);
    assert.equal((await h.st('/api/client-links/' + one.link.id + '/campaigns', { method: 'POST', body: { campaignId: CAMP2 } })).status, 200);
    const tabB = [...h.m.cols.client_links.docs.values()][0].campaigns.find((m) => m.campaignId === CAMP2).tab;
    assert.equal((await h.refresh(CAMP)).status, 200); assert.equal((await h.refresh(CAMP2)).status, 200, 'a locked campaign can be prepared');
    const tq = (p) => p + '?tab=' + tabB;
    /* locked: nothing is read, nothing is written */
    const lockedGet = await h.call(tq('/api/client/' + one.token + '/selection'));
    assert.equal(lockedGet.status, 423); assert.deepEqual(leaked(lockedGet.text), []); assert.ok(!lockedGet.text.includes('applicants'));
    const lockedPut = await h.call(tq('/api/client/' + one.token + '/selection'), { method: 'POST', body: { version: 0, changes: [{ key: 'AAAAAAAAAAAAAAAA', choice: 'accept' }] } });
    assert.equal(lockedPut.status, 423);
    assert.ok(!h.m.cols.selection_events || ![...h.m.cols.selection_events.docs.values()].some((e) => e.by === 'brand'), 'a refused write on a locked tab left no trace of a change');
    assert.equal((await h.call('/api/client/' + one.token + '/selection?tab=nope')).status, 404);
    /* open B: its own list, version 0, headcount 2 */
    assert.equal((await h.st('/api/client-links/' + one.link.id + '/open', { method: 'POST', body: { campaignId: CAMP2, open: true } })).status, 200);
    const a = (await h.call('/api/client/' + one.token + '/selection')).json, b = (await h.call(tq('/api/client/' + one.token + '/selection'))).json;
    assert.equal(a.headcount, 3); assert.equal(b.headcount, 2);
    /* (the stand-in website gives both campaigns the same applications, so the keys match; a real application belongs to one campaign) */
    const keyB = b.applicants[0].key;
    const w = await h.call(tq('/api/client/' + one.token + '/selection'), { method: 'POST', body: { version: 0, changes: [{ key: keyB, choice: 'optional' }] } });
    assert.equal(w.status, 200, w.text);
    const a2 = (await h.call('/api/client/' + one.token + '/selection')).json, b2 = (await h.call(tq('/api/client/' + one.token + '/selection'))).json;
    assert.equal(b2.version, 1); assert.equal(a2.version, 0, 'the first campaign was not touched');
    assert.deepEqual(b2.counts, { accept: 0, optional: 1, reject: 0, none: 3 });
    /* send B: only B locks */
    await h.call(tq('/api/client/' + one.token + '/selection'), { method: 'POST', body: { version: 1, changes: [{ key: keyB, choice: 'accept' }] } });
    assert.equal((await h.call(tq('/api/client/' + one.token + '/selection/send'), { method: 'POST', body: { version: 2 } })).status, 200);
    assert.equal((await h.call(tq('/api/client/' + one.token + '/selection'))).json.state, 'sent');
    assert.equal((await h.call('/api/client/' + one.token + '/selection')).json.state, 'open');
    /* the team page for B knows its own state and the members */
    const team = await h.st('/api/campaign-dash/' + CAMP2);
    assert.equal(team.json.selection.state, 'sent'); assert.equal(team.json.selection.open, true); assert.equal(team.json.selection.primary, false);
    assert.deepEqual(team.json.selection.members.map((m) => [m.name, m.open, m.primary]), [['Sample Cafe Moon', true, true], ['Sample Shop Two', true, false]]);
    assert.equal((await h.st('/api/campaign-dash/' + CAMP2 + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    assert.equal((await h.call(tq('/api/client/' + one.token + '/selection'))).json.state, 'open');
    assert.equal((await h.call('/api/client/' + one.token + '/selection')).json.state, 'open');
  } finally { h.close(); }
});

test('TEAM-ENTERED FOLLOWERS: Reload applicants brings them to a list the brand already sent; unknown stays 0 and the pages draw a dash', async () => {
  const apps = [app(1, { instagramFollowers: null }), app(2)];
  const h = await harness({ apps });
  try {
    const b = await h.ready();
    assert.equal(b.list.applicants[0].followers, 0, 'unknown');
    const acc = await h.put(b.token, '', { version: b.list.version, changes: [{ key: b.list.applicants[0].key, choice: 'accept' }] });
    assert.equal((await h.put(b.token, '/send', { version: acc.json.version })).status, 200);
    /* what the website relay returns once the team has entered the number */
    apps[0].instagramFollowers = 5400; apps[0].teamFields = ['instagramFollowers'];
    const before = await h.call('/api/client/' + b.token + '/selection');
    assert.equal(before.json.applicants[0].followers, 0, 'the sent list is a stored copy until applicants are read again');
    const l = await h.load();
    assert.deepEqual([l.json.rows[0].followers, l.json.rows[0].teamFields], [5400, ['instagramFollowers']]);
    const after = await h.call('/api/client/' + b.token + '/selection');
    assert.equal(after.json.applicants[0].followers, 5400);
    assert.equal(after.json.state, 'sent', 'still sent; choices kept');
    assert.equal(after.json.applicants[0].choice, 'accept');
    assert.ok(!/teamFields|added by|staff-person/.test(after.text), 'the brand is not told who entered it');
  } finally { h.close(); }
  const page = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.ok(page.includes("followersText(a.followers)") && page.includes("followersText(r.followers)"));
  assert.ok(page.includes("const followersText = (n) => (n > 0 ? num(n) : '–');"));
});

test('brand schedules only accepted creators after sending and staff see the visit',async()=>{
  const h=await harness();
  try{
    const {token,list}=await h.ready();
    const [a,b]=list.applicants.map(x=>x.key);
    const slot='2027-01-05T13:30';
    const visit=(key,version)=>h.put(token,'/schedule',{key,version,slot});
    assert.equal((await visit(a,0)).status,423);
    await h.put(token,'',{version:0,changes:[{key:a,choice:'accept'},{key:b,choice:'reject'}]});
    await h.put(token,'/send',{version:1});
    assert.equal((await visit(b,2)).status,400);
    assert.equal((await visit(a,2)).status,200);
    assert.notEqual((await visit(a,2)).status,200);
    const r=await h.st('/api/campaign-dash/'+CAMP+'/summary');
    assert.equal(r.json.selection.decisions.find(d=>d.choice==='accept').slot,slot);
    const cards=await h.st('/api/campaign-dash/cards/accepted');
    assert.deepEqual(cards.json.items,[{id:CAMP,handles:[list.applicants[0].handle],overPick:null}]);
  }finally{h.close();}
});

test('staff roster can be reviewed independently of Vively confirmation',async()=>{
  const db=workspace();
  delete db.campaigns[0].websiteCampaignId;
  db.creators=[{id:'c1',handle:'@first'},{id:'c2',handle:'@second'},{id:'c3',handle:'@third'}];
  db.participants=db.creators.map((c,i)=>({id:'p'+i,creatorId:c.id,campaignId:CAMP,stage:i===2?'sourced':'confirmed'}));
  const h=await harness({db});
  try{
    const {token}=await h.mintLink();
    const sent=await h.st('/api/campaign-dash/'+CAMP+'/send-confirmed',{method:'POST',body:{}});
    assert.equal(sent.status,200,sent.text);
    const list=(await h.call('/api/client/'+token+'/selection')).json;
    assert.equal(list.applicants.length,2);
    assert.equal(list.counts.accept,0);
    const changes=list.applicants.map((a,i)=>({key:a.key,choice:i?'reject':'accept'}));
    const r=await h.put(token,'',{version:list.version,changes});
    assert.equal(r.status,200,r.text);
    assert.equal(r.json.counts.reject,1);
  }finally{h.close();}
});

test('report link expires and exposes only published performance',async()=>{
  const db=workspace();
  db.creators=[{id:'c1',handle:'@first',name:'SECRET'},{id:'c2',handle:'@hidden'}];
  db.participants=[{id:'p1',campaignId:CAMP,creatorId:'c1',stage:'live',content:{views:10}},{id:'p2',campaignId:CAMP,creatorId:'c2',stage:'dropped'}];
  const h=await harness({db});
  try{
    const path='/api/campaign-dash/'+CAMP+'/report';
    assert.ok((await h.call(path,{method:'POST',body:{}})).status>=400);
    const result=await h.st(path,{method:'POST',body:{}});
    assert.equal(result.status,200,result.text);
    const url='/api/campaign-report/'+result.json.path.split('#')[1];
    const get=await h.call(url);
    assert.equal(get.status,200,get.text);
    assert.equal(get.json.posts.length,1);
    assert.equal(get.json.posts[0].views,10);
    assert.doesNotMatch(get.text,/SECRET|hidden/);
    h.clock(31*86400000);
    assert.equal((await h.call(url)).status,404);
  }finally{h.close();}
});
