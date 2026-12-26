/* Sheet sync phase 1: the routes, end to end, with the REAL campaign-select adminSchedule on a fake Mongo (seeded with a sent brand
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
    visitWindow: o.visitWindow,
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

test('settings: the link is stored per campaign in its own collection and never shown whole', async () => {
  const h = await harness();
  try {
    const r = await h.connect();
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.settings.connected, true);
    assert.equal(r.json.settings.tail, FAKE_ID.slice(-4));
    assert.ok(!r.text.includes(FAKE_ID));
    const g = await h.call('GET', 'settings');
    assert.ok(!g.text.includes(FAKE_ID), 'GET never shows the id');
    assert.equal(g.headers.get('cache-control'), 'no-store');
    assert.equal(h.col('sheet_sync_settings').docs.get(CAMP).sheetId, FAKE_ID);
    assert.equal(h.col('sheet_sync_settings').docs.get(CAMP).gid, '123456');
    assert.ok(!JSON.stringify([...h.col('campaign_selections').docs.values(), ...h.col('campaign_shortlist').docs.values(), ...h.col('client_links').docs.values()]).includes(FAKE_ID), 'nothing lands in the brand records');
    /* a second campaign has its own, empty settings */
    const other = await h.call('GET', 'settings', undefined, { camp: 'cmp_unknown' });
    assert.equal(other.status, 404);
    const d = await h.call('DELETE', 'settings');
    assert.equal(d.json.settings.connected, false);
    assert.equal(h.col('sheet_sync_settings').docs.size, 0, 'disconnect deletes the link');
  } finally { h.close(); }
});

test('settings: bad links and mappings are refused, with the conversion message for Excel and OneDrive', async () => {
  const h = await harness();
  try {
    const m = { headerRow: 1, handle: { index: 1 }, date: { index: 2 } };
    for (const [link, code] of [['https://1drv.ms/x/abc', 'convert'], ['https://drive.google.com/file/d/' + FAKE_ID + '/view', 'convert'], ['https://evil.example/spreadsheets/d/' + FAKE_ID + '#gid=1', 'not-google'], ['https://docs.google.com/spreadsheets/d/' + FAKE_ID + '/edit', 'no-tab'], ['nonsense', 'not-google'], [5, 'bad-link']]) {
      const r = await h.call('PUT', 'settings', { link, mapping: m });
      assert.deepEqual([r.status, r.json.code], [400, code], String(link));
    }
    assert.match((await h.call('PUT', 'settings', { link: 'https://1drv.ms/x/abc', mapping: m })).json.error, /Save as Google Sheets/);
    assert.equal((await h.call('PUT', 'settings', { link: LINK, mapping: { headerRow: 1, date: { index: 2 } } })).json.code, 'mapping-missing');
    assert.equal((await h.call('PUT', 'settings', { link: LINK, mapping: m, extra: 1 })).status, 400);
    assert.equal(h.col('sheet_sync_settings').docs.size, 0);
  } finally { h.close(); }
});

test('access: staff only, same origin only, signed in only', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call('GET', 'settings', undefined, { user: null })).status, 401);
    assert.equal((await h.call('GET', 'settings', undefined, { user: 'creator' })).status, 403);
    for (const [method, path, body] of [['PUT', 'settings', { link: LINK }], ['POST', 'preview', {}], ['POST', 'apply', { token: 'x' }], ['POST', 'undo', { runId: 'a'.repeat(24) }]]) {
      assert.equal((await h.call(method, path, body, { user: null })).status, 401, path);
      assert.equal((await h.call(method, path, body, { user: 'creator' })).status, 403, path);
      assert.equal((await h.call(method, path, body, { origin: 'https://evil.example' })).status, 403, path + ' other origin');
      assert.equal((await h.call(method, path, body, { noOrigin: true })).status, 403, path + ' no origin');
    }
    assert.equal(h.col('sheet_sync_settings').docs.size, 0);
    assert.equal(h.sheet.calls.length, 0, 'a refused request never reaches Google');
  } finally { h.close(); }
});

test('preview: rows, counts, a signed token; only mapped columns leave the server; nothing is stored', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time,Phone\n' + ['x,@sample_one,2027-02-01,14:00', 'x,@sample_two,2027-01-05,11:00', 'x,@sample_three,2027-01-06,11:00', 'x,@stranger,2027-02-01,14:00', 'x,@sample_four,2027-02-01,14:00']
      .map((l) => l + ',' + S('phone')).join('\n') + '\n';
    const r = await h.call('POST', 'preview', {});
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.rows.map((x) => x.status), ['new', 'changed', 'conflict', 'error', 'error']);
    assert.deepEqual(r.json.rows.slice(3).map((x) => x.code), ['not-listed', 'not-accepted']);
    assert.equal(r.json.counts.conflict, 1);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(leaked(r.text).filter((x) => x.includes('phone')), [], 'no unmapped column in the answer');
    assert.equal(h.col('sheet_sync_runs').docs.size, 0, 'a preview stores nothing');
    assert.equal(h.col('selection_events').docs.size, 0);
    assert.equal(slotOf(h, 'app1'), undefined, 'a preview writes nothing');
    assert.ok(h.sheet.calls.every((u) => u.startsWith('https://docs.google.com/')));
  } finally { h.close(); }
});

test('preview: refused when the brand list is not sent, when nothing is connected, and when no signing key is set', async () => {
  let h = await harness({ state: 'open' });
  try { await h.connect(); const r = await h.call('POST', 'preview', {}); assert.deepEqual([r.status, r.json.code], [409, 'not-sent']); } finally { h.close(); }
  h = await harness();
  try { const r = await h.call('POST', 'preview', {}); assert.deepEqual([r.status, r.json.code], [409, 'no-settings']); } finally { h.close(); }
  h = await harness({ noSecret: true });
  try { await h.connect(); const r = await h.call('POST', 'preview', {}); assert.equal(r.status, 503); } finally { h.close(); }
});

test('preview: an unreadable sheet or a moved header stops with a plain message', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.fail = 403;
    let r = await h.call('POST', 'preview', {});
    assert.deepEqual([r.status, r.json.code], [403, 'not-shared']);
    assert.ok(!r.text.includes(FAKE_ID));
    h.sheet.fail = null;
    h.sheet.text = 'Name,IG,Visit day,Time\nx,@sample_one,2027-02-01,14:00\n';
    r = await h.call('POST', 'preview', {});
    assert.deepEqual([r.status, r.json.code], [409, 'header-changed']);
  } finally { h.close(); }
});

test('apply: a new time goes through adminSchedule, awaiting the brand; one batch audit row without personal data', async () => {
  const h = await harness();
  try {
    await h.connect();
    const p = await h.call('POST', 'preview', {});
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.equal(a.status, 200, a.text);
    assert.deepEqual(a.json.results.map((x) => [x.handle, x.result]), [['@sample_one', 'applied']]);
    assert.equal(slotOf(h, 'app1'), '2027-02-01T14:00');
    assert.equal(h.sel().scheduleMeta[keyOf('app1')].state, 'awaiting_brand', 'the brand is asked to accept');
    const ev = [...h.col('selection_events').docs.values()];
    assert.deepEqual(ev.filter((e) => e.action === 'admin_schedule').map((e) => e.outcome).sort(), ['attempt', 'saved']);
    const batch = ev.filter((e) => e.action === 'sheet_sync_apply');
    assert.equal(batch.length, 1);
    assert.deepEqual(batch[0].counts, { applied: 1 });
    assert.deepEqual(Object.keys(batch[0]).sort(), ['action', 'at', 'by', 'campaignId', 'counts', 'outcome', 'runId', 'tabName', '_id'].sort());
    assert.deepEqual(leaked(batch[0]), [], 'no name or cell text in the audit row');
    assert.ok(!JSON.stringify(batch[0]).includes('sample_one'), 'no handle in the audit row');
    assert.deepEqual(leaked([...h.col('sheet_sync_runs').docs.values()]), [], 'no name or cell text in the run record');
    assert.deepEqual(leaked(h.col('sheet_sync_settings').docs.get(CAMP)), []);
    const run = h.col('sheet_sync_runs').docs.get(p.json.token && a.json.runId);
    assert.deepEqual(run.rows, [{ h: '@sample_one', before: '', after: '2027-02-01T14:00' }]);
    assert.ok(run.expiresAt, 'the run record has an expiry');
    assert.ok(h.col('sheet_sync_runs').indexes.some((i) => i.o && i.o.expireAfterSeconds === 0), 'with a TTL index');
    assert.equal(h.col('sheet_sync_settings').docs.get(CAMP).lastRun.runId, a.json.runId);
  } finally { h.close(); }
});

test('apply: the sheet is read again; a changed cell is not written (R1)', async () => {
  const h = await harness();
  try {
    await h.connect();
    const p = await h.call('POST', 'preview', {});
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_one,2027-02-01,16:00\n';
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.deepEqual(a.json.results.map((x) => x.result), ['sheet_changed']);
    assert.equal(slotOf(h, 'app1'), undefined);
    /* the creator cell changed to someone else */
    const p2 = await h.call('POST', 'preview', {});
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_two,2027-02-01,14:00\n';
    const a2 = await h.call('POST', 'apply', { token: p2.json.token });
    assert.deepEqual(a2.json.results.map((x) => x.result), ['sheet_changed']);
    assert.equal(slotOf(h, 'app1'), undefined);
    assert.equal(slotOf(h, 'app2'), '2027-01-05T10:00');
    /* the sheet cannot be read at apply time */
    const p3 = await h.call('POST', 'preview', {});
    h.sheet.fail = 500;
    const a3 = await h.call('POST', 'apply', { token: p3.json.token });
    assert.deepEqual(a3.json.results.map((x) => x.result), ['sheet_unreadable']);
  } finally { h.close(); }
});

test('apply: the browser cannot send times; a forged, edited, expired, foreign or reused token is refused', async () => {
  const h = await harness();
  try {
    await h.connect();
    const p = await h.call('POST', 'preview', {});
    const bad = async (body, opt) => (await h.call('POST', 'apply', body, opt));
    assert.equal((await bad({ token: p.json.token, rows: [{ handle: '@sample_one', slot: '2027-03-01T10:00' }] })).status, 400, 'extra keys');
    assert.equal((await bad({ token: p.json.token, slot: '2027-03-01T10:00' })).status, 400);
    const [body, sig] = p.json.token.split('.');
    const edited = Buffer.from(JSON.stringify(Object.assign(JSON.parse(Buffer.from(body, 'base64url')), { rows: [{ k: 'r2', r: 2, h: '@sample_one', s: '2027-03-01T10:00', e: '', ep: '', cf: 0, as: 0 }] }))).toString('base64url');
    assert.equal((await bad({ token: edited + '.' + sig })).status, 400);
    assert.equal((await bad({ token: p.json.token }, { user: 'staff-other' })).status, 400, 'a token belongs to the person who previewed');
    assert.equal((await h.call('POST', 'apply', { token: p.json.token }, { camp: CAMP + 'x' })).status, 404);
    assert.equal((await bad({ token: 'garbage' })).status, 400);
    assert.equal(slotOf(h, 'app1'), undefined);
    h.clock(SS.TOKEN_TTL_MS + 1000);
    assert.equal((await bad({ token: p.json.token })).status, 400, 'expired');
    h.setClock(NOW0);
    const ok = await bad({ token: p.json.token });
    assert.equal(ok.status, 200);
    const again = await bad({ token: p.json.token });
    assert.equal(again.status, 409, 'a double click does not make a second run');
    assert.equal(h.col('sheet_sync_runs').docs.size, 1);
  } finally { h.close(); }
});

test('apply: a row a creator changed meanwhile (expect) is reported, not overwritten', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_two,2027-01-05,11:00\nx,@sample_one,2027-02-01,14:00\n';
    const p = await h.call('POST', 'preview', {});
    assert.deepEqual(p.json.rows.map((x) => x.status), ['changed', 'new']);
    /* someone sets another time for the first creator after the preview */
    h.sel().schedule[keyOf('app2')] = '2027-01-05T09:00';
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.deepEqual(a.json.results.map((x) => [x.handle, x.result]), [['@sample_two', 'changed_meanwhile'], ['@sample_one', 'applied']]);
    assert.equal(slotOf(h, 'app2'), '2027-01-05T09:00', 'the other person\'s time stands');
    /* a brand that answered between preview and apply is also caught */
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_one,2027-02-02,10:00\n';
    const p2 = await h.call('POST', 'preview', {});
    assert.equal(p2.json.rows[0].status, 'changed');
    h.sel().scheduleMeta[keyOf('app1')] = { by: 'staff', state: 'brand_accepted', at: 'x', actor: 'a', answeredAt: 'y' };
    const a2 = await h.call('POST', 'apply', { token: p2.json.token });
    assert.deepEqual(a2.json.results.map((x) => x.result), ['changed_meanwhile']);
    assert.equal(slotOf(h, 'app1'), '2027-02-01T14:00', 'an accepted time is not replaced without the tick');
  } finally { h.close(); }
});

test('apply: a time the brand accepted is replaced only when staff tick that row, then the brand is asked again', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_three,2027-01-06,11:00\nx,@sample_one,2027-02-01,14:00\n';
    const p = await h.call('POST', 'preview', {});
    assert.deepEqual(p.json.rows.map((x) => x.status), ['conflict', 'new']);
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.deepEqual(a.json.results.map((x) => x.handle), ['@sample_one'], 'the conflict row is not applied by default');
    assert.equal(slotOf(h, 'app3'), '2027-01-06T10:00');
    const p2 = await h.call('POST', 'preview', {});
    const a2 = await h.call('POST', 'apply', { token: p2.json.token, replace: ['r2'] });
    assert.deepEqual(a2.json.results.map((x) => [x.handle, x.result]), [['@sample_three', 'applied']]);
    assert.equal(slotOf(h, 'app3'), '2027-01-06T11:00');
    assert.equal(h.sel().scheduleMeta[keyOf('app3')].state, 'awaiting_brand');
    /* a tick on a row that was not a conflict, or an unknown key, changes nothing */
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_one,2027-02-05,10:00\n';
    const p3 = await h.call('POST', 'preview', {});
    const a3 = await h.call('POST', 'apply', { token: p3.json.token, replace: ['r99'], skip: ['r2'] });
    assert.equal(a3.status, 400, 'everything skipped: nothing to apply');
  } finally { h.close(); }
});

test('apply: a creator who is not brand-accepted is refused by adminSchedule even with a validly signed token (R2)', async () => {
  const h = await harness();
  try {
    await h.connect();
    const forged = SS.signToken(SECRET, { v: 1, c: CAMP, a: 'staff@example.test', exp: NOW0 + 60000, run: 'f'.repeat(24), tab: '', sid: FAKE_ID, gid: '123456', rows: [{ k: 'r2', r: 2, h: '@sample_four', s: '2027-02-01T14:00', e: '', ep: '', cf: 0, as: 1 }] });
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_four,2027-02-01,14:00\n';
    const a = await h.call('POST', 'apply', { token: forged });
    assert.equal(a.status, 200);
    assert.notEqual(a.json.results[0].result, 'applied');
    assert.equal(slotOf(h, 'app4'), undefined);
    /* and the preview itself never offers an assignment to a creator who is not accepted */
    h.sheet.text = 'Name,IG,Date,Time\nx,,2027-02-01,14:00\n';
    const p = await h.call('POST', 'preview', { assign: { 2: '@sample_four' } });
    assert.deepEqual([p.json.rows[0].status, p.json.rows[0].code], ['error', 'assign-invalid']);
    const p2 = await h.call('POST', 'preview', { assign: { 2: '@sample_one' } });
    assert.deepEqual([p2.json.rows[0].status, p2.json.rows[0].handle], ['new', '@sample_one']);
    const a2 = await h.call('POST', 'apply', { token: p2.json.token });
    assert.equal(a2.json.results[0].result, 'applied', 'an assigned row is re-matched by the same assignment at apply');
  } finally { h.close(); }
});

test('apply: at most 50 rows, even with a validly signed token', async () => {
  const h = await harness();
  try {
    await h.connect();
    const rows = Array.from({ length: 51 }, (_, i) => ({ k: 'r' + (i + 2), r: i + 2, h: '@sample_one', s: '2027-02-01T14:00', e: '', ep: '', cf: 0, as: 0 }));
    const t = SS.signToken(SECRET, { v: 1, c: CAMP, a: 'staff@example.test', exp: NOW0 + 60000, run: 'e'.repeat(24), tab: '', sid: FAKE_ID, gid: '123456', rows });
    const a = await h.call('POST', 'apply', { token: t });
    assert.deepEqual([a.status, a.json.code], [400, 'over-cap']);
    assert.equal(h.col('sheet_sync_runs').docs.size, 0);
  } finally { h.close(); }
});

test('undo restores only rows nobody changed; answered rows are reported; a run is undone once', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_one,2027-02-01,14:00\nx,@sample_two,2027-01-05,11:00\n';
    const p = await h.call('POST', 'preview', {});
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.deepEqual(a.json.results.map((x) => x.result), ['applied', 'applied']);
    /* app2 is changed by someone else afterwards */
    h.sel().schedule[keyOf('app2')] = '2027-01-05T09:00';
    const u = await h.call('POST', 'undo', { runId: a.json.runId });
    assert.equal(u.status, 200, u.text);
    assert.deepEqual(u.json.results.map((x) => [x.handle, x.result]), [['@sample_one', 'undone'], ['@sample_two', 'changed_since']]);
    assert.equal(slotOf(h, 'app1'), undefined, 'the new time is cleared');
    assert.equal(slotOf(h, 'app2'), '2027-01-05T09:00', 'the other person\'s time stands');
    assert.equal((await h.call('POST', 'undo', { runId: a.json.runId })).status, 409, 'once');
    assert.equal((await h.call('POST', 'undo', { runId: 'a'.repeat(24) })).status, 404);
    assert.equal((await h.call('POST', 'undo', { runId: a.json.runId, x: 1 })).status, 400);
    const ev = [...h.col('selection_events').docs.values()].filter((e) => e.action === 'sheet_sync_undo');
    assert.equal(ev.length, 1);
    assert.deepEqual(leaked(ev), []);
  } finally { h.close(); }
});

test('undo: a time the brand has since answered is not undone silently; a changed time goes back to what it was', async () => {
  const h = await harness();
  try {
    await h.connect();
    h.sheet.text = 'Name,IG,Date,Time\nx,@sample_two,2027-01-05,11:00\nx,@sample_one,2027-02-01,14:00\n';
    const p = await h.call('POST', 'preview', {});
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.equal(slotOf(h, 'app2'), '2027-01-05T11:00');
    h.sel().scheduleMeta[keyOf('app1')] = { by: 'staff', state: 'brand_accepted', at: 'x', actor: 'a', answeredAt: 'y' };
    const u = await h.call('POST', 'undo', { runId: a.json.runId });
    assert.deepEqual(u.json.results.map((x) => [x.handle, x.result]), [['@sample_two', 'undone'], ['@sample_one', 'answered_not_undone']]);
    assert.equal(slotOf(h, 'app2'), '2027-01-05T10:00', 'restored to the time before the sync');
    assert.equal(slotOf(h, 'app1'), '2027-02-01T14:00');
  } finally { h.close(); }
});

test('apply: the preview token is bound to the sheet and tab it was made for', async () => {
  const h = await harness();
  try {
    await h.connect();
    const p = await h.call('POST', 'preview', {});
    h.col('sheet_sync_settings').docs.get(CAMP).gid = '999';
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.deepEqual([a.status, a.json.code], [400, 'bad-token']);
    assert.equal(h.col('sheet_sync_runs').docs.size, 0, 'nothing was claimed');
    h.col('sheet_sync_settings').docs.get(CAMP).gid = '123456';
    h.col('sheet_sync_settings').docs.get(CAMP).sheetId = 'other-sheet-id-0000000000000000000000';
    assert.equal((await h.call('POST', 'apply', { token: p.json.token })).status, 400);
  } finally { h.close(); }
});

test('undo: a failure part-way leaves the run open so it can be retried', async () => {
  const h = await harness();
  try {
    await h.connect();
    const p = await h.call('POST', 'preview', {});
    const a = await h.call('POST', 'apply', { token: p.json.token });
    const real = h.select.summary;
    h.select.summary = async () => { throw new Error('boom'); };
    const bad = await h.call('POST', 'undo', { runId: a.json.runId });
    assert.ok(bad.status >= 500, 'the failed undo reports an error');
    assert.equal(h.col('sheet_sync_runs').docs.get(a.json.runId).undoneAt, undefined, 'run not claimed');
    h.select.summary = real;
    const u = await h.call('POST', 'undo', { runId: a.json.runId });
    assert.equal(u.status, 200, u.text);
    assert.equal(slotOf(h, 'app1'), undefined);
    assert.equal((await h.call('POST', 'undo', { runId: a.json.runId })).status, 409);
  } finally { h.close(); }
});

test('audit: a tab name that looks like a formula is neutralised before it is stored', async () => {
  const h = await harness();
  try {
    await h.call('PUT', 'settings', { link: LINK, tabName: '=HYPERLINK("x")', mapping: { headerRow: 1, name: { header: 'Name', index: 0 }, handle: { header: 'IG', index: 1 }, date: { header: 'Date', index: 2 }, time: { header: 'Time', index: 3 } } });
    const p = await h.call('POST', 'preview', {});
    const a = await h.call('POST', 'apply', { token: p.json.token });
    assert.equal(a.status, 200, a.text);
    const ev = [...h.col('selection_events').docs.values()].filter((e) => e.action === 'sheet_sync_apply');
    assert.equal(ev[0].tabName[0], "'");
  } finally { h.close(); }
});

test('limits: preview is five a minute per person', async () => {
  const h = await harness({ realLimiter: true });
  try {
    await h.connect();
    const out = [];
    for (let i = 0; i < 6; i++) out.push((await h.call('POST', 'preview', {})).status);
    assert.deepEqual(out, [200, 200, 200, 200, 200, 429]);
    assert.equal((await h.call('POST', 'preview', {}, { user: 'staff-other' })).status, 200, 'per person');
  } finally { h.close(); }
});

test('a request body over the small cap is refused before it is read', async () => {
  const h = await harness();
  try {
    const r = await fetch(h.base + '/api/campaign-dash/' + CAMP + '/sheet-sync/preview', { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base, 'x-test-user': 'staff' }, body: JSON.stringify({ assign: { 2: 'x'.repeat(70000) } }) });
    assert.equal(r.status, 413);
  } finally { h.close(); }
});
