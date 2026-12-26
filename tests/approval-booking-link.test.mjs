/* The approval email carries the creator's EXISTING booking invite (research/pm-next/284).
   Dashboard side only: the invite lookup, the signed hand-over to the website, and the guards around it.
   Fake database, stand-in website, no network, no real data. Every id, handle and token below is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const R = require('../server/approval-invite.js');
const booking = require('../server/booking-routes.js');
const edit = require('../server/website-edit.js');
const apiMod = require('../server/website-api.js');

const TOKEN = 'QWERTYuiopASDFGHjklZXCVBnm012345'; /* 32 characters, made up */
const hex = (n) => String(n).padStart(24, '0');

/* ---------------- the roster lookup ---------------- */
const DB = () => ({
  creators: [{ id: 'c1', handle: '@Alpha_Fake', name: 'Alpha' }, { id: 'c2', handle: '@blocked_fake', flag: 'blocked' }],
  participants: [
    { id: 'p1', campaignId: 'cp1', creatorId: 'c1', stage: 'confirmed', fullName: 'Alpha Fake' },
    { id: 'p2', campaignId: 'cp1', creatorId: 'c2', stage: 'confirmed' },
    { id: 'p3', campaignId: 'cp2', creatorId: 'c1', stage: 'confirmed' }
  ]
});
const okInvite = (calls) => async (arg) => { calls.push(arg); return { ok: true, invite: { _id: TOKEN } }; };

test('roster lookup: the matching roster row of THAT campaign gets the existing invite function, handle compared without @ and case', async () => {
  const calls = [];
  assert.equal(await R.resolveBookToken({ target: { campaignId: 'cp1', handle: '@alpha_fake' }, db: DB(), inviteFor: okInvite(calls) }), TOKEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].campaignId, 'cp1'); assert.equal(calls[0].participantId, 'p1'); assert.equal(calls[0].creatorId, 'c1');
  calls.length = 0;
  assert.equal(await R.resolveBookToken({ target: { campaignId: 'cp2', handle: 'ALPHA_FAKE' }, db: DB(), inviteFor: okInvite(calls) }), TOKEN);
  assert.equal(calls[0].participantId, 'p3', 'same creator, other campaign: that campaign row');
});

test('roster lookup: nothing when not on the roster, dropped, blacklisted, no handle, no workspace, or the invite is refused', async () => {
  const calls = [];
  const inv = okInvite(calls);
  const t = (campaignId, handle) => ({ campaignId, handle });
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@nobody_fake'), db: DB(), inviteFor: inv }), '');
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@blocked_fake'), db: DB(), inviteFor: inv }), '', 'blacklisted');
  const d = DB(); d.participants[0].stage = 'dropped';
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@alpha_fake'), db: d, inviteFor: inv }), '', 'dropped');
  assert.equal(await R.resolveBookToken({ target: t('cp9', '@alpha_fake'), db: DB(), inviteFor: inv }), '', 'other campaign');
  assert.equal(await R.resolveBookToken({ target: null, db: DB(), inviteFor: inv }), '');
  assert.equal(await R.resolveBookToken({ target: t('cp1', ''), db: DB(), inviteFor: inv }), '');
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@alpha_fake'), db: null, inviteFor: inv }), '');
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@alpha_fake'), db: DB() }), '');
  assert.equal(calls.length, 0, 'no invite was asked for in any of those');
  assert.equal(await R.resolveBookToken({ target: t('cp1', '@alpha_fake'), db: DB(), inviteFor: async () => ({ ok: false, status: 403, error: 'not accepted' }) }), '');
  for (const bad of ['short', TOKEN + 'x', TOKEN.slice(1) + '!', 12345, null, '']) {
    assert.equal(await R.resolveBookToken({ target: t('cp1', '@alpha_fake'), db: DB(), inviteFor: async () => ({ ok: true, invite: { _id: bad } }) }), '', 'bad token shape ' + String(bad));
  }
});

/* ---------------- the existing invite function (shared with the staff route) ---------------- */
class Col {
  constructor() { this.docs = []; }
  async findOne(f) { return this.docs.find((d) => Object.entries(f).every(([k, v]) => d[k] === v)) || null; }
  async insertOne(d) { this.docs.push(d); return { acknowledged: true }; }
}
function bookingHarness({ accepted = true, schedule = true } = {}) {
  const cols = { booking_schedules: new Col(), booking_invites: new Col(), booking_slots: new Col(), campaign_bookings: new Col() };
  if (schedule) cols.booking_schedules.docs.push({ _id: 'sch1', campaignId: 'cp1' });
  const client = { db: () => ({ collection: (n) => cols[n] || (cols[n] = new Col()) }) };
  const app = express(); app.use(express.json());
  const api = booking.mountBookingRoutes(app, {
    getMongoClient: async () => client, MONGODB_DB: 'test', MONGODB_URI: 'fake://', loadWorkspaceDoc: async () => ({ db: {} }),
    requireStaff: (fn) => async (req, res) => { req.session = { email: 'staff@example.test' }; return fn(req, res); },
    isBrandAccepted: async () => accepted
  });
  return { api, cols, app };
}

test('inviteFor: refuses without a schedule or a brand accept; makes one 32 character token; reuses it; revoked ones are replaced', async () => {
  const noSched = bookingHarness({ schedule: false });
  assert.deepEqual(await noSched.api.inviteFor({ campaignId: 'cp1', participantId: 'p1' }), { ok: false, status: 404, error: 'Set up booking for this campaign first.' });
  const notAcc = bookingHarness({ accepted: false });
  const r0 = await notAcc.api.inviteFor({ campaignId: 'cp1', participantId: 'p1' });
  assert.equal(r0.ok, false); assert.equal(r0.status, 403); assert.equal(notAcc.cols.booking_invites.docs.length, 0, 'nothing created');
  const h = bookingHarness();
  const r1 = await h.api.inviteFor({ campaignId: 'cp1', participantId: 'p1', creatorId: 'c1', name: 'Alpha Fake', handle: '@alpha_fake' });
  assert.equal(r1.ok, true); assert.match(r1.invite._id, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(r1.invite.participantId, 'p1'); assert.equal(r1.invite.creatorId, 'c1'); assert.equal(r1.invite.revokedAt, null);
  const r2 = await h.api.inviteFor({ campaignId: 'cp1', participantId: 'p1' });
  assert.equal(r2.reused, true); assert.equal(r2.invite._id, r1.invite._id); assert.equal(h.cols.booking_invites.docs.length, 1);
  assert.equal((await h.api.inviteFor({ campaignId: '', participantId: 'p1' })).status, 400);
});

test('the staff invite route still answers as before (same bodies and statuses)', async () => {
  const h = bookingHarness();
  const server = await new Promise((r) => { const s = h.app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = server.address().port;
    const post = (body) => fetch('http://127.0.0.1:' + port + '/api/booking/invite', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + port }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const a = await post({ campaignId: 'cp1', participantId: 'p1', creatorId: 'c1', name: 'Alpha Fake', handle: '@alpha_fake' });
    assert.equal(a.status, 200); assert.equal(a.json.ok, true); assert.equal(a.json.reused, undefined); assert.match(a.json.invite._id, /^[A-Za-z0-9_-]{32}$/);
    const b = await post({ campaignId: 'cp1', participantId: 'p1' });
    assert.equal(b.status, 200); assert.equal(b.json.reused, true); assert.equal(b.json.invite._id, a.json.invite._id);
    assert.equal((await post({ campaignId: 'cp1' })).status, 400);
    assert.equal((await post({ campaignId: 'cp9', participantId: 'p1' })).status, 404);
  } finally { server.close(); }
});

/* ---------------- the signed hand-over to the website ---------------- */
async function relay(mode, { decision = 'approved', browserBody = {}, tokenIs } = {}) {
  const kp = crypto.generateKeyPairSync('ed25519');
  const ENV = { WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
    WEBSITE_APPROVAL_SIGNING_KEY: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), WEBSITE_SECTION_EMAILS: 'approver@example.test', ADMIN_EMAILS: 'approver@example.test', NODE_ENV: 'test' };
  const AID = 'ab0000000000000000000001';
  const sent = [], logs = [];
  const app = express(); app.use(express.json());
  const realErr = console.error, realLog = console.log;
  console.error = (...a) => logs.push(a.join(' ')); console.log = (...a) => logs.push(a.join(' '));
  apiMod.mountWebsiteApi(app, {
    requireStaff: (fn) => async (req, res) => { req.session = { email: 'approver@example.test' }; return fn(req, res); }, env: ENV,
    bookTokenFor: async () => { if (mode === 'throws') throw new Error('db down ' + TOKEN); return mode === 'token' ? (tokenIs || TOKEN) : ''; },
    fetchImpl: async (url, init) => { sent.push({ body: JSON.parse(init.body), note: JSON.parse(Buffer.from(init.headers['x-vively-approval-note'].split('.')[1], 'base64url').toString()) }); return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ ok: true, id: AID, status: decision, changed: true, emailSent: true, visitMode: mode === 'token' ? 'link' : undefined, visitSaved: false }) }; }
  });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const port = server.address().port;
    const res = await fetch('http://127.0.0.1:' + port + '/api/website/person', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + port }, body: JSON.stringify(Object.assign({ action: 'decide', applicationId: AID, decision, expectedStatus: 'pending' }, browserBody)) });
    return { status: res.status, json: await res.json().catch(() => null), sent, logs };
  } finally { server.close(); console.error = realErr; console.log = realLog; }
}

test('APPROVAL: the signed decide request carries the invite token and the signature covers it; the answer reports link mode, never the token', async () => {
  const r = await relay('token');
  assert.equal(r.status, 200);
  assert.equal(r.sent[0].body.bookToken, TOKEN);
  assert.equal(r.sent[0].note.bodyHash, edit.bodyHash(r.sent[0].body), 'the signed hash covers the token');
  assert.notEqual(r.sent[0].note.bodyHash, edit.bodyHash(Object.assign({}, r.sent[0].body, { bookToken: 'X'.repeat(32) })), 'swapping the token breaks the hash');
  assert.equal(r.json.visitMode, 'link');
  assert.ok(!JSON.stringify(r.json).includes(TOKEN), 'the browser answer has no token');
  assert.ok(!r.logs.join('\n').includes(TOKEN), 'not logged');
});

test('APPROVAL: no invite (not accepted, no schedule, not on roster) or a failed lookup: the request goes out as before and the failure log has no token', async () => {
  for (const mode of ['none', 'throws']) {
    const r = await relay(mode);
    assert.equal(r.status, 200, mode);
    assert.equal(r.sent[0].body.bookToken, undefined, mode);
    assert.ok(!r.logs.join('\n').includes(TOKEN), mode + ': nothing logged with the token');
  }
});

test('APPROVAL: a lookup result that is not a 32 character token is dropped; a rejection never carries one; a browser cannot send its own', async () => {
  for (const bad of ['short', TOKEN + 'x', '../../etc/passwd'.padEnd(32, 'a'), 'https://evil.example/'.padEnd(32, 'a')]) {
    const r = await relay('token', { tokenIs: bad });
    assert.equal(r.status, 200); assert.equal(r.sent[0].body.bookToken, undefined, bad);
  }
  const rej = await relay('token', { decision: 'rejected' });
  assert.equal(rej.sent[0].body.bookToken, undefined, 'rejection');
  const mine = await relay('token', { browserBody: { bookToken: 'B'.repeat(32) } });
  assert.equal(mine.status, 400, 'the browser has no bookToken key');
  assert.equal(mine.sent.length, 0, 'nothing was sent to the website');
});
