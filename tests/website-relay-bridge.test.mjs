import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

/* The website relay as SERVER code calls it (the campaign dashboard): mountWebsiteApi(...).read and
   .people. The real relay code runs; the website is a stand-in fetch that records every request.
   Everything is made up. */
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');

const KP = crypto.generateKeyPairSync('ed25519');
const STAFF = 'staff@example.test', APPROVER = 'approver@example.test', OUTSIDER = 'outsider@example.test';
const BASE = 'https://website.example.invalid/api';
const WID = 'a1b2c3d4e5f60718293a4b5c', AID = 'ab0000000000000000000001';
const ENV = {
  WEBSITE_API_URL: BASE, WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
  WEBSITE_APPROVAL_SIGNING_KEY: KP.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  WEBSITE_SECTION_EMAILS: STAFF + ', ' + APPROVER, ADMIN_EMAILS: APPROVER, NODE_ENV: 'test'
};
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) });
const req = (email) => ({ session: { email } });
const requireStaff = (h) => h;

function boot(env, answer) {
  const calls = [];
  const quiet = console.error; console.error = () => {};
  const relay = api.mountWebsiteApi(express(), { requireStaff, env, fetchImpl: async (url, init) => { calls.push({ url, init }); return answer(url, init); } });
  console.error = quiet;
  return { relay, calls };
}
const peopleAnswer = () => reply({ ok: true, auditLogged: true, page: 1, pageSize: 50, total: 1, totalPages: 1, items: [{
  id: AID, appliedAt: '2026-12-01T10:00:00Z', status: 'applied', fullName: 'Sample Person', instagram: '@sample_one', instagramFollowers: 1200,
  email: 'sample@example.test', phone: '010-0000-0000', secret: 'SHOULD_NOT_PASS', adminNotes: 'SHOULD_NOT_PASS' }] });

test('RELAY read: the section list is enforced, the route and parameters are allow-listed, the read key is sent, only a fixed list of fields comes back', async () => {
  const { relay, calls } = boot(ENV, () => reply({ page: 1, pageSize: 50, total: 1, totalPages: 1, items: [{ id: WID, title: 'Sample', brand: 'B', category: 'c', status: 'published', isActive: true, deadline: '2026-12-31', applicationCount: 3, approvedCount: 1, spots: 3, internalNote: 'SHOULD_NOT_PASS' }] }));
  const out = await relay.read(req(STAFF), 'campaigns', { page: '1', sort: 'created_desc' });
  assert.equal(out.ok, true);
  assert.equal(out.data.items[0].id, WID); assert.ok(!JSON.stringify(out).includes('SHOULD_NOT_PASS'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET'); assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].url.startsWith(BASE + '/admin-service-campaigns?'));
  assert.equal(calls[0].init.headers['x-vively-service-key'], ENV.WEBSITE_SERVICE_KEY_READ);
  assert.ok(!JSON.stringify(out).includes(ENV.WEBSITE_SERVICE_KEY_READ), 'the key is never returned');
  const no = await relay.read(req(OUTSIDER), 'campaigns', { page: '1' });
  assert.deepEqual([no.ok, no.status, no.code], [false, 403, 'no_access']);
  assert.equal((await relay.read({}, 'campaigns', {})).status, 403, 'no session');
  for (const [name, q] of [['nope', {}], ['campaigns', { page: '0' }], ['campaigns', { evil: '1' }], ['campaigns', { page: ['1'] }], ['campaign', {}], ['campaign', { id: 'short' }], ['__proto__', {}]]) {
    assert.equal((await relay.read(req(STAFF), name, q)).status, 400, name + ' ' + JSON.stringify(q));
  }
  assert.equal(calls.length, 1, 'refused questions never reached the website');
  const off = boot({ NODE_ENV: 'test', WEBSITE_SECTION_EMAILS: STAFF }, () => reply({}));
  const r = await off.relay.read(req(STAFF), 'campaigns', { page: '1' });
  assert.deepEqual([r.ok, r.status, r.code], [false, 503, 'not_configured']); assert.equal(off.calls.length, 0);
});

test('RELAY people: section list, then approver, then parameters; reads only; the signed note and write-route key are used; the answer is cut to the fixed fields', async () => {
  const { relay, calls } = boot(ENV, peopleAnswer);
  const ask = { action: 'applications', forCampaign: WID, includeTest: false, sort: 'created_asc', page: 1 };
  assert.equal((await relay.people(req(OUTSIDER), ask)).status, 403, 'not on the section list');
  assert.equal((await relay.people(req(STAFF), ask)).code, 'not_approver', 'on the list but not an approver');
  assert.equal(calls.length, 0);
  for (const bad of [{ action: 'applications', forCampaign: 'zzz' }, { action: 'applications', page: 0 }, { action: 'applications', extra: 1 }, { action: 'nope' }, null,
    { action: 'decide', applicationId: AID, decision: 'approved', expectedStatus: 'applied' }, { action: 'brand-decide', brandId: AID, decision: 'approved' }, { action: 'brand-suspend', brandId: AID }]) {
    assert.equal((await relay.people(req(APPROVER), bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.length, 0, 'decisions and malformed asks never reach the website through this entry point');
  const out = await relay.people(req(APPROVER), ask);
  assert.equal(out.ok, true);
  assert.equal(out.data.items[0].fullName, 'Sample Person'); assert.equal(out.data.items[0].id, AID);
  assert.ok(!JSON.stringify(out).includes('SHOULD_NOT_PASS'), 'fields beyond the list are dropped');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BASE + '/admin-service-people');
  assert.equal(calls[0].init.method, 'POST'); assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers['x-vively-service-key'], ENV.WEBSITE_SERVICE_KEY_WRITE);
  assert.match(calls[0].init.headers['x-vively-approval-note'], /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), ask);
  assert.ok(!JSON.stringify(out).includes(ENV.WEBSITE_SERVICE_KEY_WRITE));
});

test('RELAY people: sample mode and a missing write setup answer "not available", never fake people; an unreachable or refusing website is an error, not an empty list', async () => {
  const mock = boot(Object.assign({}, ENV, { WEBSITE_API_MOCK: '1' }), peopleAnswer);
  const m = await mock.relay.people(req(APPROVER), { action: 'applications', page: 1 });
  assert.deepEqual([m.ok, m.status, m.code], [false, 503, 'mock_read_only']); assert.equal(mock.calls.length, 0);
  const noWrite = boot(Object.assign({}, ENV, { WEBSITE_SERVICE_KEY_WRITE: '' }), peopleAnswer);
  assert.equal((await noWrite.relay.people(req(APPROVER), { action: 'applications', page: 1 })).code, 'not_configured');
  const down = boot(ENV, () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); });
  const d = await down.relay.people(req(APPROVER), { action: 'applications', page: 1 });
  assert.deepEqual([d.ok, d.status, d.code], [false, 504, 'timeout']);
  const refused = boot(ENV, () => reply({ error: 'no' }, 401));
  assert.equal((await refused.relay.people(req(APPROVER), { action: 'applications', page: 1 })).code, 'upstream_refused');
  const junk = boot(ENV, () => reply({ ok: true, items: 'not a list' }));
  assert.equal((await junk.relay.people(req(APPROVER), { action: 'applications', page: 1 })).code, 'bad_response');
});

test('RELAY people: a per-person limit applies to the server entry point too', async () => {
  const { relay, calls } = boot(ENV, peopleAnswer);
  let refused = 0;
  for (let i = 0; i < 65; i++) { const r = await relay.people(req(APPROVER), { action: 'applications', page: 1 }); if (!r.ok && r.code === 'too_many') refused++; }
  assert.ok(refused >= 4 && calls.length <= 60, 'limited: refused ' + refused + ', sent ' + calls.length);
});
