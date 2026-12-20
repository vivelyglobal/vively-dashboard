/* "Send to brand": the dashboard's own list of applicants the brand may see. Real express routes,
   an in-memory database and a stand-in website; every handle and id is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CD = require('../server/campaign-dash.js');
const SEL = require('../server/campaign-select.js');

const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx0 = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx0);
const helpers = { statusOf: ctx0.api.partnerStatusOf, visitSlot: ctx0.api.partnerVisitSlot, contentUrl: ctx0.api.partnerContentUrl, safeUrl: ctx0.api.partnerSafeUrl };

const CAMP = 'cmp_send', WID = 'c1b2c3d4e5f60718293a4b5c';
const id = (n) => n.toString(16).padStart(24, '0');
const app = (n, status) => ({ id: id(n), status: status || 'pending', instagram: '@made_up_' + n, instagramFollowers: 100 * n, isTest: false, campaignRemoved: false });

function fakeDb() {
  const cols = {};
  const match = (d, f) => Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && '$exists' in v ? (d[k] !== undefined) === v.$exists : d[k] === v));
  const col = (name) => cols[name] || (cols[name] = {
    docs: [], n: 0,
    async findOne(f) { const d = this.docs.find((x) => match(x, f)); return d ? structuredClone(d) : null; },
    find(f) { const out = this.docs.filter((x) => match(x, f)).map((x) => structuredClone(x)); return { toArray: async () => out }; },
    async createIndex() {},
    async insertOne(doc) { const d = structuredClone(doc); if (d._id === undefined) d._id = name + (++this.n); if (this.docs.some((x) => x._id === d._id)) throw Object.assign(new Error('dup'), { code: 11000 }); this.docs.push(d); return {}; },
    async updateOne(f, u, o) {
      const d = this.docs.find((x) => match(x, f));
      if (d) { Object.assign(d, structuredClone(u.$set || {})); for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v; return { matchedCount: 1 }; }
      if (o && o.upsert) this.docs.push(Object.assign({ _id: f._id }, structuredClone(u.$set || {})));
      return { matchedCount: 0 };
    },
    async deleteOne(f) { const i = this.docs.findIndex((x) => match(x, f)); if (i >= 0) this.docs.splice(i, 1); return {}; }
  });
  return { cols, client: { db: () => ({ collection: col }) } };
}

async function harness({ headcount = 3, apps } = {}) {
  const m = fakeDb(), relay = [];
  const applications = apps || [app(1), app(2), app(3), app(4), app(5, 'rejected'), app(6, 'withdrawn')];
  const db = { campaigns: [{ id: CAMP, brand: 'Made Up Brand', name: 'Made Up Campaign', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: headcount, websiteCampaignId: WID }], creators: [], participants: [], socialContent: [] };
  const website = {
    read: async () => ({ ok: false, status: 400 }),
    people: async (req, raw) => { relay.push(raw); return { ok: true, data: { page: 1, totalPages: 1, items: structuredClone(applications) } }; }
  };
  const staff = (handler) => async (req, res) => {
    const u = req.headers['x-test-user'];
    if (!u) return res.status(401).json({ error: 'Sign in' });
    if (u !== 'staff') return res.status(403).json({ error: 'No' });
    req.session = { email: 'team member' };
    return handler(req, res);
  };
  const base = { getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', log: { error() {}, warn() {}, log() {} } };
  const cv = CV.createClientViews({ ...base, loadWorkspaceDoc: async () => ({ db, revision: 1 }), getWorkspaceRevision: async () => 1, requireStaff: staff,
    rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: ROOT + 'client.html' });
  const select = SEL.createCampaignSelect({ ...base, clientViews: cv, rateLimiter: () => () => true, clientIp: () => 'ip' });
  const dash = CD.createCampaignDash({ ...base, select, getWebsite: () => website, loadWorkspaceDoc: async () => ({ db, revision: 1 }),
    saveWorkspaceDoc: async () => ({ status: 200, json: { revision: 2 } }), requireStaff: staff, helpers, pageFile: ROOT + 'client.html' });
  const server = express();
  server.use(express.json());
  cv.mount(server); select.mountBrand(server); dash.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const url = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, body, user) => {
    const r = await fetch(url + path, { method: body === undefined ? 'GET' : 'POST', headers: Object.assign({ 'content-type': 'application/json' }, user ? { 'x-test-user': user } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const D = '/api/campaign-dash/' + CAMP;
  const load = () => call(D + '/applicants', undefined, 'staff');
  const send = (ns, sent) => call(D + '/shortlist', { applicationIds: ns.map(id), sent: sent !== false }, 'staff');
  const reopen = () => call(D + '/selection/reopen', {}, 'staff');
  const link = async () => (await call('/api/client-links', { campaignId: CAMP, open: true }, 'staff')).json.token;
  const brand = (token) => call('/api/client/' + token + '/selection');
  const write = (token, tail, body) => call('/api/client/' + token + '/selection' + tail, body);
  const handles = async (token) => (await brand(token)).json.applicants.map((a) => a.handle.replace('@made_up_', ''));
  const choose = async (token, choice, ns) => {
    const s = (await brand(token)).json;
    return write(token, '', { version: s.version, changes: s.applicants.filter((a) => ns.some((n) => a.handle === '@made_up_' + n)).map((a) => ({ key: a.key, choice })) });
  };
  const sendBrand = async (token) => write(token, '/send', { version: (await brand(token)).json.version });
  return { m, relay, applications, select, call, load, send, reopen, link, brand, write, handles, choose, sendBrand, D, close: () => listener.close() };
}

test('SEND TO BRAND: staff only, strict body, applicants loaded first; no website write and no further website read', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call(h.D + '/shortlist', { applicationIds: [id(1)], sent: true })).status, 401);
    assert.equal((await h.call(h.D + '/shortlist', { applicationIds: [id(1)], sent: true }, 'creator')).status, 403);
    for (const bad of [{}, { applicationIds: [], sent: true }, { applicationIds: ['x'], sent: true }, { applicationIds: [id(1)] }, { applicationIds: [id(1)], sent: true, status: 'approved' }]) {
      assert.equal((await h.call(h.D + '/shortlist', bad, 'staff')).status, 400, JSON.stringify(bad));
    }
    assert.equal((await h.send([1])).json.code, 'not_loaded');
    const loaded = await h.load();
    assert.deepEqual(loaded.json.rows.map((r) => [r.sent, r.canSend]), [[false, true], [false, true], [false, true], [false, true], [false, false], [false, false]]);
    const reads = h.relay.length;
    const r = await h.send([1, 2, 5, 6]);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.changed, r.json.skipped, r.json.sentIds], [2, 2, [id(1), id(2)]], 'rejected and withdrawn are not sent');
    assert.equal(h.relay.length, reads, 'sending asks the website nothing');
    assert.ok(h.relay.every((x) => x.action === 'applications'), 'the website was only ever read');
    const ev = h.m.cols.selection_events.docs;
    assert.deepEqual([ev.length, ev[0].action, ev[0].by, ev[0].applicationIds], [1, 'send_to_brand', 'team member', [id(1), id(2)]]);
  } finally { h.close(); }
});

test('BRAND LIST is exactly what was sent, at once, also when the link is made afterwards; Remove takes it off', async () => {
  const h = await harness();
  try {
    await h.load(); await h.send([1, 2]);
    const token = await h.link();
    assert.deepEqual(await h.handles(token), ['1', '2']);
    await h.send([3]);
    assert.deepEqual(await h.handles(token), ['1', '2', '3']);
    await h.send([2], false);
    assert.deepEqual(await h.handles(token), ['1', '3']);
    await h.send([1, 3], false);
    assert.deepEqual(await h.handles(token), [], 'an empty list stays empty: no fallback to every applicant');
    const team = await h.call(h.D, undefined, 'staff');
    assert.equal(team.json.selection.sentCount, 0);
  } finally { h.close(); }
});

test('a page open before the team changed the list is stale (409), so a brand never sends a list it did not see', async () => {
  const h = await harness();
  try {
    await h.load(); await h.send([1, 2]);
    const token = await h.link();
    await h.choose(token, 'accept', [1]);
    const old = (await h.brand(token)).json;
    await h.send([3]);
    assert.equal((await h.write(token, '/send', { version: old.version })).status, 409);
    assert.equal((await h.sendBrand(token)).status, 200);
  } finally { h.close(); }
});

test('AFTER THE BRAND SENT the team cannot send or remove until Reopen', async () => {
  const h = await harness();
  try {
    await h.load(); await h.send([1, 2]);
    const token = await h.link();
    await h.choose(token, 'accept', [1]); await h.sendBrand(token);
    for (const [ns, on] of [[[3], true], [[1], false]]) {
      const r = await h.send(ns, on);
      assert.equal(r.status, 409); assert.equal(r.json.code, 'brand_sent'); assert.match(r.json.error, /Reopen/);
    }
    await h.write(token, '/request-change', {});
    assert.equal((await h.send([3])).status, 409, 'a change request is not a reopen');
    assert.deepEqual(await h.handles(token), ['1', '2']);
    assert.equal((await h.reopen()).status, 200);
    assert.equal((await h.send([3])).status, 200);
    assert.deepEqual(await h.handles(token), ['1', '2', '3']);
  } finally { h.close(); }
});

test('APPROVED stays and shows as confirmed by Vively (brand decides separately); REJECTED and WITHDRAWN drop off, even after the brand sent', async () => {
  const h = await harness();
  try {
    await h.load(); await h.send([1, 2, 3, 4]);
    const token = await h.link();
    await h.choose(token, 'accept', [1, 2]); await h.sendBrand(token);
    /* decisions made from this dashboard arrive at once */
    await h.select.onDecision(id(1), 'approved');
    await h.select.onDecision(id(2), 'rejected');
    let list = (await h.brand(token)).json;
    assert.deepEqual(list.applicants.map((a) => [a.handle, a.vivelyConfirmed, a.choice]), [['@made_up_1', true, 'accept'], ['@made_up_3', false, 'none'], ['@made_up_4', false, 'none']]);
    assert.equal(list.state, 'sent');
    /* changes made elsewhere arrive when the team loads the applicants */
    h.applications[0].status = 'approved'; h.applications[1].status = 'rejected'; h.applications[2].status = 'withdrawn'; h.applications[3].status = 'approved';
    await h.load();
    list = (await h.brand(token)).json;
    assert.deepEqual(list.applicants.map((a) => [a.handle, a.vivelyConfirmed]), [['@made_up_1', true], ['@made_up_4', true]]);
    await h.reopen();
    list = (await h.brand(token)).json;
    const r = await h.write(token, '', { version: list.version, changes: [{ key: list.applicants[0].key, choice: 'reject' }] });
    assert.equal(r.status, 200);
    const after = (await h.brand(token)).json.applicants[0];
    assert.equal(after.choice, 'reject');
    assert.equal(after.vivelyConfirmed, true);
  } finally { h.close(); }
});

test('PLACES: send is refused when Confirmed is more than the places, with an English and a Korean message', async () => {
  const h = await harness({ headcount: 2 });
  try {
    await h.load(); await h.send([1, 2, 3]);
    const token = await h.link();
    await h.choose(token, 'accept', [1, 2, 3]);
    const r = await h.sendBrand(token);
    assert.equal(r.status, 400); assert.equal(r.json.code, 'over_headcount');
    assert.deepEqual([r.json.accept, r.json.headcount], [3, 2]);
    assert.match(r.json.error, /only 2 places/); assert.match(r.json.errorKo, /모집 인원\(2명\)/);
    assert.equal((await h.brand(token)).json.state, 'open');
    await h.choose(token, 'optional', [3]);
    assert.equal((await h.sendBrand(token)).status, 200);
  } finally { h.close(); }
});

test('PLACES: 0 or unknown means no limit', async () => {
  const h = await harness({ headcount: 0 });
  try {
    await h.load(); await h.send([1, 2, 3, 4]);
    const token = await h.link();
    await h.choose(token, 'accept', [1, 2, 3, 4]);
    assert.equal((await h.sendBrand(token)).status, 200);
  } finally { h.close(); }
});

test('a list made before this change is not shown while open, and stays readable if the brand had already sent it', async () => {
  const h = await harness();
  try {
    const token = await h.link();
    const linkDoc = h.m.cols.client_links.docs[0];
    h.m.client.db().collection('campaign_applicants').docs.push({ _id: linkDoc._id, items: [{ key: 'AAAAAAAAAAAAAAAA', handle: '@made_up_old' }] });
    assert.equal((await h.brand(token)).status, 404);
    h.m.client.db().collection('campaign_selections').docs.push({ _id: linkDoc._id, version: 3, state: 'sent', choices: { AAAAAAAAAAAAAAAA: 'accept' } });
    assert.deepEqual(await h.handles(token), ['old']);
  } finally { h.close(); }
});
