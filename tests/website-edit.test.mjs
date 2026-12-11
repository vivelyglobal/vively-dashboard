/* server/website-edit.js and the R2 read routes of server/website-api.js:
   the write relay between the Website section and the website.

   The website is never contacted: a stand-in fetch answers and records every
   request, so the tests prove what was sent (write key only in its header, a
   signed note that verifies, exactly the allow-listed body), what was refused
   before anything was sent (not staff, not on the list, not an approver, wrong
   origin, bad fields, too many), and that every failure is an error. All
   keys, addresses and campaigns are made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const edit = require('../server/website-edit.js');

const READ = 'test-read-key-0123456789abcdef-0123456789';
const WRITE = 'test-write-key-9876543210fedcba-9876543210';
const BASE = 'https://website.example.invalid/api';
const KP = crypto.generateKeyPairSync('ed25519');
const SIGN = KP.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const STAFF = 'staff@example.test', APPROVER = 'approver@example.test', OTHER = 'other-staff@example.test';
const CID = 'ca0000000000000000000001', RID = 'ee0000000000000000000001';
const ENV = {
  WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: READ, WEBSITE_SERVICE_KEY_WRITE: WRITE, WEBSITE_APPROVAL_SIGNING_KEY: SIGN,
  WEBSITE_SECTION_EMAILS: `${STAFF}, ${APPROVER}`, ADMIN_EMAILS: APPROVER, NODE_ENV: 'test'
};
const USERS = { staff: STAFF, approver: APPROVER, other: OTHER };

function requireStaff(handler) {
  return async (req, res) => {
    const who = req.headers['x-test-user'];
    if (!who) return res.status(401).json({ error: 'Sign in to continue.', auth: 'required' });
    if (!USERS[who]) return res.status(403).json({ error: 'no access', auth: 'forbidden' });
    req.session = { email: USERS[who] };
    return handler(req, res);
  };
}
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const OK = { ok: true, id: CID, state: 'draft', status: 'draft', version: 2, auditLogged: true };

async function boot({ env = ENV, answer, now } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (new URL(url).pathname.endsWith('/admin-service-campaign-write')) return answer ? answer(JSON.parse(init.body), init, url) : jsonRes(OK);
    return answer ? answer(null, init, url) : jsonRes({});
  };
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env, fetchImpl, now });
  app.get('*', (req, res) => res.status(200).send('PAGE'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const call = (path, { method = 'GET', user = 'staff', body, origin = `http://127.0.0.1:${port}`, type = 'application/json', raw } = {}) => new Promise((resolve, reject) => {
    const headers = {};
    if (user) headers['x-test-user'] = user;
    if (origin) headers.origin = origin;
    const data = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) { headers['content-type'] = type; headers['content-length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } resolve({ status: res.statusCode, text: b, json: j }); });
    });
    r.on('error', reject); if (data !== undefined) r.write(data); r.end();
  });
  const writes = () => calls.filter((c) => c.init && c.init.method === 'POST');
  return { calls, call, writes, close: () => server.close() };
}
const quiet = async (fn) => { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };
const post = (c, body, opts) => c.call('/api/website/edit', { method: 'POST', body, ...(opts || {}) });
const SAVE = { action: 'save', campaignId: CID, expectedVersion: 1, fields: { title: 'Hello', description: 'Line one\nLine two' } };

/* ---- settings ------------------------------------------------------------ */
test('settings: every missing piece names the setting (never a value); weak key, bad URL and bad signing key are off', () => {
  assert.deepEqual(edit.readEditConfig({}).missing, ['WEBSITE_API_URL', 'WEBSITE_SERVICE_KEY_WRITE', 'WEBSITE_APPROVAL_SIGNING_KEY']);
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_SERVICE_KEY_WRITE: 'short' }).reason, 'weak_key');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_SERVICE_KEY_WRITE: 'has space in it 0123456789012345678901234567890' }).reason, 'weak_key');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_API_URL: 'http://website.example.invalid/api', NODE_ENV: 'production' }).reason, 'bad_url');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_API_URL: 'https://u:p@website.example.invalid/api' }).reason, 'bad_url');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_APPROVAL_SIGNING_KEY: 'not-a-key' }).reason, 'bad_signing_key');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_APPROVAL_SIGNING_KEY: rsa }).reason, 'bad_signing_key');
  assert.equal(edit.readEditConfig(ENV).mode, 'live');
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_API_URL: 'http://127.0.0.1:9/api' }).mode, 'live');       /* loopback http only outside production */
  assert.equal(edit.readEditConfig({ ...ENV, WEBSITE_API_URL: 'http://127.0.0.1:9/api', NODE_ENV: 'production' }).mode, 'off');
  for (const v of Object.values(edit.readEditConfig({ ...ENV, WEBSITE_SERVICE_KEY_WRITE: 'short' }))) assert.ok(typeof v !== 'string' || !v.includes(WRITE));
});

/* ---- what the browser may send --------------------------------------------- */
test('parseEdit: every action is accepted in its right shape and nothing else', () => {
  const good = [
    { action: 'create', fields: { title: 'T' } },
    SAVE, { action: 'save', campaignId: CID, expectedVersion: 0, expectedRevisionVersion: 3, fields: { spots: null, deadline: '2026-12-31', guidelines: ['a'], targetAudience: [{ label: 'a', value: 'b' }] } },
    { action: 'submit', campaignId: CID, expectedVersion: 2 },
    { action: 'approve', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 },
    { action: 'request-changes', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: 'Please fix' },
    { action: 'reject', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: 'No' },
    { action: 'withdraw', campaignId: CID, revisionId: RID },
    ...['unpublish', 'hide', 'request-show', 'trash', 'restore'].map((action) => ({ action, campaignId: CID }))
  ];
  for (const g of good) assert.equal(edit.parseEdit(g).ok, true, JSON.stringify(g));
  assert.deepEqual(Object.keys(edit.ACTIONS).sort(), ['approve', 'create', 'hide', 'pause', 'reject', 'remove', 'request-changes', 'request-show', 'restore', 'resume', 'save', 'submit', 'trash', 'unpublish', 'withdraw']);
});
test('parseEdit: unknown action, extra keys, bad ids, versions, operators, unknown or oversize fields are all refused', () => {
  const f = (fields) => ({ action: 'save', campaignId: CID, expectedVersion: 1, fields });
  const bad = [
    null, [], 'x', {}, { action: 'delete', campaignId: CID }, { action: '__proto__' }, { action: 'constructor' }, { action: 'toString' },
    { ...SAVE, extra: 1 }, { ...SAVE, campaignId: 'x' }, { ...SAVE, campaignId: CID.toUpperCase() }, { ...SAVE, campaignId: { $ne: 1 } },
    { ...SAVE, expectedVersion: -1 }, { ...SAVE, expectedVersion: 1.5 }, { ...SAVE, expectedVersion: '1' }, { action: 'save', campaignId: CID, fields: {} },
    f({ title: { $ne: 1 } }), f({ $set: { a: 1 } }), f({ 'a.b': 'x' }), f({ status: 'published' }), f({ isActive: true }), f({ approvedBy: 'me' }),
    f({ applyRules: { nationality: ['X'] } }), f({ title: 'x'.repeat(201) }), f({ title: '   ' }), f({ deadline: 'tomorrow' }), f({ spots: -1 }),
    f({ guidelines: 'a' }), f({ targetAudience: [{ label: 'a', value: 'b', extra: 1 }] }), f([]),
    { action: 'create', fields: {} }, { action: 'create' },
    { action: 'approve', campaignId: CID }, { action: 'approve', campaignId: CID, revisionId: 'zz' },
    { action: 'reject', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 }, { action: 'reject', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: '  ' },
    { action: 'reject', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: 'x'.repeat(501) },
    { action: 'hide', campaignId: CID, revisionId: RID }, { action: 'hide' }
  ];
  for (const b of bad) assert.equal(edit.parseEdit(b).ok, false, JSON.stringify(b));
});

/* ---- the signed note ------------------------------------------------------- */
test('the note verifies with the public key and is bound to route, action, campaign, revision, actor, time and body', () => {
  const body = { action: 'approve', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 };
  const note = edit.signNote(body, 'Approver@Example.test', KP.privateKey, 1700000000000);
  const [v, p, sig] = note.split('.');
  assert.equal(v, 'v1');
  assert.ok(crypto.verify(null, Buffer.from('vively-approval-note-v1\n' + p), KP.publicKey, Buffer.from(sig, 'base64url')));
  const n = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.deepEqual({ ...n, nonce: 'x' }, { v: 1, route: 'admin-service-campaign-write', action: 'approve', campaignId: CID, revisionId: RID, actor: APPROVER, iat: 1700000000000, nonce: 'x', bodyHash: edit.bodyHash(body) });
  assert.ok(/^[A-Za-z0-9_-]{16,64}$/.test(n.nonce));
  const other = Buffer.from(JSON.stringify({ ...n, action: 'reject' })).toString('base64url');
  assert.equal(crypto.verify(null, Buffer.from('vively-approval-note-v1\n' + other), KP.publicKey, Buffer.from(sig, 'base64url')), false);
  assert.equal(edit.bodyHash({ a: 1, b: { c: 2, d: [3, { e: 4, f: 5 }] } }), edit.bodyHash({ b: { d: [3, { f: 5, e: 4 }], c: 2 }, a: 1 }));
  const n2 = JSON.parse(Buffer.from(edit.signNote({ action: 'create', fields: { title: 'T' } }, STAFF, KP.privateKey, 1).split('.')[1], 'base64url').toString());
  assert.equal(n2.campaignId, null); assert.equal(n2.revisionId, null);
  const nonces = new Set(Array.from({ length: 50 }, () => JSON.parse(Buffer.from(edit.signNote(body, STAFF, KP.privateKey, 1).split('.')[1], 'base64url').toString()).nonce));
  assert.equal(nonces.size, 50);
});

/* ---- the relay over HTTP ----------------------------------------------------- */
test('guards: no session 401; not staff 403; staff not on the Website list 403; nothing is ever sent', async () => {
  const c = await boot();
  try {
    assert.equal((await post(c, SAVE, { user: null })).status, 401);
    assert.equal((await post(c, SAVE, { user: 'nobody' })).status, 403);
    const o = await post(c, SAVE, { user: 'other' });                                 /* staff, but not on WEBSITE_SECTION_EMAILS */
    assert.equal(o.status, 403); assert.equal(o.json.code, 'no_access');
    assert.equal(c.calls.length, 0);
  } finally { c.close(); }
});
test('origin and content type: a request from elsewhere, with no origin, or not JSON is refused', async () => {
  const c = await boot();
  try {
    assert.equal((await post(c, SAVE, { origin: 'https://evil.example.invalid' })).status, 403);
    assert.equal((await post(c, SAVE, { origin: null })).status, 403);
    assert.equal((await post(c, SAVE, { origin: 'not a url' })).status, 403);
    assert.equal((await post(c, null, { raw: 'action=save', type: 'application/x-www-form-urlencoded' })).status, 403);
    assert.equal((await post(c, null, { raw: JSON.stringify(SAVE), type: 'text/plain' })).status, 403);
    assert.equal(c.calls.length, 0);
    assert.equal((await post(c, SAVE)).status, 200);                                  /* the same message from the page itself works */
  } finally { c.close(); }
});
test('bad messages are 400 and never forwarded; GET/PUT/DELETE on the edit route are not routes', async () => {
  const c = await boot();
  try {
    for (const b of [{}, { action: 'nope' }, { ...SAVE, status: 'published' }, { ...SAVE, fields: { isActive: true } }, { action: 'create', fields: { title: { $ne: 1 } } }]) {
      const r = await post(c, b); assert.equal(r.status, 400, JSON.stringify(b)); assert.equal(r.json.code, 'bad_request');
    }
    assert.equal(c.calls.length, 0);
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) assert.ok([404, 405].includes((await c.call('/api/website/edit', { method })).status), method);
    assert.equal(c.calls.length, 0);
  } finally { c.close(); }
});
test('a save is sent with the WRITE key in its header only, a verifying note for the signed-in person, and exactly the allow-listed body', async () => {
  const c = await boot({ now: () => 1700000000000 });
  try {
    const r = await post(c, SAVE, { user: 'staff' });
    assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.state, 'draft'); assert.equal(r.json.version, 2);
    const w = c.writes();
    assert.equal(w.length, 1);
    assert.equal(w[0].url, BASE + '/admin-service-campaign-write');
    assert.equal(w[0].init.redirect, 'error');
    assert.ok(w[0].init.signal);
    assert.equal(w[0].init.headers['x-vively-service-key'], WRITE);
    assert.deepEqual(JSON.parse(w[0].init.body), SAVE);
    const note = w[0].init.headers['x-vively-approval-note'];
    const [, p, sig] = note.split('.');
    assert.ok(crypto.verify(null, Buffer.from('vively-approval-note-v1\n' + p), KP.publicKey, Buffer.from(sig, 'base64url')));
    const n = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(n.actor, STAFF); assert.equal(n.bodyHash, edit.bodyHash(JSON.parse(w[0].init.body))); assert.equal(n.iat, 1700000000000);
    const everything = JSON.stringify(w[0]) + r.text;
    assert.ok(!everything.includes(READ)); assert.ok(!everything.includes(SIGN));
    assert.ok(!r.text.includes(WRITE));
  } finally { c.close(); }
});
test('the actor is always the signed-in account, never something the browser says', async () => {
  const c = await boot();
  try {
    await post(c, { ...SAVE, actor: 'approver@example.test' });                       /* extra key: refused */
    assert.equal(c.calls.length, 0);
    await post(c, SAVE, { user: 'approver' });
    const n = JSON.parse(Buffer.from(c.writes()[0].init.headers['x-vively-approval-note'].split('.')[1], 'base64url').toString());
    assert.equal(n.actor, APPROVER);
  } finally { c.close(); }
});
test('approve, reject and request changes need ADMIN_EMAILS; the rest do not', async () => {
  const c = await boot();
  try {
    for (const b of [{ action: 'approve', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 }, { action: 'reject', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: 'n' }, { action: 'request-changes', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2, note: 'n' }]) {
      const r = await post(c, b, { user: 'staff' });
      assert.equal(r.status, 403, b.action); assert.equal(r.json.code, 'not_approver');
    }
    assert.equal(c.calls.length, 0);
    assert.equal((await post(c, { action: 'approve', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 }, { user: 'approver' })).status, 200);
    for (const b of [SAVE, { action: 'hide', campaignId: CID }, { action: 'withdraw', campaignId: CID, revisionId: RID }, { action: 'trash', campaignId: CID }]) {
      assert.equal((await post(c, b, { user: 'staff' })).status, 200, b.action);
    }
  } finally { c.close(); }
});
test('ADMIN_EMAILS empty or unset means nobody can approve', async () => {
  for (const env of [{ ...ENV, ADMIN_EMAILS: '' }, { ...ENV, ADMIN_EMAILS: undefined }]) {
    const c = await boot({ env });
    try { assert.equal((await post(c, { action: 'approve', campaignId: CID, revisionId: RID, expectedRevisionVersion: 2 }, { user: 'approver' })).status, 403); assert.equal(c.calls.length, 0); }
    finally { c.close(); }
  }
});
test('editing off: any missing setting answers 503 not_configured and sends nothing; sample mode never writes', async () => {
  for (const env of [{ ...ENV, WEBSITE_SERVICE_KEY_WRITE: undefined }, { ...ENV, WEBSITE_APPROVAL_SIGNING_KEY: undefined }, { ...ENV, WEBSITE_API_URL: undefined }]) {
    const c = await quiet(() => boot({ env }));
    try { const r = await quiet(() => post(c, SAVE)); assert.equal(r.status, 503); assert.equal(r.json.code, 'not_configured'); assert.equal(c.calls.length, 0); }
    finally { c.close(); }
  }
  const s = await quiet(() => boot({ env: { WEBSITE_API_MOCK: '1', WEBSITE_SECTION_EMAILS: STAFF, NODE_ENV: 'test', WEBSITE_SERVICE_KEY_WRITE: WRITE, WEBSITE_APPROVAL_SIGNING_KEY: SIGN, WEBSITE_API_URL: BASE } }));
  try { const r = await post(s, SAVE); assert.equal(r.status, 503); assert.equal(r.json.code, 'mock_read_only'); assert.equal(s.calls.length, 0); }
  finally { s.close(); }
  const prod = await quiet(() => boot({ env: { ...ENV, WEBSITE_API_MOCK: '1', NODE_ENV: 'production' } }));        /* mock is ignored in production */
  try { const r = await post(prod, SAVE); assert.notEqual(r.json.code, 'mock_read_only'); assert.equal(r.status, 200); } finally { prod.close(); }
});
test('the website says no: refused key/note, busy, switched off, odd errors are plain errors; reasons on 400/409 pass through; nothing is retried', async () => {
  const cases = [[401, 502, 'upstream_refused'], [403, 502, 'upstream_refused'], [429, 502, 'upstream_busy'], [503, 502, 'upstream_off'], [500, 502, 'upstream_error'], [418, 502, 'upstream_error']];
  for (const [up, status, code] of cases) {
    const c = await boot({ answer: () => jsonRes({ error: 'x' }, up) });
    try { const r = await quiet(() => post(c, SAVE)); assert.equal(r.status, status, String(up)); assert.equal(r.json.code, code); assert.equal(r.json.ok, false); assert.equal(c.writes().length, 1); }
    finally { c.close(); }
  }
  const c409 = await boot({ answer: () => jsonRes({ error: 'This campaign was changed by someone else. Refresh and try again.' }, 409) });
  try { const r = await post(c409, SAVE); assert.equal(r.status, 409); assert.equal(r.json.code, 'conflict'); assert.match(r.json.error, /changed by someone else/); } finally { c409.close(); }
  const c400 = await boot({ answer: () => jsonRes({ error: 'Please fill in: category', missing: ['category', '$bad', 'x'.repeat(40)] }, 400) });
  try { const r = await post(c400, { action: 'submit', campaignId: CID, expectedVersion: 1 }); assert.equal(r.status, 400); assert.deepEqual(r.json.missing, ['category']); } finally { c400.close(); }
});
test('timeout, unreachable, not-JSON, oversize and a wrong shape are errors (and the change is not reported as done)', async () => {
  const cases = [
    [() => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }, 504, 'timeout'],
    [() => { throw new Error('ECONNREFUSED'); }, 502, 'unreachable'],
    [() => jsonRes('<html>nope</html>'), 502, 'bad_response'],
    [() => jsonRes({ nothing: true }), 502, 'bad_response'],
    [() => jsonRes({ ok: false }), 502, 'bad_response'],
    [() => ({ ok: true, status: 200, headers: new Map([['content-length', String(10 * 1024 * 1024)]]), text: async () => '{}' }), 502, 'bad_response']
  ];
  for (const [answer, status, code] of cases) {
    const c = await boot({ answer });
    try { const r = await quiet(() => post(c, SAVE)); assert.equal(r.status, status); assert.equal(r.json.code, code); assert.equal(r.json.ok, false); assert.equal(c.writes().length, 1); }
    finally { c.close(); }
  }
});
test('the website answer is cut down to a fixed list of fields (nothing else reaches the browser)', async () => {
  const c = await boot({ answer: () => jsonRes({ ...OK, state: 'pending_review', revisionId: RID, revisionVersion: 2, kind: 'listing', selfApproved: true, changed: true, auditLogged: false,
    email: 'leak@example.test', phone: '010-1234-5678', password: 'x', note: 'secret' }) });
  try {
    const r = await post(c, { action: 'submit', campaignId: CID, expectedVersion: 1 });
    assert.deepEqual(Object.keys(r.json).sort(), ['auditLogged', 'changed', 'id', 'kind', 'ok', 'revisionId', 'revisionVersion', 'selfApproved', 'state', 'status', 'version']);
    assert.equal(r.json.auditLogged, false);
    assert.ok(!/leak@|010-1234|password|secret/.test(r.text));
  } finally { c.close(); }
});
test('writes per person are limited (30 a minute), per person not shared', async () => {
  let t = 1700000000000;
  const c = await boot({ now: () => t });
  try {
    for (let i = 0; i < 30; i++) assert.equal((await post(c, SAVE)).status, 200);
    const r = await post(c, SAVE);
    assert.equal(r.status, 429); assert.equal(r.json.code, 'too_many'); assert.equal(c.writes().length, 30);
    assert.equal((await post(c, SAVE, { user: 'approver' })).status, 200);
    t += 61000;
    assert.equal((await post(c, SAVE)).status, 200);
  } finally { c.close(); }
});
test('a successful change clears the read cache so lists refresh; a failed one does not', async () => {
  const camp = { page: 1, pageSize: 25, total: 1, totalPages: 1, items: [{ id: CID, title: 'A', brand: 'B', category: 'C', status: 'draft', isActive: false, deadline: '', createdAt: '', updatedAt: '', applicationCount: 0 }] };
  let fail = false;
  const c = await boot({ answer: (b) => (b === null ? jsonRes(camp) : fail ? jsonRes({ error: 'x' }, 409) : jsonRes(OK)) });
  try {
    const listCalls = () => c.calls.filter((x) => x.url.includes('admin-service-campaigns')).length;
    await c.call('/api/website/campaigns'); await c.call('/api/website/campaigns');
    assert.equal(listCalls(), 1);
    fail = true; await post(c, SAVE);
    await c.call('/api/website/campaigns');
    assert.equal(listCalls(), 1);
    fail = false; await post(c, SAVE);
    await c.call('/api/website/campaigns');
    assert.equal(listCalls(), 2);
  } finally { c.close(); }
});
test('status tells the screen whether editing is on and whether this person can approve', async () => {
  const c = await boot();
  try {
    const a = (await c.call('/api/website/status', { user: 'approver' })).json, s = (await c.call('/api/website/status', { user: 'staff' })).json;
    assert.equal(a.edit, 'on'); assert.equal(a.approver, true); assert.equal(a.readOnly, false);
    assert.equal(s.edit, 'on'); assert.equal(s.approver, false);
  } finally { c.close(); }
  const off = await quiet(() => boot({ env: { ...ENV, WEBSITE_SERVICE_KEY_WRITE: undefined } }));
  try { const j = (await off.call('/api/website/status')).json; assert.equal(j.edit, 'off'); assert.equal(j.readOnly, true); } finally { off.close(); }
});

/* ---- the R2 read routes ---------------------------------------------------------- */
const DETAIL = {
  id: CID, state: 'live', status: 'published', isActive: true, hidden: false, closed: false, trashed: false, version: 4,
  fields: { title: 'Sample A', brand: 'Brand', category: 'Skincare', description: 'Line 1\nLine 2 write to hello@brand.example.test or +82 10 1234 5678', deadline: '2026-12-31', spots: 5, imageUrl: '/assets/uploads/a.png',
    guidelines: ['g1'], targetAudience: [{ label: 'Age', value: '20s', extra: 'x' }], applyRules: { nationality: ['Japan'], residence: [] }, createdBy: 'u1', status: 'published', isActive: true },
  reviewNote: 'Looks fine', approvedBy: APPROVER, approvedAt: '2026-12-02T03:00:00.000Z', submittedBy: STAFF, createdAt: '2026-11-01T03:00:00.000Z', updatedAt: '2026-11-02T03:00:00.000Z',
  revision: { id: RID, kind: 'edit', state: 'pending', version: 2, fields: { description: 'New text', status: 'published' }, submittedBy: STAFF, submittedAt: '2026-12-03T03:00:00.000Z', reviewNote: '', password: 'x' },
  email: 'leak@example.test', createdBy: 'u1'
};
test('campaign detail: id required and checked, text kept as written (not masked), who-can-apply and internals never reach the browser', async () => {
  const c = await boot({ answer: () => jsonRes(DETAIL) });
  try {
    assert.equal((await c.call('/api/website/campaign')).status, 400);
    assert.equal((await c.call('/api/website/campaign?id=zz')).status, 400);
    assert.equal((await c.call('/api/website/campaign?id=' + CID + '&x=1')).status, 400);
    assert.equal(c.calls.length, 0);
    const r = await c.call('/api/website/campaign?id=' + CID);
    assert.equal(r.status, 200);
    const d = r.json.data;
    assert.equal(d.fields.description, 'Line 1\nLine 2 write to hello@brand.example.test or +82 10 1234 5678');
    assert.deepEqual(Object.keys(d.fields).sort(), ['brand', 'category', 'deadline', 'description', 'guidelines', 'imageUrl', 'spots', 'targetAudience', 'title']);
    assert.deepEqual(d.fields.targetAudience, [{ label: 'Age', value: '20s' }]);
    assert.deepEqual(Object.keys(d.revision.fields), ['description']);
    assert.equal(d.revision.kind, 'edit'); assert.equal(d.state, 'live'); assert.equal(d.version, 4);
    assert.equal(d.approvedBy, APPROVER); assert.equal(d.approvedAt, '2026-12-02');
    assert.ok(!/applyRules|leak@|createdBy|password/.test(r.text));
  } finally { c.close(); }
});
test('campaign detail: a wrong state or kind from the website is an error, not a guess', async () => {
  for (const bad of [{ ...DETAIL, state: 'weird' }, { ...DETAIL, id: 'x' }, { ...DETAIL, revision: { ...DETAIL.revision, kind: 'weird' } }, { ...DETAIL, version: -1 }]) {
    const c = await boot({ answer: () => jsonRes(bad) });
    try { const r = await quiet(() => c.call('/api/website/campaign?id=' + CID)); assert.equal(r.status, 502, JSON.stringify(bad).slice(0, 60)); assert.equal(r.json.code, 'bad_response'); }
    finally { c.close(); }
  }
});
test('approvals: queue and trash are shaped; unknown fields and names are dropped; bad view refused', async () => {
  const queue = { view: 'queue', page: 1, pageSize: 25, total: 1, totalPages: 1, counts: { listing: 1, edit: 2, show: 0 },
    items: [{ revisionId: RID, campaignId: CID, kind: 'edit', title: 'Sample A', brand: 'B', changedFields: ['title', 'applyRules', 'status', '$x'], submittedBy: STAFF, submittedAt: '2026-12-03T03:00:00.000Z', email: 'leak@example.test' }] };
  const trash = { view: 'trash', page: 1, pageSize: 25, total: 1, totalPages: 1, items: [{ campaignId: CID, title: 'Old', brand: 'B', trashedAt: '2026-12-01T03:00:00.000Z', trashedBy: STAFF, x: 1 }] };
  const c = await boot({ answer: (b, init, url) => jsonRes(url.includes('view=trash') ? trash : queue) });
  try {
    const q = (await c.call('/api/website/approvals')).json.data;
    assert.deepEqual(q.counts, { listing: 1, edit: 2, show: 0 });
    assert.deepEqual(q.items[0].changedFields, ['title', 'applyRules']);
    assert.ok(!JSON.stringify(q).includes('leak@'));
    const t = (await c.call('/api/website/approvals?view=trash')).json.data;
    assert.equal(t.items[0].trashedAt, '2026-12-01'); assert.equal(t.items[0].x, undefined);
    assert.equal((await c.call('/api/website/approvals?view=all')).status, 400);
    assert.equal((await c.call('/api/website/approvals', { user: 'other' })).status, 403);
  } finally { c.close(); }
});

/* ---- R2 review fix: a decision names the revision version the reviewer saw ---- */
test('approve, reject and request changes need expectedRevisionVersion (a whole number); it is forwarded and covered by the signed note', async () => {
  const base = { campaignId: CID, revisionId: RID };
  for (const b of [{ action: 'approve', ...base }, { action: 'reject', ...base, note: 'n' }, { action: 'request-changes', ...base, note: 'n' },
    { action: 'approve', ...base, expectedRevisionVersion: -1 }, { action: 'approve', ...base, expectedRevisionVersion: '2' }, { action: 'approve', ...base, expectedRevisionVersion: 1.5 }]) {
    assert.equal(edit.parseEdit(b).ok, false, JSON.stringify(b));
  }
  const c = await boot();
  try {
    assert.equal((await post(c, { action: 'approve', ...base }, { user: 'approver' })).status, 400);
    assert.equal(c.calls.length, 0);
    assert.equal((await post(c, { action: 'approve', ...base, expectedRevisionVersion: 7 }, { user: 'approver' })).status, 200);
    const w = c.writes()[0];
    assert.equal(JSON.parse(w.init.body).expectedRevisionVersion, 7);
    const n = JSON.parse(Buffer.from(w.init.headers['x-vively-approval-note'].split('.')[1], 'base64url').toString());
    assert.equal(n.bodyHash, edit.bodyHash({ action: 'approve', ...base, expectedRevisionVersion: 7 }));
    assert.notEqual(n.bodyHash, edit.bodyHash({ action: 'approve', ...base, expectedRevisionVersion: 8 }));
  } finally { c.close(); }
});
