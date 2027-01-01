/* Test helper (tests/brand-cold-start.test.mjs). Fake data only. Preload for the REAL server.js: replaces the `mongodb` package with an in-memory fake that has
   simulated connect time and a round trip on every operation, and seeds fake brand links.
   Fake data only. Env: FX_REPO (worktree path), FX_LINKS (40), FX_N (60 creators per link), FX_RTT (100 ms),
   FX_CONNECT (connect cost in ms, default 1500), FX_OUT (file to write the fake tokens to), FX_TRACE=1 prints one line per operation. */
const Module = require('module'), fs = require('fs'), vm = require('vm'), crypto = require('crypto');
const REPO = process.env.FX_REPO;
const LINKS = Number(process.env.FX_LINKS || 40), N = Number(process.env.FX_N || 60), RTT = Number(process.env.FX_RTT || 100), CONNECT = Number(process.env.FX_CONNECT || 1500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
if (!REPO) throw new Error('FX_REPO is required');
const dup = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
const get = (d, k) => k.split('.').reduce((a, p) => (a == null ? undefined : a[p]), d);
function match(d, f) {
  return Object.entries(f || {}).every(([k, v]) => {
    const x = get(d, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some((o) => o[0] === '$')) {
      if ('$in' in v && !v.$in.includes(x)) return false;
      if ('$ne' in v && x === v.$ne) return false;
      if ('$exists' in v && ((x !== undefined) !== v.$exists)) return false;
      if ('$lt' in v && !(x < v.$lt)) return false;
      if ('$lte' in v && !(x <= v.$lte)) return false;
      if ('$gte' in v && !(x >= v.$gte)) return false;
      return true;
    }
    return x === v;
  });
}
const stores = {};
class Col {
  constructor(n) { this.n = n; this.docs = new Map(); }
  async _t(op) { if (process.env.FX_TRACE) console.log('FXOP ' + (Date.now() - T0) + ' ' + this.n + '.' + op); if (RTT) await sleep(RTT); }
  async createIndex() { await this._t('createIndex'); return 'ix'; }
  async findOne(f) { await this._t('findOne'); for (const d of this.docs.values()) if (match(d, f)) return structuredClone(d); return null; }
  find(f) { const self = this; let lim = 0;
    const cur = { sort() { return cur; }, limit(n) { lim = n; return cur; }, project() { return cur; }, skip() { return cur; },
      async toArray() { await self._t('find'); let r = [...self.docs.values()].filter((d) => match(d, f)).map((d) => structuredClone(d)); if (lim) r = r.slice(0, lim); return r; } };
    return cur; }
  async countDocuments(f) { await this._t('count'); return [...this.docs.values()].filter((d) => match(d, f)).length; }
  async insertOne(doc) { await this._t('insertOne'); if (doc._id !== undefined && this.docs.has(doc._id)) throw dup(); const id = doc._id === undefined ? crypto.randomUUID() : doc._id; this.docs.set(id, Object.assign({ _id: id }, structuredClone(doc))); return { insertedId: id }; }
  async updateOne(f, u, o) { await this._t('updateOne');
    for (const [id, d] of this.docs) if (match(d, f)) { const n = Object.assign({}, d, structuredClone(u.$set || {})); for (const [k, v] of Object.entries(u.$inc || {})) n[k] = (n[k] || 0) + v; this.docs.set(id, n); return { matchedCount: 1, modifiedCount: 1 }; }
    if (o && o.upsert) { const id = f._id === undefined ? crypto.randomUUID() : f._id; if (this.docs.has(id)) throw dup(); this.docs.set(id, Object.assign({ _id: id }, structuredClone(u.$set || {}))); return { upsertedCount: 1 }; }
    return { matchedCount: 0 }; }
  async updateMany() { await this._t('updateMany'); return { matchedCount: 0 }; }
  async replaceOne(f, d, o) { await this._t('replaceOne'); this.docs.set(f._id, structuredClone(d)); return { matchedCount: 1 }; }
  async deleteOne(f) { await this._t('deleteOne'); for (const [id, d] of this.docs) if (match(d, f)) { this.docs.delete(id); return { deletedCount: 1 }; } return { deletedCount: 0 }; }
  async deleteMany() { await this._t('deleteMany'); return { deletedCount: 0 }; }
}
const col = (n) => (stores[n] = stores[n] || new Col(n));
class MongoClient {
  constructor() {}
  async connect() { if (process.env.FX_TRACE) console.log('FXOP ' + (Date.now() - T0) + ' client.connect'); await sleep(CONNECT); console.log('FXCONNECTED ' + (Date.now() - T0)); return this; }
  db() { return { collection: col }; }
  async close() {}
}
// ---- seed (fake data): real buildClientView on a fake workspace ----
function seed() {
  const CV = require(REPO + '/server/client-views.js');
  const src = fs.readFileSync(REPO + '/server.js', 'utf8');
  const ctx = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
  vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) + '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx);
  const r = ctx.api, helpers = { statusOf: r.partnerStatusOf, visitSlot: r.partnerVisitSlot, contentUrl: r.partnerContentUrl, safeUrl: r.partnerSafeUrl, now: () => Date.now(), showGender: () => false, showNationality: () => true };
  const campaigns = [], creators = [], participants = [], socialContent = [], tokens = [];
  const hex = (n) => n.toString(16).padStart(24, '0');
  const reach = [];
  for (let m = 0; m < LINKS; m++) {
    const cid = 'cmp' + m;
    campaigns.push({ id: cid, brand: 'Brand ' + m, name: 'Campaign ' + m, kind: 'Offline Visit', status: 'live', start: '2026-12-01', end: '2027-01-31', targetCreators: 20, websiteCampaignId: hex(m + 1) });
    for (let i = 0; i < N; i++) {
      const id = 'c' + m + '_' + i;
      creators.push({ id, handle: '@fx_' + m + '_' + i, name: 'Name ' + id, followers: 3000 + i * 700, country: 'Korea', nationality: ['Korean', 'Japanese', 'Thai', 'French'][i % 4], gender: 'Female', notes: 'x'.repeat(200) });
      participants.push({ id: 'p' + id, campaignId: cid, creatorId: id, stage: i % 3 ? 'confirmed' : 'live', importedStatus: i % 3 ? 'Confirmed' : 'Uploaded', confirmedVisitAt: '2027-01-0' + (1 + i % 8) + ' 14:00', headcount: '2', formNotes: 'y'.repeat(150) });
      if (i < N / 2) socialContent.push({ participantId: 'p' + id, postedAt: '2026-12-10', url: 'https://www.instagram.com/reel/' + id + '/', format: 'Reel', views: 20000 + i, likes: 900, comments: 30, shares: 5, saves: 9, caption: 'z'.repeat(300) });
      reach.push({ handle: 'fx_' + m + '_' + i, views: [9000 + i, 7000, 6000], readAt: new Date().toISOString().slice(0, 10), avatarKey: 'av' + String(m * N + i).padStart(8, '0'), thumbKeys: ['ta' + String(m * N + i).padStart(8, '0')] });
    }
  }
  const db = { campaigns, creators, participants, socialContent };
  col('workspace').docs.set('shared', { _id: 'shared', db, settings: {}, revision: 5, savedAt: '2026-12-25T09:00:00Z' });
  col('perf_snapshot').docs.set('creator_reach', { _id: 'creator_reach', entries: reach, at: new Date().toISOString() });
  for (let m = 0; m < LINKS; m++) {
    const cid = 'cmp' + m, token = crypto.randomBytes(24).toString('base64url'), lid = 'lnk_fx' + m;
    tokens.push(token);
    col('client_links').docs.set(lid, { _id: lid, campaignId: cid, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), createdAt: '2026-12-20T00:00:00Z', expiresAt: '2027-12-01T00:00:00Z', revokedAt: null, keySalt: 'salt' + m,
      campaigns: [{ campaignId: cid, tab: 'tab' + String(m).padStart(5, '0'), name: 'Campaign ' + m, open: true }] });
    const b = CV.buildClientView(db, cid, helpers); b.campaignId = cid;
    col('client_views').docs.set(lid, { _id: lid, campaignId: cid, builtRevision: 5, builtAt: '2026-12-25T09:00:01Z', sourceSavedAt: '2026-12-25T09:00:00Z', payload: { campaign: b.campaign, counts: b.counts, rows: b.rows, regions: b.regions || [] } });
    const entries = [];
    for (let i = 0; i < N; i++) entries.push({ id: hex(m * 1000 + i + 1), item: { handle: '@app_' + m + '_' + i, igUrl: 'https://www.instagram.com/app_' + m + '_' + i + '/', followers: 5000 + i, contentTypes: ['Reel'], otherSns: ['TikTok'], vivelyConfirmed: i % 2 === 0, nationality: 'Thai', visitDate: i % 2 ? '' : '2027-01-05', visitTime: '14:00', tiktok: '', tiktokFollowers: 0 } });
    col('campaign_shortlist').docs.set(cid, { _id: cid, wid: hex(m + 1), updatedAt: '2026-12-26T00:00:00Z', entries });
    col('campaign_selections').docs.set(lid, { _id: lid, linkId: lid, campaignId: cid, version: 3, state: 'sent', choices: {}, schedule: {}, createdAt: 'x' });
  }
  if (process.env.FX_OUT) fs.writeFileSync(process.env.FX_OUT, JSON.stringify({ tokens }));
}
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'mongodb') return { MongoClient, ObjectId: function ObjectId(x) { return x; } };
  return origLoad.apply(this, arguments);
};
const S0=Date.now(); seed(); console.log("FXSEEDED "+Date.now()+" seedMs="+(Date.now()-S0));
