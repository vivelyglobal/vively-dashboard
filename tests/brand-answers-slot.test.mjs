import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, sentList, setSlot, CAMP, SLOT1, SLOT2, SLOT3, json } from './helpers/selection-harness.mjs';

/* The brand answers a visit time the team set or changed (research/pm-next/247).
   One state on the slot (scheduleMeta[key].state): awaiting_brand -> brand_accepted | brand_requested(proposed) -> agreed | awaiting_brand.
   Fake Mongo, no network. Every handle, id and time is made up. The test clock is 2026-12-09, so 2027-01 times are in the window. */

const ans = (s, over) => s.h.put(s.token, '/slot-answer', Object.assign({ key: s.a }, over));
const summary = async (h) => (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
const row = async (h, handle) => (await summary(h)).decisions.find((d) => d.handle === handle);
const events = (h, action) => [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === action);
async function ready(h) {
  const s = await sentList(h);
  s.h = h;
  s.ver = async () => (await s.brandGet()).version;
  s.mine = async () => (await s.brandGet()).applicants.find((x) => x.key === s.a);
  return s;
}

test('STAFF CHANGE: a time the team sets (or changes) waits for the brand; the brand page, the summary and the Team row all say so', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    assert.equal((await setSlot(h, s.handle, SLOT1, 'agreed by chat')).status, 200);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
    const g = await s.mine();
    assert.equal(g.slot, SLOT1); assert.equal(g.slotBy, 'staff'); assert.equal(g.slotState, 'awaiting_brand');
    assert.ok(!json(g).includes('staff-person') && !json(g).includes('agreed by chat'), 'no staff address or note on the brand page');
    const d = await row(h, s.handle);
    assert.equal(d.slotState, 'awaiting_brand'); assert.equal(d.slotProposed, '');
    const team = (await h.st('/api/campaign-dash/' + CAMP + '/applicants')).json.rows.find((r) => r.handle === s.handle);
    assert.equal(team.slotState, 'awaiting_brand');
    /* a second change is a new question to the brand */
    assert.equal((await setSlot(h, s.handle, SLOT2, 'moved', { expect: SLOT1 })).status, 200);
    assert.equal((await s.mine()).slot, SLOT2);
    assert.equal((await s.mine()).slotState, 'awaiting_brand');
    /* saving the same time again changes nothing about who set it or what was answered */
    const at = s.sel().scheduleMeta[s.a].at;
    assert.equal((await setSlot(h, s.handle, SLOT2, 'note only', { expect: SLOT2 })).status, 200);
    assert.equal(s.sel().scheduleMeta[s.a].at, at);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
    /* clearing the time removes the state with it */
    assert.equal((await setSlot(h, s.handle, '', 'cancelled')).status, 200);
    assert.equal(s.sel().scheduleMeta[s.a], undefined);
  } finally { h.close(); }
});

test('ACCEPT: the slot becomes accepted by the brand with a time stamp; the team views show it; the audit keeps before and after', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    const r = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.slotState, 'brand_accepted'); assert.match(r.json.slotAnsweredAt, /^\d{4}-\d{2}-\d{2}T/);
    const g = await s.mine();
    assert.equal(g.slot, SLOT1, 'the time is unchanged'); assert.equal(g.slotState, 'brand_accepted'); assert.equal(g.slotAnsweredAt, r.json.slotAnsweredAt);
    const d = await row(h, s.handle);
    assert.equal(d.slotState, 'brand_accepted'); assert.equal(d.slotAnsweredAt, r.json.slotAnsweredAt); assert.equal(d.slotBy, 'staff');
    const cal = (await h.st('/api/campaign-dash/visits/brand-set')).json.items.find((x) => x.handle === s.handle);
    assert.equal(cal.slotState, 'brand_accepted'); assert.equal(cal.slot, SLOT1);
    const ev = events(h, 'slot_answer');
    assert.deepEqual(ev.map((e) => [e.outcome, e.by, e.decision, e.fromState, e.toState, e.from, e.slot]), [['attempt', 'brand', 'accept', 'awaiting_brand', 'brand_accepted', SLOT1, SLOT1]]);
    /* a repeat has nothing left to accept: refused and reloads */
    const again = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 });
    assert.equal(again.status, 409);
  } finally { h.close(); }
});

test('ACCEPT guards: a time the page did not see, a brand-set time, a passed visit, an unaccepted creator and bad bodies are refused and change nothing', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    /* nothing set yet */
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 })).status, 409);
    await setSlot(h, s.handle, SLOT1, 'x');
    /* the page showed an older time: the team moved it meanwhile */
    const stalePage = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT2 });
    assert.equal(stalePage.status, 409); assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
    /* stale version */
    assert.equal((await ans(s, { version: 0, decision: 'accept', seen: SLOT1 })).status, 409);
    /* not an accepted creator */
    assert.equal((await ans(s, { key: s.b, version: await s.ver(), decision: 'accept', seen: SLOT1 })).status, 400);
    /* shape */
    const v = await s.ver();
    for (const body of [
      { version: v, decision: 'accept' }, { version: v, decision: 'accept', seen: SLOT1, slot: SLOT2 }, { version: v, decision: 'accept', seen: '2027-02-30T10:00' },
      { version: v, decision: 'maybe', seen: SLOT1 }, { version: v, decision: 'accept', seen: SLOT1, campaignId: 'x' }, { decision: 'accept', seen: SLOT1 },
      { version: v, key: 'short', decision: 'accept', seen: SLOT1 }, { version: v, decision: 'request', seen: SLOT1 }, { version: v, decision: 'request' }
    ]) assert.equal((await ans(s, body)).status, 400, json(body));
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand', 'nothing changed');
    assert.equal((await h.call('/api/client/' + s.token + '/selection/slot-answer', { method: 'POST', raw: 'x', ctype: 'text/plain' })).status, 415);
    assert.equal((await h.call('/api/client/' + 'a'.repeat(43) + '/selection/slot-answer', { method: 'POST', body: { key: s.a, version: v, decision: 'accept', seen: SLOT1 } })).status, 404);
    /* a brand-set time has nothing to answer */
    await h.put(s.token, '/schedule', { version: v, key: s.a, slot: SLOT3 });
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT3 })).status, 409);
    /* a visit that has passed cannot be answered */
    await setSlot(h, s.handle, SLOT1, 'x', { expect: SLOT3 });
    h.clock(40 * 24 * 3600 * 1000);
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 })).status, 400);
  } finally { h.close(); }
});

test('REQUEST CHANGE: the proposed time is stored beside the unchanged slot, shown to the team as pending, and may be revised', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    const r = await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.slotState, 'brand_requested'); assert.equal(r.json.slotProposed, SLOT2);
    const g = await s.mine();
    assert.equal(g.slot, SLOT1, 'the old time stays'); assert.equal(g.slotProposed, SLOT2); assert.equal(g.slotState, 'brand_requested');
    const d = await row(h, s.handle);
    assert.equal(d.slot, SLOT1); assert.equal(d.slotState, 'brand_requested'); assert.equal(d.slotProposed, SLOT2); assert.match(d.slotProposedAt, /^\d{4}/);
    const team = (await h.st('/api/campaign-dash/' + CAMP + '/applicants')).json.rows.find((x) => x.handle === s.handle);
    assert.equal(team.slot, SLOT1); assert.equal(team.slotState, 'brand_requested'); assert.equal(team.slotProposed, SLOT2);
    const cal = (await h.st('/api/campaign-dash/visits/brand-set')).json.items.find((x) => x.handle === s.handle);
    assert.equal(cal.slotState, 'brand_requested'); assert.equal(cal.slotProposed, SLOT2); assert.equal(cal.slot, SLOT1);
    /* the brand revises its request */
    const r2 = await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT3 });
    assert.equal(r2.status, 200); assert.equal((await row(h, s.handle)).slotProposed, SLOT3);
    const ev = events(h, 'slot_answer').map((e) => [e.decision, e.fromState, e.toState, e.proposed, e.fromProposed]);
    assert.deepEqual(ev, [['request', 'awaiting_brand', 'brand_requested', SLOT2, ''], ['request', 'brand_requested', 'brand_requested', SLOT3, SLOT2]]);
  } finally { h.close(); }
});

test('REQUEST CHANGE rules: 24 h to a year ahead, not the current time, not after the visit, not from a brand-set or accepted slot', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    const tooSoon = '2026-12-10T05:00', tooFar = '2028-06-01T10:00', past = '2026-12-01T10:00';
    for (const slot of [tooSoon, tooFar, past, SLOT1]) {
      const r = await ans(s, { version: await s.ver(), decision: 'request', slot });
      assert.equal(r.status, 400, slot + ' ' + r.text);
    }
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
    /* accepted slot: the brand used its answer; a new time goes through Save visit, not through a request */
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 })).status, 200);
    assert.equal((await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 })).status, 409);
    /* the visit has passed */
    await setSlot(h, s.handle, SLOT3, 'x', { expect: SLOT1 });
    h.clock(60 * 24 * 3600 * 1000);
    assert.equal((await ans(s, { version: await s.ver(), decision: 'request', slot: '2027-03-20T10:00' })).status, 400);
  } finally { h.close(); }
});

test('STAFF ACCEPT: saving the proposed time makes it the slot and the state agreed; the audit shows the move', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    const r = await setSlot(h, s.handle, SLOT2, 'ok', { expect: SLOT1, expectProposed: SLOT2 });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.slotState, 'agreed');
    const d = await row(h, s.handle);
    assert.equal(d.slot, SLOT2); assert.equal(d.slotState, 'agreed'); assert.equal(d.slotProposed, '');
    assert.match(d.slotAnsweredAt, /^\d{4}/); assert.match(d.slotAgreedAt, /^\d{4}/);
    const g = await s.mine();
    assert.equal(g.slot, SLOT2); assert.equal(g.slotState, 'agreed'); assert.equal(g.slotProposed, undefined);
    const ev = events(h, 'admin_schedule').filter((e) => e.outcome === 'saved').pop();
    assert.deepEqual([ev.fromState, ev.toState, ev.from, ev.slot, ev.fromProposed], ['brand_requested', 'agreed', SLOT1, SLOT2, SLOT2]);
  } finally { h.close(); }
});

test('STAFF COUNTER: another time (or keeping the old one) goes back to the brand as awaiting; the brand can then accept it', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    const r = await setSlot(h, s.handle, SLOT3, 'counter', { expect: SLOT1, expectProposed: SLOT2 });
    assert.equal(r.status, 200, r.text); assert.equal(r.json.slotState, 'awaiting_brand');
    let d = await row(h, s.handle);
    assert.equal(d.slot, SLOT3); assert.equal(d.slotState, 'awaiting_brand'); assert.equal(d.slotProposed, '');
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT3 })).status, 200);
    assert.equal((await row(h, s.handle)).slotState, 'brand_accepted');
    /* keeping the time against a request */
    await setSlot(h, s.handle, SLOT3, 'x', { expect: SLOT3 });
    await setSlot(h, s.handle, SLOT1, 'x', { expect: SLOT3 });
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    assert.equal((await row(h, s.handle)).slotState, 'brand_requested');
    const keep = await setSlot(h, s.handle, SLOT1, 'keep', { expect: SLOT1 });
    assert.equal(keep.status, 200); assert.equal(keep.json.slotState, 'awaiting_brand');
    d = await row(h, s.handle);
    assert.equal(d.slot, SLOT1); assert.equal(d.slotProposed, '');
  } finally { h.close(); }
});

test('RACES: staff accept names the proposal it saw (a changed proposal is a conflict); a brand answer on a time the team just moved is refused; two answers at once, one wins', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    /* the brand revises to SLOT3 while the staff page still shows SLOT2 */
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT3 });
    const stale = await setSlot(h, s.handle, SLOT2, 'ok', { expect: SLOT1, expectProposed: SLOT2 });
    assert.equal(stale.status, 409); assert.equal(stale.json.conflict, true); assert.equal(stale.json.proposed, SLOT3);
    assert.equal((await row(h, s.handle)).slotState, 'brand_requested', 'nothing was accepted');
    /* the team moves the time while the brand page still shows the old one */
    const v = await s.ver();
    assert.equal((await setSlot(h, s.handle, '2027-01-08T11:00', 'moved', { expect: SLOT1 })).status, 200);
    const late = await ans(s, { version: v, decision: 'accept', seen: SLOT1 });
    assert.equal(late.status, 409, 'old version');
    const late2 = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 });
    assert.equal(late2.status, 409, 'right version, but not the time the page saw');
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
    /* two windows answer at once with the same version: exactly one lands */
    const v2 = await s.ver();
    const cur = s.sel().schedule[s.a];
    const both = await Promise.all([ans(s, { version: v2, decision: 'accept', seen: cur }), ans(s, { version: v2, decision: 'request', slot: SLOT3 })]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  } finally { h.close(); }
});

test('OTHER WRITES: a brand Save visit settles the state; saving the very time the team set counts as accepting it', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    /* same time via Save visit = accept (staff stays the source) */
    assert.equal((await h.put(s.token, '/schedule', { version: await s.ver(), key: s.a, slot: SLOT1 })).status, 200);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'brand_accepted'); assert.equal(s.sel().scheduleMeta[s.a].by, 'staff');
    /* the team changes again, then the brand chooses its own time: set by the brand, nothing left to answer */
    await setSlot(h, s.handle, SLOT2, 'x', { expect: SLOT1 });
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT3 });
    assert.equal((await h.put(s.token, '/schedule', { version: await s.ver(), key: s.a, slot: SLOT3 })).status, 200);
    const d = await row(h, s.handle);
    assert.equal(d.slotBy, 'brand'); assert.equal(d.slotState, 'set'); assert.equal(d.slotProposed, '');
    assert.equal((await s.mine()).slotState, 'set');
  } finally { h.close(); }
});

test('LIMITS and PRIVACY: the answer route is rate limited per link, only the allowed fields reach the brand, no staff address or reason', async () => {
  let hits = 0;
  const h = await harness({ rateLimiter: ({ max }) => () => (max >= 20 ? ++hits <= 60 : true) });
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'a private reason');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    const g = await s.mine();
    assert.deepEqual(Object.keys(g).sort(), ['choice', 'contentTypes', 'followers', 'handle', 'igUrl', 'key', 'otherSns', 'preferredDate', 'preferredTime', 'secondaryUsage', 'slot', 'slotAnsweredAt', 'slotBy', 'slotProposed', 'slotState', 'vivelyConfirmed']);
    assert.ok(!json(await s.brandGet()).includes('staff-person'));
    assert.ok(!json(await s.brandGet()).includes('a private reason'));
    const body = { version: 0, decision: 'accept', seen: SLOT1, key: s.a };
    let last = 0;
    for (let i = 0; i < 80 && last !== 429; i++) last = (await h.put(s.token, '/slot-answer', body)).status;
    assert.equal(last, 429, 'a flood is answered with 429');
  } finally { h.close(); }
});

test('LIST STATE: an open (reopened) list refuses answers; the stored state survives the reopen', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    const r = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 });
    assert.equal(r.status, 423);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'awaiting_brand');
  } finally { h.close(); }
});

test('SAVE VISIT of the UNCHANGED time leaves a pending request and an accepted or agreed state alone (not wiped, not relabelled as brand-set)', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT2 });
    const before = JSON.stringify(s.sel().scheduleMeta[s.a]);
    const r = await h.put(s.token, '/schedule', { version: await s.ver(), key: s.a, slot: SLOT1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.stringify(s.sel().scheduleMeta[s.a]), before, 'meta untouched');
    const d = await row(h, s.handle);
    assert.equal(d.slotState, 'brand_requested'); assert.equal(d.slotProposed, SLOT2); assert.equal(d.slotBy, 'staff');
    const ev = events(h, 'schedule').pop();
    assert.deepEqual([ev.fromState, ev.toState], ['brand_requested', 'brand_requested']);
    /* accepted stays accepted too */
    await setSlot(h, s.handle, SLOT3, 'x', { expect: SLOT1 });
    await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT3 });
    const acc = JSON.stringify(s.sel().scheduleMeta[s.a]);
    assert.equal((await h.put(s.token, '/schedule', { version: await s.ver(), key: s.a, slot: SLOT3 })).status, 200);
    assert.equal(JSON.stringify(s.sel().scheduleMeta[s.a]), acc);
  } finally { h.close(); }
});

test('UPDATE CREATOR (syncFor): a time the team changed after the brand answered a request, or one the brand asked to change, is never offered to the website', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    assert.equal((await h.st('/api/campaign-dash/' + CAMP + '/slot-change', { method: 'POST', body: { handle: s.handle, type: 'raise', source: 'creator', reason: 'clash', proposed: SLOT2 } })).status, 200);
    const id = (await row(h, s.handle)).change.id;
    assert.equal((await h.put(s.token, '/slot-change', { version: await s.ver(), key: s.a, id, decision: 'accept' })).status, 200);
    assert.deepEqual(await h.select.syncFor(s.aId), { slot: SLOT2, from: SLOT1, changeId: id }, 'an answered request is offered');
    await setSlot(h, s.handle, SLOT3, 'moved again', { expect: SLOT2 });
    assert.equal(await h.select.syncFor(s.aId), null, 'awaiting the brand: not offered');
    await ans(s, { version: await s.ver(), decision: 'request', slot: SLOT1 });
    assert.equal(await h.select.syncFor(s.aId), null, 'brand asked for another time: not offered');
    await setSlot(h, s.handle, SLOT1, 'ok', { expect: SLOT3, expectProposed: SLOT1 });
    assert.equal((await row(h, s.handle)).slotState, 'agreed');
    assert.ok(await h.select.syncFor(s.aId), 'confirmed: offered again');
  } finally { h.close(); }
});

test('LEGACY staff time (set by staff before the state existed): future = awaiting on the brand page and both staff summaries; brand-set stays set; past gets none; accept writes brand_accepted with audit', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    delete s.sel().scheduleMeta[s.a].state;   /* the record as an older version wrote it */
    assert.equal(s.sel().scheduleMeta[s.a].by, 'staff');
    const g = await s.mine();
    assert.equal(g.slotState, 'awaiting_brand'); assert.equal(g.slotBy, 'staff');
    assert.equal((await row(h, s.handle)).slotState, 'awaiting_brand', 'staff summary');
    const team = (await h.st('/api/campaign-dash/' + CAMP + '/applicants')).json.rows.find((r) => r.handle === s.handle);
    assert.equal(team.slotState, 'awaiting_brand', 'Team row');
    assert.equal((await h.st('/api/campaign-dash/visits/brand-set')).json.items.find((x) => x.handle === s.handle).slotState, 'awaiting_brand', 'calendar');
    assert.equal(await h.select.syncFor(s.aId), null);
    /* accept: written as brand_accepted, audited, staff stays the source */
    const r = await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'brand_accepted'); assert.equal(s.sel().scheduleMeta[s.a].by, 'staff');
    assert.deepEqual(events(h, 'slot_answer').map((e) => [e.fromState, e.toState]), [['awaiting_brand', 'brand_accepted']]);
    /* a brand-set time is not asked */
    await h.put(s.token, '/schedule', { version: await s.ver(), key: s.a, slot: SLOT2 });
    assert.equal((await s.mine()).slotState, 'set');
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT2 })).status, 409);
    /* a past legacy time gets no question */
    await setSlot(h, s.handle, SLOT3, 'x', { expect: SLOT2 });
    delete s.sel().scheduleMeta[s.a].state;
    h.clock(60 * 24 * 3600 * 1000);
    assert.equal((await s.mine()).slotState, 'set');
    assert.equal((await row(h, s.handle)).slotState, 'set');
    assert.equal((await ans(s, { version: await s.ver(), decision: 'accept', seen: SLOT3 })).status, 400);
  } finally { h.close(); }
});

/* ---------------- pages: what the code writes (source level; how it looks is in the screenshots) ---------------- */
import fs from 'node:fs';
const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('BRAND PAGE source: answers go only to the slot-answer route, both languages carry the words, no em dash, 44px hit on touch', () => {
  const c = read('client.html');
  assert.ok(c.includes("selWrite('/slot-answer'"), 'writes to the answer route');
  assert.equal((c.match(/selWrite\('\/slot-answer'/g) || []).length, 1);
  for (const w of ['수락', '변경 요청', 'Accept', 'Request change', 'Changed by Vively: waiting for your answer', '확정', 'Confirmed: the time you requested']) assert.ok(c.includes(w), w);
  const block = c.slice(c.indexOf('const SLOT_WORD'), c.indexOf('function brandScheduleForm'));
  assert.ok(!block.includes('\u2014') && !block.includes('\u2013'), 'no em or en dash in the new copy');
  assert.ok(/\[data-answer\]\{min-height:44px;min-width:44px\}/.test(c));
  assert.ok(!/transition:\s*all/.test(block) && !/\.slot-ans[^}]*transition:all/.test(c));
  assert.ok(block.includes('esc(') && !/innerHTML\s*=\s*[^;]*full\.slotProposed(?!\))/.test(block), 'values are escaped');
});

test('STAFF PAGES source: Accept sends the proposal it saw; calendar and drawer show the state', () => {
  assert.ok(read('campaign-team.js').includes("expectProposed: r.slotProposed"));
  const i = read('index.html');
  assert.ok(i.includes('data-portal-accept') && i.includes('expectProposed:expectProp') && i.includes('Brand requested change'));
  assert.ok(i.includes('Accepted by brand'));
  assert.ok(read('campaign-ui.js').includes('data-slot-answer'));
});
