import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/* Setup > Import creators CSV (index.html, importCreatorsCsv), research/pm-next/290 and 291. The page's own functions are cut
   out of index.html and run in a vm with stubs for the browser pieces. The old copy in src/ is a separate, older mirror and is
   not tested here. Fake names only. */
const PAGE = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cut = (kind, name) => { const a = PAGE.indexOf(kind + ' ' + name); const i = PAGE.indexOf('\n}\n', a); return PAGE.slice(a, i + 3); };
const RESERVED_CODE = PAGE.match(/const RESERVED_HANDLE_KEYS = .*;\n/)[0] + PAGE.match(/function isReservedHandleKey.*\n/)[0];
const CODE = RESERVED_CODE + ['function normHandle', 'function tierOf', 'function findCreatorByHandle', 'function duplicateCreatorGroups', 'function mergeDuplicateCreators',
  'async function importCreatorsCsv', 'function workspaceNotReadyText'].map((k) => { const [kind, ...rest] = k.split(' '); return cut(kind === 'async' ? 'async function' : kind, rest.join(' ').replace(/^function /, '')); }).join('\n');

function world({ ready = true, saveResult = { ok: true }, existing = [] } = {}) {
  let ids = 0;
  const creators = existing.map((h, i) => ({ id: 'e' + i, handle: h, name: 'Existing ' + i, followers: 100, platform: 'Instagram', categories: [], languages: [], tags: [] }));
  const log = { toasts: [], saves: [], renders: 0, afterSave: [] };
  const ctx = vm.createContext({
    DB: { creators, participants: [], campaigns: [] }, byCreator: Object.fromEntries(creators.map((c) => [c.id, c])),
    STAGE_IDX: {}, newId: (k) => k + (++ids), recomputeCreatorStats: () => {},
    richness: (c) => (c.followers ? 10 : 0) + (c.email ? 2 : 0),
    SERVER: ready ? { loadedOk: true, configured: true, revision: 2, status: 'idle' } : { loadedOk: false, configured: null, revision: 0, status: 'idle' },
    toast: (m) => log.toasts.push(m), render: () => { log.renders++; },
    serverSave: async (o) => { log.saves.push(o); return saveResult; },
    toastAfterSave: (what, r) => log.toasts.push(r && r.ok && r.reason !== 'unchanged' ? what + ' — saved' : what + ' — NOT SAVED (' + (r && r.reason) + ')')
  });
  vm.runInContext(CODE, ctx);
  const file = (csv) => ({ target: { files: [{ text: async () => csv }], value: 'x.csv' } });
  return { ctx, log, creators: () => ctx.DB.creators, file };
}
const CSV = 'handle,name,followers,email\n';

test('the report counts new creators and already-existing ones separately, the way the database ends up', async () => {
  const w = world({ existing: ['@fake_a'] });
  await w.ctx.importCreatorsCsv(w.file(CSV + 'fake_a,Fake A,10,\nFAKE_A.,Fake A again,10,\nnew_b,New B,20,\nnew_b,New B twice,20,\n@new_c,New C,30,\nhttps://www.instagram.com/new_d/,New D,40,\n'));
  assert.equal(w.creators().length, 4, 'fake_a, new_b, new_c, new_d: duplicates merged');
  assert.deepEqual(w.log.toasts, ['3 new creators imported, 3 already in the database (merged) — saved']);
  assert.equal(w.log.renders, 1);
});

test('one new creator reads "1 new creator", and nothing new reads 0 with the already-saved wording the page gives', async () => {
  const a = world();
  await a.ctx.importCreatorsCsv(a.file(CSV + 'solo_fake,Solo Fake,5,\n'));
  assert.deepEqual(a.log.toasts, ['1 new creator imported — saved']);
  const b = world({ existing: ['@solo_fake'], saveResult: { ok: true, reason: 'unchanged' } });
  await b.ctx.importCreatorsCsv(b.file(CSV + 'solo_fake,Solo Fake,5,\n'));
  assert.deepEqual(b.log.toasts, ['0 new creators imported, 1 already in the database (merged) — NOT SAVED (unchanged)'], 'the stub marks "unchanged" distinctly; the real toastAfterSave says Already saved');
});

test('the import is saved to the server and the real result is shown: a refused save is not reported as plain success', async () => {
  const w = world({ saveResult: { ok: false, reason: 'conflict' } });
  await w.ctx.importCreatorsCsv(w.file(CSV + 'late_fake,Late Fake,5,\n'));
  assert.equal(w.log.saves.length, 1); assert.equal(w.log.saves[0].silent, true);
  assert.deepEqual(w.log.toasts, ['1 new creator imported — NOT SAVED (conflict)']);
  assert.match(PAGE, /toastAfterSave\(summary, await serverSave\(\{ silent: true \}\)\);/, 'the page uses the real toastAfterSave');
});

test('before the saved workspace has loaded nothing is imported, nothing is saved, and the person is told', async () => {
  const w = world({ ready: false });
  const ev = w.file(CSV + 'early_fake,Early Fake,5,\n');
  await w.ctx.importCreatorsCsv(ev);
  assert.equal(w.creators().length, 0);
  assert.equal(w.log.saves.length, 0); assert.equal(w.log.renders, 0);
  assert.deepEqual(w.log.toasts, ['Still loading the saved workspace, try again in a moment']);
  assert.equal(ev.target.value, '', 'the file box is cleared so the same file can be chosen again');
  w.ctx.SERVER.loadedOk = true;
  await w.ctx.importCreatorsCsv(w.file(CSV + 'early_fake,Early Fake,5,\n'));
  assert.equal(w.creators().length, 1);
});

test('imported rows carry only what the file had: no invented phone, a clean handle, and a second import adds nothing', async () => {
  const w = world();
  await w.ctx.importCreatorsCsv(w.file(CSV + 'twice_fake,Twice Fake,5,\n'));
  await w.ctx.importCreatorsCsv(w.file(CSV + 'twice_fake,Twice Fake,5,\n'));
  assert.equal(w.creators().length, 1);
  assert.ok(!('phone' in w.creators()[0]));
  assert.equal(w.log.toasts.at(-1), '0 new creators imported, 1 already in the database (merged) — saved');
});

/* ---- security review 292 (R1, M1, M2). Fake names only. ---- */
test('R1 import: rows whose handle is "constructor", "__proto__", "toString" ... make no record, nothing throws, the report says how many were skipped', async () => {
  const w = world({ existing: ['@fake_a'] });
  await assert.doesNotReject(() => w.ctx.importCreatorsCsv(w.file(CSV + 'constructor,Odd One,5,\n__proto__,Odd Two,5,\nToString,Odd Three,5,\n@hasOwnProperty,Odd Four,5,\nfine_fake,Fine Fake,9,\n')));
  assert.deepEqual(w.creators().map((c) => c.handle), ['@fake_a', '@fine_fake']);
  assert.deepEqual(w.log.toasts, ['1 new creator imported, 4 skipped (no usable handle) — saved']);
  assert.equal(({}).polluted, undefined);
  /* all odd: nothing made, still saves nothing new and says so */
  const z = world();
  await z.ctx.importCreatorsCsv(z.file(CSV + 'constructor,Odd One,5,\n'));
  assert.equal(z.creators().length, 0);
  assert.match(z.log.toasts.at(-1), /^0 new creators imported, 1 skipped \(no usable handle\)/);
});

test('R1 a saved workspace that already holds odd records: the duplicate finder, merge and import all work, and merge folds two such records into one', async () => {
  const w = world({ existing: ['@constructor', '@Constructor.', '@__proto__', '@toString', '@fake_a'] });
  let groups;
  assert.doesNotThrow(() => { groups = w.ctx.duplicateCreatorGroups(); });
  assert.equal(JSON.stringify(groups.map((g) => [g.key, g.list.length])), '[["constructor",2]]');
  assert.doesNotThrow(() => w.ctx.mergeDuplicateCreators());
  assert.equal(w.creators().length, 4, 'the two "constructor" records became one; the others stay');
  await assert.doesNotReject(() => w.ctx.importCreatorsCsv(w.file(CSV + 'fake_a,Fake A,10,\nnew_fake,New Fake,3,\n')));
  assert.equal(w.creators().length, 5);
  assert.equal(w.ctx.duplicateCreatorGroups().length, 0);
  /* the grouping object has no prototype and is not polluted */
  assert.equal(({}).constructor, Object); assert.equal(({}).toString, Object.prototype.toString);
});

test('R1 the Settings duplicates panel reads the groups through the same function, and the groups have no prototype in the page source', () => {
  assert.match(PAGE, /const groups = Object\.create\(null\);/);
  assert.match(PAGE, /const dupGroups = duplicateCreatorGroups\(\);/);
});

test('M1 import: a name that starts with = + - @ is stripped when the creator is made; control characters go', async () => {
  const w = world();
  await w.ctx.importCreatorsCsv(w.file(CSV + 'f_one,=1+1,5,\nf_two,+cmd,5,\nf_three,-2+3,5,\nf_four,@SUM(1),5,\nf_five,\t=x,5,\nf_six,Plain\u202e Name,5,\nf_seven,=+-@,5,\nf_eight,,5,\n'));
  assert.deepEqual(w.creators().map((c) => c.name), ['1+1', 'cmd', '2+3', 'SUM(1)', 'x', 'Plain Name', 'f_seven', 'f_eight']);
});

test('M2 import: followers are a whole number from 0 to 1 billion', async () => {
  const w = world();
  await w.ctx.importCreatorsCsv(w.file(CSV + 'g_a,A,1e999,\ng_b,B,-5,\ng_c,C,12.6,\ng_d,D,abc,\ng_e,E,99999999999,\ng_f,F,1500,\n'));
  assert.deepEqual(w.creators().map((c) => c.followers), [0, 0, 13, 0, 1e9, 1500]);
  assert.ok(w.creators().every((c) => Number.isInteger(c.followers)));
  assert.equal(JSON.parse(JSON.stringify(w.creators()[0])).followers, 0, 'no Infinity turning into null when saved');
});
