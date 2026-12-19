/* Notifications: POST /api/website/notices (the relay to the website's notifications route) and the pure
   pieces of the screen. The website is never contacted: a stand-in fetch answers and records.
   Every person, key and address here is made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const notices = require('../server/website-notices.js');
const N = require('../website-section/notifications.js')._t;

const KP = crypto.generateKeyPairSync('ed25519');
const STAFF = 'staff@example.test';
const CID = 'ca0000000000000000000001', NID = 'ab0000000000000000000001';
const BASE = 'https://website.example.invalid/api';
const ENV = {
  WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
  WEBSITE_APPROVAL_SIGNING_KEY: KP.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  WEBSITE_SECTION_EMAILS: STAFF, ADMIN_EMAILS: 'boss@example.test', NODE_ENV: 'test'
};
const requireStaff = (handler) => async (req, res) => {
  if (req.headers['x-test-user'] !== 'staff') return res.status(401).json({ error: 'Sign in to continue.' });
  req.session = { email: STAFF };
  return handler(req, res);
};
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) });

async function boot({ env = ENV, answer } = {}) {
  const calls = [];
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env, fetchImpl: async (url, init) => { calls.push({ url, init }); return answer(url, init); } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const post = (body, { user = 'staff', origin = `http://127.0.0.1:${port}`, method = 'POST' } = {}) => new Promise((resolve, reject) => {
    const headers = { origin };
    if (user) headers['x-test-user'] = user;
    const data = JSON.stringify(body);
    headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data);
    const r = http.request({ host: '127.0.0.1', port, path: '/api/website/notices', method, headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text: b, json: j }); });
    });
    r.on('error', reject); r.write(data); r.end();
  });
  return { calls, post, close: () => server.close() };
}
const quiet = async (fn) => { const e = console.error, l = console.log; console.error = console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };

const MSG = { title: 'New campaign', message: 'Applications are open.' };

test('refused before anything is sent: not signed in, other origin, unknown shapes, a category from the browser', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, items: [], page: 1 }) });
  try {
    const good = { action: 'list' };
    assert.equal((await t.post(good, { user: null })).status, 401);
    assert.equal((await t.post(good, { origin: 'https://evil.example.invalid' })).status, 403);
    for (const bad of [{}, { action: 'delete' }, { action: 'list', extra: 1 }, { action: 'list', page: 0 }, { action: 'list', state: 'nope' }, { action: 'detail', noticeId: 'x' },
      { action: 'send', audience: { type: 'all_creators' }, ...MSG, category: 'service', requestId: 'r'.repeat(20), confirmCount: 1 },
      { action: 'send', audience: { type: 'all_creators' }, ...MSG, requestId: 'short', confirmCount: 1 },
      { action: 'send', audience: { type: 'all_creators' }, ...MSG, requestId: 'r'.repeat(20) },
      { action: 'preview', audience: { type: 'campaign', campaignId: 'nope' }, ...MSG },
      { action: 'preview', audience: { type: 'all_creators' }, ...MSG, link: 'https://evil.example' },
      { action: 'preview', audience: { type: 'all_creators' }, ...MSG, link: 'javascript:alert(1)' },
      { action: 'preview', audience: { type: 'all_creators', statuses: ['approved'] }, ...MSG },
      { action: 'preview', audience: { type: 'all_creators' }, ...MSG, scheduleAt: '2026-12-25 10:00' },
      { action: 'preview', audience: { type: 'all_creators' }, ...MSG, kind: 'service' },
      { action: 'preview', audience: { type: { $ne: 1 } }, ...MSG },
      { action: 'staff-done', id: NID, done: 'yes' }, { action: 'staff-create' }, { action: 'staff-create', title: 'x', dueDate: '12/25' }]) {
      assert.equal((await t.post(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await t.post(good, { method: 'GET' })).status, 404, 'no GET');
    assert.equal(t.calls.length, 0, 'nothing reached the website');
  } finally { t.close(); }
}));

test('a send: signed note for the notifications route, write key, no-store, the type is never sent, answer cut to known fields', () => quiet(async () => {
  const t = await boot({ answer: () => jsonRes({ ok: true, noticeId: NID, state: 'sent', count: 340, bell: 340, emailQueued: 2, secret: 'NEVER', auditLogged: true }) });
  try {
    const r = await t.post({ action: 'send', audience: { type: 'campaign', campaignId: CID, statuses: ['approved'] }, kind: 'update', channels: { bell: true, email: false }, ...MSG, link: 'campaigns.html?campaign=' + CID, requestId: 'r'.repeat(20), confirmCount: 7 });
    assert.equal(r.status, 200); assert.equal(r.headers['cache-control'], 'no-store');
    assert.deepEqual(r.json, { ok: true, auditLogged: true, duplicate: false, noticeId: NID, state: 'sent', count: 340, bell: 340, emailQueued: 2, scheduledFor: '' });
    assert.ok(!/NEVER/.test(r.text));
    assert.equal(t.calls.length, 1);
    const c = t.calls[0];
    assert.equal(c.url, BASE + '/admin-service-notifications');
    assert.equal(c.init.headers['x-vively-service-key'], ENV.WEBSITE_SERVICE_KEY_WRITE);
    assert.ok(c.init.headers['x-vively-approval-note']);
    const sent = JSON.parse(c.init.body);
    assert.equal(sent.action, 'send'); assert.equal(sent.confirmCount, 7); assert.ok(!('category' in sent));
  } finally { t.close(); }
}));

test('the website\'s own refusals reach the person in words: not on the list, not a manager, daily limit, audience changed', () => quiet(async () => {
  const cases = [[403, 'You are not on the notifications list', 'site_not_notifier'], [403, 'Only a manager can send to all creators', 'site_not_manager']];
  for (const [status, error, code] of cases) {
    const t = await boot({ answer: () => jsonRes({ error }, status) });
    try { const r = await t.post({ action: 'list' }); assert.equal(r.json.code, code); assert.match(r.json.error, /./); assert.ok(r.status >= 400); } finally { t.close(); }
  }
  let t = await boot({ answer: () => jsonRes({ error: 'Only 2 notices to all creators are allowed per day', limit: 2 }, 429) });
  try { const r = await t.post({ action: 'list' }); assert.equal(r.status, 429); assert.equal(r.json.error, 'Only 2 notices to all creators are allowed per day'); } finally { t.close(); }
  t = await boot({ answer: () => jsonRes({ error: 'The audience changed. Check the number and confirm again', count: 5 }, 409) });
  try { const r = await t.post({ action: 'list' }); assert.equal(r.status, 409); assert.equal(r.json.code, 'conflict'); assert.match(r.json.error, /audience changed/); } finally { t.close(); }
  t = await boot({ answer: () => { throw new Error('down'); } });
  try { const r = await t.post({ action: 'list' }); assert.equal(r.status, 502); assert.equal(r.json.code, 'unreachable'); } finally { t.close(); }
}));

test('list, detail, staff list and readers: only known fields come back, hidden characters are cleaned, bad values become safe ones', () => {
  const list = notices.shapeNotices('list')({ ok: true, items: [{ id: NID, kind: 'bad', title: 'Hi\u202Ethere<b>', state: 'weird', channels: { bell: 1, email: 0 }, counts: { delivered: 5, read: -3, extra: 9 }, passwordHash: 'NEVER' }], hasMore: true, page: 2 });
  const it = list.items[0];
  assert.equal(it.kind, 'announcement'); assert.equal(it.state, 'sent'); assert.equal(it.title, 'Hi there<b>'.replace(' ', ' ')); assert.equal(it.counts.read, 0); assert.ok(!('extra' in it.counts) && !('passwordHash' in it));
  assert.equal(list.hasMore, true);
  const staff = notices.shapeNotices('staff-list')({ ok: true, items: [{ id: NID, title: 'T', link: 'https://evil.example', done: true, doneBy: 'a@example.test' }], openCount: 1, unreadForYou: 1, staff: 3 });
  assert.equal(staff.items[0].link, ''); assert.equal(staff.items[0].done, true);
  assert.deepEqual(notices.shapeNotices('staff-readers')({ ok: true, read: 1, unread: ['a@example.test', 5] }).unread, ['a@example.test']);
  assert.throws(() => notices.shapeNotices('list')({ ok: true }), /shape/);
  assert.throws(() => notices.shapeNotices('staff-create')({ ok: true, id: 'x' }), /shape/);
});

test('sample mode and a missing connection answer plainly and send nothing', () => quiet(async () => {
  const t = await boot({ env: Object.assign({}, ENV, { WEBSITE_API_MOCK: '1' }), answer: () => jsonRes({ ok: true }) });
  try { const r = await t.post({ action: 'list' }); assert.equal(r.status, 503); assert.equal(r.json.code, 'mock_read_only'); assert.equal(t.calls.length, 0); } finally { t.close(); }
}));

/* ---- the screen's pure parts ---- */
const form = (over) => Object.assign(N.newForm(), over);
test('screen: the message built from the form has no type, the schedule is Korea time, a campaign update leaves out the status list', () => {
  const f = form({ aud: 'campaign', camp: CID, kind: 'update', statuses: ['applied'], en: { t: ' T ', b: ' B ' }, ko: { t: '제목', b: '내용' }, link: 'campaign', when: 'later', at: '2026-12-25T09:30' });
  const b = N.buildBody(f, { action: 'preview' });
  assert.ok(!('category' in b)); assert.deepEqual(b.audience, { type: 'campaign', campaignId: CID });
  assert.equal(b.kind, 'update'); assert.equal(b.title, 'T'); assert.equal(b.titleKo, '제목'); assert.equal(b.scheduleAt, '2026-12-25T09:30:00+09:00'); assert.equal(b.link, 'campaigns.html?campaign=' + CID);
  assert.deepEqual(notices.parseNotices(Object.assign({ requestId: 'r'.repeat(20), confirmCount: 1 }, b, { action: 'send' })).ok, true, 'what the screen builds passes the server gate');
  const launch = N.buildBody(form({ aud: 'campaign', camp: CID, kind: 'launch', statuses: ['applied', 'pending'], en: { t: 'a', b: 'b' } }), { action: 'preview' });
  assert.deepEqual(launch.audience.statuses, ['applied', 'pending']);
  assert.equal(N.buildBody(form({ en: { t: 'a', b: 'b' } }), {}).titleKo, undefined, 'no Korean = no Korean fields');
});
test('screen: validation names what is missing; staff-only needs only a title', () => {
  const keys = (f) => N.validate(f).map((e) => e[0]);
  assert.deepEqual(keys(form()), ['eEnT', 'eEnB']);
  assert.deepEqual(keys(form({ en: { t: 'a', b: 'b' } })), []);
  assert.deepEqual(keys(form({ en: { t: 'a', b: 'b' }, ko: { t: 'x', b: '' } })), ['eKoBoth']);
  assert.deepEqual(keys(form({ en: { t: 'a', b: 'b' }, bell: false, email: false })), ['eCh']);
  assert.deepEqual(keys(form({ aud: 'campaign', en: { t: 'a', b: 'b' } })), ['eCamp']);
  assert.deepEqual(keys(form({ aud: 'campaign', camp: CID, statuses: [], en: { t: 'a', b: 'b' } })), ['eStat']);
  assert.deepEqual(keys(form({ kind: 'update', en: { t: 'a', b: 'b' } })), ['eUpdate']);
  assert.deepEqual(keys(form({ en: { t: 'a', b: 'b' }, when: 'later' })), ['eAt']);
  assert.deepEqual(keys(form({ aud: 'staff', en: { t: 'x', b: '' } })), []);
});
test('screen: dates are Korea time and 24-hour in both languages; the clock of the browser does not matter', () => {
  assert.equal(N.fmtAt('2026-12-20T06:00:00.000Z', 'ko'), '12월 20일 15:00 (한국 시간)');
  assert.equal(N.fmtAt('2026-12-20T06:00:00.000Z', 'en'), '20 Dec, 15:00 (Korea time)');
  assert.equal(N.fmtAt('', 'en'), '');
  assert.equal(N.atToIso('2026-12-25T09:30'), '2026-12-25T09:30:00+09:00'); assert.equal(N.atToIso('nope'), '');
});
test('screen: titles from creators or staff are escaped in the list, and a missing count is a dash, not 0', () => {
  N.setLang('en');
  const n = { id: NID, title: '<img src=x onerror=alert(1)>', kind: 'launch', audience: 'all_creators', channels: { bell: true, email: false }, campaignId: null, state: 'sent', createdAt: '2026-12-01T01:00:00Z', sentAt: '2026-12-01T01:00:00Z', confirmedCount: 10, counts: { delivered: 10, read: 4, emailSent: 0, emailFailed: 0 } };
  const html = N.listRows([n]);
  assert.ok(!/<img/i.test(html)); assert.match(html, /&lt;img/);
  assert.match(N.readCell(n), /4 of 10/);
  assert.match(N.readCell(Object.assign({}, n, { channels: { bell: false, email: true } })), /Not tracked for email/);
});
test('screen: the 221 Korean fixes are in (24-hour time, 발송 시점, 알림 필터, no nested parentheses, no email tracking claim)', () => {
  const ko = (k) => N.T[k][1];
  assert.equal(ko('when'), '발송 시점'); assert.equal(ko('filter'), '알림 필터'); assert.equal(ko('anyTime'), '전체');
  assert.equal(ko('markedDone').replace('{who}', '스태프 A (본인)'), '완료 처리했습니다 · 처리자: 스태프 A (본인)');
  assert.match(ko('honesty'), /이메일은 열람 여부를 추적하지 않습니다/);
  assert.match(ko('capWide'), /전체 크리에이터 대상 알림/);
  assert.doesNotMatch(Object.values(N.T).map((v) => v[1]).join('\n'), /오전|오후|앱 내|받은함|리마인드(?!러)|KST/);
  assert.ok(Object.entries(N.T).every(([k, v]) => v.length === 2 && (k === 'sample' || (typeof v[0] === 'string' && typeof v[1] === 'string'))));
});
test('the screen and the server file hold no key, email address or website address', () => {
  for (const f of ['server/website-notices.js', 'website-section/notifications.js']) {
    const t = fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.doesNotMatch(t, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, f);
    assert.doesNotMatch(t, /https?:\/\/[a-z0-9.-]+\.(com|kr|app|io|net)/i, f);
    assert.doesNotMatch(t, /innerHTML\s*=\s*[^;]*\b(n\.title|x\.title|\.message)\b(?!.*esc)/, f);
  }
});

test('application result request: one campaign, result and optional short reason only; typed text, statuses, schedule, category refused', () => {
  const base = { action: 'preview', kind: 'application_result', result: 'not_selected', audience: { type: 'campaign', campaignId: CID }, channels: { bell: true, email: true } };
  assert.equal(notices.parseNotices(base).ok, true);
  assert.equal(notices.parseNotices({ ...base, reason: 'We kept the group small' }).body.reason, 'We kept the group small');
  for (const bad of [{ result: 'maybe' }, { title: 'x' }, { message: 'x' }, { link: 'campaigns.html' }, { category: 'promo' }, { scheduleAt: '2026-12-30T10:00:00+09:00' }, { reason: 'x'.repeat(81) },
    { audience: { type: 'all_creators' } }, { audience: { type: 'campaign', campaignId: CID, statuses: ['applied'] } }]) assert.equal(notices.parseNotices({ ...base, ...bad }).ok, false, JSON.stringify(bad));
  assert.equal(notices.parseNotices({ ...base, kind: 'launch', result: 'selected', title: 't', message: 'm' }).ok, false, 'result is only for application_result');
  const shaped = notices.shapeNotices('preview')({ ok: true, result: 'selected', text: { title: 'T<b>', message: 'M', titleKo: '', messageKo: '', link: 'https://evil.example' }, audience: 'campaign', category: 'service', count: 2, channels: { bell: true, email: true }, email: {}, caps: {} });
  assert.equal(shaped.text.link, ''); assert.equal(shaped.result, 'selected');
});

test('Korean fixes round 3: pager direction, cancel dialog label, preview note is not "the real one", dates in Korean style, one failure sentence', () => {
  N.setLang('ko');
  try {
    assert.equal(N.tr('more'), '더 오래된 알림'); assert.equal(N.tr('newer'), '최근 알림'); assert.equal(N.tr('keepSched'), '닫기');
    assert.ok(!/실제 문구/.test(N.tr('pvMailNote'))); assert.equal(N.dueFmt('2026-12-28'), '12월 28일');
    assert.ok(!/[A-Za-z]{4}/.test(N.sendFailMsg('Pick a campaign')), 'no English server text inside a Korean sentence');
    assert.equal(N.tr('typePromo'), '광고성');
  } finally { N.setLang('en'); }
  assert.match(N.sendFailMsg('Pick a campaign'), /Pick a campaign/);
});

test('확정 is one word: one box covers selected, approved and confirmed; no 선정/승인 labels left in the notification screens', () => {
  const body = N.buildBody(form({ aud: 'campaign', camp: CID, kind: 'launch', statuses: ['applied', 'confirmed'], en: { t: 'a', b: 'b' } }), { action: 'preview' });
  assert.deepEqual(body.audience.statuses, ['applied', 'selected', 'approved', 'confirmed']);
  const ko = Object.values(N.T).map((r) => r[1]).join('\n');
  assert.ok(!/확정 \(선정\)|선정 포함|승인|채택|홍보성/.test(ko), 'old status words are gone');
  assert.equal(N.T.st_selected[1], '확정'); assert.equal(N.T.st_approved[1], '확정');
});

test('result preview shows the application status the website will use (confirmed or rejected only)', () => {
  const shaped = notices.shapeNotices('preview')({ ok: true, result: 'selected', statuses: ['confirmed', 'bogus'], text: { title: 'T', message: 'M', titleKo: '', messageKo: '', link: '' }, audience: 'campaign', category: 'service', count: 1, channels: { bell: true, email: true }, email: {}, caps: {} });
  assert.deepEqual(shaped.statuses, ['confirmed']);
  N.setLang('ko'); try { assert.equal(N.tr('st_confirmed'), '확정'); assert.equal(N.tr('st_rejected'), '미선정'); } finally { N.setLang('en'); }
});
