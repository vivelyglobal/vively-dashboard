import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { runPage, pageScript, ROOT } from './helpers/client-page.mjs';

/* Campaign dashboard, slices 1 and 2: what a brand may receive (handles only), the team
   view, the Edit tab, and the page itself. Fake collections, no network, sample data only.
   The status / visit / content rules come out of the real server.js, as in
   client-views.test.mjs, so the shipping rules are what is under test. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CD = require('../server/campaign-dash.js');
const F = require('../server/campaign-fields.js');

const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx0 = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx0);
const real = ctx0.api;
const helpers = { statusOf: real.partnerStatusOf, visitSlot: real.partnerVisitSlot, contentUrl: real.partnerContentUrl, safeUrl: real.partnerSafeUrl };

/* ---------------- fixture: a sentinel in every personal field ---------------- */
const SENT = [];
const S = (label) => { const v = 'SENT_' + label + '_' + crypto.randomBytes(3).toString('hex'); SENT.push(v); return v; };
const CAMP = 'cmp_dash';
/* nationality values are real words (they must map to a region) but the sentinel rides next to them */
function fixture() {
  SENT.length = 0;
  const people = [
    ['@sample_apple', 'Korea', 12400, 'Reel'], ['@sample_banana', 'Japan', 8300, 'Stories'], ['@sample_cherry', 'Korea', 21000, 'Reel'],
    ['@sample_damson', 'Philippines', 5600, ''], ['@sample_elder', 'Thailand', 15800, ''], ['@sample_fig', 'France', 9700, 'Photo'],
    ['@sample_grape', 'Korea', 7000, '']
  ];
  const creators = [], participants = [], socialContent = [];
  people.forEach(([handle, nat, followers, fmt], i) => {
    const id = 'cr' + i;
    creators.push({ id, handle, followers, nationality: nat, name: S('name' + i), email: S('email' + i) + '@example.test', contact: S('phone' + i),
      kakao: S('kakao' + i), gender: S('gender' + i), address: S('address' + i), residence: S('residence' + i), otherSns: 'TikTok ' + S('tt' + i),
      payout: { bank: S('bank' + i), number: S('bankno' + i) }, notes: S('notes' + i) });
    participants.push({ id: 'p' + i, campaignId: CAMP, creatorId: id, stage: i < 2 ? 'live' : 'confirmed', importedStatus: i < 2 ? 'Uploaded' : 'Confirmed',
      confirmedVisitAt: '2026-12-0' + (i + 1) + ' 14:00', headcount: '2', fullName: S('pfull' + i), contact: S('pcontact' + i), address: S('paddr' + i),
      nationality: nat, otherSns: 'YouTube ' + S('pyt' + i), formNotes: S('formNotes' + i), appliedAt: '2026-11-3' + (i % 2) + 'T10:00:00Z' });
    if (i < 2) socialContent.push({ participantId: 'p' + i, url: 'https://www.instagram.com/reel/abc' + i + 'xyz/', postedAt: '2026-12-0' + (i + 3),
      format: fmt, views: 1000 * (i + 1), likes: 100, comments: 10, shares: 50 * (i + 1), caption: S('caption' + i) });
  });
  return { campaigns: [{ id: CAMP, brand: S('brand'), name: 'Sample Cafe Moon', kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2026-12-31',
    targetCreators: 10, brief: S('brief'), deliverables: 'Reel', venue: S('venue'), partner: S('partner'), fee: S('fee') }], creators, participants, socialContent,
  settings: { secret: S('secret') } };
}
const forbiddenKeys = ['fullName', 'name', 'email', 'phone', 'contact', 'kakao', 'gender', 'nationality', 'address', 'residence', 'country', 'payout', 'notes', 'formNotes', 'region'];
const keysDeep = (x, out = new Set()) => { if (Array.isArray(x)) x.forEach((v) => keysDeep(v, out)); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { out.add(k); keysDeep(v, out); } return out; };

/* ================= fields ================= */
test('FIELDS: a nationality becomes one of four region keys, and anything unknown is "other"', () => {
  assert.equal(F.regionOf('South Korean'), 'ea');
  assert.equal(F.regionOf(' Japan '), 'ea');
  assert.equal(F.regionOf('philippines'), 'sea');
  assert.equal(F.regionOf('The Philippines'), 'sea');
  assert.equal(F.regionOf('France'), 'eu');
  assert.equal(F.regionOf('Exampleland'), 'other');
  assert.equal(F.regionOf(''), 'other');
  assert.equal(F.regionOf(null), 'other');
  assert.equal(F.regionOf('<script>'), 'other');
});

test('FIELDS: brand region groups under 5 are combined; a combined group still under 5 takes the smallest shown group; too few shows nothing', () => {
  const g = (c, merge) => F.regionGroups(c, merge);
  assert.equal(F.BRAND_MIN_GROUP, 5);
  assert.deepEqual(g({ ea: 7, sea: 5, eu: 1, other: 1 }, true), [['ea', 7], ['other', 7]],
    'the rest is 2, under 5, so the smallest shown group (5) joins it: nobody can subtract a small group out');
  assert.deepEqual(g({ ea: 7, sea: 6, eu: 3, other: 1 }, true), [['ea', 7], ['other', 10]]);
  assert.deepEqual(g({ ea: 7, sea: 6, eu: 3, other: 2 }, true), [['ea', 7], ['sea', 6], ['other', 5]], 'a pooled group of 5 is shown as it is');
  assert.deepEqual(g({ ea: 4, sea: 1 }, true), [], 'nothing is large enough');
  assert.deepEqual(g({ ea: 6 }, true), [['ea', 6]]);
  assert.deepEqual(g({ ea: 3, other: 6, eu: 1 }, true), [], 'everything pooled into one group says nothing, so nothing is shown');
  assert.deepEqual(g({ ea: 8, other: 6, eu: 1 }, true), [['ea', 8], ['other', 7]], 'a small group joins an existing "other", never a second "other" row');
  assert.deepEqual(g({ ea: 5, other: 4, eu: 1 }, true), [['ea', 5], ['other', 5]]);
  /* the team sees every group as it is */
  assert.deepEqual(g({ ea: 5, sea: 3, eu: 1, other: 1 }, false), [['ea', 5], ['sea', 3], ['eu', 1], ['other', 1]]);
  /* the sum always equals the input total, so nothing is lost or invented */
  for (const c of [{ ea: 7, sea: 5, eu: 1, other: 1 }, { ea: 6, sea: 1, eu: 1, other: 1 }, { ea: 5, sea: 5, eu: 2, other: 2 }, { ea: 3, sea: 3 }]) {
    const total = Object.values(c).reduce((a, b) => a + b, 0), out = g(c, true);
    if (out.length) assert.equal(out.reduce((a, x) => a + x[1], 0), total, JSON.stringify(c));
    out.forEach((x) => assert.ok(x[1] >= 5, 'a group under 5 was shown: ' + JSON.stringify(c)));
  }
  assert.equal(F.regionOf('United States'), 'am'); assert.equal(F.regionOf('Indian'), 'sa');
  for (const [n, k] of [['Australia', 'oc'], ['New Zealander', 'oc'], ['Türkiye', 'me'], ['Turkish', 'me'], ['UAE', 'me'], ['Saudi', 'me'], ['Nigerian', 'af'], ['South Africa', 'af'], ['Egypt', 'af'], ['Kazakhstan', 'other'], ['Exampleland', 'other']]) assert.equal(F.regionOf(n), k, n);
  assert.deepEqual([...F.REGION_KEYS], ['ea', 'sea', 'eu', 'am', 'sa', 'oc', 'me', 'af', 'other']);
});

test('FIELDS: other SNS text gives platform NAMES only (never a handle, link or number), formats come from a fixed list', () => {
  assert.deepEqual(F.snsPlatforms('TikTok: sample_user_tt, 010-1234-5678'), ['TikTok']);
  assert.deepEqual(F.snsPlatforms('https://www.youtube.com/@someone and my blog'), ['YouTube', 'Blog']);
  assert.deepEqual(F.snsPlatforms('whatever.example/me'), ['Other']);
  assert.deepEqual(F.snsPlatforms(''), []);
  assert.deepEqual(F.snsPlatforms(undefined), []);
  for (const t of ['TikTok: SENT_x_abc', 'see 010-0000-0000', 'mail@example.test']) F.snsPlatforms(t).forEach((n) => assert.ok(/^[A-Za-z ]+$/.test(n) && !/SENT|\d|@/.test(n)));
  assert.deepEqual(F.contentFormats('Reel, stories'), ['Reel', 'Story']);
  assert.deepEqual(F.contentFormats('something else SENT_x'), ['Other']);
  assert.deepEqual(F.contentFormats(''), []);
});

test('FIELDS: numbers must be whole and in range; virality is shares divided by views', () => {
  assert.deepEqual(F.metricsOf({ views: 100, likes: 5, comments: '2', shares: 10 }), { views: 100, likes: 5, comments: 2, shares: 10 });
  assert.deepEqual(F.metricsOf({ views: 100 }), { views: 100, likes: 0, comments: 0, shares: 0 }, 'blank reactions default to 0 once views exist');
  assert.equal(F.metricsOf({ views: 0, likes: 5 }), null, 'no views means not measured');
  assert.equal(F.metricsOf({ views: -5 }), null);
  assert.equal(F.metricsOf({ views: 2e9 }), null);
  assert.equal(F.metricsOf({ views: 100, likes: 'x' }), null);
  assert.equal(F.metricsOf(null), null);
  assert.equal(F.virality({ views: 200, shares: 10 }), 5);
  assert.equal(F.virality({ views: 0, shares: 10 }), null);
  assert.equal(F.virality(null), null);
});

/* ================= brand payload: the leak tests ================= */
test('LEAK (brand payload): no name, email, phone, Kakao, gender, nationality, address or residence, in a value or as a key', () => {
  const db = fixture();
  const view = CV.buildClientView(db, CAMP, helpers);
  const json = JSON.stringify(view);
  assert.ok(SENT.length > 60, 'the fixture plants a sentinel in every field (' + SENT.length + ')');
  for (const s of SENT) assert.ok(!json.includes(s), 'sentinel leaked: ' + s);
  /* the fixture nationalities are real words; none of them is in the payload */
  for (const w of ['Korea', 'Japan', 'Philippines', 'Thailand', 'France']) assert.ok(!json.includes(w), 'a nationality reached the brand: ' + w);
  const keys = keysDeep({ rows: view.rows, regions: view.regions, counts: view.counts });
  for (const k of forbiddenKeys) assert.ok(!keys.has(k), 'a personal-detail key exists in the brand payload: ' + k);
  /* the allowed strings really are there, so the test is not vacuous */
  assert.ok(json.includes('@sample_apple') && json.includes('Sample Cafe Moon'));
  assert.equal(view.rows.length, 7);
  view.rows.forEach((r) => assert.deepEqual(Object.keys(r).sort(), [...CV.CLIENT_ROW_FIELDS].sort()));
  assert.deepEqual(Object.keys(view).sort(), ['campaign', 'counts', 'regions', 'rows']);
  assert.deepEqual(Object.keys(view.campaign).sort(), [...CV.CLIENT_CAMPAIGN_FIELDS].sort());
  assert.ok(!('brand' in view.campaign) && !('brief' in view.campaign) && !('venue' in view.campaign), 'brand name, brief and venue are team-only');
});

test('LEAK (brand payload): other SNS is platform names and nothing else; metrics are four whole numbers', () => {
  const view = CV.buildClientView(fixture(), CAMP, helpers);
  view.rows.forEach((r) => {
    assert.ok(Array.isArray(r.otherSns) && r.otherSns.every((n) => /^[A-Za-z]+$/.test(n)), JSON.stringify(r.otherSns));
    if (r.metrics) { assert.deepEqual(Object.keys(r.metrics), ['views', 'likes', 'comments', 'shares']); Object.values(r.metrics).forEach((v) => assert.ok(Number.isInteger(v))); }
  });
  const apple = view.rows.find((r) => r.handle === '@sample_apple');
  assert.deepEqual(apple.otherSns, ['YouTube']);
  assert.deepEqual(apple.contentTypes, ['Reel']);
  assert.deepEqual(apple.metrics, { views: 1000, likes: 100, comments: 10, shares: 50 });
  assert.equal(apple.followers, 12400);
  assert.equal(apple.postedDate, '2026-12-03');
});

test('REGIONS (brand): counted server-side with the small-group rule; no row carries a region or nationality', () => {
  const db = fixture();
  /* 3 Korea, 1 Japan (ea = 4), 1 Philippines + 1 Thailand (sea = 2), 1 France (eu = 1) */
  const brand = CV.buildClientView(db, CAMP, helpers);
  assert.deepEqual(brand.regions, [], 'ea 4, sea 2, eu 1: no group reaches 5, so nothing is shown');
  brand.regions.forEach((g) => assert.ok(g.count >= 5, 'a group under 5 reached the brand'));
  brand.rows.forEach((r) => { assert.ok(!('region' in r) && !('nationality' in r)); });
  /* the team gets every group */
  const team = CD.buildTeamView(db, CAMP, helpers);
  assert.deepEqual(team.regions, [{ key: 'ea', count: 4 }, { key: 'sea', count: 2 }, { key: 'eu', count: 1 }]);
  /* changing one hidden creator must not let a brand read a small group: 6 creators in 2+2+2 shows nothing */
  const small = fixture();
  small.participants = small.participants.slice(0, 6);
  small.creators.forEach((c, i) => { c.nationality = ['Korea', 'Korea', 'Japan', 'Japan', 'France', 'France', 'x'][i]; });
  small.participants.forEach((p, i) => { p.nationality = small.creators[i].nationality; });
  assert.deepEqual(CV.buildClientView(small, CAMP, helpers).regions, []);
});

test('BRAND payload: a delivery campaign says so; rows still carry no visit data the team did not set', () => {
  const db = fixture(); db.campaigns[0].kind = 'Product Delivery / Seeding';
  assert.equal(CV.buildClientView(db, CAMP, helpers).campaign.type, 'delivery');
  db.campaigns[0].kind = 'Offline Visit';
  assert.equal(CV.buildClientView(db, CAMP, helpers).campaign.type, 'offline');
  db.campaigns[0].kind = '';
  assert.equal(CV.buildClientView(db, CAMP, helpers).campaign.type, 'offline');
});

/* ================= team payload ================= */
test('TEAM payload: the same creators in the same order as the brand, plus full details, plus every region group', () => {
  const db = fixture();
  const brand = CV.buildClientView(db, CAMP, helpers), team = CD.buildTeamView(db, CAMP, helpers);
  assert.deepEqual(team.rows.map((r) => r.handle), brand.rows.map((r) => r.handle));
  assert.deepEqual(team.rows.map((r) => r.visitDate), brand.rows.map((r) => r.visitDate));
  const first = team.rows[0];
  assert.ok(first.fullName.startsWith('SENT_pfull0'), 'the team sees the full name');
  assert.ok(first.email.includes('@example.test') && first.contact.startsWith('SENT_pcontact0') && first.nationality === 'Korea');
  assert.ok(first.snsText.startsWith('YouTube SENT_pyt0'), 'the team sees the full SNS text');
  assert.equal(team.campaign.id, CAMP);
  assert.ok(team.campaign.brief.startsWith('SENT_brief') && team.campaign.venue.startsWith('SENT_venue'));
  /* but never a bank detail, a fee or the workspace settings */
  const json = JSON.stringify(team);
  for (const s of SENT.filter((x) => /^SENT_(bank|bankno|fee|secret|partner)\d*_/.test(x))) assert.ok(!json.includes(s), 'team payload leaked ' + s);
  assert.equal(CD.buildTeamView({ campaigns: [{ id: 'a' }, { id: 'a' }], creators: [], participants: [] }, 'a', helpers), null, 'duplicate id fails closed');
  assert.equal(CD.buildTeamView(db, 'nope', helpers), null);
});

/* ================= team routes, fake deps ================= */
function fakeAuditClient(log) {
  return { db: () => ({ collection: (n) => ({ insertOne: async (d) => { log.push({ col: n, doc: structuredClone(d) }); if (log.order) log.order.push('audit'); return {}; } }) }) };
}
async function teamHarness(opts) {
  opts = opts || {};
  let db = opts.db || fixture(), revision = 7;
  const audit = [], saves = [];
  if (opts.order) audit.order = opts.order;
  const dash = CD.createCampaignDash({
    MONGODB_URI: opts.noDb ? '' : 'fake://', MONGODB_DB: 't', getMongoClient: async () => (opts.auditDown ? null : fakeAuditClient(audit)),
    loadWorkspaceDoc: async () => ({ db, revision, savedAt: '2026-12-09T01:00:00Z', settings: { keep: 'me' } }),
    saveWorkspaceDoc: async (body) => { saves.push(structuredClone(body)); if (opts.order) opts.order.push('save'); if (opts.casFail) return { status: 409, json: { error: 'saved elsewhere', revision: 99 } }; revision++; return { status: 200, json: { ok: true, savedAt: 'x', revision } }; },
    requireStaff: (handler) => async (req, res) => {
      const u = req.headers['x-test-user'];
      if (!u) return res.status(401).json({ error: 'Sign in' });
      if (u !== 'staff') return res.status(403).json({ error: 'No' });
      req.session = { email: 'staff-person@example.test' };
      return handler(req, res);
    },
    helpers, pageFile: ROOT + 'client.html', log: { error() {}, warn() {}, log() {} }, now: () => Date.parse('2026-12-09T02:00:00Z')
  });
  const app = express(); app.use(express.json()); dash.mount(app);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, o) => {
    o = o || {};
    const r = await fetch(base + path, { method: o.method || 'GET', headers: Object.assign({ 'content-type': 'application/json' }, o.user === false ? {} : { 'x-test-user': o.user || 'staff' }), body: o.body ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* page */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  return { call, audit, saves, getDb: () => db, rev: () => revision, close: () => server.close() };
}

test('TEAM routes: 401 without a session, 403 for a signed-in non-staff account, for every route', async () => {
  const h = await teamHarness();
  try {
    for (const [method, path, body] of [['GET', '/api/campaign-dash/' + CAMP], ['PUT', '/api/campaign-dash/' + CAMP + '/details', { revision: 7, brief: 'x' }],
      ['POST', '/api/campaign-dash/' + CAMP + '/export-log', { kind: 'csv', rows: 1 }]]) {
      assert.equal((await h.call(path, { method, body, user: false })).status, 401, method + ' ' + path);
      assert.equal((await h.call(path, { method, body, user: 'other' })).status, 403, method + ' ' + path);
    }
    assert.equal(h.saves.length, 0, 'a refused call saved nothing');
    assert.equal(h.audit.length, 0);
  } finally { h.close(); }
});

test('TEAM routes: GET returns the team payload with the edit block and no-store headers; bad and unknown ids are 404', async () => {
  const h = await teamHarness();
  try {
    const r = await h.call('/api/campaign-dash/' + CAMP);
    assert.equal(r.status, 200);
    assert.equal(r.json.team, true); assert.equal(r.json.revision, 7);
    assert.deepEqual(r.json.edit.fields, ['brief', 'deliverables', 'start', 'end', 'venue', 'target', 'websiteCampaignId']);
    assert.match(r.json.edit.note, /dashboard record only/i);
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await h.call('/api/campaign-dash/nope')).status, 404);
    assert.equal((await h.call('/api/campaign-dash/' + encodeURIComponent('a b'))).status, 404);
    assert.equal((await h.call('/api/campaign-dash/' + 'x'.repeat(130))).status, 404);
  } finally { h.close(); }
});

test('TEAM routes: no database means 503, not a crash', async () => {
  const h = await teamHarness({ noDb: true });
  try {
    assert.equal((await h.call('/api/campaign-dash/' + CAMP)).status, 503);
    assert.equal((await h.call('/api/campaign-dash/' + CAMP + '/details', { method: 'PUT', body: { revision: 7, brief: 'x' } })).status, 503);
  } finally { h.close(); }
});

test('TEAM page: /campaign/<id> serves client.html with no-store, no-referrer, no framing and a CSP that allows only this origin', async () => {
  const h = await teamHarness();
  try {
    const r = await h.call('/campaign/' + CAMP, { user: false });
    assert.equal(r.status, 200);
    assert.equal(r.text, fs.readFileSync(ROOT + 'client.html', 'utf8'));
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/); assert.match(csp, /script-src 'self' 'unsafe-inline'/); assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /form-action 'none'/);
    /* one outside host, for campaign pictures only */
    assert.match(csp, /img-src 'self' https:\/\/res\.cloudinary\.com;/);
    assert.ok(!/https?:/.test(csp.replace('https://res.cloudinary.com', '')), 'the policy names no other outside address');
    for (const s of SENT) assert.ok(!r.text.includes(s));
  } finally { h.close(); }
});

/* ---- edit ---- */
const good = () => ({ revision: 7, brief: 'Show the new menu.', deliverables: '1 Reel', start: '2026-12-02', end: '2026-12-30', venue: '1 Example-ro, Seoul', target: 12 });
const put = (h, body) => h.call('/api/campaign-dash/' + CAMP + '/details', { method: 'PUT', body });

test('EDIT: a valid edit changes only the dashboard campaign record, keeps the settings, bumps the revision, and writes one audit row without the values', async () => {
  const h = await teamHarness();
  try {
    const before = structuredClone(h.getDb());
    const r = await put(h, good());
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true); assert.equal(r.json.revision, 8); assert.equal(r.json.audited, true);
    assert.equal(h.saves.length, 1);
    const saved = h.saves[0];
    assert.equal(saved.revision, 7, 'the save carries the revision that was read, so a concurrent save is caught');
    assert.deepEqual(saved.settings, { keep: 'me' }, 'settings are carried through, never emptied');
    const cp = saved.db.campaigns[0];
    assert.equal(cp.brief, 'Show the new menu.'); assert.equal(cp.targetCreators, 12); assert.equal(cp.start, '2026-12-02'); assert.equal(cp.venue, '1 Example-ro, Seoul');
    /* nothing else in the workspace moved */
    assert.deepEqual(saved.db.creators, before.creators); assert.deepEqual(saved.db.participants, before.participants); assert.deepEqual(saved.db.socialContent, before.socialContent);
    const { brief, deliverables, start, end, venue, targetCreators, ...rest } = cp;
    const { brief: b0, deliverables: d0, start: s0, end: e0, venue: v0, targetCreators: t0, ...rest0 } = before.campaigns[0];
    assert.deepEqual(rest, rest0, 'no other campaign field changed');
    assert.equal(h.audit.length, 1);
    assert.equal(h.audit[0].col, 'campaign_audit');
    const a = h.audit[0].doc;
    assert.equal(a.action, 'campaign.details'); assert.equal(a.campaignId, CAMP); assert.equal(a.by, 'staff-person@example.test');
    assert.deepEqual(a.fields.sort(), ['brief', 'deliverables', 'end', 'start', 'targetCreators', 'venue'].sort());
    assert.ok(!JSON.stringify(a).includes('Show the new menu') && !JSON.stringify(a).includes('Example-ro'), 'the audit row holds field names, never the values');
  } finally { h.close(); }
});

test('EDIT: a stale page (wrong or missing revision) gets 409 and nothing is saved', async () => {
  const h = await teamHarness();
  try {
    for (const rev of [6, 8, '7', undefined, null, 7.5]) {
      const body = good(); if (rev === undefined) delete body.revision; else body.revision = rev;
      const r = await put(h, body);
      assert.equal(r.status, 409, String(rev));
      assert.equal(r.json.revision, 7);
    }
    assert.equal(h.saves.length, 0); assert.equal(h.audit.length, 0);
  } finally { h.close(); }
});

test('EDIT: the guarded save refusing (409 from the workspace compare-and-set) is passed back; the attempt row is followed by a "not saved" row', async () => {
  const h = await teamHarness({ casFail: true });
  try {
    const r = await put(h, good());
    assert.equal(r.status, 409);
    assert.deepEqual(h.audit.map((a) => a.doc.action), ['campaign.details', 'campaign.details.not_saved']);
    assert.equal(h.audit[1].doc.status, 409);
  } finally { h.close(); }
});

test('EDIT: every field is checked on the server; a client cannot send a field that is not on the list', async () => {
  const h = await teamHarness();
  try {
    const cases = [
      [{ brief: '' }, 'brief'], [{ brief: '   ' }, 'brief'], [{ brief: 5 }, 'brief'],
      [{ start: '2026-02-31' }, 'start'], [{ start: 'tomorrow' }, 'start'], [{ end: '2026-13-01' }, 'end'],
      [{ start: '2026-12-10', end: '2026-12-01' }, 'end'], [{ end: '2026-11-01' }, 'end'],
      [{ target: 0 }, 'target'], [{ target: -3 }, 'target'], [{ target: 1.5 }, 'target'], [{ target: 'abc' }, 'target'], [{ target: 1e9 }, 'target'], [{ target: [1] }, 'target'],
      [{ venue: 7 }, 'venue'], [{ deliverables: {} }, 'deliverables']
    ];
    for (const [patch, field] of cases) {
      const r = await put(h, Object.assign({ revision: 7 }, patch));
      assert.equal(r.status, 400, JSON.stringify(patch));
      assert.ok(r.json.errors[field], JSON.stringify(patch) + ' -> ' + JSON.stringify(r.json.errors));
    }
    for (const extra of [{ fee: 100 }, { status: 'live' }, { budget: 1 }, { __proto__: { x: 1 }, rate: 5 }, { clientId: 'x' }, { targetCreators: 5 }, { partner: 'x' }]) {
      const body = Object.assign(JSON.parse(JSON.stringify({ revision: 7, brief: 'ok' })), JSON.parse(JSON.stringify(extra)));
      const r = await put(h, body);
      assert.equal(r.status, 400, JSON.stringify(extra));
    }
    assert.equal((await put(h, { revision: 7 })).status, 400, 'nothing to save');
    assert.equal((await put(h, [])).status, 400);
    assert.equal(h.saves.length, 0, 'no refused call saved anything');
    assert.deepEqual(h.getDb().campaigns[0].fee, h.getDb().campaigns[0].fee);
  } finally { h.close(); }
});

test('EDIT: text is cleaned (control characters out, length capped, one line where it should be one line); a change of nothing is not saved', async () => {
  const h = await teamHarness();
  try {
    const long = 'x'.repeat(5000);
    const r = await put(h, { revision: 7, brief: 'A\u0000B\r\nC' + long, venue: 'Line one\nLine two', deliverables: 'a\nb' });
    assert.equal(r.status, 200, r.text);
    const cp = h.saves[0].db.campaigns[0];
    assert.ok(!cp.brief.includes('\u0000') && cp.brief.startsWith('AB\nC') && cp.brief.length === 4000);
    assert.equal(cp.venue, 'Line one Line two'); assert.equal(cp.deliverables, 'a b');
    const same = await put(h, { revision: 8, target: 10 });
    assert.equal(same.status, 200); assert.equal(same.json.unchanged, true);
    assert.equal(h.saves.length, 1, 'an unchanged edit is not a save');
  } finally { h.close(); }
});

test('EDIT: a one-sided date change is checked against the stored other date', async () => {
  const h = await teamHarness();
  try {
    assert.equal((await put(h, { revision: 7, start: '2027-01-01' })).status, 400, 'start after the stored end');
    assert.equal((await put(h, { revision: 7, end: '2026-11-30' })).status, 400, 'end before the stored start');
    assert.equal((await put(h, { revision: 7, end: '2026-12-31' })).json.unchanged, true);
  } finally { h.close(); }
});

test('EDIT: if the audit row cannot be written the edit fails loudly and does NOT persist (no save call, stored campaign untouched)', async () => {
  const h = await teamHarness({ auditDown: true });
  try {
    const before = structuredClone(h.getDb().campaigns[0]);
    const r = await put(h, good());
    assert.equal(r.status, 502);
    assert.match(r.json.error, /nothing was saved/i);
    assert.equal(h.saves.length, 0, 'the workspace save was never called');
    assert.deepEqual(h.getDb().campaigns[0], before, 'the stored campaign is unchanged');
    assert.equal(h.rev(), 7, 'the revision did not move');
  } finally { h.close(); }
});

test('EDIT: the audit row is written before the save is called (order is part of the rule)', async () => {
  const order = [];
  const h = await teamHarness({ order });
  try {
    assert.equal((await put(h, good())).status, 200);
    assert.deepEqual(order, ['audit', 'save']);
  } finally { h.close(); }
});

test('EDIT: an unknown or duplicated campaign id is 404 and nothing is saved', async () => {
  const dup = fixture(); dup.campaigns.push(structuredClone(dup.campaigns[0]));
  const h = await teamHarness({ db: dup });
  try {
    assert.equal((await put(h, good())).status, 404);
    assert.equal((await h.call('/api/campaign-dash/' + CAMP)).status, 404);
    assert.equal((await h.call('/api/campaign-dash/zzz/details', { method: 'PUT', body: good() })).status, 404);
    assert.equal(h.saves.length, 0);
  } finally { h.close(); }
});

test('EXPORT LOG: one audit row per export with the kind and the row count; anything else is refused', async () => {
  const h = await teamHarness();
  try {
    const path = '/api/campaign-dash/' + CAMP + '/export-log';
    assert.equal((await h.call(path, { method: 'POST', body: { kind: 'csv', rows: 7 } })).status, 200);
    assert.equal((await h.call(path, { method: 'POST', body: { kind: 'copy', rows: 0 } })).status, 200);
    for (const bad of [{ kind: 'zip', rows: 1 }, { kind: 'csv' }, { kind: 'csv', rows: -1 }, { kind: 'csv', rows: '3' }, { kind: 'csv', rows: 1e7 }, {}]) assert.equal((await h.call(path, { method: 'POST', body: bad })).status, 400, JSON.stringify(bad));
    assert.equal(h.audit.length, 2);
    assert.deepEqual(h.audit.map((a) => [a.doc.action, a.doc.kind, a.doc.rows, a.doc.by]), [['campaign.export', 'csv', 7, 'staff-person@example.test'], ['campaign.export', 'copy', 0, 'staff-person@example.test']]);
    h.audit.forEach((a) => assert.ok(!/SENT_/.test(JSON.stringify(a.doc)), 'an audit row holds no creator detail'));
  } finally { h.close(); }
  const down = await teamHarness({ auditDown: true });
  try { assert.equal((await down.call('/api/campaign-dash/' + CAMP + '/export-log', { method: 'POST', body: { kind: 'csv', rows: 1 } })).status, 502, 'if the record cannot be written, the answer is a refusal'); } finally { down.close(); }
});

test('VALIDATE (pure): the edit list is exactly seven fields', () => {
  assert.deepEqual([...CD.EDIT_FIELDS], ['brief', 'deliverables', 'start', 'end', 'venue', 'target', 'websiteCampaignId']);
  assert.equal(CD.validateDetails({ revision: 1, brief: 'ok', target: '12' }, {}).patch.targetCreators, 12);
  assert.equal(CD.validateDetails({ revision: 1, target: ' 12 ' }, {}).ok, true);
});

/* ================= the page, against a stub DOM ================= */
const brandPayload = () => {
  const v = CV.buildClientView(fixture(), CAMP, helpers);
  return Object.assign({ ok: true, updatedAt: '2026-12-09T01:00:00Z' }, v);
};

test('PAGE (brand door): fed a payload that WRONGLY carries personal details, the page still draws none of them (screen and CSV matrix)', async () => {
  const dirty = brandPayload();
  const planted = [];
  dirty.rows.forEach((r, i) => {
    Object.assign(r, { fullName: S('pg_full' + i), name: S('pg_name' + i), email: S('pg_mail' + i) + '@example.test', phone: S('pg_phone' + i), contact: S('pg_contact' + i), kakao: S('pg_kakao' + i),
      gender: S('pg_gender' + i), nationality: S('pg_nat' + i), address: S('pg_addr' + i), residence: S('pg_res' + i), snsText: S('pg_sns' + i), submitted: S('pg_sub' + i) });
  });
  dirty.campaign.brand = S('pg_brand'); dirty.campaign.brief = S('pg_brief'); dirty.campaign.venue = S('pg_venue');
  dirty.edit = { fields: ['brief'], note: 'x' };
  dirty.team = true;
  SENT.forEach((s) => { if (/pg_/.test(s)) planted.push(s); });
  assert.ok(planted.length > 80, 'planted ' + planted.length);
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: dirty });
  const text = run.out();
  assert.ok(text.includes('@sample_apple'), 'the page rendered');
  for (const s of planted) assert.ok(!text.includes(s), 'the brand page drew: ' + s);
  assert.ok(!/data-tab="edit"/.test(text), 'a brand never gets an Edit tab, whatever the payload says');
  /* the CSV / copy matrix: brand columns only */
  const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', run.ctx)));
  const flat = JSON.stringify(m);
  for (const s of planted) assert.ok(!flat.includes(s), 'the brand export held: ' + s);
  assert.deepEqual(m[0], ['Status', 'Instagram link', 'Instagram followers', 'Age range', 'Visit date', 'Content link', 'Other active SNS', 'Type of content']);
  assert.equal(m.length, 1 + 7);
  /* the brand door asked only for its own three read addresses (the page, the selection, the visit information), with no cookies, and never loaded the team script */
  assert.equal(run.fetches.length, 3);
  assert.match(run.fetches[0].url, /^\/api\/client\/abcdefgh12345678$/);
  assert.match(run.fetches[1].url, /^\/api\/client\/abcdefgh12345678\/selection$/);
  run.fetches.forEach((f) => { assert.equal(f.init.credentials, 'omit'); assert.ok(!f.init.method || f.init.method === 'GET'); });
});

test('PAGE (brand door): the Creators table has the brand columns only, and the Korean words are there', async () => {
  const en = await runPage({ path: '/c/abcdefgh12345678', payload: brandPayload() });
  const t = en.out();
  for (const w of ['Instagram followers', 'Other active SNS', 'Type of content']) assert.ok(t.includes(w), w);
  for (const w of ['Full name', 'Nationality', 'Email address', 'Phone / Kakao', 'Gender', 'Submission time']) assert.ok(!t.includes(w), 'brand column: ' + w);
  const ko = await runPage({ path: '/c/abcdefgh12345678', payload: brandPayload(), lang: 'ko-KR' });
  const k = ko.out();
  for (const w of ['확정 크리에이터', '인스타그램 팔로워', '캠페인 진행 현황', '방문 일정', '콘텐츠']) assert.ok(k.includes(w), w);
  /* the contact panel's Korean label for its mail link is not a column: remove that one exact phrase only */
  const kc = k.split('이메일 brands@vivelyglobal.com').join('');
  assert.ok(!kc.includes('이름') && !kc.includes('국적') && !kc.includes('이메일'), 'no personal column in Korean either');
});

test('PAGE (brand door): regions come only from the server list; a small group is never recomputed or added on the page', async () => {
  const p = brandPayload(); p.regions = [{ key: 'ea', count: 4 }, { key: 'other', count: 3 }];
  const t = (await runPage({ path: '/c/abcdefgh12345678', payload: p })).out();
  assert.ok(t.includes('East Asia') && t.includes('Other regions') && !t.includes('Southeast Asia'));
  assert.ok(t.includes('Groups under 5 people are combined.'));
  p.regions = [];
  assert.ok((await runPage({ path: '/c/abcdefgh12345678', payload: p })).out().includes('Too few creators to show regions'));
});

test('PAGE: states: bad link (404), busy (429), server error, and an old payload with no regions or new fields still draws', async () => {
  const bad = await runPage({ path: '/c/zzzzzzzzzz', status: 404, payload: { error: 'x' } });
  assert.ok(bad.out().includes('This link is not working'));
  assert.equal((await runPage({ path: '/c/zzzzzzzzzz', status: 429, payload: {} })).out().includes('Too many requests'), true);
  assert.equal((await runPage({ path: '/c/zzzzzzzzzz', status: 500, payload: {} })).out().includes('Something went wrong'), true);
  const old = { ok: true, campaign: { name: 'Old', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 3 },
    counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 }, rows: [{ handle: '@old', igUrl: 'https://www.instagram.com/old/', bucket: 'confirmed', visitDate: '2026-12-05', visitTime: '', people: 1, contentUrl: '' }] };
  const t = (await runPage({ path: '/c/abcdefgh12345678', payload: old })).out();
  assert.ok(t.includes('@old') && t.includes('Too few creators to show regions'));
});

test('PAGE: empty campaign shows empty states, not blanks or NaN', async () => {
  const empty = { ok: true, campaign: { name: 'New', start: '', end: '', status: { key: 'preparing', en: 'Preparing', ko: '준비 중' }, headcount: 0, type: 'offline' }, counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, rows: [], regions: [] };
  const t = (await runPage({ path: '/c/abcdefgh12345678', payload: empty })).out();
  assert.ok(t.includes('No confirmed creators yet') && t.includes('Dates not set') && t.includes('No videos are live yet'));
  assert.ok(!/NaN|undefined|Infinity/.test(t), 'a bad value reached the screen: ' + (t.match(/.{20}(NaN|undefined|Infinity).{20}/) || [''])[0]);
});

test('PAGE: virality is shares divided by views, engagement is likes plus comments plus shares divided by views', async () => {
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: brandPayload() });
  assert.equal(vm.runInContext("virality({ views: 200, likes: 10, comments: 0, shares: 10 })", run.ctx), 5);
  assert.equal(vm.runInContext("engagement({ views: 200, likes: 10, comments: 0, shares: 10 })", run.ctx), 10);
  assert.equal(vm.runInContext("virality({ views: 0, likes: 0, comments: 0, shares: 0 })", run.ctx), null);
  const t = run.out();
  assert.ok(t.includes('Virality') && t.includes('Engagement rate'));
});

test('PAGE: CSV and copy cells that start with = + - @ are neutralised', async () => {
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: brandPayload() });
  for (const v of ['=1+1', '+1', '-1', '@x']) assert.equal(vm.runInContext('safeCell(' + JSON.stringify(v) + ')', run.ctx), "'" + v);
  assert.equal(vm.runInContext("safeCell('plain')", run.ctx), 'plain');
  assert.equal(vm.runInContext("safeCell('a\\tb\\nc')", run.ctx), 'a b c');
});

/* ---- team door ---- */
const teamPayload = (over) => {
  const t = CD.buildTeamView(fixture(), CAMP, helpers);
  return Object.assign({ ok: true, team: true, revision: 7, updatedAt: '2026-12-09T01:00:00Z', edit: { fields: CD.EDIT_FIELDS.slice(), scope: 'dashboard', note: 'Changes the dashboard record only. The live website listing is not changed.' } }, t, over || {});
};

test('PAGE (team door): shows the full details, escaped, asks the team API with the session cookie, and has no Edit tab without its script', async () => {
  const p = teamPayload(); p.rows[0].fullName = '<img src=x onerror=alert(1)>';
  const run = await runPage({ path: '/campaign/' + CAMP, payload: p });
  const t = run.out();
  assert.match(run.fetches[0].url, /^\/api\/campaign-dash\/cmp_dash$/);
  assert.equal(run.fetches[0].init.credentials, 'same-origin');
  assert.ok(!/<img/i.test(t) && t.includes('&lt;img'), 'a hostile name is text');
  for (const w of ['Full name', 'Nationality', 'Email address', 'Phone / Kakao', 'Submission time']) assert.ok(t.includes(w), w);
  assert.ok(t.includes('SENT_pfull1') && t.includes('Team view'));
  assert.ok(!/data-tab="edit"/.test(t), 'no Edit tab until the team script has loaded');
  assert.ok(t.includes('Team view shows every group'));
});

test('PAGE (team door): not signed in is a plain message, not a blank page', async () => {
  const run = await runPage({ path: '/campaign/' + CAMP, status: 401, payload: { error: 'Sign in' } });
  assert.ok(run.out().includes('Sign in first') && run.out().includes('Open the dashboard'));
  assert.ok((await runPage({ path: '/campaign/' + CAMP, status: 403, payload: {} })).out().includes('No access'));
});

test('PAGE (team door): with the team script loaded the Edit tab appears, hostile text is escaped, and Save sends only the seven fields plus the revision', async () => {
  const p = teamPayload(); p.campaign.brief = '<script>alert(1)</script>"x';
  const run = await runPage({ path: '/campaign/' + CAMP, payload: p, teamScript: true, writeReply: () => ({ status: 200, json: { ok: true, revision: 8, audited: true } }) });
  const t = run.out();
  assert.ok(/data-tab="edit"/.test(t), 'Edit tab present');
  assert.ok(!/<script/i.test(t) && t.includes('&lt;script&gt;'), 'the brief is escaped in the textarea');
  assert.ok(!/<form/i.test(t));
  /* drive the edit module directly */
  const team = run.window.VivelyTeam;
  assert.ok(team && typeof team.editHtml === 'function');
  const listeners = {};
  const fakeRoot = { querySelector: (s) => (s === '#editSave' ? { addEventListener: (e, fn) => { listeners.save = fn; } } : null), querySelectorAll: () => [] };
  const announced = []; let rerenders = 0;
  const cx = { data: run.sandbox.window === run.window ? p : p, esc: (s) => String(s), announce: (m) => announced.push(m), rerender: () => { rerenders++; } };
  team.editHtml(cx);
  team.bindEdit(fakeRoot, cx);
  listeners.save();
  await new Promise((r) => setTimeout(r, 30));
  const call = run.fetches.find((f) => /\/details$/.test(f.url));
  assert.ok(call, 'a PUT was sent');
  assert.equal(call.init.method, 'PUT'); assert.equal(call.init.credentials, 'same-origin');
  const sent = JSON.parse(call.init.body);
  assert.deepEqual(Object.keys(sent).sort(), ['brief', 'deliverables', 'end', 'revision', 'start', 'target', 'venue', 'websiteCampaignId']);
  assert.equal(sent.revision, 8 - 1 + 0, 'the revision the page loaded');
  assert.equal(typeof sent.target, 'number');
  assert.ok(announced.some((m) => /Saved/.test(m)), 'saved message announced: ' + announced.join('|'));
  assert.equal(p.revision, 8, 'the page now holds the new revision');
});

test('PAGE (team door): a 400 shows the field message, a 409 offers a reload, a refusal of the client check sends nothing', async () => {
  const mk = async (reply) => {
    const p = teamPayload();
    const run = await runPage({ path: '/campaign/' + CAMP, payload: p, teamScript: true, writeReply: reply });
    const team = run.window.VivelyTeam; const listeners = {}; const announced = []; let html = '';
    const cx = { data: p, esc: (s) => String(s), announce: (m) => announced.push(m), rerender: () => { html = team.editHtml(cx); } };
    html = team.editHtml(cx);
    team.bindEdit({ querySelector: (s) => (s === '#editSave' ? { addEventListener: (e, fn) => { listeners.save = fn; } } : null), querySelectorAll: () => [] }, cx);
    return { run, team, cx, listeners, announced, html: () => html, p };
  };
  const a = await mk(() => ({ status: 400, json: { errors: { end: 'End date is before the start date.' } } }));
  a.listeners.save(); await new Promise((r) => setTimeout(r, 30));
  assert.ok(a.html().includes('End date is before the start date.') && a.html().includes('aria-invalid="true"'));
  const b = await mk(() => ({ status: 409, json: { error: 'saved elsewhere', revision: 9 } }));
  b.listeners.save(); await new Promise((r) => setTimeout(r, 30));
  assert.ok(b.html().includes('id="editReload"') && b.html().includes('saved elsewhere'));
  /* an invalid draft never reaches the server */
  const c = await mk(() => ({ status: 200, json: { ok: true } }));
  c.p.campaign.start = ''; c.team.editHtml({ data: Object.assign({}, c.p, { revision: 99 }), esc: String });
  const cx2 = { data: Object.assign({}, c.p, { revision: 99, campaign: Object.assign({}, c.p.campaign, { start: '' }) }), esc: String, announce: (m) => c.announced.push(m), rerender() {} };
  c.team.editHtml(cx2); let go; c.team.bindEdit({ querySelector: (s) => (s === '#editSave' ? { addEventListener: (e, fn) => { go = fn; } } : null), querySelectorAll: () => [] }, cx2);
  const before = c.run.fetches.length; go(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(c.run.fetches.length, before, 'no request for an invalid draft');
});

test('PAGE (team door): Copy and CSV are recorded first; if the record fails nothing is exported', async () => {
  const run = await runPage({ path: '/campaign/' + CAMP, payload: teamPayload(), teamScript: true, writeReply: (url) => (/export-log/.test(url) ? { status: 502, json: {} } : { status: 200, json: { ok: true } }) });
  let blobs = 0; run.sandbox.URL = Object.assign(function (u) { return new URL(u); }, { createObjectURL: () => { blobs++; return 'blob:x'; }, revokeObjectURL() {} });
  await vm.runInContext('downloadCsv()', run.ctx);
  const log = run.fetches.filter((f) => /export-log/.test(f.url));
  assert.equal(log.length, 1);
  assert.deepEqual(JSON.parse(log[0].init.body), { kind: 'csv', rows: 7, table: 'creators' });
  assert.equal(blobs, 0, 'nothing was exported');
  assert.ok(run.out().includes('could not be recorded'));
  const okRun = await runPage({ path: '/campaign/' + CAMP, payload: teamPayload(), teamScript: true, writeReply: () => ({ status: 200, json: { ok: true } }) });
  assert.equal(await vm.runInContext("allowExport('copy', 7)", okRun.ctx), true);
});

test('PAGE (brand door): an export is recorded on the server first (kind and row count only), through the brand link own selection address', async () => {
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: brandPayload() });
  assert.equal(await vm.runInContext("allowExport('csv', 7)", run.ctx), true);
  const sent = run.fetches.filter((f) => /export-log/.test(f.url));
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /^\/api\/client\/abcdefgh12345678\/selection\/export-log/);
  assert.deepEqual(JSON.parse(sent[0].init.body), { kind: 'csv', rows: 7 });
});

/* ================= the files themselves ================= */
/* only the two founder-given contact strings are removed before the scan; any other email or address still fails */
const allowContact = (t) => t.split('brands@vivelyglobal.com').join('').split('https://pf.kakao.com/_YnDxfX?from=qr').join('');
test('FILES: the contact allowance is exact (a different email or link is still caught)', () => {
  const bad = allowContact('mailto:other@vivelyglobal.com https://pf.kakao.com/_Other https://example.com');
  assert.match(bad, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  assert.match(bad, /https?:\/\/(?!www\.w3\.org|www\.instagram\.com|www\.tiktok\.com|res\.cloudinary\.com)[a-z0-9.-]+\.(com|kr|app|io|net|co)/i);
  assert.equal(allowContact('brands@vivelyglobal.com https://pf.kakao.com/_YnDxfX?from=qr').trim(), '');
});
test('FILES: the public pages and new server files hold no email address and no hard-coded site address', () => {
  for (const f of ['client.html', 'campaign-team.js', 'server/campaign-dash.js', 'server/campaign-fields.js']) {
    const t = allowContact(fs.readFileSync(ROOT + f, 'utf8'));
    assert.doesNotMatch(t, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, f + ' has an email-like string');
    assert.doesNotMatch(t, /https?:\/\/(?!www\.w3\.org|www\.instagram\.com|www\.tiktok\.com|res\.cloudinary\.com)[a-z0-9.-]+\.(com|kr|app|io|net|co)/i, f + ' has a hard-coded address');
  }
  const page = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.doesNotMatch(page, /example\.(com|test)|sample_|SERVICE_KEY|Bearer /i, 'no sample or secret text in the shipped page');
});

test('FILES: the page script writes only to the brand link\'s own selection address (plus the visit form\'s own two), has no other write call, no form, no eval, and storage only for the visit draft', () => {
  const s = pageScript();
  assert.doesNotMatch(s, /method:\s*'(PUT|PATCH|DELETE)'|XMLHttpRequest|<form|sessionStorage|sendBeacon|document\.cookie|eval\(|new Function|\.innerHTML\s*=\s*location/);
  /* localStorage: only the visit-information draft, under its own key, read, written and removed in one place */
  const ls = [...s.matchAll(/localStorage\.(\w+)\(([^)]*)\)/g)];
  assert.deepEqual(ls.map((m) => m[1]).sort(), ['getItem', 'removeItem', 'setItem']);
  assert.ok(ls.every((m) => m[2].startsWith('draftName(')), 'every storage call uses the draft key');
  assert.match(s, /const DRAFT_KEY = 'vively-visit-draft-v1:'/);
  /* the POSTs: selWrite (builds its address from the link's own key, no cookies) and the visit form's post(), same rules */
  assert.equal((s.match(/method:\s*'POST'/g) || []).length, 2);
  assert.match(s, /fetch\(vhAddr\(tail\), \{ method: 'POST', credentials: 'omit'/);
  assert.deepEqual([...s.matchAll(/post\('([^']*)'/g)].map((m) => m[1]).sort(), ['/accept', '/no-visit', '/request-change', '/send'], 'the visit form writes only send, request-change and (scheduler sync 2026-12-27) accept and no-visit');
  assert.match(s, /fetch\(selUrl\(tail\), \{ method: 'POST', credentials: 'omit'/);
  assert.match(s, /const selUrl = \(tail\) => '\/api\/client\/' \+ encodeURIComponent\(KEY\) \+ '\/selection' \+ tail \+ tabQ\(\);/);
  assert.match(s, /const tabQ = \(\) => \(TAB \? '\?tab=' \+ encodeURIComponent\(TAB\) : ''\);/, 'the campaign tab rides in the address, never in the body');
  assert.deepEqual([...s.matchAll(/selWrite\('([^']*)'/g)].map((m) => m[1]).sort(), ['/bulk', '/export-log', '/request-change', '/schedule', '/send', '/slot-answer', '/slot-change'], 'only choose (batched, /bulk), the count-only export record (/export-log), send, request-change, schedule, the answer to a team-set time and the answer to a slot change request write');
  /* and no team route is ever called from the shared page code */
  assert.doesNotMatch(s, /campaign-dash\/[^']*'\s*,\s*\{\s*method/);
  /* the only script it can load is the team one, and only on the team door */
  assert.equal((s.match(/\.src = /g) || []).length, 1);
  /* it is asked for beside the data (not after it), still only on the team door, and only used when the answer allows editing */
  assert.match(s, /const teamNow = TEAM \? loadTeamScript\(\) : null;/);
  assert.match(s, /if \(TEAM && DATA\.edit\) TEAMX = await teamNow;/);
  assert.equal((s.match(/loadTeamScript\(\)/g) || []).length, 2, 'defined once, called once (never from the brand door)');
});

/* ================= wiring: the real server.js ================= */
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
test('SERVER: the real server.js serves /campaign/<id> and the team script, and refuses the team API without a session', async () => {
  const PORT = await freePort();
  const env = { PATH: process.env.PATH, PORT: String(PORT) }; if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server did not start')), 15000);
      child.stdout.on('data', (d) => { if (String(d).includes('VIVELY app listening on port')) { clearTimeout(t); resolve(); } });
      child.on('exit', () => reject(new Error('server exited early')));
    });
    const req = (path, { method = 'GET', body } = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: PORT, path, method, headers: { 'content-type': 'application/json' } }, (res) => {
        let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      });
      r.on('error', reject); r.end(body);
    });
    const page = await req('/campaign/cmp_dash');
    assert.equal(page.status, 200); assert.equal(page.body, fs.readFileSync(ROOT + 'client.html', 'utf8'));
    assert.match(page.headers['content-security-policy'], /script-src 'self' 'unsafe-inline'/);
    assert.match(page.headers['cache-control'], /no-store/);
    const js = await req('/campaign-team.js');
    assert.equal(js.status, 200); assert.equal(js.body, fs.readFileSync(ROOT + 'campaign-team.js', 'utf8'));
    for (const [method, path] of [['GET', '/api/campaign-dash/cmp_dash'], ['PUT', '/api/campaign-dash/cmp_dash/details'], ['POST', '/api/campaign-dash/cmp_dash/export-log']]) {
      const r = await req(path, { method, body: method === 'GET' ? undefined : '{}' });
      assert.equal(r.status, 401, method + ' ' + path);
      assert.match(r.headers['cache-control'], /no-store/);
    }
    /* the brand page keeps its own, stricter policy: no script from this origin */
    const brand = await req('/c/abcdefgh12345678');
    assert.match(brand.headers['content-security-policy'], /script-src 'unsafe-inline';/);
    assert.ok(!/script-src 'self'/.test(brand.headers['content-security-policy']));
  } finally { child.kill(); }
});
