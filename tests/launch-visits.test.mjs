/* Visit dates in the website editor, and visits creators booked on the website showing on the
   campaign page (team) and the brand page (handle, date and time only). Made-up data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ROOT, runPage } from './helpers/client-page.mjs';

const require = createRequire(import.meta.url);
const express = require('express');
const CV = require('../server/client-views.js');
const CD = require('../server/campaign-dash.js');
const SEL = require('../server/campaign-select.js');
const edit = require('../server/website-edit.js');
const editor = require('../website-section/editor.js');

const { toForm, fromForm } = editor._t;

test('editor: visit dates and time slots become the website\'s stored form; bad lines are refused', () => {
  assert.deepEqual(fromForm('visitSlots', '2099-01-07\n 2099-01-05 \n2099-01-07'), ['2099-01-05', '2099-01-07']);
  assert.deepEqual(fromForm('visitTimeSlots', '2099-01-05 14:00\n2099-01-05T9:30'), ['2099-01-05T09:30', '2099-01-05T14:00']);
  assert.deepEqual(fromForm('visitSlots', ''), []);
  for (const bad of ['2099-02-30', 'Jan 5', '2099-01-05 14:00']) assert.equal(fromForm('visitSlots', bad), undefined, bad);
  for (const bad of ['2099-01-05', '2099-01-05 24:00', '2099-01-05 14:60']) assert.equal(fromForm('visitTimeSlots', bad), undefined, bad);
  assert.equal(toForm('visitTimeSlots', ['2099-01-05T14:00']), '2099-01-05 14:00');
  assert.equal(fromForm('allowVisitReschedule', 'true'), true);
  assert.equal(fromForm('allowVisitReschedule', 'false'), false);
});

test('relay: the three visit fields pass the allow-list in their stored form only', () => {
  const body = (fields) => ({ action: 'save', campaignId: 'a'.repeat(24), expectedVersion: 1, fields });
  const ok = edit.parseEdit(body({ visitSlots: ['2099-01-05'], visitTimeSlots: ['2099-01-05T14:00'], allowVisitReschedule: false }));
  assert.equal(ok.ok, true);
  for (const bad of [{ visitSlots: '2099-01-05' }, { visitSlots: ['x'] }, { visitTimeSlots: ['2099-01-05 14:00'] }, { allowVisitReschedule: 'yes' }]) {
    assert.equal(edit.parseEdit(body(bad)).ok, false, JSON.stringify(bad));
  }
});

const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const ctx0 = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf('const PARTNER_STATUS = {'), src.indexOf('async function partnerCommentsCollection')) +
  '\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };', ctx0);
const helpers = { statusOf: ctx0.api.partnerStatusOf, visitSlot: ctx0.api.partnerVisitSlot, contentUrl: ctx0.api.partnerContentUrl, safeUrl: ctx0.api.partnerSafeUrl };

const CAMP = 'cmp_visit', WID = 'c1b2c3d4e5f60718293a4b5c';
const id = (n) => n.toString(16).padStart(24, '0');
const app = (n, status, booked) => Object.assign({ id: id(n), status, instagram: '@made_up_' + n, instagramFollowers: 100, isTest: false, campaignRemoved: false,
  fullName: 'SECRET_name' + n, email: 'SECRET_mail' + n, phone: 'SECRET_phone' + n }, booked ? { visitDate: '2099-01-05', visitTime: '14:00' } : {});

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

test('booked visits: team gets every applicant\'s, the brand only its sent list, as handle, date and time', async () => {
  const m = fakeDb();
  const applications = [app(1, 'approved', true), app(2, 'approved', true), app(3, 'approved', true), app(4, 'pending')];
  /* kind as "Set up" from the website section makes it */
  const db = { campaigns: [{ id: CAMP, brand: 'Made Up Brand', name: 'Made Up Campaign', kind: 'Paid collab', status: 'live', start: '2026-12-01', end: '2099-12-31', targetCreators: 1, websiteCampaignId: WID }], creators: [], participants: [], socialContent: [] };
  const website = { read: async () => ({ ok: false, status: 400 }), people: async () => ({ ok: true, data: { page: 1, totalPages: 1, items: structuredClone(applications) } }) };
  const staff = (handler) => async (req, res) => { req.session = { email: 'team member' }; return handler(req, res); };
  const base = { getMongoClient: async () => m.client, MONGODB_DB: 't', MONGODB_URI: 'fake://', log: { error() {}, warn() {}, log() {} } };
  let select;
  const cv = CV.createClientViews({ ...base, loadWorkspaceDoc: async () => ({ db, revision: 1 }), getWorkspaceRevision: async () => 1, requireStaff: staff,
    rateLimiter: () => () => true, clientIp: () => 'ip', helpers, pageFile: ROOT + 'client.html', bookedVisits: (c) => select.bookedVisits(c) });
  select = SEL.createCampaignSelect({ ...base, clientViews: cv, rateLimiter: () => () => true, clientIp: () => 'ip' });
  const dash = CD.createCampaignDash({ ...base, select, getWebsite: () => website, loadWorkspaceDoc: async () => ({ db, revision: 1 }),
    saveWorkspaceDoc: async () => ({ status: 200, json: { revision: 2 } }), requireStaff: staff, helpers, pageFile: ROOT + 'client.html' });
  const server = express();
  server.use(express.json());
  cv.mount(server); select.mountBrand(server); dash.mount(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const url = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, body) => {
    const r = await fetch(url + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return r.json();
  };
  const D = '/api/campaign-dash/' + CAMP;
  try {
    const loaded = await call(D + '/applicants');
    assert.deepEqual([loaded.rows[0].visitDate, loaded.rows[0].visitTime], ['2099-01-05', '14:00']);
    const team = await call(D);
    assert.deepEqual(team.booked.map((b) => b.handle), ['@made_up_1', '@made_up_2', '@made_up_3']);

    await call(D + '/shortlist', { applicationIds: [id(1), id(4)], sent: true });
    const token = (await call('/api/client-links', { campaignId: CAMP, open: true })).token;
    const brand = await call('/api/client/' + token);
    assert.deepEqual(brand.booked, [{ handle: '@made_up_1', igUrl: 'https://www.instagram.com/made_up_1/', visitDate: '2099-01-05', visitTime: '14:00' }]);
    const sel = await call('/api/client/' + token + '/selection');
    assert.ok(sel.applicants.every((a) => !('visitDate' in a)), 'the selection list keeps its fixed fields');
    assert.ok(!JSON.stringify([brand, sel, team.booked]).includes('SECRET'), 'no name, email or phone');

    /* the pages, run against these payloads */
    const draw = async (path, payload, extra) => {
      const run = await runPage(Object.assign({ path, payload }, extra));
      vm.runInContext("current = 'schedule'; scheduleMode = 'list'; scheduleDate = '2099-01-05'; render()", run.ctx);
      return run.out();
    };
    const brandPage = await draw('/c/' + token, brand);
    assert.ok(brandPage.includes('@made_up_1') && brandPage.includes('14:00') && !brandPage.includes('No visits scheduled yet'));
    assert.ok(!brandPage.includes('more than 2 share'), 'no slot warning for the brand');
    const teamPage = await draw('/campaign/' + CAMP, team);
    assert.ok(teamPage.includes('@made_up_3') && teamPage.includes('3 creators are booked on'), 'third creator in one slot warns the team');
    const two = await draw('/campaign/' + CAMP, Object.assign({}, team, { booked: team.booked.slice(0, 2) }));
    assert.ok(!two.includes('more than 2 share'), 'two in a slot is fine');

    /* taking an approval back removes the booked visit before the next load */
    await select.onDecision(id(1), 'rejected');
    assert.ok(!(await call('/api/client/' + token)).booked);
    assert.deepEqual((await call(D)).booked.map((b) => b.handle), ['@made_up_2', '@made_up_3']);
  } finally { listener.close(); }
});
