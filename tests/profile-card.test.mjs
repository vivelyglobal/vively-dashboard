import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* Profiles card option A (research/pm-next/360, 370): big round photo (initial letter when none), handle in a fixed slot, status chip,
   quiet list of facts, Avg views row, one link. Handles only; nationality only while its switch is on; gender never; one column on a phone. */
const TOKEN = 'abcdefgh12345678', K1 = 'abcd1234efgh5678';
const row = (h, extra) => Object.assign({ handle: h, igUrl: 'https://www.instagram.com/' + String(h).replace(/^@/, '') + '/', bucket: 'confirmed', visitDate: '2026-12-20', visitTime: '14:00', people: 1, contentUrl: '', followers: 45000, postedDate: '', otherSns: ['TikTok'], contentTypes: ['Reel'], metrics: null,
  nationality: 'Japanese', gender: 'Female', fullName: 'Hana Realname', reach: { v: [9000, 12000, 14000], n: 3, asOf: '2026-12-26' } }, extra || {});
const payload = (rows, flags) => Object.assign({ ok: true, updatedAt: '2026-12-09T01:00:00Z',
  campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 4, type: 'offline' },
  counts: { confirmed: rows.length, waiting: 0, posted: 0, total: rows.length }, regions: [], rows }, flags || {});
const page = (rows, flags, lang) => runPage({ path: '/c/' + TOKEN, payload: payload(rows, flags), lang });
const run = (r, code) => vm.runInContext(code, r.ctx);
const css = fs.readFileSync(ROOT + 'client.html', 'utf8');

test('CARD A: with a picture key the photo slot is a 120px circle named for a screen reader; the key becomes data, never markup', async () => {
  const r = await page([row('@sample_a', { pics: { a: K1, t: ['', '', ''] } })], { showMetrics: true, showPics: true });
  const h = run(r, 'profiles(tt())');
  assert.match(h, /<i class="av" data-photo-slot data-pk="abcd1234efgh5678" data-wh="120x120" data-alt="Profile photo of @sample_a">/);
  assert.ok(!/<i class="av"[^>]*aria-hidden/.test(h), 'a named photo is not hidden');
  assert.ok(!/<img/i.test(h), 'no image element is written in the markup');
  assert.match(css, /\.prof \.av\{width:120px;height:120px;/);
});

test('CARD A: no picture key gives the initial letter in the same slot, hidden from a screen reader, and no data-pk', async () => {
  const r = await page([row('@sample_a'), row('@zed_b', { pics: { a: '', t: [K1, '', ''] } })], { showMetrics: true, showPics: true });
  const h = run(r, 'profiles(tt())');
  assert.equal((h.match(/<i class="av" aria-hidden="true">[SZ]<\/i>/g) || []).length, 2, 'both cards (no avatar key) show an initial: ' + h.slice(0, 400));
  assert.ok(!/data-pk=|data-alt=/.test(h));
});

test('CARD A: a hostile handle is text in the alt, the handle slot and the label', async () => {
  const r = await page([row('@x"><img src=x>', { pics: { a: K1, t: ['', '', ''] } })], { showMetrics: true, showPics: true });
  const h = run(r, 'profiles(tt())');
  assert.ok(!/<img/i.test(h)); assert.ok(!/"><img/.test(h));
});

test('CARD A: a brand sees the handle only: no full name, no gender, and nationality only while its switch is on', async () => {
  const off = run(await page([row('@sample_a')], { showMetrics: true }), 'profiles(tt())');
  assert.ok(!/Hana Realname|Female|Japanese|Nationality/.test(off), 'switch off: nothing of name, gender or nationality');
  assert.ok(off.includes('@sample_<wbr>a'), 'the handle breaks after an underscore');
  const on = run(await page([row('@sample_a')], { showMetrics: true, showNationality: true }), 'profiles(tt())');
  assert.match(on, /<dt>Nationality<\/dt><dd>Japanese<\/dd>/);
  assert.ok(!/Hana Realname|Female/.test(on));
  const gen = run(await page([row('@sample_a')], { showMetrics: true, showNationality: true, showGender: true }), 'profiles(tt())');
  assert.ok(!/Female|Gender/.test(gen), 'the card never shows gender');
});

test('CARD A: order of the facts, Avg views row with the line and the figure, status chip with its words, one link', async () => {
  const r = await page([row('@sample_a'), row('@sample_b', { reach: undefined, otherSns: [] })], { showMetrics: true, showNationality: true });
  const h = run(r, 'profiles(tt())');
  const cards = h.split('<article').slice(1);
  assert.equal(cards.length, 2);
  for (const c of cards) {
    const at = (s) => c.indexOf(s);
    assert.ok(at('class="av"') < at('class="phd"') && at('class="phd"') < at('class="pst"') && at('class="pst"') < at('<dl>') && at('<dl>') < at('class="pavg"') && at('class="pavg"') < at('class="igtxt"'));
    const dts = [...c.matchAll(/<dt>([^<]*)<\/dt>/g)].map((m) => m[1]);
    assert.deepEqual(dts, ['Followers', 'Nationality', 'Other active SNS', 'Type of content', 'Visit date'], 'the same rows on every card');
    assert.match(c, /class="status [a-z]+"><svg[^>]*>.*<\/svg>[A-Za-z ]+<\/span>/, 'the chip carries words, not only a colour');
    assert.equal((c.match(/<a /g) || []).length, 1, 'one link per card: View on Instagram (the handle is plain text, no second icon)');
    assert.ok(!/<strong><a/.test(c));
  }
  assert.match(cards[0], /class="spark"/); assert.match(cards[0], /14,000|11,667/);
  assert.match(cards[1], /<span class="nf">Not found<\/span>/, 'no reading: Not found, no invented number');
  assert.match(cards[1], /<dt>Other active SNS<\/dt><dd><span class="muted">–<\/span><\/dd>/, 'a dash where this card has none but another does');
});

test('CARD A: Korean reuses the existing labels; the one new string is the photo name', async () => {
  const r = await page([row('@sample_a', { pics: { a: K1, t: ['', '', ''] } })], { showMetrics: true, showPics: true, showNationality: true }, 'ko-KR');
  const h = run(r, 'profiles(tt())');
  assert.ok(h.includes('국적') && h.includes('평균 조회수') && h.includes('인스타그램 프로필 보기'));
  assert.ok(h.includes('data-alt="@sample_a 프로필 사진"'), 'owner first');
});

test('CARD A: the drawer opens with the 96px photo and the status chip, centered', async () => {
  const r = await page([row('@sample_a', { pics: { a: K1, t: ['', '', ''] } })], { showMetrics: true, showPics: true });
  const d = run(r, 'profileHtml(rows()[0], tt())');
  assert.match(d, /^<div class="dtop"><i class="av" data-photo-slot data-pk="abcd1234efgh5678" data-wh="96x96" data-alt="Profile photo of @sample_a">/);
  assert.match(css, /\.dtop \.av\{width:96px;height:96px/);
  const none = run(await page([row('@sample_a')], { showMetrics: true }), 'profileHtml(rows()[0], tt())');
  assert.match(none, /^<div class="dtop"><i class="av" aria-hidden="true">S<\/i>/);
});

test('CARD A: Creators table avatar is 40px; Profiles is one column at 639px and below', () => {
  assert.match(css, /\.roster \.av\{width:40px;height:40px;/);
  assert.match(css, /@media \(max-width:639px\)\{\n \.prof \.av\{width:96px;height:96px;/, 'phone photo 96px, desktop stays 120px');
  assert.match(css, /\.db \.fl\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/, 'drawer figures two by two');
  assert.match(css, /@media \(max-width:639px\)\{\n \.pgrid\{grid-template-columns:minmax\(0,1fr\);gap:16px\}/);
  assert.ok(!/\.pgrid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/.test(css), 'the two-across phone rule is gone');
});

test('CARD A: the picture is requested from our own path with its alt taken from data-alt; thumbnails stay decorative', () => {
  assert.match(css, /setAttribute\('alt', String\(el\.getAttribute\('data-alt'\) \|\| ''\)\)/);
  assert.match(css, /const thumbsHtml = /);
  assert.ok(!/const mosaicHtml/.test(css), 'the old collage is gone from the Profiles card');
});

test('CARD A: the sparkline scale note is on Profiles when the lines show (reused string), and not otherwise', async () => {
  const on = run(await page([row('@sample_a')], { showMetrics: true }), 'profiles(tt())');
  assert.match(on, /<p class="muted foot rvnote">[^<]*compare the numbers, not the slopes\.<\/p>/);
  const off = run(await page([row('@sample_a', { reach: undefined })], {}), 'profiles(tt())');
  assert.ok(!/rvnote/.test(off));
});

test('CARD A: a 30 character handle, with and without underscores, stays text inside the handle slot', async () => {
  const long = '@' + 'a_b'.repeat(10), solid = '@' + 'x'.repeat(30);
  const h = run(await page([row(long), row(solid)], { showMetrics: true }), 'profiles(tt())');
  assert.ok(h.includes('a_<wbr>b'), 'breaks after underscores');
  assert.ok(h.includes('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'), 'an unbroken handle is kept whole (CSS wraps it)');
  assert.match(css, /\.prof \.phd strong\{[^}]*overflow-wrap:break-word/);
  assert.match(css, /\.prof \.phd\{[^}]*min-width:0/);
});
