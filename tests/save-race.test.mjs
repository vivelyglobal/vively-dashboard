import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { harness, sentList, setSlot, CAMP, SLOT1, SLOT2, SLOT3 } from './helpers/selection-harness.mjs';

/* Scheduler quick save versus the brand-portal writes (research/pm-next/241, group 1).
   The collisions, by writer (see the PR text):
     W1 staff quick save   POST /api/campaign-dash/:id/visit-schedule  -> select.adminSchedule
     W2 brand save         POST /api/client/:token/selection/schedule
     W3 team list lock     withListLock bumps version before and after a Send / Reload applicants
     W4 the page's own 30 second /summary poll replacing the table with a response read BEFORE the save
   Every id, handle and time is made up. */

const summary = async (h) => (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
const slotOf = (sum, handle) => (sum.decisions.find((d) => d.handle === handle) || {}).slot || '';

test('REVERT 1 (W1 vs W2): a staff page that is out of date cannot overwrite the time the brand set after the page loaded', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal((await setSlot(h, s.handle, SLOT1, 'first')).status, 200);
    /* the staff page now shows SLOT1; then the brand moves the visit */
    const v = (await s.brandGet()).version;
    assert.equal((await h.put(s.token, '/schedule', { version: v, key: s.a, slot: SLOT2 })).status, 200);
    /* the stale page saves SLOT3 believing the time is still SLOT1 */
    const r = await setSlot(h, s.handle, SLOT3, 'stale page', { expect: SLOT1 });
    assert.equal(r.status, 409, 'the stale save must be refused, got ' + r.status + ' ' + r.text);
    assert.equal(r.json.conflict, true);
    assert.equal(r.json.current, SLOT2, 'the answer tells the page what is stored now');
    assert.equal(slotOf(await summary(h), s.handle), SLOT2, "the brand's time stands");
    /* re-applying with the fresh value is accepted */
    assert.equal((await setSlot(h, s.handle, SLOT3, 'after reload', { expect: SLOT2 })).status, 200);
    assert.equal(slotOf(await summary(h), s.handle), SLOT3);
  } finally { h.close(); }
});

test('REVERT 2 (W1 vs W3): a version bump from an unrelated write does not lose the staff save; it is retried and lands once', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    const col = h.m.cols.campaign_selections;
    const orig = col.updateOne.bind(col);
    let bumps = 0;
    col.updateOne = async (f, u, o) => {
      /* the first version-checked write is overtaken by a list-lock style bump on the same document */
      if (f && f.version !== undefined && u && u.$set && u.$set.schedule && bumps === 0) {
        bumps++;
        await orig({ _id: f._id }, { $set: { listBusyAt: null }, $inc: { version: 1 } });
      }
      return orig(f, u, o);
    };
    const r = await setSlot(h, s.handle, SLOT1, 'quick save', { expect: '' });
    assert.equal(bumps, 1, 'the interleaving happened');
    assert.equal(r.status, 200, 'an unrelated bump must not fail the save: ' + r.status + ' ' + r.text);
    assert.equal(slotOf(await summary(h), s.handle), SLOT1);
  } finally { h.close(); }
});

test('REVERT 3 (W1 vs W1): two quick saves of the same creator from two windows: exactly one wins, the other is told it conflicted', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    const [x, y] = await Promise.all([
      setSlot(h, s.handle, SLOT1, 'window A', { expect: '' }),
      setSlot(h, s.handle, SLOT2, 'window B', { expect: '' })]);
    const codes = [x.status, y.status].sort();
    assert.deepEqual(codes, [200, 409], 'one saved, one conflict: ' + codes);
    const stored = slotOf(await summary(h), s.handle);
    assert.equal(stored, x.status === 200 ? SLOT1 : SLOT2, 'what is stored is what the winner sent');
  } finally { h.close(); }
});

test('a save with no expect (older page) still works as before', async () => {
  const h = await harness();
  try {
    const s = await sentList(h);
    assert.equal((await setSlot(h, s.handle, SLOT1, 'old page')).status, 200);
    assert.equal((await setSlot(h, s.handle, SLOT2, 'old page again')).status, 200);
    assert.equal((await setSlot(h, s.handle, SLOT3, 'bad expect', { expect: 42 })).status, 400);
  } finally { h.close(); }
});

/* ---- W4: the page. campaign-ui.js is run in a vm, as campaign-ui.test.mjs does. ---- */
function ui() {
  const ctx = vm.createContext({ DB: { participants: [], creators: [], campaigns: [] }, attendanceOf: () => '', visitSlotOf: () => '',
    partsOf: () => [], byCreator: {}, byCampaign: {}, normHandle: (h) => String(h || '').replace(/^@/, '').toLowerCase(), STAGE_IDX: {} });
  const source = fs.readFileSync(new URL('../campaign-ui.js', import.meta.url), 'utf8');
  vm.runInContext(source.replace('return {messageText,', 'return {snapshots,messageText,') + ';this.ui=campaignUI', ctx);
  return ctx.ui;
}
const snap = (slot) => ({ selection: { decisions: [{ handle: 'min', choice: 'accept', slot }] }, booked: slot ? [{ handle: 'min', visitDate: slot.slice(0, 10), visitTime: slot.slice(11, 16) }] : [] });

test('REVERT 4 (W4): a /summary poll that started before a save and answers after it is dropped, the saved time stays on screen', () => {
  const u = ui();
  u.snapshots.set('c1', snap(SLOT1));
  const started = u.beginRead('c1');                 /* the 30 second poll leaves ... */
  u.noteSaved('c1', 'min', SLOT2);                   /* ... the person saves a new time ... */
  const took = u.acceptSummary('c1', snap(SLOT1), started); /* ... and the old answer arrives */
  assert.equal(took, false, 'the stale answer is not taken');
  assert.equal(u.snapshots.get('c1').selection.decisions[0].slot, SLOT2);
  assert.equal(u.snapshots.get('c1').booked[0].visitDate, SLOT2.slice(0, 10));
  /* a poll that started after the save is taken */
  const later = u.beginRead('c1');
  assert.equal(u.acceptSummary('c1', snap(SLOT2), later), true);
});

test('noteSaved with an empty time clears the visit (cancel) and a stale poll cannot bring it back', () => {
  const u = ui();
  u.snapshots.set('c1', snap(SLOT1));
  const started = u.beginRead('c1');
  u.noteSaved('c1', '@Min', '');
  assert.equal(u.acceptSummary('c1', snap(SLOT1), started), false);
  assert.equal(u.snapshots.get('c1').selection.decisions[0].slot || '', '');
  assert.equal(u.snapshots.get('c1').booked.length, 0);
});

test('the Save handler sends the time it believed was current, shows saved or conflict, and offers reload and re-apply', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const i = html.indexOf('const portalSave =');
  assert.ok(i > 0);
  const block = html.slice(i, i + 7000);
  assert.match(block, /expect/, 'the call carries expect');
  assert.match(block, /data-portal-status/);
  assert.match(block, /conflict/i);
  assert.match(block, /Reload/);
  assert.match(block, /Apply mine again|Re-apply/);
  assert.match(block, /noteSaved/);
});
