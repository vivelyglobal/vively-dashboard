import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/* The status board's multi-select and bulk move (research/pm-next/289), logic only. campaign-ui.js is run in a vm with
   stubs for the browser pieces it calls (persist, render, serverSave, Notion). What the page DOES (ticks, bar, dialog,
   Escape, 44px boxes, one draw) is checked in a real browser by tools/board-bulk-page.mjs. Fake data only. */
const SOURCE = fs.readFileSync(new URL('../campaign-ui.js', import.meta.url), 'utf8');
/* the page's own normHandle and tierOf, cut out of index.html, so a profile-link handle is tested the way the page reads it */
const PAGE = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cut = (name) => { const a = PAGE.indexOf('function ' + name + '('); return PAGE.slice(a, PAGE.indexOf('\n}\n', a) + 3); };
const PAGE_HELPERS = cut('normHandle') + '\n' + cut('tierOf') + '\n' + cut('workspaceNotReadyText') + '\n';

function world({ notion = false, writeback = true, n = 12 } = {}) {
  const creators = [], participants = [];
  for (let i = 0; i < n; i++) {
    creators.push({ id: 'c' + i, handle: '@fake_' + i, name: 'Fake ' + i });
    participants.push({ id: 'p' + i, campaignId: 'x', creatorId: 'c' + i, stage: 'shortlisted', importedStatus: 'Waiting Approval',
      notionPageId: notion && i % 2 === 0 ? 'page-' + i : undefined });
  }
  const calls = { persist: [], render: 0, save: 0, notion: [], toasts: [] };
  let idn = 0;
  const ctx = vm.createContext({
    DB: { participants, creators, campaigns: [{ id: 'x' }] },
    attendanceOf: (p) => p.attendance || '', visitSlotOf: () => '', partsOf: () => participants,
    byCreator: Object.fromEntries(creators.map((c) => [c.id, c])), byCampaign: { x: { id: 'x' } },
    STAGE_IDX: { sourced: 0, contacted: 1, replied: 2, shortlisted: 3, confirmed: 4, shipped: 5, submitted: 6, review: 7, live: 8, dropped: 9 },
    newId: (k) => k + '-new' + (++idn), esc: (s) => String(s),
    WRITEBACK: { on: writeback },
    SERVER: { loadedOk: true, configured: true, revision: 3, status: 'idle' },
    persist: (now) => calls.persist.push(now), render: () => { calls.render++; },
    serverSave: () => { calls.save++; return Promise.resolve({ ok: true }); },
    toast: (m) => calls.toasts.push(m), toastAfterSave: (m) => calls.toasts.push(m),
    pushStageToNotion: async (p, stage) => { calls.notion.push(p.id + ':' + stage); p.importedStatus = 'Confirmed'; return null; }
  });
  const ui = vm.runInContext(PAGE_HELPERS + SOURCE + '\n;campaignUI', ctx).attach.board;
  const cp = { id: 'x', start: '2026-12-01', source: notion ? 'notion' : 'excel' };
  /* board rows as workflow() builds them: the label and acceptanceStep decide the column */
  const rows = participants.map((p, i) => ({ h: creators[i].handle, name: creators[i].name, label: 'Applied', group: '', acceptanceStep: '', p }));
  const entries = rows.map((r, i) => ({ r, key: ui.boardKey(r, i) }));
  return { ui, cp, rows, entries, participants, calls, ctx };
}
const pick = (ui, keys) => { const s = ui.boardSelection(ui.BULK_MAX); keys.forEach((k) => s.toggle(k, true)); return s; };

test('selection: ticking, unticking, the cap of 50, and Clear', () => {
  const { ui } = world();
  assert.equal(ui.BULK_MAX, 50);
  const s = ui.boardSelection(3);
  assert.equal(s.toggle('a', true), true); assert.equal(s.toggle('b', true), true); assert.equal(s.toggle('c', true), true);
  assert.equal(s.toggle('d', true), false, 'a fourth tick past the cap is refused');
  assert.equal(s.size(), 3);
  assert.equal(s.toggle('a', true), true, 'ticking one already ticked is fine');
  assert.equal(s.toggle('a', false), true); assert.equal(s.size(), 2);
  s.clear(); assert.equal(s.size(), 0);
});

test('selection: select all in a column, partial (indeterminate), cap, and untick', () => {
  const { ui } = world();
  const s = ui.boardSelection(5), col = ['k1', 'k2', 'k3', 'k4'], other = ['m1', 'm2', 'm3'];
  assert.equal(s.state(col), 'none');
  s.toggle('k2', true);
  assert.equal(s.state(col), 'some', 'part ticked is the indeterminate state');
  assert.equal(s.column(col, true).capped, false);
  assert.equal(s.state(col), 'all');
  assert.equal(s.state(other), 'none', 'another column is untouched');
  const r = s.column(other, true);
  assert.equal(r.capped, true, 'ticking a column stops at the cap and says so');
  assert.equal(s.size(), 5);
  assert.equal(s.state(other), 'some');
  s.column(col, false);
  assert.equal(s.state(col), 'none'); assert.equal(s.size(), 1);
  s.keep(new Set(['zzz'])); assert.equal(s.size(), 0, 'keep() drops ticks for cards no longer on the board');
});

test('the column of a card and its key', () => {
  const { ui } = world();
  assert.equal(ui.boardStatus({ label: 'Applied', acceptanceStep: '' }), 'applied');
  assert.equal(ui.boardStatus({ label: 'Awaiting brand', acceptanceStep: '' }), 'applied');
  assert.equal(ui.boardStatus({ label: 'Vively accepted', acceptanceStep: 'vively' }), 'vively');
  assert.equal(ui.boardStatus({ label: 'Brand accepted', acceptanceStep: 'brand' }), 'brand');
  assert.equal(ui.boardStatus({ label: 'Vively rejected', group: 'rejected', acceptanceStep: '' }), 'rejected');
  assert.equal(ui.boardKey({ h: '@Fake_1' }, 4), 'fake_1', 'the key is the handle, not the row number');
  assert.equal(ui.boardKey({ h: '' }, 4), 'row-4');
});

test('one record write for single and bulk: each target sets exactly what the single move always set', () => {
  const { ui, cp, rows, participants } = world();
  const expect = {
    brand: { adminDecision: 'brand-accepted', importedStatus: 'Brand accepted', stage: 'confirmed', dropReason: null },
    vively: { adminDecision: 'vively-accepted', importedStatus: 'Vively confirmed', stage: 'confirmed', dropReason: null },
    rejected: { adminDecision: 'rejected', importedStatus: 'Rejected', stage: 'dropped', dropReason: 'Rejected' },
    applied: { adminDecision: 'applied', importedStatus: 'Applied', stage: 'sourced', dropReason: null }
  };
  for (const [next, want] of Object.entries(expect)) {
    const p = ui.applyBoardMove(cp, rows[0], next);
    assert.strictEqual(p, participants[0]);
    for (const [k, v] of Object.entries(want)) assert.equal(p[k], v, next + ' ' + k);
  }
  assert.ok(participants[0].confirmedAt, 'a move to an accepted status stamps confirmedAt');
  assert.equal(ui.applyBoardMove(cp, { h: '@nobody', p: null }, 'rejected'), null, 'a Rejected move for a creator with no record writes nothing');
  assert.ok(ui.applyBoardMove(cp, { h: '@nobody', p: null }, 'brand'), 'an accepting move makes the record and the participant (see the tests below)');
  /* single moves go through the same function (the page wiring) */
  assert.match(SOURCE, /const p=applyBoardMove\(cp,r,next\);\s*if\(!p\)return toast\('Could not move '\+/);
  assert.match(SOURCE, /<h3>Move creator\?<\/h3>/);
  assert.match(SOURCE, /ondrop=e=>\{[^}]*moveStatus\(boardRows\[draggedRow\],column\.dataset\.boardStatus\)/, 'drag and drop still makes a single move with its own confirmation');
});

test('plan: moves exactly the ticked creators, skips those already there, counts where from, counts Notion rows', () => {
  const w = world({ notion: true });
  w.rows[1].label = 'Brand accepted'; w.rows[1].acceptanceStep = 'brand';
  const s = pick(w.ui, [0, 1, 2, 3, 4, 5].map((i) => w.entries[i].key));
  const plan = w.ui.planBulkMove(w.cp, w.entries, s, 'brand');
  assert.equal(plan.chosen.length, 6);
  assert.equal(plan.moving.length, 5, 'the one already Brand accepted is not moved');
  assert.equal(plan.already, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.from)), { applied: 5 });
  assert.equal(plan.notion, 3, 'rows 0, 2 and 4 are linked to Notion pages and are among the five that move');
});

test('plan: Notion count follows the campaign source and the write-back switch', () => {
  const on = world({ notion: true });
  const keys = on.entries.map((e) => e.key);
  assert.equal(on.ui.planBulkMove(on.cp, on.entries, pick(on.ui, keys), 'vively').notion, 6, '12 rows, every even one linked');
  const off = world({ notion: true, writeback: false });
  assert.equal(off.ui.planBulkMove(off.cp, off.entries, pick(off.ui, off.entries.map((e) => e.key)), 'vively').notion, 0);
  const plain = world({ notion: false });
  assert.equal(plain.ui.planBulkMove(plain.cp, plain.entries, pick(plain.ui, plain.entries.map((e) => e.key)), 'vively').notion, 0);
});

test('confirmation text: the count, the target, where from, the already-there note, and the Notion warning only when it applies', () => {
  const w = world({ notion: true });
  w.rows[0].label = 'Brand accepted'; w.rows[0].acceptanceStep = 'brand';
  w.rows[1].label = 'Vively rejected'; w.rows[1].group = 'rejected';
  const plan = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, w.entries.map((e) => e.key)), 'brand');
  const t = w.ui.bulkConfirmLines(plan);
  assert.equal(t.title, 'Move 11 creators?');
  assert.equal(t.yes, 'Yes, move 11 creators');
  const body = t.body.join(' | ');
  assert.match(body, /Move <strong>11 creators<\/strong> to <strong>Brand accepted<\/strong>\?/);
  assert.match(body, /From Applied \(10\), Rejected \(1\)\./);
  assert.match(body, /1 selected creator is already in Brand accepted and will not change\./);
  assert.match(body, /This also updates the status in Notion for up to 5 creators\./, 'rows 2,4,6,8,10 are linked and moving; row 0 is linked but already there');
  const one = w.ui.bulkConfirmLines(w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, [w.entries[2].key]), 'rejected'));
  assert.equal(one.title, 'Move 1 creator?');
  const plain = world({ notion: false });
  const none = plain.ui.bulkConfirmLines(plain.ui.planBulkMove(plain.cp, plain.entries, pick(plain.ui, plain.entries.map((e) => e.key)), 'rejected'));
  assert.ok(!none.body.join(' ').includes('Notion'), 'no Notion line when no row is linked');
  assert.match(none.body[0], /to <strong>Rejected<\/strong>/);
});

test('bulk move: one persist, one render, one server save; only the ticked 7 change; nothing else is called', async () => {
  const w = world({ notion: false, n: 12 });
  const chosen = [0, 2, 3, 5, 7, 8, 11];
  const plan = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, chosen.map((i) => w.entries[i].key)), 'brand');
  const before = JSON.stringify(w.participants);
  const out = await w.ui.runBulkMove(w.cp, plan, 'brand');
  assert.deepEqual(w.calls.persist, [true], 'one persist, immediate');
  assert.equal(w.calls.render, 1);
  assert.equal(w.calls.save, 1);
  assert.deepEqual(w.calls.notion, [], 'a campaign that is not from Notion makes no Notion call');
  assert.equal(out.moved, 7);
  const was = JSON.parse(before);
  w.participants.forEach((p, i) => {
    if (chosen.includes(i)) { assert.equal(p.adminDecision, 'brand-accepted'); assert.equal(p.stage, 'confirmed'); }
    else assert.equal(JSON.stringify(p), JSON.stringify(was[i]), 'an unticked creator is untouched: ' + i);
  });
  assert.match(w.calls.toasts.at(-1), /^7 creators moved to Brand accepted/);
});

test('bulk move on a Notion campaign: one persist and render, one Notion write per linked row, a second save only because Notion changed rows', async () => {
  const w = world({ notion: true, n: 12 });
  const plan = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, w.entries.map((e) => e.key)), 'brand');
  const out = await w.ui.runBulkMove(w.cp, plan, 'brand');
  assert.deepEqual(w.calls.persist, [true]);
  assert.equal(w.calls.render, 1);
  assert.equal(w.calls.notion.length, 6, 'rows 0,2,4,6,8,10 are linked: 6 writes, the same as 6 single moves');
  assert.ok(w.calls.notion.every((x) => x.endsWith(':confirmed')));
  assert.equal(w.calls.save, 2);
  assert.equal(out.wrote, 6);
  assert.equal(out.failed, 0);
});

test('bulk move: a Notion refusal is counted, not thrown; a creator whose handle cannot be stored is skipped and said so', async () => {
  const w = world({ notion: true, n: 4 });
  w.ctx.pushStageToNotion = async () => { throw new Error('refused'); };
  w.entries.push({ r: { h: 'ghost!!', name: 'Ghost', label: 'Applied', group: '', acceptanceStep: '', p: null }, key: 'ghost' });
  const plan = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, w.entries.map((e) => e.key)), 'vively');
  const out = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out.moved, 4); assert.equal(out.missing, 1); assert.equal(out.failed, 2); assert.equal(out.wrote, 0);
  assert.equal(w.calls.render, 1);
  assert.equal(w.calls.save, 1, 'nothing changed in Notion, so no second save');
  assert.ok(w.calls.toasts.some((t) => /Notion did not accept the change for 2 creators/.test(t)));
  assert.ok(w.calls.toasts.some((t) => /Could not move 1 creator \(Ghost\)/.test(t)));
});

test('moving many to Rejected, and back to Applied, goes through the same path with a count', async () => {
  const w = world({ n: 6 });
  const keys = w.entries.map((e) => e.key);
  const plan = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, keys), 'rejected');
  assert.equal(w.ui.bulkConfirmLines(plan).title, 'Move 6 creators?');
  await w.ui.runBulkMove(w.cp, plan, 'rejected');
  assert.ok(w.participants.every((p) => p.stage === 'dropped' && p.dropReason === 'Rejected'));
  w.rows.forEach((r) => { r.label = 'Vively rejected'; r.group = 'rejected'; });
  const back = w.ui.planBulkMove(w.cp, w.entries, pick(w.ui, keys), 'applied');
  assert.equal(back.moving.length, 6);
  await w.ui.runBulkMove(w.cp, back, 'applied');
  assert.ok(w.participants.every((p) => p.stage === 'sourced' && p.dropReason === null && p.importedStatus === 'Applied'));
});

test('page wiring: select state is never kept past the tab, Escape is bound once and removes itself, nothing is drawn on a tick', () => {
  assert.match(SOURCE, /const pickedSet=extra\.boardPick\|\|\(extra\.boardPick=boardSelection\(BULK_MAX\)\)/, 'the ticks live in the per-mount extra');
  assert.match(SOURCE, /if\(!el\.isConnected\)\{document\.removeEventListener\('keydown',extra\.boardEsc\);return;\}/);
  assert.match(SOURCE, /role="status" aria-live="polite" data-bulk-live/);
  const tickHandler = SOURCE.slice(SOURCE.indexOf("querySelectorAll('[data-board-pick]')"), SOURCE.indexOf("querySelectorAll('[data-board-all]')"));
  assert.ok(!/workflow\(|render\(|persist\(|serverSave\(/.test(tickHandler), 'a tick only repaints classes and the bar');
});

/* ---- research/pm-next/290: an accepting move makes the missing creator record --------------------------------------------- */
const card = (h, name, extra) => ({ h, name, followers: 4200, label: 'Applied', group: '', acceptanceStep: '', p: null, ...extra });
const keyed = (w, rows) => rows.map((r, i) => ({ r, key: w.ui.boardKey(r, i) }));
const find = (w, h) => w.ctx.DB.creators.filter((c) => w.ctx.normHandle(c.handle) === w.ctx.normHandle(h));
const partsOf = (w, c) => w.ctx.DB.participants.filter((p) => p.campaignId === 'x' && p.creatorId === c.id);

test('single move to an accepting status makes the missing record from the card: handle, name, followers, no email or phone', () => {
  for (const next of ['vively', 'brand', 'accepted']) {
    const w = world({ n: 1 });
    const p = w.ui.applyBoardMove(w.cp, card('@Nova_Fake', 'Nova Fake', { applicationId: 'app-9' }), next);
    assert.ok(p, next);
    const [c] = find(w, 'nova_fake');
    assert.equal(find(w, 'nova_fake').length, 1);
    assert.equal(c.handle, '@nova_fake'); assert.equal(c.name, 'Nova Fake'); assert.equal(c.followers, 4200);
    assert.equal(c.source, 'Website application'); assert.equal(c.platform, 'Instagram');
    assert.equal(c.email, '', 'no email'); assert.ok(!('phone' in c), 'no phone');
    assert.equal(c.avgViews, 0); assert.equal(c.er, 0); assert.equal(c.rate, 0, 'no made-up numbers');
    assert.equal(p.creatorId, c.id); assert.equal(p.campaignId, 'x'); assert.equal(p.applicationId, 'app-9');
    assert.equal(p.stage, 'confirmed');
    assert.strictEqual(w.ctx.byCreator[c.id], c, 'the lookup by id knows the new record');
  }
});

test('a participant that already has no applicationId on the card gets none written (no undefined key)', () => {
  const w = world({ n: 0 });
  const p = w.ui.applyBoardMove(w.cp, card('plain_one', 'Plain One'), 'vively');
  assert.ok(!('applicationId' in p));
});

test('rejected and applied moves never make a record: nothing written, the move is refused', () => {
  for (const next of ['rejected', 'applied']) {
    const w = world({ n: 1 });
    assert.equal(w.ui.applyBoardMove(w.cp, card('@nova_fake', 'Nova Fake'), next), null, next);
    assert.equal(find(w, 'nova_fake').length, 0, next + ': no creator made');
    assert.equal(w.ctx.DB.creators.length, 1); assert.equal(w.ctx.DB.participants.length, 1);
  }
});

test('bulk move: a missing creator is made, the whole move still has one persist, one render, one save', async () => {
  const w = world({ n: 2 });
  const rows = [...w.rows, card('@missing_a', 'Missing A'), card('missing_b', 'Missing B')];
  const entries = keyed(w, rows);
  const plan = w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'vively');
  const out = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out.moved, 4); assert.equal(out.missing, 0);
  assert.deepEqual(w.calls.persist, [true]); assert.equal(w.calls.render, 1); assert.equal(w.calls.save, 1);
  assert.equal(find(w, 'missing_a').length, 1); assert.equal(find(w, 'missing_b').length, 1);
  assert.equal(partsOf(w, find(w, 'missing_a')[0])[0].adminDecision, 'vively-accepted');
  assert.match(w.calls.toasts.at(-1), /^4 creators moved to Vively accepted/);
  assert.ok(w.ctx.DB.creators.every((c) => !('phone' in c) && (c.source !== 'Website application' || c.email === '')));
});

test('12 missing applicants and the working ones in one bulk move: all 12 are made, nobody is skipped', async () => {
  const w = world({ n: 3 });
  const missing = Array.from({ length: 12 }, (_, i) => card('@fake_applicant_' + i, 'Applicant ' + i));
  const entries = keyed(w, [...w.rows, ...missing]);
  const plan = w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'brand');
  const out = await w.ui.runBulkMove(w.cp, plan, 'brand');
  assert.equal(out.moved, 15); assert.equal(out.missing, 0);
  assert.equal(w.ctx.DB.creators.length, 15); assert.equal(w.ctx.DB.participants.length, 15);
  assert.equal(w.calls.save, 1);
  assert.match(w.calls.toasts.at(-1), /^15 creators moved to Brand accepted$/);
});

test('invalid handles are refused, never stored, and the toast names the creator', async () => {
  const bad = ['', '   ', '@', '...', 'two words!', 'a/b', 'name@x.com', 'x'.repeat(31), 'instagram.com/someone', '<b>hi</b>', 'nice\u200eguy!'];
  for (const h of bad) {
    const w = world({ n: 1 });
    assert.equal(w.ui.applyBoardMove(w.cp, card(h, 'Bad Handle Person'), 'vively'), null, JSON.stringify(h));
    assert.equal(w.ctx.DB.creators.length, 1, 'nothing stored for ' + JSON.stringify(h));
    assert.equal(w.ctx.DB.participants.length, 1);
  }
  /* bulk: one bad among good ones; the good ones move, the bad one is named in the saved toast */
  const w = world({ n: 2 });
  const entries = keyed(w, [...w.rows, card('not valid!', 'Nameless Fake'), card('fine_one', 'Fine One')]);
  const plan = w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'vively');
  const out = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out.moved, 3); assert.equal(out.missing, 1);
  assert.match(w.calls.toasts.at(-1), /^3 creators moved to Vively accepted\. Could not move 1 creator \(Nameless Fake\): no usable Instagram handle$/);
  assert.equal(find(w, 'fine_one').length, 1); assert.equal(w.ctx.DB.creators.length, 3);
  /* all bad: nothing moved, nothing saved, a toast that names them */
  const z = world({ n: 0 });
  const ze = keyed(z, [card('bad one!', 'Zed Fake')]);
  const zo = await z.ui.runBulkMove(z.cp, z.ui.planBulkMove(z.cp, ze, pick(z.ui, [ze[0].key]), 'vively'), 'vively');
  assert.equal(zo.moved, 0); assert.equal(z.calls.save, 0); assert.deepEqual(z.calls.persist, []);
  assert.match(z.calls.toasts.at(-1), /^Could not move 1 creator \(Zed Fake\): no usable Instagram handle\. Nothing was moved\.$/);
});

test('skipped creators: up to 5 names then "and N more"; every wording matches the 6 second toast pattern of index.html', async () => {
  const w = world({ n: 0 });
  const entries = keyed(w, Array.from({ length: 8 }, (_, i) => card('bad name ' + i + '!', 'Skip ' + i)));
  await w.ui.runBulkMove(w.cp, w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'brand'), 'brand');
  const t = w.calls.toasts.at(-1);
  assert.match(t, /Could not move 8 creators \(Skip 0, Skip 1, Skip 2, Skip 3, Skip 4 and 3 more\)/);
  const LONG = PAGE.match(/const TOAST_BAD = (\/.*\/i);/)[1];
  const re = new RegExp(LONG.slice(1, LONG.lastIndexOf('/')), 'i');
  assert.ok(re.test(t), 'a failure toast lasts 6 s');
  /* a move that is refused for a Rejected creator with a good handle but no record says so, and also lasts 6 s */
  const r = world({ n: 0 });
  const re2 = keyed(r, [card('good_handle', 'Good Handle')]);
  await r.ui.runBulkMove(r.cp, r.ui.planBulkMove(r.cp, re2, pick(r.ui, [re2[0].key]), 'rejected'), 'rejected');
  assert.match(r.calls.toasts.at(-1), /^Could not move 1 creator \(Good Handle\): no creator record yet\. Nothing was moved\.$/);
  assert.ok(re.test(r.calls.toasts.at(-1)));
  assert.equal(r.ctx.DB.creators.length, 0, 'a Rejected move made no creator');
});

test('the failure stays on screen after the save toast: it is part of the save message, and part of any later Notion message', async () => {
  const w = world({ notion: true, n: 2 });
  const entries = keyed(w, [...w.rows, card('oops oops!', 'Oops Fake')]);
  await w.ui.runBulkMove(w.cp, w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'brand'), 'brand');
  const saveToast = w.calls.toasts.find((t) => /moved to Brand accepted/.test(t));
  const notionToast = w.calls.toasts.find((t) => /^Notion updated/.test(t));
  assert.match(saveToast, /Could not move 1 creator \(Oops Fake\)/);
  assert.match(notionToast, /Could not move 1 creator \(Oops Fake\)/, 'the later toast carries the failure too');
});

test('duplicates: a record that exists under another spelling of the handle is used, none is made', () => {
  const spellings = ['@Dup_Person', 'DUP_PERSON', 'dup_person.', 'https://www.instagram.com/dup_person/', 'https://instagram.com/Dup_Person?igsh=abc', '@@dup_person'];
  for (const stored of spellings) for (const onCard of spellings) {
    const w = world({ n: 0 });
    w.ctx.DB.creators.push({ id: 'cx', handle: stored, name: 'Dup Person' });
    const p = w.ui.applyBoardMove(w.cp, card(onCard, 'Dup Person'), 'vively');
    assert.ok(p, stored + ' / ' + onCard);
    assert.equal(w.ctx.DB.creators.length, 1, 'no second record: ' + stored + ' / ' + onCard);
    assert.equal(p.creatorId, 'cx');
  }
});

test('creating twice is idempotent: the second move finds the first record and its participant', () => {
  const w = world({ n: 0 });
  const p1 = w.ui.applyBoardMove(w.cp, card('@Twice_Fake', 'Twice Fake'), 'vively');
  const p2 = w.ui.applyBoardMove(w.cp, card('twice_fake.', 'Twice Fake'), 'brand');
  assert.strictEqual(p1, p2, 'the same participant');
  assert.equal(w.ctx.DB.creators.length, 1); assert.equal(w.ctx.DB.participants.length, 1);
  assert.equal(p1.adminDecision, 'brand-accepted');
  /* two ticked cards for the same person in one bulk move */
  const v = world({ n: 0 });
  const entries = keyed(v, [card('@same_fake', 'Same Fake'), card('SAME_FAKE', 'Same Fake')]);
  return v.ui.runBulkMove(v.cp, v.ui.planBulkMove(v.cp, entries, pick(v.ui, entries.map((e) => e.key)), 'vively'), 'vively').then(() => {
    assert.equal(v.ctx.DB.creators.length, 1); assert.equal(v.ctx.DB.participants.length, 1);
  });
});

test('single move toast wording: the status is named like the column, a failure says who and why', () => {
  assert.match(SOURCE, /moved to \$\{BOARD_NAMES\[next\]\}/);
  assert.ok(!/Creator record not found/.test(SOURCE) && !/skipped, no record/.test(SOURCE) && !/nothing moved\./.test(SOURCE), 'the old texts are gone');
  assert.match(SOURCE, /return toast\('Could not move '\+String\(r\.name\|\|r\.h\|\|'this creator'\)\.slice\(0,40\)\+': '\+noRecordWhy\(r\)\+'\.'\);/);
});

/* ---- research/pm-next/290: no move until the saved workspace has arrived ------------------------------------------------- */
test('workspaceNotReadyText: fine once the server copy arrived, when no server is set up, or after a first save; otherwise one sentence', () => {
  const w = world({ n: 0 });
  const S = w.ctx.SERVER, ask = () => w.ctx.workspaceNotReadyText();
  assert.equal(ask(), '', 'loaded');
  Object.assign(S, { loadedOk: false, configured: null, revision: 0, status: 'idle' });
  assert.equal(ask(), 'Still loading the saved workspace, try again in a moment');
  S.status = 'error';
  assert.match(ask(), /^Could not load the saved workspace\. Reload the page, then try again\.$/);
  Object.assign(S, { configured: false, status: 'off' });
  assert.equal(ask(), '', 'no server set up (demo, local): nothing to wait for');
  Object.assign(S, { configured: true, revision: 4, status: 'idle' });
  assert.equal(ask(), '', 'an empty server that this tab seeded');
  Object.assign(S, { configured: true, revision: 0, loadedOk: false, status: 'idle' });
  assert.match(ask(), /^Still loading/, 'the server answered but the copy is not in yet');
  assert.match(PAGE, /const TOAST_BAD = \/[^\n]*still loading\/i;/, 'the message stays on screen as long as other failures');
});

test('a bulk move before the saved workspace has loaded changes nothing, saves nothing and says why; after it loads the same move works', async () => {
  const w = world({ n: 2 });
  const rows = [...w.rows, card('@late_one', 'Late One')];
  const entries = keyed(w, rows);
  const before = JSON.stringify([w.ctx.DB.creators, w.ctx.DB.participants]);
  Object.assign(w.ctx.SERVER, { loadedOk: false, configured: null, revision: 0 });
  const plan = w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'vively');
  const out = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out.notReady, true); assert.equal(out.moved, 0);
  assert.equal(JSON.stringify([w.ctx.DB.creators, w.ctx.DB.participants]), before, 'no record made, no status changed');
  assert.deepEqual(w.calls.persist, []); assert.equal(w.calls.render, 0); assert.equal(w.calls.save, 0);
  assert.deepEqual(w.calls.toasts, ['Still loading the saved workspace, try again in a moment']);
  Object.assign(w.ctx.SERVER, { loadedOk: true, configured: true, revision: 5 });
  const out2 = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out2.moved, 3); assert.equal(w.calls.save, 1);
  assert.equal(find(w, 'late_one').length, 1);
});

test('page wiring: the single move checks before the dialog and again after Yes, the bulk move before the dialog and again after Yes, before the ticks are cleared', () => {
  const single = SOURCE.slice(SOURCE.indexOf('const moveStatus='), SOURCE.indexOf('/* Bulk move. Selecting only'));
  assert.ok(single.indexOf('const early=notReadyText()') > -1 && single.indexOf('const early=notReadyText()') < single.indexOf("document.createElement('dialog')"));
  assert.ok(single.indexOf('const late=notReadyText()') > single.indexOf("dlg.addEventListener('close'") && single.indexOf('const late=notReadyText()') < single.indexOf('applyBoardMove(cp,r,next)'));
  const bulkGo = SOURCE.slice(SOURCE.indexOf('goBtn.onclick='), SOURCE.indexOf("el.querySelectorAll('[data-board-move]')"));
  assert.ok(bulkGo.indexOf('const early=notReadyText()') > -1 && bulkGo.indexOf('const early=notReadyText()') < bulkGo.indexOf('planBulkMove('));
  assert.ok(bulkGo.indexOf('const late=notReadyText()') > -1 && bulkGo.indexOf('const late=notReadyText()') < bulkGo.indexOf('pickedSet.clear()'));
});

/* ---- security review 292 (R1, M1, M2). Fake names only. ---- */
const RESERVED = ['constructor', '__proto__', 'toString', 'prototype', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', '@Constructor', 'https://www.instagram.com/__proto__/', 'tostring.'.replace('tostring', 'toString')];

test('R1 single move: a handle that is a name on every object ("constructor", "__proto__", "toString" ...) makes no record, throws nothing, and the toast names the creator', () => {
  for (const h of RESERVED) {
    const w = world({ n: 1 });
    let p;
    assert.doesNotThrow(() => { p = w.ui.applyBoardMove(w.cp, card(h, 'Reserved Fake'), 'vively'); }, h);
    assert.equal(p, null, 'no participant for ' + h);
    assert.equal(w.ctx.DB.creators.length, 1, 'no record made for ' + h);
    assert.equal(w.ctx.DB.participants.length, 1);
    assert.equal(Object.keys(w.ctx.byCreator).length, 1);
  }
  assert.equal(({}).polluted, undefined, 'Object.prototype untouched');
  assert.match(SOURCE, /const reservedHandle=k=>RESERVED_KEYS\.has\(k\);/);
});

test('R1 the reason text says "no usable Instagram handle" for reserved names, and the move is refused for every column that would accept', () => {
  for (const next of ['vively', 'brand', 'accepted']) {
    const w = world({ n: 0 });
    assert.equal(w.ui.applyBoardMove(w.cp, card('constructor', 'Reserved Fake'), next), null, next);
    assert.equal(w.ctx.DB.creators.length, 0);
  }
  const w = world({ n: 0 });
  const entries = keyed(w, [card('__proto__', 'Reserved Fake')]);
  return w.ui.runBulkMove(w.cp, w.ui.planBulkMove(w.cp, entries, pick(w.ui, [entries[0].key]), 'vively'), 'vively').then((out) => {
    assert.equal(out.moved, 0); assert.equal(out.missing, 1);
    assert.match(w.calls.toasts.at(-1), /^Could not move 1 creator \(Reserved Fake\): no usable Instagram handle\. Nothing was moved\.$/);
  });
});

test('R1 bulk move: reserved handles among good ones are skipped by name, the good ones move, nothing throws', async () => {
  const w = world({ n: 2 });
  const rows = [...w.rows, card('constructor', 'Ctor Fake'), card('__proto__', 'Proto Fake'), card('toString', 'Str Fake'), card('fine_one', 'Fine One')];
  const entries = keyed(w, rows);
  const plan = w.ui.planBulkMove(w.cp, entries, pick(w.ui, entries.map((e) => e.key)), 'vively');
  const out = await w.ui.runBulkMove(w.cp, plan, 'vively');
  assert.equal(out.moved, 3); assert.equal(out.missing, 3);
  assert.match(w.calls.toasts.at(-1), /^3 creators moved to Vively accepted\. Could not move 3 creators \(Ctor Fake, Proto Fake, Str Fake\): no usable Instagram handle$/);
  assert.equal(w.ctx.DB.creators.length, 3, 'two existing and fine_one only');
  assert.ok(!w.ctx.DB.creators.some((c) => /constructor|__proto__|tostring/i.test(c.handle)));
});

test('R1 a saved workspace that already holds a "@constructor" record is not matched by a move (no participant, no new record)', () => {
  const w = world({ n: 0 });
  w.ctx.DB.creators.push({ id: 'old1', handle: '@constructor', name: 'Old Odd', followers: 5 });
  assert.equal(w.ui.applyBoardMove(w.cp, card('constructor', 'Old Odd'), 'vively'), null, 'not attached to the odd record');
  assert.equal(w.ctx.DB.participants.length, 0);
  assert.equal(w.ctx.DB.creators.length, 1);
});

test('M1 a name that starts with = + - @ tab or CR is stripped when the record is made; control and bidi characters are removed', () => {
  const names = [['=HYPERLINK("http://x.test","a")', 'HYPERLINK("http://x.test","a")'], ['+1+1', '1+1'], ['-2+3', '2+3'], ['@SUM(1)', 'SUM(1)'], ['\t=1+1', '1+1'],
    ['\r=1+1', '1+1'], ['  =  =x', 'x'], ['\u202e=1+1', '1+1'], ['Plain\u202e Name\u0007', 'Plain Name'], ['Ana-Marie', 'Ana-Marie'], ['한국 이름', '한국 이름']];
  names.forEach(([given, want], i) => {
    const w = world({ n: 0 });
    assert.ok(w.ui.applyBoardMove(w.cp, card('fake_name_' + i, given), 'vively'), given);
    const c = w.ctx.DB.creators[0];
    assert.equal(c.name, want, JSON.stringify(given));
    assert.ok(!/^[=+\-@\t\r]/.test(c.name));
  });
  const w = world({ n: 0 });
  w.ui.applyBoardMove(w.cp, card('only_marks', '=+-@'), 'vively');
  assert.equal(w.ctx.DB.creators[0].name, 'only_marks', 'a name that is nothing but marks falls back to the handle');
  const l = world({ n: 0 });
  l.ui.applyBoardMove(l.cp, card('long_one', 'x'.repeat(300)), 'vively');
  assert.equal(l.ctx.DB.creators[0].name.length, 120);
});

test('M2 followers become a whole number from 0 to 1 billion', () => {
  const cases = [[4200, 4200], ['1e999', 0], [Infinity, 0], [-Infinity, 0], [-5, 0], [NaN, 0], ['abc', 0], [null, 0], [undefined, 0], [1234.6, 1235], ['9999', 9999],
    [1e12, 1e9], [1e9, 1e9], [0.4, 0], ['1e3', 1000]];
  cases.forEach(([given, want], i) => {
    const w = world({ n: 0 });
    w.ui.applyBoardMove(w.cp, card('fol_' + i, 'Fol Fake', { followers: given }), 'vively');
    const c = w.ctx.DB.creators[0];
    assert.equal(c.followers, want, String(given));
    assert.ok(Number.isInteger(c.followers) && c.followers >= 0 && c.followers <= 1e9);
    assert.equal(JSON.parse(JSON.stringify(c)).followers, want, 'survives saving as JSON');
  });
});
