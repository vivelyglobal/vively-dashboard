import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* Prototype parity, code-only items (research/pm-next/340, 341): locked Nationality and Gender rows with the consent note,
   the Avg views filter, "More filters", the drawer 3-post chart, the skip link and "Nothing is waiting".
   The page draws only what the brand answer already holds: no new fields, no nationality, no gender. */
const TOKEN = 'abcdefgh12345678';
const row = (h, v, extra) => Object.assign({ handle: h, igUrl: '', bucket: 'confirmed', visitDate: '2026-12-20', visitTime: '14:00', people: 1, contentUrl: '', followers: 45000, postedDate: '', otherSns: [], contentTypes: [], metrics: null,
  reach: v ? { v, n: 3, asOf: '2026-12-26' } : undefined }, extra || {});
const payload = (rows, flags) => Object.assign({ ok: true, updatedAt: '2026-12-09T01:00:00Z',
  campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 4, type: 'offline' },
  counts: { confirmed: rows.length, waiting: 0, posted: 0, total: rows.length }, regions: [], rows }, flags || {});
const ROWS = () => [row('@sample_a', [9000, 12000, 14000]), row('@sample_b', [20000, 25000, 22000]), row('@sample_c', [40000, 45000, 50000]), row('@sample_d', [70000, 80000, 90000]), row('@sample_none', null)];
const page = (rows, flags, lang) => runPage({ path: '/c/' + TOKEN, payload: payload(rows, flags), lang });
const run = (r, code) => vm.runInContext(code, r.ctx);
const html = fs.readFileSync(ROOT + 'client.html', 'utf8');
const m = (s, re) => assert.ok(re.test(s), 'expected to match ' + re);

test('P1 locked rows: More filters holds Nationality and Gender as locked rows (lock icon, note, no inputs), with the consent note under the toolbar', async () => {
  const r = await page(ROWS(), { showMetrics: true });
  const h = run(r, 'rosterBrand(tt())');
  m(h, /id="rmore"[^>]*aria-expanded="false"[^>]*aria-controls="rmorep"/);
  assert.ok(h.includes('More filters'));
  const lock = h.match(/<div class="lockrow">/g) || [];
  assert.equal(lock.length, 2, 'two locked rows');
  assert.ok(h.includes('Nationality') && h.includes('Gender'));
  assert.equal((h.match(/Needs creator consent\. Vively decides when it is on\./g) || []).length, 2);
  assert.ok(h.includes('Nationality and gender filters need creator consent. Vively decides when they are on.'));
  assert.ok(!/data-fk=|id="rfn"|id="rfg"|type="checkbox" data-nat/.test(h), 'a locked row has nothing to choose');
  /* the popover is closed on arrival */
  m(h, /id="rmorep"[^>]*hidden/);
});

test('P1 locked rows draw no creator data: a nationality or gender sent by mistake never reaches the screen', async () => {
  const rows = ROWS().map((x) => Object.assign(x, { nationality: 'Zzzland', gender: 'Qqqgender', country: 'Zzzland' }));
  for (const flags of [{ showMetrics: true }, {}]) {
    const r = await page(rows, flags);
    const all = r.out() + run(r, 'rosterBrand(tt())') + run(r, 'profileHtml(rows()[0], tt())') + run(r, 'profiles(tt())');
    assert.ok(!/Zzzland|Qqqgender/.test(all), 'nothing of nationality or gender is drawn');
  }
});

test('P1 Korean strings exist for the locked rows, note, More filters and the skip link (flagged for korean-language review)', async () => {
  const r = await page(ROWS(), { showMetrics: true }, 'ko-KR');
  const h = run(r, 'rosterBrand(tt())');
  assert.ok(h.includes('필터 더 보기') && h.includes('국적') && h.includes('성별'));
  assert.ok(h.includes('국적·성별 필터는 크리에이터 동의가 필요한 항목입니다. 사용 시점은 Vively가 정합니다.'));
  assert.equal((h.match(/크리에이터 동의가 필요한 항목입니다\. 사용 시점은 Vively가 정합니다\./g) || []).length, 3, 'two rows and the note share the sentence');
  assert.ok(run(r, 'tt().skip') === '본문으로 건너뛰기');
});

test('P1 the brand payload has no nationality, gender or country key anywhere, even though the fixture creators have them', async (t) => {
  if (!fs.existsSync(ROOT + 'node_modules/express')) return t.skip('no express');
  const port = 3390 + (process.pid % 9);
  const child = spawn(process.execPath, [ROOT + 'tools/creator-visuals-fixture.cjs'], { env: Object.assign({}, process.env, { PORT: String(port), METRICS: '1', GENDER: '0' }), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((res, rej) => { let o = ''; child.stdout.on('data', (d) => { o += d; if (/ready port/.test(o)) res(); }); setTimeout(() => rej(new Error('fixture did not start')), 8000); });
    const tok = (await (await fetch('http://127.0.0.1:' + port + '/__token')).json()).token;
    const text = await (await fetch('http://127.0.0.1:' + port + '/api/client/' + tok)).text();
    const keys = new Set(); const walk = (o) => { if (o && typeof o === 'object') for (const k of Object.keys(o)) { keys.add(k.toLowerCase()); walk(o[k]); } };
    walk(JSON.parse(text));
    ['nationality', 'gender', 'country', 'nat'].forEach((k) => assert.ok(!keys.has(k), 'brand payload key ' + k));
    assert.ok(!/Korean|Japanese|Thai|Vietnamese|French|American/.test(text.replace(/"campaign"[^]*?"counts"/, '')), 'no nationality word in the rows');
  } finally { child.kill(); }
});

test('P2 Avg views filter: drawn with four ranges only when reach readings exist; filters rows; shows a chip; Clear all resets it', async () => {
  const r = await page(ROWS(), { showMetrics: true });
  const h = run(r, 'rosterBrand(tt())');
  m(h, /<select class="input" id="rfv">/);
  ['Under 15,000', '15,000 to 29,999', '30,000 to 59,999', '60,000 or more'].forEach((l) => assert.ok(h.includes('>' + l + '<'), l));
  /* sample_a avg 11,666 -> a1; sample_b 22,333 -> a2; sample_c 45,000 -> a3; sample_d 80,000 -> a4; the row with no reading is in no range */
  const handles = (k) => run(r, 'roster.av = "' + k + '"; var L = rosterList(tt()).map(function (x) { return x.handle; }); roster.av = ""; L').slice();
  assert.deepEqual([...handles('a1')], ['@sample_a']);
  assert.deepEqual([...handles('a2')], ['@sample_b']);
  assert.deepEqual([...handles('a3')], ['@sample_c']);
  assert.deepEqual([...handles('a4')], ['@sample_d']);
  assert.equal(run(r, 'rosterList(tt()).length'), 5, 'no range chosen: all rows, including the one with no reading');
  run(r, 'roster.av = "a2"');
  const chips = run(r, 'rosterChips(tt())');
  assert.ok(chips.includes('data-rk="av"') && chips.includes('Avg views: 15,000 to 29,999') && chips.includes('id="rclear"'));
  run(r, 'roster.av = ""');
});

test('P2 Avg views filter: no reach data (switch off, or no readings) draws no filter, no chip and no More filters option for it', async () => {
  for (const flags of [{}, { showMetrics: true }]) {
    const rows = ROWS().map((x) => { const y = Object.assign({}, x); delete y.reach; return y; });
    const r = await page(rows, flags);
    const h = run(r, 'rosterBrand(tt())');
    assert.ok(!/id="rfv"/.test(h) && !/Avg views/.test(h), JSON.stringify(flags));
    run(r, 'roster.av = "a2"');
    assert.equal(run(r, 'rosterList(tt()).length'), 5, 'a stale choice cannot hide rows when there is no data');
    assert.ok(!run(r, 'rosterChips(tt())').includes('data-rk="av"'));
    /* the locked rows are still there: they do not depend on data */
    assert.ok(h.includes('id="rmore"'));
  }
});

test('P2 Korean strings for the Avg views filter', async () => {
  const r = await page(ROWS(), { showMetrics: true }, 'ko-KR');
  const h = run(r, 'rosterBrand(tt())');
  m(h, /id="rfv"/);
  assert.ok(h.includes('평균 조회수') && h.includes('모든 조회수 구간'));
});

test('P3 drawer: with reach readings the drawer draws the 3-post chart (values labelled, one accent dot, text alternative); a creator with none says Not found', async () => {
  const r = await page(ROWS(), { showMetrics: true });
  const d = run(r, 'profileHtml(rows()[0], tt())');
  assert.ok(d.includes('Views on the last 3 posts'));
  m(d, /<div class="dch" role="img" aria-label="Last 3 posts: 9,000, 12,000, 14,000">/);
  assert.equal((d.match(/<i class="dot/g) || []).length, 3);
  ['Post 1', 'Post 2', 'Post 3', '9,000', '12,000', '14,000'].forEach((s) => assert.ok(d.includes(s), s));
  assert.ok(!/style="[^"]*(transition|animation)/.test(d));
  const none = run(r, 'profileHtml(rows()[4], tt())');
  assert.ok(none.includes('Views on the last 3 posts') && none.includes('Not found. Fewer than 3 posts could be read.'));
  assert.ok(!none.includes('class="dch"'));
});

test('P3 drawer: switch off or no readings at all draws neither the chart nor the heading', async () => {
  const rows = ROWS().map((x) => { const y = Object.assign({}, x); delete y.reach; return y; });
  for (const flags of [{}, { showMetrics: true }]) {
    const r = await page(rows, flags);
    const d = run(r, 'profileHtml(rows()[0], tt())');
    assert.ok(!d.includes('dch') && !d.includes('last 3 posts') && !d.includes('Not found'), JSON.stringify(flags));
  }
});

test('P3 drawer chart escapes: a handle with markup in it is never put in the chart label', async () => {
  const r = await page([row('@a"><img src=x onerror=1>', [1000, 2000, 3000])], { showMetrics: true });
  const d = run(r, 'profileHtml(rows()[0], tt())');
  assert.ok(!/<img src=x/.test(d));
});

test('P3 Korean drawer strings', async () => {
  const r = await page(ROWS(), { showMetrics: true }, 'ko-KR');
  const none = run(r, 'profileHtml(rows()[4], tt())');
  assert.ok(none.includes('확인되지 않음. 조회수를 확인할 수 있는 게시물이 3개 미만입니다.'));
});

test('P4 skip link: first thing in the body, points at a focusable main, hidden until focused; click moves focus without changing the address', () => {
  m(html, /<body>\s*(<!--LOGO-DEFS-->)?[^]*?<a class="skip" id="skipLink" href="#main">Skip to content<\/a>/);
  assert.ok(html.indexOf('id="skipLink"') < html.indexOf('<div class="shell">'), 'before the shell, so it is the first tab stop');
  m(html, /<main id="main" tabindex="-1">/);
  m(html, /\.skip\{[^}]*position:fixed[^}]*\}/);
  m(html, /\.skip:focus\{[^}]*transform:none/);
  m(html, /\.skip\{[^}]*transition-property:/);
  assert.ok(!/\.skip\{[^}]*transition:\s*all/.test(html));
  m(html, /\$\('skipLink'\)\.addEventListener\('click'/);
});

test('P4 "Nothing is waiting": the brand Scheduler says so when no visit time is waiting for an answer, and stays silent for the team door', async () => {
  const r = await page(ROWS(), { showMetrics: true });
  run(r, 'SEL = { state: "sent", applicants: [] }');
  const a = run(r, 'brandScheduleForm()');
  assert.ok(a.includes('Nothing is waiting') && a.includes('When the Vively team changes a visit time, it shows up here.'));
  run(r, 'SEL = null');
  assert.equal(run(r, 'brandScheduleForm()'), '', 'no sent list yet: nothing to wait for, nothing drawn (as before)');
  const ko = await page(ROWS(), { showMetrics: true }, 'ko-KR');
  run(ko, 'SEL = { state: "sent", applicants: [] }');
  assert.ok(run(ko, 'brandScheduleForm()').includes('답변이 필요한 일정이 없습니다'));
});

test('P5 More filters: opens and closes from the button, Escape and a tap outside; its panel and popover only hold locked rows today (no invented options)', () => {
  m(html, /\$\('panels'\)\.addEventListener\('click'/);
  m(html, /closest\(e, '#rmore'\)/);
  m(html, /\.lockrow\{/);
  m(html, /\.rpop\{/);
  assert.ok(!/transition:\s*all/.test(html.match(/\.rpop\{[^}]*\}/)[0]));
});

test('not built here, on purpose: no banner, no Total posts column or sort, no watched handles, no platform toggle, no Sample data footer', () => {
  assert.ok(!/Total posts/.test(html) && !/Handles Vively watches/.test(html) && !/Sample data/.test(html) && !/Not part of this campaign/.test(html));
});
