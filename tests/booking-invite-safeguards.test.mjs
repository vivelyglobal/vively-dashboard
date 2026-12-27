/* Invite safeguards: expiry, revoke and reissue, the reduced invite page, manage-link on request.
   Fake database, no network, nothing real: every id, name, handle and token below is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const booking = require('../server/booking-routes.js');

const DAY = 86400000;
const match = (d, f) => Object.entries(f).every(([k, v]) => {
  if (k === '$expr') return true;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('$ne' in v) return d[k] !== v.$ne;
    return true;
  }
  return d[k] === v;
});
class Col {
  constructor() { this.docs = []; }
  async findOne(f, o) {
    let r = this.docs.filter((d) => match(d, f));
    if (o && o.sort) { const [k, dir] = Object.entries(o.sort)[0]; r = r.slice().sort((a, b) => (new Date(a[k]) - new Date(b[k])) * dir); }
    return r[0] || null;
  }
  find(f) {
    let r = this.docs.filter((d) => match(d, f || {}));
    const c = { sort(o) { const [k, dir] = Object.entries(o)[0]; r = r.slice().sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : 1) * dir); return c; }, toArray: async () => r };
    return c;
  }
  async insertOne(d) { this.docs.push(d); return { acknowledged: true }; }
  async updateOne(f, u) {
    const d = this.docs.find((x) => match(x, f)); if (!d) return { modifiedCount: 0 };
    Object.assign(d, (u.$set || {})); Object.entries(u.$inc || {}).forEach(([k, v]) => { d[k] = (d[k] || 0) + v; });
    return { modifiedCount: 1 };
  }
  async findOneAndUpdate(f, u) {
    const d = this.docs.find((x) => x._id === f._id && x.status === 'open'); if (!d) return null;
    const n = u.$inc.booked; if (d.booked + n > d.capacity) return null; d.booked += n; return d;
  }
  async deleteOne(f) { this.docs = this.docs.filter((d) => !match(d, f)); }
}

function harness({ accepted = true, wired = true } = {}) {
  const cols = { booking_schedules: new Col(), booking_invites: new Col(), booking_slots: new Col(), campaign_bookings: new Col(), booking_submissions: new Col() };
  const now = Date.now();
  cols.booking_schedules.docs.push({ _id: 'sch1', campaignId: 'cp1', status: 'open', timezone: 'Asia/Seoul', venueName: 'Fake Venue', maxPartySize: 2, deadlineHours: 0 });
  const slotAt = (i, offsetDays) => ({ _id: 'slt' + i, scheduleId: 'sch1', campaignId: 'cp1', date: '2099-01-0' + i, time: '13:00', startsAt: new Date(now + offsetDays * DAY), capacity: 2, booked: 0, status: 'open' });
  cols.booking_slots.docs.push(slotAt(1, 10), slotAt(2, 20));
  const client = { db: () => ({ collection: (n) => cols[n] || (cols[n] = new Col()) }) };
  const app = express(); app.use(express.json());
  booking.mountBookingRoutes(app, {
    getMongoClient: async () => client, MONGODB_DB: 'test', MONGODB_URI: 'fake://', loadWorkspaceDoc: async () => ({ db: {} }),
    requireStaff: (fn) => async (req, res) => { req.session = { email: 'staff@example.test' }; return fn(req, res); },
    ...(wired ? { isBrandAccepted: async () => accepted } : {})
  });
  return { cols, app, now };
}
async function serve(h, fn) {
  const server = await new Promise((r) => { const s = h.app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (method, path, body, hdrs) => fetch(base + path, { method, headers: Object.assign({ 'content-type': 'application/json', origin: base }, hdrs || {}), body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { return await fn(call); } finally { server.close(); }
}
const mk = (call, extra) => call('POST', '/api/booking/invite', Object.assign({ campaignId: 'cp1', participantId: 'p1', creatorId: 'c1', name: 'Alpha Fake', handle: '@alpha_fake' }, extra));

test('new invite: expires at the last slot plus 7 days; with no slots, 45 days', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const a = await mk(call);
    const exp = new Date(a.json.invite.expiresAt).getTime();
    assert.equal(exp, h.cols.booking_slots.docs[1].startsAt.getTime() + 7 * DAY);
  });
  const h2 = harness(); h2.cols.booking_slots.docs.length = 0;
  await serve(h2, async (call) => {
    const a = await mk(call);
    const d = new Date(a.json.invite.expiresAt).getTime() - Date.now();
    assert.ok(Math.abs(d - 45 * DAY) < 60000, 'about 45 days');
  });
});

test('expired invite is refused on GET, confirm and manage-link with the friendly message in EN and KO', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const a = await mk(call); const tok = a.json.invite._id;
    h.cols.booking_invites.docs[0].expiresAt = new Date(Date.now() - 1000);
    for (const [m, p, b] of [['GET', '/api/book/' + tok], ['POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1' }], ['POST', '/api/book/' + tok + '/manage-link', {}]]) {
      const r = await call(m, p, b);
      assert.equal(r.status, 410, p); assert.equal(r.json.code, 'expired');
      assert.equal(r.json.error, 'This link is no longer active. Please contact Vively to get a new one. Email brands@vivelyglobal.com or KakaoTalk https://pf.kakao.com/_YnDxfX?from=qr');
      assert.equal(r.json.errorKo, '예약 링크 기간이 지나 열리지 않아요. 담당자에게 새 링크를 요청해 주세요. 이메일 brands@vivelyglobal.com 또는 카카오톡 https://pf.kakao.com/_YnDxfX?from=qr');
      assert.ok(!/coordinator/i.test(JSON.stringify(r.json)));
    }
    assert.equal(h.cols.campaign_bookings.docs.length, 0, 'nothing booked');
    assert.equal(h.cols.booking_slots.docs[0].booked, 0, 'no seat taken');
  });
});

test('revoked invite is refused on every route, and looks like any unknown link', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = (await mk(call)).json.invite._id;
    assert.equal((await call('GET', '/api/book/' + tok)).status, 200);
    const rv = await call('POST', '/api/booking/invite/revoke', { campaignId: 'cp1', participantId: 'p1' });
    assert.equal(rv.json.revoked, 1);
    for (const [m, p, b] of [['GET', '/api/book/' + tok], ['POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1' }], ['POST', '/api/book/' + tok + '/manage-link', {}]]) {
      const r = await call(m, p, b); assert.equal(r.status, 404, p);
      assert.equal(r.json.code, 'invalid'); assert.equal(r.json.error, 'This link is not valid.');
      assert.equal(r.json.errorKo, '이 링크는 사용할 수 없어요. 담당자에게 확인해 주세요.');
    }
    assert.equal((await call('POST', '/api/booking/invite/revoke', { campaignId: 'cp1' })).status, 400);
  });
});

test('reissue: old link dies, new link works, new expiry; refused without brand accept and leaves the old link alone', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const old = (await mk(call)).json.invite._id;
    const r = await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' });
    assert.equal(r.status, 200); assert.equal(r.json.revoked, 1);
    const fresh = r.json.invite._id;
    assert.notEqual(fresh, old);
    assert.equal(r.json.invite.name, 'Alpha Fake', 'name carried over from the old invite');
    assert.equal((await call('GET', '/api/book/' + old)).status, 404);
    assert.equal((await call('GET', '/api/book/' + fresh)).status, 200);
    assert.ok(new Date(r.json.invite.expiresAt).getTime() > Date.now());
    assert.equal((await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp9', participantId: 'p1' })).status, 404);
  });
  const h2 = harness({ accepted: false });
  h2.cols.booking_invites.docs.push({ _id: 'OLDTOKEN'.padEnd(32, 'x'), campaignId: 'cp1', scheduleId: 'sch1', participantId: 'p1', revokedAt: null, createdAt: new Date(), expiresAt: new Date(Date.now() + DAY) });
  await serve(h2, async (call) => {
    assert.equal((await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' })).status, 403);
    assert.equal(h2.cols.booking_invites.docs[0].revokedAt, null, 'old link untouched');
  });
});

test('asking again for an expired invite (the approval path) retires it and returns a fresh one', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const a = await mk(call);
    h.cols.booking_invites.docs[0].expiresAt = new Date(Date.now() - 1000);
    const b = await mk(call);
    assert.notEqual(b.json.invite._id, a.json.invite._id); assert.equal(b.json.reused, undefined);
    assert.ok(h.cols.booking_invites.docs[0].revokedAt);
    assert.equal((await call('GET', '/api/book/' + b.json.invite._id)).status, 200);
  });
});

test('old invites with no expiresAt: valid while the window plus 7 days lasts, else made-at plus 45 days', async () => {
  const h = harness();
  const legacy = (id, extra) => h.cols.booking_invites.docs.push(Object.assign({ _id: id.padEnd(32, 'x'), campaignId: 'cp1', scheduleId: 'sch1', participantId: id, name: 'Old Fake', handle: '@old', createdAt: new Date(Date.now() - 100 * DAY), revokedAt: null }, extra));
  legacy('keep');                                   /* last slot is 20 days out: still valid, though made 100 days ago */
  await serve(h, async (call) => {
    assert.equal((await call('GET', '/api/book/' + 'keep'.padEnd(32, 'x'))).status, 200);
    h.cols.booking_slots.docs.forEach((s) => { s.startsAt = new Date(Date.now() - 30 * DAY); });   /* window ended 30 days ago */
    assert.equal((await call('GET', '/api/book/' + 'keep'.padEnd(32, 'x'))).status, 410);
    h.cols.booking_slots.docs.length = 0;                                                         /* no window: made-at + 45 days */
    legacy('young', { createdAt: new Date(Date.now() - 10 * DAY) });
    assert.equal((await call('GET', '/api/book/' + 'young'.padEnd(32, 'x'))).status, 200);
    assert.equal((await call('GET', '/api/book/' + 'keep'.padEnd(32, 'x'))).status, 410);
  });
});

test('invite GET returns only first name, venue, slots; no handle, no manageToken, no full name', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = (await mk(call)).json.invite._id;
    const g = await call('GET', '/api/book/' + tok);
    assert.equal(g.status, 200);
    assert.deepEqual(g.json.prefill, { name: 'Alpha', locked: true, needName: false, needHandle: false });
    const raw = JSON.stringify(g.json);
    assert.ok(!raw.includes('@alpha_fake') && !raw.includes('Alpha Fake') && !raw.includes('manageToken'));
    assert.equal(g.json.venueName, 'Fake Venue'); assert.ok(g.json.dates.length === 2);
  });
});

test('creator can still book and manage: token comes with the booking, not the revisit GET; manage-link on request works', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = (await mk(call)).json.invite._id;
    const c = await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', partySize: 1 });
    assert.equal(c.status, 200);
    const mt = c.json.booking.manageToken; assert.ok(mt, 'manage token is in the booking response');
    assert.equal(h.cols.campaign_bookings.docs[0].guest.handle, '@alpha_fake', 'the booking still takes name and handle from the invite');
    const g = await call('GET', '/api/book/' + tok);
    assert.equal(g.json.booking.date, '2099-01-01'); assert.equal(g.json.booking.manageToken, undefined);
    assert.ok(!JSON.stringify(g.json).includes(mt));
    const ml = await call('POST', '/api/book/' + tok + '/manage-link', {});
    assert.equal(ml.json.manageToken, mt);
    assert.equal((await call('GET', '/api/book/manage/' + mt)).status, 200, 'the manage page still opens');
    assert.equal((await call('POST', '/api/book/' + 'nope'.padEnd(32, 'x') + '/manage-link', {})).status, 404);
  });
  const h2 = harness();
  await serve(h2, async (call) => {
    const tok = (await mk(call)).json.invite._id;
    assert.equal((await call('POST', '/api/book/' + tok + '/manage-link', {})).status, 404, 'no booking yet, no token');
  });
});

/* ---- review fixes (288) ---- */

test('F2: staff create, revoke and reissue refuse a cross-site or non-JSON request, and accept a same-origin one', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const body = { campaignId: 'cp1', participantId: 'p1', creatorId: 'c1', name: 'Alpha Fake', handle: '@alpha_fake' };
    for (const path of ['/api/booking/invite', '/api/booking/invite/revoke', '/api/booking/invite/reissue']) {
      assert.equal((await call('POST', path, body, { origin: 'https://evil.example.test' })).status, 403, path + ' cross-origin');
    }
    assert.equal(h.cols.booking_invites.docs.length, 0, 'nothing created by the refused calls');
    assert.equal((await call('POST', '/api/booking/invite', body)).status, 200, 'same-origin works');
  });
});

test('F3: with no brand-accept check wired, invite creation and reissue refuse (fail closed)', async () => {
  const h = harness({ wired: false });
  await serve(h, async (call) => {
    assert.equal((await mk(call)).status, 503);
    assert.equal((await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' })).status, 503);
    assert.equal(h.cols.booking_invites.docs.length, 0);
  });
});

test('F5: a failed reissue never leaves the creator without a link (new link first, old one retired after)', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const old = (await mk(call)).json.invite._id;
    const ins = h.cols.booking_invites.insertOne.bind(h.cols.booking_invites);
    h.cols.booking_invites.insertOne = async () => { throw new Error('db down'); };
    assert.equal((await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' })).status, 502);
    assert.equal((await call('GET', '/api/book/' + old)).status, 200, 'old link still works');
    h.cols.booking_invites.insertOne = ins;
    const r = await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' });
    assert.equal(r.json.revoked, 1);
    assert.equal((await call('GET', '/api/book/' + old)).status, 404);
    assert.equal((await call('GET', '/api/book/' + r.json.invite._id)).status, 200);
  });
});

test('F4: a spoofed first x-forwarded-for entry does not buy a fresh rate-limit bucket', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = 'z'.repeat(32); let last = 0;
    for (let i = 0; i < 45; i++) last = (await call('POST', '/api/book/' + tok + '/manage-link', {}, { 'x-forwarded-for': 'spoof' + i + ', 203.0.113.7' })).status;
    assert.equal(last, 429);
  });
});

test('F1: reissue with rotateManage replaces the manage link; without it the manage link is kept', async () => {
  const h = harness();
  await serve(h, async (call) => {
    const tok = (await mk(call)).json.invite._id;
    const mt = (await call('POST', '/api/book/' + tok + '/confirm', { slotId: 'slt1', partySize: 1 })).json.booking.manageToken;
    const a = await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1' });
    assert.equal(a.json.manageRotated, 0); assert.equal((await call('GET', '/api/book/manage/' + mt)).status, 200);
    const b = await call('POST', '/api/booking/invite/reissue', { campaignId: 'cp1', participantId: 'p1', rotateManage: true });
    assert.equal(b.json.manageRotated, 1);
    assert.equal((await call('GET', '/api/book/manage/' + mt)).status, 404, 'old manage link is dead');
    const ml = await call('POST', '/api/book/' + b.json.invite._id + '/manage-link', {});
    assert.equal((await call('GET', '/api/book/manage/' + ml.json.manageToken)).status, 200, 'creator gets a working new one');
  });
});

test('copy: the contact strings live in one place; creator-facing text has no "coordinator"; page shows Korean button and hint', async () => {
  const fs = await import('node:fs');
  const routes = fs.readFileSync(new URL('../server/booking-routes.js', import.meta.url), 'utf8');
  const page = fs.readFileSync(new URL('../book.html', import.meta.url), 'utf8');
  assert.equal(routes.split('brands@vivelyglobal.com').length - 1, 1, 'email written once');
  assert.equal(routes.split('https://pf.kakao.com/_YnDxfX?from=qr').length - 1, 1, 'kakao link written once');
  assert.ok(!/coordinator/i.test(page) && !/coordinator/i.test(routes.replace(/\/\*[\s\S]*?\*\//g, '')), 'no "coordinator" in creator-facing text');
  assert.ok(page.includes('예약 관리하기') && page.includes('예약을 확인하거나 게시물 링크를 보내려면 아래 버튼을 눌러 주세요.'));
  assert.ok(page.includes('To check your booking or send your post link after the visit, press the button below.'));
  assert.match(page, /const KO = \/\^ko\/i\.test\(navigator\.language/);
  /* the only outside email/address allowed in these two files are the two founder-given strings, and nowhere in the page */
  const allow = (t) => t.split('brands@vivelyglobal.com').join('').split('https://pf.kakao.com/_YnDxfX?from=qr').join('');
  assert.doesNotMatch(allow(page), /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/(?!www\.w3\.org|www\.instagram\.com)[a-z0-9.-]+\.(com|kr|app|io|net|co)/i, 'book.html has no outside email or address');
  assert.doesNotMatch(allow(routes), /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'booking-routes.js has no other email');
  /* negative: a different contact is still caught */
  assert.match(allow('x other@vivelyglobal.com y https://pf.kakao.com/_Other'), /@[a-z]+\.com/);
  assert.match(allow('https://pf.kakao.com/_Other'), /https?:\/\//);
});
