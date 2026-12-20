/* Campaign form: dropdown values, platforms, picture upload relay and the
   "Copy prompt" text. The website is never contacted; all data is made up. */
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
const editor = require('../website-section/editor.js');
const { OPTIONS, PLATFORMS, optionsFor, splitPlatforms, joinPlatforms, platformKey, kindFor, DRIVE_RE, buildPrompt, COPIED } = editor._t;
const source = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url), 'utf8');

test('dropdown choices: the labels asked for, stored as values the website already understands', () => {
  assert.deepEqual(OPTIONS.category, [['Beauty & Care', 'Skincare & Beauty'], ['Hospital or Clinic', 'Hospital or Clinic'], ['Dining', 'Restaurant'], ['Other', 'Other']]);
  assert.deepEqual(OPTIONS.experienceType.map((o) => o[1]), ['Offline Visit Needed', 'Online Only (No-visit)', 'Hybrid Model']);
  assert.deepEqual(OPTIONS.contentType.map((o) => o[1]), ['Short-form video', 'Long-form video', 'Photo', 'Story']);
  assert.deepEqual(PLATFORMS, ['Instagram', 'TikTok', 'XiaoHongShu', 'YouTube']);
});
test('an older value stays selectable and is not duplicated', () => {
  const o = optionsFor('category', ['Casting', 'Casting', 'Dining', '', undefined]);
  assert.deepEqual(o.slice(4), [['Casting', 'Casting (current)']]);
  assert.equal(OPTIONS.category.length, 4, 'the base list is not changed');
});
test('platform text: old spellings are read, order changes are not a change, unknown platforms are kept', () => {
  assert.deepEqual(splitPlatforms('TikTok/Instagram'), ['TikTok', 'Instagram']);
  assert.deepEqual(splitPlatforms('instagram, tiktok and YouTube'), ['Instagram', 'TikTok', 'YouTube']);
  assert.deepEqual(splitPlatforms(''), []);
  assert.equal(joinPlatforms(['YouTube', 'Snapchat', 'Instagram']), 'Instagram/YouTube/Snapchat');
  assert.equal(platformKey('TikTok/Instagram'), platformKey('Instagram, TikTok'));
  assert.ok(joinPlatforms(PLATFORMS).length <= 100);
});
test('visit scheduling follows the experience type without wiping product delivery', () => {
  assert.equal(kindFor('Offline Visit Needed', '', ''), 'visit');
  assert.equal(kindFor('Online Only (No-visit)', 'x', 'visit'), '');
  assert.equal(kindFor('Online Only (No-visit)', 'x', 'product'), 'product');
  assert.equal(kindFor('Hybrid Model', '', ''), 'visit');
  assert.equal(kindFor('Hybrid Model', 'x', 'product'), 'visit');
  assert.equal(kindFor('Online Only (No-visit)', 'Hybrid Model', 'visit'), '');
  assert.equal(kindFor('x', 'x', 'visit'), 'visit');
  assert.equal(edit.parseEdit({ action: 'create', fields: { title: 'T', campaignKind: 'visit' } }).ok, true);
  assert.equal(edit.parseEdit({ action: 'create', fields: { title: 'T', campaignKind: 'other' } }).ok, false);
});
test('Google Drive and Photos links are recognised; ordinary image addresses are not', () => {
  for (const u of ['https://drive.google.com/file/d/abc/view', 'docs.google.com/uc?id=1', 'https://lh3.googleusercontent.com/d/abc', 'https://photos.app.goo.gl/x']) assert.ok(DRIVE_RE.test(u), u);
  for (const u of ['https://res.cloudinary.com/a/image/upload/x.png', '/assets/uploads/1.png', '']) assert.ok(!DRIVE_RE.test(u), u);
  assert.match(source, /Download the picture, then upload the file here/);
});

test('copy prompt: carries the text and campaign context with the rules, and leaves contacts out', () => {
  const p = buildPrompt({ title: 'Glow facial', brand: 'Fake Clinic', category: 'Hospital or Clinic', experienceType: 'Offline Visit Needed', contentType: 'Reel', platform: 'Instagram/TikTok',
    description: 'Visit us 2026-12-01 to 2026-12-31. Budget 200,000 KRW. Use #ad. Mail someone@example.test or call +82 10-1234-5678.' });
  for (const s of ['Title: Glow facial', 'Brand: Fake Clinic', 'Category: Hospital or Clinic', 'Experience type: Offline Visit Needed', 'Content type: Reel', 'Platforms: Instagram, TikTok',
    'Do not invent facts, offers', 'Keep any disclosure wording', 'No medical, treatment or result claims', '5000 characters', 'Use #ad.', '2026-12-01 to 2026-12-31', '200,000 KRW']) assert.ok(p.includes(s), s);
  assert.ok(!p.includes('someone@example.test') && !p.includes('1234-5678'));
  assert.match(p, /\n"""\nVisit us/);
});
test('copy prompt: a phone number beside a date is removed and the date is kept', () => {
  for (const [text, want] of [
    ['from 2026-12-01 010-1234-5678', 'from 2026-12-01 [contact removed]'],
    ['010-1234-5678 2026-12-01', '[contact removed] 2026-12-01'],
    ['2026-12-01 010-1234-5678 2026-12-31', '2026-12-01 [contact removed] 2026-12-31'],
    ['call +82 10 1234 5678.', 'call [contact removed].'],
    ['2026-12-01 - 2026-12-31', '2026-12-01 - 2026-12-31']
  ]) assert.ok(buildPrompt({ category: 'Dining', description: text }).includes('\n"""\n' + want + '\n"""'), text);
});
test('copy prompt: the medical rule is for skincare and clinic campaigns; an empty description gives nothing', () => {
  assert.match(buildPrompt({ category: 'Beauty & Care', description: 'x' }), /No medical/);
  assert.match(buildPrompt({ category: 'Beauty & Care', description: 'x' }), /Category: Skincare & Beauty/);
  assert.doesNotMatch(buildPrompt({ category: 'Dining', description: 'x' }), /No medical/);
  assert.equal(buildPrompt({ category: 'Dining', description: '   ' }), null);
});
test('copy prompt: clipboard only, and nothing writes into the description', () => {
  assert.equal(COPIED, 'Copied. Paste into your AI chat, then paste the result back here.');
  assert.match(source, /clipboard\.writeText\(text\)/);
  assert.deepEqual(source.match(/fetch\('[^']*'/g), ["fetch('/api/website/'", "fetch('/api/website/upload'", "fetch('/api/website/edit'", "fetch('/api/website/brand-forms'"].sort((a, b) => source.indexOf(a) - source.indexOf(b)));
  assert.doesNotMatch(source, /data-f="description"[^\n]*\.value\s*=/);
});

/* ---- the upload relay ---------------------------------------------------- */
const KP = crypto.generateKeyPairSync('ed25519');
const WRITE = 'test-write-key-9876543210fedcba-9876543210';
const STAFF = 'staff@example.test';
const ENV = { WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: WRITE,
  WEBSITE_APPROVAL_SIGNING_KEY: KP.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), WEBSITE_SECTION_EMAILS: STAFF, NODE_ENV: 'test' };
const USERS = { staff: STAFF, other: 'other@example.test' };
const requireStaff = (handler) => (req, res) => {
  const who = USERS[req.headers['x-test-user']];
  if (!who) return res.status(401).json({ error: 'Sign in to continue.' });
  req.session = { email: who };
  return handler(req, res);
};
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) });
const URL_OK = 'https://res.cloudinary.com/demo/image/upload/v1/vively/uploads/a.png';
const GOOD = { contentType: 'image/png', file: Buffer.from('fake picture bytes').toString('base64') };

async function boot({ env = ENV, answer } = {}) {
  const calls = [], e = console.error, l = console.log;
  console.error = () => {}; console.log = () => {};
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  api.mountWebsiteApi(app, { requireStaff, env, fetchImpl: async (url, init) => { calls.push({ url, init }); return answer ? answer() : jsonRes({ ok: true, imageUrl: URL_OK, secret: 'no' }); } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const post = (body, { user = 'staff', origin = `http://127.0.0.1:${port}`, type = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body), headers = { 'content-type': type, 'content-length': Buffer.byteLength(data) };
    if (user) headers['x-test-user'] = user;
    if (origin) headers.origin = origin;
    const r = http.request({ host: '127.0.0.1', port, path: '/api/website/upload', method: 'POST', headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (err) { /* not json */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject); r.write(data); r.end();
  });
  return { calls, post, close: () => { server.close(); console.error = e; console.log = l; } };
}

test('upload relay: signed for the upload route, key in the header only, answer cut down', async () => {
  const c = await boot();
  try {
    const r = await c.post(GOOD);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, imageUrl: URL_OK, auditLogged: true });
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0].url, 'https://website.example.invalid/api/admin-service-image-upload');
    const { headers, body, redirect } = c.calls[0].init;
    assert.equal(redirect, 'error');
    assert.equal(headers[edit.KEY_HEADER], WRITE);
    assert.deepEqual(JSON.parse(body), { action: 'upload', ...GOOD });
    const n = JSON.parse(Buffer.from(headers[edit.NOTE_HEADER].split('.')[1], 'base64url').toString());
    assert.equal(n.route, 'admin-service-image-upload');
    assert.equal(n.actor, STAFF);
    assert.equal(n.bodyHash, edit.bodyHash(JSON.parse(body)));
  } finally { c.close(); }
});
test('upload relay: refused before anything is sent (not signed in, not on the list, other origin, wrong shape, SVG, too large)', async () => {
  const c = await boot();
  try {
    assert.equal((await c.post(GOOD, { user: null })).status, 401);
    assert.equal((await c.post(GOOD, { user: 'other' })).status, 403);
    assert.equal((await c.post(GOOD, { origin: 'https://evil.example.test' })).status, 403);
    assert.equal((await c.post(GOOD, { origin: null })).status, 403);
    for (const bad of [{ ...GOOD, contentType: 'image/svg+xml' }, { ...GOOD, url: 'https://drive.google.com/x' }, { url: 'https://example.test/a.png' }, { ...GOOD, file: 'not base64!' }, { contentType: 'image/png' }]) {
      assert.equal((await c.post(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await c.post({ contentType: 'image/png', file: 'A'.repeat(Math.ceil(edit.MAX_IMAGE_BYTES / 3) * 4 + 4) })).status, 413);
    assert.equal(c.calls.length, 0);
  } finally { c.close(); }
});
test('upload relay: sample mode never sends, off without the write key, 10 a minute per person', async () => {
  for (const env of [{ ...ENV, WEBSITE_API_MOCK: '1' }, { ...ENV, WEBSITE_SERVICE_KEY_WRITE: '' }]) {
    const c = await boot({ env });
    try { assert.equal((await c.post(GOOD)).status, 503); assert.equal(c.calls.length, 0); } finally { c.close(); }
  }
  const c = await boot();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await c.post(GOOD)).status, 200);
    assert.equal((await c.post(GOOD)).status, 429);
    assert.equal(c.calls.length, 10);
  } finally { c.close(); }
});
test('upload relay: an address from the website that is not from its own storage is not passed on', async () => {
  for (const imageUrl of ['https://evil.example.test/a.png', 'javascript:alert(1)', '//evil.example.test/a', '/assets/uploads/../x']) {
    const c = await boot({ answer: () => jsonRes({ ok: true, imageUrl }) });
    try { const r = await c.post(GOOD); assert.equal(r.status, 502, imageUrl); assert.equal(r.json.code, 'bad_response'); } finally { c.close(); }
  }
});

/* ---- the website's approval refusals ------------------------------------- */
async function approveAgainst(upstream, status) {
  const calls = [], e = console.error, l = console.log;
  console.error = () => {}; console.log = () => {};
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env: { ...ENV, ADMIN_EMAILS: STAFF }, fetchImpl: async (url) => { calls.push(url); return jsonRes(upstream, status); } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/website/edit`, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'x-test-user': 'staff' },
      body: JSON.stringify({ action: 'approve', campaignId: 'a'.repeat(24), revisionId: 'b'.repeat(24), expectedRevisionVersion: 1 }) });
    return { status: res.status, json: await res.json(), sent: calls.length };
  } finally { server.close(); console.error = e; console.log = l; }
}
test('the three known approval refusals get their own plain message', async () => {
  for (const [text, code, words] of [
    ['Only an approver can do this', 'site_not_approver', /does not list you as an approver/],
    ['You cannot approve your own change when there is more than one approver', 'site_own_change', /Ask another approver/],
    ['No approvers are set up', 'site_no_approvers', /no approvers set up/]
  ]) {
    const r = await approveAgainst({ error: text }, 403);
    assert.equal(r.status, 403, text); assert.equal(r.json.code, code); assert.match(r.json.error, words); assert.equal(r.sent, 1);
  }
});
test('any other 401 or 403 text stays generic and is never echoed', async () => {
  for (const [body, status] of [[{ error: 'Forbidden' }, 403], [{ error: 'Only an approver can do this <b>x</b>' }, 403], [{ error: 'secret internal detail' }, 403],
    [{ error: 'Only an approver can do this' }, 401], [{ error: ['No approvers are set up'] }, 403], [{ error: 'constructor' }, 403]]) {
    const r = await approveAgainst(body, status);
    assert.equal(r.status, 502); assert.equal(r.json.code, 'upstream_refused');
    assert.equal(r.json.error, "The website refused the dashboard's key or approval note.");
  }
});
