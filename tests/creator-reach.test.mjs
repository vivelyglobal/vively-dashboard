/* Creator reach (feat/creator-visuals): strict sheet parsing, the importer on a fake sheet, and the brand switch (ON unless the founder sets BRAND_SHOW_CREATOR_METRICS to 0, false, off or no).
   Fixtures only: no real sheet, no real database, no real creator. Every handle below is invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const R = require('../server/creator-reach.js');
const P = require('../server/perf-sync.js');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const c = (v, f) => (v == null ? null : f ? { v, f } : { v });
const D = (y, m, d) => ({ v: 'Date(' + y + ',' + (m - 1) + ',' + d + ')' });

test('parse: only whole positive numbers count; blank, 0, decimals, text and negatives are "not read"', () => {
  assert.equal(R.strictCount(c(1234)), 1234);
  assert.equal(R.strictCount(c('1,234')), 1234);
  for (const bad of [0, -5, 1.5, '12abc', '1e9', '0x10', '', null, '12,34', 1e10, 'NaN', '=1+1', true]) assert.equal(R.strictCount(c(bad)), null, String(bad));
});

test('parse: handles are Instagram handles only; formula prefixes are stripped, anything else is dropped', () => {
  assert.equal(R.handleKey(c('@Demo_Quill')), 'demo_quill');
  assert.equal(R.handleKey(c('demo.quill')), 'demo.quill');
  assert.equal(R.handleKey(c('=demo_quill')), 'demo_quill');          /* prefix stripped */
  assert.equal(R.handleKey(c('=HYPERLINK("http://x","y")')), '');      /* the rest is not a handle */
  assert.equal(R.handleKey(c('+1 555 0100')), '');
  assert.equal(R.handleKey(c('<script>alert(1)</script>')), '');
  assert.equal(R.handleKey(c('a b')), '');
  assert.equal(R.handleKey(c('name@example.test')), '');
  assert.equal(R.stripLead('\t=+-@ hello'), 'hello');
});

test('parse: a row needs a handle, a read day and at least one measured post; the newest reading per handle wins; no engagement rate is kept', () => {
  const rows = [
    [c('@demo_quill'), c(100), c(200), c(300), c(3), D(2026, 12, 20)],
    [c('demo_quill'), c(110), c(210), c(310), c(3), D(2026, 12, 26)],      /* newer wins */
    [c('sample_mint'), c(0), c(''), c(5), c(9), D(2026, 12, 26)],          /* 0 and blank are not read; declared 9 is capped by what was read */
    [c('test_none'), null, null, null, null, D(2026, 12, 26)],             /* nothing measured: dropped */
    [c('demo_nodate'), c(1), c(2), c(3), c(3), null],                      /* no read day: dropped */
    [c('=cmd|calc'), c(1), c(2), c(3), c(3), D(2026, 12, 26)]               /* not a handle: dropped */
  ];
  const out = R.parseReachRows(rows);
  assert.equal(out.entries.length, 2);
  assert.equal(out.dropped, 3);
  const q = out.entries.find((e) => e.handle === 'demo_quill'), m = out.entries.find((e) => e.handle === 'sample_mint');
  assert.deepEqual(q.views, [110, 210, 310]); assert.equal(q.readAt, '2026-12-26'); assert.equal(q.posts, 3);
  assert.deepEqual(m.views, [null, null, 5]); assert.equal(m.posts, 1);
  assert.deepEqual(q.thumbKeys, []); assert.equal(q.avatarKey, '');
  assert.ok(!JSON.stringify(out).includes('"er"'), 'no engagement rate field');
  assert.ok(!R.LABELS.some((l) => /er|note|text|comment/i.test(l.replace('handle', '').replace('views', ''))), 'no note or rate column in the allow-list: ' + R.LABELS.join());
});

test('brand answer: three measured posts only, oldest first, numbers only; an incomplete reading gives nothing', () => {
  const e = { handle: 'demo_quill', views: [310, 210, 110], posts: 3, readAt: '2026-12-26', thumbKeys: ['abcdefgh1234'], avatarKey: 'zzzzzzzz9999', secret: 'SENTINEL_X' };
  assert.deepEqual(R.brandReach(e), { v: [110, 210, 310], n: 3, asOf: '2026-12-26' });
  assert.ok(!JSON.stringify(R.brandReach(e)).match(/abcdefgh|zzzzzzzz|SENTINEL/), 'no picture key or other field leaks');
  assert.equal(R.brandReach({ handle: 'x', views: [5, null, 7], posts: 2, readAt: '2026-12-26' }), null);
  assert.equal(R.brandReach(null), null);
});

test('attach: only real handles get numbers; "Creator N" rows never do', () => {
  const map = new Map([['demo_quill', { handle: 'demo_quill', views: [3, 2, 1], readAt: '2026-12-26' }]]);
  const out = R.attachReach([{ handle: '@Demo_Quill' }, { handle: 'Creator 2' }, { handle: '@someone_else' }], map);
  assert.equal(out.any, 1);
  assert.deepEqual(out.rows[0].reach.v, [1, 2, 3]);
  assert.ok(!('reach' in out.rows[1]) && !('reach' in out.rows[2]));
});

/* ---------- the importer, on a fake sheet ---------- */
const colId = (i) => String.fromCharCode(65 + i);
function fakeFetch(tabs, log) {
  const reply = (body) => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => body });
  const wrap = (o) => '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify(o) + ');';
  return async (url) => {
    const u = new URL(url); log.push(u.searchParams.get('sheet') + ' | ' + u.searchParams.get('tq'));
    const t = tabs[u.searchParams.get('sheet')];
    if (!t) return reply(wrap({ status: 'error', errors: [{ reason: 'invalid_query' }] }));
    const cols = t.labels.map((l, i) => ({ id: colId(i), label: l }));
    const q = u.searchParams.get('tq');
    if (/^select \* limit 0$/.test(q)) return reply(wrap({ status: 'ok', table: { cols, rows: [] } }));
    const want = q.match(/^select ([A-Z,]+) limit/)[1].split(',');
    return reply(wrap({ status: 'ok', table: { cols: want.map((id) => cols[id.charCodeAt(0) - 65]), rows: t.rows.map((r) => ({ c: want.map((id) => r[id.charCodeAt(0) - 65]) })) } }));
  };
}
const SENT = 'SENTINEL_NOTE_private_dm_text';
function reachTab(extra) {
  return { labels: ['handle', 'views_1', 'views_2', 'views_3', 'posts_measured', 'read_date', 'note'], rows: [
    [c('@demo_quill'), c(300), c(200), c(100), c(3), D(2026, 12, 26), c(SENT)],
    [c('sample_mint'), c(50), c(40), c(30), c(3), D(2026, 12, 26), c(SENT)]
  ].concat(extra || []) };
}
const REACH_SHEET = 'FAKE_REACH_SHEET_NOT_REAL_00000';
const NOW = new Date('2026-12-27T10:00:00Z');
async function runImport(tabs, reachOn, extra) {
  const x = extra || {};
  const log = []; let reach = null;
  const store = { readMatches: async () => [], writeSnapshot: async () => {}, appendLog: async () => {}, writeReach: async (d) => { reach = d; } };
  const perf = P.createPerfSync({ sheetId: 'FAKE_SHEET_ID_NOT_REAL_0000', fetchImpl: x.fetchImpl || fakeFetch(tabs, log), now: () => NOW, reachSheetId: 'reachSheetId' in x ? x.reachSheetId : (reachOn ? REACH_SHEET : ''), loadWorkspace: async () => ({ db: { campaigns: [] } }), store, reachTab: reachOn, maxRows: 100 });
  const entry = await perf.run({ trigger: 'manual' });
  return { entry, log, reach };
}
const base = () => ({
  'Campaign Map': { labels: ['', ''], rows: [[c('Campaign Name'), c('Notion Database ID')]] },
  Campaigns: { labels: ['campaign_id', 'name', 'start_date', 'end_date', 'campaign_status'], rows: [] },
  CampaignInfluencers: { labels: ['ci_id', 'campaign_id', 'influencer_id'], rows: [] },
  Influencers: { labels: ['influencer_id', 'platform', 'username', 'followers'], rows: [] },
  Deliverables: { labels: ['deliverable_id', 'ci_id', 'type', 'post_url', 'posted_date', 'likes', 'comments', 'views', 'last_scraped_at', 'shares', 'saves', 'reposts'], rows: [] }
});

test('importer: OFF by default (no new query, nothing stored); with PERF_REACH_TAB it reads only the allow-listed columns and never the note column', async () => {
  const off = await runImport(Object.assign(base(), { CreatorReach: reachTab() }), false);
  assert.equal(off.entry.ok, true); assert.equal(off.reach, null);
  assert.ok(!off.log.some((l) => l.startsWith('CreatorReach')), 'the tab is not even asked for while the flag is off');
  const on = await runImport(Object.assign(base(), { CreatorReach: reachTab([[c('=1+1'), c(1), c(2), c(3), c(3), D(2026, 12, 26), c(SENT)]]) }), true);
  assert.equal(on.entry.ok, true);
  assert.equal(on.reach.entries.length, 2); assert.equal(on.reach.dropped, 1);
  const asked = on.log.filter((l) => l.startsWith('CreatorReach'));
  assert.ok(asked.some((l) => /^CreatorReach \| select \* limit 0$/.test(l)));
  assert.ok(asked.some((l) => /select A,B,C,D,E,F limit/.test(l)), 'column G (note) is never named: ' + asked.join(' / '));
  assert.ok(!JSON.stringify(on.reach).includes(SENT), 'the note text never reaches the stored reading');
});

test('importer: a missing or broken reach tab never fails the main performance run', async () => {
  const r = await runImport(base(), true);                      /* no CreatorReach tab at all */
  assert.equal(r.entry.ok, true); assert.ok(r.entry.reach && r.entry.reach.error, 'the problem is noted, not thrown');
});

/* ---------- the brand door, through the real routes (fixture server on its own port) ---------- */
let fixtureSeq = Math.floor(Math.random() * 19);
function startFixture(env) {
  const port = 3380 + (fixtureSeq++ % 19);   /* a counter, not a random pick: two fixtures in one test can never collide */
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ROOT + 'tools/creator-visuals-fixture.cjs'], { env: Object.assign({}, process.env, env, { PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (/ready port/.test(out)) resolve({ child, port }); });
    child.on('error', reject); setTimeout(() => reject(new Error('fixture did not start: ' + out)), 8000);
  });
}
async function brandApi(f) {
  const t = (await (await fetch('http://127.0.0.1:' + f.port + '/__token')).json()).token;
  const r = await fetch('http://127.0.0.1:' + f.port + '/api/client/' + t);
  return { text: await r.text(), csp: r.headers.get('content-security-policy') };
}
/* feat/creator-pictures (research/pm-next/337 section 5): the brand-page CSP is now this exact string, img-src 'self' appended and nothing else changed.
   The two old assertions that said "no img-src" are replaced by a pin of the whole string. */
const BRAND_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self'";
test('brand API: switch OFF sends no reach and no flag; switch ON sends allow-listed numbers only; the CSP is the pinned string (img-src self only)', async () => {
  const off = await startFixture({ METRICS: '0', GENDER: '0' });
  try {
    const a = await brandApi(off); const j = JSON.parse(a.text);
    assert.ok(!('showMetrics' in j) && j.rows.every((r) => !('reach' in r)), 'OFF is today\'s payload');
    assert.equal(a.csp, BRAND_CSP, 'CSP is exactly the pinned string');
  } finally { off.child.kill(); }
  const on = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    const a = await brandApi(on); const j = JSON.parse(a.text);
    assert.equal(j.showMetrics, true);
    const withReach = j.rows.filter((r) => r.reach);
    assert.ok(withReach.length >= 8 && withReach.length < j.rows.length, 'rows without a complete reading carry nothing: ' + withReach.length + ' of ' + j.rows.length);
    for (const r of withReach) {
      assert.deepEqual(Object.keys(r.reach).sort(), ['asOf', 'n', 'v']);
      assert.equal(r.reach.v.length, 3); assert.ok(r.reach.v.every(Number.isInteger));
    }
    assert.ok(!/"er"|thumbKeys|avatarKey|readAt|posts"/.test(a.text.replace(/"posts"/g, '')), 'no staff-side field names in the brand answer');
    assert.equal(a.csp, BRAND_CSP);
  } finally { on.child.kill(); }
});

test('wiring (R7, was default-off): server.js passes the default-ON switch through creator-reach metricsSwitchOn; client-views.js reads no setting itself; the page draws reach only when the server flag is on', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /showCreatorMetrics: \(\) => creatorReachLib\.metricsSwitchOn\(process\.env\.BRAND_SHOW_CREATOR_METRICS\)/);
  assert.match(s, /creatorReachLib = require\("\.\/server\/creator-reach\.js"\)/);
  assert.ok(!/process\.env/.test(fs.readFileSync(ROOT + 'server/client-views.js', 'utf8')));
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /DATA\.showMetrics !== true/);
  assert.ok(!/<img\b/.test(p.replace(/<!--[\s\S]*?-->/g, '')), 'no image element is written into the page markup: pictures are made one at a time by fillPics from checked keys');
  const rs = fs.readFileSync(ROOT + 'render.yaml', 'utf8');
  assert.ok(!/BRAND_SHOW_CREATOR_METRICS/.test(rs), 'render.yaml is not touched; the switch is not set there (the code default is ON)');
});

/* ---------- round 2 (security 316 F3, F4): plausibility, staleness, a separate sheet ---------- */
const dayBefore = (n) => { const d = new Date(NOW.getTime() - n * 86400000); return D(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); };
const TODAY = '2026-12-27';

test('plausibility: negative, fractional, text and over-cap numbers drop the whole row; only a count is kept, never the value', () => {
  const T = D(2026, 12, 26);
  const rows = [
    [c('@demo_quill'), c(300), c(200), c(100), c(3), T],                    /* fine */
    [c('sample_neg'), c(-5), c(2), c(3), c(3), T],                          /* negative */
    [c('sample_frac'), c(12.5), c(2), c(3), c(3), T],                       /* not whole */
    [c('sample_text'), c('lots'), c(2), c(3), c(3), T],                     /* text where a number belongs */
    [c('sample_huge'), c(987654321), c(2), c(3), c(3), T],                  /* above the absolute ceiling (followers unknown) */
    [c('sample_mint'), c(0), c(''), c(5), c(9), T]                          /* blank and 0 stay "not read", NOT implausible */
  ];
  const out = R.parseReachRows(rows, { today: TODAY });
  assert.deepEqual(out.entries.map((e) => e.handle), ['demo_quill', 'sample_mint']);
  assert.equal(out.implausible, 4); assert.equal(out.stale, 0); assert.equal(out.dropped, 4);
  const txt = JSON.stringify(out);
  assert.ok(!/987654321|12\.5|lots|sample_neg|sample_huge/.test(txt), 'no rejected value or handle is kept: ' + txt);
  assert.ok(R.MAX_VIEWS_ABSOLUTE >= 1e6 && R.MAX_VIEWS_ABSOLUTE <= 1e9, 'named ceiling');
});

test('plausibility: views far above the creator\'s followers are rejected when the followers are known', () => {
  const T = D(2026, 12, 26);
  const followers = new Map([['demo_quill', 10000], ['sample_mint', 1000]]);
  const cap = Math.max(R.MAX_VIEWS_PER_FOLLOWER * 10000, R.MIN_VIEWS_CAP);
  const rows = [
    [c('demo_quill'), c(cap), c(10), c(10), c(3), T],                       /* at the cap: kept */
    [c('sample_mint'), c(R.MIN_VIEWS_CAP + 1), c(10), c(10), c(3), T],      /* a small account may still go viral up to the floor cap only */
    [c('demo_quill2'), c(R.MIN_VIEWS_CAP + 1), c(10), c(10), c(3), T]       /* followers unknown: only the absolute ceiling applies */
  ];
  const out = R.parseReachRows(rows, { today: TODAY, followers });
  assert.deepEqual(out.entries.map((e) => e.handle), ['demo_quill', 'demo_quill2']);
  assert.equal(out.implausible, 1);
  assert.ok(R.MAX_VIEWS_PER_FOLLOWER >= 10 && R.MAX_VIEWS_PER_FOLLOWER <= 500, 'named ratio');
});

test('staleness: a reading older than MAX_AGE_DAYS is ignored and counted; a future date is implausible; the limit is a named constant', () => {
  assert.equal(typeof R.MAX_AGE_DAYS, 'number'); assert.ok(R.MAX_AGE_DAYS >= 7 && R.MAX_AGE_DAYS <= 90);
  const N = R.MAX_AGE_DAYS;
  const rows = [
    [c('demo_fresh'), c(3), c(2), c(1), c(3), dayBefore(0)],
    [c('demo_edge'), c(3), c(2), c(1), c(3), dayBefore(N)],                 /* exactly N days old: kept */
    [c('demo_old'), c(3), c(2), c(1), c(3), dayBefore(N + 1)],              /* N + 1: ignored */
    [c('demo_future'), c(3), c(2), c(1), c(3), dayBefore(-5)]               /* read "in the future": not trusted */
  ];
  const out = R.parseReachRows(rows, { today: TODAY });
  assert.deepEqual(out.entries.map((e) => e.handle), ['demo_edge', 'demo_fresh']);
  assert.equal(out.stale, 1); assert.equal(out.implausible, 1); assert.equal(out.dropped, 2);
  /* an old row must not hide behind a newer valid one for the same handle, and a stale newer row must not erase an older fresh one */
  const two = R.parseReachRows([[c('demo_a'), c(3), c(2), c(1), c(3), dayBefore(2)], [c('demo_a'), c(9), c(9), c(9), c(3), dayBefore(N + 5)]], { today: TODAY });
  assert.deepEqual(two.entries[0].views, [3, 2, 1]);
});

test('config: the reach sheet has its own env var; it is validated like the main one and never falls back to the campaign sheet', () => {
  const ok = P.parseConfig({ PERF_SHEET_ID: 'A'.repeat(30), PERF_REACH_TAB: '1', PERF_REACH_SHEET_ID: 'B'.repeat(30) });
  assert.equal(ok.reachSheetId, 'B'.repeat(30)); assert.equal(ok.reachTab, true);
  const none = P.parseConfig({ PERF_SHEET_ID: 'A'.repeat(30), PERF_REACH_TAB: '1' });
  assert.equal(none.reachSheetId, ''); assert.equal(none.reachSheetInvalid, false);
  const bad = P.parseConfig({ PERF_SHEET_ID: 'A'.repeat(30), PERF_REACH_TAB: '1', PERF_REACH_SHEET_ID: 'not a sheet id' });
  assert.equal(bad.reachSheetId, ''); assert.equal(bad.reachSheetInvalid, true);
});

test('importer: reach tab is read from PERF_REACH_SHEET_ID only; campaign tabs keep the campaign sheet', async () => {
  const tabs = Object.assign(base(), { CreatorReach: reachTab() });
  const seen = [];
  const inner = fakeFetch(tabs, []);
  const fetchImpl = async (url) => { const m = String(url).match(/\/d\/([^/]+)\/gviz.*sheet=([^&]+)/); seen.push(decodeURIComponent(m[2]) + '@' + m[1]); return inner(url); };
  const r = await runImport(tabs, true, { fetchImpl });
  assert.equal(r.entry.ok, true);
  assert.ok(seen.filter((s) => s.startsWith('CreatorReach@')).every((s) => s === 'CreatorReach@' + REACH_SHEET) && seen.some((s) => s.startsWith('CreatorReach@')), 'reach tab only on the reach sheet: ' + seen.join(' '));
  assert.ok(seen.filter((s) => !s.startsWith('CreatorReach@')).every((s) => s.endsWith('@FAKE_SHEET_ID_NOT_REAL_0000')), 'campaign tabs never asked on the reach sheet');
  assert.equal(r.reach.entries.length, 2);
});

test('importer: switch on but PERF_REACH_SHEET_ID unset gives a clear message, asks Google nothing for the reach tab, and the main run still succeeds', async () => {
  const log = [];
  const r = await runImport(Object.assign(base(), { CreatorReach: reachTab() }), true, { reachSheetId: '' });
  assert.equal(r.entry.ok, true); assert.equal(r.reach, null, 'nothing stored');
  assert.equal(r.entry.reach.error, 'reach-sheet-unset');
  assert.match(r.entry.reach.message, /PERF_REACH_SHEET_ID/);
  assert.ok(!r.log.some((l) => l.startsWith('CreatorReach')), 'no query for the reach tab, and no fallback to the campaign sheet: ' + r.log.join(' / '));
  assert.ok(!JSON.stringify(r.entry).includes('FAKE_SHEET_ID_NOT_REAL_0000'));
});

test('importer: implausible and stale rows are dropped with counts in the log entry, followers come from the Influencers tab, values never appear', async () => {
  const T = D(2026, 12, 26);
  const tabs = Object.assign(base(), {
    Influencers: { labels: ['influencer_id', 'platform', 'username', 'followers'], rows: [[c('i1'), c('instagram'), c('@demo_quill'), c(1000)]] },
    CreatorReach: reachTab([
      [c('sample_old'), c(3), c(2), c(1), c(3), dayBefore(R.MAX_AGE_DAYS + 3)],
      [c('sample_big'), c(555555555), c(2), c(1), c(3), T],
      [c('demo_quill2'), c(-9), c(2), c(1), c(3), T]
    ])
  });
  tabs.CreatorReach.rows[0] = [c('@demo_quill'), c(R.MIN_VIEWS_CAP + 5), c(200), c(100), c(3), T, c(SENT)];   /* 1,000 followers: above the floor cap */
  const r = await runImport(tabs, true);
  assert.equal(r.entry.ok, true);
  assert.deepEqual(r.reach.entries.map((e) => e.handle), ['sample_mint']);
  assert.equal(r.entry.reach.entries, 1); assert.equal(r.entry.reach.stale, 1); assert.equal(r.entry.reach.implausible, 3);
  const logged = JSON.stringify(r.entry) + JSON.stringify(r.reach);
  assert.ok(!/555555555|sample_old|sample_big|demo_quill/.test(logged), 'no rejected value or handle in the log or the store: ' + logged);
});

test('wiring: server.js passes the separate reach sheet id; render.yaml still has neither new setting', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /reachSheetId: perfCfg\.reachSheetId/);
  const rs = fs.readFileSync(ROOT + 'render.yaml', 'utf8');
  assert.ok(!/PERF_REACH/.test(rs));
});

/* ---------- round 2 page rules (static checks on client.html; looks are checked by screenshot) ---------- */
test('page: picture slots render only when picture keys exist; figures never wrap; one headline per measure on Overview', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /const hasPics = /, 'a single test for "do pictures exist"');
  assert.match(p, /const thumbsHtml = \(r\) => hasPics\(r\)/);
  assert.ok(!/const mosaicHtml/.test(p), 'card option A (370): the Profiles card has one profile photo, no post collage');
  assert.match(p, /\.avg3 \.fig\{[^}]*white-space:nowrap[^}]*tabular-nums|\.avg3 \.fig\{[^}]*tabular-nums[^}]*white-space:nowrap/);
  assert.ok(!/hLead: \(a\) => a \+ ' leads on views\.'/.test(p), 'the 3-post chart no longer says "leads on views"');
  assert.match(p, /has the highest average over its last 3 posts/); assert.match(p, /leads with ' \+ v \+ ' views \(' \+ p \+ '% of all\)/);   /* round 5: shorter, no comma chain */
});

/* ---------- round 3 (security 316 F4 F6 F7; design 318 S1 S2 S3) ---------- */
const CV = require('../server/client-views.js');
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const keysDeep = (o, out = new Set()) => { if (Array.isArray(o)) o.forEach((x) => keysDeep(x, out)); else if (o && typeof o === 'object') Object.keys(o).forEach((k) => { out.add(k); keysDeep(o[k], out); }); return out; };

test('F4 read-time hide: brandReach and attachReach hide a reading older than MAX_AGE_DAYS (or from the future, or undated) whenever the day is given', () => {
  const T = '2026-12-27', e = (d) => ({ handle: 'demo_quill', views: [3, 2, 1], readAt: d });
  assert.ok(R.brandReach(e(addDays(T, -R.MAX_AGE_DAYS)), T), 'exactly the limit is still shown');
  assert.equal(R.brandReach(e(addDays(T, -R.MAX_AGE_DAYS - 1)), T), null, 'one day past the limit is hidden');
  assert.ok(R.brandReach(e(addDays(T, 1)), T), 'one day ahead (time zones) is shown');
  assert.equal(R.brandReach(e(addDays(T, 2)), T), null, 'two days ahead is not trusted');
  assert.equal(R.brandReach({ handle: 'demo_quill', views: [3, 2, 1] }, T), null, 'no read day: the age is unknown, so nothing is shown');
  assert.ok(R.brandReach(e('2026-12-26')), 'without a day the shape check alone applies (pure function)');
  const map = new Map([['demo_quill', e(addDays(T, -60))], ['demo_birch', { handle: 'demo_birch', views: [9, 8, 7], readAt: T }]]);
  const out = R.attachReach([{ handle: '@demo_quill' }, { handle: '@demo_birch' }], map, T);
  assert.equal(out.any, 1); assert.ok(!('reach' in out.rows[0])); assert.ok('reach' in out.rows[1]);
});

test('F4 wiring: the brand route passes today to attachReach (a call without the day would skip the age check)', () => {
  const s = fs.readFileSync(ROOT + 'server/client-views.js', 'utf8');
  assert.match(s, /reachLib\.attachReach\(outRows, map, new Date\(now\(\)\)\.toISOString\(\)\.slice\(0, 10\)\)/);
});

test('F4 brand API: an old or future reading in the store is never sent, even with the switch on', async () => {
  for (const at of ['2026-01-01', '2099-01-01']) {
    const f = await startFixture({ METRICS: '1', GENDER: '0', READ_AT: at });
    try {
      const j = JSON.parse((await brandApi(f)).text);
      assert.ok(!('showMetrics' in j), 'no flag for ' + at); assert.ok(j.rows.every((r) => !('reach' in r)), 'no numbers for ' + at);
    } finally { f.child.kill(); }
  }
});

test('F6 key sets: the OFF response rows hold exactly the allow-listed fields; ON adds only "reach" (v, n, asOf) and the flag; nothing else appears anywhere', async () => {
  let off, on;
  try {
    off = await startFixture({ METRICS: '0', GENDER: '0' }); on = await startFixture({ METRICS: '1', GENDER: '0' });
    const a = JSON.parse((await brandApi(off)).text), b = JSON.parse((await brandApi(on)).text);
    const allowed = new Set(CV.rowFields(false));
    a.rows.forEach((r) => Object.keys(r).forEach((k) => assert.ok(allowed.has(k), 'OFF row key outside the allow-list: ' + k)));
    assert.equal(a.rows.length, b.rows.length);
    b.rows.forEach((r, i) => assert.deepEqual(Object.keys(r).filter((k) => k !== 'reach').sort(), Object.keys(a.rows[i]).sort(), 'row ' + i + ' key set equals the OFF row'));
    const added = [...keysDeep(b)].filter((k) => !keysDeep(a).has(k)).sort();
    assert.deepEqual(added, ['asOf', 'n', 'reach', 'showMetrics', 'v'], 'new keys anywhere in the payload');
    ['thumbKeys', 'avatarKey', 'readAt', 'posts', 'posts_measured', 'er', 'views_1', 'note'].forEach((k) => assert.ok(!keysDeep(b).has(k) || keysDeep(a).has(k), 'forbidden key ' + k));
  } finally { if (off) off.child.kill(); if (on) on.child.kill(); }
});

test('F7 no cache: a reading removed from the store stops being sent on the very next request', async () => {
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    assert.equal(JSON.parse((await brandApi(f)).text).showMetrics, true);
    const d = await fetch('http://127.0.0.1:' + f.port + '/__drop', { method: 'POST' }); assert.equal(d.status, 200);
    const j = JSON.parse((await brandApi(f)).text);
    assert.ok(!('showMetrics' in j) && j.rows.every((r) => !('reach' in r)), 'withdrawn numbers are gone at once');
  } finally { f.child.kill(); }
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8').split('\n').find((l) => /creatorReach: async/.test(l)) || '';
  assert.ok(s && !/cache|ttl|memo/i.test(s), 'server.js reads the store on every request: ' + s);
});

test('S2 sparklines: neutral line and area, the accent only on the newest dot', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /\.spark \.sl\{[^}]*stroke:var\(--text-2\)/);
  assert.match(p, /\.spark \.sa\{[^}]*fill:var\(--fill\)/);
  assert.match(p, /\.spark circle\{fill:var\(--accent\)\}/);
  assert.ok(!/\.spark \.s[la]\{[^}]*(--accent|--acc-soft)/.test(p), 'no accent colour on the line or the area');
});

test('S3 profiles: the same rows on every card (a dash where one has none), and "Not found" is as tall as a chart', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /const rowLine = \(label, f, r\) =>/);
  assert.match(p, /list\.some\(\(x\) => f\(x\)\)/);   /* 370: on every card, switch on or off */
  assert.match(p, /\.pavg \.nf\{[^}]*min-height:28px/);
  assert.match(p, /\.pavg \.avg3\{[^}]*min-height:28px/);
});

test('S1 creators table: with the switch on, Visit date and Content link follow Status, an all-empty Age range is left out, headers may wrap, and an edge cue shows when the table scrolls', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /const emptyCol = \(k\) =>/);
  assert.match(p, /\['date', 'url'\]/);
  assert.match(p, /\.rch thead th\{[^}]*white-space:normal/);
  assert.match(p, /\.swrap\[data-more="1"\]::after/);
  assert.match(p, /moreCue/);
  assert.match(p, /class="swrap"/);
});

/* ---------- round 4 (research/pm-next/323): design-manager issues 1 to 6 from report 320 ---------- */
test('R4-2 demo data agrees with itself: every Uploaded demo creator has a posting day, so the Overview chart ends at the same count as "Posts live"', async () => {
  const f = await startFixture({ METRICS: '0', GENDER: '0' });
  try {
    const j = JSON.parse((await brandApi(f)).text);
    const up = j.rows.filter((r) => r.bucket === 'posted'), dated = up.filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.postedDate || ''));
    assert.ok(up.length >= 5, 'the demo has uploaded creators');
    assert.equal(dated.length, up.length, 'each uploaded creator has a posting day');
    dated.forEach((r) => assert.ok(r.postedDate <= '2026-12-26', 'posted on or before the demo day: ' + r.postedDate));
  } finally { f.child.kill(); }
});

test('R4-1 creators cards at 390: every card is the same grid (empty cells stay and show a dash), status and visit date sit in fixed places', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  const at = p.indexOf('.rch tbody td.nil{display:block}');
  assert.ok(at > 0, 'a card keeps its empty cells on a phone');
  assert.match(p.slice(Math.max(0, at - 40), at), /@media \(max-width:639px\)\{$/, 'only inside the phone block: a table cell must stay a table cell on a desktop');
});

test('R4-3 OFF creators table: the same column order and empty-column drop as ON, with no change to what is sent', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.ok(!/const rosterCols = \(\) => \{[^]*?if \(!reachOn\(\)\) return base;[^]*?const rest = base\.slice\(5\)/.test(p), 'the early return before the reorder is gone');
  assert.match(p, /'<section class="card roster rch"/, 'the roster always carries the compact class');
  assert.ok(!/emptyCol/.test(fs.readFileSync(ROOT + 'server/client-views.js', 'utf8')), 'the server knows nothing of the column choice (F6 pins the row keys)');
});

test('R4-4 overview: the region card is not stretched to the chart beside it (Engagement by post fills the column under it) and the lone third stat is not pushed right at 390', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  /* round 5 (326): the tall two-row card left an empty band under its rows, so the card runs full width and region and engagement sit side by side under it */
  assert.match(p, /\.ov\.rv:not\(\.nl\)>\.l3\{grid-column:span 12;align-self:start\}/);
  assert.match(p, /\.ov\.rv>\.eng\{grid-column:span 7;align-self:start\}/);
  assert.match(p, /\.stats\.kp>:last-child:nth-child\(odd\) dd\.xl2\{grid-column:auto;grid-row:auto/);
});

test('R4-5 profiles: four cards across at 1440 so a full handle fits, and a handle may wrap rather than be cut', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /\.pgrid\{grid-template-columns:repeat\(auto-fill,minmax\(248px,1fr\)\)\}/);
});

test('R4-5b profiles: the handle wraps instead of being cut with an ellipsis, and the lone Performance tile is left-aligned at 390', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /\.prof strong a\.link \.t\{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere\}/);
  assert.match(p, /\.stats\.kp>:last-child:nth-child\(odd\)\{display:flex;align-items:normal;/);
});

test('R4-4b switch off: the Engagement by post card is not stretched to the region card beside it', () => {
  assert.match(fs.readFileSync(ROOT + 'client.html', 'utf8'), /\.ov:not\(\.rv\)>\.eng\{align-self:start\}/);
});

/* ---------- round 5 (research/pm-next/326): three layout and copy fixes, measured in a real browser on the fixture ---------- */
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
async function onOverview(f, width) {
  const { chromium } = require('playwright-core');
  const b = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await (await b.newContext({ viewport: { width, height: 900 } })).newPage();
    await page.goto('http://127.0.0.1:' + f.port + '/__open'); await page.waitForTimeout(1200);
    await page.click('#tab-overview'); await page.waitForTimeout(1500);
    return await page.evaluate(() => {
      const r = (e) => e.getBoundingClientRect(), l3 = document.querySelector('.l3'), li = [...l3.querySelectorAll('.l3list li')].map(r), foot = r(l3.querySelector('.foot'));
      return { pitch: li.slice(1).map((b, i) => Math.round(b.top - li[i].top)), spare: Math.round(r(l3).bottom - foot.bottom), dts: [...document.querySelectorAll('.stages dt')].map((e) => Math.round(r(e).height)), fin: document.querySelector('.vbc .finding').textContent };
    });
  } finally { await b.close(); }
}
test('R5-1 overview ON 1440: "Latest post by creator" rows sit one normal row apart (56 px at most), and the card keeps no big empty band below its footnote', async (t) => {
  if (!fs.existsSync(CHROME)) return t.skip('no Chrome');
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    const m = await onOverview(f, 1440);
    assert.equal(m.pitch.length, 4);
    m.pitch.forEach((p) => assert.ok(p <= 56, 'row pitch ' + p));
    assert.ok(m.spare <= 120, 'space left under the footnote: ' + m.spare);
  } finally { f.child.kill(); }
});
test('R5-2 overview ON 1440: every Campaign progress legend label stays on one line', async (t) => {
  if (!fs.existsSync(CHROME)) return t.skip('no Chrome');
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    const m = await onOverview(f, 1440);
    assert.equal(m.dts.length, 5);
    m.dts.forEach((h) => assert.ok(h <= 24, 'legend label height ' + h));
  } finally { f.child.kill(); }
});
test('R5-3 overview ON: the Views by creator headline is short and has no comma chain', async (t) => {
  if (!fs.existsSync(CHROME)) return t.skip('no Chrome');
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    const m = await onOverview(f, 1440);
    assert.ok(m.fin.length <= 60, 'headline length ' + m.fin.length + ': ' + m.fin);
    assert.ok(!/,/.test(m.fin.replace(/\d,\d/g, '')), 'no comma between phrases: ' + m.fin);
  } finally { f.child.kill(); }
});

/* ---------- round 6 (Korean review 327, design review 328 items 1 and 2) ---------- */
test('R6-1 Korean words (R7: hBoth 의 and bound 게시물 1 대비 from review 331): the strings follow review 327 exactly (headline, 최신 not 최근 for one post, subtitle, growth sentences, note, 게시물 N개 order)', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  const ko = p.slice(p.indexOf(' ko: {\n  other:'));
  const has = (s) => assert.ok(ko.includes(s), 'missing in the Korean block: ' + s);
  has("leadsPost: (h, v, p) => '조회수 1위 ' + h + ' (' + v + '회, 전체의 ' + p + '%)'");
  has("leads: (h, v, p) => '조회수 1위는 ' + h + '이며, ' + v + '회로 전체의 ' + p + '%입니다'");
  has("latest: '크리에이터별 최신 게시물', chg:");
  has("브랜드를 다룬 게시물이 아니라, 크리에이터 본인이 올린 게시물입니다.");
  has("hGrew: (a, p) => a + '의 조회수가 게시물 1 대비 ' + p + '% 늘어, 증가율이 가장 높습니다.'");
  has("hBoth: (a, p) => a + '의 평균 조회수가 가장 높고, 게시물 1 대비 ' + p + '% 늘어 증가율도 가장 높습니다.'");
  has("Vively가 크리에이터 본인의 최근 게시물 3개를 확인한 수치입니다' + (d ? ' (' + d + ' 기준)' : '') + '. 작은 그래프는 크리에이터마다 눈금이 달라, 기울기가 아니라 숫자로 비교해 주세요.'");
  assert.ok(p.includes("avg3: '최근 게시물 3개 평균 조회수'"), 'column label (it sits above the Korean block)');
  has("h: '최근 게시물 3개 조회수'");
  has("hOne: (a, n) => a + '의 최근 게시물 3개 평균 조회수는 ' + n + '회입니다.'");
  has("hLead: (a) => '최근 게시물 3개 평균 조회수 1위는 ' + a + '입니다.'");
  has("sr: (v) => '최근 게시물 3개 조회수: '");
  assert.ok(!/최근 3개 게시물/.test(p), 'no old word order left');
  assert.ok(!/한국어 문구는 검수 전/.test(p), 'the "unreviewed" code comment is updated');
  assert.ok(!/크리에이터별 최근 게시물/.test(ko), 'one post is 최신 everywhere');
});

async function l3Probe(f, width, ko) {
  const { chromium } = require('playwright-core');
  const b = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await (await b.newContext({ viewport: { width, height: 900 }, locale: 'en-GB' })).newPage();
    await page.goto('http://127.0.0.1:' + f.port + '/__open'); await page.waitForTimeout(1200);
    if (ko) { await page.click('#lang'); await page.waitForTimeout(500); }
    await page.click('#tab-overview'); await page.waitForTimeout(1500);
    const ov = await page.evaluate(() => {
      const fill = (li) => { const i = li.querySelector('.bar i'); return i ? { w: i.offsetWidth, track: i.parentElement.offsetWidth, c: getComputedStyle(i).backgroundColor, cls: i.parentElement.className } : null; };
      const l3 = [...document.querySelectorAll('.l3list li')].map((li) => ({ v: Number(li.querySelector('.v').textContent.replace(/[^\d]/g, '')), bar: fill(li), over: li.scrollWidth > li.clientWidth + 1, h: li.offsetHeight }));
      const vb = [...document.querySelectorAll('.vbars li')].map(fill);
      return { foot: document.querySelector('.l3 .foot').textContent, l3, vb, sw: document.documentElement.scrollWidth };
    });
    await page.click('#tab-creators'); await page.waitForTimeout(1500);
    ov.creatorsNote = await page.evaluate(() => { const n = document.querySelector('.rvnote'); return n ? n.textContent : ''; });
    return ov;
  } finally { await b.close(); }
}
test('R6-2 the note under "Latest post by creator" says nothing about small charts (English and Korean); the Creators note keeps its scale sentence', async (t) => {
  if (!fs.existsSync(CHROME)) return t.skip('no Chrome');
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    const en = await l3Probe(f, 1440, false), ko = await l3Probe(f, 1440, true);
    assert.equal(en.foot, "Read by Vively from each creator's own last 3 posts, as of 26 Dec.");
    assert.ok(!/small chart|slope/i.test(en.foot), en.foot);
    assert.ok(ko.foot.startsWith('Vively가 크리에이터 본인의 최근 게시물 3개를 확인한 수치입니다 (') && !/작은 그래프|기울기|눈금/.test(ko.foot), ko.foot);
    assert.match(en.creatorsNote, /small chart/); assert.match(ko.creatorsNote, /작은 그래프는 크리에이터마다 눈금이 달라/);
  } finally { f.child.kill(); }
});
test('R6-3 "Latest post by creator": each row has a thin bar on one shared scale like Views by creator; neutral, the accent only on the top row; nothing overflows at 1440 or 390', async (t) => {
  if (!fs.existsSync(CHROME)) return t.skip('no Chrome');
  const f = await startFixture({ METRICS: '1', GENDER: '0' });
  try {
    for (const w of [1440, 390]) {
      const m = await l3Probe(f, w, false);
      assert.equal(m.l3.length, 5); assert.ok(m.l3.every((r) => r.bar && r.bar.track > 40), 'every row has a bar with room: ' + JSON.stringify(m.l3.map((r) => r.bar)));
      const max = Math.max(...m.l3.map((r) => r.v));
      m.l3.forEach((r) => assert.ok(Math.abs(r.bar.w / r.bar.track - r.v / max) <= 0.03, 'bar ' + r.bar.w + '/' + r.bar.track + ' for ' + r.v + ' of ' + max));
      assert.equal(m.l3.filter((r) => r.v === max).length, 1);
      const top = m.l3.find((r) => r.v === max), rest = m.l3.filter((r) => r !== top);
      assert.ok(rest.every((r) => r.bar.c === rest[0].bar.c) && top.bar.c !== rest[0].bar.c, 'one accent bar, the rest the same neutral');
      assert.equal(top.bar.c, m.vb[0].c, 'accent is the same as the lead bar in Views by creator');
      assert.equal(rest[0].bar.c, m.vb[1].c, 'neutral is the same as the other bars in Views by creator');
      assert.ok(m.l3.every((r) => !r.over), 'no row overflows at ' + w);
      assert.ok(m.sw <= w, 'no sideways scroll at ' + w + ': ' + m.sw);
      if (w === 1440) m.l3.slice(1).forEach((r, i) => assert.ok(r.h <= 56, 'row height ' + r.h));
    }
  } finally { f.child.kill(); }
});

/* ---------- R7: creator numbers ON by default (founder decision 2026-12-27) ---------- */
test('R7-1 switch: ON when unset, empty or any other value; OFF only for 0, false, off, no (any case, spaces ignored)', () => {
  assert.equal(typeof R.metricsSwitchOn, 'function');
  for (const v of [undefined, null, '', '   ', '1', 'true', 'on', 'yes', 'ON', 'maybe', '2']) assert.equal(R.metricsSwitchOn(v), true, 'ON for ' + JSON.stringify(v));
  for (const v of ['0', 'false', 'off', 'no', 'FALSE', 'Off', ' No ', ' 0 ']) assert.equal(R.metricsSwitchOn(v), false, 'OFF for ' + JSON.stringify(v));
});

test('R7-2 the gender donut keeps its own switch and stays default OFF', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /showGender: \(\) => \/\^\(1\|true\|on\|yes\)\$\/i\.test\(String\(process\.env\.BRAND_SHOW_GENDER/);
});

test('R7-3 no data at all (switch ON, empty store): the brand answer is today\'s payload, no flag, no reach, no crash', async () => {
  const f = await startFixture({ METRICS: '1', GENDER: '0', EMPTY: '1' });
  try {
    const a = await brandApi(f); const j = JSON.parse(a.text);
    assert.ok(!('showMetrics' in j), 'no flag without data');
    assert.ok(j.rows.length > 0 && j.rows.every((r) => !('reach' in r)), 'rows carry no reach');
    assert.ok(!/"v":\[|asOf/.test(a.text), 'no reading numbers anywhere');
  } finally { f.child.kill(); }
});

test('R7-4 the store failing or answering nonsense never breaks the brand page or shows numbers', async () => {
  const CV = require('../server/client-views.js');
  assert.ok(CV && typeof CV.createClientViews === 'function');
  const R2 = R.attachReach([{ handle: '@demo_quill' }], new Map(), '2026-12-27');
  assert.equal(R2.any, 0); assert.ok(!('reach' in R2.rows[0]));
  const R3 = R.attachReach([{ handle: '@demo_quill' }], new Map([['demo_quill', { views: 'x', readAt: 'nope' }]]), '2026-12-27');
  assert.equal(R3.any, 0);
});

test('R7-5 Korean (review 331): non-breaking spaces bind 게시물 1 대비; hBoth uses 의, not 는', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  const NB = '\u00a0';
  assert.ok(p.includes('게시물' + NB + '1' + NB + '대비'), 'bound phrase present');
  assert.ok(!/게시물 1 대비/.test(p), 'no breakable 게시물 1 대비 left');
  assert.equal((p.match(new RegExp('게시물' + NB + '1' + NB + '대비', 'g')) || []).length, 3, 'hGrew, hBoth, chg');
  assert.match(p, /hBoth: \(a, p\) => a \+ '의 평균 조회수가 가장 높고/);
  assert.ok(!/hBoth: \(a, p\) => a \+ '는/.test(p));
});
