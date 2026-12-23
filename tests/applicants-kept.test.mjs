/* The applicants table keeps what staff already loaded, in this tab only (sessionStorage), and
   shows it again only after the server answers view-saved (which records the view and sends no rows).
   campaign-team.js runs against a small stand-in page; every person here is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CID = 'ca0000000000000000000001', AID = 'ab0000000000000000000001';
const KEY = 'vively.applicants.v2.cmp_x';
const SRC = fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const row = { key: 'internal-key', id: AID, instagram: '@sample', igUrl: '', fullName: 'Sample Person', email: 'sample@example.test', status: 'pending', followers: 10,
  tiktok: '', youtube: '', tiktokFollowers: null, youtubeSubscribers: null, teamFields: [], sent: false, canSend: true, brandChoice: 'none', slot: '', heldSlot: '' };

/* one "visit" = one run of the script; `store` survives between visits like a tab's sessionStorage.
   opts: staff (id the server reports), saved (status for view-saved, or 'net' for a network error), fail (status for the applicants load), blocked, wid */
function visit(store, opts = {}) {
  const fetches = [], window = {}, staff = opts.staff || 'staffaaaaaaaaaaaa';
  const sandbox = { window, location: { pathname: '/campaign/cmp_x', origin: 'https://dash.example.invalid' }, navigator: {}, confirm: () => true, setTimeout,
    encodeURIComponent, Date, Number, String, Object, Promise, Array, isNaN, RegExp, Math, JSON,
    sessionStorage: opts.blocked ? { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } }
      : { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    fetch: async (url) => {
      fetches.push(String(url));
      if (/\/applicants\/view-saved$/.test(url)) {
        if (opts.saved === 'net') throw new Error('offline');
        const st = opts.saved || 200;
        return { ok: st === 200, status: st, json: async () => (st === 200 ? { ok: true, staff } : { error: 'no' }) };
      }
      if (/\/applicants$/.test(url)) return opts.fail ? { ok: false, status: opts.fail, json: async () => ({ error: 'no' }) } : { ok: true, status: 200, json: async () => ({ ok: true, staff, rows: [row] }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    } };
  vm.runInContext(SRC, vm.createContext(sandbox));
  let html = '', handlers = {};
  const el = (key) => ({ addEventListener: (t, fn) => { handlers[key] = fn; }, getAttribute: () => '' });
  const root = { querySelector: (s) => (html.includes('id="' + s.slice(1) + '"') ? el(s) : null), querySelectorAll: () => [] };
  const ctx = { esc, data: { campaign: { websiteCampaignId: opts.wid || CID, headcount: 1 }, selection: null }, safeUrl: () => '', icon: () => '', announce() {},
    rerender: () => { html = window.VivelyTeam.applicantsHtml(ctx); handlers = {}; window.VivelyTeam.bindApplicants(root, ctx); } };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { ctx, fetches, settle, html: () => html, click: (id) => handlers[id]() };
}
const put = (store, o) => { store[KEY] = JSON.stringify(Object.assign({ v: 2, at: Date.now(), wid: CID, staff: 'staffaaaaaaaaaaaa', truncated: false, rows: [row] }, o)); };
const saw = (v) => v.fetches.filter((u) => /\/applicants\/view-saved$/.test(u)).length;

test('loaded applicants come back on a revisit after view-saved answers ok, with no applicants request', async () => {
  const store = {};
  const a = visit(store); a.ctx.rerender(); a.click('#apLoad'); await a.settle();
  assert.match(a.html(), /Sample Person/);
  const saved = JSON.parse(store[KEY]);
  assert.equal(saved.rows.length, 1); assert.equal(saved.staff, 'staffaaaaaaaaaaaa');
  assert.ok(!('key' in saved.rows[0]), 'the internal key is not stored');
  const b = visit(store); b.ctx.rerender();
  assert.doesNotMatch(b.html(), /Sample Person/, 'nothing shown before the server answers');
  await b.settle();
  assert.equal(saw(b), 1, 'one view-saved call');
  assert.match(b.html(), /Sample Person/); assert.match(b.html(), /Loaded \d\d:\d\d in this tab/); assert.match(b.html(), /Reload applicants/);
  assert.equal(b.fetches.filter((u) => /\/applicants$/.test(u)).length, 0, 'no applicants request on revisit');
});

test('view-saved refused (401, 403, 502) or unreachable: the copy is removed and Load applicants shows', async () => {
  for (const saved of [401, 403, 502, 'net']) {
    const store = {}; put(store, {});
    const v = visit(store, { saved }); v.ctx.rerender(); await v.settle();
    assert.doesNotMatch(v.html(), /Sample Person/, String(saved)); assert.ok(!(KEY in store), 'removed on ' + saved);
    assert.match(v.html(), /Load applicants/);
  }
});

test('a copy saved by another staff account is not shown and is removed', async () => {
  const store = {}; put(store, { staff: 'staffbbbbbbbbbbbb' });
  const v = visit(store); v.ctx.rerender(); await v.settle();
  assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(KEY in store));
  const noId = {}; put(noId, { staff: '' });
  const w = visit(noId); w.ctx.rerender(); await w.settle();
  assert.equal(saw(w), 0, 'a copy with no account id is dropped without a call'); assert.ok(!(KEY in noId));
});

test('keep time is 2 hours: 1h59 shows, 2h01 does not; other campaign and damaged data are removed', async () => {
  let store = {}; put(store, { at: Date.now() - (2 * 3600 - 60) * 1000 });
  let v = visit(store); v.ctx.rerender(); await v.settle(); assert.match(v.html(), /Sample Person/);
  store = {}; put(store, { at: Date.now() - (2 * 3600 + 60) * 1000 });
  v = visit(store); v.ctx.rerender(); await v.settle(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(KEY in store)); assert.equal(saw(v), 0);
  store = {}; put(store, { wid: 'cb0000000000000000000002' });
  v = visit(store); v.ctx.rerender(); await v.settle(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(KEY in store));
  store = { [KEY]: '{not json' };
  v = visit(store); v.ctx.rerender(); await v.settle(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(KEY in store));
});

test('a failed reload and a sign-in ending remove the saved copy', async () => {
  const store = {};
  let v = visit(store); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.ok(KEY in store);
  v = visit(store, { fail: 502 }); v.ctx.rerender(); await v.settle(); v.click('#apLoad'); await v.settle();
  assert.ok(!(KEY in store), 'failed reload clears');
  v = visit(store); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  v = visit(store, { fail: 401 }); v.ctx.rerender(); await v.settle(); v.click('#apLoad'); await v.settle();
  assert.ok(!(KEY in store), '401 clears'); assert.doesNotMatch(v.html(), /Sample Person/);
});

test('blocked sessionStorage does not break loading', async () => {
  const v = visit({}, { blocked: true }); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.match(v.html(), /Sample Person/);
});

test('a copy saved under the old key or without the shape version is never shown', async () => {
  const store = {};
  store['vively.applicants.cmp_x'] = JSON.stringify({ at: Date.now(), wid: CID, staff: 'staffaaaaaaaaaaaa', truncated: false, rows: [row] });
  const a = visit(store); a.ctx.rerender(); await a.settle();
  assert.equal(saw(a), 0, 'old key is not even looked at'); assert.doesNotMatch(a.html(), /Sample Person/);
  put(store, { v: 1 });
  const b = visit(store); b.ctx.rerender(); await b.settle();
  assert.doesNotMatch(b.html(), /Sample Person/); assert.ok(!(KEY in store), 'the stale copy is removed');
});

test('saved rows without slot fields trigger one fresh read, once', async () => {
  const store = {};
  const old = Object.assign({}, row); delete old.slot; delete old.heldSlot;
  put(store, { rows: [old] });
  const v = visit(store); v.ctx.rerender(); await v.settle();
  assert.equal(v.fetches.filter((u) => /\/applicants$/.test(u)).length, 1, 'one fresh read');
  assert.match(v.html(), /Sample Person/);
  assert.equal(JSON.parse(store[KEY]).rows[0].slot, '', 'the stored copy now has the fields');
  const w = visit(store); w.ctx.rerender(); await w.settle();
  assert.equal(w.fetches.filter((u) => /\/applicants$/.test(u)).length, 0, 'current rows: no extra read');
});

test('visit time column: active time normal; held time greyed with its reason; nothing otherwise', async () => {
  const store = {};
  const rows = [Object.assign({}, row, { id: AID, slot: '2027-01-05T13:30', slotBy: 'staff', sent: true, brandChoice: 'accept' }),
    Object.assign({}, row, { id: 'ab0000000000000000000002', fullName: 'Held One', heldSlot: '2027-01-06T10:00', heldState: 'reopened' }),
    Object.assign({}, row, { id: 'ab0000000000000000000003', fullName: 'Held Two', heldSlot: '2027-01-07T11:00', heldState: 'not_accepted' })];
  put(store, { rows });
  const v = visit(store); v.ctx.rerender(); await v.settle();
  const h = v.html();
  assert.match(h, /2027-01-05 13:30 KST \(by staff\)/);
  assert.match(h, /data-held-slot="reopened"[^>]*>2027-01-06 10:00 KST \(held \(list reopened\)\)/);
  assert.match(h, /data-held-slot="not_accepted"[^>]*>2027-01-07 11:00 KST \(held \(brand has not accepted yet\)\)/);
});
