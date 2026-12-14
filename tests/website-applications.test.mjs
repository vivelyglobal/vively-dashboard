/* website-section/applications.js: counts, grouping, the confirm summary and the
   one-at-a-time sending, plus the brand-picks read. Invented data only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const A = require('../website-section/applications.js')._t;
const ws = require('../website-section/section.js');
const { mountWebsiteApi } = require('../server/website-api.js');
const SEL = require('../server/campaign-select.js');

const TODAY = '2026-12-15';
const camp = (id, over) => Object.assign({ id, status: 'published', live: true, deadline: '2026-12-20', spots: 10, approved: 0, applicants: 0 }, over);
const hex = (n) => n.toString(16).padStart(24, '0');
const row = (n, campaignId, over) => Object.assign({ id: hex(n), campaignId, campaignRemoved: false }, over);
const pager = (rows, size, over = {}) => async (page) => ({ ok: true, data: Object.assign({ items: rows.slice((page - 1) * size, page * size), page, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / size)), hiddenTest: 2 }, over) });

test('waiting counts: every page is read, counted per campaign; removed campaigns are kept apart', async () => {
  const rows = [row(1, 'a'), row(2, 'a'), row(3, 'b'), row(4, 'x', { campaignRemoved: true }), row(5, 'a')];
  const t = await A.tallyPending(pager(rows, 2));
  assert.equal(t.ok, true);
  assert.deepEqual(t.by, { a: 3, b: 1 });
  assert.equal(t.removed.length, 1);
  assert.equal(t.hiddenTest, 2);
});

test('waiting counts: a failed page, a shifting list or too many pages is a failure, never a partial count', async () => {
  const rows = [1, 2, 3, 4].map((n) => row(n, 'a'));
  const failSecond = async (page) => (page === 1 ? pager(rows, 2)(1) : { ok: false, error: 'busy' });
  assert.deepEqual(await A.tallyPending(failSecond), { ok: false, error: 'busy' });
  const shifted = async (page) => ({ ok: true, data: { items: [rows[0], rows[1]], total: 4, totalPages: 2, page } });
  assert.equal((await A.tallyPending(shifted)).ok, false);
  const endless = async (page) => ({ ok: true, data: { items: [row(page, 'a')], total: 5000, totalPages: 5000, page } });
  assert.equal((await A.tallyPending(endless)).ok, false);
});

test('campaign list: all pages, and one failed page fails the lot', async () => {
  const two = async (page) => ({ ok: true, source: 'website', data: { items: [{ id: 'c' + page }], totalPages: 2 } });
  assert.deepEqual((await A.loadAllCampaigns(two)).items.map((c) => c.id), ['c1', 'c2']);
  const bad = async (page) => (page === 2 ? { ok: false, error: 'no' } : two(page));
  assert.equal((await A.loadAllCampaigns(bad)).ok, false);
});

test('grouping: closed statuses and passed deadlines are Closed; the deadline day is still open; not live is Drafts', () => {
  assert.equal(A.groupOf(camp('a', { deadline: TODAY }), TODAY), 'live');
  assert.equal(A.groupOf(camp('a', { deadline: '2026-12-14' }), TODAY), 'closed');
  assert.equal(A.groupOf(camp('a', { deadline: '', paused: true }), TODAY), 'live');
  for (const status of ['application_closed', 'in_progress', 'completed', 'archived']) assert.equal(A.groupOf(camp('a', { status, live: false }), TODAY), 'closed', status);
  for (const status of ['draft', 'pending_review', 'revision_requested', 'rejected', 'approved', 'legacy']) assert.equal(A.groupOf(camp('a', { status, live: false }), TODAY), 'draft', status);
});

test('order and cards: waiting first, then the closest deadline; an unknown count is never shown as zero', () => {
  const list = [camp('none', { deadline: '2026-12-16' }), camp('later', { deadline: '2026-12-30' }), camp('soon', { deadline: '2026-12-18' }),
    camp('late', { deadline: '2026-12-01', approved: 3 })];
  const counts = { later: 5, soon: 2, late: 4 };
  const w = (c) => counts[c.id] || 0;
  assert.deepEqual(A.sortGroup(list, 'live', w, TODAY).map((c) => c.id), ['late', 'soon', 'later', 'none']);
  const s = A.statsOf(list, w, TODAY);
  assert.deepEqual([s.waiting, s.waitingIn, s.soon, s.soonWaiting, s.late, s.lateIn, s.approved, s.spots], [11, 3, 1, 2, 4, 1, 0, 30]);
  const u = A.statsOf(list, () => null, TODAY);
  assert.deepEqual([u.waiting, u.soon, u.late], [null, null, null]);
  const html = A.groupsHtml({ campaigns: [camp('aaa', { title: '<img src=x onerror=1>', brand: '"b"' })], waiting: () => null, removed: [], today: TODAY, approver: true });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.match(html, /data-label="Waiting"><span class="wa-sub">—</);
});

const item = (n, d = 'approved', over) => Object.assign({ id: hex(n), d, status: 'pending', name: 'Sample ' + n, handle: 'sample_' + n }, over);

test('confirm summary: who and how many, spots and approved-to-rejected warnings', () => {
  const c = A.confirmSummary([item(1), item(2), item(3, 'rejected', { status: 'approved' })], { spots: 10, approved: 9 });
  assert.equal(c.title, 'Email 3 creators now?');
  assert.equal(c.label, 'Approve 2 and reject 1');
  assert.deepEqual([c.approve.length, c.reject.length, c.warnings.length], [2, 1, 2]);
  assert.equal(A.confirmSummary([item(1, 'rejected')], null).label, 'Reject and email');
});

test('what can be decided: nothing for withdrawn or done; no approval for a removed campaign; never the same status again', () => {
  assert.deepEqual(A.decisionsFor({ status: 'pending' }), ['approved', 'rejected']);
  assert.deepEqual(A.decisionsFor({ status: 'approved' }), ['rejected']);
  assert.deepEqual(A.decisionsFor({ status: 'pending', campaignRemoved: true }), ['rejected']);
  assert.deepEqual(A.decisionsFor({ status: 'withdrawn' }), []);
  assert.deepEqual(A.decisionsFor({ status: 'done' }), []);
});

const ok = { ok: true, changed: true, emailSent: true, status: 'approved' };
function recorder(answers) {
  const calls = [];
  let open = 0;
  return { calls, post: async (body) => {
    assert.equal(++open, 1, 'one at a time');
    calls.push(body);
    await new Promise((r) => setTimeout(r, 2));
    open--;
    const a = answers[calls.length - 1] || ok;
    if (a instanceof Error) throw a;
    return a;
  } };
}

test('sending: one decide per person, with the status seen when marked', async () => {
  const r = recorder([]);
  const out = await A.sendDecisions([item(1), item(2, 'rejected')], { post: r.post });
  assert.deepEqual(r.calls, [{ action: 'decide', applicationId: hex(1), decision: 'approved', expectedStatus: 'pending' }, { action: 'decide', applicationId: hex(2), decision: 'rejected', expectedStatus: 'pending' }]);
  assert.deepEqual([out.done.length, out.failed, out.notSent.length], [2, null, 0]);
});

test('partial failure: it stops at the first problem, reports the rest as not sent and never retries', async () => {
  const items = [item(1), item(2), item(3), item(4)];
  let r = recorder([ok, { ok: false, code: 'conflict', error: 'changed' }]);
  let out = await A.sendDecisions(items, { post: r.post });
  assert.equal(r.calls.length, 2);
  assert.deepEqual([out.done.length, out.failed.item.id, out.failed.unsure, out.notSent.map((x) => x.id)], [1, hex(2), false, [hex(3), hex(4)]]);
  for (const bad of [{ ok: false, code: 'timeout' }, { ok: false, code: 'bad_response' }, new Error('offline')]) {
    r = recorder([bad]);
    out = await A.sendDecisions(items, { post: r.post });
    assert.equal(r.calls.length, 1);
    assert.equal(out.failed.unsure, true, 'may have gone through');
    assert.equal(out.notSent.length, 3);
  }
  for (const warned of [Object.assign({}, ok, { emailSent: false }), Object.assign({}, ok, { auditLogged: false })]) {
    r = recorder([warned]);
    out = await A.sendDecisions(items, { post: r.post });
    assert.equal(r.calls.length, 1);
    assert.deepEqual([out.done.length, !!out.warning, out.notSent.length], [1, true, 3]);
  }
});

test('sending: Stop ends after the current one, and a second run cannot start while one is going', async () => {
  const r = recorder([]);
  let stop = false;
  const first = A.sendDecisions([item(1), item(2)], { post: r.post, shouldStop: () => stop, progress: () => { stop = true; } });
  const second = await A.sendDecisions([item(9)], { post: r.post });
  assert.equal(second.done.length, 0);
  const out = await first;
  assert.deepEqual([out.done.length, out.stopped, out.notSent.length, r.calls.length], [1, true, 1, 1]);
});

test('the Applications tab bar is replaced by the switch inside the screen', () => {
  assert.deepEqual(ws.tabs('applications'), []);
});

/* ---- brand picks ---- */
test('brand picks: read only, only accept and optional, only the sent list of that website campaign', async () => {
  const wid = hex(77), salt = 'sample-salt';
  const key = (id) => SEL.applicantKey(salt, id);
  const writes = [];
  const coll = (docs) => ({
    find: (q = {}) => ({ toArray: async () => docs.filter((d) => Object.keys(q).every((k) => d[k] === q[k])) }),
    findOne: async (q) => docs.find((d) => Object.keys(q).every((k) => d[k] === q[k])) || null,
    updateOne: async () => writes.push('update'), insertOne: async () => writes.push('insert')
  });
  const link = { _id: 'link1', campaignId: 'cmp1', keySalt: salt };
  const tables = {
    campaign_shortlist: coll([{ _id: 'cmp1', wid, entries: [{ id: hex(1) }, { id: hex(2) }, { id: hex(3) }, { id: hex(4), hidden: true }] }]),
    campaign_selections: coll([{ _id: 'link1', state: 'sent', choices: { [key(hex(1))]: 'accept', [key(hex(2))]: 'reject', [key(hex(3))]: 'optional', [key(hex(4))]: 'accept' } }])
  };
  const select = SEL.createCampaignSelect({ MONGODB_DB: 't', getMongoClient: async () => ({ db: () => ({ collection: (n) => tables[n] || coll([]) }) }),
    clientViews: { collections: async () => ({ links: coll([link]), views: coll([]) }) }, rateLimiter: () => () => true, clientIp: () => '' });
  assert.deepEqual(await select.picks(wid), { hasList: true, sent: true, picks: { [hex(1)]: 'accept', [hex(3)]: 'optional' } });
  assert.deepEqual(await select.picks(hex(88)), { hasList: false, sent: false, picks: {} });
  assert.deepEqual(writes, [], 'nothing is written');
});

test('brand picks route: staff on the list AND approver; a bad id or a failed read is an error', async () => {
  const asked = [];
  let fail = false;
  const app = express();
  mountWebsiteApi(app, {
    env: { WEBSITE_SECTION_EMAILS: 'boss@example.test,staff@example.test', ADMIN_EMAILS: 'boss@example.test', WEBSITE_API_MOCK: '1' },
    requireStaff: (h) => (req, res) => { const u = req.headers['x-test-user']; if (!u) return res.status(401).json({}); req.session = { email: u }; return h(req, res); },
    brandPicks: async (wid) => { asked.push(wid); if (fail) throw new Error('db'); return { hasList: false, sent: false, picks: {} }; }
  });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const get = (user, q) => fetch('http://127.0.0.1:' + server.address().port + '/api/website/brand-picks' + q, { headers: user ? { 'x-test-user': user } : {} });
  try {
    const q = '?campaignId=' + hex(5);
    assert.equal((await get('', q)).status, 401);
    assert.equal((await get('other@example.test', q)).status, 403);
    assert.equal((await get('staff@example.test', q)).status, 403);
    assert.equal(asked.length, 0);
    assert.equal((await get('boss@example.test', '?campaignId=nope')).status, 400);
    const good = await get('boss@example.test', q);
    assert.equal(good.status, 200);
    assert.match(good.headers.get('cache-control'), /no-store/);
    fail = true;
    assert.equal((await get('boss@example.test', q)).status, 503);
  } finally { server.close(); }
});
