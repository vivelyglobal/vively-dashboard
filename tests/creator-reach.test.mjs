/* Creator reach (feat/creator-visuals): strict sheet parsing, the importer on a fake sheet, and the default-off brand switch.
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
async function runImport(tabs, reachOn) {
  const log = []; let reach = null;
  const store = { readMatches: async () => [], writeSnapshot: async () => {}, appendLog: async () => {}, writeReach: async (d) => { reach = d; } };
  const perf = P.createPerfSync({ sheetId: 'FAKE_SHEET_ID_NOT_REAL_0000', fetchImpl: fakeFetch(tabs, log), loadWorkspace: async () => ({ db: { campaigns: [] } }), store, reachTab: reachOn, maxRows: 100 });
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
function startFixture(env) {
  const port = 3380 + Math.floor(Math.random() * 19);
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
test('brand API: switch OFF sends no reach and no flag; switch ON sends allow-listed numbers only; the CSP is unchanged (no img-src)', async () => {
  const off = await startFixture({ METRICS: '0', GENDER: '0' });
  try {
    const a = await brandApi(off); const j = JSON.parse(a.text);
    assert.ok(!('showMetrics' in j) && j.rows.every((r) => !('reach' in r)), 'OFF is today\'s payload');
    assert.ok(!/img-src/.test(a.csp) && /default-src 'none'/.test(a.csp), 'CSP untouched: ' + a.csp);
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
    assert.ok(!/img-src/.test(a.csp));
  } finally { on.child.kill(); }
});

test('wiring: server.js passes the default-off switch; client-views.js reads no setting itself; the page draws reach only when the server flag is on', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /showCreatorMetrics: \(\) => \/\^\(1\|true\|on\|yes\)\$\/i\.test\(String\(process\.env\.BRAND_SHOW_CREATOR_METRICS \|\| ""\)\.trim\(\)\)/);
  assert.ok(!/process\.env/.test(fs.readFileSync(ROOT + 'server/client-views.js', 'utf8')));
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /DATA\.showMetrics !== true/);
  assert.ok(!/<img\b/.test(p.replace(/<!--[\s\S]*?-->/g, '')), 'no image element in the page: pictures wait for the reviewed CSP change');
  const rs = fs.readFileSync(ROOT + 'render.yaml', 'utf8');
  assert.ok(!/BRAND_SHOW_CREATOR_METRICS/.test(rs), 'render.yaml is not touched; the switch stays unset (off)');
});
