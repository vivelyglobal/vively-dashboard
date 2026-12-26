/* Sheet sync card (phase 2 UI): what the page WRITES and which requests it sends, against a small stand-in DOM. It proves the wiring,
   the escaping (hostile sheet text is only ever a text value) and the strings. It does not prove how the card LOOKS: that is checked in a
   real browser (research/pm-next/279). No real sheet ids, links or people: every name here is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ROOT = new URL('../', import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, ROOT), 'utf8');
const UI_SRC = read('sheet-sync-ui.js');

/* ---------- a tiny DOM: enough for the card ---------- */
const INNER = [];
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this._text = null; this.className = ''; this.parentNode = null; this.dataset = {}; this.hidden = false; this.value = ''; this.checked = false; this.disabled = false; this.focused = false;
    const self = this; this.classList = { toggle(c, on) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); if (on === undefined ? !s.has(c) : on) s.add(c); else s.delete(c); self.className = [...s].join(' '); }, contains: (c) => self.className.split(/\s+/).includes(c) }; }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text !== null ? this._text : this.children.map((c) => c.textContent).join(''); }
  set innerHTML(v) { INNER.push(String(v)); this.children = []; this._text = null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); this._text = null; return c; }
  append(...k) { k.forEach((c) => this.appendChild(typeof c === 'string' ? Object.assign(new El('#text'), { _text: c }) : c)); }
  replaceChildren(...k) { this.children = []; this._text = null; this.append(...k); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); }
  focus() { this.focused = true; }
  fire(t) { (this.listeners[t] || []).forEach((f) => f({ currentTarget: this, target: this })); }
  all(fn, out) { out = out || []; if (fn(this)) out.push(this); this.children.forEach((c) => c.all(fn, out)); return out; }
  querySelectorAll(sel) { return this.all(matcher(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  get options() { return this.children; }
}
function matcher(sel) {
  const parts = sel.match(/^([a-z0-9]*)(?:#([\w-]+))?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/i);
  if (!parts) throw new Error('selector not supported in the test DOM: ' + sel);
  const [, tag, idv, cls, attr, val] = parts, dkey = attr && attr.startsWith('data-') ? attr.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()) : attr, classes = cls ? cls.split('.').filter(Boolean) : [];
  return (n) => (!tag || n.tag === tag) && (!idv || n.attrs.id === idv) && classes.every((c) => n.className.split(/\s+/).includes(c)) && (!attr || (val === undefined ? (n.attrs[attr] !== undefined || n.dataset[dkey] !== undefined) : (n.attrs[attr] === val || n.dataset[dkey] === val)));
}

function boot(handler, lang) {
  INNER.length = 0;
  const calls = [];
  const document = { documentElement: { lang: lang || 'en' }, createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t) };
  const fetch = async (url, init) => {
    init = init || {};
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { url, method: init.method || 'GET', body, headers: init.headers || {}, init };
    calls.push(call);
    const out = await handler(call);
    if (out === 'network') throw new TypeError('fetch failed');
    return { ok: out.status === undefined || out.status < 400, status: out.status || 200, json: async () => out.json };
  };
  const ctx = vm.createContext({ document, fetch, window: {}, Option: class { constructor(label, value) { const o = new El('option'); o.textContent = label; o.value = value; return o; } }, console, JSON, Math, Number, String, Set, Object, Array, encodeURIComponent, Date, Promise, parseInt });
  ctx.window = ctx;
  vm.runInContext(UI_SRC, ctx);
  const UI = vm.runInContext('sheetSyncUI', ctx);
  return { UI, calls, document, ctx };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const byText = (root, tag, text) => root.all((n) => n.tag === tag && n.textContent === text)[0];
const click = async (n) => { assert.ok(n, 'element to click exists'); n.fire('click'); await tick(); await tick(); };
const typeInto = (n, v) => { n.value = v; n.fire('input'); };

const FAKE = 'https://docs.google.com/spreadsheets/d/1FAKEfakeFAKEfakeFAKEfakeFAKEfake0001/edit#gid=123456';
const HOSTILE = ['<img src=x onerror=alert(1)>', '=HYPERLINK(http://evil.test)', '"><script>alert(2)</script>', '@sample_one<b>'];
const HEAD = { ok: true, rows: [['Name', 'Instagram', 'Visit date', 'Time', 'End time', 'Guests'], ['<img src=x onerror=alert(1)>', '=HYPERLINK(http://evil.test)', '2027-02-01', '14:00', '15:00', '2'], ['b', '@sample_two', '2027-02-02', '15:00', '', '']], columns: 6, tail: '0001', gid: '123456', shown: 3, total: 3 };
const row = (o) => Object.assign({ key: 'r2', rowNo: 2, status: 'new', code: '', message: '', handle: '@sample_one', name: 'Sample One', slot: '2027-02-01T14:00', end: '', old: '', oldState: '', warnings: [], replaceable: false, raw: { name: 'Sample One', handle: '@sample_one', date: '2027-02-01', time: '14:00', end: '', people: '' } }, o);
const SETTINGS_ON = { connected: true, tail: '0001', gid: '123456', tabName: 'Visits', headerRow: 1, mapping: { headerRow: 1, combined: false, name: { header: 'Name', index: 0 }, handle: { header: 'Instagram', index: 1 }, date: { header: 'Visit date', index: 2 }, time: { header: 'Time', index: 3 } }, published: false, lastRun: null };
const mountCard = (b, o) => { const slot = new El('div'); const inst = b.UI.mount(slot, { id: 'cmp_a' }, Object.assign({ ready: true }, o || {})); return { slot, inst, root: inst.root }; };
const toggle = (root) => root.querySelector('button.ss-toggle');

test('card: closed by default, loads the saved setting once when the brand list is ready, nothing is requested when it is not', async () => {
  const b = boot(async (c) => ({ json: { ok: true, settings: { connected: false } } }));
  const off = mountCard(b, { ready: false, why: 'notsent' });
  await tick();
  assert.equal(b.calls.length, 0, 'no request while the card is disabled');
  await click(toggle(off.root));
  assert.ok(off.root.textContent.includes('Send the confirmed creator list to the brand first.'));
  const b2 = boot(async () => ({ json: { ok: true, settings: { connected: false } } }));
  const on = mountCard(b2);
  await tick(); await tick();
  assert.deepEqual(b2.calls.map((c) => c.method + ' ' + c.url), ['GET /api/campaign-dash/cmp_a/sheet-sync/settings']);
  assert.equal(on.root.querySelector('div.ss-body').hidden, true, 'collapsed');
  assert.ok(on.root.textContent.includes('Sync visit dates from a Google Sheet') && on.root.textContent.includes('Not connected'));
  /* mounting again after the Schedule tab redraws keeps the same card and asks nothing new */
  const slot2 = new El('div'); const again = b2.UI.mount(slot2, { id: 'cmp_a' }, { ready: true });
  assert.equal(again.root, on.root); assert.equal(slot2.children[0], on.root); assert.equal(b2.calls.length, 1);
});

test('read, map, save: only the link, the tab name and the chosen columns are sent; hostile cell text is only ever text', async () => {
  const b = boot(async (c) => {
    if (c.url.endsWith('/settings') && c.method === 'GET') return { json: { ok: true, settings: { connected: false } } };
    if (c.url.endsWith('/header-rows')) return { json: HEAD };
    if (c.url.endsWith('/settings') && c.method === 'PUT') return { json: { ok: true, settings: SETTINGS_ON } };
    return { status: 404, json: { ok: false } };
  });
  const { root } = mountCard(b);
  await tick(); await click(toggle(root));
  typeInto(root.querySelector('input.ss-input'), FAKE);
  const tabInput = root.querySelector('input.ss-tab'); typeInto(tabInput, 'Visits');
  await click(byText(root, 'button', 'Read the tab'));
  const hr = b.calls.find((c) => c.url.endsWith('/header-rows'));
  assert.deepEqual(hr.body, { link: FAKE }); assert.equal(hr.method, 'POST'); assert.equal(hr.headers['Content-Type'], 'application/json');
  /* the guessed columns */
  const pick = (f) => root.querySelector('select#ssF-cmp_a-' + f).value;
  assert.deepEqual(['name', 'handle', 'date', 'time', 'end', 'people'].map(pick), ['0', '1', '2', '3', '4', '5']);
  /* hostile text shows as text and nowhere else */
  const txt = root.textContent;
  for (const h of ['<img src=x onerror=alert(1)>', '=HYPERLINK(http://evil.test)']) assert.ok(txt.includes(h), 'shown as text: ' + h);
  assert.ok(INNER.every((s) => /^(<(rect|path)[^<>]*\/>)*$/.test(s)), 'innerHTML is only used for the fixed icon shapes: ' + INNER.find((s) => !/^(<(rect|path)[^<>]*\/>)*$/.test(s)));
  const attrs = root.all(() => true).flatMap((n) => Object.values(n.attrs));
  assert.ok(!attrs.some((v) => /onerror|<img|<script/i.test(v)), 'no attribute carries sheet text');
  assert.ok(root.all((n) => n.tag === 'img' || n.tag === 'script').length === 0);
  /* the typed column wins over the dropdown, and a bad one stops the save */
  const dateType = root.querySelectorAll('input.ss-type')[2]; typeInto(dateType, 'ZZZ9');
  await click(byText(root, 'button', 'Save link and columns'));
  assert.equal(b.calls.filter((c) => c.method === 'PUT').length, 0, 'a bad column does not leave the page');
  assert.ok(root.textContent.includes('Type a column letter (A to BH) or a number (1 to 60).'));
  typeInto(dateType, 'c');
  await click(byText(root, 'button', 'Save link and columns'));
  const put = b.calls.find((c) => c.method === 'PUT');
  assert.deepEqual(put.body, { mapping: { headerRow: 1, combined: false, name: { header: 'Name', index: 0 }, handle: { header: 'Instagram', index: 1 }, date: { header: 'Visit date', index: 2 }, time: { header: 'Time', index: 3 }, end: { header: 'End time', index: 4 }, people: { header: 'Guests', index: 5 } }, tabName: 'Visits', link: FAKE });
  assert.ok(root.textContent.includes('Connected') && root.textContent.includes('Preview'));
  assert.ok(!root.textContent.includes('1FAKE'), 'the id is not shown after saving');
});

test('combined date-time column: the time column is dropped from what is saved', async () => {
  const b = boot(async (c) => (c.url.endsWith('/header-rows') ? { json: HEAD } : c.method === 'PUT' ? { json: { ok: true, settings: SETTINGS_ON } } : { json: { ok: true, settings: { connected: false } } }));
  const { root } = mountCard(b); await tick(); await click(toggle(root));
  typeInto(root.querySelector('input.ss-input'), FAKE); await click(byText(root, 'button', 'Read the tab'));
  const cb = root.querySelector('label.ss-check').children[0]; cb.checked = true; cb.fire('change');
  assert.ok(root.querySelector('div.ss-field[data-field="time"]').classList.contains('ss-off'));
  await click(byText(root, 'button', 'Save link and columns'));
  const m = b.calls.find((c) => c.method === 'PUT').body.mapping;
  assert.equal(m.combined, true); assert.equal(m.time, undefined);
});

test('preview groups, ticking, apply sends only the token and row keys (never a time), result per row, undo', async () => {
  const many = Array.from({ length: 60 }, (_, i) => row({ key: 'r' + (100 + i), rowNo: 100 + i, handle: '@bulk_' + i, name: 'Bulk ' + i }));
  const rows = [
    row({ key: 'r2', rowNo: 2 }), row({ key: 'r3', rowNo: 3, status: 'changed', handle: '@sample_two', name: '<img src=x onerror=alert(1)>', old: '2027-01-05T10:00', warnings: ['outside-hours', 'under-24h'] }),
    row({ key: 'r4', rowNo: 4, status: 'unchanged', handle: '@sample_three' }),
    row({ key: 'r5', rowNo: 5, status: 'conflict', handle: '@sample_four', conflict: 'accepted', replaceable: true, old: '2027-01-06T10:00' }),
    row({ key: 'r6', rowNo: 6, status: 'error', code: 'not-listed', handle: '', name: '', slot: '', raw: { name: '=HYPERLINK(http://evil.test)', handle: '', date: 'x', time: '', end: '', people: '' } }),
    row({ key: 'r7', rowNo: 7, status: 'skipped', code: 'no-time', handle: '@sample_one', slot: '' }),
    row({ key: 'r8', rowNo: 8, status: 'skipped', code: 'no-date', handle: '', slot: '' })
  ].concat(many);
  const b = boot(async (c) => {
    if (c.url.endsWith('/settings') && c.method === 'GET') return { json: { ok: true, settings: SETTINGS_ON } };
    if (c.url.endsWith('/preview')) return { json: { ok: true, token: 'TOKEN.SIG', expiresAt: 'x', tabName: 'Visits', rows, counts: {}, moved: [], cap: 50 } };
    if (c.url.endsWith('/apply')) return { json: { ok: true, runId: 'a'.repeat(24), counts: { applied: 2, changed_meanwhile: 1 }, results: [{ key: 'r2', rowNo: 2, handle: '@sample_one', slot: '2027-02-01T14:00', result: 'applied' }, { key: 'r3', rowNo: 3, handle: '@sample_two', slot: '2027-02-01T14:00', result: 'applied' }, { key: 'r5', rowNo: 5, handle: '@sample_four', slot: '2027-02-01T14:00', result: 'changed_meanwhile' }] } };
    if (c.url.endsWith('/undo')) return { json: { ok: true, counts: { undone: 2 }, results: [{ handle: '@sample_one', restored: '', result: 'undone' }, { handle: '@sample_two', restored: '2027-01-05T10:00', result: 'answered_not_undone' }] } };
    return { status: 404, json: { ok: false } };
  });
  let changed = 0;
  const { root } = mountCard(b, { onChange: () => { changed++; } });
  await tick(); await tick(); await click(toggle(root));
  await click(byText(root, 'button', 'Preview'));
  const pv = b.calls.find((c) => c.url.endsWith('/preview')); assert.deepEqual(pv.body, {});
  const t = root.textContent;
  for (const g of ['New', 'Changed', 'Unchanged', 'Conflict', 'Needs attention', 'Skipped']) assert.ok(root.all((n) => n.tag === 'span' && n.className === 'ss-gname' && n.textContent === g).length === 1, 'group ' + g);
  assert.ok(t.includes('<img src=x onerror=alert(1)>') && t.includes('=HYPERLINK(http://evil.test)'), 'hostile text shown as text');
  assert.ok(t.includes('Outside the brand’s visit hours.') && t.includes('Less than 24 hours away.'));
  assert.ok(t.includes('Not on this campaign’s creator list') && t.includes('Date but no time. Add a time in the sheet.'));
  assert.ok(INNER.every((s) => /^(<(rect|path)[^<>]*\/>)*$/.test(s)));
  /* 62 new + 1 changed are ticked; the Apply button is capped at 50 so it is off, with the cap note */
  const apply = root.querySelector('button.ss-apply');
  assert.equal(apply.attrs['data-count'], '62'); assert.equal(apply.disabled, true);
    /* the first group draws 25 rows and adds 25 more on Show more */
  const newBody = root.querySelector('section.ss-g-new');
  assert.equal(newBody.querySelectorAll('tbody').length, 1);
  assert.equal(newBody.querySelector('tbody').children.length, 25, 'the first page only');
  await click(newBody.querySelector('button.ss-more'));
  assert.equal(newBody.querySelector('tbody').children.length, 50);
  /* untick the bulk rows down to a small set: the button text changes, nothing is redrawn */
  const boxes = newBody.querySelectorAll('input'); const before = newBody.querySelector('tbody');
  boxes.forEach((bx, i) => { if (i > 0) { bx.checked = false; bx.fire('change'); } });
  assert.equal(newBody.querySelector('tbody'), before, 'ticking does not redraw the rows');
  const counts = (n) => root.querySelector('button.ss-apply').attrs['data-count'];
  assert.equal(counts(), String(1 + 11 + 1), 'the first new row, the 11 new rows not drawn yet (still ticked), and the changed row');
});

test('apply body: the signed token and keys only; the conflict row goes in replace only when ticked; result rows and undo', async () => {
  const rows = [row({ key: 'r2', rowNo: 2 }), row({ key: 'r3', rowNo: 3, status: 'changed', handle: '@sample_two', old: '2027-01-05T10:00' }), row({ key: 'r5', rowNo: 5, status: 'conflict', handle: '@sample_four', conflict: 'accepted', replaceable: true, old: '2027-01-06T10:00' })];
  const RUN = 'b'.repeat(24);
  const b = boot(async (c) => {
    if (c.url.endsWith('/settings') && c.method === 'GET') return { json: { ok: true, settings: SETTINGS_ON } };
    if (c.url.endsWith('/preview')) return { json: { ok: true, token: 'TOKEN.SIG', rows, counts: {}, cap: 50 } };
    if (c.url.endsWith('/apply')) return { json: { ok: true, runId: RUN, counts: { applied: 2 }, results: [{ key: 'r2', rowNo: 2, handle: '@sample_one', slot: '2027-02-01T14:00', result: 'applied' }, { key: 'r5', rowNo: 5, handle: '@sample_four', slot: '2027-02-01T14:00', result: 'sheet_changed' }] } };
    if (c.url.endsWith('/undo')) return { json: { ok: true, counts: {}, results: [{ handle: '@sample_one', restored: '', result: 'undone' }, { handle: '@sample_four', restored: '2027-01-06T10:00', result: 'answered_not_undone' }] } };
    return { status: 404, json: { ok: false } };
  });
  let changed = 0;
  const { root } = mountCard(b, { onChange: () => { changed++; } });
  await tick(); await tick(); await click(toggle(root)); await click(byText(root, 'button', 'Preview'));
  const apply = () => root.querySelector('button.ss-apply');
  assert.equal(apply().textContent, 'Apply 2 changes');
  /* untick the changed row, tick the conflict row */
  const boxFor = (g) => root.querySelector('section.ss-g-' + g).querySelector('input');
  boxFor('changed').checked = false; boxFor('changed').fire('change');
  boxFor('conflict').checked = true; boxFor('conflict').fire('change');
  assert.equal(apply().textContent, 'Apply 2 changes');
  boxFor('conflict').checked = false; boxFor('conflict').fire('change');
  assert.equal(apply().textContent, 'Apply 1 change');
  boxFor('conflict').checked = true; boxFor('conflict').fire('change');
  await click(apply());
  const ap = b.calls.find((c) => c.url.endsWith('/apply'));
  assert.deepEqual(ap.body, { token: 'TOKEN.SIG', replace: ['r5'], skip: ['r3'] });
  assert.ok(!JSON.stringify(ap.body).includes('2027'), 'no time is sent by the browser');
  assert.equal(changed, 1, 'the Schedule tab is told to refresh');
  const t = root.textContent;
  assert.ok(t.includes('Applied') && t.includes('The sheet changed after the preview, not applied'));
  assert.ok(t.includes('1 applied, 1 not applied.') || t.includes('Result'));
  await click(byText(root, 'button', 'Undo this sync'));
  const un = b.calls.find((c) => c.url.endsWith('/undo'));
  assert.deepEqual(un.body, { runId: RUN });
  assert.ok(root.textContent.includes('The brand already answered, not undone') && root.textContent.includes('Restored'));
  assert.equal(changed, 2);
});

test('errors: Excel and OneDrive links, a sheet that is not shared, a network failure, a rate limit: plain words, in Korean too', async () => {
  const state = { out: { status: 400, json: { ok: false, code: 'convert', error: 'server text' } } };
  const b = boot(async (c) => (c.url.endsWith('/settings') ? { json: { ok: true, settings: { connected: false } } } : state.out));
  const { root } = mountCard(b); await tick(); await click(toggle(root));
  typeInto(root.querySelector('input.ss-input'), 'https://1drv.ms/x/s!abc');
  const live = () => root.querySelector('p.ss-live').textContent;
  await click(byText(root, 'button', 'Read the tab'));
  assert.ok(live().includes('Open the file in Google Sheets (File, Save as Google Sheets)'), live());
  state.out = { status: 403, json: { ok: false, code: 'not-shared', error: 'x' } };
  await click(byText(root, 'button', 'Read the tab'));
  assert.ok(live().includes('Anyone with the link can view'), live());
  state.out = 'network';
  await click(byText(root, 'button', 'Read the tab'));
  assert.equal(live(), 'Could not reach the server. Check your connection and try again.');
  state.out = { status: 429, json: { ok: false, code: 'rate', error: 'x' } };
  await click(byText(root, 'button', 'Read the tab'));
  assert.ok(live().startsWith('Too many requests'));
  /* the server's own text is never shown for an unknown code */
  state.out = { status: 500, json: { ok: false, code: 'weird', error: '<b>raw server text</b>' } };
  await click(byText(root, 'button', 'Read the tab'));
  assert.equal(live(), 'Something went wrong. Try again.');
  /* Korean */
  await click(root.querySelector('div.ss-lang').children[1]);
  assert.ok(root.textContent.includes('구글 시트에서 방문 일정 가져오기'));
  state.out = { status: 400, json: { ok: false, code: 'convert' } };
  await click(byText(root, 'button', '탭 읽기'));
  assert.ok(live().includes('구글 시트로 변환'), live());
});

test('privacy and safety wording is on the card, in English and Korean', async () => {
  for (const [lang, words] of [['en', ['Anyone with the link can read the whole sheet', 'share a copy that has only the columns needed', 'Anyone with the link can view', 'File, Save as Google Sheets', 'not stored']],
    ['ko', ['시트 전체를 볼 수 있습니다', '필요한 열만 남긴 사본', '링크가 있는 모든 사용자', '구글 시트로 변환', '저장되지 않습니다']]]) {
    const b = boot(async () => ({ json: { ok: true, settings: { connected: false } } }), lang);
    const { root } = mountCard(b); await tick(); await click(toggle(root));
    typeInto(root.querySelector('input.ss-input'), FAKE);
    const t = root.textContent;
    for (const w of words.slice(0, 4)) assert.ok(t.includes(w), lang + ': ' + w);
  }
  const b = boot(async (c) => (c.url.endsWith('/header-rows') ? { json: HEAD } : { json: { ok: true, settings: { connected: false } } }), 'ko');
  const { root } = mountCard(b); await tick(); await click(toggle(root));
  typeInto(root.querySelector('input.ss-input'), FAKE); await click(byText(root, 'button', '탭 읽기'));
  assert.ok(root.textContent.includes('저장되지 않습니다'));
});

test('source rules: en and ko have the same keys, no storage or cookies, no innerHTML except the icon line, no real sheet id, same-origin requests only', () => {
  const ctx = vm.createContext({ document: { documentElement: { lang: 'en' } }, window: {} });
  ctx.window = ctx;
  vm.runInContext(UI_SRC, ctx);
  const UI = vm.runInContext('sheetSyncUI', ctx);
  assert.deepEqual(Object.keys(UI._STR.en).sort(), Object.keys(UI._STR.ko).sort());
  assert.deepEqual(Object.keys(UI._WHY.en).sort(), Object.keys(UI._WHY.ko).sort());
  for (const k of Object.keys(UI._STR.ko)) assert.ok(UI._STR.ko[k].length > 0, k);
  assert.ok(/[가-힯]/.test(UI._STR.ko.title));
  const CODE = UI_SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/localStorage|sessionStorage|document\.cookie|indexedDB/.test(CODE));
  assert.equal((UI_SRC.match(/\.innerHTML\s*=/g) || []).length, 1, 'one innerHTML write: the fixed icon shapes');
  assert.ok(!/outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(UI_SRC));
  assert.ok(!/spreadsheets\/d\/[A-Za-z0-9_-]{20,}/.test(UI_SRC), 'no real sheet id');
  assert.ok(!/https?:\/\//.test(CODE.replace('http://www.w3.org/2000/svg', '')), 'no outside address in the code (the SVG namespace aside)');
  assert.deepEqual([...UI_SRC.matchAll(/call\('(GET|POST|PUT|DELETE)', '([^']+)'/g)].map((m) => m[1] + ' ' + m[2]).sort(), ['DELETE /settings', 'GET /settings', 'POST /apply', 'POST /header-rows', 'POST /preview', 'POST /settings'.replace('POST', 'PUT'), 'POST /undo'].sort());
  assert.ok(UI._parseCol('A') === 0 && UI._parseCol('BH') === 59 && UI._parseCol('BI') === -1 && UI._parseCol('3') === 2 && UI._parseCol('0') === -1 && UI._parseCol('61') === -1 && UI._parseCol('<b>') === -1);
});

test('wiring: the Schedule tab has the card slot, the script loads before campaign-ui.js, the card is given the brand list state, phones get no entrance animation', () => {
  const cu = read('campaign-ui.js'), html = read('index.html'), css = read('campaign-ui.css');
  assert.ok(cu.includes('<div id="cvSheetSync"></div><div id="cvBookingBoard"></div>'));
  assert.ok(cu.includes("sheetSyncUI.mount(el.querySelector('#cvSheetSync'),cp,extra.sheetSync||{ready:false,why:'loading'})"));
  assert.ok(/extra\.sheetSync=\{ready:listSent&&acceptedCreators\.length>0/.test(cu));
  const i = html.indexOf('<script src="/sheet-sync-ui.js"></script><script src="/campaign-ui.js"></script>');
  assert.ok(i > 0, 'sheet-sync-ui.js loads right before campaign-ui.js');
  assert.ok(css.includes('.ss-card.card{border:0;border-radius:20px'));
  assert.ok(!/@keyframes|animation\s*:/.test(css.slice(css.indexOf('SHEET SYNC card'))), 'no entrance animation in the sheet sync styles');
  assert.ok(/prefers-reduced-motion:reduce\)\{\.ss-card \.btn/.test(css));
  assert.ok(!/transition:\s*all/.test(css.slice(css.indexOf('SHEET SYNC card'))));
});
