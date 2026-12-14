import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

/* Website > Creators: the browser-side paging, Instagram handle matching and
   filtering. normHandle, tierOf and sortTable are the dashboard's own, cut out
   of index.html so the match is tested against what the page really runs. */
const require = createRequire(import.meta.url);
const ui = require('../website-section/section.js')._t;
const page = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function fromPage(name) {
  const m = new RegExp('\\nfunction ' + name + '\\([\\s\\S]*?\\n}\\n').exec(page);
  assert.ok(m, name + ' is in index.html');
  return new Function('return (' + m[0].trim() + ')')();
}
const norm = fromPage('normHandle'), tierOf = fromPage('tierOf'), sortTable = fromPage('sortTable');
const h = { norm, tierOf };

const row = (username, extra) => ({ username, nationality: '', residence: '', joinedAt: '2026-11-10', isTest: false, applications: { total: 0, byStatus: {} }, activeStatus: 'not tracked yet', ...extra });
const creator = (handle, extra) => ({ id: 'id-' + handle, handle, platform: 'Instagram', followers: 20000, er: 3.1, avgViews: 9000, categories: ['Beauty'], campaignsDone: 0, reliability: null, flag: null, ...extra });
const none = { q: '', db: '', tier: '', cat: '', nat: '', apps: '', flag: '' };

test('handle matching: @, capitals and profile addresses all match; other platforms and unknown handles do not', () => {
  const db = [creator('@Glow.Jin'), creator('https://www.instagram.com/mina_k/?hl=ko', { platform: '' }), creator('@tok_only', { platform: 'TikTok' })];
  const out = ui.rosterRecords([row('glow.jin'), row('mina_k'), row('tok_only'), row('nobody'), row('glow.ji')], db, h);
  assert.deepEqual(out.map((r) => r.matched), [true, true, false, false, false]);
  assert.equal(out[0].id, 'id-@Glow.Jin');
  assert.ok(out.every((r) => r.checked));
});

test('handle matching: blank, hidden and non-handle usernames are never matched', () => {
  const db = [creator('@'), creator(''), creator('[hidden]'), creator('two words')];
  const out = ui.rosterRecords([row(''), row('[hidden]'), row('(no username)'), row('two words')], db, h);
  assert.ok(out.every((r) => !r.matched && r.handle === ''));
});

test('a handle in the database twice: the flagged record wins, in either order', () => {
  const clean = creator('@dup', { id: 'clean', campaignsDone: 5 }), bad = creator('DUP', { id: 'bad', flag: 'blocked' });
  for (const db of [[clean, bad], [bad, clean]]) {
    const [r] = ui.rosterRecords([row('dup')], db, h);
    assert.equal(r.id, 'bad'); assert.equal(r.flag, 'blocked');
  }
});

test('unknown is null, never 0; no database loaded is "not checked", not "website only"', () => {
  const [a] = ui.rosterRecords([row('x', { applications: { total: null, byStatus: {} } })], [creator('@x', { followers: 0, er: 0, avgViews: 0 })], h);
  assert.deepEqual([a.followers, a.tier, a.er, a.avgViews, a.rating, a.total, a.approved, a.pending], [null, '', null, null, null, null, null, null]);
  assert.equal(a.campaigns, 0);
  const [b] = ui.rosterRecords([row('x')], [], h);
  assert.deepEqual([b.checked, b.matched, b.campaigns], [false, false, null]);
});

test('average views estimated from followers are not shown as measured', () => {
  const f = 12345;
  for (const c of [
    { followers: f, er: 0, avgViews: Math.round(f * 0.6), source: 'Notion form' },
    { followers: f, er: 4, avgViews: Math.round(f * 0.6), source: 'Excel import' },
    { followers: f, er: 0, avgViews: Math.round(f * 0.8), source: 'Imported CSV' },
    { followers: 99999, er: 0, avgViews: Math.round(f * 0.6), source: 'Notion form' }   /* followers changed later */
  ]) assert.equal(ui.estimatedViews(c), true, JSON.stringify(c));
  assert.equal(ui.estimatedViews({ followers: f, er: 4, avgViews: 5000, source: 'Notion form' }), false);
  assert.equal(ui.estimatedViews({ followers: f, er: 0, avgViews: 5000, source: 'Referral' }), false);
  const [r] = ui.rosterRecords([row('e')], [creator('@e', { followers: f, er: 0, avgViews: Math.round(f * 0.6) })], h);
  assert.equal(r.avgViews, null);
});

test('approved and pending group the website statuses', () => {
  const by = { approved: 1, selected: 1, confirmed: 1, done: 1, pending: 2, applied: 1, under_review: 1, shortlisted: 1, rejected: 9, withdrawn: 9 };
  const [r] = ui.rosterRecords([row('a', { applications: { total: 27, byStatus: by } })], [], h);
  assert.deepEqual([r.total, r.approved, r.pending], [27, 4, 5]);
});

/* a website with n creators, answering one page at a time */
function site(n, fail) {
  const asked = [];
  const fetchPage = async (p) => {
    asked.push(p);
    if (fail === p) return { ok: false, code: 'error', error: 'no' };
    const items = [];
    for (let i = (p - 1) * ui.ROSTER_PAGE; i < Math.min(n, p * ui.ROSTER_PAGE); i++) items.push(row('u' + i));
    return { ok: true, source: 'sample', data: { total: n, totalPages: Math.max(1, Math.ceil(n / ui.ROSTER_PAGE)), items } };
  };
  return { asked, fetchPage };
}

test('paging: every page is loaded in order, up to the cap of 20 pages of 50', async () => {
  assert.deepEqual([ui.ROSTER_PAGE, ui.ROSTER_MAX_PAGES], [50, 20]);
  const small = site(150), a = await ui.loadRoster(small.fetchPage);
  assert.deepEqual(small.asked, [1, 2, 3]);
  assert.deepEqual([a.rows.length, a.total, a.complete, a.failedPage], [150, 150, true, null]);
  const exact = site(1000), b = await ui.loadRoster(exact.fetchPage);
  assert.deepEqual([exact.asked.length, b.rows.length, b.complete], [20, 1000, true]);
  const big = site(1400), c = await ui.loadRoster(big.fetchPage);
  assert.equal(big.asked.length, 20, 'never a 21st request');
  assert.deepEqual([Math.max(...big.asked), c.rows.length, c.total, c.complete, c.failedPage], [20, 1000, 1400, false, null]);
  const empty = site(0), d = await ui.loadRoster(empty.fetchPage);
  assert.deepEqual([empty.asked, d.rows, d.complete], [[1], [], true]);
});

test('paging: page 1 failing is a failure; a later page keeps what loaded and says so; leaving stops it', async () => {
  const one = await ui.loadRoster(site(150, 1).fetchPage);
  assert.equal(one.ok, false);
  const later = site(400, 3), b = await ui.loadRoster(later.fetchPage);
  assert.deepEqual([later.asked, b.ok, b.rows.length, b.total, b.failedPage, b.complete], [[1, 2, 3], true, 100, 400, 3, false]);
  const left = site(400);
  let n = 0;
  assert.equal(await ui.loadRoster(left.fetchPage, () => ++n < 2), null);
  assert.deepEqual(left.asked, [1, 2]);
});

test('paging: a name seen twice is kept once; blank and hidden names are never merged', async () => {
  const items = (list) => ({ ok: true, data: { total: 6, totalPages: 2, items: list.map((u) => row(u)) } });
  const out = await ui.loadRoster(async (p) => (p === 1 ? items(['a', '', '[hidden]']) : items(['a', '', '[hidden]'])));
  assert.deepEqual(out.rows.map((r) => r.username), ['a', '', '[hidden]', '', '[hidden]']);
});

const DB_ROWS = [creator('@big', { followers: 300000, flag: 'preferred', categories: ['Travel'] }), creator('@small', { followers: 5000 })];
const RECORDS = ui.rosterRecords([
  row('big', { nationality: 'Japan', applications: { total: 2, byStatus: { pending: 1, approved: 1 } } }),
  row('small', { nationality: 'japan', residence: 'Seoul' }),
  row('webonly', { applications: { total: 1, byStatus: { rejected: 1 } } })
], DB_ROWS, h);
const names = (f) => ui.filterRecords(RECORDS, { ...none, ...f }).map((r) => r.username);

test('filters and search', () => {
  assert.deepEqual(names({ db: 'in' }), ['big', 'small']);
  assert.deepEqual(names({ db: 'out' }), ['webonly']);
  assert.deepEqual(names({ tier: 'macro' }), ['big']);
  assert.deepEqual(names({ cat: 'Travel' }), ['big']);
  assert.deepEqual(names({ flag: 'preferred' }), ['big']);
  assert.deepEqual(names({ nat: 'japan' }), ['big', 'small']);
  assert.deepEqual(names({ apps: 'never' }), ['small']);
  assert.deepEqual(names({ apps: 'pending' }), ['big']);
  assert.deepEqual(names({ q: 'seoul beauty' }), ['small']);
  const unchecked = ui.rosterRecords([row('a')], [], h);
  assert.equal(ui.filterRecords(unchecked, { ...none, db: 'in', tier: 'nano', flag: 'blocked' }).length, 1, 'database filters are ignored with no database');
});

test('sorting keeps unknown values at the bottom in both directions', () => {
  const order = (dir) => ui.sortRecords(RECORDS, 'followers', dir, sortTable).map((r) => r.username);
  assert.deepEqual(order(-1), ['big', 'small', 'webonly']);
  assert.deepEqual(order(1), ['small', 'big', 'webonly']);
});

test('monthly sign-ups: months the loaded rows do not fully cover are left out', () => {
  const rows = ['2026-12-01', '2026-11-05', '2026-11-02', '2026-10-20'].map((joined) => ({ joined }));
  const all = ui.signupMonths(rows, rows, true, '2026-12-14');
  assert.deepEqual(all.map((m) => m.month), ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
  assert.deepEqual(all.map((m) => m.count), [0, 0, 0, 1, 2, 1]);
  assert.deepEqual(ui.signupMonths(rows, rows, false, '2026-12-14').map((m) => m.month), ['2026-11', '2026-12']);
});

test('campaigns per creator: only approved, confirmed and done count; unknown is left out, not counted as 0', () => {
  const rows = [
    row('none', { applications: { total: 4, byStatus: { pending: 2, selected: 1, rejected: 1 } } }),
    row('one', { applications: { total: 1, byStatus: { done: 1 } } }),
    row('two', { applications: { total: 2, byStatus: { approved: 1, confirmed: 1 } } }),
    row('many', { applications: { total: 5, byStatus: { approved: 2, confirmed: 1, done: 2 } } }),
    row('unknown', { applications: { total: null, byStatus: {} } })
  ];
  const b = ui.jobBuckets(ui.rosterRecords(rows, [], h));
  assert.deepEqual(b.parts.map((p) => p.value), [1, 1, 1, 1]);
  assert.deepEqual([b.known, b.unknown, b.some], [4, 1, 3]);
});

test('place donuts: top five, then Other, with Not given kept apart; typed labels are escaped', () => {
  const groups = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k) => ({ key: k, label: k, value: 2 }));
  const parts = ui.placeParts({ groups, none: 3 });
  assert.deepEqual(parts.map((p) => [p.label, p.value]).slice(5), [['Other', 4], ['Not given', 3]]);
  const html = ui.donutHtml([{ label: '"><img src=x onerror=alert(1)>', value: 1, cls: 'wcr-c0' }], 1, 'creators', 'By nationality');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /View as table/);
  assert.match(html, /100%/);
  assert.match(ui.donutHtml([], 0, 'creators', 'x'), /Nothing to show/);
});

test('DAU and MAU: not tracked and failed loads never show 0; a tracked 0 is real; sample is labelled', () => {
  const data = (a, source = 'website') => ({ ok: true, source, data: { activeCreators: a } });
  for (const res of [data(null), data(null, 'sample'), { ok: false }, null]) {
    for (const f of ui.activeFigures(res)) assert.doesNotMatch(f.value, /\d/);
  }
  assert.deepEqual(ui.activeFigures(data(null)).map((f) => f.value), ['Not tracked yet', 'Not tracked yet', 'Not tracked yet']);
  assert.equal(ui.activeFigures({ ok: false })[0].value, '—');
  assert.deepEqual(ui.activeFigures(data({ last24h: 12, last7d: 30, last30d: 48 })).map((f) => f.value), ['12', '48', '25%']);
  assert.deepEqual(ui.activeFigures(data({ last24h: 0, last30d: 0 })).map((f) => f.value), ['0', '0', '—']);
  assert.deepEqual(ui.activeFigures(data({ last24h: null, last30d: 5 })).map((f) => f.value), ['Not tracked yet', '5', 'Not tracked yet']);
  assert.ok(ui.activeFigures(data(null, 'sample')).every((f) => f.label.endsWith('(sample)')));
  assert.ok(ui.activeFigures(data(null)).every((f) => !f.label.includes('sample')));
});

test('sample data holds creators with three or more campaigns', () => {
  const mock = require('../server/website-mock.js');
  const items = mock.payload('creators', new Date('2026-12-14T03:00:00Z'), { pageSize: '50' }).items;
  const jobs = items.map((c) => ['approved', 'confirmed', 'done'].reduce((n, s) => n + (c.applicationCounts.byStatus[s] || 0), 0));
  assert.ok(jobs.some((n) => n >= 3));
});

test('the table: typed text is escaped, no database name or contact detail appears, unknown shows a dash', () => {
  const db = [creator('@pii', { name: 'Real Person', email: 'real@person.test', contact: '010-1234-5678', followers: 0, er: 0, avgViews: 0, categories: ['<b>x</b>'] })];
  const html = ui.rosterTable(ui.rosterRecords([row('pii', { nationality: '<img src=x onerror=alert(1)>' }), row('"><script>')], db, h), 'joined', -1);
  assert.doesNotMatch(html, /Real Person|real@person|1234-5678|<img|<script|<b>x/);
  assert.match(html, /&lt;img src=x/);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/pii\/"/);
  assert.equal((html.match(/data-db=/g) || []).length, 1, 'Database button only for the matched row');
  assert.match(html, /aria-sort="descending"/);
  assert.match(html, /Not in database/);
  assert.match(html, /handle match/);
  assert.doesNotMatch(html, /· in database|>in database/, 'a match is never worded as confirmed');
  const heads = [...html.matchAll(/<th scope="col"[^>]*>(?:<button[^>]*>)?([A-Za-z ]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(heads.slice(0, 6), ['Creator', 'Flag', 'Applications', 'Approved', 'Pending', 'Joined']);
  assert.match(html, /—/);
});

test('design: "No match" is grey, and on a phone the top table drops the two columns the handle line carries', () => {
  const js = fs.readFileSync(new URL('../website-section/section.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../website-section/section.css', import.meta.url), 'utf8');
  assert.match(js, /\['No match', list\.length - matched\.length, 'var\(--wcr-nil\)'\]/);
  assert.match(js, /class="tbl wcr-top"/);
  assert.match(js, /' approved' : ''/);
  assert.match(css.slice(css.lastIndexOf('@media (max-width: 760px)')), /\.wcr-top td:nth-child\(3\) \{ display: none; \}/);
});
