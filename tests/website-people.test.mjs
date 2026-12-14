/* POST /api/website/person (creator personal data, approve / reject), the
   campaign "remove" action, the short applications cache, and the pure screen
   pieces that go with them. The website is never contacted: a stand-in fetch
   answers and records. Every person, key and address here is made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const edit = require('../server/website-edit.js');
const people = require('../server/website-people.js');
const ui = require('../website-section/section.js')._t;

const KP = crypto.generateKeyPairSync('ed25519');
const STAFF = 'staff@example.test', APPROVER = 'approver@example.test';
const AID = 'ab0000000000000000000001', CID = 'ca0000000000000000000001';
const BASE = 'https://website.example.invalid/api';
const ENV = {
  WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
  WEBSITE_APPROVAL_SIGNING_KEY: KP.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  WEBSITE_SECTION_EMAILS: `${STAFF}, ${APPROVER}`, ADMIN_EMAILS: APPROVER, NODE_ENV: 'test'
};
const USERS = { staff: STAFF, approver: APPROVER };
const requireStaff = (handler) => async (req, res) => {
  const who = USERS[req.headers['x-test-user']];
  if (!who) return res.status(401).json({ error: 'Sign in to continue.' });
  req.session = { email: who };
  return handler(req, res);
};
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) });

async function boot({ env = ENV, answer, now } = {}) {
  const calls = [];
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env, now, fetchImpl: async (url, init) => { calls.push({ url, init }); return answer(url, init); } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const call = (path, { method = 'GET', user = 'approver', body, origin = `http://127.0.0.1:${port}` } = {}) => new Promise((resolve, reject) => {
    const headers = { origin };
    if (user) headers['x-test-user'] = user;
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text: b, json: j }); });
    });
    r.on('error', reject); if (data !== undefined) r.write(data); r.end();
  });
  const person = (body, opts) => call('/api/website/person', { method: 'POST', body, ...(opts || {}) });
  return { calls, call, person, close: () => server.close() };
}
const logs = [];
const quiet = async (fn) => {
  const e = console.error, l = console.log;
  logs.length = 0;
  console.error = console.log = (...a) => logs.push(a.join(' '));
  try { return await fn(); } finally { console.error = e; console.log = l; }
};

const RECORD = { id: AID, campaignId: CID, campaignTitle: 'Sample campaign', status: 'pending', appliedAt: '2026-12-01T01:02:00.000Z', username: 'sample_person',
  fullName: 'Sample Person', email: 'sample.person@example.test', phone: '+82 01000000000', instagram: 'sample.person', address: '1 Sample Road\nSample City',
  message: 'Hello', passwordHash: 'NEVER', googleId: 'NEVER' };

test('only an approver, same origin, known shapes: refused before anything is sent', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, application: RECORD }) });
  try {
    const body = { action: 'application', applicationId: AID };
    assert.equal((await t.person(body, { user: null })).status, 401);
    const staffOnly = await t.person(body, { user: 'staff' });
    assert.equal(staffOnly.status, 403); assert.equal(staffOnly.json.code, 'not_approver');
    assert.equal((await t.person(body, { origin: 'https://evil.example.invalid' })).status, 403);
    for (const bad of [{}, { action: 'delete', applicationId: AID }, { action: 'application', applicationId: 'x' }, { action: 'application', applicationId: AID, extra: 1 },
      { action: 'creator', username: { $ne: null } }, { action: 'decide', applicationId: AID, decision: 'done', expectedStatus: 'pending' },
      { action: 'decide', applicationId: AID, decision: 'approved' }]) {
      assert.equal((await t.person(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await t.call('/api/website/person')).status, 404, 'no GET');
    assert.equal(t.calls.length, 0, 'nothing reached the website');
  } finally { t.close(); }
}));

test('a view: signed note for that route and person, write key, no-store, allow-listed fields, not cached, not logged', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, application: RECORD, secret: 'NEVER' }) });
  try {
    const a = await t.person({ action: 'application', applicationId: AID });
    await t.person({ action: 'application', applicationId: AID });
    assert.equal(a.status, 200);
    assert.match(a.headers['cache-control'], /no-store/);
    assert.equal(a.json.application.email, 'sample.person@example.test');
    assert.equal(a.json.application.address, '1 Sample Road\nSample City');
    assert.ok(!a.text.includes('NEVER'));
    assert.equal(t.calls.length, 2, 'asked again every time: nothing is kept');
    const c = t.calls[0];
    assert.equal(c.url, BASE + '/admin-service-people');
    assert.equal(c.init.method, 'POST');
    assert.equal(c.init.headers[edit.KEY_HEADER], ENV.WEBSITE_SERVICE_KEY_WRITE);
    const note = JSON.parse(Buffer.from(c.init.headers[edit.NOTE_HEADER].split('.')[1], 'base64url').toString('utf8'));
    assert.equal(note.route, 'admin-service-people'); assert.equal(note.actor, APPROVER);
    assert.equal(note.bodyHash, edit.bodyHash(JSON.parse(c.init.body)));
    assert.doesNotMatch(logs.join('\n'), /Sample Person|sample\.person|01000000000/);
  } finally { t.close(); }
}));

test('decisions and failures: result passed on, website reasons shown, a broken answer is an error', () => quiet(async () => {
  let reply = jsonRes({ ok: true, id: AID, status: 'approved', changed: true, emailSent: false, auditLogged: true });
  const t = await boot({ answer: () => reply });
  try {
    const body = { action: 'decide', applicationId: AID, decision: 'approved', expectedStatus: 'pending' };
    const ok = await t.person(body);
    assert.deepEqual(ok.json, { ok: true, auditLogged: true, id: AID, status: 'approved', changed: true, emailSent: false });
    reply = jsonRes({ error: 'The application status changed. Refresh and try again.' }, 409);
    const stale = await t.person(body);
    assert.equal(stale.status, 409); assert.match(stale.json.error, /status changed/);
    reply = jsonRes({ error: 'Only an approver can do this' }, 403);
    assert.equal((await t.person(body)).json.code, 'site_not_approver');
    reply = jsonRes({ ok: true });
    assert.equal((await t.person({ action: 'creator', username: 'sample_person' })).json.code, 'bad_response');
  } finally { t.close(); }
}));

test('sample mode never asks the website for a person', () => quiet(async () => {
  const t = await boot({ env: { ...ENV, WEBSITE_API_MOCK: '1' }, answer: () => { throw new Error('must not be called'); } });
  try {
    assert.equal((await t.person({ action: 'application', applicationId: AID })).status, 503);
    assert.equal(t.calls.length, 0);
  } finally { t.close(); }
}));

test('applications are cached for seconds, not minutes, and say how many test ones are hidden', () => quiet(async () => {
  let now = 1_700_000_000_000;
  const page = { page: 1, pageSize: 25, total: 0, totalPages: 1, hiddenTest: 2, items: [] };
  const t = await boot({ now: () => now, answer: () => jsonRes(page) });
  try {
    const a = await t.call('/api/website/applications');
    assert.equal(a.json.data.hiddenTest, 2);
    now += 9_000; assert.equal((await t.call('/api/website/applications')).json.cached, true);
    now += 2_000; assert.equal((await t.call('/api/website/applications')).json.cached, false);
    assert.equal(t.calls.length, 2);
  } finally { t.close(); }
}));

test('remove is a campaign write like trash: no approver needed, only the campaign id', () => {
  assert.deepEqual(edit.parseEdit({ action: 'remove', campaignId: CID }), { ok: true, body: { action: 'remove', campaignId: CID }, approver: false });
  assert.equal(edit.parseEdit({ action: 'remove', campaignId: CID, fields: {} }).ok, false);
  assert.equal(edit.parseEdit({ action: 'remove' }).ok, false);
});

/* ---- screen pieces ------------------------------------------------------- */

test('Instagram link: only https instagram.com, built from a plain handle', () => {
  for (const [raw, h] of [['sample.person', 'sample.person'], ['@sample_1', 'sample_1'], ['https://instagram.com/sample/?hl=en', 'sample'], ['www.instagram.com/sample', 'sample']]) {
    assert.equal(ui.instagramHandle(raw), h, raw);
  }
  for (const bad of ['javascript:alert(1)', 'https://evil.example.invalid/x', 'https://instagram.com.evil.example.invalid/x', 'a b', '"><img>', '..', '']) {
    assert.equal(ui.instagramHandle(bad), '', bad);
    assert.doesNotMatch(ui.instagramLink(bad), /<a /, bad);
  }
  assert.match(ui.instagramLink('@sample_1'), /^<a href="https:\/\/www\.instagram\.com\/sample_1\/" target="_blank" rel="noopener noreferrer"/);
});

test('the application sheet: every field, "Not provided" for gaps, everything escaped', () => {
  const html = ui.applicationHtml({ ...RECORD, fullName: '<img src=x onerror=1>', kakaoId: '', nationality: '', tiktok: '' });
  for (const label of ['Submission time', 'Status', 'Full name', 'Address', 'Phone', 'Instagram link', 'Kakao ID', 'Nationality', 'Email', 'TikTok', 'Message', 'Campaign']) {
    assert.ok(html.includes('<dt>' + label + '</dt>'), label);
  }
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('<dt>Kakao ID</dt><dd><span class="wb-none">Not provided</span>'));
  assert.match(html, /data-decide="approved" >Approve/);
  assert.match(ui.applicationHtml({ ...RECORD, status: 'approved' }), /data-decide="approved" disabled/);
  assert.doesNotMatch(ui.applicationHtml({ ...RECORD, status: 'withdrawn' }), /data-decide/);
  assert.equal(ui.fmtWhen('2026-12-01T16:30:00.000Z'), 'Dec 2, 2026, 01:30 (Korea time)');
  assert.match(ui.decidedText({ changed: true, status: 'approved', emailSent: false }), /could NOT be sent/);
});

test('campaign columns: time left counts the deadline day as open; spots left from approved', () => {
  assert.equal(ui.timeLeft('2026-12-09', 'published', '2026-12-09'), 'Ends today');
  assert.equal(ui.timeLeft('2026-12-10', 'published', '2026-12-09'), '1 day');
  assert.equal(ui.timeLeft('2026-12-19', 'published', '2026-12-09'), '10 days');
  assert.equal(ui.timeLeft('2026-12-08', 'published', '2026-12-09'), 'Closed');
  assert.equal(ui.timeLeft('2027-01-01', 'application_closed', '2026-12-09'), 'Closed');
  assert.equal(ui.timeLeft('', 'draft', '2026-12-09'), '—');
  assert.equal(ui.spotsLeft(5, 2), '3'); assert.equal(ui.spotsLeft(2, 4), '0');
  assert.equal(ui.spotsLeft(null, 4), 'No limit'); assert.equal(ui.spotsLeft(5, null), '—');
  assert.ok(!ui.REMOVABLE.includes('completed') && ui.REMOVABLE.includes('published'));
});

test('hidden test applications are announced; applications are never reused in the browser', () => {
  assert.match(ui.hiddenNote({ hiddenTest: 1 }), /1 application is hidden/);
  assert.match(ui.hiddenNote({ hiddenTest: 3 }), /3 applications are hidden/);
  assert.equal(ui.hiddenNote({ hiddenTest: 0 }), '');
  assert.equal(ui.keepFor('applications'), 0);
});

test('the screen file stores nothing in the browser, and the queue rows are left aligned', () => {
  const js = fs.readFileSync(new URL('../website-section/section.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  const css = fs.readFileSync(new URL('../website-section/section.css', import.meta.url), 'utf8');
  assert.match(css, /\.wb-queue \.q \.who \{[^}]*align-items: flex-start;[^}]*text-align: left;/);
});

/* ---- the approver's applications table and removed campaigns ------------- */

const ROW = { id: AID, appliedAt: '2026-12-01T01:02:00.000Z', status: 'pending', fullName: '=HYPERLINK("x")', nationality: 'Sample country', instagram: '@sample.person',
  instagramFollowers: 1200, tiktok: 'sample_tt', phone: '+82 01000000000', email: 'sample.person@example.test', gender: 'Female', contentType: 'Reel', passwordHash: 'NEVER', address: 'NEVER' };

test('the table list: approvers only, signed, allow-listed columns, never cached', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, page: 1, pageSize: 25, total: 1, totalPages: 1, hiddenTest: 0, items: [ROW] }) });
  try {
    const body = { action: 'applications', page: 1, status: 'pending', includeTest: false, sort: 'created_desc', forCampaign: CID };
    assert.equal((await t.person(body, { user: 'staff' })).status, 403);
    for (const bad of [{ action: 'applications', page: 0 }, { action: 'applications', status: 'x' }, { action: 'applications', pageSize: 500 }, { action: 'applications', forCampaign: 'x' }]) {
      assert.equal((await t.person(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal(t.calls.length, 0);
    const a = await t.person(body);
    await t.person(body);
    assert.equal(a.status, 200); assert.match(a.headers['cache-control'], /no-store/);
    assert.equal(a.json.items[0].email, 'sample.person@example.test');
    assert.ok(!a.text.includes('NEVER'));
    assert.equal(t.calls.length, 2, 'not cached');
    assert.deepEqual(JSON.parse(t.calls[0].init.body), { action: 'applications', page: 1, status: 'pending', forCampaign: CID, includeTest: false, sort: 'created_desc' });
    assert.doesNotMatch(logs.join('\n'), /sample\.person/);
  } finally { t.close(); }
}));

const HEADERS = ['Submission time', 'Content link', 'Status', 'Full name', 'Nationality', 'Visit date', 'Instagram link', 'Instagram followers', 'Other active SNS',
  'Phone number', 'Secondary usage rights', 'Email address', 'Kakao ID', 'Gender', 'Type of content'];

test('the table: the fifteen columns in order, dashes for what is not collected, escaped', () => {
  assert.deepEqual(ui.COLUMNS.map((c) => c[0]), HEADERS);
  const html = ui.tableHtml([{ ...ROW, fullName: '<script>x</script>' }]);
  const heads = [...html.matchAll(/<th scope="col"><svg[\s\S]*?<\/svg>([^<]+)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(heads, HEADERS);
  assert.ok(!html.includes('<script>'));
  const cells = [...html.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
  assert.equal(cells.length, 15);
  for (const i of [1, 10, 12]) assert.match(cells[i], /—/, HEADERS[i]);
  assert.match(cells[6], /href="https:\/\/www\.instagram\.com\/sample\.person\/"/);
  assert.match(ui.tableHtml([{ ...ROW, campaignRemoved: true }]), /Campaign removed/);
});

test('Copy table: tab separated, one line per row, formulas neutralised', () => {
  const lines = ui.tsv([{ ...ROW, nationality: 'two\nlines\there' }]).split('\r\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].split('\t'), HEADERS);
  const cells = lines[1].split('\t');
  assert.equal(cells.length, 15);
  assert.equal(cells[3], '\'=HYPERLINK("x")');
  assert.equal(cells[4], 'two lines here');
  assert.equal(cells[6], 'https://www.instagram.com/sample.person/');
  assert.equal(cells[9], "'+82 01000000000");
  for (const bad of ['=1+1', '+1', '-1', '@SUM(A1)', '  =1', '\t=1', '"quoted']) assert.ok(ui.tsvCell(bad).startsWith("'"), JSON.stringify(bad));
  assert.equal(ui.tsvCell('plain'), 'plain');
});

test('a removed campaign: no Approve on the application, and it says so', () => {
  const html = ui.applicationHtml({ ...RECORD, campaignRemoved: true });
  assert.match(html, /Campaign removed/);
  assert.doesNotMatch(html, /data-decide="approved"/);
  assert.match(html, /data-decide="rejected"/);
});

test('the partner and brand pages have no way to these columns', () => {
  for (const f of ['client.html', 'partner.html', 'book.html', 'server/client-views.js']) {
    assert.doesNotMatch(fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8'), /api\/website|website-section|website-people|admin-service-people/, f);
  }
});

test('a decision made here is reported to the brand list; a view is not', () => quiet(async () => {
  const seen = [];
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env: ENV, onDecision: async (...a) => { seen.push(a); },
    fetchImpl: async (url, init) => jsonRes(JSON.parse(init.body).action === 'decide' ? { ok: true, id: AID, changed: true, status: 'approved', emailSent: true } : { ok: true, application: RECORD }) });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    const post = (body) => fetch(origin + '/api/website/person', { method: 'POST', headers: { origin, 'x-test-user': 'approver', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ action: 'application', applicationId: AID })).status, 200);
    assert.equal((await post({ action: 'decide', applicationId: AID, decision: 'approved', expectedStatus: 'pending' })).status, 200);
    assert.deepEqual(seen, [[AID, 'approved']]);
  } finally { server.close(); }
}));

/* ---- creator details the team fills in ("team-details") ----------------- */

test('team details: approvers only, same origin, the five fields only, sent on signed; the answer is allow-listed', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, id: AID, changed: true, fields: ['instagramFollowers', 'tiktok', 'email'], secret: 'NEVER' }) });
  try {
    const body = { action: 'team-details', applicationId: AID, fields: { instagramFollowers: 5400, tiktok: ' sample_tt ', youtube: null } };
    assert.equal((await t.person(body, { user: 'staff' })).status, 403);
    assert.equal((await t.person(body, { origin: 'https://evil.example.invalid' })).status, 403);
    for (const fields of [{}, { email: 'a@example.test' }, { phone: '1' }, { kakaoId: 'k' }, { fullName: 'n' }, { instagram: 'h' }, { instagramFollowers: -1 },
      { instagramFollowers: '5' }, { tiktokFollowers: 1.5 }, { youtubeSubscribers: 2e9 }, { tiktok: '' }, { youtube: '<b>' }, { tiktok: { $ne: 1 } }, null, []]) {
      assert.equal((await t.person({ action: 'team-details', applicationId: AID, fields })).status, 400, JSON.stringify(fields));
    }
    assert.equal(t.calls.length, 0, 'nothing reached the website');
    const r = await t.person(body);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { ok: true, auditLogged: true, id: AID, changed: true, fields: ['instagramFollowers', 'tiktok'] });
    assert.deepEqual(JSON.parse(t.calls[0].init.body), { action: 'team-details', applicationId: AID, fields: { instagramFollowers: 5400, tiktok: 'sample_tt', youtube: null } });
    assert.ok(t.calls[0].init.headers['x-vively-approval-note'], 'signed like every other change');
  } finally { t.close(); }
}));

test('team details: the list and the application keep the values and which the team entered', () => {
  const shape = people.shapePerson('applications')({ ok: true, page: 1, pageSize: 25, total: 1, totalPages: 1,
    items: [{ id: AID, instagramFollowers: 5400, tiktokFollowers: null, youtubeSubscribers: 0, youtube: 'chan', teamFields: ['instagramFollowers', 'youtubeSubscribers', 'email'] }] });
  const row = shape.items[0];
  assert.deepEqual([row.instagramFollowers, row.tiktokFollowers, row.youtubeSubscribers, row.youtube], [5400, null, 0, 'chan']);
  assert.deepEqual(row.teamFields, ['instagramFollowers', 'youtubeSubscribers']);
  /* an older application (no terms version) keeps its followers too */
  const one = people.shapePerson('application')({ ok: true, application: Object.assign({}, RECORD, { instagramFollowers: 12, teamFields: ['instagramFollowers'],
    teamEdits: { instagramFollowers: { by: APPROVER, at: '2026-12-15T00:00:00.000Z' }, email: { by: 'x' } } }) }).application;
  assert.equal(one.instagramFollowers, 12);
  assert.deepEqual(Object.keys(one.teamEdits), ['instagramFollowers']);
});

test('team details on screen: unknown is a dash, team values are marked and escaped, only changes are sent', () => {
  const base = { instagramFollowers: 0, tiktokFollowers: null, youtubeSubscribers: 0, tiktok: 'old_tt', youtube: '', teamFields: ['youtubeSubscribers'] };
  assert.equal(ui.followersCell(base), '–');
  assert.match(ui.followersCell({ instagramFollowers: 5400, teamFields: ['instagramFollowers'] }), /^5,400 .*added by team/);
  assert.equal(ui.teamText(base, 'youtubeSubscribers'), '0', 'a 0 the team entered is shown');
  const html = ui.applicationHtml(Object.assign({}, RECORD, base, { tiktok: '<img src=x>', teamFields: ['tiktok'], teamEdits: { tiktok: { by: '<b>@x', at: '' } } }));
  assert.ok(!html.includes('<img src=x>') && !html.includes('<b>@x'));
  assert.match(html, /Edit followers and handles/);
  const same = { instagramFollowers: '', tiktok: 'old_tt', tiktokFollowers: '', youtube: '', youtubeSubscribers: '0' };
  assert.deepEqual(ui.teamChanges(base, same), { fields: {} });
  assert.deepEqual(ui.teamChanges(base, Object.assign({}, same, { instagramFollowers: '5,400', tiktok: '', youtubeSubscribers: '' })),
    { fields: { instagramFollowers: 5400, youtubeSubscribers: null } }, 'emptying the creator answer does nothing; emptying a team value removes it');
  assert.match(ui.teamChanges(base, Object.assign({}, same, { tiktokFollowers: '1.2k' })).error, /whole number/);
});

/* the applicant row on the campaign page: campaign-team.js run against a small stand-in page */
test('team details from a campaign applicant row: form opens, sends only the change, reads applicants again', async () => {
  const vm = await import('node:vm');
  const window = {}, fetches = [];
  const row = { id: AID, instagram: '@sample', igUrl: '', fullName: 'Sample', status: 'pending', followers: 0, tiktok: '', youtube: '', tiktokFollowers: null,
    youtubeSubscribers: null, teamFields: [], sent: true, canSend: true, brandChoice: 'none' };
  const sandbox = { window, location: { pathname: '/campaign/cmp_x', origin: 'https://dash.example.invalid' }, navigator: {}, confirm: () => true, setTimeout,
    encodeURIComponent, Date, Number, String, Object, Promise, Array, isNaN, RegExp, Math, JSON,
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init: init || {} });
      let j = { ok: true };
      if (String(url) === '/api/website/status') j = { ok: true, edit: 'on', approver: true };
      else if (/\/applicants$/.test(url)) {
        const saved = fetches.some((f) => f.url === '/api/website/person');
        j = { ok: true, rows: [Object.assign({}, row, saved ? { followers: 5400, teamFields: ['instagramFollowers'] } : {})] };
      }
      return { ok: true, status: 200, json: async () => j };
    } };
  vm.runInContext(fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8'), vm.createContext(sandbox));
  let html = '', handlers = {};
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const el = (key, attrs) => ({ addEventListener: (type, fn) => { handlers[key] = (value) => { if (value !== undefined) el.value = value; fn(); }; }, getAttribute: (a) => (attrs || {})[a], get value() { return el.value; }, focus() {}, select() {} });
  const root = {
    querySelector: (s) => (html.includes('id="' + s.slice(1) + '"') ? el(s) : null),
    querySelectorAll: (s) => {
      const name = s.slice(1, -1);
      return [...html.matchAll(new RegExp(name + '="([^"]*)"', 'g'))].map((m) => el(name + '=' + m[1], { [name]: m[1] }));
    }
  };
  const ctx = { esc, data: { campaign: { websiteCampaignId: CID, headcount: 1 }, selection: null }, safeUrl: () => '', icon: () => '', announce() {},
    rerender: () => { html = window.VivelyTeam.applicantsHtml(ctx); handlers = {}; window.VivelyTeam.bindApplicants(root, ctx); } };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  ctx.rerender(); await settle();
  handlers['#apLoad'](); await settle();
  assert.match(html, /data-label="Instagram followers">– <button[^>]*data-team=/);
  handlers['data-team=' + AID]();
  assert.match(html, /Creator details: @sample/);
  handlers['data-td=instagramFollowers']('5400');
  handlers['#tdSave'](); await settle();
  const post = fetches.find((f) => f.url === '/api/website/person');
  assert.deepEqual(JSON.parse(post.init.body), { action: 'team-details', applicationId: AID, fields: { instagramFollowers: 5400 } });
  assert.ok(fetches.indexOf(post) < fetches.map((f) => f.url).lastIndexOf('/api/campaign-dash/cmp_x/applicants'), 'read again after saving');
  assert.match(html, /5400 <span class="muted">added by team<\/span>/);
  assert.ok(!html.includes('id="tdSave"'), 'the form closed');
});
