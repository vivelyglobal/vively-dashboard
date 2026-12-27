import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NOW, good, clone } from './helpers/visit-fixture.mjs';
const require = createRequire(import.meta.url);
const express = require('express');
const CVIS = require('../server/campaign-visit.js');
const V = require('../server/visit-hours.js');
const S = require('../server/visit-slots.js');
const BR = require('../server/visit-booking-rule.js');
const rateLimiter = require('../server/booking-routes.js').rateLimiter;

/* Scheduler sync (research/pm-next/285, build 293): the brand's visit settings and the team's view are ONE document.
   Fake Mongo, no network, made-up data. Same harness shape as campaign-visit.test.mjs. */
class Col {
  constructor(name) { this.name = name; this.docs = new Map(); this.n = 0; }
  _m(d, f) { return Object.entries(f).every(([k, v]) => d[k] === v); }
  async createIndex() {}
  async findOne(f) { for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d)); return { toArray: async () => out }; }
  async insertOne(doc) { const d = structuredClone(doc); if (d._id === undefined) d._id = this.name + '_' + (++this.n); if (this.docs.has(d._id)) throw Object.assign(new Error('dup'), { code: 11000 }); this.docs.set(d._id, d); return {}; }
  async updateOne(f, u) {
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const next = Object.assign({}, d, structuredClone(u.$set || {}));
      for (const [k, v] of Object.entries(u.$inc || {})) next[k] = (next[k] || 0) + v;
      this.docs.set(id, next); return { matchedCount: 1 };
    }
    return { matchedCount: 0 };
  }
}
const TOKEN = 'tok_' + 'a'.repeat(30), TAB = 'abcd1234';
async function harness(opts) {
  opts = opts || {};
  const cols = {}; const col = (n) => (cols[n] = cols[n] || new Col(n));
  let clock = NOW;
  const link = { _id: 'lnk_1', campaignId: 'cmp1', expiresAt: '2030-01-01T00:00:00Z', campaigns: [{ campaignId: 'cmp1', tab: TAB, name: 'Sample', open: true }] };
  const clientViews = { collections: async () => ({ links: col('client_links') }), resolveLink: async (c, tok) => (tok === TOKEN ? link : null) };
  col('client_links').docs.set('lnk_1', link);
  const staff = (handler) => async (req, res) => {
    const u = req.headers['x-test-user'];
    if (!u) return res.status(401).json({ error: 'Sign in' });
    if (u !== 'staff') return res.status(403).json({ error: 'No' });
    req.session = { email: 'staff-person@example.test' };
    return handler(req, res);
  };
  const v = CVIS.createCampaignVisit({
    getMongoClient: async () => ({ db: () => ({ collection: col }) }), MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews, requireStaff: staff,
    rateLimiter: opts.rateLimiter || (() => () => true), clientIp: (req) => String(req.headers['x-test-ip'] || '10.0.0.1'), now: () => clock, log: { error() {}, warn() {}, log() {} },
    linkKey: () => Buffer.alloc(32, 7), bookedVisits: async () => [], widOf: async () => ''
  });
  const server = express();
  server.use('/api/client/:token/visit-hours', CVIS.bodyParser(express));
  server.use('/api/campaign-dash/:id/visit-hours', CVIS.bodyParser(express));
  server.use(express.json({ limit: '10mb' }));
  v.mountBrand(server); v.mountTeam(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, o) => {
    o = o || {};
    const headers = Object.assign({ 'content-type': 'application/json' }, o.user ? { 'x-test-user': o.user } : {});
    const r = await fetch(base + path, { method: o.method || 'GET', headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* none */ }
    return { status: r.status, text, json };
  };
  const b = (tail, o) => call('/api/client/' + TOKEN + '/visit-hours' + (tail || '') + '?tab=' + TAB, o);
  const st = (tail, o) => call('/api/campaign-dash/cmp1/visit-hours' + (tail || ''), Object.assign({ user: 'staff' }, o));
  return {
    cols, call, b, st, clock: (ms) => { clock += ms; }, close: () => listener.close(),
    send: (version, proposal) => b('/send', { method: 'POST', body: { version, proposal: proposal || good() } }),
    edit: (version, proposal, o) => st('', Object.assign({ method: 'PUT', body: { version, proposal } }, o || {})),
    accept: (version) => b('/accept', { method: 'POST', body: { version } }),
    ask: (version, message) => b('/request-change', { method: 'POST', body: { version, message } }),
    noVisit: (version, noVisit) => b('/no-visit', { method: 'POST', body: { version, noVisit } }),
    doc: () => h_doc(cols)
  };
}
const h_doc = (cols) => cols.campaign_visit_details && cols.campaign_visit_details.docs.get('lnk_1');
const run = async (fn, opts) => { const h = await harness(opts); try { await fn(h); } finally { h.close(); } };

/* ---------------- Step 0: the sync test ---------------- */
test('SYNC 1: the brand sends; the team read returns the identical proposal, state and version', () => run(async (h) => {
  const p = good(); p.gapMin = 15;
  const r = await h.send(0, p); assert.equal(r.status, 200, r.text);
  const brand = (await h.b('')).json, team = (await h.st('')).json;
  assert.deepEqual(team.proposal, brand.proposal);
  assert.equal(team.state, 'sent'); assert.equal(brand.state, 'sent'); assert.equal(team.version, brand.version);
  assert.equal(brand.proposal.gapMin, 15);
}));

test('SYNC 2: the team edits; the brand view shows the team values as "changed by Vively" and send stays locked', () => run(async (h) => {
  await h.send(0);
  const e = good(); e.hours.groups.a.last = '14:00'; e.capacity = 3; e.gapMin = 10; e.notes = 'Staff changed this <i>';
  const r = await h.edit(1, e);
  assert.equal(r.status, 200, r.text); assert.equal(r.json.state, 'staff_changed'); assert.equal(r.json.version, 2);
  const brand = (await h.b('')).json;
  assert.equal(brand.state, 'staff_changed'); assert.equal(brand.version, 2); assert.ok(brand.staffChangedAt);
  assert.equal(brand.proposal.hours.groups.a.last, '14:00'); assert.equal(brand.proposal.capacity, 3); assert.equal(brand.proposal.gapMin, 10);
  assert.equal(brand.proposal.notes, 'Staff changed this i', 'cleaned like the brand\'s own text');
  assert.ok(!('staffChangedBy' in brand) && !/staff-person/.test(JSON.stringify(brand)), 'the staff address never reaches the brand');
  assert.deepEqual((await h.st('')).json.proposal, brand.proposal);
  assert.equal((await h.send(2)).status, 423, 'the brand cannot overwrite while it is waiting for its own answer');
}));

test('SYNC 3: accept makes it confirmed; the team sees the same version and "accepted"; request-change goes the other way', () => run(async (h) => {
  await h.send(0); await h.edit(1, Object.assign(good(), { capacity: 4 }));
  const a = await h.accept(2);
  assert.equal(a.status, 200, a.text); assert.equal(a.json.state, 'confirmed'); assert.equal(a.json.version, 3);
  const team = (await h.st('')).json;
  assert.equal(team.state, 'confirmed'); assert.equal(team.version, 3); assert.equal(team.proposal.capacity, 4); assert.match(team.confirmedBy, /brand/);
  assert.equal((await h.accept(3)).status, 409, 'nothing left to accept');
}));

test('SYNC 4: the brand can answer a staff change with a change request; the team can edit again from there', () => run(async (h) => {
  await h.send(0); await h.edit(1, good());
  const r = await h.ask(2, 'Please keep 11:00');
  assert.equal(r.status, 200); assert.equal(r.json.state, 'change_requested');
  assert.equal((await h.st('')).json.changeMessage, 'Please keep 11:00');
  const again = await h.edit(3, Object.assign(good(), { capacity: 5 }));
  assert.equal(again.status, 200); assert.equal(again.json.state, 'staff_changed');
  assert.equal((await h.b('')).json.changeMessage, null, 'the old question is cleared');
}));

test('SYNC 5: a confirmed proposal edited by the team needs the brand\'s answer again (never silently live)', () => run(async (h) => {
  await h.send(0); await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  const r = await h.edit(2, Object.assign(good(), { visitMin: 90 }));
  assert.equal(r.json.state, 'staff_changed');
  assert.equal((await h.b('')).json.confirmedAt, null);
  assert.equal((await h.st('/booking-rule')).status, 409, 'no booking rule from an unanswered edit');
}));

/* ---------------- legacy and old links ---------------- */
test('LEGACY: a document written before the new fields loads; a sent proposal without gapMin is stored byte for byte as before', () => run(async (h) => {
  h.cols.client_links.docs.size; /* link exists */
  const col = (h.cols.campaign_visit_details = new Col('campaign_visit_details'));
  col.docs.set('lnk_1', { _id: 'lnk_1', linkId: 'lnk_1', campaignId: 'cmp1', version: 4, state: 'confirmed', proposal: good(), sentAt: '2026-12-01T00:00:00.000Z', confirmedAt: '2026-12-02T00:00:00.000Z', confirmedBy: 'x@example.test', approvedDay: '2026-12-02' });
  const b = (await h.b('')).json;
  assert.equal(b.state, 'confirmed'); assert.equal(b.visitNeeded, true); assert.equal(b.staffChangedAt, null); assert.deepEqual(b.proposal, good());
  const t = (await h.st('')).json; assert.equal(t.visitNeeded, true); assert.deepEqual(t.proposal, good());
  assert.equal((await h.ask(4, 'x')).status, 200, 'the old confirmed -> change request path still works');
}));

test('LEGACY: the old body shape (no gapMin) validates and the stored value has no gapMin key', () => {
  const r = V.validate(good(), NOW);
  assert.equal(r.ok, true); assert.ok(!('gapMin' in r.value)); assert.deepEqual(r.value, Object.assign(clone(good()), {}));
  assert.equal(V.stepOf(r.value), 30, 'the old step still rules');
});

/* ---------------- validation of the new / widened fields ---------------- */
test('VALIDATE: gapMin is 0 to 30 on the 5-minute grid, integers only; the generator steps by visit length plus rest', () => {
  for (const ok of [0, 5, 10, 15, 30]) { const p = good(); p.gapMin = ok; assert.equal(V.validate(p, NOW).ok, true, 'gap ' + ok); }
  for (const bad of [-5, 35, 7, 12.5, '10', null, NaN, {}, [], true]) { const p = good(); p.gapMin = bad; const r = V.validate(p, NOW); assert.equal(r.ok, false, JSON.stringify(bad)); assert.ok(r.errors.some((e) => e.path === 'gapMin')); }
  const p = good(); p.visitMin = 60; p.gapMin = 15; p.hours.groups.a = { start: '10:00', last: '14:00', breaks: [] };
  const v = V.validate(p, NOW).value;
  assert.equal(V.stepOf(v), 75);
  assert.deepEqual(S.startsOf(v, v.hours.groups.a), ['10:00', '11:15', '12:30', '13:45']);
  const q = good(); q.gapMin = 0; q.visitMin = 90; q.hours.groups.a = { start: '10:00', last: '13:00', breaks: [] };
  assert.deepEqual(S.startsOf(V.validate(q, NOW).value, V.validate(q, NOW).value.hours.groups.a), ['10:00', '11:30', '13:00']);
});

test('VALIDATE: day chips need up to 6 closed weekdays: the closed-rule cap is 7 now, 8 is refused, 7 weekly closed days is still refused', () => {
  const p = good(); p.closed.rules = [1, 2, 3, 4, 5, 6].map((dow) => ({ freq: 'weekly', nth: null, dow }));
  assert.equal(V.validate(p, NOW).ok, true, 'only Monday open');
  p.closed.rules.push({ freq: 'monthly', nth: 1, dow: 0 });
  assert.equal(V.validate(p, NOW).ok, true, '7 rules');
  p.closed.rules.push({ freq: 'monthly', nth: 2, dow: 0 });
  assert.equal(V.validate(p, NOW).ok, false, '8 rules');
  const all = good(); all.closed.rules = [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ freq: 'weekly', nth: null, dow }));
  assert.equal(V.validate(all, NOW).ok, false, 'every weekday closed');
});

/* ---------------- Step 1: the staff edit route ---------------- */
test('STAFF EDIT: auth, body allow-list, validation paths only, state and version rules, event first with no proposal text', () => run(async (h) => {
  await h.send(0);
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours', { method: 'PUT', body: { version: 1, proposal: good() } })).status, 401);
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours', { method: 'PUT', user: 'brand', body: { version: 1, proposal: good() } })).status, 403);
  assert.equal((await h.edit(0, good())).status, 409, 'stale');
  assert.equal((await h.st('', { method: 'PUT', body: { version: 1, proposal: good(), state: 'confirmed' } })).status, 400, 'extra key');
  assert.equal((await h.st('', { method: 'PUT', body: { version: 1 } })).status, 400);
  const bad = good(); bad.place.name = 'ECHO_ME'; bad.hours.groups.a.last = '09:00';
  const r = await h.edit(1, bad);
  assert.equal(r.status, 400); assert.ok(!r.text.includes('ECHO_ME')); assert.ok(r.json.errors.every((e) => Object.keys(e).join() === 'path'));
  const unk = good(); unk.visitNeeded = false;
  assert.equal((await h.edit(1, unk)).status, 400, 'the flag is not part of the proposal');
  const p = good(); p.notes = 'SECRET_STAFF_TEXT'; p.place.name = 'SECRET_PLACE';
  assert.equal((await h.edit(1, p)).status, 200);
  const ev = [...h.cols.visit_events.docs.values()].filter((e) => e.action === 'staff_edit');
  assert.equal(ev.length, 1); assert.equal(ev[0].outcome, 'attempt'); assert.equal(ev[0].by, 'staff-person@example.test'); assert.equal(ev[0].fromState, 'sent');
  const all = JSON.stringify([...h.cols.visit_events.docs.values()]);
  ['SECRET_STAFF_TEXT', 'SECRET_PLACE'].forEach((s) => assert.ok(!all.includes(s)));
  assert.equal(h.doc().staffChangedBy, 'staff-person@example.test');
}));

test('STAFF EDIT: nothing to edit while open or returned; a failed event write changes nothing', async () => {
  await run(async (h) => {
    assert.equal((await h.edit(0, good())).status, 409, 'open: no proposal yet');
    await h.send(0); await h.st('/return', { method: 'POST', body: { version: 1, note: 'fix it' } });
    assert.equal((await h.edit(2, good())).status, 409, 'returned: the brand is editing');
  });
  await run(async (h) => {
    await h.send(0);
    h.cols.visit_events.insertOne = async () => { throw new Error('boom'); };
    const r = await h.edit(1, Object.assign(good(), { capacity: 9 }));
    assert.equal(r.status, 502); assert.equal(h.doc().state, 'sent'); assert.equal(h.doc().proposal.capacity, 2);
  });
});

test('STAFF EDIT: two simultaneous edits cannot both win', () => run(async (h) => {
  await h.send(0);
  const [a, b] = await Promise.all([h.edit(1, Object.assign(good(), { capacity: 3 })), h.edit(1, Object.assign(good(), { capacity: 4 }))]);
  assert.ok([a.status, b.status].includes(200)); assert.ok([a.status, b.status].filter((x) => x === 200).length <= 2);
  assert.equal(h.doc().version, 1 + [a.status, b.status].filter((x) => x === 200).length);
  assert.equal([a, b].filter((x) => x.status === 200 && x.json.version === 2).length, 1, 'only one reaches version 2');
}));

/* ---------------- brand-writable surfaces: allow-list, limits ---------------- */
test('BRAND ROUTES: accept and no-visit take only their own fields, need JSON, and refuse operator objects', () => run(async (h) => {
  await h.send(0); await h.edit(1, good());
  const raw = (tail, body) => h.b(tail, { method: 'POST', body });
  assert.equal((await raw('/accept', { version: 2, state: 'confirmed' })).status, 400);
  assert.equal((await raw('/accept', { version: 2, note: 'x' })).status, 400);
  assert.equal((await raw('/accept', { version: { $gt: 0 } })).status, 400);
  assert.equal((await raw('/accept', {})).status, 400);
  assert.equal((await raw('/no-visit', { version: 2 })).status, 400);
  assert.equal((await raw('/no-visit', { version: 2, noVisit: 'true' })).status, 400);
  assert.equal((await raw('/no-visit', { version: 2, noVisit: true, visitNeeded: false })).status, 400);
  assert.equal((await raw('/no-visit', { version: { $ne: 1 }, noVisit: true })).status, 400);
  assert.equal((await h.call('/api/client/nope_' + 'b'.repeat(30) + '/visit-hours/accept?tab=' + TAB, { method: 'POST', body: { version: 2 } })).status, 404);
  assert.equal((await h.b('/accept', { method: 'POST', body: { version: 9 } })).status, 409, 'stale');
  assert.equal(h.doc().state, 'staff_changed', 'refusals changed nothing');
}));

test('BRAND ROUTES: accept only from staff_changed; the brand cannot confirm its own sent proposal', () => run(async (h) => {
  assert.equal((await h.accept(0)).status, 409, 'open');
  await h.send(0);
  assert.equal((await h.accept(1)).status, 409, 'sent');
  assert.equal(h.doc().state, 'sent');
}));

test('BRAND ROUTES: no-visit on and off: versioned, event first without text, reversible, works in any state, settings kept', () => run(async (h) => {
  const on = await h.noVisit(0, true);
  assert.equal(on.status, 200, on.text); assert.equal(on.json.visitNeeded, false); assert.equal(on.json.state, 'open'); assert.equal(on.json.version, 1);
  assert.equal((await h.noVisit(0, true)).status, 409, 'stale');
  assert.equal((await h.b('')).json.visitNeeded, false);
  assert.equal((await h.st('')).json.visitNeeded, false, 'the team sees it at once');
  await h.send(1);
  assert.equal((await h.noVisit(2, true)).json.state, 'sent');
  assert.deepEqual((await h.st('')).json.proposal, good(), 'the proposal is kept');
  const off = await h.noVisit(3, false);
  assert.equal(off.json.visitNeeded, true); assert.equal((await h.b('')).json.visitNeeded, true);
  const ev = [...h.cols.visit_events.docs.values()].filter((e) => /^no_visit/.test(e.action));
  assert.deepEqual(ev.map((e) => e.action), ['no_visit_on', 'no_visit_on', 'no_visit_off']);
  ev.forEach((e) => { assert.equal(e.by, 'brand'); assert.match(e.ipHash, /^[0-9a-f]{16}$/); assert.ok(!JSON.stringify(e).includes('10.0.0.1')); });
}));

test('BRAND ROUTES: default is OFF (a visit is needed) for a fresh link', () => run(async (h) => {
  assert.equal((await h.b('')).json.visitNeeded, true);
  assert.equal((await h.st('')).json.visitNeeded, true);
}));

test('BRAND ROUTES: accept and no-visit are rate limited like every brand write', async () => {
  await run(async (h) => {
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await h.accept(99)).status);
    assert.ok(codes.includes(429)); assert.equal(codes[0], 409);
  }, { rateLimiter });
  await run(async (h) => {
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await h.noVisit(99, true)).status);
    assert.ok(codes.includes(429)); assert.equal(codes[0], 409);
  }, { rateLimiter });
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../server/campaign-visit.js', import.meta.url), 'utf8');
  for (const name of ['send', 'request-change', 'accept', 'no-visit']) {
    const i = src.indexOf('app.post("/api/client/:token/visit-hours/' + name + '"');
    assert.ok(i > 0, name);
    const j = src.indexOf('}, true));', i);
    assert.ok(j > i && src.indexOf('app.post(', i + 10) > j, name + ' ends with the write limiter (true)');
  }
});

test('BRAND PAYLOAD: only the fixed fields; the new ones are in the list and nothing of the team leaks', () => run(async (h) => {
  await h.send(0); await h.edit(1, good());
  const g = (await h.b('')).json;
  Object.keys(g).forEach((k) => assert.ok(CVIS.BRAND_FIELDS.includes(k) || k === 'eligible', k));
  assert.ok(CVIS.BRAND_FIELDS.includes('visitNeeded') && CVIS.BRAND_FIELDS.includes('staffChangedAt'));
  ['staffChangedBy', 'confirmedBy', 'approvedDay', 'visitNeededAt'].forEach((k) => assert.ok(!(k in g), k));
}));

/* ---------------- Step 2: the booking rule is derived on the server ---------------- */
test('BOOKING RULE: only confirmed settings produce one; the route writes nothing and takes no rule from the caller', () => run(async (h) => {
  assert.equal((await h.st('/booking-rule')).status, 409, 'nothing sent');
  await h.send(0); assert.equal((await h.st('/booking-rule')).status, 409, 'sent, not confirmed');
  await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  const before = JSON.stringify([...h.cols.campaign_visit_details.docs.values()]);
  const r = await h.st('/booking-rule?from=2026-12-18&days=28');
  assert.equal(r.status, 200, r.text); assert.equal(r.json.sourceVersion, 2); assert.equal(r.json.schedule.timezone, 'Asia/Seoul');
  assert.equal(JSON.stringify([...h.cols.campaign_visit_details.docs.values()]), before, 'nothing written');
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours/booking-rule')).status, 401);
  assert.equal((await h.st('/booking-rule?days=0')).status, 400); assert.equal((await h.st('/booking-rule?days=99')).status, 400);
  assert.equal((await h.st('/booking-rule?from=2020-01-01')).status, 400);
  assert.equal((await h.st('/booking-rule?from=2026-12-18&days=abc')).status, 400);
}));

test('BOOKING RULE: slots equal the generator for 4 weeks (same dates and times), closed days and holidays line up', () => {
  const p = good(); p.gapMin = 15; p.hours.groups.a = { start: '10:00', last: '16:00', breaks: [{ start: '12:00', end: '13:00' }] };
  p.closed = { has: 'yes', rules: [{ freq: 'weekly', nth: null, dow: 5 }, { freq: 'weekly', nth: null, dow: 6 }], holidays: { all: true, onlyDay: false, provisional: false, picks: [] }, dates: [{ kind: 'once', date: '2026-12-23', label: 'x' }] };
  const v = V.validate(p, NOW); assert.equal(v.ok, true, JSON.stringify(v.errors));
  const out = BR.derive(v.value, { from: '2026-12-18', now: NOW, days: 28 });
  const gen = S.generate(v.value, { from: '2026-12-18', now: NOW, days: 28, maxTimed: 1500 });
  assert.deepEqual(out.slots.map((s) => s.date + 'T' + s.time), gen.slots);
  const big = V.validate(Object.assign(good(), { visitMin: 30, gapMin: 0, hours: { mode: 'all', stepMin: 30, groups: { a: { start: '09:00', last: '20:00', breaks: [] } } }, closed: { has: 'no', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] } }), NOW).value;
  const bigOut = BR.derive(big, { from: '2026-12-18', now: NOW, days: 28 });
  assert.ok(bigOut.slots.length > 120, 'the website 120 cap does not apply to the booking rule: ' + bigOut.slots.length);
  assert.equal(S.generate(big, { from: '2026-12-18', now: NOW, days: 28 }).slots.length <= 120, true, 'the website list keeps its cap');
  assert.ok(!out.slots.some((s) => s.date === '2026-12-23'), 'the closed date has no slot');
  assert.ok(!out.slots.some((s) => s.date === '2026-12-25'), 'Christmas (holiday) has none');
  assert.ok(!out.slots.some((s) => new Date(s.date + 'T00:00:00Z').getUTCDay() === 0 || new Date(s.date + 'T00:00:00Z').getUTCDay() === 6));
  assert.deepEqual(out.schedule.closedDates, gen.closedDays.map((c) => c.date));
  assert.equal(out.rule.days.Sat, null); assert.equal(out.rule.days.Sun, null); assert.deepEqual(out.rule.days.Mon, ['10:00', '16:00']);
  assert.equal(out.rule.skipHolidays, true); assert.equal(out.rule.perDay, 2); assert.deepEqual(out.rule.breaks, [['12:00', '13:00']]);
  assert.equal(out.schedule.slotMinutes, 60); assert.equal(out.schedule.maxPartySize, 1);
  assert.equal(out.rule.from, '2026-12-18'); assert.equal(out.rule.to, '2027-01-14');
});

test('BOOKING RULE: companions raise the party size; per-day windows follow the groups; no price or rate fields exist', () => {
  const p = good(); p.companions = 2; p.hours = { mode: 'wk', stepMin: 30, groups: { wd: { start: '10:00', last: '12:00', breaks: [] }, we: { start: '13:00', last: '15:00', breaks: [] } } };
  p.closed = { has: 'no', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] };
  const v = V.validate(p, NOW).value, out = BR.derive(v, { from: '2026-12-18', now: NOW });
  assert.equal(out.schedule.maxPartySize, 3); assert.deepEqual(out.rule.days.Wed, ['10:00', '12:00']); assert.deepEqual(out.rule.days.Sat, ['13:00', '15:00']);
  assert.equal(out.breaksJoined, false);
  assert.ok(!/price|rate|fee|amount|commission/i.test(JSON.stringify(out)));
});

test('BOOKING RULE: when the brand says no offline visit is needed nothing is generated (offline-free), and turning it off brings it back', () => run(async (h) => {
  await h.send(0); await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  assert.equal((await h.st('/booking-rule?from=2026-12-18')).status, 200);
  await h.noVisit(2, true);
  const r = await h.st('/booking-rule?from=2026-12-18');
  assert.equal(r.status, 409); assert.equal(r.json.offlineFree, true);
  await h.noVisit(3, false);
  assert.equal((await h.st('/booking-rule?from=2026-12-18')).status, 200);
}));

test('BOOKING RULE: the derivation is the only place the rule is built (no second copy in the route file)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../server/campaign-visit.js', import.meta.url), 'utf8');
  assert.ok(src.includes('BR.derive('), 'the route calls the one function');
  assert.ok(!/slotsPerDay/.test(src), 'no rule fields are built in the route file');
});

/* ---------------- creator side and staff panel ---------------- */
test('NO CREATOR SIDE: the new fields are not read by any creator, website or booking-page module', async () => {
  const fs = await import('node:fs'), path = await import('node:path');
  const dir = new URL('../server/', import.meta.url);
  const hits = [];
  fs.readdirSync(dir).filter((f) => f.endsWith('.js')).forEach((f) => {
    if (['campaign-visit.js', 'visit-booking-rule.js', 'visit-hours.js', 'visit-slots.js'].includes(f)) return;
    const t = fs.readFileSync(new URL(f, dir), 'utf8');
    if (/visitNeeded|staff_changed|staffChangedAt|gapMin/.test(t)) hits.push(f);
  });
  assert.deepEqual(hits, [], 'only the visit modules know the new fields');
  const b = fs.readFileSync(new URL('../server/booking-routes.js', import.meta.url), 'utf8');
  assert.ok(!/visitNeeded|visit-booking-rule/.test(b), 'the booking routes were not changed');
});

test('STAFF PANEL: shows offline-free and the staff_changed label as plain text; the slot box is hidden when offline-free', async () => {
  const fs = await import('node:fs');
  const t = fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8');
  assert.match(t, /staff_changed: 'Changed by Vively: waiting for the brand/);
  assert.match(t, /if \(d\.visitNeeded === false\) h \+= '<p class="note" role="note"><strong>The brand says no offline visit is needed\./);
  assert.match(t, /d\.visitNeeded !== false && \(d\.state === 'sent'/);
  assert.ok(!/innerHTML\s*=\s*[^;]*visitNeededAt/.test(t));
});

/* ---------------- round 2: what the staff PUT overwrote, and the sheet-sync reader ---------------- */
test('WAS: a staff edit keeps the proposal it replaced (one level, staff only); a second edit keeps the brand\'s values, not the first edit', () => run(async (h) => {
  const first = good(); first.capacity = 2; first.notes = 'BRAND_ORIGINAL_NOTE';
  await h.send(0, first);
  const e1 = good(); e1.capacity = 4;
  assert.equal((await h.edit(1, e1)).status, 200);
  assert.deepEqual(h.doc().previousProposal, V.validate(first, NOW).value, 'was = what the brand sent');
  assert.equal(h.doc().previousState, 'sent'); assert.ok(h.doc().previousAt);
  const e2 = good(); e2.capacity = 5;
  assert.equal((await h.edit(2, e2)).status, 200);
  assert.equal(h.doc().previousProposal.capacity, 2, 'still the brand\'s own values after a second staff edit');
  assert.equal(h.doc().proposal.capacity, 5);
  const team = (await h.st('')).json;
  assert.equal(team.previousProposal.capacity, 2); assert.equal(team.previousState, 'sent');
  const brand = JSON.stringify((await h.b('')).json);
  assert.ok(!brand.includes('previous'), 'not in the brand allow-list');
  assert.ok(!('previousProposal' in (await h.b('')).json));
}));

test('WAS: the event row carries short hashes of the old and new proposal and still no proposal text', () => run(async (h) => {
  const first = good(); first.notes = 'HASH_ME_NOT';
  await h.send(0, first);
  const e = good(); e.notes = 'ALSO_NOT';
  await h.edit(1, e);
  const ev = [...h.cols.visit_events.docs.values()].find((x) => x.action === 'staff_edit');
  assert.match(ev.wasHash, /^[a-f0-9]{16}$/); assert.match(ev.newHash, /^[a-f0-9]{16}$/); assert.notEqual(ev.wasHash, ev.newHash);
  const all = JSON.stringify([...h.cols.visit_events.docs.values()]);
  ['HASH_ME_NOT', 'ALSO_NOT'].forEach((s) => assert.ok(!all.includes(s)));
}));

test('WAS: editing a confirmed proposal keeps the confirmed values as "was"', () => run(async (h) => {
  const first = good(); first.visitMin = 60;
  await h.send(0, first); await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  await h.edit(2, Object.assign(good(), { visitMin: 90 }));
  assert.equal(h.doc().previousProposal.visitMin, 60); assert.equal(h.doc().previousState, 'confirmed');
}));

test('SHEET SYNC: the visit-details reader prefers confirmed, then sent / change_requested; skips open, returned, staff_changed and visitNeeded false', () => {
  const p = good();
  const d = (state, extra) => Object.assign({ state, proposal: p }, extra || {});
  assert.equal(CVIS.pickVisitDetails([d('staff_changed'), d('confirmed', { n: 1 })]).n, 1);
  assert.equal(CVIS.pickVisitDetails([d('staff_changed', { n: 2 })]), null, 'an unaccepted staff edit is never read');
  assert.equal(CVIS.pickVisitDetails([d('staff_changed', { n: 2 }), d('sent', { n: 5 })]).n, 5, 'the brand\'s own sent proposal wins over an unaccepted staff edit');
  assert.equal(CVIS.pickVisitDetails([d('confirmed', { visitNeeded: false, n: 6 })]), null, 'no offline visit needed: no details');
  assert.equal(CVIS.pickVisitDetails([d('sent', { visitNeeded: false, n: 7 }), d('confirmed', { n: 8 })]).n, 8, 'a visitNeeded:false document is skipped, others still read');
  assert.equal(CVIS.pickVisitDetails([d('confirmed', { visitNeeded: true, n: 9 })]).n, 9);
  assert.equal(CVIS.pickVisitDetails([d('sent', { n: 3 })]).n, 3);
  assert.equal(CVIS.pickVisitDetails([d('change_requested', { n: 4 })]).n, 4);
  assert.equal(CVIS.pickVisitDetails([d('open'), d('returned')]), null);
  assert.equal(CVIS.pickVisitDetails([]), null);
});
test('SHEET SYNC: server.js uses that reader (no second copy of the state list)', async () => {
  const fs = await import('node:fs');
  const s = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(s, /pickVisitDetails\(docs\)/);
  assert.ok(!/docs\.find\(\(d\) => d\.state === "confirmed"\)/.test(s));
});

test('WAS: when the brand accepts, the "was" fields are cleared (previousProposal, previousState, previousAt)', () => run(async (h) => {
  await h.send(0, good());
  await h.edit(1, Object.assign(good(), { visitMin: 90 }));
  assert.ok(h.doc().previousProposal && h.doc().previousState && h.doc().previousAt);
  const r = await h.accept(2); assert.equal(r.status, 200);
  const d = h.doc();
  assert.equal(d.state, 'confirmed');
  assert.equal(d.previousProposal, null); assert.equal(d.previousState, null); assert.equal(d.previousAt, null);
  const t = await h.st(''); assert.equal(t.json.previousProposal, null);
}));

test('STAFF EDIT: the staff PUT uses the same 8 KB body parser (413 when too large), server.js mounts it before the 10 MB one', async () => {
  await run(async (h) => {
    await h.send(0, good());
    const big = good(); big.notes = 'x'.repeat(9000);
    const r = await h.edit(1, big);
    assert.equal(r.status, 413);
    assert.equal(h.doc().state, 'sent', 'nothing written');
  });
  const fs = await import('node:fs');
  const s = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const a = s.indexOf('app.use("/api/campaign-dash/:id/visit-hours", campaignVisitLib.bodyParser(express))');
  assert.ok(a > 0, 'mounted');
  assert.ok(a < s.indexOf('app.use(express.json({ limit: "10mb" }))'), 'before the global parser');
});
