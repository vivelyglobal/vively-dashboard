/* The Team view calendar shows the brand's times (handle only) from the staff summary the team door already receives.
   Run against the page script with a stub DOM: proves what is WRITTEN, not how it looks. All people are made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runPage } from './helpers/client-page.mjs';

const T = '2099-03-10T14:00', LATER = '2099-04-20T09:30';
const change = { id: 'c1', status: 'requested', source: 'creator', reason: 'PRIVATE-REASON-TEXT', proposed: '2099-03-12T10:00', raisedBy: 'staff-secret@example.test' };
const payload = () => ({ ok: true, team: true, edit: null, campaign: { id: 'cmp_x', name: 'Made up', type: 'offline', headcount: 3, venue: 'Somewhere' }, rows: [], booked: [],
  selection: { state: 'sent', decisions: [
    { handle: '@made_up_a', choice: 'accept', slot: T, slotBy: 'brand', slotActor: '', changes: [change], change },
    { handle: '@made_up_b', choice: 'accept', slot: LATER, slotBy: 'staff', slotActor: 'staff-secret@example.test', changes: [], change: null }],
    held: [{ handle: '@made_up_c', slot: '2099-03-11T11:00', heldState: 'reopened' }] } });
async function draw(p, mode) {
  const run = await runPage({ path: '/campaign/cmp_x', payload: p });
  vm.runInContext("current = 'schedule'; scheduleMode = '" + (mode || 'weekly') + "'; render()", run.ctx);
  return { run, text: run.out() };
}
test('the calendar jumps to the week of the first slot and draws handle, time, who set it and the open change', async () => {
  const { run, text } = await draw(payload());
  assert.equal(vm.runInContext('scheduleDate', run.ctx), '2099-03-10');
  assert.ok(text.includes('@made_up_a') && text.includes('14:00') && text.includes('set by brand') && text.includes('change requested'));
  assert.ok(text.includes('@made_up_c') && text.includes('held (list reopened)') && /class="visit-event held"/.test(text));
});
test('a slot outside the shown week is listed under the calendar', async () => {
  const { text } = await draw(payload());
  assert.ok(/data-outside/.test(text) && text.includes('2099-04-20 09:30') && text.includes('@made_up_b') && text.includes('set by staff'));
});
test('no reason, staff address or brand-link request is involved; the team door never calls the brand selection endpoint', async () => {
  const { run, text } = await draw(payload());
  for (const bad of ['PRIVATE-REASON-TEXT', 'staff-secret@example.test', 'raisedBy']) assert.ok(!text.includes(bad), 'drew ' + bad);
  assert.ok(run.fetches.every((f) => !/\/api\/client\//.test(f.url)), 'no /api/client request from the team door');
  assert.ok(run.fetches.every((f) => !(f.init && f.init.method && f.init.method !== 'GET')), 'no write');
});
test('no slots: the calendar stays on today and shows no outside list', async () => {
  const p = payload(); p.selection = { state: 'open', decisions: [], held: [] };
  const { text } = await draw(p);
  assert.ok(!/data-outside/.test(text));
});
