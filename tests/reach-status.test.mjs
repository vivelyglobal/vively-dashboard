/* Creator reach, round 2 (feat/reach-status): the staff Performance sync shows WHY reach rows were hidden (counts per rule, never values or handles),
   and the reader accepts the few safe variants a bot is likely to write. Fixtures only: invented handles, a fake sheet, no network, no database. */
import './helpers/browser-shim.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import * as V from '../src/views/socialOverview.js';
const require = createRequire(import.meta.url);
const R = require('../server/creator-reach.js');
const P = require('../server/perf-sync.js');

const c = (v) => (v == null ? null : { v });
const D = (y, m, d) => ({ v: 'Date(' + y + ',' + (m - 1) + ',' + d + ')' });
const NOW = new Date('2026-12-27T10:00:00Z');
const TODAY = '2026-12-27';
const T = D(2026, 12, 26);

/* ---------- 1. the parser counts every rule, and keeps no value ---------- */
test('S1 parse: a count per rule (bad handle, bad number, over cap, bad date, no views, future, stale) plus complete/incomplete/superseded; values and handles never appear', () => {
  const rows = [
    [c('@demo_quill'), c(300), c(200), c(100), c(3), T],                     /* kept, complete */
    [c('sample_two'), c(300), c(200), null, c(2), T],                        /* kept, incomplete (2 views): invisible to a brand */
    [c('demo_quill'), c(310), c(210), c(110), c(3), D(2026, 12, 25)],        /* older reading of the same handle: superseded */
    [c('not a handle!'), c(1), c(2), c(3), c(3), T],                         /* bad handle */
    [c('sample_text'), c('12.5K'), c(2), c(3), c(3), T],                     /* bad number */
    [c('sample_huge'), c(987654321), c(2), c(3), c(3), T],                   /* over cap */
    [c('sample_nodate'), c(1), c(2), c(3), c(3), c('27/12/2026')],           /* bad date */
    [c('sample_noviews'), null, null, null, c(0), T],                        /* no views */
    [c('sample_future'), c(1), c(2), c(3), c(3), D(2026, 12, 31)],           /* future */
    [c('sample_old'), c(1), c(2), c(3), c(3), D(2026, 1, 5)]                 /* stale */
  ];
  const out = R.parseReachRows(rows, { today: TODAY });
  assert.equal(out.rows, 10);
  assert.deepEqual(out.reasons, { badHandle: 1, badNumber: 1, overCap: 1, badDate: 1, noViews: 1, future: 1, stale: 1 });
  assert.equal(out.entries.length, 2);
  assert.equal(out.complete, 1); assert.equal(out.incomplete, 1); assert.equal(out.superseded, 1);
  /* the old totals keep their meaning: implausible = bad number + over cap + future */
  assert.equal(out.dropped, 7); assert.equal(out.stale, 1); assert.equal(out.implausible, 3);
  const counts = JSON.stringify({ r: out.reasons, a: out.rows, b: out.complete });
  assert.ok(!/987654321|12\.5K|27\/12\/2026|sample_/.test(counts), counts);
});

/* ---------- 2. dates: ISO only, plus the sheet's own date cell ---------- */
test('S2 dates: YYYY-MM-DD, ISO datetime (Z, offset, space), and the sheet date cell are read; every other spelling is refused', () => {
  const ok = ['Date(2026,11,27)', 'Date(2026,11,27,10,30,0)', '2026-12-27', ' 2026-12-27 ', '2026-12-27T10:30:00Z', '2026-12-27T10:30:00.123Z',
    '2026-12-27T10:30:00+09:00', '2026-12-27T10:30:00-0500', '2026-12-27 10:30:00', '2026-12-27T10:30'];
  ok.forEach((s) => assert.equal(R.dayOf(c(s)), '2026-12-27', s));
  const no = ['27/12/2026', '12/27/2026', 'Dec 27, 2026', '27 Dec 2026', '2026/12/27', '2026.12.27', '27-12-2026', '2026-13-01', '2026-02-30',
    '2019-12-27', '2101-01-01', 'today', '', '=2026-12-27', '2026-12-27; DROP', '20261227'];
  no.forEach((s) => assert.equal(R.dayOf(c(s)), '', JSON.stringify(s)));
  assert.equal(R.dayOf(c(46383)), '', 'a bare serial number is refused');
  assert.equal(R.dayOf(null), '');
});

/* ---------- 3. numbers ---------- */
test('S3 view counts: plain whole numbers, thousands commas and a trailing .0 are read; k/M suffixes, decimals, spaces and dots-as-thousands are refused (never guessed)', () => {
  [['1234', 1234], ['1,234', 1234], ['1,234,567', 1234567], ['12345.0', 12345], ['12345.00', 12345], [' 77 ', 77]].forEach(([s, n]) => assert.equal(R.strictCount(c(s)), n, s));
  ['12.3K', '1.2M', '12k', '12 345', '1.234', '1.234.567', '12.5', '12,34', '1,2345', '0', '-5', '1e3', '12 views', '١٢٣', '=1+1', '12345.5'].forEach((s) => assert.equal(R.strictCount(c(s)), null, s));
});

/* ---------- 4. handles ---------- */
test('S4 handles: an Instagram profile link is reduced to its handle; post links, other sites, look-alike hosts, deeper paths and formulas are refused', () => {
  [['https://www.instagram.com/Demo_Quill/', 'demo_quill'], ['instagram.com/demo_quill', 'demo_quill'], ['http://m.instagram.com/demo.q/?hl=en', 'demo.q'],
    ['https://instagram.com/demo_quill?igsh=abc', 'demo_quill'], ['  @Demo_Quill ', 'demo_quill'], ['@demo_quill', 'demo_quill']]
    .forEach(([s, h]) => assert.equal(R.handleKey(c(s)), h, s));
  ['https://instagram.com/p/AbC123/', 'https://www.instagram.com/reel/AbC/', 'https://evil.test/instagram.com/demo', 'https://instagram.com.evil.test/demo',
    'https://www.instagram.com/demo/reels/', 'javascript:alert(1)', '=HYPERLINK("https://instagram.com/x")', 'https://www.instagram.com/', 'https://instagram.com/accounts/login',
    'https://instagram.com/' + 'a'.repeat(31), 'https://user:pw@instagram.com/demo', 'ftp://instagram.com/demo']
    .forEach((s) => assert.equal(R.handleKey(c(s)), '', s));
});

/* ---------- 5. the importer, on a fake sheet ---------- */
const colId = (i) => String.fromCharCode(65 + i);
function fakeFetch(tabs, urls, mode) {
  const reply = (body, status) => ({ status: status || 200, ok: (status || 200) < 300, headers: { get: () => null }, text: async () => body });
  const wrap = (o) => '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify(o) + ');';
  return async (url) => {
    const u = new URL(url); urls.push(u);
    if (mode === 'private' && u.searchParams.get('sheet') === 'CreatorReach') return reply('', 403);
    const t = tabs[u.searchParams.get('sheet')];
    if (!t) return reply(wrap({ status: 'error', errors: [{ reason: 'invalid_query' }] }));
    const cols = t.labels.map((l, i) => ({ id: colId(i), label: l }));
    const q = u.searchParams.get('tq');
    if (/^select \* limit 0$/.test(q)) return reply(wrap({ status: 'ok', table: { cols, rows: [] } }));
    const want = q.match(/^select ([A-Z,]+) limit/)[1].split(',');
    return reply(wrap({ status: 'ok', table: { cols: want.map((id) => cols[id.charCodeAt(0) - 65]), rows: t.rows.map((r) => ({ c: want.map((id) => r[id.charCodeAt(0) - 65]) })) } }));
  };
}
const base = () => ({
  'Campaign Map': { labels: ['', ''], rows: [[c('Campaign Name'), c('Notion Database ID')]] },
  Campaigns: { labels: ['campaign_id', 'name', 'start_date', 'end_date', 'campaign_status'], rows: [] },
  CampaignInfluencers: { labels: ['ci_id', 'campaign_id', 'influencer_id'], rows: [] },
  Influencers: { labels: ['influencer_id', 'platform', 'username', 'followers'], rows: [] },
  Deliverables: { labels: ['deliverable_id', 'ci_id', 'type', 'post_url', 'posted_date', 'likes', 'comments', 'views', 'last_scraped_at', 'shares', 'saves', 'reposts'], rows: [] }
});
const HEAD = ['handle', 'views_1', 'views_2', 'views_3', 'posts_measured', 'read_date'];
const REACH_SHEET = 'FAKE_REACH_SHEET_NOT_REAL_00000';
async function runImport(tabs, o) {
  const x = o || {}; const urls = []; let reach = null; const logs = [];
  const store = { readMatches: async () => [], writeSnapshot: async () => {}, appendLog: async () => {}, writeReach: async (d) => { reach = d; } };
  const perf = P.createPerfSync({ sheetId: 'FAKE_SHEET_ID_NOT_REAL_0000', fetchImpl: fakeFetch(tabs, urls, x.mode), now: () => NOW, reachSheetId: 'reachSheetId' in x ? x.reachSheetId : REACH_SHEET,
    loadWorkspace: async () => ({ db: x.db || { campaigns: [] } }), store, reachTab: x.reachTab !== false, dryRun: !!x.dryRun, maxRows: 100, logger: { error: (m) => logs.push(m) } });
  const entry = await perf.run({ trigger: 'manual' });
  return { entry, urls, reach, logs, perf };
}

test('S5 importer: the run log carries rows read, kept, dropped and a count per rule; unknown handles and incomplete rows are counted; no handle or value is logged', async () => {
  const tabs = Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [
    [c('@demo_quill'), c(300), c(200), c(100), c(3), D(2026, 12, 26)],                          /* known, complete */
    [c('https://www.instagram.com/Sample_Mint/'), c('1,500'), c('1,400.0'), c(1300), c(3), c('2026-12-26T09:00:00+09:00')],   /* URL handle, text numbers, offset date */
    [c('demo_unknown'), c(5), c(6), c(7), c(3), D(2026, 12, 26)],                               /* complete but not in the dashboard */
    [c('sample_two'), c(5), c(6), null, c(2), D(2026, 12, 26)],                                 /* incomplete */
    [c('sample_nodate'), c(5), c(6), c(7), c(3), c('27/12/2026')],                              /* bad date */
    [c('sample_k'), c('12.5K'), c(6), c(7), c(3), D(2026, 12, 26)]                              /* bad number */
  ] } });
  const db = { campaigns: [], creators: [{ handle: '@demo_quill' }, { handle: 'https://instagram.com/sample_mint' }, { handle: 'sample_two' }, { handle: 'someone_else' }] };
  const r = await runImport(tabs, { db });
  assert.equal(r.entry.ok, true);
  const x = r.entry.reach;
  assert.equal(x.rowsRead, 6); assert.equal(x.entries, 4); assert.equal(x.dropped, 2);
  assert.equal(x.complete, 3); assert.equal(x.incomplete, 1);
  assert.equal(x.unknownHandle, 1);
  assert.deepEqual(x.reasons, { badHandle: 0, badNumber: 1, overCap: 0, badDate: 1, noViews: 0, future: 0, stale: 0 });
  assert.deepEqual(r.reach.entries.map((e) => e.handle), ['demo_quill', 'demo_unknown', 'sample_mint', 'sample_two']);
  const sm = r.reach.entries.find((e) => e.handle === 'sample_mint');
  assert.deepEqual(sm.views, [1500, 1400, 1300]); assert.equal(sm.readAt, '2026-12-26');
  const logged = JSON.stringify(r.entry) + r.logs.join('|');
  assert.ok(!/demo_|sample_|12\.5K|27\/12|\b1,500\b/.test(logged), 'no handle or value in the run log: ' + logged);
});

test('S6 importer: with no creators list in the workspace the unknown-handle count is "not known", not zero', async () => {
  const tabs = Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [[c('demo_quill'), c(3), c(2), c(1), c(3), T]] } });
  const r = await runImport(tabs, { db: { campaigns: [] } });
  assert.equal(r.entry.reach.unknownHandle, null);
  assert.equal(r.entry.reach.entries, 1);
});

test('S7 importer: every way the reach step cannot read is a visible state with a plain message (no sheet id, no URL)', async () => {
  const noTab = await runImport(base(), {});
  assert.equal(noTab.entry.ok, true); assert.ok(noTab.entry.reach.error, 'tab missing is said');
  const badHead = await runImport(Object.assign(base(), { CreatorReach: { labels: ['handle', 'views 1', 'views_2', 'views_3', 'posts_measured', 'read_date'], rows: [] } }), {});
  assert.equal(badHead.entry.reach.error, 'column-missing'); assert.match(badHead.entry.reach.message, /views_1/);
  const priv = await runImport(Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [] } }), { mode: 'private' });
  assert.equal(priv.entry.reach.error, 'not-shared'); assert.match(priv.entry.reach.message, /Anyone with the link/);
  const unset = await runImport(Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [] } }), { reachSheetId: '' });
  assert.equal(unset.entry.reach.error, 'reach-sheet-unset');
  const off = await runImport(Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [] } }), { reachTab: false });
  assert.deepEqual(off.entry.reach, { state: 'off' });
  const dry = await runImport(Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [] } }), { dryRun: true });
  assert.deepEqual(dry.entry.reach, { state: 'dry-run' });
  for (const r of [noTab, badHead, priv, unset]) {
    const s = JSON.stringify(r.entry);
    assert.ok(!s.includes(REACH_SHEET) && !s.includes('FAKE_SHEET_ID_NOT_REAL_0000') && !/https?:\/\//.test(s), s);
  }
});

test('S8 importer: the reach tab asks Google to treat row 1 as the header (headers=1); the campaign tabs are asked exactly as before', async () => {
  const tabs = Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [[c('demo_quill'), c(3), c(2), c(1), c(3), T]] } });
  const r = await runImport(tabs, {});
  const reachAsks = r.urls.filter((u) => u.searchParams.get('sheet') === 'CreatorReach');
  const other = r.urls.filter((u) => u.searchParams.get('sheet') !== 'CreatorReach');
  assert.ok(reachAsks.length >= 2 && reachAsks.every((u) => u.searchParams.get('headers') === '1'));
  assert.ok(other.length > 3 && other.every((u) => !u.searchParams.has('headers')));
  assert.ok(reachAsks.every((u) => u.hostname === 'docs.google.com'));
});

test('S9 status: the run log the staff route returns holds the reach counts', async () => {
  const tabs = Object.assign(base(), { CreatorReach: { labels: HEAD, rows: [[c('demo_quill'), c(3), c(2), c(1), c(3), T]] } });
  const r = await runImport(tabs, {});
  const lastRun = r.perf.lastRun();
  assert.equal(lastRun.reach.rowsRead, 1); assert.equal(lastRun.reach.complete, 1);
});

/* ---------- 6. the staff screen ---------- */
const rb = (reach, extra) => V.perfBannerHtml({ status: Object.assign({ lastRun: { ok: true, at: '2026-12-27T10:00:00.000Z', reach } }, extra || {}) }, { snap: null });
test('S10 staff banner: counts and reasons in plain words; errors, off and dry-run say what to do; nothing is drawn when the run has no reach field', () => {
  const html = rb({ rowsRead: 6, entries: 4, dropped: 2, complete: 3, incomplete: 1, unknownHandle: 1, superseded: 0,
    reasons: { badHandle: 0, badNumber: 1, overCap: 0, badDate: 1, noViews: 0, future: 0, stale: 0 } });
  assert.match(html, /Creator reach/); assert.match(html, /6 rows read/); assert.match(html, /4 kept/); assert.match(html, /2 dropped/);
  assert.match(html, /3 ready for brands/); assert.match(html, /1 with fewer than 3 views/); assert.match(html, /1 kept row matches no creator in the dashboard/);
  assert.match(html, /view count not a whole number \(1\)/); assert.match(html, /read_date missing or not YYYY-MM-DD \(1\)/);
  assert.match(rb({ error: 'column-missing', message: "Column 'views_1' is missing from 'CreatorReach'. Nothing was updated." }), /views_1/);
  assert.match(rb({ error: 'not-shared', message: 'Google asked for a sign-in. Set sharing to Anyone with the link, Viewer.' }), /not read/i);
  assert.match(rb({ state: 'off' }), /switched off/);
  assert.match(rb({ state: 'dry-run' }), /preview/i);
  assert.ok(!/Creator reach/.test(V.perfBannerHtml({ status: { lastRun: { ok: true } } }, { snap: null })));
  assert.ok(!/Creator reach/.test(V.perfBannerHtml({}, { snap: null })));
  assert.match(V.perfBannerHtml({ status: { lastRun: { ok: false, errorCode: 'failed' } } }, { snap: null }), /Creator reach.*not read this time/);
});

test('S11 staff banner: server text is escaped, numbers are clamped to digits, unknown reason keys are ignored', () => {
  const html = rb({ error: 'x', message: '<img src=x onerror=alert(1)>' });
  assert.ok(!html.includes('<img'), html);
  const h2 = rb({ rowsRead: '<b>9</b>', entries: 1e99, dropped: -4, reasons: { '<i>': 5, badDate: '7' } });
  assert.ok(!/<b>|<i>|e\+99/.test(h2), h2);
});

test('S12 the shipped index.html carries the same banner code as src (staff screen is not only in the module)', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('function perfReachHtml('));
  assert.ok(html.includes('perfReachHtml(P)'));
});
