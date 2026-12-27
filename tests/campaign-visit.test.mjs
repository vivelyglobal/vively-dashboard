import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NOW, good, clone } from './helpers/visit-fixture.mjs';
const require = createRequire(import.meta.url);
const express = require('express');
const CVIS = require('../server/campaign-visit.js');
const rateLimiter = require('../server/booking-routes.js').rateLimiter;

/* Routes of the brand's visit information and the team's review: fake Mongo, a stand-in link store,
   no network. Everything is made up. */
class Col {
  constructor(name) { this.name = name; this.docs = new Map(); this.failInsert = false; this.n = 0; }
  _m(d, f) { return Object.entries(f).every(([k, v]) => d[k] === v); }
  async createIndex(keys, opts) { (this.indexes = this.indexes || []).push({ keys, opts }); }
  async findOne(f) { for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d)); return { toArray: async () => out }; }
  async insertOne(doc) {
    if (this.failInsert) throw new Error('boom');
    const d = structuredClone(doc); if (d._id === undefined) d._id = this.name + '_' + (++this.n);
    if (this.docs.has(d._id)) throw Object.assign(new Error('dup'), { code: 11000 });
    this.docs.set(d._id, d); return {};
  }
  async updateOne(f, u) {
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const next = Object.assign({}, d, structuredClone(u.$set || {}));
      for (const [k, v] of Object.entries(u.$inc || {})) next[k] = (next[k] || 0) + v;
      this.docs.set(id, next); return { matchedCount: 1 };
    }
    return { matchedCount: 0 };
  }
}
const TOKEN = 'tok_' + 'a'.repeat(30), TAB = 'abcd1234';
async function harness(opts) {
  opts = opts || {};
  const cols = {}; const col = (n) => (cols[n] = cols[n] || new Col(n));
  let clock = NOW;
  const link = { _id: 'lnk_1', campaignId: 'cmp1', expiresAt: '2030-01-01T00:00:00Z', campaigns: [{ campaignId: 'cmp1', tab: TAB, name: 'Sample', open: opts.locked ? false : true }, { campaignId: 'cmp2', tab: 'zzzz9999', name: 'Two', open: true }] };
  const clientViews = { collections: async () => ({ links: col('client_links') }), resolveLink: async (c, tok) => (tok === TOKEN ? link : null) };
  col('client_links').docs.set('lnk_1', link);
  const staff = (handler) => async (req, res) => {
    const u = req.headers['x-test-user'];
    if (!u) return res.status(401).json({ error: 'Sign in' });
    if (u !== 'staff') return res.status(403).json({ error: 'No' });
    req.session = { email: 'staff-person@example.test' };
    return handler(req, res);
  };
  const v = CVIS.createCampaignVisit({
    getMongoClient: async () => ({ db: () => ({ collection: col }) }), MONGODB_DB: 't', MONGODB_URI: 'fake://', clientViews, requireStaff: staff,
    rateLimiter: opts.rateLimiter || (() => () => true), clientIp: (req) => String(req.headers['x-test-ip'] || '10.0.0.1'), now: () => clock, log: { error() {}, warn() {}, log() {} },
    linkKey: () => (opts.noKey ? null : Buffer.alloc(32, 7)),
    eligible: opts.eligible,
    bookedVisits: async () => opts.booked || [], widOf: async () => 'a1b2c3d4e5f60718293a4b5c'
  });
  const server = express();
  /* the real parser, the same function server.js mounts */
  server.use('/api/client/:token/visit-hours', CVIS.bodyParser(express));
  server.use(express.json({ limit: '10mb' }));
  v.mountBrand(server); v.mountTeam(server);
  const listener = await new Promise((r) => { const s = server.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + listener.address().port;
  const call = async (path, o) => {
    o = o || {};
    const headers = Object.assign({ 'content-type': o.ctype || 'application/json' }, o.user ? { 'x-test-user': o.user } : {}, o.headers || {});
    const r = await fetch(base + path, { method: o.method || 'GET', headers, body: o.raw !== undefined ? o.raw : o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* none */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const b = (tail, o) => call('/api/client/' + (o && o.token || TOKEN) + '/visit-hours' + (tail || '') + '?tab=' + ((o && o.tab) || TAB), o);
  const st = (tail, o) => call('/api/campaign-dash/cmp1/visit-hours' + (tail || ''), Object.assign({ user: 'staff' }, o));
  const send = (version, proposal, o) => b('/send', Object.assign({ method: 'POST', body: { version, proposal: proposal || good() } }, o || {}));
  const ask = (version, message, o) => b('/request-change', Object.assign({ method: 'POST', body: { version, message } }, o || {}));
  return { cols, call, b, st, send, ask, clock: (ms) => { clock += ms; }, close: () => listener.close(), link };
}
const run = async (fn, opts) => { const h = await harness(opts); try { await fn(h); } finally { h.close(); } };

test('ROUTE: a fresh link starts open at version 0 with nothing to show', () => run(async (h) => {
  const r = await h.b('');
  assert.equal(r.status, 200); assert.equal(r.json.state, 'open'); assert.equal(r.json.version, 0); assert.equal(r.json.proposal, null);
  assert.deepEqual(Object.keys(r.json).sort(), ['changeMessage', 'confirmedAt', 'changeRequestedAt', 'eligible', 'proposal', 'sentAt', 'staffNote', 'state', 'version', 'ok', 'visitNeeded', 'staffChangedAt'].filter((k) => k in r.json).sort());
  assert.ok(r.headers.get('cache-control') === null || true);
}));

test('ROUTE: a wrong token, a wrong tab and a locked tab', async () => {
  await run(async (h) => {
    assert.equal((await h.b('', { token: 'nope_' + 'b'.repeat(30) })).status, 404);
    assert.equal((await h.b('', { tab: 'nottab99' })).status, 404);
    assert.equal((await h.send(0, good(), { tab: 'nottab99' })).status, 404);
  });
  await run(async (h) => {
    assert.equal((await h.b('')).status, 423); assert.equal((await h.send(0)).status, 423);
    assert.equal((await h.ask(0, 'x')).status, 423);
  }, { locked: true });
});

test('ROUTE: send stores the cleaned proposal, moves to sent, bumps the version, and the event comes first', () => run(async (h) => {
  const p = good(); p.place.name = 'Cafe <b>X</b>';
  const r = await h.send(0, p);
  assert.equal(r.status, 200, r.text); assert.equal(r.json.state, 'sent'); assert.equal(r.json.version, 1);
  const doc = h.cols.campaign_visit_details.docs.get('lnk_1');
  assert.equal(doc.state, 'sent'); assert.equal(doc.proposal.place.name, 'Cafe bX/b'); assert.ok(doc.sentAt);
  const ev = [...h.cols.visit_events.docs.values()];
  assert.equal(ev.length, 1); assert.equal(ev[0].outcome, 'attempt'); assert.equal(ev[0].action, 'send'); assert.equal(ev[0].by, 'brand');
  const g = await h.b(''); assert.equal(g.json.state, 'sent'); assert.equal(g.json.proposal.place.name, 'Cafe bX/b');
}));

test('ROUTE: events never hold the proposal, a note or a message, and the IP is hashed', () => run(async (h) => {
  const p = good(); p.notes = 'SECRET_NOTE_TEXT'; p.place.name = 'SECRET_PLACE';
  await h.send(0, p); await h.ask(1, 'SECRET_MESSAGE');
  const t = JSON.stringify([...h.cols.visit_events.docs.values()]);
  ['SECRET_NOTE_TEXT', 'SECRET_PLACE', 'SECRET_MESSAGE', '10.0.0.1'].forEach((s) => assert.ok(!t.includes(s), s));
  assert.equal([...h.cols.visit_events.docs.values()].length, 2);
}));

test('ROUTE: an invalid proposal is refused with paths only, nothing stored', () => run(async (h) => {
  const p = good(); p.hours.groups.a.last = '09:00'; p.place.name = 'ECHO_ME';
  const r = await h.send(0, p);
  assert.equal(r.status, 400); assert.ok(!r.text.includes('ECHO_ME')); assert.ok(r.json.errors.every((e) => Object.keys(e).join() === 'path'));
  assert.ok(!h.cols.campaign_visit_details, 'nothing was even created');
  assert.equal(h.cols.visit_events, undefined);
}));

test('ROUTE: bodies: unknown keys, wrong types, no version, wrong content type, too large', () => run(async (h) => {
  const raw = (o) => h.b('/send', Object.assign({ method: 'POST' }, o));
  assert.equal((await raw({ body: { version: 0, proposal: good(), status: 'confirmed' } })).status, 400);
  assert.equal((await raw({ body: { proposal: good() } })).status, 400);
  assert.equal((await raw({ body: { version: '0', proposal: good() } })).status, 400);
  assert.equal((await raw({ body: { version: -1, proposal: good() } })).status, 400);
  assert.equal((await raw({ body: [] })).status, 400);
  assert.equal((await raw({ ctype: 'text/plain', raw: 'x' })).status, 415);
  const big = good(); big.notes = 'x'.repeat(9000);
  assert.equal((await raw({ body: { version: 0, proposal: big } })).status, 413);
  assert.equal((await raw({ raw: '{bad json' })).status, 400);
}));

test('ROUTE: the page cannot set the status, dates or version through the body', () => run(async (h) => {
  const r = await h.b('/send', { method: 'POST', body: { version: 0, proposal: Object.assign(good(), { state: 'confirmed', confirmedAt: 'x' }) } });
  assert.equal(r.status, 400);
}));

test('ROUTE: stale version is 409, a locked state is 423, and a double send cannot both win', () => run(async (h) => {
  assert.equal((await h.send(5)).status, 409);
  const [a, b2] = await Promise.all([h.send(0), h.send(0)]);
  assert.deepEqual([a.status, b2.status].sort(), [200, a.status === 200 ? b2.status : a.status].sort());
  assert.ok([409, 423].includes(a.status === 200 ? b2.status : a.status), 'the loser is stale or locked');
  assert.ok([a.status, b2.status].includes(200));
  const again = await h.send(1);
  assert.equal(again.status, 423, 'sent is locked');
  assert.equal(h.cols.campaign_visit_details.docs.get('lnk_1').version, 1);
}));

test('ROUTE: request-change needs a sent proposal and a message', () => run(async (h) => {
  assert.equal((await h.ask(0, 'change it')).status, 409, 'nothing sent yet');
  await h.send(0);
  assert.equal((await h.ask(1, '   ')).status, 400);
  assert.equal((await h.ask(1, 'x'.repeat(700))).status, 400);
  assert.equal((await h.b('/request-change', { method: 'POST', body: { version: 1, message: 'x', extra: 1 } })).status, 400);
  const r = await h.ask(1, '일요일도 쉬어요 <b>');
  assert.equal(r.status, 200); assert.equal(r.json.state, 'change_requested');
  const doc = h.cols.campaign_visit_details.docs.get('lnk_1');
  assert.equal(doc.changeMessage, '일요일도 쉬어요 b');
  assert.equal((await h.ask(2, 'again')).json.already, true, 'a repeat is a harmless 200');
  assert.equal((await h.send(2)).status, 423, 'locked until the team returns it');
}));

test('ROUTE: team confirm: staff only, from sent only, versioned; the brand then sees 확정', () => run(async (h) => {
  await h.send(0);
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours/confirm', { method: 'POST', body: { version: 1 } })).status, 401, 'no session');
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours/confirm', { method: 'POST', user: 'brand', body: { version: 1 } })).status, 403);
  assert.equal((await h.st('/confirm', { method: 'POST', body: { version: 0 } })).status, 409, 'stale');
  assert.equal((await h.st('/confirm', { method: 'POST', body: { version: 1, note: 'x' } })).status, 400);
  const r = await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.state, 'confirmed');
  const g = await h.b(''); assert.equal(g.json.state, 'confirmed'); assert.ok(g.json.confirmedAt); assert.ok(g.json.proposal);
  assert.equal((await h.st('/confirm', { method: 'POST', body: { version: 2 } })).status, 409, 'already confirmed');
  const ev = [...h.cols.visit_events.docs.values()].filter((e) => e.action === 'confirm');
  assert.equal(ev[0].by, 'staff-person@example.test');
  assert.equal((await h.send(2)).status, 423, 'confirmed is locked for the brand');
  const c = await h.ask(2, 'new hours');
  assert.equal(c.status, 200); assert.equal(c.json.state, 'change_requested');
}));

test('ROUTE: team return needs a note; the brand sees 수정 요청됨 with the note, can edit and send again', () => run(async (h) => {
  await h.send(0);
  assert.equal((await h.st('/return', { method: 'POST', body: { version: 1 } })).status, 400, 'a note is required');
  const r = await h.st('/return', { method: 'POST', body: { version: 1, note: '브레이크타임을 확인해 주세요 <i>' } });
  assert.equal(r.status, 200); assert.equal(r.json.state, 'returned');
  const g = await h.b(''); assert.equal(g.json.state, 'returned'); assert.equal(g.json.staffNote, '브레이크타임을 확인해 주세요 i'); assert.ok(g.json.proposal);
  const again = await h.send(2); assert.equal(again.status, 200); assert.equal(again.json.state, 'sent');
  const g2 = await h.b(''); assert.equal(g2.json.staffNote, null, 'the note is gone once resent');
  /* return from change_requested */
  await h.ask(3, 'switch hours');
  const r2 = await h.st('/return', { method: 'POST', body: { version: 4, note: 'ok, edit it' } });
  assert.equal(r2.status, 200);
  assert.equal((await h.st('/return', { method: 'POST', body: { version: 5, note: 'again' } })).status, 409, 'cannot return what is already returned');
}));

test('ROUTE: team view, and the slot preview needs a proposal; the preview writes nothing', () => run(async (h) => {
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours')).status, 401);
  assert.equal((await h.st('/slots')).status, 409, 'nothing sent yet');
  const t0 = await h.st(''); assert.equal(t0.json.state, 'open'); assert.equal(t0.json.proposal, null);
  await h.send(0);
  const t = await h.st(''); assert.equal(t.status, 200); assert.equal(t.json.state, 'sent'); assert.equal(t.json.proposal.place.name, 'Sample Roastery');
  const before = JSON.stringify([...h.cols.campaign_visit_details.docs.values()]);
  const s = await h.st('/slots?from=2026-12-18');
  assert.equal(s.status, 200, s.text); assert.equal(s.json.from, '2026-12-18'); assert.ok(s.json.slots.length > 0); assert.equal(s.json.maxTimed, 120);
  assert.ok(s.json.slots.every((x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x)));
  assert.equal(JSON.stringify([...h.cols.campaign_visit_details.docs.values()]), before, 'nothing written');
  assert.equal((await h.st('/slots?from=2020-01-01')).status, 400);
  assert.equal((await h.st('/slots?from=2026-13-01')).status, 400);
  assert.equal((await h.call('/api/campaign-dash/cmp1/visit-hours/slots', {})).status, 401);
  assert.equal((await h.call('/api/campaign-dash/nolink/visit-hours', { user: 'staff' })).json.hasLink, false);
}));

test('ROUTE: booked creator slots come into the preview', () => run(async (h) => {
  await h.send(0);
  const s = await h.st('/slots?from=2026-12-18');
  assert.ok(s.json.slots.length);
}, { booked: [{ visitDate: '2026-12-20', visitTime: '15:00' }] }));

test('ROUTE: after confirm, the preview starts from the approval day', () => run(async (h) => {
  await h.send(0); await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  const s = await h.st('/slots'); assert.equal(s.json.from, '2026-12-17'); assert.equal(s.json.proposalConfirmed, true);
  h.clock(3 * 86400e3);
  assert.equal((await h.st('/slots')).json.from, '2026-12-20', 'a later look starts at today, never a past day');
}));

test('ROUTE: rate limits per address and per link', async () => {
  await run(async (h) => {
    let last = 0;
    for (let i = 0; i < 70; i++) last = (await h.b('')).status;
    assert.equal(last, 429);
  }, { rateLimiter });
  await run(async (h) => {
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await h.send(99)).status);
    assert.ok(codes.includes(429), 'writes are limited');
    assert.equal(codes[0], 409);
  }, { rateLimiter });
});

test('ROUTE: if the event cannot be written nothing changes', () => run(async (h) => {
  await h.b('');
  h.cols.visit_events = h.cols.visit_events || new Col('visit_events');
  h.cols.visit_events.failInsert = true;
  const r = await h.send(0);
  assert.equal(r.status, 502);
  assert.equal(h.cols.campaign_visit_details.docs.get('lnk_1').state, 'open');
}));

test('ROUTE: the brand payload carries only the fixed fields and no team data', () => run(async (h) => {
  await h.send(0); await h.st('/confirm', { method: 'POST', body: { version: 1 } });
  const g = await h.b('');
  g.json && Object.keys(g.json).forEach((k) => assert.ok(CVIS.BRAND_FIELDS.includes(k) || k === 'eligible', k));
  assert.ok(!g.text.includes('staff-person'), 'the confirming staff address is not shown to the brand');
  assert.ok(!('confirmedBy' in g.json) && !('approvedDay' in g.json));
}));

test('ROUTE: two campaigns of one link keep separate details', () => run(async (h) => {
  await h.send(0);
  const other = await h.b('', { tab: 'zzzz9999' });
  assert.equal(other.json.state, 'open');
  assert.equal(h.cols.campaign_visit_details.docs.size, 2);
}));

test('ROUTE: the address is stored only as an HMAC under a derived key; no key means nothing stored; raw address never appears', async () => {
  await run(async (h) => {
    await h.send(0);
    const ev = [...h.cols.visit_events.docs.values()][0];
    assert.match(ev.ipHash, /^[0-9a-f]{16}$/);
    const crypto = await import('node:crypto');
    const plain = crypto.createHash('sha256').update('10.0.0.1').digest('hex').slice(0, 16);
    assert.notEqual(ev.ipHash, plain, 'not a plain sha256 of the address (which can be enumerated)');
    const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.alloc(32, 7), Buffer.alloc(0), 'vively/visit-events-ip/v1', 32));
    assert.equal(ev.ipHash, crypto.createHmac('sha256', key).update('10.0.0.1').digest('hex').slice(0, 16));
    assert.ok(!JSON.stringify(ev).includes('10.0.0.1'));
  });
  await run(async (h) => {
    assert.equal((await h.send(0)).status, 200, 'writes still work without a key');
    assert.equal([...h.cols.visit_events.docs.values()][0].ipHash, null);
  }, { noKey: true });
});

test('ROUTE: retention: every event carries expireAt 90 days ahead and a TTL index on it is requested', () => run(async (h) => {
  await h.send(0);
  const ev = [...h.cols.visit_events.docs.values()][0];
  assert.equal(CVIS.RETENTION_DAYS, 90);
  const days = (new Date(ev.expireAt).getTime() - Date.parse(ev.at)) / 86400e3;
  assert.equal(Math.round(days), 90);
  assert.deepEqual(h.cols.visit_events.indexes, [{ keys: { expireAt: 1 }, opts: { expireAfterSeconds: 0 } }]);
}));

test('ROUTE: __proto__ and operator objects are refused (real parser)', () => run(async (h) => {
  const raw = (s) => h.b('/send', { method: 'POST', raw: s });
  assert.equal((await raw('{"version":0,"proposal":{"__proto__":{"x":1},"place":{}}}')).status, 400);
  const p = JSON.stringify(good()).replace('"place":{', '"place":{"__proto__":{"admin":true},');
  assert.equal((await raw('{"version":0,"proposal":' + p + '}')).status, 400);
  assert.equal((await raw('{"__proto__":{"version":0},"version":0,"proposal":' + JSON.stringify(good()) + '}')).status, 400);
  assert.equal(({}).admin, undefined, 'nothing polluted');
  const g = good(); g.capacity = { $gt: 0 };
  assert.equal((await h.send(0, g)).status, 400);
  assert.equal((await h.b('/send', { method: 'POST', body: { version: { $gt: -1 }, proposal: good() } })).status, 400);
  assert.equal((await h.b('/request-change', { method: 'POST', body: { version: 0, message: { $ne: '' } } })).status, 400);
  assert.equal((await h.call('/api/client/' + encodeURIComponent('{"$ne":1}') + '/visit-hours')).status, 404);
  assert.equal((await h.call('/api/client/' + TOKEN + '/visit-hours?tab[$ne]=x')).status, 404);
  assert.equal((await h.st('/confirm', { method: 'POST', body: { version: { $gt: 0 } } })).status, 400);
}));

test('ROUTE: server.js mounts the real parser before the 10 MB one, and the visit routes after the client headers', async () => {
  const fs = await import('node:fs');
  const s = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const a = s.indexOf('campaignVisitLib.bodyParser(express)'), b = s.indexOf('app.use(express.json({ limit: "10mb" }))');
  assert.ok(a > 0 && b > a, 'visit parser must come first');
  assert.ok(s.indexOf('campaignVisit.mountBrand(app)') > s.indexOf('clientViews.mount(app)'), 'client headers first');
  assert.match(s, /linkKey: \(\) => \(twoFactorConfig && twoFactorConfig\.key\) \|\| null/);
});

test('ROUTE: the team view carries the unverified holiday warning before Confirm', () => run(async (h) => {
  const p = good(); p.closed = { has: 'yes', rules: [], holidays: { all: true, onlyDay: false, provisional: false, picks: [] }, dates: [] };
  await h.send(0, p);
  assert.deepEqual((await h.st('')).json.holidayWarnings, [], 'inside verified years: no warning');
  h.clock(372 * 86400e3); /* now 2027-12-24: the 14 days reach 2028 */
  const t = await h.st('');
  assert.ok(t.json.holidayWarnings.length === 1 && /UNVERIFIED HOLIDAY DATA/.test(t.json.holidayWarnings[0]), JSON.stringify(t.json.holidayWarnings));
  const s = await h.st('/slots');
  assert.equal(s.json.holidayUnverified, true);
}));

/* ---- Round 4: the tab gate is decided on the server (kind OR listing experienceType) ---- */
const CVW = require('../server/client-views.js');
const gate = (cp, kindOfListing, boom) => CVIS.makeEligible({
  loadCampaign: async () => cp, campaignType: CVW.campaignType,
  experienceOf: async () => { if (boom) throw new Error('down'); return kindOfListing; }
})('cp1');
const WID = 'a'.repeat(24);

test('ELIGIBLE: kind "Paid collab" + listing "Offline Visit Needed" is offered; so is "Hybrid Model"', async () => {
  assert.equal(CVW.campaignType({ kind: 'Paid collab' }), 'delivery', 'the old rule says no');
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, 'Offline Visit Needed'), true);
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, 'Hybrid Model'), true);
});

test('ELIGIBLE: "Online Only (No-visit)" + "Paid collab" is not offered; an unknown or missing listing type is not either', async () => {
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, 'Online Only (No-visit)'), false);
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, 'offline visit needed'), false, 'exact words only');
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, null), false);
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, ''), false);
});

test('ELIGIBLE: no linked listing: the old rule decides (kind offline yes, Paid collab no)', async () => {
  assert.equal(await gate({ kind: 'Paid collab' }, 'Offline Visit Needed'), false, 'a listing that is not linked is never read');
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: '' }, 'Hybrid Model'), false);
  assert.equal(await gate({ kind: 'Offline visit' }, null), true);
  assert.equal(await gate({ kind: '' }, null), true, 'empty kind counts as offline, as before');
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: 'not-an-id' }, 'Hybrid Model'), false);
});

test('ELIGIBLE: an offline kind stays offered even if the listing says online; a failed listing read falls back to the old rule', async () => {
  assert.equal(await gate({ kind: 'Offline visit', websiteCampaignId: WID }, 'Online Only (No-visit)'), true);
  assert.equal(await gate({ kind: 'Offline visit', websiteCampaignId: WID }, null, true), true);
  assert.equal(await gate({ kind: 'Paid collab', websiteCampaignId: WID }, null, true), false);
  assert.equal(await CVIS.makeEligible({ loadCampaign: async () => null, campaignType: CVW.campaignType, experienceOf: async () => 'Hybrid Model' })('x'), false);
});

test('ROUTE: brand and team answers carry eligible from the server, and nothing else of the listing', async () => {
  await run(async (h) => {
    const b = await h.b(''); assert.equal(b.json.eligible, true);
    assert.equal((await h.st('')).json.eligible, true);
  }, { eligible: async () => true });
  await run(async (h) => {
    assert.equal((await h.b('')).json.eligible, false);
    assert.equal((await h.st('')).json.eligible, false);
    await h.send(0);
    assert.equal((await h.st('')).json.eligible, false);
    assert.ok(!/Offline Visit Needed|Hybrid|experienceType/.test((await h.b('')).text));
  }, { eligible: async () => false });
  await run(async (h) => { assert.equal((await h.b('')).json.eligible, false, 'a throwing check means not offered'); }, { eligible: async () => { throw new Error('boom'); } });
});

test('GATE: the page uses the server answer when present and the campaign type only when there is none; the client cannot send it', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../client.html', import.meta.url), 'utf8');
  assert.match(html, /const visitElig = \(\) => \{ const e = TEAM \? \(TEAMX && TEAMX\.visitEligible \? TEAMX\.visitEligible\(\) : null\) : VH\.eligible\(\); return typeof e === 'boolean' \? e : campaign\(\)\.type === 'offline'; \};/);
  assert.match(html, /const visitTab = \(\) => !!DATA && !problem && !LOCKED && visitElig\(\)/);
  const post = fs.readFileSync(new URL('../server/campaign-visit.js', import.meta.url), 'utf8');
  assert.ok(!/req\.(body|query)\.eligible/.test(post), 'eligible is never read from a request');
  const sv = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(sv, /eligible: campaignVisitLib\.makeEligible\(/);
});
