/* Sheet sync phase 2 (server pieces): the header-rows route for the column picker, the optional end and people columns, and the visit-hours warning.
   Same harness as sheet-sync-routes.test.mjs. Phase 1 text follows: the routes, end to end, with the REAL campaign-select adminSchedule on a fake Mongo (seeded with a sent brand
   list) and a stand-in Google. No network. Every person, handle and id is made up (the repo is public); personal fields carry
   sentinels so a leak into an audit row, run record or stored setting is a failed assertion. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const SS = require('../server/sheet-sync.js');
const SEL = require('../server/campaign-select.js');
const rateLimiter = require('../server/booking-routes.js').rateLimiter;

const dupErr = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
class Col {
  constructor(name) { this.name = name; this.docs = new Map(); this.n = 0; this.indexes = []; }
  _m(d, f) { return Object.entries(f).every(([k, v]) => ((v && typeof v === 'object' && '$exists' in v) ? ((d[k] !== undefined) === v.$exists) : d[k] === v)); }
  async findOne(f) { for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d)); return { toArray: async () => out }; }
  async createIndex(k, o) { this.indexes.push({ k, o }); }
  async insertOne(doc) {
    const d = structuredClone(doc); if (d._id === undefined) d._id = this.name + '_' + (++this.n);
    if (this.docs.has(d._id)) throw dupErr();
    this.docs.set(d._id, d); return {};
  }
  async updateOne(f, u, o) {
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const next = Object.assign({}, d, structuredClone(u.$set || {}));
      for (const [k, v] of Object.entries(u.$inc || {})) next[k] = (next[k] || 0) + v;
      this.docs.set(id, next); return { matchedCount: 1 };
    }
    if (o && o.upsert) { this.docs.set(f._id, Object.assign({ _id: f._id }, structuredClone(u.$set || {}))); return { matchedCount: 0, upsertedCount: 1 }; }
    return { matchedCount: 0 };
  }
  async deleteOne(f) { for (const [id, d] of this.docs) if (this._m(d, f)) { this.docs.delete(id); return { deletedCount: 1 }; } return { deletedCount: 0 }; }
}

const SECRET = 'test-only-signing-secret-0123456789';
const FAKE_ID = '1FAKEfakeFAKEfakeFAKEfakeFAKEfake0001';
const LINK = 'https://docs.google.com/spreadsheets/d/' + FAKE_ID + '/edit#gid=123456';
const CAMP = 'cmp_a', LINKID = 'lnk1', SALT = 'salt-for-tests';
const NOW0 = Date.parse('2026-12-26T03:00:00Z');   /* 12:00 in Korea */
const SENT = [];
const S = (label) => { const v = 'SENT_' + label + '_' + crypto.randomBytes(3).toString('hex'); SENT.push(v); return v; };
const keyOf = (id) => SEL.applicantKey(SALT, id);

/* creators: id, handle, accepted?, stored slot, meta */
const PEOPLE = [
  { id: 'app1', handle: '@sample_one', accept: true },
  { id: 'app2', handle: '@sample_two', accept: true, slot: '2027-01-05T10:00', meta: { by: 'staff', state: 'awaiting_brand', at: 'x', actor: 'a' } },
  { id: 'app3', handle: '@sample_three', accept: true, slot: '2027-01-06T10:00', meta: { by: 'staff', state: 'brand_accepted', at: 'x', actor: 'a', answeredAt: 'y' } },
  { id: 'app4', handle: '@sample_four', accept: false }
];

async function harness(o) {
  o = o || {};
  SENT.length = 0;
  const cols = {};
  const col = (n) => (cols[n] = cols[n] || new Col(n));
  const mongo = { db: () => ({ collection: col }) };
  let clock = NOW0;
  const names = new Map(PEOPLE.map((p) => [p.handle.slice(1), S('name_' + p.id)]));
  col('client_links').docs.set(LINKID, { _id: LINKID, campaignId: CAMP, expiresAt: '2030-01-01T00:00:00Z', tokenSeed: 'x' });
  col('campaign_shortlist').docs.set(CAMP, { _id: CAMP, updatedAt: '2026-12-01T00:00:00Z', entries: PEOPLE.map((p) => ({ id: p.id, item: { handle: p.handle } })) });
  const choices = {}, schedule = {}, scheduleMeta = {};
  for (const p of PEOPLE) { if (p.accept) choices[keyOf(p.id)] = 'accept'; if (p.slot) { schedule[keyOf(p.id)] = p.slot; scheduleMeta[keyOf(p.id)] = p.meta; } }
  col('campaign_selections').docs.set(LINKID, { _id: LINKID, linkId: LINKID, campaignId: CAMP, version: 1, state: o.state || 'sent', keySalt: SALT, choices, schedule, scheduleMeta });
  const quiet = { error() {}, warn() {}, log() {} };
  const select = SEL.createCampaignSelect({
    getMongoClient: async () => mongo, MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews: { collections: async () => ({ links: col('client_links'), views: col('client_views') }) },
    rateLimiter: () => () => true, clientIp: () => 'ip', now: () => clock, log: quiet
  });
  const sheet = { text: 'Name,IG,Date,Time,Phone\nx,@sample_one,2027-02-01,14:00,' + S('phone') + '\n', fail: null, calls: [] };
  const fetchImpl = async (url) => {
    sheet.calls.push(String(url));
    if (sheet.fail) return new Response('', { status: sheet.fail });
    return new Response(sheet.text, { status: 200, headers: { 'content-type': 'text/csv' } });
  };
  const staff = (handler) => async (req, res) => {
    const u = req.headers['x-test-user'];
    if (!u) return res.status(401).json({ error: 'Sign in' });
    if (u.indexOf('staff') !== 0) return res.status(403).json({ error: 'No' });
    req.session = { email: u + '@example.test' };
    return handler(req, res);
  };
  const ss = SS.createSheetSync({
    requireStaff: staff, MONGODB_URI: 'fake://', now: () => clock, log: quiet, fetchImpl,
    collections: async () => ({ settings: col('sheet_sync_settings'), runs: col('sheet_sync_runs'), events: col('selection_events') }),
    secret: () => (o.noSecret ? null : SECRET),
    roster: async (id) => SS.rosterFromSummary(await select.summary(id), (h) => names.get(h) || ''),
    schedule: (...a) => select.adminSchedule(...a),
    campaignExists: async (id) => id === CAMP,
    visitWindow: o.visitWindow, visitDetails: o.visitDetails,
    rateLimiter: o.realLimiter ? rateLimiter : () => () => true
  });
  const server = express();
  server.use('/api/campaign-dash/:id/sheet-sync', SS.bodyParser(express));
  server.use(express.json({ limit: '10mb' }));
  ss.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const call = async (method, path, body, opt) => {
    opt = opt || {};
    const headers = { 'content-type': 'application/json' };
    if (opt.user !== null) headers['x-test-user'] = opt.user || 'staff';
    if (!opt.noOrigin) headers.origin = opt.origin || base;
    const r = await fetch(base + '/api/campaign-dash/' + (opt.camp || CAMP) + '/sheet-sync/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const connect = async (mapping) => call('PUT', 'settings', { link: LINK, tabName: 'Visits', mapping: mapping || { headerRow: 1, name: { header: 'Name', index: 0 }, handle: { header: 'IG', index: 1 }, date: { header: 'Date', index: 2 }, time: { header: 'Time', index: 3 } } });
  const sel = () => col('campaign_selections').docs.get(LINKID);
  return { cols, col, sheet, call, connect, sel, select, names, clock: (ms) => { clock += ms; }, setClock: (v) => { clock = v; }, close: () => listener.close(), base };
}
const leaked = (x) => { const t = typeof x === 'string' ? x : JSON.stringify(x); return SENT.filter((s) => t.includes(s)); };
const slotOf = (h, id) => h.sel().schedule[keyOf(id)];


const rowsOf = (n) => Array.from({ length: n }, (_, i) => 'x,@sample_one,2027-02-01,14:00,' + S('phone') + '_' + i).join('\n');
const PROPOSAL = { closed: { has: 'no', rules: [], dates: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] } },
  hours: { mode: 'all', stepMin: 30, groups: { a: { start: '10:00', last: '17:00', breaks: [{ start: '12:00', end: '13:00' }] } } }, visitMin: 60 };

test('header-rows: the first 12 rows as plain text, nothing stored, the id never shown, no-store', async () => {
  const h = await harness();
  try {
    h.sheet.text = 'Name,IG,Date,Time\n' + rowsOf(30).split('\n').map((l) => l.replace(/,[^,]*$/, '')).join('\n') + '\n';
    const r = await h.call('POST', 'header-rows', { link: LINK });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.rows.length, 12);
    assert.equal(r.json.shown, 12); assert.equal(r.json.total, 31);
    assert.deepEqual(r.json.rows[0], ['Name', 'IG', 'Date', 'Time']);
    assert.equal(r.json.tail, FAKE_ID.slice(-4));
    assert.ok(!r.text.includes(FAKE_ID), 'the sheet id is never echoed');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(h.col('sheet_sync_settings').docs.size, 0, 'reading a tab saves nothing');
    assert.equal(h.col('sheet_sync_runs').docs.size, 0);
    assert.ok(h.sheet.calls.every((u) => u.startsWith('https://docs.google.com/')));
  } finally { h.close(); }
});

test('header-rows: cells are cut at 60 characters and lose < and >; the saved link is used when none is sent', async () => {
  const h = await harness();
  try {
    h.sheet.text = 'Name,<img src=x onerror=alert(1)>' + 'z'.repeat(80) + ',"=HYPERLINK(""http://evil.test"")"\nrow,2,3\n';
    await h.connect();
    const r = await h.call('POST', 'header-rows', {});
    assert.equal(r.status, 200, r.text);
    assert.ok(!r.text.includes('<'), 'no angle bracket leaves the server in a cell');
    assert.ok(r.json.rows[0][1].length <= 60);
    assert.equal(r.json.rows[0][2], '=HYPERLINK("http://evil.test")', 'a formula stays plain text (the page shows it with textContent)');
  } finally { h.close(); }
});

test('header-rows: staff only, same origin only, bad links refused with plain codes, a body with other keys refused, small limit per person', async () => {
  const h = await harness({ realLimiter: true });
  try {
    assert.equal((await h.call('POST', 'header-rows', { link: LINK }, { user: null })).status, 401);
    assert.equal((await h.call('POST', 'header-rows', { link: LINK }, { user: 'brand-user' })).status, 403);
    assert.equal((await h.call('POST', 'header-rows', { link: LINK }, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await h.call('POST', 'header-rows', { link: LINK }, { noOrigin: true })).status, 403);
    assert.equal((await h.call('POST', 'header-rows', { link: LINK, url: 'https://evil.test/' })).status, 400);
    assert.equal((await h.call('POST', 'header-rows', {})).json.code, 'no-settings');
    let r = await h.call('POST', 'header-rows', { link: 'https://1drv.ms/x/s!abc' });
    assert.deepEqual([r.status, r.json.code], [400, 'convert']);
    r = await h.call('POST', 'header-rows', { link: 'https://evil.test/spreadsheets/d/' + FAKE_ID + '/edit#gid=1' });
    assert.equal(r.status, 400);
    r = await h.call('POST', 'header-rows', { link: 'https://docs.google.com/spreadsheets/d/' + FAKE_ID + '/edit' });
    assert.deepEqual([r.status, r.json.code], [400, 'no-tab']);
    h.sheet.fail = 403;
    r = await h.call('POST', 'header-rows', { link: LINK });
    assert.deepEqual([r.status, r.json.code], [403, 'not-shared']);
    assert.ok(!r.text.includes(FAKE_ID));
    h.sheet.fail = null;
    const out = [];
    for (let i = 0; i < 8; i++) out.push((await h.call('POST', 'header-rows', { link: LINK }, { user: 'staff-limit' })).status);
    assert.deepEqual(out, [200, 200, 200, 200, 200, 200, 200, 200]);
    assert.equal((await h.call('POST', 'header-rows', { link: LINK }, { user: 'staff-limit' })).status, 429);
  } finally { h.close(); }
});

test('optional end time and people columns: saved, shown in the preview only, never used to match or write', async () => {
  const h = await harness();
  try {
    h.sheet.text = 'Name,IG,Date,Time,Until,Guests\nx,@sample_one,2027-02-01,14:00,15:00,2\n,,,,16:00,9\n';
    const m = { headerRow: 1, name: { header: 'Name', index: 0 }, handle: { header: 'IG', index: 1 }, date: { header: 'Date', index: 2 }, time: { header: 'Time', index: 3 }, end: { header: 'Until', index: 4 }, people: { header: 'Guests', index: 5 } };
    assert.equal((await h.connect(m)).status, 200);
    const r = await h.call('POST', 'preview', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.rows.length, 1, 'a row with only an end time or a count is not a row');
    assert.deepEqual([r.json.rows[0].raw.end, r.json.rows[0].raw.people], ['15:00', '2']);
    const bad = await h.connect(Object.assign({}, m, { people: { header: 'Until', index: 4 } }));
    assert.equal(bad.status, 400); assert.equal(bad.json.code, 'duplicate-column');
    assert.equal((await h.connect(Object.assign({}, m, { end: 'A' }))).status, 400);
    assert.equal(SS.validateMapping(Object.assign({}, m, { extra: { index: 1 } })).ok, false, 'an unknown field is still refused');
  } finally { h.close(); }
});

test('visit hours warning: outside the brand\'s saved hours or inside a break warns, inside does not; it never blocks; no hours means no warning', async () => {
  const h = await harness({ visitDetails: async () => ({ state: 'confirmed', proposal: PROPOSAL }) });
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_one,2027-02-01,14:00\nx,@sample_two,2027-02-01,20:00\nx,@sample_three,2027-02-01,12:00\n';
    const r = await h.call('POST', 'preview', {});
    assert.equal(r.status, 200, r.text);
    const by = Object.fromEntries(r.json.rows.map((x) => [x.handle, x]));
    assert.deepEqual(by['@sample_one'].warnings, [], 'inside the hours');
    assert.deepEqual(by['@sample_two'].warnings, ['outside-hours']);
    assert.deepEqual(by['@sample_three'].warnings, ['outside-hours'], 'inside the break');
    assert.ok(['new', 'changed', 'conflict'].includes(by['@sample_two'].status), 'a warning does not block the row');
  } finally { h.close(); }
  for (const dets of [async () => null, async () => { throw new Error('db down'); }, async () => ({ state: 'open', proposal: null })]) {
    const h2 = await harness({ visitDetails: dets });
    try {
      await h2.connect();
      h2.sheet.text = 'Name,IG,Date,Time\nx,@sample_two,2027-02-01,20:00\n';
      const r = await h2.call('POST', 'preview', {});
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json.rows[0].warnings, []);
    } finally { h2.close(); }
  }
});

test('windowFromProposal: a closed weekday, a missing group, the edges of the hours', () => {
  const closedMon = Object.assign({}, PROPOSAL, { closed: { has: 'yes', rules: [{ freq: 'weekly', dow: 0 }], dates: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] } } });
  const w = SS.windowFromProposal({ state: 'sent', proposal: closedMon });
  assert.equal(w('2027-02-01T14:00'), false, 'Monday is closed');
  assert.equal(w('2027-02-02T10:00'), true);
  assert.equal(w('2027-02-02T17:00'), true, 'the last start time is allowed');
  assert.equal(w('2027-02-02T17:30'), false);
  assert.equal(w('2027-02-02T09:30'), false);
  assert.equal(w('2027-02-02T11:30'), false, 'a one hour visit from 11:30 runs into the 12:00 break');
  assert.equal(w('2027-02-02T11:00'), true);
  assert.equal(SS.windowFromProposal(null), null);
  assert.equal(SS.windowFromProposal({ state: 'open', proposal: PROPOSAL }), null);
  assert.equal(SS.windowFromProposal({ state: 'sent', proposal: { hours: 'x' } }), null);
});
