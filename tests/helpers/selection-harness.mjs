
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './client-page.mjs';
/* Shared fake-Mongo harness for the brand-selection tests (copied from approval-slots.test.mjs). No network; every person, handle and id is made up. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../../server/client-views.js');
const CD = require('../../server/campaign-dash.js');
const SEL = require('../../server/campaign-select.js');
const rateLimiter = require('../../server/booking-routes.js').rateLimiter;

const src = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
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
export const CAMP = 'cmp_sel', CAMP2 = 'cmp_two';
export const WID = 'a1b2c3d4e5f60718293a4b5c', WID2 = 'b1b2c3d4e5f60718293a4b5d';
export const hex = (n) => n.toString(16).padStart(24, '0');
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

export async function harness(opts) {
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
    helpers, pageFile: ROOT + 'client.html', now: () => clock, log: quietLog, showNationality: opts.showNationality,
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
    getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews: cv, showNationality: opts.showNationality,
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
  const spBulk = express.json({ limit: '28kb' });
  server.use('/api/client/:token/selection/bulk', (req, res, next) => spBulk(req, res, (err) => { if (!err) return next(); res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: 'x' }); }));
  const sp = express.json({ limit: '4kb' });
  server.use('/api/client/:token/selection', (req, res, next) => sp(req, res, (err) => { if (!err) return next(); res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: 'x' }); }));
  server.use(express.json({ limit: '10mb' }));
  cv.mount(server); select.mountBrand(server); dash.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(opts.port || 0, '127.0.0.1', () => r(s)); });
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
export const json = (x) => JSON.stringify(x);
const leaked = (x) => { const t = typeof x === 'string' ? x : json(x); return SENT.filter((s) => t.includes(s)); };
const NO_PERSONAL = ['fullName', 'name', 'email', 'phone', 'contact', 'kakao', 'kakaoId', 'gender', 'nationality', 'address', 'residence', 'tiktok', 'youtube', 'id', 'applicationId', 'appliedAt', 'submitted'];


/* ================= helpers for these tests ================= */
export const SLOT1 = '2027-01-05T13:30', SLOT2 = '2027-01-06T10:00', SLOT3 = '2027-01-07T16:00';
/* a ready brand that accepted its first two creators and sent the list; returns what the tests need */
export async function sentList(h) {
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
export const setSlot = (h, handle, slot, reason, extra) => h.st('/api/campaign-dash/' + CAMP + '/visit-schedule', { method: 'POST', body: Object.assign({ handle, slot, reason }, extra || {}) });
