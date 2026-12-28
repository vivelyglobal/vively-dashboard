import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* Brand Overview: the Campaign progress hemicycle (one dot per place). The layout code is cut out of client.html between its two marker
   comments and run on its own, so what is tested is the shipping code. Fake data only. */
const html = fs.readFileSync(ROOT + 'client.html', 'utf8');
const block = html.slice(html.indexOf('/* HEMI-START */'), html.indexOf('/* HEMI-END */'));
const ctx = vm.createContext({ Math, Array, Object, Number });
vm.runInContext(block + '\nthis.api = { hemicycleLayout, assignStages, hemiSeat, HEMI_ORDER, HEMI_CAP };', ctx);
const H = ctx.api;

test('LAYOUT: exactly one dot per place, for 0, 1, 2, 5, 30, 100 and 400', () => {
  for (const n of [0, 1, 2, 5, 30, 100, 400]) assert.equal(H.hemicycleLayout(n).dots.length, n, 'places ' + n);
  assert.equal(H.hemicycleLayout(-3).dots.length, 0);
  assert.equal(H.hemicycleLayout(NaN).dots.length, 0);
  assert.equal(H.hemicycleLayout('x').dots.length, 0);
  const z = H.hemicycleLayout(0);
  assert.deepEqual([z.width, z.height, z.dot], [0, 0, 0]);
});

test('LAYOUT: dots run left to right (angle never increases), and the stage order follows it', () => {
  const lay = H.hemicycleLayout(30);
  for (let i = 1; i < lay.dots.length; i++) assert.ok(lay.dots[i].theta <= lay.dots[i - 1].theta + 1e-9, 'dot ' + i);
  const st = Array.from(H.assignStages(lay.dots, [2, 3, 5, 2, 18]));
  assert.equal(st.length, 30);
  assert.deepEqual(st.slice(0, 2), ['up', 'up']);
  assert.deepEqual(st.slice(2, 5), ['wait', 'wait', 'wait']);
  assert.equal(st.filter((k) => k === 'before').length, 5);
  assert.equal(st.filter((k) => k === 'undated').length, 2);
  assert.equal(st.filter((k) => k === 'open').length, 18);
  assert.deepEqual(st.slice(-18), new Array(18).fill('open'));
  /* fewer counts than dots: the rest is open; never undefined */
  assert.ok(Array.from(H.assignStages(lay.dots, [0, 0, 0, 0, 0])).every((k) => k === 'open'));
});

test('LAYOUT: scaling at 5 / 30 / 100: dots never exceed 16, shrink as places grow, and stay inside the box and apart', () => {
  const sizes = {};
  for (const n of [1, 5, 30, 100, 400]) {
    const lay = H.hemicycleLayout(n); sizes[n] = lay.dot;
    assert.ok(lay.dot <= 16 + 1e-9 && lay.dot >= 4 - 1e-9, 'dot size at ' + n + ': ' + lay.dot);
    lay.dots.forEach((d) => { assert.ok(d.x - lay.dot / 2 >= -1e-6 && d.x + lay.dot / 2 <= lay.width + 1e-6 && d.y - lay.dot / 2 >= -1e-6 && d.y + lay.dot / 2 <= lay.height + 1e-6, 'inside at ' + n); });
    if (n <= 100) for (let i = 0; i < lay.dots.length; i++) for (let j = i + 1; j < lay.dots.length; j++) {
      const dist = Math.hypot(lay.dots[i].x - lay.dots[j].x, lay.dots[i].y - lay.dots[j].y);
      assert.ok(dist >= lay.dot * 0.99, 'dots ' + i + ' and ' + j + ' overlap at ' + n + ' places');
    }
  }
  assert.ok(sizes[5] >= sizes[30] && sizes[30] >= sizes[100] && sizes[100] >= sizes[400], JSON.stringify(sizes));
  assert.ok(sizes[100] < sizes[5], 'many places get smaller dots');
  /* the drawing is smaller than the first prototype (about 275 px wide for 30 places): founder asked for 60 to 65 percent */
  assert.ok(H.hemicycleLayout(30).width <= 200, 'width at 30: ' + H.hemicycleLayout(30).width);
  assert.ok(H.hemicycleLayout(100).width <= 215);
  /* a hole is kept free for the number */
  assert.ok(H.hemicycleLayout(100).inner >= 26);
});

test('DOT: the shapes carry the stage as well as the colour (tick, ring, dash), and a small dot drops tick and dash', () => {
  assert.match(H.hemiSeat('up', 10, 10, 16), /class="tick"/);
  assert.doesNotMatch(H.hemiSeat('up', 10, 10, 10), /tick/);
  assert.match(H.hemiSeat('open', 10, 10, 16), /stroke-dasharray/);
  assert.doesNotMatch(H.hemiSeat('open', 10, 10, 8), /stroke-dasharray/);
  assert.match(H.hemiSeat('wait', 10, 10, 16), /class="st-wait"/);
  assert.match(H.hemiSeat('before', 10, 10, 16, 40), /--dl:40ms/);
});

const payload = (over) => Object.assign({ ok: true, campaign: { name: 'Sample', start: '2026-12-01', end: '2099-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 5, type: 'offline' },
  counts: { confirmed: 2, waiting: 1, posted: 1, total: 4 }, regions: [],
  rows: [
    { handle: '@s_up', igUrl: 'https://www.instagram.com/s_up/', bucket: 'posted', visitDate: '2026-12-05', visitTime: '', people: 1, contentUrl: 'https://www.instagram.com/reel/abc123/' },
    { handle: '@s_wait', igUrl: 'https://www.instagram.com/s_wait/', bucket: 'waiting', visitDate: '2026-12-06', visitTime: '', people: 1, contentUrl: '' },
    { handle: '@s_b1', igUrl: 'https://www.instagram.com/s_b1/', bucket: 'confirmed', visitDate: '2099-12-20', visitTime: '', people: 1, contentUrl: '' },
    { handle: '@s_b2', igUrl: 'https://www.instagram.com/s_b2/', bucket: 'confirmed', visitDate: '2099-12-21', visitTime: '', people: 1, contentUrl: '' }] }, over || {});
const label = (out) => { const m = out.match(/role="img" aria-label="(Campaign progress, each dot[^"]*)"/) || out.match(/role="img" aria-label="(캠페인 진행 현황[^"]*)"/); return m && m[1]; };

test('PAGE: the progress card is a hemicycle with an aria summary of the counts; the old bar is gone', async () => {
  const out = (await runPage({ path: '/c/abcdefgh12345678', payload: payload() })).out();
  assert.equal(label(out), 'Campaign progress, each dot is one place. 4 of 5 places confirmed. Uploaded 1, waiting for upload 1, not visited yet 2, date not set 0, open places 1.');
  assert.ok(out.includes('class="hemi"') && out.includes('class="halves"'));
  assert.ok(!out.includes('class="places') && !/class="k-(up|wait|before|undated|open)/.test(out), 'the old segmented bar markup is still there');
  /* big number is the confirmed count, small caption says of N */
  assert.match(out, /<text class="hn" data-count="4"[^>]*>4<\/text>/);
  assert.ok(out.includes('of 5 creators confirmed'));
  const ko = (await runPage({ path: '/c/abcdefgh12345678', payload: payload(), lang: 'ko-KR' })).out();
  assert.ok(ko.includes('모집 5명 중 확정') && !ko.includes('/ 모집'), 'Korean caption');
  /* one dot per place in the drawing (5 places) plus one swatch per legend item (5) */
  const svg = out.slice(out.indexOf('class="hemi"'), out.indexOf('</svg>', out.indexOf('class="hemi"')));
  assert.equal((svg.match(/class="seat"/g) || []).length, 5);
  /* the right half is redrawn: direct end labels, no key above the chart */
  assert.ok(out.includes('class="endl"') && !out.includes('class="legend"'));
  /* the Table view button still has both tables */
  assert.ok(out.includes('data-tv="progress"'));
  assert.ok(out.includes('<caption class="sr">Campaign progress</caption>') && out.includes('<caption class="sr">Visits and posts over time</caption>'));
  assert.ok(!/NaN|undefined|Infinity/.test(out), 'a bad value reached the screen');
});

test('PAGE: Korean summary is used with the Korean language (draft wording, awaiting review)', async () => {
  const out = (await runPage({ path: '/c/abcdefgh12345678', payload: payload(), lang: 'ko-KR' })).out();
  assert.equal(label(out), '캠페인 진행 현황. 점 하나는 한 자리입니다. 전체 5자리 중 4명 확정. 업로드 완료 1명, 업로드 대기 1명, 방문 전 2명, 날짜 미정 0명, 남은 자리 1.');
});

test('PAGE: edge data: nobody confirmed, no places, over the target, a huge target', async () => {
  const none = (await runPage({ path: '/c/abcdefgh12345678', payload: payload({ rows: [], counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 } }) })).out();
  assert.match(label(none), /0 of 5 places confirmed\. Uploaded 0, waiting for upload 0, not visited yet 0, date not set 0, open places 5\./);
  assert.ok(none.includes('No confirmed creators yet') && none.includes('Not enough dates yet'));
  assert.ok(!none.includes('data-tv="progress"'), 'no table button without data');
  const zero = (await runPage({ path: '/c/abcdefgh12345678', payload: payload({ rows: [], campaign: { name: 'N', start: '', end: '', status: { key: 'preparing', en: 'Preparing', ko: '준비 중' }, headcount: 0, type: 'offline' } }) })).out();
  assert.ok(zero.includes('No places set yet') && !zero.includes('class="hemi"'));
  const over = (await runPage({ path: '/c/abcdefgh12345678', payload: payload({ campaign: { name: 'N', start: '2026-12-01', end: '', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 2, type: 'offline' } }) })).out();
  assert.match(label(over), /4 of 4 places confirmed\./, 'more creators than places: every creator still has a dot');
  const huge = (await runPage({ path: '/c/abcdefgh12345678', payload: payload({ campaign: { name: 'N', start: '2026-12-01', end: '', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 99999, type: 'offline' } }) })).out();
  assert.match(label(huge), /4 of 99999 places confirmed/);
  assert.ok((huge.match(/class="seat"/g) || []).length <= 5, 'a huge target draws no dots (only the legend swatches)');
});

test('SECURITY: a huge headcount never allocates or loops per place (assignStages and the page finish fast)', async () => {
  const lay = H.hemicycleLayout(30);
  for (const big of [1e7, 1e9, Number.MAX_SAFE_INTEGER]) {
    const t0 = Date.now();
    const st = H.assignStages(lay.dots, [0, 0, 0, 0, big]);
    assert.equal(st.length, 30);
    assert.ok(st.every((k) => k === 'open'));
    assert.equal(H.assignStages([], [big, big, big, big, big]).length, 0);
    assert.ok(Date.now() - t0 < 200, 'slow for ' + big);
  }
  for (const big of [1e9, Number.MAX_SAFE_INTEGER]) {
    const t0 = Date.now();
    const out = (await runPage({ path: '/c/abcdefgh12345678', payload: payload({ campaign: { name: 'N', start: '2026-12-01', end: '', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: big, type: 'offline' } }) })).out();
    assert.ok(out.includes('class="hemi"') && !/NaN|Infinity/.test(out));
    assert.ok((out.match(/class="seat"/g) || []).length <= 5, 'no dots drawn for a huge target');
    assert.ok(Date.now() - t0 < 1500, 'page slow for ' + big);
  }
});

test('LAYOUT: the hole is sized from the number, so the digits keep clear of the first row of dots', () => {
  for (const [n, total] of [[0, 30], [30, 30], [12, 30], [100, 100], [1234, 1300 > 400 ? 400 : 1300]]) {
    const digits = String(n).length, fs = digits <= 2 ? 22 : digits === 3 ? 19 : 15;
    const need = Math.hypot(digits * fs * 0.65 / 2, fs * 0.84) + 16 / 2 + 8;
    const lay = H.hemicycleLayout(total, { minInner: need });
    assert.ok(lay.inner >= need - 1e-6, 'inner ' + lay.inner + ' need ' + need);
    /* the nearest dot centre is at least (corner + dot radius + 8) away from the number's top corner */
    const cx = lay.width / 2, cy = lay.height - lay.dot / 2 - fs * 0.12 - 0 , halfW = digits * fs * 0.65 / 2;
    for (const corner of [[cx - halfW, cy - fs * 0.72], [cx + halfW, cy - fs * 0.72], [cx - halfW, cy], [cx + halfW, cy]]) {
      lay.dots.forEach((d) => assert.ok(Math.hypot(d.x - corner[0], d.y - corner[1]) >= lay.dot / 2 + 4, 'digit corner touches a dot at ' + n + ' of ' + total));
    }
  }
});

test('CSS: the five stage dots have a ring of the same hue, the tokens exist for light and dark, and motion is switched off for reduced motion and phones', () => {
  for (const k of ['ok', 'done', 'none', 'yel', 'rose']) assert.equal((html.match(new RegExp('--pa-' + k + '-fill:', 'g')) || []).length, 3, k + ' fill in light + 2 dark blocks');
  for (const k of ['ok', 'done', 'none']) assert.match(html, new RegExp('\\.st-[a-z]+\\{[^}]*stroke:var\\(--pa-' + k + '-line\\)'));
  assert.match(html, /@media \(max-width:820px\)\{\.in \.hemi \.seat\{animation:none!important\}\}/);
  assert.match(html, /prefers-reduced-motion:reduce\)\{\*,\*::before,\*::after\{animation:none!important/);
  assert.match(html, /\.hemi svg\{display:block;width:100%;height:auto/);
});
