import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

/* Approval email slots and slot change requests (research/pm-next/236). Harness copied from campaign-select.test.mjs.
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
    return Object.entries(f).every(([k, v]) => {
      if (k.includes('.')) { const [a, b] = k.split('.'); return Array.isArray(d[a]) && d[a].some((x) => x && x[b] === v); }   /* "entries.id": a field inside an array of objects */
      return (v && typeof v === 'object' && '$exists' in v) ? ((d[k] !== undefined) === v.$exists) : d[k] === v;
    });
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
const NO_PERSONAL = ['fullName', 'name', 'email', 'phone', 'contact', 'kakao', 'kakaoId', 'gender', 'nationality', 'address', 'residence', 'tiktok', 'youtube', 'id', 'applicationId', 'appliedAt', 'submitted'];
const keysDeep = (x, out = new Set()) => { if (Array.isArray(x)) x.forEach((v) => keysDeep(v, out)); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { out.add(k); keysDeep(v, out); } return out; };


/* ================= helpers for these tests ================= */
const SLOT1 = '2027-01-05T13:30', SLOT2 = '2027-01-06T10:00', SLOT3 = '2027-01-07T16:00';
/* a ready brand that accepted its first two creators and sent the list; returns what the tests need */
async function sentList(h) {
  const { token, list } = await h.ready();
  const [a, b] = list.applicants.map((x) => x.key);
  const r1 = await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }, { key: b, choice: 'reject' }] });
  assert.equal(r1.status, 200, r1.text);
  const r2 = await h.put(token, '/send', { version: 1 });
  assert.equal(r2.status, 200, r2.text);
  const salt = [...h.m.cols.client_links.docs.values()][0].keySalt;
  const idOf = (key) => { for (let n = 1; n <= 9; n++) if (SEL.applicantKey(salt, hex(n)) === key) return hex(n); return ''; };
  const handle = list.applicants[0].handle;
  const sel = () => [...h.m.cols.campaign_selections.docs.values()][0];
  const brandGet = async () => (await h.call('/api/client/' + token + '/selection')).json;
  const slotPost = (version, over) => h.put(token, '/slot-change', Object.assign({ version }, over));
  return { token, a, b, aId: idOf(a), bId: idOf(b), handle, sel, brandGet, slotPost, salt };
}
const setSlot = (h, handle, slot, reason) => h.st('/api/campaign-dash/' + CAMP + '/visit-schedule', { method: 'POST', body: { handle, slot, reason } });
const raise = (h, handle, over) => h.st('/api/campaign-dash/' + CAMP + '/slot-change', { method: 'POST', body: Object.assign({ handle, type: 'raise', source: 'creator', reason: 'Class clash', proposed: SLOT2 }, over) });
const summaryOf = async (h) => (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
const decisionOf = (sum, handle) => sum.decisions.find((d) => d.handle === handle);

/* ================= who set the slot, and visitFor (the approval email's source) ================= */
test('visitFor: nothing before the list is sent, nothing for a creator without a time, the brand time says brand', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a] = list.applicants.map((x) => x.key);
    assert.equal(await h.select.visitFor(hex(1)), null, 'open list: no time');
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }] });
    await h.put(token, '/send', { version: 1 });
    const salt = [...h.m.cols.client_links.docs.values()][0].keySalt;
    const aId = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(hex).find((id) => SEL.applicantKey(salt, id) === a);
    assert.equal(await h.select.visitFor(aId), null, 'accepted but no time set');
    assert.equal((await h.put(token, '/schedule', { version: 2, key: a, slot: SLOT1 })).status, 200);
    assert.deepEqual(await h.select.visitFor(aId), { slot: SLOT1, by: 'brand' });
    assert.equal(await h.select.visitFor('not-an-id'), null);
    assert.equal(await h.select.visitFor(hex(99)), null, 'an application that is on no list');
  } finally { h.close(); }
});

test('staff set the time from the dashboard for a creator with no participant at all; it shows set by staff with a time and who; staff time then wins in visitFor', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal(h.getDb().participants.length, 0, 'no participant row for this creator');
    const r = await setSlot(h, s.handle, SLOT1, 'agreed by chat');
    assert.equal(r.status, 200, r.text);
    const d = decisionOf(await summaryOf(h), s.handle);
    assert.equal(d.slot, SLOT1); assert.equal(d.slotBy, 'staff'); assert.equal(d.slotActor, 'staff-person@example.test');
    assert.match(d.slotAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(await h.select.visitFor(s.aId), { slot: SLOT1, by: 'staff' });
    /* the brand sees whose time it is, not who */
    const g = (await s.brandGet()).applicants.find((x) => x.key === s.a);
    assert.equal(g.slot, SLOT1); assert.equal(g.slotBy, 'staff');
    assert.ok(!json(g).includes('staff-person'), 'no staff address on the brand page');
    /* a brand save replaces it and the source follows */
    const v = (await s.brandGet()).version;
    assert.equal((await h.put(s.token, '/schedule', { version: v, key: s.a, slot: SLOT2 })).status, 200);
    assert.deepEqual(await h.select.visitFor(s.aId), { slot: SLOT2, by: 'brand' });
    /* clearing removes the source too */
    assert.equal((await setSlot(h, s.handle, '', 'cancelled')).status, 200);
    assert.equal(await h.select.visitFor(s.aId), null);
    assert.equal(s.sel().scheduleMeta[s.a], undefined);
    assert.equal((await setSlot(h, '@sample_handle2', SLOT1, '')).status, 403, 'a creator the brand did not accept cannot get a time');
    assert.equal((await setSlot(h, s.handle, '2027-02-30T10:00', '')).status, 400);
  } finally { h.close(); }
});

test('a time saved before who-set-it was recorded: the newest event says who', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    const doc = h.m.cols.campaign_selections.docs; const id = [...doc.keys()][0];
    const cur = doc.get(id); delete cur.scheduleMeta; doc.set(id, cur);
    assert.deepEqual(await h.select.visitFor(s.aId), { slot: SLOT1, by: 'staff' });
    const d2 = decisionOf(await summaryOf(h), s.handle);
    assert.equal(d2.slotBy, '', 'the summary does not guess');
  } finally { h.close(); }
});

/* ================= change requests ================= */
test('CALENDAR: visitsOverview lists the accepted creators\' set times with the latest change, handle and time only, and nothing for a campaign that is not asked for', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.deepEqual(await h.select.visitsOverview(new Set([CAMP])), [], 'no time set yet');
    await setSlot(h, s.handle, SLOT1, '');
    let items = await h.select.visitsOverview(new Set([CAMP]));
    assert.equal(items.length, 1);
    assert.equal(items[0].id, CAMP); assert.equal(items[0].handle, s.handle); assert.equal(items[0].slot, SLOT1); assert.equal(items[0].slotBy, 'staff'); assert.equal(items[0].change, null);
    assert.equal((await raise(h, s.handle, { reason: 'Class clash, private reason' })).status, 200);
    items = await h.select.visitsOverview(new Set([CAMP]));
    assert.equal(items[0].change.status, 'requested'); assert.equal(items[0].change.source, 'creator');
    assert.ok(!json(items).includes('private reason'), 'the reason stays with the team');
    assert.deepEqual(await h.select.visitsOverview(new Set(['cmp_other'])), [], 'only the campaigns asked for');
  } finally { h.close(); }
});

test('CHANGE: staff raise a request (creator asked); the Team row and the brand page show it; a second open one is refused; withdraw works', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal((await raise(h, s.handle)).status, 409, 'no time yet');
    await setSlot(h, s.handle, SLOT1, '');
    const r = await raise(h, s.handle, { reason: 'Class clash <b>x</b> mail me at a@b.co or 010-1234-5678' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.change.status, 'requested'); assert.equal(r.json.change.source, 'creator');
    assert.ok(!/a@b\.co|1234/.test(r.json.change.reason), 'contact details are cut from the reason: ' + r.json.change.reason);
    assert.equal((await raise(h, s.handle)).status, 409, 'one open request at a time');
    const sum = decisionOf(await summaryOf(h), s.handle);
    assert.equal(sum.change.status, 'requested'); assert.equal(sum.change.raisedBy, 'staff-person@example.test');
    /* the Team applicants row */
    const rows = (await h.load()).json.rows;
    const row = rows.find((x) => x.handle === s.handle);
    assert.equal(row.slot, SLOT1); assert.equal(row.slotBy, 'staff'); assert.equal(row.change.status, 'requested'); assert.equal(row.changes.length, 1);
    assert.equal(rows.filter((x) => x.slot).length, 1, 'only the accepted creator has a slot');
    /* the brand sees the request read-only data, no staff name */
    const g = (await s.brandGet()).applicants.find((x) => x.key === s.a);
    assert.equal(g.change.status, 'requested'); assert.equal(g.change.proposed, SLOT2); assert.equal(g.change.source, 'creator');
    assert.ok(!json(g).includes('staff-person'));
    assert.deepEqual(Object.keys(g.change).sort(), ['counter', 'decidedAt', 'id', 'proposed', 'raisedAt', 'source', 'status'], 'no reason field for the brand');
    assert.ok(!json(await s.brandGet()).includes('Class clash'), 'the private reason never reaches the brand page data');
    assert.ok(json(sum).includes('Class clash'), 'staff keep the reason');
    /* withdraw */
    const w = await h.st('/api/campaign-dash/' + CAMP + '/slot-change', { method: 'POST', body: { handle: s.handle, type: 'withdraw', id: r.json.change.id } });
    assert.equal(w.status, 200, w.text);
    assert.equal(decisionOf(await summaryOf(h), s.handle).change.status, 'withdrawn');
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/slot-change', { method: 'POST', body: { handle: s.handle, type: 'withdraw', id: r.json.change.id } })).status, 409, 'not open any more');
    assert.equal((await raise(h, s.handle)).status, 200, 'a new one can follow');
  } finally { h.close(); }
});

test('CHANGE: input checks and staff-only access', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    const url = '/api/campaign-dash/' + CAMP + '/slot-change';
    assert.equal((await h.call(url, { method: 'POST', body: { handle: s.handle, type: 'raise', source: 'creator', reason: 'x' } })).status, 401);
    assert.equal((await h.call(url, { method: 'POST', user: 'other', body: { handle: s.handle, type: 'raise', source: 'creator', reason: 'x' } })).status, 403);
    for (const bad of [{ type: 'raise', source: 'brand', reason: 'x' }, { type: 'raise', source: 'creator' }, { type: 'raise', source: 'creator', reason: 'x', proposed: 'tomorrow' },
      { type: 'accept', id: 'a' }, { type: 'raise', source: 'creator', reason: 'x', extra: 1 }, { type: 'withdraw', id: 'x', reason: 'y' }]) {
      const r = await h.st(url, { method: 'POST', body: Object.assign({ handle: s.handle }, bad) });
      assert.equal(r.status, 400, json(bad));
    }
    assert.equal((await h.st(url, { method: 'POST', body: { handle: '@sample_handle2', type: 'raise', source: 'creator', reason: 'x' } })).status, 403, 'not accepted by the brand');
    assert.equal((await h.st(url, { method: 'POST', body: { handle: '@nobody', type: 'raise', source: 'staff', reason: 'x' } })).status, 403);
    assert.equal(typeof h.select.decideChange, 'undefined', 'there is no staff way to answer a request');
  } finally { h.close(); }
});

test('CHANGE: the BRAND accepts the proposed time; the slot updates, the source is brand, the history keeps who and when', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    const r = await raise(h, s.handle, { source: 'staff', reason: 'Venue closed', proposed: SLOT2 });
    const g = await s.brandGet();
    const ok = await s.slotPost(g.version, { key: s.a, id: r.json.change.id, decision: 'accept' });
    assert.equal(ok.status, 200, ok.text);
    const sel = s.sel();
    assert.equal(sel.schedule[s.a], SLOT2); assert.equal(sel.scheduleMeta[s.a].by, 'brand'); assert.equal(sel.scheduleMeta[s.a].viaChange, r.json.change.id);
    const c = sel.slotChanges[s.a][0];
    assert.equal(c.status, 'accepted'); assert.equal(c.decidedBy, 'brand'); assert.match(c.decidedAt, /^\d{4}-/); assert.equal(c.raisedBy, 'staff-person@example.test');
    const d = decisionOf(await summaryOf(h), s.handle);
    assert.equal(d.slot, SLOT2); assert.equal(d.change.status, 'accepted'); assert.equal(d.slotBy, 'brand');
    assert.deepEqual(await h.select.visitFor(s.aId), { slot: SLOT2, by: 'brand' });
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'slot_change');
    assert.equal(ev.length > 0, true, 'the brand answer is in the event log'); assert.ok(ev.every((e) => e.by === 'brand' && e.ipHash));
    assert.equal(ev[0].decision, 'accept');
    /* a request that is answered cannot be answered again */
    assert.equal((await s.slotPost((await s.brandGet()).version, { key: s.a, id: r.json.change.id, decision: 'decline' })).status, 400);
  } finally { h.close(); }
});

test('CHANGE: the brand declines (the slot stays) and counters (its own time becomes the slot)', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    let r = await raise(h, s.handle);
    let v = (await s.brandGet()).version;
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'decline' })).status, 200);
    assert.equal(s.sel().schedule[s.a], SLOT1); assert.equal(s.sel().scheduleMeta[s.a].by, 'staff', 'a decline changes nothing about the time');
    assert.equal(decisionOf(await summaryOf(h), s.handle).change.status, 'declined');
    r = await raise(h, s.handle, { proposed: '' });
    v = (await s.brandGet()).version;
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'accept' })).status, 400, 'no proposed time: accepting is not possible');
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter', counter: 'soon' })).status, 400);
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter' })).status, 400, 'a counter needs a time');
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'decline', counter: SLOT3 })).status, 400, 'a counter time only with a counter');
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter', counter: SLOT3 })).status, 200);
    assert.equal(s.sel().schedule[s.a], SLOT3);
    const d = decisionOf(await summaryOf(h), s.handle);
    assert.equal(d.change.status, 'countered'); assert.equal(d.change.counter, SLOT3); assert.equal(d.changes.length, 2);
    assert.equal(d.slotBy, 'brand');
  } finally { h.close(); }
});

test('CHANGE: brand permissions. Stale page 409, open list 423, not-accepted creator 400, unknown id 400, bad bodies 400, wrong token 404', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    const r = await raise(h, s.handle);
    const id = r.json.change.id;
    const v = (await s.brandGet()).version;
    assert.equal((await s.slotPost(v - 1, { key: s.a, id, decision: 'decline' })).status, 409, 'stale version');
    assert.equal((await s.slotPost(v, { key: s.b, id, decision: 'decline' })).status, 400, 'a creator the brand rejected');
    assert.equal((await s.slotPost(v, { key: s.a, id: 'f'.repeat(16), decision: 'decline' })).status, 400, 'unknown request');
    assert.equal((await s.slotPost(v, { key: s.a, id: 'zz', decision: 'decline' })).status, 400);
    assert.equal((await s.slotPost(v, { key: s.a, id, decision: 'delete' })).status, 400);
    assert.equal((await s.slotPost(v, { key: s.a, id, decision: 'decline', campaignId: 'cmp_two' })).status, 400, 'the body never names a campaign');
    assert.equal((await h.call('/api/client/' + s.token + '/selection/slot-change', { method: 'POST', body: '{"version":', ctype: 'text/plain' })).status, 415);
    assert.equal((await h.call('/api/client/' + 'x'.repeat(10) + '/selection/slot-change', { method: 'POST', body: { version: 0, key: s.a, id, decision: 'decline' } })).status, 404);
    /* after a reopen the list is not "sent": the brand cannot answer */
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    const g = await s.brandGet();
    assert.equal(g.state, 'open');
    assert.equal((await s.slotPost(g.version, { key: s.a, id, decision: 'decline' })).status, 423);
    assert.equal(s.sel().slotChanges[s.a][0].status, 'requested', 'nothing was decided by the refused attempts');
  } finally { h.close(); }
});

test('CHANGE: brand page source: the request text is escaped, the answer buttons are the only write, answers go to the slot-change route', () => {
  const page = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.ok(page.includes("'/slot-change'") && page.includes('function changeBlock'));
  const block = page.slice(page.indexOf('function changeBlock'), page.indexOf('async function answerChange'));
  for (const field of ['c.proposed', 'c.status', 'c.id', 'c.counter']) assert.ok(!new RegExp("\\+\\s*" + field.replace('.', '\\.') + "\\s*\\+").test(block), field + ' is not concatenated raw');
  assert.ok(!/reason/.test(block), 'the brand page never renders a reason'); assert.ok(/esc\(c\.id\)/.test(block) && /esc\(c\.status\)/.test(block));
  assert.ok(page.includes("closest(e, '[data-change-act]')"));
});

/* ================= the approval carries the time (server hand-over) ================= */
test('APPROVAL: the dashboard adds the visit time to the signed decide request (never from the browser); a failed lookup still approves', async () => {
  const express2 = require('express');
  const edit = require('../server/website-edit.js');
  const apiMod = require('../server/website-api.js');
  const kp = crypto.generateKeyPairSync('ed25519');
  const ENV = { WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
    WEBSITE_APPROVAL_SIGNING_KEY: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), WEBSITE_SECTION_EMAILS: 'approver@example.test', ADMIN_EMAILS: 'approver@example.test', NODE_ENV: 'test' };
  const AID = 'ab0000000000000000000001';
  for (const mode of ['slot', 'none', 'throws']) {
    const calls = [];
    const app2 = express2(); app2.use(express2.json());
    apiMod.mountWebsiteApi(app2, {
      requireStaff: (fn) => async (req, res) => { req.session = { email: 'approver@example.test' }; return fn(req, res); }, env: ENV,
      visitFor: async () => { if (mode === 'throws') throw new Error('db down'); return mode === 'slot' ? { slot: SLOT1, by: 'staff' } : null; },
      fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ ok: true, id: AID, status: 'approved', changed: true, emailSent: true, visitMode: mode === 'slot' ? 'slot' : undefined, visitSaved: mode === 'slot' }) }; }
    });
    const server = await new Promise((r) => { const s = app2.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const port = server.address().port;
      const post = (body) => fetch('http://127.0.0.1:' + port + '/api/website/person', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + port }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
      const res = await post({ action: 'decide', applicationId: AID, decision: 'approved', expectedStatus: 'pending' });
      assert.equal(res.status, 200, mode);
      assert.deepEqual(calls[0].visit, mode === 'slot' ? { slot: SLOT1, by: 'staff' } : undefined, mode);
      if (mode === 'slot') assert.equal(res.json.visitMode, 'slot');
      /* a browser cannot send its own visit, and a rejection never gets one */
      assert.equal((await post({ action: 'decide', applicationId: AID, decision: 'approved', expectedStatus: 'pending', visit: { slot: SLOT3, by: 'staff' } })).status, 400);
      calls.length = 0;
      await post({ action: 'decide', applicationId: AID, decision: 'rejected', expectedStatus: 'pending' });
      assert.equal(calls[0].visit, undefined);
    } finally { server.close(); }
  }
  void edit;
});

/* ================= round 2: time limits, direct save closes a request, creator sync ================= */
test('LIMITS: a proposed or counter time must be 24 h or more ahead and within a year; a visit that has passed cannot be changed', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    assert.equal((await raise(h, s.handle, { proposed: '2026-12-09T12:00' })).status, 400, 'in the past (clock is 2026-12-09 11:00 Korea time)');
    assert.equal((await raise(h, s.handle, { proposed: '2026-12-10T10:00' })).status, 400, 'less than 24 h ahead');
    assert.equal((await raise(h, s.handle, { proposed: '2028-06-01T10:00' })).status, 400, 'more than a year ahead');
    const r = await raise(h, s.handle, { proposed: '' });
    assert.equal(r.status, 200, r.text);
    const v = (await s.brandGet()).version;
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter', counter: '2026-12-09T12:00' })).status, 400);
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter', counter: '2026-12-10T10:00' })).status, 400);
    assert.equal((await s.slotPost(v, { key: s.a, id: r.json.change.id, decision: 'counter', counter: '2030-01-01T10:00' })).status, 400);
    assert.equal(s.sel().schedule[s.a], SLOT1, 'refused attempts change nothing');
    /* after the visit happened: no accept, no counter; a decline is still fine; staff cannot raise a request either */
    h.clock(60 * 24 * 3600 * 1000);
    const v2 = (await s.brandGet()).version;
    assert.equal((await s.slotPost(v2, { key: s.a, id: r.json.change.id, decision: 'counter', counter: '2027-03-01T10:00' })).status, 400);
    assert.equal((await raise(h, s.handle, { proposed: '' })).status, 409);
    assert.equal((await s.slotPost(v2, { key: s.a, id: r.json.change.id, decision: 'decline' })).status, 200);
  } finally { h.close(); }
});

test('a direct "Save visit" by the brand while a request is open answers that request (countered) and the event keeps the time before', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    const r = await raise(h, s.handle);
    const v = (await s.brandGet()).version;
    assert.equal((await h.put(s.token, '/schedule', { version: v, key: s.a, slot: SLOT3 })).status, 200);
    const c = s.sel().slotChanges[s.a][0];
    assert.equal(c.id, r.json.change.id); assert.equal(c.status, 'countered'); assert.equal(c.counter, SLOT3); assert.equal(c.decidedBy, 'brand');
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'schedule' || e.action === 'admin_schedule');
    assert.ok(ev.some((e) => e.action === 'schedule' && e.from === SLOT1 && e.slot === SLOT3), 'brand save event holds from and to');
    assert.ok(ev.some((e) => e.action === 'admin_schedule' && e.from === '' && e.slot === SLOT1), 'staff save event holds from (empty) and to');
  } finally { h.close(); }
});

test('SYNC: an answered request waits to be sent to the creator; syncFor gives the new time and the time the creator should hold; markSynced closes it', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    await setSlot(h, s.handle, SLOT1, '');
    assert.equal(await h.select.syncFor(s.aId), null, 'nothing answered yet');
    const r = await raise(h, s.handle, { proposed: SLOT2 });
    assert.equal(await h.select.syncFor(s.aId), null, 'requested, not answered');
    await s.slotPost((await s.brandGet()).version, { key: s.a, id: r.json.change.id, decision: 'accept' });
    assert.deepEqual(await h.select.syncFor(s.aId), { slot: SLOT2, from: SLOT1, changeId: r.json.change.id });
    const row = (await h.load()).json.rows.find((x) => x.handle === s.handle);
    assert.equal(row.change.status, 'accepted'); assert.equal(row.change.syncedAt, null);
    assert.equal(await h.select.markSynced(s.aId, r.json.change.id, 'approver@example.test'), true);
    assert.equal(await h.select.syncFor(s.aId), null, 'done: not offered again');
    const d = decisionOf(await summaryOf(h), s.handle);
    assert.equal(d.change.syncedBy, 'approver@example.test'); assert.match(d.change.syncedAt, /^\d{4}-/);
    assert.equal(await h.select.markSynced(s.aId, 'f'.repeat(16), 'x'), false, 'unknown change');
    assert.equal(await h.select.syncFor('bad'), null);
    /* a declined request has nothing to send */
    const r2 = await raise(h, s.handle);
    await s.slotPost((await s.brandGet()).version, { key: s.a, id: r2.json.change.id, decision: 'decline' });
    assert.equal(await h.select.syncFor(s.aId), null);
  } finally { h.close(); }
});

test('SYNC route: the browser names only the application; the server fills in slot and from; success marks the request; no waiting request is a 409', async () => {
  const express2 = require('express');
  const apiMod = require('../server/website-api.js');
  const kp = crypto.generateKeyPairSync('ed25519');
  const ENV = { WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
    WEBSITE_APPROVAL_SIGNING_KEY: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), WEBSITE_SECTION_EMAILS: 'approver@example.test', ADMIN_EMAILS: 'approver@example.test', NODE_ENV: 'test' };
  const AID = 'ab0000000000000000000001';
  for (const waiting of [true, false]) {
    const calls = [], marked = [];
    const app2 = express2(); app2.use(express2.json());
    apiMod.mountWebsiteApi(app2, {
      requireStaff: (fn) => async (req, res) => { req.session = { email: 'approver@example.test' }; return fn(req, res); }, env: ENV,
      syncFor: async () => (waiting ? { slot: SLOT2, from: SLOT1, changeId: 'a'.repeat(16) } : null),
      onVisitSynced: async (...a) => { marked.push(a); },
      fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ ok: true, id: AID, changed: true, visit: SLOT2 }) }; }
    });
    const server = await new Promise((r) => { const s2 = app2.listen(0, '127.0.0.1', () => r(s2)); });
    try {
      const port = server.address().port;
      const post = (body) => fetch('http://127.0.0.1:' + port + '/api/website/person', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + port }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
      assert.equal((await post({ action: 'set-visit', applicationId: AID, slot: SLOT3, from: SLOT3 })).status, 400, 'the browser cannot name a time');
      const res = await post({ action: 'set-visit', applicationId: AID });
      if (waiting) {
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.deepEqual(calls[0], { action: 'set-visit', applicationId: AID, slot: SLOT2, from: SLOT1 });
        assert.deepEqual(marked[0], [AID, 'a'.repeat(16), 'approver@example.test']);
      } else { assert.equal(res.status, 409); assert.equal(calls.length, 0); }
    } finally { server.close(); }
  }
});

/* ================= round 3 ================= */
test('the brand\'s direct Save visit follows the same rules: 24 h to a year ahead, nothing after the visit', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    const save = async (slot) => h.put(s.token, '/schedule', { version: (await s.brandGet()).version, key: s.a, slot });
    assert.equal((await save('2026-12-09T12:00')).status, 400, 'past');
    assert.equal((await save('2026-12-10T10:00')).status, 400, 'less than 24 h ahead');
    assert.equal((await save('2028-06-01T10:00')).status, 400, 'more than a year ahead');
    assert.equal((await save(SLOT1)).status, 200);
    h.clock(60 * 24 * 3600 * 1000);
    assert.equal((await save('2027-03-01T10:00')).status, 400, 'the visit has passed: no change');
    assert.equal(s.sel().schedule[s.a], SLOT1);
  } finally { h.close(); }
});

test('the shortlist gets an entries.id index (once, best effort); the staff slot-change route is limited to 30 a minute per person', async () => {
  const h = await harness();
  try {
    const made = [];
    const col = h.m.client.db().collection('campaign_shortlist');
    col.createIndex = async (keys) => { made.push(JSON.stringify(keys)); };
    const s = await sentList(h);
    await h.select.visitFor(s.aId); await h.select.visitFor(s.aId);
    assert.deepEqual(made, ['{"entries.id":1}'], 'created once');
    await setSlot(h, s.handle, SLOT1, '');
    const url = '/api/campaign-dash/' + CAMP + '/slot-change';
    let last = 0;
    for (let i = 0; i < 32; i++) last = (await h.st(url, { method: 'POST', body: { handle: s.handle, type: 'withdraw', id: 'x' } })).status;
    assert.equal(last, 429);
  } finally { h.close(); }
});

/* ================= held time: a stored time is still shown to staff when it is not active ================= */
test('keyring slotOf: active while sent+accepted; HELD with a reason after reopen or when the choice is not accept; none when no time is stored', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal((await setSlot(h, s.handle, SLOT1, 'agreed')).status, 200);
    let ring = await h.select.keyring(CAMP);
    assert.equal(ring.slotOf(s.a).slot, SLOT1); assert.equal(ring.slotOf(s.a).held, undefined);
    assert.equal(ring.slotOf(s.b), null, 'a creator with no stored time gets nothing');
    /* the choice is not accept: held, not active */
    s.sel().choices[s.a] = 'optional';
    ring = await h.select.keyring(CAMP);
    assert.deepEqual([ring.slotOf(s.a).slot, ring.slotOf(s.a).held, ring.slotOf(s.a).heldState], ['', SLOT1, 'not_accepted']);
    s.sel().choices[s.a] = 'accept';
    /* the list is reopened: held with that reason */
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    ring = await h.select.keyring(CAMP);
    const o = ring.slotOf(s.a);
    assert.deepEqual([o.slot, o.held, o.heldState, o.by], ['', SLOT1, 'reopened', 'staff']);
    /* the team row carries the held time but never presents it as the set time */
    const { teamApplicantRow } = createRequire(import.meta.url)('../server/campaign-dash.js');
    const r = teamApplicantRow({ id: s.aId, instagram: s.handle }, ring, new Set());
    assert.deepEqual([r.slot, r.heldSlot, r.heldState], ['', SLOT1, 'reopened']);
    /* the brand's own page is unchanged: it never learns about a held flag */
    assert.ok(!json(await s.brandGet()).includes('heldState'));
  } finally { h.close(); }
});

test('team summary: held times appear (reopened / not accepted) with handle, time and reason code only; active ones stay in decisions', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal((await setSlot(h, s.handle, SLOT1, 'agreed')).status, 200);
    let sum = await summaryOf(h);
    assert.equal(sum.decisions.find((d) => d.handle === s.handle).slot, SLOT1); assert.deepEqual(sum.held, []);
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    sum = await summaryOf(h);
    assert.deepEqual(sum.held, [{ handle: s.handle, slot: SLOT1, heldState: 'reopened' }]);
    assert.deepEqual(sum.decisions, [], 'nothing active while reopened');
    assert.deepEqual(Object.keys(sum.held[0]).sort(), ['handle', 'heldState', 'slot']);
  } finally { h.close(); }
});

/* ================= inviteTarget (the approval email's booking invite, research/pm-next/284) ================= */
test('inviteTarget: nothing while the list is open or for a creator the brand did not accept; the campaign and handle once accepted and sent', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b] = list.applicants.map((x) => x.key);
    assert.equal(await h.select.inviteTarget(hex(1)), null, 'open list');
    await h.put(token, '', { version: 0, changes: [{ key: a, choice: 'accept' }, { key: b, choice: 'reject' }] });
    assert.equal(await h.select.inviteTarget(hex(1)), null, 'not sent yet');
    await h.put(token, '/send', { version: 1 });
    const salt = [...h.m.cols.client_links.docs.values()][0].keySalt;
    const idOf = (key) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map(hex).find((id) => SEL.applicantKey(salt, id) === key);
    const t = await h.select.inviteTarget(idOf(a));
    assert.ok(t && t.campaignId === CAMP && /^@/.test(t.handle), JSON.stringify(t));
    assert.equal(await h.select.inviteTarget(idOf(b)), null, 'rejected by the brand: no invite target');
    assert.equal(await h.select.inviteTarget('not-an-id'), null);
    assert.equal(await h.select.inviteTarget(hex(99)), null, 'on no list');
  } finally { h.close(); }
});
