import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { harness, sentList, setSlot, CAMP, SLOT1 } from './helpers/selection-harness.mjs';

/* Group 2: the cross-campaign page (the Desk) must show per-campaign visit totals from the REAL schedule
   (the brand's selection), not only the seats of booking links, and every campaign page links to its schedule. */
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const ui = fs.readFileSync(new URL('../campaign-ui.js', import.meta.url), 'utf8');

test('SERVER: /visits/brand-set carries totals per campaign: creators the brand accepted (needed) and how many have a time (scheduled)', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    const get = async () => (await h.st('/api/campaign-dash/visits/brand-set')).json;
    let j = await get();
    assert.ok(Array.isArray(j.totals), 'totals present: ' + JSON.stringify(j).slice(0, 200));
    assert.deepEqual(j.totals.map((t) => ({ id: t.id, accepted: t.accepted, scheduled: t.scheduled })), [{ id: CAMP, accepted: 1, scheduled: 0 }], 'one accepted, no time yet: the page used to show nothing here');
    assert.equal((await setSlot(h, s.handle, SLOT1, 'agreed')).status, 200);
    j = await get();
    assert.deepEqual(j.totals.map((t) => ({ id: t.id, accepted: t.accepted, scheduled: t.scheduled })), [{ id: CAMP, accepted: 1, scheduled: 1 }]);
    assert.equal(j.items.length, 1, 'the existing items list is unchanged');
    assert.deepEqual(Object.keys(j.totals[0]).sort(), ['accepted', 'id', 'scheduled'], 'counts only: no handles, no names');
  } finally { h.close(); }
});

test('SERVER: a list that is still open (not sent) has no totals row: nothing is claimed about it', async () => {
  const h = await harness();
  try {
    await h.ready();
    const j = (await h.st('/api/campaign-dash/visits/brand-set')).json;
    assert.deepEqual(j.totals, []);
  } finally { h.close(); }
});

test('SERVER: staff only', async () => {
  const h = await harness();
  try { assert.equal((await h.call('/api/campaign-dash/visits/brand-set')).status, 401); } finally { h.close(); }
});

test('DESK: shows a Visits by campaign card from the real schedule, says what the other numbers count, and does not hide the card when no booking link exists', () => {
  assert.match(html, /function deskTotalsHtml\(/);
  assert.match(html, /Visits by campaign/);
  assert.match(html, /brandTotals = j\.totals/, 'the fetch keeps totals');
  const empty = html.slice(html.indexOf('No campaign takes bookings yet') - 200, html.indexOf('No campaign takes bookings yet') + 1200);
  assert.match(empty, /deskTotalsHtml\(\)/, 'the empty state still shows the totals card');
  assert.match(html, /booked on the link/, 'the venue header says it counts the booking link');
  assert.doesNotMatch(html, /\$\{mine\.length\} team\$\{mine\.length === 1 \? '' : 's'\}\$\{cap \? ' of ' \+ cap : ''\}/, 'the old "0 teams of 30" header is gone');
});

test('LINKS: the campaign page header and the campaign card link to the visit schedule', () => {
  assert.match(html, /id="cpSchedule"[^>]*href="#\/campaigns\/\$\{esc\(cp\.id\)\}\/booking"/);
  assert.match(ui, /href="#\/campaigns\/\$\{esc\(cp\.id\)\}\/booking"[^>]*>Visit schedule/);
});

test('SCHEDULE TAB: the real schedule (Visit schedule card) comes before the booking-link seat counts', () => {
  const a = html.indexOf('<h3>Visit schedule · synced from brand portal</h3>');
  const b = html.indexOf("statCard('Booked on the link', taken");
  assert.ok(a > 0 && b > 0 && a < b, 'visit schedule card at ' + a + ' must precede seat cards at ' + b);
});
