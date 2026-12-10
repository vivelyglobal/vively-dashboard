/* The Website section's campaign control page: finding or setting up the dashboard record behind a
   website campaign, and what the team page adds. Real express routes, a stand-in database and website;
   everything is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ROOT } from './helpers/client-page.mjs';

const require = createRequire(import.meta.url);
const express = require('express');
const CD = require('../server/campaign-dash.js');
const WID = 'd'.repeat(24), WID2 = 'e'.repeat(24);

async function harness(opts = {}) {
  const state = { revision: 1, audits: [], saves: 0, db: { campaigns: [{ id: 'old1', name: 'Hand made', brand: 'Made Up' }], creators: [], participants: [] } };
  const website = { read: async (req, name, q) => req.session.email === 'outsider'
    ? { ok: false, status: 403, code: 'no_access', error: 'You do not have access to the Website section.' }
    : { ok: true, data: { id: q.id, fields: { title: 'Sample <b>"Cafe"', brand: 'Made Up Brand', spots: 7, deadline: '2027-01-15' } } } };
  const dash = CD.createCampaignDash({
    getWebsite: () => website, MONGODB_DB: 't', MONGODB_URI: 'fake://', helpers: {}, pageFile: ROOT + 'client.html', log: { error() {}, warn() {}, log() {} },
    now: () => Date.parse('2026-12-10T02:00:00Z'),
    getMongoClient: async () => ({ db: () => ({ collection: () => ({ insertOne: async (d) => { if (opts.auditDown) throw new Error('down'); state.audits.push(d); } }) }) }),
    loadWorkspaceDoc: async () => ({ db: structuredClone(state.db), revision: state.revision, settings: {} }),
    saveWorkspaceDoc: async (body) => {
      await new Promise((r) => setTimeout(r, 10));
      if (body.revision !== state.revision) return { status: 409, json: { error: 'saved elsewhere' } };
      state.revision++; state.saves++; state.db = structuredClone(body.db);
      return { status: 200, json: { ok: true, revision: state.revision } };
    },
    requireStaff: (handler) => (req, res) => { const u = req.headers['x-test-user']; if (!u) return res.status(401).json({ error: 'Sign in' }); req.session = { email: u }; return handler(req, res); }
  });
  const app = express(); app.use(express.json()); dash.mount(app);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const call = async (wid, body, user = 'staff') => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/campaign-dash/by-website/' + wid,
      Object.assign({ headers: Object.assign({ 'content-type': 'application/json' }, user ? { 'x-test-user': user } : {}) }, body ? { method: 'POST', body: JSON.stringify(body) } : {}));
    return { status: r.status, json: await r.json() };
  };
  return { state, call, close: () => server.close() };
}

test('CONTROL: signed in and on the section list only; nothing is written by looking', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call(WID, null, '')).status, 401);
    assert.equal((await h.call(WID, null, 'outsider')).status, 403);
    assert.equal((await h.call(WID, {}, 'outsider')).status, 403);
    assert.equal((await h.call('nope')).status, 400);
    const g = await h.call(WID);
    assert.equal(g.json.campaignId, null);
    assert.deepEqual(g.json.candidates, [{ id: 'old1', name: 'Hand made', brand: 'Made Up' }]);
    assert.equal(h.state.saves, 0);
  } finally { h.close(); }
});

test('CONTROL: set up makes ONE record (also on a double press), with the spots as headcount and no markup from the title', async () => {
  const h = await harness();
  try {
    const [a, b] = await Promise.all([h.call(WID, {}), h.call(WID, {})]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(a.json.campaignId, b.json.campaignId);
    const made = h.state.db.campaigns.filter((c) => c.websiteCampaignId === WID);
    assert.equal(made.length, 1);
    assert.equal(made[0].targetCreators, 7); assert.equal(made[0].end, '2027-01-15');
    assert.ok(!/[<>"]/.test(made[0].name), made[0].name);
    assert.equal((await h.call(WID)).json.campaignId, made[0].id);
    assert.ok(h.state.audits.some((x) => x.action === 'campaign.website_setup'));
  } finally { h.close(); }
});

test('CONTROL: an existing record can be linked instead; a linked one cannot be taken; no audit, no save', async () => {
  const h = await harness();
  try {
    const r = await h.call(WID, { campaignId: 'old1' });
    assert.deepEqual([r.status, r.json.campaignId, r.json.created], [200, 'old1', false]);
    assert.equal(h.state.db.campaigns.length, 1);
    assert.equal((await h.call(WID2, { campaignId: 'old1' })).status, 409);
    assert.equal((await h.call(WID2, { campaignId: 'old1', brand: 'x' })).status, 400);
  } finally { h.close(); }
  const down = await harness({ auditDown: true });
  try { assert.equal((await down.call(WID, {})).status, 502); assert.equal(down.state.saves, 0); } finally { down.close(); }
});

test('CONTROL: the list opens the control page; the team page warns before every approval and uses the existing website routes', () => {
  const section = fs.readFileSync(ROOT + 'website-section/section.js', 'utf8');
  assert.match(section, /href="#\/website\/campaign\/\$\{esc\(c\.id\)\}"/);
  const team = fs.readFileSync(ROOT + 'campaign-team.js', 'utf8');
  assert.match(team, /Approve this application\? The creator is emailed immediately\./);
  assert.match(team, /if \(!\(wl\.edit && wl\.approver\)\)/);
  assert.match(team, /'\/api\/website\/person', \{ action: 'decide'/);
  assert.match(team, /'\/api\/website\/edit', \{ action: act, campaignId: wid \}/);
});
