import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

/* One brand link, several campaigns: a tab per campaign, LOCKED until the team opens it (enforced on the
   server, so locked data is never sent), who can be on a link, and "Copy link" at any time through a token
   that is re-derived, never stored. Fake Mongo, no network, made-up data with a sentinel in every personal field. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const SEL = require('../server/campaign-select.js');

const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx0 = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx0);
const helpers = { statusOf: ctx0.api.partnerStatusOf, visitSlot: ctx0.api.partnerVisitSlot, contentUrl: ctx0.api.partnerContentUrl, safeUrl: ctx0.api.partnerSafeUrl };

const dupErr = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
class Col {
  constructor(name, log) { this.name = name; this.docs = new Map(); this.log = log; this.n = 0; this.failInsert = false; }
  _m(d, f) { return Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && '$exists' in v) ? ((d[k] !== undefined) === v.$exists) : d[k] === v); }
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

const SENT = [];
const S = (label) => { const v = 'SENT_' + label + '_' + crypto.randomBytes(3).toString('hex'); SENT.push(v); return v; };
const A = 'cmp_a', B = 'cmp_b', C = 'cmp_c';
function workspace() {
  SENT.length = 0;
  const mk = (id, name, handle, i) => ({ camp: { id, brand: S('brand' + id), name, kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 4 + i, brief: S('brief' + id) },
    cr: { id: 'cr' + id, handle, followers: 5000 + i, nationality: 'Korea', name: S('name' + id), email: S('mail' + id) + '@example.test', contact: S('phone' + id) },
    p: { id: 'p' + id, campaignId: id, creatorId: 'cr' + id, stage: 'confirmed', importedStatus: 'Confirmed', confirmedVisitAt: '2026-12-0' + (i + 3) + ' 14:00', headcount: '2', fullName: S('full' + id) } });
  const all = [mk(A, 'Cafe Alpha', '@sample_alpha', 0), mk(B, 'Shop Beta', '@sample_beta', 1), mk(C, 'Bar Gamma', '@sample_gamma', 2)];
  return { campaigns: all.map((x) => x.camp), creators: all.map((x) => x.cr), participants: all.map((x) => x.p), socialContent: [] };
}
const quiet = { error() {}, warn() {}, log() {} };
const KEY = crypto.randomBytes(32);
const leaked = (x) => { const t = typeof x === 'string' ? x : JSON.stringify(x); return SENT.filter((s) => t.includes(s)); };

async function harness(opts) {
  opts = opts || {};
  const m = fakeMongo();
  let clock = Date.parse('2026-12-09T02:00:00Z'), revision = 5, key = opts.key === undefined ? KEY : opts.key;
  const db = workspace();
  let select = null;
  const staff = (handler) => async (req, res) => {
    const u = req.headers['x-test-user'];
    if (!u) return res.status(401).json({ error: 'Sign in' });
    if (u !== 'staff') return res.status(403).json({ error: 'No' });
    req.session = { email: 'staff-person@example.test' };
    return handler(req, res);
  };
  const cv = CV.createClientViews({
    getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: async () => ({ db, revision, savedAt: '2026-12-09T01:00:00Z' }), getWorkspaceRevision: async () => revision,
    requireStaff: staff, rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: ROOT + 'client.html', now: () => clock, log: quiet,
    onLinkGone: (id) => (select ? select.onLinkGone(id) : Promise.resolve()), linkKey: () => key
  });
  select = SEL.createCampaignSelect({ getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews: cv, rateLimiter: () => () => true, clientIp: () => 'ip', now: () => clock, log: quiet });
  const app = express(); app.use(express.json()); cv.mount(app); select.mountBrand(app);
  const listener = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, o) => {
    o = o || {};
    const r = await fetch(base + path, { method: o.method || 'GET', headers: Object.assign({ 'content-type': 'application/json' }, o.user ? { 'x-test-user': o.user } : {}), body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* page */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const st = (path, o) => call(path, Object.assign({ user: 'staff' }, o));
  const create = async (cid, extra) => (await st('/api/client-links', { method: 'POST', body: Object.assign({ campaignId: cid || A }, extra || {}) }));
  const brand = (token, tab) => call('/api/client/' + token + (tab ? '?tab=' + encodeURIComponent(tab) : ''));
  const open = (linkId, cid, on) => st('/api/client-links/' + linkId + '/open', { method: 'POST', body: { campaignId: cid, open: on } });
  const add = (linkId, cid, extra) => st('/api/client-links/' + linkId + '/campaigns', { method: 'POST', body: Object.assign({ campaignId: cid }, extra || {}) });
  const tabOf = (linkId, cid) => [...m.cols.client_links.docs.get(linkId).campaigns].find((x) => x.campaignId === cid).tab;
  return { m, cv, select, call, st, create, brand, open, add, tabOf, db, setKey: (k) => { key = k; }, tick: (ms) => { clock += ms; }, close: () => listener.close() };
}

/* ================= pure ================= */
test('DERIVE (pure): the same link and seed give the same token; a different key, link or seed gives another; nothing without a good key', () => {
  const t = CV.deriveToken(KEY, 'lnk_abc123456', 'seed1');
  assert.equal(t, CV.deriveToken(KEY, 'lnk_abc123456', 'seed1'));
  assert.match(t, CV.TOKEN_RE); assert.equal(t.length, 32);
  for (const other of [CV.deriveToken(crypto.randomBytes(32), 'lnk_abc123456', 'seed1'), CV.deriveToken(KEY, 'lnk_abc123457', 'seed1'), CV.deriveToken(KEY, 'lnk_abc123456', 'seed2')]) assert.notEqual(other, t);
  for (const bad of [null, undefined, Buffer.alloc(16), 'a'.repeat(32), Buffer.alloc(0)]) assert.equal(CV.deriveToken(bad, 'lnk_abc123456', 'seed1'), '');
  assert.equal(CV.deriveToken(KEY, '', 'seed1'), ''); assert.equal(CV.deriveToken(KEY, 'lnk_abc123456', ''), '');
});

/* ================= lock ================= */
test('LOCK: a new campaign is locked; the brand gets its tab name and nothing else; no copy of the data exists', async () => {
  const h = await harness();
  try {
    const c = (await h.create()).json;
    assert.ok(c.token);
    const r = await h.brand(c.token);
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json).sort(), ['locked', 'ok', 'tab', 'tabs']);
    assert.equal(r.json.locked, true);
    assert.deepEqual(r.json.tabs.map((t) => [t.name, t.open]), [['Cafe Alpha', false]]);
    r.json.tabs.forEach((t) => assert.deepEqual(Object.keys(t).sort(), [...CV.CLIENT_TAB_ITEM_FIELDS].sort()));
    assert.deepEqual(leaked(r.text), [], 'no sentinel');
    for (const w of ['@sample_alpha', 'headcount', 'rows', 'counts', 'regions', 'cmp_a']) assert.ok(!r.text.includes(w), 'locked answer carried ' + w);
    assert.equal(h.m.cols.client_views.docs.size, 0, 'a locked campaign has no stored copy at all');
    /* its selection routes refuse too */
    assert.equal((await h.call('/api/client/' + c.token + '/selection')).status, 423);
    const w = await h.call('/api/client/' + c.token + '/selection', { method: 'POST', body: { version: 0, changes: [{ key: 'AAAAAAAAAAAAAAAA', choice: 'accept' }] } });
    assert.equal(w.status, 423); assert.deepEqual(Object.keys(w.json).sort(), ['error', 'locked']);
  } finally { h.close(); }
});

test('LOCK: open and lock are staff only, strict, recorded BEFORE the change, and take effect at once; a stale copy left behind is still never served', async () => {
  const h = await harness();
  try {
    const c = (await h.create()).json, id = c.link.id;
    assert.equal((await h.call('/api/client-links/' + id + '/open', { method: 'POST', body: { campaignId: A, open: true } })).status, 401);
    assert.equal((await h.call('/api/client-links/' + id + '/open', { method: 'POST', body: { campaignId: A, open: true }, user: 'other' })).status, 403);
    for (const bad of [{}, { campaignId: A }, { campaignId: A, open: 'yes' }, { campaignId: A, open: true, extra: 1 }, { campaignId: 'x y', open: true }, { campaignId: 5, open: true }]) {
      assert.equal((await h.st('/api/client-links/' + id + '/open', { method: 'POST', body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await h.open(id, 'cmp_nope', true)).status, 404, 'not on this link');
    h.m.log.length = 0;
    const o = await h.open(id, A, true);
    assert.equal(o.status, 200, o.text); assert.equal(o.json.open, true);
    assert.ok(h.m.log.indexOf('client_link_events.insert') < h.m.log.indexOf('client_links.update'), 'recorded first: ' + h.m.log.join(','));
    const ev = [...h.m.cols.client_link_events.docs.values()].filter((e) => e.action === 'open');
    assert.equal(ev.length, 1); assert.deepEqual([ev[0].by, ev[0].campaignId, ev[0].linkId], ['staff-person@example.test', A, id]);
    const r = await h.brand(c.token);
    assert.equal(r.json.locked, undefined); assert.equal(r.json.campaign.name, 'Cafe Alpha'); assert.deepEqual(r.json.rows.map((x) => x.handle), ['@sample_alpha']);
    assert.deepEqual(leaked(r.text), []);
    assert.equal((await h.open(id, A, true)).json.unchanged, true, 'opening an open campaign changes nothing');
    /* lock again: gone at once */
    const stale = structuredClone(h.m.cols.client_views.docs.get(id));
    assert.equal((await h.open(id, A, false)).status, 200);
    assert.equal(h.m.cols.client_views.docs.size, 0, 'the copy is deleted');
    assert.equal((await h.brand(c.token)).json.locked, true);
    /* a stale copy that somehow came back is NOT served: the check is on the link row */
    h.m.cols.client_views.docs.set(id, stale);
    const again = await h.brand(c.token);
    assert.equal(again.json.locked, true); assert.ok(!again.text.includes('@sample_alpha'));
    /* and a save-time rebuild does not rebuild a locked campaign, and removes the stray copy */
    await h.cv.afterSave(h.db, 6, 'x');
    assert.equal(h.m.cols.client_views.docs.size, 0);
    /* no record, no change */
    h.m.cols.client_link_events.failInsert = true;
    assert.equal((await h.open(id, A, true)).status, 502);
    h.m.cols.client_link_events.failInsert = false;
    assert.equal((await h.brand(c.token)).json.locked, true, 'a failed record left it locked');
  } finally { h.close(); }
});

test('LOCK: an existing link made before tabs existed still works as one open tab; locking it works; so does opening it again', async () => {
  const h = await harness();
  try {
    const token = 'legacyToken1234567890abcdef';
    const view = CV.buildClientView(h.db, A, helpers); view.campaignId = A;
    h.m.cols.client_links = h.m.cols.client_links || new Col('client_links', h.m.log);
    h.m.cols.client_links.docs.set('lnk_legacy001', { _id: 'lnk_legacy001', tokenHash: CV.sha256Hex(token), campaignId: A, createdAt: '2026-11-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z', revokedAt: null, lastOpenedAt: null });
    h.m.cols.client_views = h.m.cols.client_views || new Col('client_views', h.m.log);
    h.m.cols.client_views.docs.set('lnk_legacy001', { _id: 'lnk_legacy001', campaignId: A, builtRevision: 1, builtAt: '2026-12-01T00:00:00Z', payload: { campaign: view.campaign, counts: view.counts, rows: view.rows, regions: view.regions } });
    const r = await h.brand(token);
    assert.equal(r.status, 200); assert.equal(r.json.locked, undefined);
    assert.deepEqual(r.json.tabs, [{ tab: 'main', name: 'Cafe Alpha', open: true }]);
    assert.equal(r.json.tab, 'main'); assert.deepEqual(r.json.rows.map((x) => x.handle), ['@sample_alpha']);
    assert.equal((await h.brand(token, 'main')).status, 200);
    assert.equal((await h.brand(token, 'other1')).status, 404);
    const l = await h.st('/api/client-links');
    assert.deepEqual(l.json.links[0].campaigns.map((m) => [m.campaignId, m.open, m.primary]), [[A, true, true]]); assert.equal(l.json.links[0].copyable, false);
    assert.equal((await h.open('lnk_legacy001', A, false)).status, 200);
    assert.equal((await h.brand(token)).json.locked, true);
    assert.equal((await h.open('lnk_legacy001', A, true)).status, 200);
    assert.equal((await h.brand(token)).json.rows.length, 1);
    assert.equal((await h.brand(token, 'main')).json.tab, 'main', 'the tab id stays the same, so bookmarks keep working');
  } finally { h.close(); }
});

/* ================= several campaigns on one link ================= */
test('TABS: add campaigns to a link (locked), open them one by one; each tab shows its own campaign only; an unknown or malformed tab is the neutral 404', async () => {
  const h = await harness();
  try {
    const c = (await h.create(A, { open: true })).json, id = c.link.id;
    const a = await h.add(id, B); assert.equal(a.status, 200, a.text); assert.equal(a.json.open, false);
    assert.equal((await h.add(id, B)).json.unchanged, true);
    assert.equal((await h.add(id, 'cmp_nope')).status, 404);
    const r0 = await h.brand(c.token);
    assert.deepEqual(r0.json.tabs.map((t) => [t.name, t.open]), [['Cafe Alpha', true], ['Shop Beta', false]]);
    assert.equal(r0.json.campaign.name, 'Cafe Alpha');
    const tb = h.tabOf(id, B);
    const rb = await h.brand(c.token, tb);
    assert.deepEqual(Object.keys(rb.json).sort(), ['locked', 'ok', 'tab', 'tabs']);
    assert.ok(!rb.text.includes('@sample_beta') && !rb.text.includes('Beta" ,'), 'a locked tab sends no data');
    assert.equal((await h.open(id, B, true)).status, 200);
    const rb2 = await h.brand(c.token, tb);
    assert.equal(rb2.json.campaign.name, 'Shop Beta'); assert.deepEqual(rb2.json.rows.map((x) => x.handle), ['@sample_beta']); assert.equal(rb2.json.campaign.headcount, 5);
    assert.deepEqual((await h.brand(c.token)).json.rows.map((x) => x.handle), ['@sample_alpha'], 'the first tab still shows only its own campaign');
    assert.deepEqual(leaked(rb2.text), []);
    for (const bad of ['nope', 'a', 'x'.repeat(40), '../x', 'a b c d']) assert.equal((await h.brand(c.token, bad)).status, 404, bad);
    assert.equal((await h.call('/api/client/' + c.token + '?tab=aaaa&tab=bbbb')).status, 404, 'two tab values');
    /* locking one campaign does not touch the other */
    await h.open(id, B, false);
    assert.equal((await h.brand(c.token, tb)).json.locked, true); assert.equal((await h.brand(c.token)).json.locked, undefined);
    /* a save rebuilds only the open ones */
    await h.cv.afterSave(h.db, 7, 'x');
    assert.deepEqual([...h.m.cols.client_views.docs.keys()], [id], 'only the open campaign has a stored copy');
    await h.open(id, B, true);
    assert.deepEqual([...h.m.cols.client_views.docs.keys()].sort(), [id, id + ':' + B].sort());
  } finally { h.close(); }
});

test('TABS: a campaign is on at most one link; the first campaign cannot be taken off; taking one off removes its tab, its copy and its list', async () => {
  const h = await harness();
  try {
    const one = (await h.create(A, { open: true })).json, two = (await h.create(C, { open: true })).json;
    assert.equal((await h.add(one.link.id, C)).status, 409, 'C is the first campaign of another link');
    assert.equal((await h.create(C)).status, 409, 'and cannot get a second link of its own');
    assert.equal((await h.add(one.link.id, B)).status, 200);
    assert.equal((await h.add(two.link.id, B)).status, 409, 'B is already on a link');
    assert.equal((await h.create(B)).status, 409, 'a campaign on a link cannot also start another');
    assert.equal((await h.add(one.link.id, A, { remove: true })).status, 400, 'the first campaign stays');
    for (const bad of [{ campaignId: B, remove: 'yes' }, { campaignId: B, extra: 1 }, {}]) assert.equal((await h.st('/api/client-links/' + one.link.id + '/campaigns', { method: 'POST', body: bad })).status, 400);
    await h.open(one.link.id, B, true);
    h.m.cols.campaign_applicants = h.m.cols.campaign_applicants || new Col('campaign_applicants', h.m.log);
    h.m.cols.campaign_applicants.docs.set(one.link.id + ':' + B, { _id: one.link.id + ':' + B, items: [] });
    assert.equal((await h.add(one.link.id, B, { remove: true })).status, 200);
    assert.deepEqual((await h.brand(one.token)).json.tabs.map((t) => t.name), ['Cafe Alpha']);
    assert.ok(!h.m.cols.client_views.docs.has(one.link.id + ':' + B)); assert.equal(h.m.cols.campaign_applicants.docs.size, 0);
    assert.equal((await h.add(one.link.id, B, { remove: true })).status, 404, 'not on the link any more');
    assert.equal((await h.add(two.link.id, B)).status, 200, 'it is free to join another');
    assert.equal((await h.call('/api/client-links/' + one.link.id + '/campaigns', { method: 'POST', body: { campaignId: B } })).status, 401);
  } finally { h.close(); }
});

test('TABS: revoking a link takes every campaign off line; the staff list says which campaigns it covers and whether each is open', async () => {
  const h = await harness();
  try {
    const c = (await h.create(A, { open: true })).json, id = c.link.id;
    await h.add(id, B); await h.open(id, B, true);
    const l = (await h.st('/api/client-links')).json.links[0];
    assert.deepEqual(l.campaigns.map((m) => [m.campaignId, m.name, m.open, m.primary]), [[A, 'Cafe Alpha', true, true], [B, 'Shop Beta', true, false]]);
    assert.ok(!JSON.stringify(l).includes('tokenSeed') && !JSON.stringify(l).includes(c.token) && !JSON.stringify(l).includes('keySalt'));
    assert.equal((await h.st('/api/client-links/' + id + '/revoke', { method: 'POST', body: {} })).status, 200);
    assert.equal(h.m.cols.client_views.docs.size, 0);
    assert.equal((await h.brand(c.token)).status, 404); assert.equal((await h.brand(c.token, h.tabOf(id, B))).status, 404);
  } finally { h.close(); }
});

/* ================= copy at any time ================= */
test('COPY: a link made now can be copied again at any time; the token is re-derived, equals the one shown at creation, and is never stored', async () => {
  const h = await harness();
  try {
    const c = (await h.create(A, { open: true })).json, id = c.link.id;
    assert.equal(c.copyable, true);
    assert.equal(c.path, '/c/' + c.token);
    const stored = JSON.stringify([...h.m.cols.client_links.docs.values()]);
    assert.ok(!stored.includes(c.token), 'the raw token is not in the database');
    assert.equal(h.m.cols.client_links.docs.get(id).tokenHash, CV.sha256Hex(c.token));
    assert.equal((await h.call('/api/client-links/' + id + '/copy', { method: 'POST', body: {} })).status, 401);
    assert.equal((await h.call('/api/client-links/' + id + '/copy', { method: 'POST', body: {}, user: 'other' })).status, 403);
    h.m.log.length = 0;
    const r = await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.token, c.token); assert.equal(r.json.path, '/c/' + c.token);
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.ok(h.m.log.includes('client_link_events.insert'), 'the copy left a record');
    const ev = [...h.m.cols.client_link_events.docs.values()].filter((e) => e.action === 'copy');
    assert.equal(ev.length, 1); assert.equal(ev[0].by, 'staff-person@example.test'); assert.ok(!JSON.stringify(ev).includes(c.token), 'the record never holds the link');
    assert.equal((await h.brand(r.json.token)).status, 200, 'the copied link opens the page');
    /* the same answer every time */
    assert.equal((await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} })).json.token, c.token);
    /* no record, no link */
    h.m.cols.client_link_events.failInsert = true;
    const f = await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} });
    assert.equal(f.status, 502); assert.ok(!f.text.includes(c.token));
    h.m.cols.client_link_events.failInsert = false;
    assert.equal((await h.st('/api/client-links/lnk_nothere1/copy', { method: 'POST', body: {} })).status, 404);
  } finally { h.close(); }
});

test('COPY: Regenerate makes a new token (the old one stops, Copy follows the new one); a link that cannot be re-derived says so plainly', async () => {
  const h = await harness();
  try {
    const c = (await h.create(A, { open: true })).json, id = c.link.id;
    const g = (await h.st('/api/client-links/' + id + '/regenerate', { method: 'POST', body: {} })).json;
    assert.notEqual(g.token, c.token); assert.equal(g.copyable, true);
    assert.equal((await h.brand(c.token)).status, 404, 'the old link stops');
    assert.equal((await h.brand(g.token)).status, 200);
    assert.equal((await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} })).json.token, g.token);
    /* the server key changed: the stored hash no longer matches what would be derived */
    h.setKey(crypto.randomBytes(32));
    const k = await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} });
    assert.equal(k.status, 409); assert.equal(k.json.code, 'regenerate'); assert.ok(!k.text.includes(g.token));
    /* no key at all */
    h.setKey(null);
    const n = await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} });
    assert.equal(n.status, 409); assert.equal(n.json.code, 'no_key');
    h.setKey(KEY);
    /* revoked */
    await h.st('/api/client-links/' + id + '/revoke', { method: 'POST', body: {} });
    const rv = await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} });
    assert.equal(rv.status, 409); assert.equal(rv.json.code, 'inactive');
    /* Regenerate brings it back, and Copy works again */
    const back = (await h.st('/api/client-links/' + id + '/regenerate', { method: 'POST', body: {} })).json;
    assert.equal((await h.st('/api/client-links/' + id + '/copy', { method: 'POST', body: {} })).json.token, back.token);
  } finally { h.close(); }
});

test('COPY: with no key the link is random as before and not copyable; an older stored link (no seed) says "regenerate once"; its old token keeps working', async () => {
  const h = await harness({ key: null });
  try {
    const c = (await h.create(A, { open: true })).json;
    assert.equal(c.copyable, false); assert.match(c.token, CV.TOKEN_RE);
    assert.equal((await h.brand(c.token)).status, 200);
    assert.equal(h.m.cols.client_links.docs.get(c.link.id).tokenSeed, null);
    h.setKey(KEY);
    const r = await h.st('/api/client-links/' + c.link.id + '/copy', { method: 'POST', body: {} });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'regenerate');
    assert.equal((await h.brand(c.token)).status, 200, 'the old link is untouched');
    const g = (await h.st('/api/client-links/' + c.link.id + '/regenerate', { method: 'POST', body: {} })).json;
    assert.equal(g.copyable, true);
    assert.equal((await h.st('/api/client-links/' + c.link.id + '/copy', { method: 'POST', body: {} })).json.token, g.token);
  } finally { h.close(); }
});

test('FILES: server.js hands the link key from the existing two-step key and adds no new setting; the key never appears in a response or a log line', () => {
  const t = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(t, /linkKey: \(\) => \(twoFactorConfig && twoFactorConfig\.key\) \|\| null/);
  const cvSrc = fs.readFileSync(ROOT + 'server/client-views.js', 'utf8');
  assert.doesNotMatch(cvSrc, /process\.env/, 'client-views reads no setting itself');
  assert.doesNotMatch(cvSrc, /console\.(log|error)\([^)]*(key|seed|token)\b/i, 'no log line prints a key, seed or token');
  assert.doesNotMatch(cvSrc, /res\.(json|send)\([^)]*(tokenSeed|keySalt)/);
});
