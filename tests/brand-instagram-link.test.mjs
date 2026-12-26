import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runPage } from './helpers/client-page.mjs';

/* "View on Instagram": a quiet text link in the creator drawer and on each Profiles card. Only the allow-listed
   igUrl the server already sends is used; the page accepts only https on instagram.com / www.instagram.com. */
const TOKEN = 'abcdefgh12345678';
const row = (h, igUrl) => ({ handle: h, igUrl, bucket: 'confirmed', visitDate: '2026-12-20', visitTime: '14:00', people: 1, contentUrl: '', followers: 5000, postedDate: '', otherSns: [], contentTypes: [], metrics: null });
const payload = (rows) => ({ ok: true, updatedAt: '2026-12-09T01:00:00Z',
  campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 4, type: 'offline' },
  counts: { confirmed: rows.length, waiting: 0, posted: 0, total: rows.length }, regions: [], rows });
const page = (rows, lang) => runPage({ path: '/c/' + TOKEN, payload: payload(rows), lang });
const run = (r, code) => vm.runInContext(code, r.ctx);
const links = (html) => html.match(/<a class="igtxt"[^>]*>/g) || [];

test('INSTAGRAM LINK: drawer and Profiles card show one quiet link, new tab, rel noopener noreferrer, the label, and the exact Instagram address', async () => {
  const r = await page([row('@sample_a', 'https://www.instagram.com/sample_a/'), row('@sample_b', 'https://instagram.com/sample_b')]);
  const drawer = run(r, 'profileHtml(rows()[0], tt())'), cards = run(r, 'profiles(tt())');
  for (const html of [drawer, cards]) {
    const a = links(html);
    assert.ok(a.length >= 1);
    for (const tag of a) { assert.match(tag, /target="_blank"/); assert.match(tag, /rel="noopener noreferrer"/); assert.match(tag, /href="https:\/\/(www\.)?instagram\.com\//); }
    assert.ok(html.includes('View on Instagram'));
  }
  assert.equal(links(drawer).length, 1);
  assert.equal(links(cards).length, 2, 'one link per card');
  assert.ok(cards.includes('href="https://instagram.com/sample_b"'));
});

test('INSTAGRAM LINK: a javascript:, http, look-alike host, login-part, port or empty address draws no link and no href at all', async () => {
  const bad = ['javascript:alert(1)', 'http://www.instagram.com/x/', 'https://evil.example/instagram.com/x', 'https://instagram.com.evil.example/x', 'https://www.instagram.com@evil.example/x',
    'https://user:pw@instagram.com/x', 'https://www.instagram.com:8443/x', 'https://notinstagram.com/x', 'data:text/html,hi', '', '//instagram.com/x'];
  for (const u of bad) {
    const r = await page([row('@sample_bad', u)]);
    assert.equal(run(r, 'igHref(rows()[0].ig)'), '', 'igHref rejects ' + u);
    const drawer = run(r, 'profileHtml(rows()[0], tt())'), cards = run(r, 'profiles(tt())');
    assert.equal(links(drawer).length, 0, 'drawer: no link for ' + u);
    assert.equal(links(cards).length, 0, 'card: no link for ' + u);
    assert.ok(!/View on Instagram/.test(drawer + cards), 'no label for ' + u);
    assert.ok(!/href="javascript:/i.test(drawer + cards));
  }
});

test('INSTAGRAM LINK: Korean label, and a hostile handle in the label is text', async () => {
  const r = await page([row('@x"><img src=x>', 'https://www.instagram.com/x/')], 'ko-KR');
  const drawer = run(r, 'profileHtml(rows()[0], tt())');
  assert.ok(drawer.includes('인스타그램 프로필 보기'));
  assert.ok(!/<img/i.test(drawer));
});

test('INSTAGRAM LINK: igHref table: look-alike, trailing dot, userinfo, scheme and protocol tricks are refused; plain Instagram profile addresses are kept', async () => {
  const r = await page([row('@sample_a', '')]);
  const no = ['JAVASCRIPT:alert(1)', 'HTTP://WWW.INSTAGRAM.COM/x/', 'https://instagram.com./x', 'https://www.instagram.com./x/', 'https://instagram.com.evil.com/x',
    'https://www.instagram.com.evil.com/x/', 'https://instagram.com@evil.com/x', 'https://www.instagram.com@evil.com/', 'https://evil.com/@instagram.com',
    'javascript:alert(1)', 'data:text/html,<b>x</b>', 'http://instagram.com/x', '//instagram.com/x', '\\\\instagram.com\\x', null, undefined, 42];
  for (const u of no) assert.equal(vm.runInContext('igHref(' + JSON.stringify(u === undefined ? null : u) + ')', r.ctx), '', 'refused: ' + String(u));
  assert.equal(vm.runInContext('igHref("https://www.instagram.com/sample_a/")', r.ctx), 'https://www.instagram.com/sample_a/');
  assert.equal(vm.runInContext('igHref("https://instagram.com/sample_a")', r.ctx), 'https://instagram.com/sample_a');
});

test('INSTAGRAM LINK: the roster icon uses the same check (Instagram only, new tab, noopener noreferrer) and draws nothing for other hosts', async () => {
  const r = await page([row('@sample_a', 'https://www.instagram.com/sample_a/')]);
  const ok = vm.runInContext('rosterCell({i:0,handle:"@sample_a",ig:"https://www.instagram.com/sample_a/"}, "ig", tt())', r.ctx);
  assert.match(ok, /<a class="igl" href="https:\/\/www\.instagram\.com\/sample_a\/" target="_blank" rel="noopener noreferrer"/);
  for (const u of ['https://example.com/x', 'https://instagram.com.evil.com/x', 'http://instagram.com/x', 'javascript:alert(1)']) {
    const bad = vm.runInContext('rosterCell({i:0,handle:"@sample_a",ig:' + JSON.stringify(u) + '}, "ig", tt())', r.ctx);
    assert.ok(!/class="igl"/.test(bad), 'no icon link for ' + u);
  }
});
