/* A creator whose invite has no name or no handle can still book (research/pm-next/293).
   Fake database, no network; every name, handle and token is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const booking = require('../server/booking-routes.js');

const DAY = 86400000;
const get = (d, k) => k.split('.').reduce((o, p) => (o == null ? undefined : o[p]), d);
const match = (d, f) => Object.entries(f).every(([k, v]) => {
  if (k === '$or') return v.some((x) => match(d, x));
  if (k === '$expr') return true;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('$ne' in v) return get(d, k) !== v.$ne;
    return true;
  }
  return get(d, k) === v;
});
class Col {
  constructor() { this.docs = []; }
  async findOne(f) { return this.docs.filter((d) => match(d, f))[0] || null; }
  find(f) {
    const r = this.docs.filter((d) => match(d, f || {}));
    const c = { sort() { return c; }, toArray: async () => r };
    return c;
  }
  async insertOne(d) { this.docs.push(d); return { acknowledged: true }; }
  async updateOne(f, u) {
    const d = this.docs.find((x) => match(x, f)); if (!d) return { modifiedCount: 0 };
    Object.assign(d, u.$set || {}); Object.entries(u.$inc || {}).forEach(([k, v]) => { d[k] = (d[k] || 0) + v; });
    return { modifiedCount: 1 };
  }
  async findOneAndUpdate(f, u) {
    const d = this.docs.find((x) => x._id === f._id && x.status === 'open'); if (!d) return null;
    const n = u.$inc.booked; if (d.booked + n > d.capacity) return null; d.booked += n; return d;
  }
  async deleteOne(f) { this.docs = this.docs.filter((d) => !match(d, f)); }
}
function harness() {
  const cols = { booking_schedules: new Col(), booking_invites: new Col(), booking_slots: new Col(), campaign_bookings: new Col() };
  const now = Date.now();
  cols.booking_schedules.docs.push({ _id: 'sch1', campaignId: 'cp1', status: 'open', timezone: 'Asia/Seoul', venueName: 'Fake Venue', maxPartySize: 2, deadlineHours: 0, publicToken: 'PUBLICTOKEN'.padEnd(32, 'p') });
  for (let i = 1; i <= 6; i++) cols.booking_slots.docs.push({ _id: 'slt' + i, scheduleId: 'sch1', campaignId: 'cp1', date: '2099-01-0' + i, time: '13:00', startsAt: new Date(now + (10 + i) * DAY), capacity: 2, booked: 0, status: 'open' });
  const client = { db: () => ({ collection: (n) => cols[n] || (cols[n] = new Col()) }) };
  const app = express(); app.use(express.json());
  booking.mountBookingRoutes(app, {
    getMongoClient: async () => client, MONGODB_DB: 'test', MONGODB_URI: 'fake://', loadWorkspaceDoc: async () => ({ db: {} }),
    requireStaff: (fn) => async (req, res) => { req.session = { email: 'staff@example.test' }; return fn(req, res); },
    isBrandAccepted: async () => true
  });
  return { cols, app };
}
async function serve(h, fn) {
  const server = await new Promise((r) => { const s = h.app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', origin: base }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { return await fn(call); } finally { server.close(); }
}
const invite = async (call, pid, name, handle) =>
  (await call('POST', '/api/booking/invite', { campaignId: 'cp1', participantId: pid, creatorId: 'c_' + pid, name, handle })).json.invite._id;
const booked = (h) => h.cols.campaign_bookings.docs;

test('invite with name and handle: GET asks for nothing, booking uses the invite values, typed values are ignored', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p1', 'Ana Fakename', '@ana_fake');
    const g = await call('GET', '/api/book/' + tok);
    assert.deepEqual(g.json.prefill, { name: 'Ana', locked: true, needName: false, needHandle: false });
    const raw = JSON.stringify(g.json);
    assert.ok(!raw.includes('ana_fake') && !raw.includes('Fakename') && !raw.includes('manageToken'), 'GET leaks no handle, surname or manage token');
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Someone Else', handle: '@someone_else' });
    assert.equal(r.status, 200);
    assert.equal(booked(h)[0].guest.name, 'Ana Fakename', 'typed name never overrides the invite');
    assert.equal(booked(h)[0].guest.handleNorm, 'ana_fake', 'typed handle never overrides the invite');
  });
});

test('invite with an EMPTY name: GET says needName, booking takes the typed name and keeps the invite handle', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p2', '', '@bo_fake');
    const g = await call('GET', '/api/book/' + tok);
    assert.deepEqual(g.json.prefill, { name: '', locked: true, needName: true, needHandle: false });
    const none = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1' });
    assert.equal(none.status, 400); assert.equal(none.json.code, 'need-name'); assert.equal(none.json.error, 'Please enter your name.');
    assert.equal(h.cols.booking_slots.docs[0].booked, 0, 'a refused booking takes no seat');
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: '  Bo Fakename ', handle: '@other_person' });
    assert.equal(r.status, 200);
    assert.equal(booked(h)[0].guest.name, 'Bo Fakename');
    assert.equal(booked(h)[0].guest.handleNorm, 'bo_fake', 'the invite handle is not overridden');
  });
});

test('invite with an EMPTY handle: GET says needHandle, booking takes the typed handle, normalised, and keeps the invite name', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p3', 'Cy Fakename', '');
    const g = await call('GET', '/api/book/' + tok);
    assert.deepEqual(g.json.prefill, { name: 'Cy', locked: true, needName: false, needHandle: true });
    const none = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Mallory' });
    assert.equal(none.status, 400); assert.equal(none.json.code, 'need-handle');
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Mallory', handle: 'https://www.instagram.com/Cy_Fake/?hl=en' });
    assert.equal(r.status, 200);
    assert.equal(booked(h)[0].guest.name, 'Cy Fakename', 'the invite name is not overridden');
    assert.equal(booked(h)[0].guest.handleNorm, 'cy_fake');
    assert.equal(booked(h)[0].guest.handle, '@cy_fake');
  });
});

test('invite with BOTH empty (the live case): GET says both, booking takes both typed values', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p4', '', '');
    const g = await call('GET', '/api/book/' + tok);
    assert.deepEqual(g.json.prefill, { name: '', locked: true, needName: true, needHandle: true });
    const none = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1' });
    assert.equal(none.status, 400); assert.equal(none.json.error, 'Please enter your name and Instagram handle.');
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Di Fakename', handle: '@Di_Fake' });
    assert.equal(r.status, 200);
    assert.equal(booked(h)[0].guest.name, 'Di Fakename');
    assert.equal(booked(h)[0].guest.handleNorm, 'di_fake');
    assert.equal(booked(h)[0].participantId, 'p4', 'still matched to the roster row');
    assert.equal(booked(h)[0].source, 'creator');
    /* the booked invite still shows the booking, and still leaks nothing */
    const again = await call('GET', '/api/book/' + tok);
    assert.ok(!JSON.stringify(again.json).includes('di_fake') && !JSON.stringify(again.json).includes('manageToken'));
  });
});

test('whitespace-only invite values count as empty', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p5', '   ', ' @ ');
    const g = await call('GET', '/api/book/' + tok);
    assert.equal(g.json.prefill.needName, true); assert.equal(g.json.prefill.needHandle, true);
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Ed', handle: 'ed_fake' });
    assert.equal(r.status, 200);
  });
});

test('public link: asks for both and books with what was typed', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const pub = 'PUBLICTOKEN'.padEnd(32, 'p');
    const g = await call('GET', '/api/book/' + pub);
    assert.equal(g.status, 200); assert.equal(g.json.prefill, null);
    assert.equal((await call('POST', '/api/book/' + pub + '/confirm', { slotId: 'slt1' })).status, 400);
    const r = await call('POST', '/api/book/' + pub + '/confirm', { slotId: 'slt1', name: 'Fay Fakename', handle: '@fay_fake' });
    assert.equal(r.status, 200);
    assert.equal(booked(h)[0].source, 'public'); assert.equal(booked(h)[0].guest.handleNorm, 'fay_fake');
  });
});

test('hostile typed input is refused or cleaned, and nothing is booked or held', async () => {
  const h = harness();
  await serve(h, async (call) => {
    for (const bad of ['constructor', '__proto__', '@toString', 'HasOwnProperty', 'prototype', 'a/b', '@@@', 'x'.repeat(40), '<script>alert(1)</script>', 'ünï', '..']) {
      const tok = await invite(call, 'h' + Math.random().toString(36).slice(2), 'Gus Fakename', '');
      const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt2', handle: bad });
      assert.equal(r.status, 400, 'handle ' + bad); assert.equal(r.json.code, 'need-handle');
    }
    assert.equal(h.cols.booking_slots.docs[1].booked, 0);
    for (const notString of [{ $ne: '' }, ['a'], 42, null, true]) {
      const tok = await invite(call, 'n' + Math.random().toString(36).slice(2), '', '@ok_handle');
      const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt2', name: notString });
      assert.equal(r.status, 400, JSON.stringify(notString));
    }
    assert.equal(booked(h).length, 0);
    /* a formula and control characters in a name are stripped, the length is capped */
    const tok = await invite(call, 'pz', '', '@ok_handle');
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt2', name: '=HYPERLINK("x")\u202e\u0000  Zed' + 'z'.repeat(300) });
    assert.equal(r.status, 200);
    const n = booked(h)[0].guest.name;
    assert.ok(!/^[=+\-@]/.test(n) && !/[\u0000-\u001f\u202e]/.test(n) && n.length <= 120, n.slice(0, 30));
    assert.ok(n.startsWith('HYPERLINK'));
  });
});

test('a second booking by the same creator is still refused (the unique-booking rule holds)', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = await invite(call, 'p6', '', '');
    assert.equal((await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', name: 'Hal', handle: '@hal_fake' })).status, 200);
    const r = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt2', name: 'Hal', handle: '@hal_fake' });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'already-booked');
    assert.equal(h.cols.booking_slots.docs[1].booked, 0);
  });
});

test('book.html shows a known name as text and asks only for what the server says is missing', () => {
  const page = fs.readFileSync(new URL('../book.html', import.meta.url), 'utf8');
  assert.match(page, /Booking for <strong>/);
  assert.match(page, /pre\.needName === true/);
  assert.match(page, /pre\.needHandle === true/);
  assert.doesNotMatch(page, /<input[^>]*readonly/, 'no read-only input is rendered');
  assert.match(page, /We could not reach Vively/);
});
