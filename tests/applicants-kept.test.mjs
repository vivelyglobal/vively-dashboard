/* The applicants table keeps what staff already loaded, in this tab only (sessionStorage).
   campaign-team.js runs against a small stand-in page; every person here is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CID = 'ca0000000000000000000001', AID = 'ab0000000000000000000001';
const SRC = fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const row = { key: 'internal-key', id: AID, instagram: '@sample', igUrl: '', fullName: 'Sample Person', email: 'sample@example.test', status: 'pending', followers: 10,
  tiktok: '', youtube: '', tiktokFollowers: null, youtubeSubscribers: null, teamFields: [], sent: false, canSend: true, brandChoice: 'none' };

/* one "visit" = one run of the script; the store object survives between visits like a tab's sessionStorage */
function visit(store, opts = {}) {
  const fetches = [], window = {};
  const sandbox = { window, location: { pathname: '/campaign/cmp_x', origin: 'https://dash.example.invalid' }, navigator: {}, confirm: () => true, setTimeout,
    encodeURIComponent, Date, Number, String, Object, Promise, Array, isNaN, RegExp, Math, JSON,
    sessionStorage: opts.blocked ? { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } }
      : { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    fetch: async (url) => {
      fetches.push(String(url));
      if (/\/applicants$/.test(url)) return opts.fail ? { ok: false, status: opts.fail, json: async () => ({ error: 'no' }) } : { ok: true, status: 200, json: async () => ({ ok: true, rows: [row] }) };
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

test('loaded applicants come back on a revisit with no new request', async () => {
  const store = {};
  const a = visit(store); a.ctx.rerender(); a.click('#apLoad'); await a.settle();
  assert.match(a.html(), /Sample Person/);
  const key = Object.keys(store).find((k) => k.startsWith('vively.applicants.'));
  assert.ok(key, 'a saved copy exists');
  const saved = JSON.parse(store[key]);
  assert.equal(saved.rows.length, 1);
  assert.ok(!('key' in saved.rows[0]), 'the internal key is not stored');
  const b = visit(store); b.ctx.rerender(); await b.settle();
  assert.match(b.html(), /Sample Person/);
  assert.match(b.html(), /Loaded \d\d:\d\d in this tab/);
  assert.match(b.html(), /Reload applicants/);
  assert.equal(b.fetches.filter((u) => /\/applicants/.test(u)).length, 0, 'no applicants request on revisit');
});

test('an old copy, another website campaign, or damaged data is not shown and is removed', async () => {
  const store = {}, key = 'vively.applicants.cmp_x';
  const put = (o) => { store[key] = JSON.stringify(o); };
  put({ at: Date.now() - 9 * 3600 * 1000, wid: CID, truncated: false, rows: [row] });
  let v = visit(store); v.ctx.rerender(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(key in store), 'old copy removed');
  put({ at: Date.now(), wid: 'cb0000000000000000000002', truncated: false, rows: [row] });
  v = visit(store); v.ctx.rerender(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(key in store), 'other campaign copy removed');
  store[key] = '{not json';
  v = visit(store); v.ctx.rerender(); assert.doesNotMatch(v.html(), /Sample Person/); assert.ok(!(key in store));
});

test('a failed reload and a sign-in ending remove the saved copy', async () => {
  const store = {};
  let v = visit(store); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.ok(Object.keys(store).length === 1);
  v = visit(store, { fail: 502 }); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.equal(Object.keys(store).length, 0, 'failed reload clears');
  v = visit(store); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  v = visit(store, { fail: 401 }); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.equal(Object.keys(store).length, 0, '401 clears');
  assert.doesNotMatch(v.html(), /Sample Person/);
});

test('blocked sessionStorage does not break loading', async () => {
  const v = visit({}, { blocked: true }); v.ctx.rerender(); v.click('#apLoad'); await v.settle();
  assert.match(v.html(), /Sample Person/);
});
