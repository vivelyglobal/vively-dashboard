import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { runPage, pageScript } from './helpers/client-page.mjs';
import { fileURLToPath } from 'node:url';

/* The brand view. Everything here runs against FAKE collections (no Mongo, no
   network) mounted on a real express app on its own port. The status / visit /
   content rules are pulled out of the real server.js, as partner.test.mjs does,
   so the shipping rules are what is under test. */
const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CA = require('../server/creator-age.js');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl, PARTNER_STATUS, STAGE_TO_PARTNER };', ctx);
const real = ctx.api;
const helpers = { statusOf: real.partnerStatusOf, visitSlot: real.partnerVisitSlot,
  contentUrl: real.partnerContentUrl, safeUrl: real.partnerSafeUrl };

/* ---------------- a fake Mongo with just the operations the module uses ---------------- */
const dup = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
class Col {
  constructor(name, spy) { this.name = name; this.docs = new Map(); this.unique = []; this.spy = spy; this.failUpdate = false; this.n = 0; }
  _t(op) { this.spy.touched.add(this.name); this.spy.ops.push(this.name + '.' + op); }
  _m(d, f) {
    return Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && ('$lt' in v || '$lte' in v))
      ? d[k] !== undefined && ('$lt' in v ? d[k] < v.$lt : d[k] <= v.$lte) : d[k] === v);
  }
  async createIndex(spec, o) { this._t('createIndex'); if (o && o.unique) this.unique.push(Object.keys(spec)[0]); }
  _checkUnique(doc, exceptId) {
    for (const [id, d] of this.docs) for (const u of this.unique) if (id !== exceptId && d[u] !== undefined && d[u] === doc[u]) throw dup();
  }
  async findOne(f) { this._t('findOne'); for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { this._t('find'); const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d));
    return { toArray: async () => out }; }
  async insertOne(doc) { this._t('insertOne'); if (doc._id === undefined) doc._id = 'auto_' + (++this.n);   /* Mongo makes an _id when none is given */ if (this.docs.has(doc._id)) throw dup(); this._checkUnique(doc, null); this.docs.set(doc._id, structuredClone(doc)); return {}; }
  async updateOne(f, u, o) {
    this._t('updateOne');
    if (this.failUpdate) throw new Error('boom');
    if (this.failNth && --this.failNth === 0) throw new Error('boom once');
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const next = Object.assign({}, d, structuredClone(u.$set)); this._checkUnique(next, id); this.docs.set(id, next); return { matchedCount: 1 };
    }
    if (o && o.upsert) {
      if (this.docs.has(f._id)) throw dup();
      const doc = Object.assign({ _id: f._id }, structuredClone(u.$set)); this._checkUnique(doc, null); this.docs.set(f._id, doc);
    }
    return { matchedCount: 0 };
  }
  async deleteOne(f) { this._t('deleteOne'); for (const [id, d] of this.docs) if (this._m(d, f)) { this.docs.delete(id); return { deletedCount: 1 }; } return { deletedCount: 0 }; }
}
function fakeMongo() {
  const spy = { touched: new Set(), ops: [] };
  const cols = {};
  return { spy, cols, client: { db: () => ({ collection: (n) => (cols[n] = cols[n] || new Col(n, spy)) }) } };
}

/* ---------------- the leak fixture: a sentinel in every real field ---------------- */
const SENT = [];
const S = (label) => { const v = 'SENT_' + label + '_' + crypto.randomBytes(3).toString('hex'); SENT.push(v); return v; };
const CAMP = 'cmp_visible', OTHER = 'cmp_other', CLIENTX = 'cmp_clientx';
function sentinelDb() {
  SENT.length = 0;
  const cid = S('creatorId1'), cid2 = S('creatorId2'), cidRej = S('creatorIdRej');
  const mk = (id, handle, extra) => Object.assign({ id, handle,
    name: S('creator_name'), email: S('email') + '@x.test', phone: S('phone'), contact: S('kakao'), kakao: S('kakao2'),
    address: S('address'), gender: S('gender'), nationality: S('nationality'), country: S('country'),
    otherSns: S('otherSns'), notionUrl: 'https://www.notion.so/' + S('notionUrl'), notionPageId: S('notionPageId'),
    payout: { bank: S('bank'), name: S('bankName'), number: S('bankNumber') }, followers: 123456, notes: S('creatorNotes'),
    memo: S('creatorMemo'), birthday: S('birthday'), tags: [S('tag')] }, extra);
  return {
    campaigns: [
      { id: CAMP, brand: S('brand'), name: 'Sushi Jongno', storeName: S('storeName'), partner: S('partner'), clientId: S('clientId'),
        status: 'live', start: '2026-12-01', end: '2026-12-31', targetCreators: 6, note: S('campNote'), fee: S('campFee'),
        budget: S('budget'), notionUrl: 'https://www.notion.so/' + S('campNotion'), remark: S('campRemark') },
      { id: OTHER, brand: S('otherBrand'), name: S('otherCampaignName'), status: 'live', start: '2026-12-01', end: '2026-12-31' },
      { id: CLIENTX, brand: S('otherClientBrand'), name: S('otherClientCampaign'), partner: S('otherPartner'), status: 'live' }
    ],
    creators: [
      mk(cid, '@onehandle', { followers: 98765 }), mk(cid2, '@twohandle'), mk(cidRej, '@' + S('rejectedHandle')),
      mk(S('c3'), '@' + S('otherCampHandle')), mk(S('c4'), '@' + S('otherClientHandle')),
      mk(S('c5'), '@' + S('contactedHandle')), mk(S('c6'), '@' + S('approvalHandle'))
    ],
    participants: [
      /* shown */
      { id: S('pid1'), campaignId: CAMP, creatorId: cid, stage: 'confirmed', importedStatus: 'Confirmed',
        confirmedVisitAt: '2026-12-05 19:00', visitAt: '2026-12-01 12:00', headcount: '2',
        fullName: S('fullName'), note: S('note'), formNotes: S('formNotes'), remark: S('remark'), fee: S('fee'),
        address: S('pAddress'), otherSns: S('pOtherSns'), acceptMessage: S('accept'), notionUrl: 'https://www.notion.so/' + S('pNotion'),
        notionPageId: S('pNotionPage'), bookingToken: S('bookingToken'), manageToken: S('manageToken'),
        payout: { bank: S('pBank'), number: S('pBankNo') }, content: { url: 'https://www.notion.so/' + S('notionContent') } },
      { id: S('pid2'), campaignId: CAMP, creatorId: cid2, stage: 'shipped', importedStatus: 'Waiting Upload', visitAt: '2026-12-09 11:30', headcount: '1',
        note: S('note2'), remark: S('remark2'), fee: S('fee2'), fullName: S('fullName2') },
      { id: S('pid3'), campaignId: CAMP, creatorId: cid, stage: 'live', importedStatus: 'Uploaded', confirmedVisitAt: '2026-12-05 21:00',
        note: S('note3'), remark: S('remark3') },
      /* never shown: rejected, declined, awaiting approval, contacted, and rows of other campaigns */
      { id: S('pidRej'), campaignId: CAMP, creatorId: cidRej, stage: 'dropped', importedStatus: 'Brand Rejected', note: S('noteRej') },
      { id: S('pidDec'), campaignId: CAMP, creatorId: cidRej, stage: 'dropped', importedStatus: 'Declined' },
      { id: S('pidApp'), campaignId: CAMP, creatorId: 'x', stage: 'shortlisted', importedStatus: 'Waiting Approval' },
      { id: S('pidCon'), campaignId: CAMP, creatorId: 'x', stage: 'contacted' },
      { id: S('pidO'), campaignId: OTHER, creatorId: cid, stage: 'confirmed', importedStatus: 'Confirmed', confirmedVisitAt: '2026-12-20 10:00' },
      { id: S('pidX'), campaignId: CLIENTX, creatorId: cid2, stage: 'confirmed', importedStatus: 'Confirmed' }
    ],
    socialContent: [
      { participantId: null, url: 'https://instagram.com/p/other', caption: S('captionOther') }
    ],
    partnerLinks: [{ partner: S('partnerLabel'), token: S('partnerToken') + 'abcdefgh', clientId: S('plClient') }],
    settings: { secret: S('settingsSecret') }
  };
}
function withContent(db, pidIndex, url) {
  db.socialContent.push({ participantId: db.participants[pidIndex].id, url, postUrl: url, caption: S('caption'), views: 4242, notionUrl: S('scNotion') });
  return db;
}

/* ---------------- harness ---------------- */
let GENDER_SWITCH = false;   /* stands in for BRAND_SHOW_GENDER (wired in server.js); default off */
async function harness(opts) {
  opts = opts || {};
  const m = fakeMongo();
  const counts = { workspace: 0, revision: 0 };
  let db = opts.db || withContent(sentinelDb(), 2, 'https://www.instagram.com/reel/abc123/');
  let revision = 5;
  let clock = opts.now || Date.parse('2026-11-24T10:00:00Z');
  const cv = CV.createClientViews({
    getMongoClient: async () => m.client, MONGODB_DB: 'testdb', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: async () => { counts.workspace++; return { db, revision, savedAt: '2026-11-24T09:59:00Z' }; },
    getWorkspaceRevision: async () => { counts.revision++; return revision; },
    requireStaff: (handler) => async (req, res) => {
      const u = req.headers['x-test-user'];
      if (!u) return res.status(401).json({ error: 'Sign in' });
      if (u !== 'staff') return res.status(403).json({ error: 'No' });
      req.session = { email: 'staff-person@example.test' };
      return handler(req, res);
    },
    rateLimiter: require('../server/booking-routes.js').rateLimiter,
    clientIp: (req) => String(req.headers['x-test-ip'] || '10.0.0.1'),
    helpers, pageFile: ROOT + 'client.html', ttlDays: opts.ttlDays, now: () => clock, showGender: () => GENDER_SWITCH === true,
    log: { error() {}, warn() {}, log() {} }
  });
  const app = express(); app.use(express.json()); cv.mount(app);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, o) => {
    o = o || {};
    const r = await fetch(base + path, { method: o.method || 'GET',
      headers: Object.assign({ 'content-type': 'application/json' }, o.staff === false ? {} : o.staff === 'other' ? { 'x-test-user': 'other' } : { 'x-test-user': 'staff' }, o.headers || {}),
      body: o.body ? JSON.stringify(o.body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { /* page */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const brand = (path, o) => call(path, Object.assign({ staff: false }, o));
  /* these tests are about what an OPEN campaign shows; locking has its own tests (campaign-tabs.test.mjs) */
  const create = async (campaignId, extra) => (await call('/api/client-links', { method: 'POST', body: Object.assign({ campaignId: campaignId || CAMP, open: true }, extra || {}) }));
  return { m, cv, counts, call, brand, create, base, server,
    setDb: (d) => { db = d; }, getDb: () => db, setRev: (r) => { revision = r; }, getRev: () => revision,
    tick: (ms) => { clock += ms; }, close: () => server.close() };
}
const stringify = (x) => JSON.stringify(x);
const NEUTRAL = { error: 'This link is not valid, or has been turned off.' };

/* ================= 1. payload leak test ================= */
test('LEAK: no planted sentinel reaches the brand API response, the page, or the stored view', async () => {
  const h = await harness();
  try {
    const c = await h.create();
    assert.equal(c.status, 200);
    const api = await h.brand('/api/client/' + c.json.token);
    assert.equal(api.status, 200);
    const page = await h.brand('/c/' + c.json.token);
    assert.equal(page.status, 200);
    const stored = stringify([...h.m.cols.client_views.docs.values()].map((d) => d.payload));
    const everything = api.text + page.text + stored;
    assert.ok(SENT.length > 80, 'fixture should plant a sentinel in every field (' + SENT.length + ')');
    for (const s of SENT) assert.ok(!everything.includes(s), 'sentinel leaked: ' + s);
    /* and the strings the brand IS allowed to see are really there, so the test is not vacuous */
    assert.ok(api.text.includes('@onehandle') && api.text.includes('Sushi Jongno'));
    /* the staff create response carries the token once, and no workspace data */
    assert.ok(!c.text.includes('SENT_'), 'staff create response leaked');
    /* the staff list never contains a token, a hash, or the staff identity */
    const list = await h.call('/api/client-links');
    assert.ok(!list.text.includes(c.json.token) && !list.text.includes(CV.sha256Hex(c.json.token)));
    assert.ok(!list.text.includes('staff-person'));
    for (const s of SENT) assert.ok(!list.text.includes(s), 'sentinel in staff list: ' + s);
  } finally { h.close(); }
});

test('LEAK: the response keys equal the allow-list exactly', async () => {
  const h = await harness();
  try {
    const c = await h.create();
    const api = (await h.brand('/api/client/' + c.json.token)).json;
    /* the data fields, plus the tab fields (an open campaign answers with "tab" and "tabs", never "locked") */
    assert.deepEqual(Object.keys(api).sort(), [...CV.CLIENT_TOP_FIELDS, 'tab', 'tabs'].sort());
    assert.deepEqual([...CV.CLIENT_TAB_FIELDS], ['tab', 'tabs', 'locked']);
    api.tabs.forEach((t) => assert.deepEqual(Object.keys(t).sort(), [...CV.CLIENT_TAB_ITEM_FIELDS].sort()));
    assert.deepEqual(Object.keys(api.campaign).sort(), [...CV.CLIENT_CAMPAIGN_FIELDS].sort());
    assert.deepEqual(Object.keys(api.counts).sort(), [...CV.CLIENT_COUNT_FIELDS].sort());
    assert.deepEqual(Object.keys(api.campaign.status).sort(), ['en', 'key', 'ko']);
    assert.ok(api.rows.length > 0);
    api.rows.forEach((r) => assert.deepEqual(Object.keys(r).sort(), [...CV.CLIENT_ROW_FIELDS].sort()));
    /* the list itself is pinned, so widening it is a visible, reviewed change */
    assert.deepEqual([...CV.CLIENT_ROW_FIELDS], ['handle', 'igUrl', 'bucket', 'visitDate', 'visitTime', 'people', 'contentUrl',
      'followers', 'postedDate', 'otherSns', 'contentTypes', 'metrics', 'ageRange', 'tiktok', 'tiktokFollowers', 'youtubeUrl']);
    assert.deepEqual([...CV.CLIENT_CAMPAIGN_FIELDS], ['name', 'start', 'end', 'status', 'headcount', 'type']);
    assert.deepEqual([...CV.CLIENT_TOP_FIELDS], ['ok', 'updatedAt', 'campaign', 'counts', 'rows', 'regions']);
    api.regions.forEach((g) => assert.deepEqual(Object.keys(g).sort(), [...CV.CLIENT_REGION_FIELDS].sort()));
  } finally { h.close(); }
});

/* ================= 2. list and calendar shape ================= */
test('SHAPE: handles only, three buckets, rejected / declined / contacted / awaiting approval absent, dates sorted', async () => {
  const h = await harness();
  try {
    const c = await h.create();
    const api = (await h.brand('/api/client/' + c.json.token)).json;
    assert.equal(api.campaign.name, 'Sushi Jongno');
    assert.deepEqual(api.campaign.status, { key: 'live', en: 'Live', ko: '진행 중' });
    assert.equal(api.campaign.headcount, 6);
    assert.deepEqual(api.counts, { confirmed: 1, waiting: 1, posted: 1, total: 3 });
    assert.deepEqual(api.rows.map((r) => [r.handle, r.bucket, r.visitDate, r.visitTime]), [
      ['@onehandle', 'confirmed', '2026-12-05', '19:00'],
      ['@onehandle', 'posted', '2026-12-05', '21:00'],
      ['@twohandle', 'waiting', '2026-12-09', '11:30']
    ]);
    assert.equal(api.rows[0].igUrl, 'https://www.instagram.com/onehandle/');
    assert.equal(api.rows[0].people, 2);
    assert.equal(api.rows[1].contentUrl, 'https://www.instagram.com/reel/abc123/');
    assert.equal(api.rows[0].contentUrl, '', 'a Notion link is never a post link');
    assert.match(api.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(api.rows.every((r) => r.visitDate === '' || /^\d{4}-\d{2}-\d{2}$/.test(r.visitDate)));
  } finally { h.close(); }
});

test('SHAPE: every status the partner view can produce maps to a bucket or is withheld (guards a renamed label)', () => {
  const buckets = {};
  for (const [k, st] of Object.entries(real.PARTNER_STATUS)) buckets['ps:' + k] = CV.BUCKET_BY_STATUS_EN[st.en] || null;
  for (const [k, st] of Object.entries(real.STAGE_TO_PARTNER)) buckets['st:' + k] = CV.BUCKET_BY_STATUS_EN[st.en] || null;
  assert.equal(buckets['ps:confirmed'], 'confirmed'); assert.equal(buckets['ps:brand accepted'], 'confirmed');
  assert.equal(buckets['ps:waiting upload'], 'waiting'); assert.equal(buckets['ps:re-schedule'], 'waiting');
  assert.equal(buckets['ps:uploaded'], 'posted');
  for (const k of ['ps:waiting approval', 'ps:brand rejected', 'ps:declined', 'ps:cancelled', 'ps:canceled',
    'st:sourced', 'st:contacted', 'st:replied', 'st:shortlisted', 'st:dropped']) assert.equal(buckets[k], null, k);
  assert.equal(buckets['st:confirmed'], 'confirmed'); assert.equal(buckets['st:shipped'], 'waiting'); assert.equal(buckets['st:live'], 'posted');
});

test('SHAPE: a campaign id claimed twice, or missing, has no view (fail closed)', () => {
  const db = { campaigns: [{ id: 'a', name: 'One' }, { id: 'a', name: 'Two' }, { id: 'b', name: 'B' }], creators: [], participants: [] };
  assert.equal(CV.buildClientView(db, 'a', helpers), null);
  assert.equal(CV.buildClientView(db, 'zzz', helpers), null);
  assert.equal(CV.buildClientView(db, 'b', helpers).campaign.name, 'B');
});

/* ================= 3. token behaviour ================= */
test('TOKEN: wrong, malformed, expired, revoked and regenerated tokens all give the same neutral 404', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const tok = a.json.token;
    assert.equal((await h.brand('/api/client/' + tok)).status, 200);
    const unknown = await h.brand('/api/client/' + 'x'.repeat(32));
    const malformed = await h.brand('/api/client/short');
    const odd = await h.brand('/api/client/' + encodeURIComponent('a b%c'));
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, NEUTRAL.error);

    /* regenerate: the old token dies at once, the new one lives */
    const id = a.json.link.id;
    const r = await h.call('/api/client-links/' + id + '/regenerate', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.notEqual(r.json.token, tok);
    const replaced = await h.brand('/api/client/' + tok);
    assert.equal((await h.brand('/api/client/' + r.json.token)).status, 200);

    /* revoke: immediate */
    const rv = await h.call('/api/client-links/' + id + '/revoke', { method: 'POST' });
    assert.equal(rv.status, 200);
    const revoked = await h.brand('/api/client/' + r.json.token);
    assert.equal(h.m.cols.client_views.docs.size, 0, 'the brand copy is deleted on revoke');

    /* expiry: 90 days by default, boundary instant counts as expired */
    const b = await h.create(OTHER);
    const link = [...h.m.cols.client_links.docs.values()].find((l) => l.campaignId === OTHER);
    assert.equal(Date.parse(link.expiresAt) - Date.parse(link.createdAt), 90 * 86400000);
    h.tick(90 * 86400000 - 1000);
    assert.equal((await h.brand('/api/client/' + b.json.token)).status, 200, 'still valid a second before');
    h.tick(1000);
    const expired = await h.brand('/api/client/' + b.json.token);

    for (const x of [malformed, odd, replaced, revoked, expired]) {
      assert.equal(x.status, 404);
      assert.deepEqual(x.json, unknown.json, 'one neutral answer, whatever the reason');
    }
    const strip = (r) => [r.headers.get('content-type'), r.headers.get('cache-control')];
    for (const x of [malformed, replaced, revoked, expired]) assert.deepEqual(strip(x), strip(unknown));
  } finally { h.close(); }
});

test('TOKEN: only the sha256 is stored; the token appears once, in the create response', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const tok = a.json.token;
    assert.match(tok, /^[A-Za-z0-9_-]{32}$/);
    const all = stringify([...h.m.cols.client_links.docs.values(), ...h.m.cols.client_views.docs.values()]);
    assert.ok(!all.includes(tok), 'plaintext token is at rest');
    assert.ok(all.includes(CV.sha256Hex(tok)), 'the hash is what is stored');
    const list = await h.call('/api/client-links');
    assert.ok(!list.text.includes(tok));
    assert.equal(a.json.path, '/c/' + tok);
    /* regenerate shows a different token once, and the old hash is gone */
    const r = await h.call('/api/client-links/' + a.json.link.id + '/regenerate', { method: 'POST' });
    const after = stringify([...h.m.cols.client_links.docs.values()]);
    assert.ok(!after.includes(CV.sha256Hex(tok)) && !after.includes(r.json.token) && after.includes(CV.sha256Hex(r.json.token)));
  } finally { h.close(); }
});

test('TOKEN: create twice is refused (409); Regenerate resets the 90 days and un-revokes', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    assert.equal((await h.create()).status, 409);
    h.tick(30 * 86400000);
    await h.call('/api/client-links/' + a.json.link.id + '/revoke', { method: 'POST' });
    const r = await h.call('/api/client-links/' + a.json.link.id + '/regenerate', { method: 'POST' });
    assert.equal(r.status, 200);
    const l = [...h.m.cols.client_links.docs.values()][0];
    assert.equal(l.revokedAt, null);
    assert.equal(Date.parse(l.expiresAt) - h.getRev() * 0 - (Date.parse('2026-11-24T10:00:00Z') + 30 * 86400000), 90 * 86400000);
    assert.equal((await h.brand('/api/client/' + r.json.token)).status, 200);
    assert.equal(h.m.cols.client_links.docs.size, 1, 'one row per campaign');
  } finally { h.close(); }
});

test('TOKEN: expiry length is configurable (ttlDays)', async () => {
  const h = await harness({ ttlDays: 7 });
  try {
    const a = await h.create();
    const l = [...h.m.cols.client_links.docs.values()][0];
    assert.equal(Date.parse(l.expiresAt) - Date.parse(l.createdAt), 7 * 86400000);
    h.tick(7 * 86400000);
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 404);
  } finally { h.close(); }
});

test('TOKEN: an unreadable expiry fails closed', () => {
  assert.equal(CV.linkStatus({ expiresAt: 'garbage' }, Date.now()), 'expired');
  assert.equal(CV.linkStatus({ expiresAt: '' }, Date.now()), 'expired');
  assert.equal(CV.linkStatus({ revokedAt: 'x', expiresAt: '2999-01-01' }, Date.now()), 'revoked');
});

/* ================= 4. rate limits and headers ================= */
test('LIMITS: 30 per token per minute, then 429 with Retry-After; 60 per IP across tokens', async () => {
  const h = await harness();
  try {
    const tok = 'a'.repeat(32);
    const s = [];
    for (let i = 0; i < 32; i++) s.push((await h.brand('/api/client/' + tok, { headers: { 'x-test-ip': '9.9.9.' + i } })).status);
    assert.deepEqual([s.slice(0, 30).every((x) => x === 404), s[30], s[31]], [true, 429, 429]);
    const lim = await h.brand('/api/client/' + tok, { headers: { 'x-test-ip': '9.9.9.200' } });
    assert.equal(lim.headers.get('retry-after'), '60');
    const ip = [];
    for (let i = 0; i < 62; i++) ip.push((await h.brand('/api/client/tok' + String(i).padStart(8, '0'), { headers: { 'x-test-ip': '7.7.7.7' } })).status);
    assert.equal(ip[59], 404); assert.equal(ip[60], 429);
    assert.equal((await h.brand('/api/client/tokzzzzzzzzzz', { headers: { 'x-test-ip': '7.7.7.8' } })).status, 404, 'another address is not limited');
  } finally { h.close(); }
});

test('HEADERS: no-store, no-referrer, frame denial, noindex on the page and the API, errors included', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    for (const p of ['/api/client/' + a.json.token, '/api/client/nope-nope-nope', '/c/' + a.json.token, '/c/whatever']) {
      const r = await h.brand(p);
      assert.match(r.headers.get('cache-control'), /no-store/, p);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer', p);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', p);
      assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/, p);
      assert.match(r.headers.get('x-robots-tag'), /noindex/, p);
    }
    /* the staff routes do not carry the brand-page CSP */
    assert.equal((await h.call('/api/client-links')).headers.get('content-security-policy'), null);
  } finally { h.close(); }
});

/* ================= 5. projection lifecycle ================= */
test('PROJECTION: rebuilt after a save; a slower, older save cannot overwrite a newer view', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const before = (await h.brand('/api/client/' + a.json.token)).json;
    assert.equal(before.counts.posted, 1);
    /* a staff save at revision 6: the waiting creator has now posted */
    const db6 = withContent(h.getDb(), 1, 'https://www.instagram.com/reel/second/');
    db6.participants[1].importedStatus = 'Uploaded'; db6.participants[1].stage = 'live';
    await h.cv.afterSave(db6, 6, '2026-11-24T11:00:00Z');
    const after = (await h.brand('/api/client/' + a.json.token)).json;
    assert.deepEqual(after.counts, { confirmed: 1, waiting: 0, posted: 2, total: 3 });
    /* the older save (revision 5) lands late */
    const old = structuredClone(db6); old.participants[1].importedStatus = 'Waiting Upload'; old.participants[1].stage = 'shipped';
    await h.cv.afterSave(old, 5, '2026-11-24T10:00:00Z');
    assert.deepEqual((await h.brand('/api/client/' + a.json.token)).json.counts, after.counts, 'newer view must win');
    assert.equal(h.cv.state.failures, 0);
  } finally { h.close(); }
});

test('PROJECTION: a campaign that disappears from the workspace loses its view (fail closed, neutral 404)', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const db = h.getDb(); db.campaigns = db.campaigns.filter((c) => c.id !== CAMP);
    await h.cv.afterSave(db, 6, 'x');
    assert.equal(h.m.cols.client_views.docs.size, 0);
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 404);
  } finally { h.close(); }
});

test('PROJECTION: a failed write does not throw, is visible on the staff status endpoint, and the next save retries', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    h.m.cols.client_views.failUpdate = true;
    const db = h.getDb(); db.participants[1].importedStatus = 'Uploaded'; db.participants[1].stage = 'live';
    h.setRev(6);
    await assert.doesNotReject(h.cv.afterSave(db, 6, 'x'));
    const st = (await h.call('/api/client-links/status')).json;
    assert.equal(st.projection.failures, 1);
    assert.match(st.projection.lastError, /failed/);
    assert.equal(st.projection.lastCounts.failed, 1);
    assert.equal(st.staleCount, 1, 'the link is flagged stale: its view is older than the workspace');
    assert.equal(st.links[0].stale, true);
    /* the brand still sees the LAST GOOD copy, with its own older time, not a mix */
    const still = (await h.brand('/api/client/' + a.json.token)).json;
    assert.equal(still.counts.posted, 1);
    /* retry on the next save */
    h.m.cols.client_views.failUpdate = false;
    h.setRev(7);
    await h.cv.afterSave(db, 7, 'y');
    const ok = (await h.call('/api/client-links/status')).json;
    assert.equal(ok.projection.lastError, null);
    assert.equal(ok.staleCount, 0);
    assert.equal((await h.brand('/api/client/' + a.json.token)).json.counts.posted, 2);
  } finally { h.close(); }
});

test('PROJECTION: a database that is down, or throws on connect, never rejects afterSave', async () => {
  const bad = CV.createClientViews({
    getMongoClient: async () => { throw new Error('down'); }, MONGODB_DB: 'x', MONGODB_URI: 'fake://',
    loadWorkspaceDoc: async () => null, getWorkspaceRevision: async () => 0, requireStaff: (f) => f,
    rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: 'x', log: { error() {} }
  });
  await assert.doesNotReject(bad.afterSave({ campaigns: [] }, 1, 'x'));
  assert.equal(bad.state.failures, 1);
  await assert.doesNotReject(bad.afterSave(null, 2, 'x'));
  await assert.doesNotReject(bad.afterSave({ campaigns: 'nope' }, 3, 'x'));
  const slow = CV.createClientViews({
    getMongoClient: () => new Promise(() => {}), MONGODB_DB: 'x', MONGODB_URI: 'fake://', writeTimeoutMs: 30,
    loadWorkspaceDoc: async () => null, getWorkspaceRevision: async () => 0, requireStaff: (f) => f,
    rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: 'x', log: { error() {} }
  });
  await assert.doesNotReject(slow.afterSave({ campaigns: [] }, 1, 'x'));
  assert.match(slow.state.lastError, /timeout|failed/);
});

test('PROJECTION: server.js calls afterSave only after the compare-and-set write succeeded, inside try/catch', () => {
  const w = src.indexOf('const wrote = await writeWorkspaceCas');
  const c = src.indexOf('if (wrote.conflict)', w);
  const a = src.indexOf('clientViews.afterSave(', c);
  const r = src.indexOf("return { status: 200, json: { ok: true, savedAt, revision: nextRevision", a);
  assert.ok(w > 0 && c > w && a > c && r > a, 'order: write, conflict return, afterSave, 200');
  assert.match(src.slice(a - 60, a), /try \{/);
  assert.match(src.slice(a, a + 160), /catch \(e\)/);
});

test('ISOLATION: the brand routes never read the workspace, the revision, or any collection but their two (plus the read-only daily aggregates)', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const afterCreate = { ...h.counts };
    h.m.spy.touched.clear(); h.m.spy.ops.length = 0;
    for (let i = 0; i < 5; i++) await h.brand('/api/client/' + a.json.token);
    await h.brand('/api/client/' + 'q'.repeat(32));
    await h.brand('/c/' + a.json.token);
    assert.deepEqual(h.counts, afterCreate, 'brand routes called loadWorkspaceDoc / getWorkspaceRevision');
    assert.ok([...h.m.spy.touched].every((n) => n === 'client_links' || n === 'client_views' || n === 'client_view_history'), [...h.m.spy.touched].join());
    assert.ok(!h.m.spy.ops.some((o) => /insertOne|deleteOne/.test(o)), 'a brand read must not create or delete rows');
    /* afterSave works from the db it is handed, not by re-reading the workspace */
    const before = { ...h.counts };
    await h.cv.afterSave(h.getDb(), 6, 'x');
    assert.deepEqual(h.counts, before);
    assert.equal(h.counts.workspace, 1, 'only the staff create read the workspace');
  } finally { h.close(); }
});

test('REBUILD: staff Rebuild now fills a missing view from the workspace', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    h.m.cols.client_views.docs.clear();
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 404);
    const r = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.deepEqual([r.status, r.json.ok, r.json.written], [200, true, 1]);
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 200);
  } finally { h.close(); }
});

test('LAST OPENED: set on a brand read, throttled, and carries no viewer identity', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    assert.equal((await h.call('/api/client-links')).json.links[0].lastOpenedAt, null);
    await h.brand('/api/client/' + a.json.token, { headers: { 'user-agent': 'UA_SENTINEL_viewer', 'x-test-ip': '5.5.5.5' } });
    await new Promise((r) => setTimeout(r, 20));
    const l = [...h.m.cols.client_links.docs.values()][0];
    assert.equal(l.lastOpenedAt, '2026-11-24T10:00:00.000Z');
    const doc = stringify(l);
    assert.ok(!doc.includes('UA_SENTINEL') && !doc.includes('5.5.5.5'), 'a viewer identity was stored');
    const writes = h.m.spy.ops.filter((o) => o === 'client_links.updateOne').length;
    await h.brand('/api/client/' + a.json.token); await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.m.spy.ops.filter((o) => o === 'client_links.updateOne').length, writes, 'second read inside a minute is not written');
  } finally { h.close(); }
});

/* ================= 6. staff-only routes ================= */
test('STAFF: every management route is 401 without a session, 403 for a non-staff account, 200 for staff', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const id = a.json.link.id;
    const routes = [['GET', '/api/client-links'], ['GET', '/api/client-links/status'], ['POST', '/api/client-links', { campaignId: OTHER }],
      ['POST', '/api/client-links/rebuild'], ['POST', '/api/client-links/' + id + '/regenerate'], ['POST', '/api/client-links/' + id + '/revoke']];
    for (const [method, path, body] of routes) {
      assert.equal((await h.call(path, { method, body, staff: false })).status, 401, method + ' ' + path);
      assert.equal((await h.call(path, { method, body, staff: 'other' })).status, 403, method + ' ' + path);
    }
    assert.equal(h.m.cols.client_links.docs.size, 1, 'refused calls created nothing');
    for (const [method, path, body] of routes) assert.equal((await h.call(path, { method, body })).status, 200, method + ' ' + path);
    assert.equal((await h.call('/api/client-links/lnk_doesnotexist1/revoke', { method: 'POST' })).status, 404);
    assert.equal((await h.call('/api/client-links/..%2F/revoke', { method: 'POST' })).status, 404);
    assert.equal((await h.call('/api/client-links', { method: 'POST', body: { campaignId: 'nope' } })).status, 404);
    assert.equal((await h.call('/api/client-links', { method: 'POST', body: {} })).status, 400);
  } finally { h.close(); }
});

test('STAFF: a brand token cannot be used on a staff route', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    for (const p of ['/api/client-links', '/api/client-links/status']) {
      assert.equal((await h.brand(p, { headers: { authorization: 'Bearer ' + a.json.token } })).status, 401);
    }
  } finally { h.close(); }
});

/* ================= 7. escaping on the page ================= */
test('PAGE: hostile values are escaped and only https links open (client.html run against a stub DOM)', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'';
  const payload = { ok: true, updatedAt: '2026-11-24T10:00:00Z',
    campaign: { name: '<b>Name</b>', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: '<i>Live</i>', ko: '진행 중' }, headcount: 6, type: 'offline' },
    counts: { confirmed: 1, waiting: 0, posted: 0, total: 2 }, regions: [{ key: 'ea', count: 4 }, { key: '<u>x</u>', count: 3 }],
    rows: [{ handle: evil, igUrl: 'javascript:alert(1)', bucket: 'x"onmouseover="y', visitDate: '2026-12-05', visitTime: evil,
      people: evil, contentUrl: 'data:text/html,<script>1</script>', followers: evil, postedDate: evil, otherSns: [evil], contentTypes: [evil], metrics: null },
      { handle: '@ok', igUrl: 'https://www.instagram.com/ok/', bucket: 'confirmed', visitDate: '2026-12-05', visitTime: '19:00', people: 2,
        contentUrl: 'https://www.instagram.com/p/x"y/', followers: 1200, postedDate: '', otherSns: ['TikTok'], contentTypes: ['Reel'], metrics: null },
      { handle: '@plain', igUrl: 'http://www.instagram.com/plain/', bucket: 'posted', visitDate: '', visitTime: '', people: 1,
        contentUrl: 'http://www.instagram.com/p/abcde/', followers: 5, postedDate: '2026-12-06', otherSns: [], contentTypes: [], metrics: { views: 100, likes: 10, comments: 2, shares: 5 } }] };
  const { out } = await runPage({ path: '/c/abcdefgh12345678', payload });
  const text = out();
  assert.ok(text.includes('@ok'), 'the page rendered');
  assert.ok(!/<img/i.test(text) && !/<script/i.test(text) && !/<i>/i.test(text) && !/<u>/i.test(text), 'raw markup reached innerHTML');
  assert.ok(text.includes('&lt;img'), 'the hostile handle is shown as text');
  assert.ok(!/href="javascript:/i.test(text) && !/href="data:/i.test(text), 'a non-http link became an href');
  assert.ok(/href="https:\/\/www\.instagram\.com\/ok\/"/.test(text));
  assert.ok(!/href="http:/i.test(text), 'a plain http link must not become an href: https only');
  assert.ok(/instagram\.com\/p\/x(&quot;|%22)y/.test(text) && !/instagram\.com\/p\/x"y/.test(text), 'a quote in a link cannot break out of the attribute');
  assert.ok(/rel="noopener noreferrer"/.test(text));
  const m = text.match(/<[^>]*son[a-z]+=/i);
  assert.equal(m, null, 'an event handler attribute got in: ' + (m && m[0]));
  /* the brand page writes only to its own link's selection address (one POST, inside selWrite): nothing else */
  assert.ok(!/method:\s*'(PUT|PATCH|DELETE)'|XMLHttpRequest|<form|sendBeacon/.test(pageScript()), 'the brand page must not write anywhere else');
  assert.equal((pageScript().match(/method:\s*'POST'/g) || []).length, 2, 'selWrite and the visit form post()');
});

/* ================= 8. age range, gender switch, no email (founder decision 2026-12-26) ================= */
const NOW = Date.parse('2026-12-26T03:00:00Z');
test('AGE: labels and edges (9, 10, 19, 20, 29, 30, 99, 100), birthday not yet reached, missing, invalid, future, leap day', () => {
  const a = (d) => CV.ageRangeOf(d, NOW);
  assert.equal(a('2017-12-26'), '');            /* 9 today */
  assert.equal(a('2016-12-27'), '');            /* turns 10 tomorrow: still 9 */
  assert.equal(a('2016-12-26'), 'Under 20');    /* 10 today */
  assert.equal(a('2006-12-27'), 'Under 20');    /* 19, turns 20 tomorrow */
  assert.equal(a('2006-12-26'), '20s');         /* 20 today */
  assert.equal(a('1997-12-26'), '20s');         /* 29 today */
  assert.equal(a('1996-12-27'), '20s');         /* 29, turns 30 tomorrow */
  assert.equal(a('1996-12-26'), '30s');         /* 30 today */
  assert.equal(a('1927-12-26'), '90s');         /* 99 */
  assert.equal(a('1926-12-27'), '90s');         /* 99, turns 100 tomorrow */
  assert.equal(a('1926-12-26'), '');            /* 100 */
  assert.equal(a('2000-02-29'), '20s');         /* real leap day */
  for (const bad of [undefined, null, '', '   ', 0, 20000101, {}, [], 'abc', '2000-02-30', '2001-02-29', '2000-13-01', '2000-00-10', '2000-1-1', '31/12/1990']) assert.equal(a(bad), '', 'invalid: ' + String(bad));
  for (const future of ['2026-12-27', '2027-01-01', '2999-01-01']) assert.equal(a(future), '', 'future: ' + future);
  assert.equal(a('2026-12-26'), '');            /* born today */
  assert.equal(a('1990-05-05T10:00:00Z'), '30s'); /* a full timestamp is cut to its date */
});

test('AGE: the day turns over at midnight in Seoul (UTC+9), not at midnight UTC', () => {
  const kst = (iso) => Date.parse(iso);
  /* 2026-12-25 23:59:59 in Seoul = 14:59:59Z: still the 25th, so a 2006-12-26 birthday is not yet 20 */
  assert.equal(CV.ageRangeOf('2006-12-26', kst('2026-12-25T14:59:59Z')), 'Under 20');
  /* 00:00:00 on the 26th in Seoul = 15:00:00Z on the 25th in UTC (UTC still says the 25th): now 20 */
  assert.equal(CV.ageRangeOf('2006-12-26', kst('2026-12-25T15:00:00Z')), '20s');
  /* year turn: 2026-12-31T15:00Z is already 2027-01-01 in Seoul */
  assert.equal(CV.ageRangeOf('2007-01-01', kst('2026-12-31T14:59:59Z')), 'Under 20');
  assert.equal(CV.ageRangeOf('2007-01-01', kst('2026-12-31T15:00:00Z')), '20s');
  assert.equal(CA.seoulDay(kst('2026-12-31T15:00:00Z')).iso, '2027-01-01');
  /* no daylight saving in Seoul: the same offset in July */
  assert.equal(CA.seoulDay(kst('2026-07-01T14:59:59Z')).iso, '2026-07-01');
  assert.equal(CA.seoulDay(kst('2026-07-01T15:00:00Z')).iso, '2026-07-02');
});

function dobDb() {
  const db = sentinelDb();
  /* creator 0 has an age decade (as the sync stores it); creator 1 has none. No date of birth anywhere. */
  db.creators[0].ageDecade = '20s'; db.creators[0].ageAsOf = CA.seoulDay(NOW).iso;
  db.creators[0].dateOfBirth = '1999-06-15';   /* a legacy value that must never reach a brand */
  db.creators[0].gender = 'Female';
  db.creators[1].gender = 'Male';
  db.creators[0].email = 'real.person@example.test';
  return { db: withContent(db, 2, 'https://www.instagram.com/reel/abc123/'), dob: '1999-06-15' };
}
const withSwitch = async (value, fn) => {
  const was = GENDER_SWITCH;
  GENDER_SWITCH = value !== undefined;
  try { return await fn(); } finally { GENDER_SWITCH = was; }
};
test('SWITCH wiring: server.js passes BRAND_SHOW_GENDER (default off) and client-views.js reads no setting itself', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /showGender: \(\) => \/\^\(1\|true\|on\|yes\)\$\/i\.test\(String\(process\.env\.BRAND_SHOW_GENDER \|\| ""\)\.trim\(\)\)/);
  assert.doesNotMatch(fs.readFileSync(ROOT + 'server/client-views.js', 'utf8'), /process\.env/);
  /* no switch handed in: off */
  const row = CV.buildClientView(sentinelDb(), CAMP, helpers).rows[0];
  assert.ok(!('gender' in row) && 'ageRange' in row);
});

test('AGE + GENDER OFF (default): rows carry ageRange, never gender, never the birth date, never an email', async () => {
  await withSwitch(undefined, async () => {
    const { db, dob } = dobDb();
    const h = await harness({ db, now: NOW });
    try {
      const c = await h.create();
      const api = await h.brand('/api/client/' + c.json.token);
      const stored = stringify([...h.m.cols.client_views.docs.values()].map((d) => d.payload));
      const everything = api.text + stored;
      assert.equal(api.json.rows.length, 3);
      api.json.rows.forEach((r) => assert.deepEqual(Object.keys(r).sort(), [...CV.CLIENT_ROW_FIELDS].sort()));
      assert.ok(api.json.rows.every((r) => !('gender' in r)), 'gender absent while the switch is off');
      assert.ok(!('showGender' in api.json));
      assert.deepEqual(api.json.rows.map((r) => [r.handle, r.ageRange]), [['@onehandle', '20s'], ['@onehandle', '20s'], ['@twohandle', '']]);
      assert.ok(!everything.includes(dob) && !everything.includes(dob.slice(0, 4) + '-'), 'birth date reached the brand answer or the stored copy');
      assert.ok(!/"age"|dateOfBirth|birth/i.test(everything), 'exact age or birth field present');
      assert.ok(!everything.includes('Female') && !everything.includes('Male') && !everything.includes('SENT_gender'), 'gender leaked while off');
      assert.ok(!/[^\s@"]+@[^\s@"]+\.[a-z]{2,}/i.test(everything) && !/"email"/i.test(everything), 'an email reached the brand answer');
    } finally { h.close(); }
  });
});

test('GENDER ON: the column appears (and showGender is announced); switching OFF again strips it from the stored copy at read time', async () => {
  const { db } = dobDb();
  let token, h;
  await withSwitch('1', async () => {
    h = await harness({ db, now: NOW });
    const c = await h.create();
    token = c.json.token;
    const api = await h.brand('/api/client/' + token);
    assert.equal(api.json.showGender, true);
    api.json.rows.forEach((r) => assert.deepEqual(Object.keys(r).sort(), [...CV.rowFields(true)].sort()));
    assert.ok(CV.rowFields(true).includes('gender') && !CV.CLIENT_ROW_FIELDS.includes('gender'));
    assert.deepEqual(api.json.rows.map((r) => r.gender), ['Female', 'Female', 'Male']);
    const page = await runPage({ path: '/c/abcdefgh12345678', payload: api.json });
    const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', page.ctx)));
    assert.deepEqual(m[0], ['Status', 'Instagram link', 'Instagram followers', 'Age range', 'Gender', 'Visit date', 'Content link', 'Other active SNS', 'Type of content']);
    assert.ok(m.slice(1).every((l) => l[3] === '20s' || l[3] === ''));
    assert.ok(m.some((l) => l[4] === 'Female') && m.some((l) => l[4] === 'Male'));
    const ko = await runPage({ path: '/c/abcdefgh12345678', payload: api.json, lang: 'ko-KR' });
    const km = JSON.parse(JSON.stringify(vm.runInContext('matrix()', ko.ctx)));
    assert.ok(km[0].includes('연령대') && km[0].includes('성별'));
    assert.ok(km.slice(1).some((l) => l[3] === '20대'));
  });
  try {
    await withSwitch(undefined, async () => {
      assert.ok(stringify([...h.m.cols.client_views.docs.values()]).includes('Female'), 'the stored copy still holds gender (built while on)');
      const off = await h.brand('/api/client/' + token);
      assert.ok(!off.text.includes('Female') && !off.text.includes('Male') && !('showGender' in off.json), 'gender went out after the switch was turned off');
      off.json.rows.forEach((r) => assert.deepEqual(Object.keys(r).sort(), [...CV.CLIENT_ROW_FIELDS].sort()));
    });
  } finally { h.close(); }
});

test('GENDER OFF page: a payload that carries gender without showGender never draws it; the OFF columns are the default', async () => {
  await withSwitch(undefined, async () => {
    const { db } = dobDb();
    const h = await harness({ db, now: NOW });
    try {
      const c = await h.create();
      const api = (await h.brand('/api/client/' + c.json.token)).json;
      api.rows.forEach((r) => { r.gender = 'PLANTED_GENDER'; });
      const run = await runPage({ path: '/c/abcdefgh12345678', payload: api });
      assert.ok(!run.out().includes('PLANTED_GENDER'));
      const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', run.ctx)));
      assert.deepEqual(m[0], ['Status', 'Instagram link', 'Instagram followers', 'Age range', 'Visit date', 'Content link', 'Other active SNS', 'Type of content']);
      assert.ok(!JSON.stringify(m).includes('PLANTED_GENDER'));
    } finally { h.close(); }
  });
});

test('EMAIL regression: no brand-door row, matrix() (copy table), CSV text or column ever holds an email, with the gender switch off or on', async () => {
  const EMAIL_LIKE = /[^\s@",]+@[^\s@",]+\.[A-Za-z]{2,}/;
  for (const sw of [undefined, '1']) {
    await withSwitch(sw, async () => {
      const { db } = dobDb();
      db.participants.forEach((p) => { p.email = 'p.' + p.id + '@example.test'; });
      const h = await harness({ db, now: NOW });
      try {
        const c = await h.create();
        const api = (await h.brand('/api/client/' + c.json.token)).json;
        api.rows.forEach((r) => { assert.ok(!('email' in r)); Object.values(r).forEach((v) => assert.ok(!EMAIL_LIKE.test(JSON.stringify(v)), 'email-like row value: ' + JSON.stringify(v))); });
        /* a server mistake: the answer carries emails on every row; the page and its export still hold none */
        const dirty = JSON.parse(JSON.stringify(api));
        dirty.rows.forEach((r, i) => { r.email = 'leak' + i + '@example.test'; r.contact = 'x@example.test'; });
        const run = await runPage({ path: '/c/abcdefgh12345678', payload: dirty });
        const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', run.ctx)));
        assert.ok(!m[0].some((n) => /e-?mail|이메일/i.test(n)), 'an email column');
        assert.ok(!EMAIL_LIKE.test(m.flat().join('\n')), 'email-like cell in matrix');
        /* the CSV text exactly as downloadCsv builds it */
        const csv = m.map((l) => l.map((x) => '"' + String(x).replace(/"/g, '""') + '"').join(',')).join('\r\n');
        assert.ok(!EMAIL_LIKE.test(csv) && !/leak\d/.test(csv + run.out()), 'email-like text in the CSV or on the page');
      } finally { h.close(); }
    });
  }
});

test('CSV: cells starting with = + - @, or a tab / CR / LF in front of them, cannot run as formulas', async () => {
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: { ok: true, campaign: { name: 'N', start: '', end: '', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 1, type: 'offline' },
    counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 }, regions: [], rows: [{ handle: '=HYPERLINK("http://x")', igUrl: '', bucket: 'confirmed', visitDate: '', visitTime: '', people: 1, contentUrl: '', followers: 5, postedDate: '', otherSns: ['@evil', '-2+3'], contentTypes: ['+cmd|x'], metrics: null, ageRange: '20s' }] } });
  const sc = (v) => vm.runInContext('safeCell(' + JSON.stringify(v) + ')', run.ctx);
  for (const v of ['=1+1', '+1', '-1', '@x', '\t=1+1', '\r@x', '\n+1', ' =1']) assert.ok(sc(v).startsWith("'"), 'not neutralised: ' + JSON.stringify(v));
  const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', run.ctx)));
  m.slice(1).flat().forEach((cell) => assert.ok(!/^[=+\-@\t\r]/.test(cell), 'formula cell in the export: ' + cell));
});

test('TOKEN: revoke holds even if a brand copy somehow still exists (the link row is checked on every request)', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const id = a.json.link.id;
    const copy = structuredClone(h.m.cols.client_views.docs.get(id));
    await h.call('/api/client-links/' + id + '/revoke', { method: 'POST' });
    h.m.cols.client_views.docs.set(id, copy);                 /* a stale write put the copy back */
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 404);
    /* and a rebuild does not resurrect it */
    await h.cv.afterSave(h.getDb(), 9, 'x');
    assert.equal(h.m.cols.client_views.docs.size, 0);
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 404);
  } finally { h.close(); }
});

/* ================= 8. the real save path ================= */
function realSave(col, clientViews) {
  const a = src.indexOf('async function saveWorkspaceDoc(body) {');
  const b = src.indexOf('\n}\n', a);
  const fn = new Function('getWorkspaceCollection', 'WORKSPACE_ID', 'wsGuard', 'bookingApi', 'bookingStore',
    'stampPartnerClients', 'PARTNER_LINK_TTL_DAYS', 'console', 'writeWorkspaceCas', 'clientViews',
    'return (' + src.slice(a, b + 2) + ');');
  return fn(async () => col, 'shared', require('../server/workspace-guard.js'), null, {}, () => ({ revokedKept: 0 }), 90,
    { error() {}, log() {}, warn() {} }, require('../server/workspace-cas.js').writeWorkspaceCas, clientViews);
}
function wsCol(rev) {
  const c = { doc: { revision: rev, savedAt: 'x', db: { campaigns: [{ id: 'k' }], creators: [], participants: [] } }, writes: 0 };
  c.findOne = async (q, o) => {
    const p = (o && o.projection) || {};
    if (p['db.partnerLinks']) return { db: { partnerLinks: [] } };
    return { revision: c.doc.revision, savedAt: 'x', campaigns: 1, creators: 0, participants: 0 };
  };
  c.updateOne = async (f, u) => { if (f.revision !== c.doc.revision) return { matchedCount: 0 }; c.writes++; c.doc = Object.assign({}, c.doc, u.$set); return { matchedCount: 1 }; };
  return c;
}
const saveBody = (rev) => ({ db: { campaigns: [{ id: 'k' }], creators: [], participants: [] }, settings: {}, revision: rev });

test('SAVE: the real saveWorkspaceDoc hands the projection the saved db and revision, after the write', async () => {
  const seen = [];
  const col = wsCol(3);
  const out = await realSave(col, { afterSave: async (db, rev, at) => { seen.push([col.writes, rev, Array.isArray(db.campaigns), typeof at]); } })(saveBody(3));
  assert.equal(out.status, 200);
  assert.deepEqual(seen, [[1, 4, true, 'string']], 'called once, after exactly one write, with the new revision');
});

test('SAVE: a projection that throws, or a stale save (409), never changes the save result', async () => {
  const col = wsCol(3);
  const out = await realSave(col, { afterSave: async () => { throw new Error('projection down'); } })(saveBody(3));
  assert.equal(out.status, 200);
  assert.equal(out.json.revision, 4);
  let called = 0;
  const stale = await realSave(wsCol(3), { afterSave: async () => { called++; } })(saveBody(1));
  assert.equal(stale.status, 409);
  assert.equal(called, 0, 'no projection for a save that did not happen');
});

test('SAVE: with real failing view writes the save is still 200, the failure is counted, and the next save retries', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    h.m.cols.client_views.failUpdate = true;
    const col = wsCol(5);
    const bodyDb = h.getDb();
    const out = await realSave(col, h.cv)({ db: bodyDb, settings: {}, revision: 5 });
    assert.equal(out.status, 200);
    assert.equal(h.cv.state.failures, 1);
    h.m.cols.client_views.failUpdate = false;
    h.setRev(7);
    const out2 = await realSave(col, h.cv)({ db: bodyDb, settings: {}, revision: 6 });
    assert.equal(out2.status, 200);
    assert.equal(h.cv.state.lastError, null);
    assert.equal(h.cv.state.lastRevision, 7);
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 200);
  } finally { h.close(); }
});


/* ================= 9. step 5 fixes (security review 35) ================= */
function handleDb(handleValues) {
  /* one confirmed creator per handle value, all in campaign CAMP */
  const db = { campaigns: [{ id: CAMP, name: 'Sushi Jongno', status: 'live' }], creators: [], participants: [], socialContent: [] };
  handleValues.forEach((hv, i) => {
    db.creators.push({ id: 'cr' + i, handle: hv, name: 'Real Name ' + i });
    db.participants.push({ id: 'pp' + i, campaignId: CAMP, creatorId: 'cr' + i, stage: 'confirmed', importedStatus: 'Confirmed',
      confirmedVisitAt: '2026-12-05 1' + (i % 10) + ':00' });
  });
  return db;
}

test('HANDLE: a real full name or any non-handle text in the handle field never reaches the brand', () => {
  const bad = ['Kim Minji', '김민지', 'Minji Kim (kim.minji@example.test)', 'a b', '@' + 'x'.repeat(31), 'https://example.test/kim',
    'https://www.instagram.com/p/abc/', '@@twice', '', '   ', '<img src=x>', 'name@domain.test', '...', '@'];
  const v = CV.buildClientView(handleDb(bad), CAMP, helpers);
  assert.equal(v.rows.length, bad.length);
  const out = stringify(v);
  for (const b of bad) if (b.trim().length > 3) assert.ok(!out.includes(b), 'leaked: ' + b);
  assert.ok(!/Real Name|Kim|김민지|kim\.minji|example\.test/.test(out), 'a name-like value reached the projection');
  v.rows.forEach((r) => { assert.match(r.handle, /^Creator \d+$/); assert.equal(r.igUrl, ''); });
  assert.equal(new Set(v.rows.map((r) => r.handle)).size, bad.length, 'labels are distinct per creator');
});

test('HANDLE: good handles pass; a leading @ is stripped and re-added; a profile URL yields its handle only', () => {
  const v = CV.buildClientView(handleDb(['@one_handle', 'two.handle', 'https://www.instagram.com/three3/?igsh=SECRET#x', 'instagram.com/four.4/', 'x'.repeat(30)]), CAMP, helpers);
  assert.deepEqual(v.rows.map((r) => r.handle).sort(), ['@one_handle', '@two.handle', '@three3', '@four.4', '@' + 'x'.repeat(30)].sort());
  assert.equal(v.rows.find((r) => r.handle === '@three3').igUrl, 'https://www.instagram.com/three3/');
  assert.ok(!stringify(v).includes('SECRET'));
});

test('HANDLE: labels are numbered per campaign among the shown creators only (review 37 #4 below)', () => {
  const db = handleDb(['Kim Minji', 'Lee Joon', 'Park Soo']);
  const first = CV.buildClientView(db, CAMP, helpers).rows.map((r) => r.handle).sort();
  assert.deepEqual(first, ['Creator 1', 'Creator 2', 'Creator 3']);
  db.participants[0].importedStatus = 'Declined'; db.participants[0].stage = 'dropped';   /* creator 1 leaves the brand's list */
  const later = CV.buildClientView(db, CAMP, helpers).rows.map((r) => r.handle).sort();
  assert.deepEqual(later, ['Creator 1', 'Creator 2'], 'numbers close up: no gap where a hidden row was');
});

test('URLS: post links must be http(s) on a known social host; query, fragment and credentials are dropped', () => {
  const mk = (url) => { const db = handleDb(['@ok']); db.socialContent = [{ participantId: 'pp0', url, postUrl: url }]; return CV.buildClientView(db, CAMP, helpers).rows[0].contentUrl; };
  assert.equal(mk('https://www.instagram.com/reel/abc123/?igsh=TOKEN123#frag'), 'https://www.instagram.com/reel/abc123/');
  assert.equal(mk('https://www.tiktok.com/@some.user_1/video/7301234567890123456?is_from_webapp=1'), 'https://www.tiktok.com/@some.user_1/video/7301234567890123456');
  assert.equal(mk('https://www.youtube.com/watch?v=abcDEF12345&token=SECRET&list=x'), 'https://www.youtube.com/watch?v=abcDEF12345');
  assert.equal(mk('https://youtu.be/abcDEF12345?si=SECRET'), 'https://youtu.be/abcDEF12345');
  assert.equal(mk('https://www.youtube.com/shorts/abcDEF12345?feature=share'), 'https://www.youtube.com/shorts/abcDEF12345');
  for (const bad of ['https://example.test/post', 'https://evil.test/instagram.com/p/x', 'https://instagram.com.evil.test/p/x',
    'https://user:pass@www.instagram.com/p/x/', 'javascript:alert(1)', 'ftp://www.instagram.com/p/x', 'https://www.notion.so/abc', 'https://notinstagram.com/p/x']) {
    assert.equal(mk(bad), '', 'accepted: ' + bad);
  }
  assert.equal(mk('https://www.instagram.com/p/' + 'a'.repeat(400) + '/'), '', 'over-long link dropped');
});

test('URLS (review 37 #3): the path is rebuilt from a per-platform pattern; text in the path, extra segments and other shapes are dropped', () => {
  const mk = (url) => { const db = handleDb(['@ok']); db.socialContent = [{ participantId: 'pp0', url, postUrl: url }]; return CV.buildClientView(db, CAMP, helpers).rows[0].contentUrl; };
  assert.equal(mk('https://instagram.com/p/Cabc123_-x/'), 'https://instagram.com/p/Cabc123_-x/');
  assert.equal(mk('https://www.instagram.com/reel/Cabc123/'), 'https://www.instagram.com/reel/Cabc123/');
  assert.equal(mk('https://www.instagram.com/tv/Cabc123'), 'https://www.instagram.com/tv/Cabc123/', 'trailing slash normalised');
  assert.equal(mk('https://www.youtube.com/watch?v=abcDEF12345&t=5s'), 'https://www.youtube.com/watch?v=abcDEF12345');
  assert.equal(mk('https://m.youtube.com/shorts/abcDEF12345'), 'https://m.youtube.com/shorts/abcDEF12345');
  assert.equal(mk('https://youtu.be/abcDEF12345'), 'https://youtu.be/abcDEF12345');
  for (const bad of ['https://instagram.com/Kim%20Minji', 'https://www.instagram.com/Kim_Minji/', 'https://www.instagram.com/p/Cabc123/Kim%20Minji/',
    'https://www.instagram.com/kimminji/reel/Cabc123/', 'https://www.instagram.com/p/', 'https://www.instagram.com/p/Cab%20123/', 'https://www.instagram.com/stories/kim/123/',
    'https://www.tiktok.com/@kim%20minji/video/7301234567890', 'https://www.tiktok.com/@kim.minji/video/abc', 'https://www.tiktok.com/@kim.minji', 'https://vt.tiktok.com/ZS123/',
    'https://www.tiktok.com/@kim.minji/video/7301234567890/extra',
    'https://www.youtube.com/watch', 'https://www.youtube.com/watch?v=bad%20id', 'https://www.youtube.com/@KimMinji', 'https://www.youtube.com/playlist?list=PLabc',
    'https://www.youtube.com/shorts/', 'https://youtu.be/', 'https://youtu.be/abc/Kim%20Minji', 'https://evil.instagram.com/p/Cabc123/']) {
    assert.equal(mk(bad), '', 'accepted: ' + bad);
  }
  for (const ok of ['https://www.instagram.com/p/Cabc123/?igsh=SECRETQ#f', 'https://www.tiktok.com/@a.b/video/7301234567890?x=SECRETQ#f', 'https://youtu.be/abcDEF12345?si=SECRETQ#f',
    'https://www.youtube.com/shorts/abcDEF12345?si=SECRETQ#f', 'https://www.youtube.com/watch?v=abcDEF12345&si=SECRETQ#f']) {
    const r = mk(ok); assert.ok(r && !/SECRETQ|#/.test(r), 'query kept: ' + r);
  }
});

test('HANDLE (review 37 #4): "Creator N" is numbered only among shown rows; hidden rows change no number and leave no gap', () => {
  const hidden = (db, i) => { db.participants[i].importedStatus = 'Brand Rejected'; db.participants[i].stage = 'dropped'; };
  const labels = (db) => CV.buildClientView(db, CAMP, helpers).rows.map((r) => r.handle).sort();
  const a = handleDb(['Kim A', 'Kim B', 'Kim C', 'Kim D', 'Kim E']); [0, 2, 3].forEach((i) => hidden(a, i));
  assert.deepEqual(labels(a), ['Creator 1', 'Creator 2'], 'two shown rows are Creator 1 and 2, not 2 and 5');
  const b = handleDb(['Kim A', 'Kim B', 'Kim C', 'Kim D', 'Kim E']); [0, 2, 3].forEach((i) => hidden(b, i));
  b.participants.push({ id: 'pph1', campaignId: CAMP, creatorId: 'crh1', stage: 'dropped', importedStatus: 'Declined' },
    { id: 'pph2', campaignId: CAMP, creatorId: 'crh2', stage: 'contacted' });
  b.participants.unshift({ id: 'pph0', campaignId: CAMP, creatorId: 'crh0', stage: 'contacted' });
  assert.deepEqual(labels(b), labels(a), 'adding hidden rows before or after changes nothing');
  /* which creator gets which number does not depend on the hidden rows either */
  const who = (db) => Object.fromEntries(CV.buildClientView(db, CAMP, helpers).rows.map((r) => [r.visitTime, r.handle]));
  assert.deepEqual(who(b), who(a));
  const only = handleDb(['Kim A', 'Kim B', 'Kim C']); hidden(only, 0); hidden(only, 1);
  assert.deepEqual(labels(only), ['Creator 1']);
});

test('CAMPAIGN NAME: capped, control and invisible characters removed, email addresses masked', () => {
  const db = handleDb(['@ok']); db.campaigns[0].name = 'Sushi​ ‮gnojgnoj\n  Jongno ' + 'z'.repeat(300) + ' kim@example.test';
  const n = CV.buildClientView(db, CAMP, helpers).campaign.name;
  assert.ok(n.length <= 100 && !/[​‮\n]/.test(n) && !n.includes('example.test'), n);
});

test('STAFF: create and regenerate responses carrying the raw token are no-store', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const r = await h.call('/api/client-links/' + a.json.link.id + '/regenerate', { method: 'POST' });
    for (const x of [a, r]) {
      assert.ok(x.json.token);
      assert.match(x.headers.get('cache-control') || '', /no-store/);
      assert.equal(x.headers.get('pragma'), 'no-cache');
    }
    assert.match((await h.call('/api/client-links')).headers.get('cache-control') || '', /no-store/);
  } finally { h.close(); }
});

test('REBUILD: a write that fails midway leaves every brand page up; the failure shows on the staff status endpoint', async () => {
  const h = await harness();
  try {
    const t = [];
    for (const id of [CAMP, OTHER, CLIENTX]) t.push((await h.create(id)).json.token);
    h.setRev(6);
    h.m.cols.client_views.failNth = 2;                       /* the second upsert of the rebuild throws */
    const r = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal(r.json.ok, false);
    assert.equal(r.json.failed, 1);
    assert.equal(h.m.cols.client_views.docs.size, 3, 'no view was taken down');
    for (const tok of t) assert.equal((await h.brand('/api/client/' + tok)).status, 200);
    const st = (await h.call('/api/client-links/status')).json;
    assert.match(st.projection.lastError, /failed/);
    assert.equal(st.projection.lastCounts.failed, 1);
    /* the retry heals it */
    const again = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.deepEqual([again.json.ok, again.json.failed, again.json.written], [true, 0, 3]);
    assert.equal((await h.call('/api/client-links/status')).json.projection.lastError, null);
  } finally { h.close(); }
});

test('REBUILD: stale views are deleted only after every upsert succeeded', async () => {
  const h = await harness();
  try {
    const a = await h.create(CAMP), b = await h.create(OTHER);
    const db = h.getDb(); db.campaigns = db.campaigns.filter((c) => c.id !== OTHER);   /* OTHER is gone from the workspace */
    h.m.cols.client_views.failNth = 1;
    await h.cv.afterSave(db, 6, 'x');                       /* the CAMP upsert fails */
    assert.equal(h.m.cols.client_views.docs.size, 2, 'nothing deleted while an upsert failed');
    await h.cv.afterSave(db, 7, 'y');
    assert.equal(h.m.cols.client_views.docs.size, 1, 'deleted once all upserts succeed');
    assert.equal((await h.brand('/api/client/' + a.json.token)).status, 200);
    assert.equal((await h.brand('/api/client/' + b.json.token)).status, 404);
  } finally { h.close(); }
});

test('REBUILD: Rebuild still replaces a view of the same revision (no clear-first needed)', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    const doc = [...h.m.cols.client_views.docs.values()][0]; doc.payload.counts.posted = 99;
    await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal((await h.brand('/api/client/' + a.json.token)).json.counts.posted, 1);
  } finally { h.close(); }
});

/* ---------- security review 37, finding 2: phone numbers and credentials in names shown to brands ---------- */

test('CAMPAIGN NAME: phone-like digit runs (7+ digits) and URLs with credentials are removed; short numbers and dates stay; empty shows "Campaign"', () => {
  const nameOf = (raw) => { const db = handleDb(['@ok']); db.campaigns[0].name = raw; return CV.buildClientView(db, CAMP, helpers).campaign.name; };
  /* Korean mobile formats and other phone shapes (fake numbers) */
  assert.equal(nameOf('Sushi Jongno 010-1234-5678'), 'Sushi Jongno');
  assert.equal(nameOf('Sushi Jongno 01012345678'), 'Sushi Jongno');
  assert.equal(nameOf('Sushi Jongno +82 10 1234 5678'), 'Sushi Jongno');
  assert.equal(nameOf('+82-10-1234-5678 Sushi'), 'Sushi');
  assert.equal(nameOf('Sushi 010.1234.5678 Jongno'), 'Sushi Jongno');
  assert.equal(nameOf('Sushi (02) 123-4567'), 'Sushi');
  assert.equal(nameOf('Sushi １０１２３４５６７８９'), 'Sushi', 'fullwidth digits');
  assert.equal(nameOf('Sushi 010 ​1234​ 5678'), 'Sushi', 'invisible characters inside the number');
  /* credentials in a URL, and emails */
  assert.equal(nameOf('Sushi https://user:pass@example.test/x Jongno'), 'Sushi Jongno');
  assert.equal(nameOf('Sushi ftp://admin@example.test Jongno'), 'Sushi Jongno');
  assert.equal(nameOf('Sushi kim@example.test'), 'Sushi');
  /* normal names, short numbers and dates are not mangled */
  assert.equal(nameOf('UH Cell Gangnam 12'), 'UH Cell Gangnam 12');
  assert.equal(nameOf('Spring 2026 Launch'), 'Spring 2026 Launch');
  assert.equal(nameOf('Cafe 123456 Seoul'), 'Cafe 123456 Seoul', '6 digits stay');
  assert.equal(nameOf('Sushi 2026-11-24 Jongno'), 'Sushi 2026-11-24 Jongno');
  assert.equal(nameOf('Sushi 2026.11.24'), 'Sushi 2026.11.24');
  assert.equal(nameOf('Sushi 24.11.2026'), 'Sushi 24.11.2026');
  assert.equal(nameOf('Sushi (Spring) 2026'), 'Sushi (Spring) 2026');
  /* empty after cleaning */
  assert.equal(nameOf('010-1234-5678'), 'Campaign');
  assert.equal(nameOf('kim@example.test'), 'Campaign');
  assert.equal(nameOf(''), 'Campaign');
  assert.equal(nameOf(undefined), 'Campaign');
  /* nothing digit-heavy survives into the brand view as JSON either */
  assert.ok(!JSON.stringify(CV.buildClientView((() => { const d = handleDb(['@ok']); d.campaigns[0].name = 'X 010-1234-5678'; return d; })(), CAMP, helpers)).includes('5678'));
});


/* ---------- security review 37, finding 7: a forced Rebuild never overwrites a newer view ---------- */

test('REBUILD (force): never overwrites a view built at a NEWER revision; the skip is counted and reported; a same-revision view is still replaced', async () => {
  const h = await harness();
  try {
    const a = await h.create(CAMP), b = await h.create(OTHER);        /* both views at revision 5 */
    const views = h.m.cols.client_views.docs;
    const campView = [...views.values()].find((d) => d.campaignId === CAMP);
    campView.builtRevision = 9; campView.payload.counts.posted = 777;  /* a save at revision 9 landed after Rebuild read revision 5 */
    const otherView = [...views.values()].find((d) => d.campaignId === OTHER);
    otherView.payload.counts.posted = 888;                             /* same revision (5): Rebuild may replace this */
    const r = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.skipped, 1, 'the skip is reported');
    assert.equal(r.json.written, 1);
    assert.match(r.json.note || '', /newer save/);
    assert.equal((await h.brand('/api/client/' + a.json.token)).json.counts.posted, 777, 'the newer view stays');
    assert.equal(campView.builtRevision, 9);
    assert.notEqual((await h.brand('/api/client/' + b.json.token)).json.counts.posted, 888, 'a same-revision view is replaced');
    assert.equal(h.cv.state.lastCounts.skipped, 1);
    assert.equal(h.cv.state.lastRevision, null, 'the older read does not become the last good revision');
  } finally { h.close(); }
});

test('REBUILD (force): when anything was skipped, views of links that look stale are kept (the read is older than the store)', async () => {
  const h = await harness();
  try {
    await h.create(CAMP); const b = await h.create(OTHER);
    const views = h.m.cols.client_views.docs;
    [...views.values()].find((d) => d.campaignId === CAMP).builtRevision = 9;
    const db = h.getDb(); db.campaigns = db.campaigns.filter((c) => c.id !== OTHER);   /* the old read lacks OTHER */
    const r = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal(r.json.skipped, 1);
    assert.equal(views.size, 2, 'nothing deleted on an outdated read');
    assert.equal((await h.brand('/api/client/' + b.json.token)).status, 200);
    [...views.values()].find((d) => d.campaignId === CAMP).builtRevision = 5;
    const r2 = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal(r2.json.skipped, 0);
    assert.equal(views.size, 1, 'with no skip the existing delete behaviour is unchanged');
  } finally { h.close(); }
});


/* ---------- review 41: TikTok link vs refused handle; explicit revision reset ---------- */

test('TIKTOK (review 41 #2): a refused handle also drops a post link that carries @user; a valid handle keeps it; IG and YouTube links stay', () => {
  const TT = 'https://www.tiktok.com/@kim.minji/video/7301234567890';
  const row = (handle, url) => { const db = handleDb([handle]); db.socialContent = [{ participantId: 'pp0', url, postUrl: url }];
    return CV.buildClientView(db, CAMP, helpers).rows[0]; };
  const bad = row('Kim Minji', TT);
  assert.equal(bad.handle, 'Creator 1');
  assert.equal(bad.contentUrl, '', 'the planted real-name TikTok link is dropped');
  assert.ok(!JSON.stringify(bad).includes('minji'), 'no trace of the name in the row');
  assert.equal(row('@ok', TT).contentUrl, TT, 'valid handle: link kept as before');
  assert.equal(row('Kim Minji', 'https://www.instagram.com/reel/Cabc123/').contentUrl, 'https://www.instagram.com/reel/Cabc123/');
  assert.equal(row('Kim Minji', 'https://youtu.be/abcDEF12345').contentUrl, 'https://youtu.be/abcDEF12345');
});

test('REBUILD (review 41 #1): resetRevision rewrites views stored AHEAD of the workspace and reports the count; plain Rebuild still skips them', async () => {
  const h = await harness();
  try {
    const a = await h.create(CAMP), b = await h.create(OTHER);          /* both at revision 5 */
    const views = h.m.cols.client_views.docs;
    for (const v of views.values()) { v.builtRevision = 99; v.payload.counts.posted = 777; }   /* backup restore: workspace is now 5 */
    const plain = await h.call('/api/client-links/rebuild', { method: 'POST' });
    assert.equal(plain.json.skipped, 2, 'default behaviour unchanged');
    assert.equal(plain.json.written, 0);
    assert.equal(plain.json.resetRevision, undefined);
    assert.equal((await h.brand('/api/client/' + a.json.token)).json.counts.posted, 777);
    const st = await h.call('/api/client-links/status');
    assert.equal(st.json.aheadCount, 2);
    assert.match(st.json.note || '', /resetRevision/);
    for (const bodyVal of ['true', 1, 'yes']) {                           /* only the real boolean counts */
      const r = await h.call('/api/client-links/rebuild', { method: 'POST', body: { resetRevision: bodyVal } });
      assert.equal(r.json.skipped, 2, 'not a reset: ' + bodyVal);
    }
    assert.equal((await h.call('/api/client-links/rebuild', { method: 'POST', body: { resetRevision: true }, staff: false })).status, 401);
    const r = await h.call('/api/client-links/rebuild', { method: 'POST', body: { resetRevision: true } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.resetRevision, true);
    assert.equal(r.json.reset, 2, 'count of views that were ahead');
    assert.equal(r.json.written, 2);
    assert.equal(r.json.skipped, 0);
    for (const v of views.values()) assert.equal(v.builtRevision, 5);
    assert.notEqual((await h.brand('/api/client/' + a.json.token)).json.counts.posted, 777);
    assert.notEqual((await h.brand('/api/client/' + b.json.token)).json.counts.posted, 777);
    assert.equal(h.cv.state.lastRevision, 5);
    assert.equal((await h.call('/api/client-links/status')).json.aheadCount, 0);
  } finally { h.close(); }
});

/* ================= 9. decade-only sync, read-time validation, brand export log ================= */
test('SYNC: stores the decade and the Seoul day only; the date of birth is never stored, logged or returned; old DOB-like fields are removed', () => {
  const logs = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => logs.push(a.join(' '));
  let db, r, json;
  try {
    db = { creators: [
      { id: 'c1', handle: '@Sample_One', dateOfBirth: '1999-06-15', birthday: '1999-06-15', age: 27, ageDecade: '10s', ageAsOf: '2020-01-01' },
      { id: 'c2', handle: '@other' }
    ] };
    r = CA.syncCreatorAge(db, { instagram: 'https://www.instagram.com/sample_one/', dateOfBirth: '1999-06-15', email: 'a@b.test' }, NOW, CV.igHandle);
    json = JSON.stringify(db);
  } finally { Object.assign(console, orig); }
  assert.deepEqual(r, { matched: 1, changed: 1 });
  assert.equal(db.creators[0].ageDecade, '20s');
  assert.equal(db.creators[0].ageAsOf, '2026-12-26');
  assert.ok(!json.includes('1999') && !/dateOfBirth|birthday|"age"|06-15/.test(json), 'a date of birth or exact age was stored: ' + json);
  assert.ok(!('ageDecade' in db.creators[1]), 'another creator was touched');
  assert.equal(logs.join('\n').includes('1999'), false);
  /* refreshed on every sync: a later day updates ageAsOf and, across a birthday, the decade */
  const later = Date.parse('2029-06-15T03:00:00Z');
  CA.syncCreatorAge(db, { instagram: '@sample_one', dateOfBirth: '1999-06-15' }, later, CV.igHandle);
  assert.deepEqual([db.creators[0].ageDecade, db.creators[0].ageAsOf], ['30s', '2029-06-15']);
  /* a creator whose date of birth is now missing or invalid keeps no old guess */
  CA.syncCreatorAge(db, { instagram: '@sample_one', dateOfBirth: '' }, later, CV.igHandle);
  assert.ok(!('ageDecade' in db.creators[0]) && !('ageAsOf' in db.creators[0]));
  /* no match, no handle, bad db: nothing happens */
  assert.deepEqual(CA.syncCreatorAge(db, { instagram: '@nobody', dateOfBirth: '1999-06-15' }, NOW, CV.igHandle), { matched: 0, changed: 0 });
  assert.deepEqual(CA.syncCreatorAge(null, {}, NOW, CV.igHandle), { matched: 0, changed: 0 });
});

test('SYNC wiring: the website creator read hands the answer to the age sync, which saves through saveWorkspaceDoc; nothing logs the answer', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8'), e = fs.readFileSync(ROOT + 'server/website-edit.js', 'utf8'), w = fs.readFileSync(ROOT + 'server/website-api.js', 'utf8');
  assert.match(s, /onCreatorRead: async \(person\) =>[\s\S]*syncCreatorAge\(doc\.db, person, Date\.now\(\), clientViewsLib\.igHandle\)[\s\S]*saveWorkspaceDoc/);
  assert.match(e, /action === "creator"\) await creatorRead\(r\.result\)/);
  assert.match(e, /console\.error\("Creator age decade not synced\."\)/);
  assert.match(w, /onCreatorRead: deps\.onCreatorRead/);
  assert.doesNotMatch(fs.readFileSync(ROOT + 'server/creator-age.js', 'utf8'), /console\.|process\.env/);
});

test('BRAND ROW: a stale, future, malformed or hostile stored decade never reaches the brand (build time and read time)', async () => {
  const day = (offset) => CA.seoulDay(NOW + offset * 86400000).iso;
  for (const [dec, asOf, want] of [['Under 20', day(0), 'Under 20'], ['50s', day(-399), '50s'], ['50s', day(-401), ''], ['50s', day(1), ''], ['50s', '', ''],
    ['10s', day(0), ''], ['100s', day(0), ''], ['<b>20s</b>', day(0), ''], ['20s ', day(0), ''], [27, day(0), ''], [{ a: 1 }, day(0), '']]) {
    assert.equal(CA.storedAgeLabel({ ageDecade: dec, ageAsOf: asOf }, NOW), want, JSON.stringify([dec, asOf]));
  }
  /* read time: a bad value written into a stored view is cut to "" before it is sent */
  const { db } = dobDb();
  const h = await harness({ db, now: NOW });
  try {
    const c = await h.create();
    const doc = [...h.m.cols.client_views.docs.values()][0];
    doc.payload.rows[0].ageRange = '<img src=x>'; doc.payload.rows[1].ageRange = 'Age 27'; doc.payload.rows[2].ageRange = '40s';
    const api = (await h.brand('/api/client/' + c.json.token)).json;
    assert.deepEqual(api.rows.map((r) => r.ageRange), ['', '', '40s']);
  } finally { h.close(); }
});

test('EXPORT LOG (brand door): Copy and CSV are recorded server-side with kind, row count and time only; bad input, bad tokens and floods are refused', async () => {
  const { db } = dobDb();
  const h = await harness({ db, now: NOW });
  try {
    const c = await h.create();
    const url = '/api/client/' + c.json.token + '/selection/export-log';
    const post = (body, u) => h.brand(u || url, { method: 'POST', body });
    const ok = await post({ kind: 'csv', rows: 3 });
    assert.equal(ok.status, 200); assert.deepEqual(ok.json, { ok: true });
    assert.equal((await post({ kind: 'copy', rows: 0 })).status, 200);
    const ev = [...h.m.cols.client_link_events.docs.values()].filter((e) => e.action === 'brand_export');
    assert.equal(ev.length, 2);
    assert.deepEqual(Object.keys(ev[0]).sort(), ['_id', 'action', 'at', 'by', 'campaignId', 'kind', 'linkId', 'rows'].sort());
    assert.equal(ev[0].kind, 'csv'); assert.equal(ev[0].rows, 3); assert.ok(Date.parse(ev[0].at) > 0);
    const dump = stringify(ev);
    for (const x of SENT) assert.ok(!dump.includes(x), 'a creator value reached the export log: ' + x);
    assert.ok(!/@onehandle|example\.test|Female|1999/.test(dump));
    for (const bad of [{ kind: 'pdf', rows: 1 }, { kind: 'csv', rows: -1 }, { kind: 'csv', rows: 1.5 }, { kind: 'csv', rows: '3' }, { kind: 'csv' }, {}]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await post({ kind: 'csv', rows: 1 }, '/api/client/zzzzzzzzzzzz/selection/export-log')).status, 404);
    assert.equal((await h.brand(url, { method: 'GET' })).status === 200, false, 'a GET must not record');
    /* rate limit: ten per minute per link and address (this one already used 2 good and 6 bad: bad ones count too) */
    let last = 0; for (let i = 0; i < 12; i++) last = (await post({ kind: 'csv', rows: 1 })).status;
    assert.equal(last, 429);
  } finally { h.close(); }
});

test('EXPORT LOG (brand page): Copy and CSV ask the server first and stop when it says no', async () => {
  const run = await runPage({ path: '/c/abcdefgh12345678', payload: (() => { const p = { ok: true, campaign: { name: 'N', start: '', end: '', status: { key: 'live', en: 'Live', ko: 'x' }, headcount: 1, type: 'offline' }, counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 }, regions: [], rows: [{ handle: '@a', igUrl: 'https://www.instagram.com/a/', bucket: 'confirmed', visitDate: '', visitTime: '', people: 1, contentUrl: '', followers: 5, postedDate: '', otherSns: [], contentTypes: [], metrics: null, ageRange: 'Under 20' }] }; return p; })() });
  const before = run.fetches.length;
  assert.equal(await vm.runInContext("allowExport('csv', 1)", run.ctx), true);
  const sent = run.fetches.slice(before).filter((f) => /\/selection\/export-log/.test(f.url));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].init.method, 'POST'); assert.equal(sent[0].init.credentials, 'omit');
  assert.deepEqual(JSON.parse(sent[0].init.body), { kind: 'csv', rows: 1 });
  const m = JSON.parse(JSON.stringify(vm.runInContext('matrix()', run.ctx)));
  assert.ok(m[0].includes('Age range') && m[1].includes('Under 20'));
  const ko = await runPage({ path: '/c/abcdefgh12345678', lang: 'ko-KR', payload: run.fetches[0] && JSON.parse(JSON.stringify({ ok: true, campaign: { name: 'N', start: '', end: '', status: { key: 'live', en: 'Live', ko: 'x' }, headcount: 1, type: 'offline' }, counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 }, regions: [], rows: [{ handle: '@a', igUrl: '', bucket: 'confirmed', visitDate: '', visitTime: '', people: 1, contentUrl: '', followers: 5, postedDate: '', otherSns: [], contentTypes: [], metrics: null, ageRange: 'Under 20' }] })) });
  assert.ok(JSON.parse(JSON.stringify(vm.runInContext('matrix()', ko.ctx)))[1].includes('20세 미만'));
  const failing = await runPage({ path: '/c/abcdefgh12345678', payload: { ok: true, campaign: { name: 'N', start: '', end: '', status: { key: 'live', en: 'Live', ko: 'x' }, headcount: 1, type: 'offline' }, counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [] }, selReply: (u) => (/export-log/.test(u) ? { status: 500, json: {} } : { status: 200, json: { ok: true } }) });
  assert.equal(await vm.runInContext("allowExport('copy', 0)", failing.ctx), false, 'an export the server did not record must not go ahead');
});

/* ================= 10. sync writes only on change; the count tool; Korean export message ================= */
test('SYNC: opening the same creator again changes nothing (no write, no revision); a changed decade, a legacy DOB field or a stale ageAsOf does', () => {
  const db = { creators: [{ id: 'c1', handle: '@sample_one' }] };
  const p = { instagram: '@sample_one', dateOfBirth: '1999-06-15' };
  assert.deepEqual(CA.syncCreatorAge(db, p, NOW, CV.igHandle), { matched: 1, changed: 1 });   /* first time */
  const snap = JSON.stringify(db);
  for (const day of ['2026-12-27T03:00:00Z', '2027-03-01T03:00:00Z', '2027-06-01T03:00:00Z']) {   /* same decade, ageAsOf not stale */
    assert.deepEqual(CA.syncCreatorAge(db, p, Date.parse(day), CV.igHandle), { matched: 1, changed: 0 }, day);
    assert.equal(JSON.stringify(db), snap, 'the record changed without need on ' + day);
  }
  /* same decade but ageAsOf older than the refresh limit: one refresh write */
  const stale = Date.parse('2026-12-26T03:00:00Z') + (CA.REFRESH_ASOF_DAYS + 1) * 86400000;
  assert.equal(CA.syncCreatorAge(db, p, stale, CV.igHandle).changed, 1);
  assert.equal(db.creators[0].ageDecade, '20s');
  /* decade really changes (a 30th birthday): written */
  assert.equal(CA.syncCreatorAge(db, p, Date.parse('2029-06-16T03:00:00Z'), CV.igHandle).changed, 1);
  assert.equal(db.creators[0].ageDecade, '30s');
  /* a legacy DOB field is removed once (one write), then nothing more */
  db.creators[0].dateOfBirth = '1999-06-15';
  assert.equal(CA.syncCreatorAge(db, p, Date.parse('2029-06-17T03:00:00Z'), CV.igHandle).changed, 1);
  assert.ok(!('dateOfBirth' in db.creators[0]));
  assert.equal(CA.syncCreatorAge(db, p, Date.parse('2029-06-18T03:00:00Z'), CV.igHandle).changed, 0);
  /* a future ageAsOf (clock fixed or bad data) is repaired, not kept */
  db.creators[0].ageAsOf = '2999-01-01';
  assert.equal(CA.syncCreatorAge(db, p, Date.parse('2029-06-18T03:00:00Z'), CV.igHandle).changed, 1);
  /* the server saves only when something changed */
  assert.match(fs.readFileSync(ROOT + 'server.js', 'utf8'), /if \(!r\.changed\) return;\s*\n\s*await saveWorkspaceDoc/);
});

test('TOOL: count-dob-fields prints counts only, never a value, and reads nothing but the file it is given', async () => {
  const tool = await import('../tools/count-dob-fields.mjs');
  const secret = 'SECRET_DOB_VALUE_1987-04-03';
  const data = { db: { creators: [
    { id: 'a', handle: '@x1', dateOfBirth: secret },
    { id: 'b', handle: '@x2', birthday: secret, ageDecade: '30s', ageAsOf: '2026-12-01' },
    { id: 'c', handle: '@x3', ageDecade: '20s', ageAsOf: '2026-12-01' },
    { id: 'd', handle: '@x4' },
    { id: 'e', handle: '@x5', dob: '', age: 31 },
    null
  ] } };
  const r = tool.countDobFields(data);
  assert.deepEqual({ ...r, byField: undefined }, { ok: true, creators: 5, withDobLikeField: 3, withDecade: 2, withBoth: 1, withNeither: 1, byField: undefined });
  assert.deepEqual(r.byField, { dateOfBirth: 1, birthday: 1, birthDate: 0, dob: 0, age: 1 });
  assert.equal(tool.countDobFields({ creators: [{ dob: secret }] }).withDobLikeField, 1);      /* the db itself */
  assert.equal(tool.countDobFields({ nothing: 1 }).ok, false);
  assert.ok(!JSON.stringify(r).includes('SECRET') && !JSON.stringify(r).includes('1987') && !JSON.stringify(r).includes('@x'));
  /* the command line prints counts only: run it on a fake file in a temp folder */
  const os = require('node:os'), path = require('node:path'), cp = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dobcount-'));
  const file = path.join(dir, 'fake-workspace.json');
  fs.writeFileSync(file, JSON.stringify(data));
  try {
    const run = cp.spawnSync(process.execPath, [ROOT + 'tools/count-dob-fields.mjs', file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Creator records:\s+5/); assert.match(run.stdout, /date-of-birth-like field:\s+3/);
    assert.ok(!/SECRET|1987|@x\d|sample/i.test(run.stdout + run.stderr), 'a value reached the output');
    const bad = cp.spawnSync(process.execPath, [ROOT + 'tools/count-dob-fields.mjs', path.join(dir, 'missing.json')], { encoding: 'utf8' });
    assert.equal(bad.status, 1); assert.ok(!bad.stdout.includes('SECRET'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const src = fs.readFileSync(ROOT + 'tools/count-dob-fields.mjs', 'utf8');
  assert.doesNotMatch(src, /writeFile|appendFile|fetch\(|https?:|process\.env|child_process/);
});

test('KOREAN: the export-failed message in the Korean block is Korean, and the English block keeps the English one', () => {
  const page = fs.readFileSync(ROOT + 'client.html', 'utf8');
  const i = page.search(/\n\s*ko: \{\n/), tEn = page.slice(page.indexOf('const T = {'), i), tKo = page.slice(i, page.indexOf('};', i));
  assert.match(tEn, /exportFailed: 'The export could not be recorded/);
  assert.match(tKo, /exportFailed: '내보내기 기록을 남기지 못해 아무것도 내보내지 않았습니다\. 잠시 후 다시 시도해 주세요\.'/);
  assert.doesNotMatch(tKo, /exportFailed: '[A-Za-z]/);
});

test('HISTORY: a rebuild keeps one counts-only aggregate per link, campaign and day; a brand read writes nothing and shows no change figure without an old one', async () => {
  const h = await harness();
  try {
    const a = await h.create();
    await h.cv.afterSave(h.getDb(), 6, 'x');
    await h.cv.afterSave(h.getDb(), 7, 'y');
    const docs = [...h.m.cols.client_view_history.docs.values()];
    assert.equal(docs.length, 1, 'one per day');
    assert.deepEqual(Object.keys(docs[0]).sort(), ['_id', 'campaignId', 'day', 'expireAt', 'fol', 'linkId', 'n', 'posted']);
    h.m.spy.ops.length = 0;
    const r = await h.brand('/api/client/' + a.json.token);
    assert.equal(r.json.history, undefined, 'a snapshot made today is not a month old');
    assert.ok(!h.m.spy.ops.some((o) => /insertOne|deleteOne/.test(o)), 'the read wrote nothing');
  } finally { h.close(); }
});
