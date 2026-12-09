/* Brand sign-ups: what the relay accepts and passes back, and the screen
   pieces. The website is never contacted: a stand-in fetch answers. Every
   company, person, key and address here is made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const people = require('../server/website-people.js');
const section = require('../website-section/section.js');
const ui = section._t;

const KP = crypto.generateKeyPairSync('ed25519');
const STAFF = 'staff@example.test', APPROVER = 'approver@example.test';
const BID = 'bb0000000000000000000001', CID = 'ca0000000000000000000001';
const ENV = {
  WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', WEBSITE_SERVICE_KEY_WRITE: 'test-write-key-9876543210fedcba-9876543210',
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

async function boot(answer) {
  const calls = [], logs = [];
  const e = console.error, l = console.log;
  console.error = console.log = (...a) => logs.push(a.join(' '));
  const app = express();
  app.use(express.json());
  api.mountWebsiteApi(app, { requireStaff, env: ENV, fetchImpl: async (url, init) => { calls.push({ url, init }); return answer(url, init); } });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const send = (body, user = 'approver') => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const headers = { origin: `http://127.0.0.1:${port}`, 'x-test-user': user, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) };
    const r = http.request({ host: '127.0.0.1', port, path: '/api/website/person', method: 'POST', headers }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: b, json: JSON.parse(b) }));
    });
    r.on('error', reject); r.write(data); r.end();
  });
  return { calls, logs, send, close: () => { server.close(); console.error = e; console.log = l; } };
}

const ROW = { id: BID, submittedAt: '2026-12-01T01:02:00.000Z', status: 'pending', companyName: 'Sample Co', industry: 'Beauty', contactName: 'Sample Rep', contactTitle: 'Manager',
  email: 'brand@example.test', phone: '+82 01000000000', website: 'https://brand.example.test', businessRegNumber: '000-00-00000', budgetRange: 'Under $1,000', passwordHash: 'NEVER', resetToken: 'NEVER' };
const DETAIL = { ...ROW, address: '1 Sample Road', contactEmail: 'rep@example.test', influencerTypes: ['Nano'], targetRegions: ['Korea'], contentCategories: ['Beauty'], notes: 'Sample note',
  certificate: 'uploaded', businessRegCert: { publicId: 'NEVER' } };
const CERT = 'https://res.cloudinary.com/sample/image/authenticated/s--Ab_1-xyz--/v1/vively/business-docs/abc?_a=BAMCr6Uu0';

test('brands: approvers only and known shapes, refused before anything is sent', async () => {
  const t = await boot(() => jsonRes({ ok: true, pending: 1 }));
  try {
    for (const body of [{ action: 'brand-count' }, { action: 'brands' }, { action: 'brand', brandId: BID }, { action: 'brand-certificate', brandId: BID }, { action: 'brand-decide', brandId: BID, decision: 'approved' }]) {
      assert.equal((await t.send(body, 'staff')).status, 403, body.action);
    }
    for (const bad of [{ action: 'brands', status: 'x' }, { action: 'brands', page: 0 }, { action: 'brand-count', brandId: BID }, { action: 'brand', brandId: 'x' },
      { action: 'brand', brandId: { $ne: null } }, { action: 'brand-decide', brandId: BID, decision: 'pending' }, { action: 'brand-decide', brandId: BID, decision: 'approved', email: 'x@y.z' }]) {
      assert.equal((await t.send(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal(t.calls.length, 0);
  } finally { t.close(); }
});

test('brands: only listed fields come back, nothing cached or logged; the certificate link must be a signed private one', async () => {
  let reply;
  const t = await boot(() => reply);
  try {
    reply = jsonRes({ ok: true, page: 1, pageSize: 25, total: 1, totalPages: 1, pending: 1, items: [ROW] });
    const list = await t.send({ action: 'brands', status: 'pending' });
    assert.equal(list.status, 200, list.text); assert.match(list.headers['cache-control'], /no-store/);
    assert.equal(list.json.items[0].email, 'brand@example.test'); assert.ok(!list.text.includes('NEVER'));
    reply = jsonRes({ ok: true, brand: DETAIL, campaigns: [{ id: CID, title: 'Sample', status: 'pending_review', onWebsite: false, secret: 'NEVER' }] });
    const one = await t.send({ action: 'brand', brandId: BID });
    assert.equal(one.json.brand.certificate, 'uploaded'); assert.equal(one.json.campaigns.length, 1); assert.ok(!one.text.includes('NEVER'));
    reply = jsonRes({ ok: true, url: CERT });
    assert.equal((await t.send({ action: 'brand-certificate', brandId: BID })).json.url, CERT);
    for (const url of ['https://evil.example.invalid/x', 'javascript:alert(1)', CERT.replace('authenticated', 'upload'), CERT.replace('res.cloudinary.com', 'res.cloudinary.com.evil.invalid')]) {
      reply = jsonRes({ ok: true, url });
      assert.equal((await t.send({ action: 'brand-certificate', brandId: BID })).json.code, 'bad_response', url);
    }
    reply = jsonRes({ ok: true, id: BID, status: 'approved', changed: true, emailSent: true });
    const done = await t.send({ action: 'brand-decide', brandId: BID, decision: 'approved' });
    assert.deepEqual(done.json, { ok: true, auditLogged: true, id: BID, status: 'approved', changed: true, emailSent: true });
    assert.deepEqual(JSON.parse(t.calls.at(-1).init.body), { action: 'brand-decide', brandId: BID, decision: 'approved' });
    assert.doesNotMatch(t.logs.join('\n'), /Sample Co|brand@example|authenticated/);
    assert.equal((await t.send({ action: 'brand-suspend', brandId: BID }, 'staff')).status, 403);
    assert.equal((await t.send({ action: 'brand-suspend', brandId: BID, decision: 'approved' })).status, 400);
    reply = jsonRes({ ok: true, id: BID, status: 'suspended', changed: true, emailSent: false });
    assert.equal((await t.send({ action: 'brand-suspend', brandId: BID })).json.status, 'suspended');
    assert.deepEqual(JSON.parse(t.calls.at(-1).init.body), { action: 'brand-suspend', brandId: BID });
  } finally { t.close(); }
});

test('Brands is in the menu, opens on Pending, and shows no number until one is known', () => {
  assert.deepEqual(section.tabs('brands').map((x) => x[1]), ['Pending', 'Approved', 'Rejected', 'Suspended', 'All']);
  const item = section.panel().groups.flatMap((g) => g.items).find((i) => i.id === 'brands');
  assert.equal(item.title, 'Brands'); assert.equal(item.right, '');
  assert.deepEqual(people.BRAND_STATUSES, ['pending', 'approved', 'rejected', 'suspended']);
});

test('website links: only plain https, otherwise shown as text', () => {
  assert.equal(ui.safeHttps('https://brand.example.test/a?b=1'), 'https://brand.example.test/a?b=1');
  for (const bad of ['javascript:alert(1)', 'http://brand.example.test', '//brand.example.test', 'brand.example.test', 'https://user:pw@brand.example.test',
    'https://localhost', 'https://a.example.test/"><img>', 'data:text/html,x', '']) {
    assert.equal(ui.safeHttps(bad), '', bad);
    assert.doesNotMatch(ui.brandTableHtml([{ ...ROW, website: bad }]), /target="_blank"/, bad);
  }
});

test('the table and the detail: columns in order, escaped, Approve and Reject only while pending', () => {
  assert.deepEqual(ui.BRAND_COLUMNS.map((c) => c[0]), ['Submitted', 'Status', 'Company', 'Industry', 'Contact person', 'Title', 'Email', 'Phone', 'Website', 'Business registration number', 'Budget range']);
  const evil = { ...DETAIL, companyName: '<img src=x onerror=1>', notes: '<script>x</script>', contactName: '"><u>' };
  const table = ui.brandTableHtml([evil]);
  const html = ui.brandHtml(evil, [{ id: CID, title: '<i>t</i>', status: 'pending_review', onWebsite: false, trashed: false, createdAt: '' }], false);
  for (const out of [table, html]) { assert.ok(!out.includes('<img') && !out.includes('<script') && !out.includes('<i>') && !out.includes('"><u>')); }
  assert.match(html, /data-decide="approved"/); assert.match(html, /data-decide="rejected"/); assert.match(html, /Get certificate link/);
  assert.doesNotMatch(html, /cloudinary/);
  const approved = ui.brandHtml({ ...DETAIL, status: 'approved' }, [], false);
  assert.match(approved, /data-decide="suspended">Suspend</);
  assert.doesNotMatch(approved, /data-decide="(approved|rejected)"/);
  for (const status of ['rejected', 'suspended']) assert.doesNotMatch(ui.brandHtml({ ...DETAIL, status }, [], false), /data-decide/);
  assert.match(ui.brandDecidedText({ changed: true, status: 'suspended' }), /^Suspended\..*No email/);
  assert.doesNotMatch(ui.brandHtml({ ...DETAIL, certificate: 'none' }, [], false), /data-wb="cert"/);
  assert.match(ui.brandDecidedText({ changed: false, status: 'rejected' }), /No email was sent/);
  assert.match(ui.brandDecidedText({ changed: true, status: 'approved', emailSent: false }), /could NOT be sent/);
});
