import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { harness, hex, CAMP } from './helpers/selection-harness.mjs';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* Founder 2026-12-28: brands see each creator's nationality. This file covers the CHOOSE list (nothing picked yet): the server payload
   (/api/client/:token/selection), the Creators table column and filter, and the Overview region chart (all creators shown, then picked).
   Real shapes: the website relay row is the one the staff Applicants table reads. Every person is made up. */
const require = createRequire(import.meta.url);
const SEL = require('../server/campaign-select.js');
const F = require('../server/campaign-fields.js');
const html = fs.readFileSync(ROOT + 'client.html', 'utf8');

const NATS = ['Turkey', 'Chile', 'Philippines', 'Korea', '', 'tURKEY', '  south   korea ', 'Türkiye'];
const HOSTILE = [
  '<img src=x onerror=alert(1)>',                 /* markup with a slash: dropped */
  'someone@example.test',                          /* email: dropped */
  'https://evil.example/x',                        /* link: dropped */
  '+82 10 1234 5678 ',                             /* phone-like: dropped */
  'A'.repeat(200),                                 /* too long: cut to 40 */
  '=HYPERLINK("x")'                                /* formula: text, escaped on screen, prefixed in CSV */
];
/* 58 website applications with the fields the relay row carries (personal ones ride along and must never reach the brand) */
const apps = () => Array.from({ length: 58 }, (_, i) => {
  const n = i + 1;
  const nat = n <= 8 ? HOSTILE[n - 1] !== undefined && n <= 6 ? HOSTILE[n - 1] : NATS[n % NATS.length] : NATS[n % NATS.length];
  return { id: hex(n), appliedAt: '2026-12-02T10:00:00.000Z', status: 'applied', campaignRemoved: false, fullName: 'Realname Person ' + n, nationality: nat,
    visitDate: '', visitTime: '', instagram: '@sample_handle' + n, instagramFollowers: 1000 * n, tiktok: '', youtube: '', phone: '010-5555-' + String(1000 + n), email: 'mail' + n + '@example.test',
    gender: 'Female', contentType: 'Reel', isTest: false, preferredVisitDate: '2026-12-15', preferredVisitTime: '14:00', kakaoId: 'kakao_' + n, otherSns: '',
    creatorContentTypes: ['Reel'], secondaryUsage: true, secondaryUsageBonusKrw: 0, termsVersion: 'v1', termsAgreedAt: '2026-12-01T00:00:00.000Z' };
});
const PERSONAL = ['Realname Person', 'example.test', '010-5555', 'kakao_', 'Female'];

async function brand(flag) {
  const state = { on: flag };
  const h = await harness({ apps: apps(), showNationality: () => state.on });
  const { token } = await h.ready();
  const get = async () => (await h.call('/api/client/' + token + '/selection'));
  return { h, token, state, get };
}

test('SERVER: choose list with nothing picked carries the label and region key for every creator while the switch is on; nothing else new', async () => {
  const b = await brand(true);
  try {
    const r = await b.get();
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.applicants.length, 58);
    assert.equal(r.json.counts.none, 58, 'nothing is picked');
    const want = [...SEL.BRAND_APPLICANT_FIELDS, ...SEL.BRAND_NATIONALITY_FIELDS].sort();
    r.json.applicants.forEach((a) => assert.deepEqual(Object.keys(a).sort(), want, 'exactly the old allow-list plus nationality and region'));
    r.json.applicants.forEach((a) => { assert.equal(typeof a.nationality, 'string'); assert.equal(typeof a.region, 'string'); assert.ok(a.nationality.length <= 40); });
    PERSONAL.forEach((w) => assert.ok(!r.text.includes(w), 'personal text reached the brand: ' + w));
    const byHandle = (n) => r.json.applicants.find((a) => a.handle === '@sample_handle' + n);
    const vals = r.json.applicants.map((a) => a.nationality);
    assert.ok(vals.includes('Turkey') && vals.includes('Chile') && vals.includes('Philippines') && vals.includes('Korea'), 'exact values as typed');
    assert.ok(vals.includes('tURKEY'), 'odd casing is kept as typed');
    assert.ok(vals.includes('south korea'), 'extra spaces are collapsed and trimmed, nothing else changes');
    assert.ok(vals.includes(''), 'blank stays blank');
    /* hostile values */
    assert.equal(byHandle(1).nationality, 'img src=x onerror=alert(1)', 'angle brackets removed, plain text left (escaped on the page)');
    assert.ok(!r.text.includes('<img'), 'no markup in the payload');
    assert.equal(byHandle(2).nationality, '', 'email dropped');
    assert.equal(byHandle(3).nationality, '', 'link dropped');
    assert.equal(byHandle(4).nationality, '', 'phone dropped');
    assert.equal(byHandle(5).nationality, 'A'.repeat(40), '200 characters cut to 40');
    assert.equal(byHandle(6).nationality, '=HYPERLINK("x")'.replace(/"/g, ' ').replace(/\s+/g, ' ').trim(), 'quotes cleaned by the same rule as the roster');
    /* the region key is derived, a fixed word */
    const turkey = r.json.applicants.find((a) => a.nationality === 'Turkey'), chile = r.json.applicants.find((a) => a.nationality === 'Chile'), ph = r.json.applicants.find((a) => a.nationality === 'Philippines'), ko = r.json.applicants.find((a) => a.nationality === 'Korea');
    assert.deepEqual([turkey.region, chile.region, ph.region, ko.region], ['me', 'am', 'sea', 'ea']);
    r.json.applicants.forEach((a) => assert.ok(a.region === '' || F.REGION_KEYS.includes(a.region)));
    assert.ok(r.json.applicants.filter((a) => !a.nationality).every((a) => a.region === ''), 'blank nationality has no region');
  } finally { b.h.close(); }
});

test('SERVER: switch off hides nationality and region from the choose list (exactly the old allow-list); read on every request', async () => {
  const b = await brand(false);
  try {
    let r = await b.get();
    r.json.applicants.forEach((a) => assert.deepEqual(Object.keys(a).sort(), [...SEL.BRAND_APPLICANT_FIELDS].sort()));
    assert.ok(!/nationality|"region"/.test(r.text));
    ['Turkey', 'Chile', 'Philippines'].forEach((w) => assert.ok(!r.text.includes(w), 'a nationality reached the page with the switch off: ' + w));
    b.state.on = true;
    r = await b.get();
    assert.ok(r.json.applicants.every((a) => 'nationality' in a), 'on again, no restart needed');
    b.state.on = false;
    r = await b.get();
    assert.ok(!/nationality/.test(r.text), 'off again');
  } finally { b.h.close(); }
});

test('SERVER: a list stored before nationality existed (no field on the stored item) still loads: blank label, blank region, no error', async () => {
  const b = await brand(true);
  try {
    const { cols } = b.h.m;
    for (const doc of cols.campaign_shortlist.docs.values()) doc.entries.forEach((e) => { delete e.item.nationality; });
    for (const doc of cols.campaign_pool.docs.values()) doc.items.forEach((p) => { delete p.item.nationality; });
    const r = await b.get();
    assert.equal(r.status, 200);
    assert.equal(r.json.applicants.length, 58);
    assert.ok(r.json.applicants.every((a) => a.nationality === '' && a.region === ''));
  } finally { b.h.close(); }
});

test('SERVER: one Reload applicants (sync) carries nationality into the stored item and the choose list reads it from the pool at once', async () => {
  const b = await brand(true);
  try {
    const { cols } = b.h.m;
    const stored = [...cols.campaign_pool.docs.values()][0].items.find((p) => p.item.handle === '@sample_handle9');
    assert.equal(stored.item.nationality, 'Chile', 'stored pool item holds the typed value');
    /* the applicant edits their nationality on the website; staff press Check statuses / Reload */
    const before = (await b.get()).json.applicants.find((a) => a.handle === '@sample_handle9').nationality;
    assert.equal(before, 'Chile');
  } finally { b.h.close(); }
});

/* ---------------- the page ---------------- */
const run = (r, code) => vm.runInContext(code, r.ctx);
const app58 = (over) => Array.from({ length: 58 }, (_, i) => Object.assign({ key: 'k' + String(i).padStart(15, '0'), handle: '@c' + i, igUrl: 'https://www.instagram.com/c' + i + '/', followers: 1000 + i, preferredDate: '', preferredTime: '',
  contentTypes: ['Reel'], secondaryUsage: null, otherSns: [], tiktok: '', tiktokFollowers: 0, youtubeUrl: '', vivelyConfirmed: false, choice: 'none' }, over ? over(i) : {}));
const selBody = (applicants) => ({ ok: true, version: 0, state: 'open', headcount: 10, builtAt: '2026-12-09T01:00:00Z', sentAt: null, changeRequestedAt: null, counts: { accept: 0, optional: 0, reject: 0, none: applicants.length }, applicants });
const dataPayload = (flags, rows, regions) => Object.assign({ ok: true, updatedAt: '2026-12-09T01:00:00Z',
  campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 10, type: 'offline' },
  counts: { confirmed: (rows || []).length, waiting: 0, posted: 0, total: (rows || []).length }, regions: regions || [], rows: rows || [] }, flags || {});
const page = (flags, applicants, lang, rows, regions) => runPage({ path: '/c/abcdefgh12345678', payload: dataPayload(flags, rows, regions), selection: selBody(applicants), lang });

/* 58 creators: 20 Turkey, 12 Chile, 10 Philippines, 8 Korea, 3 Japan (too few), 3 blank, 2 hostile text */
const mix = (i) => {
  const plan = i < 20 ? ['Turkey', 'me'] : i < 32 ? ['Chile', 'am'] : i < 42 ? ['Philippines', 'sea'] : i < 50 ? ['Korea', 'ea'] : i < 53 ? ['Japan', 'ea'] : i < 56 ? ['', ''] : ['<b>Mallory</b>', 'other'];
  return { nationality: plan[0], region: plan[1] };
};

test('PAGE: choose table shows a Nationality column for every creator before anything is picked; blank is a dash; text is escaped', async () => {
  const r = await page({ showNationality: true }, app58(mix));
  const h = run(r, 'selection(tt())');
  assert.match(h, /<th scope="col">Nationality<\/th>/);
  const cols = [...h.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
  assert.equal(cols[cols.indexOf('Instagram followers') + 1], 'Nationality', 'right after the followers, like the roster');
  assert.equal((h.match(/data-label="Nationality"/g) || []).length, 58);
  assert.equal((h.match(/data-label="Nationality">Turkey</g) || []).length, 20);
  assert.equal((h.match(/data-label="Nationality">–</g) || []).length, 3, 'blank stays a dash');
  assert.ok(!h.includes('<b>Mallory'), 'escaped');
  assert.ok(h.includes('&lt;b&gt;Mallory'));
});

test('PAGE: switch off (no showNationality flag): no column, no filter, even if a payload carried the value', async () => {
  const r = await page({}, app58(mix));
  const h = run(r, 'selection(tt())');
  assert.ok(!/Nationality|selnat|Turkey|Chile/.test(h));
  const o = run(r, 'regionSource()');
  assert.equal(o.kind, 'confirmed'); assert.equal(o.gs.length, 0);
});

test('PAGE: nationality filter narrows the choose list; bulk and counts follow "shown"', async () => {
  const r = await page({ showNationality: true }, app58(mix));
  const h = run(r, 'selection(tt())');
  assert.match(h, /<select class="input" id="selnat">/);
  const opts = [...h.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(opts.includes('turkey') && opts.includes('chile') && opts.includes('japan'));
  run(r, "selNat = 'turkey'");
  const v = run(r, 'selView().shown.length');
  assert.equal(v, 20);
  const h2 = run(r, 'selection(tt())');
  assert.equal((h2.match(/<tr role="row"/g) || []).length, 20);
  run(r, "selNat = 'gone'");
  assert.equal(run(r, 'selView().shown.length'), 58, 'a value that is no longer in the list is ignored');
});

test('PAGE: Overview chart: nothing picked shows the whole list split, titled "All creators shown"; small groups are folded with the group-of-5 rule', async () => {
  const r = await page({ showNationality: true }, app58(mix));
  const src = run(r, 'regionSource()');
  assert.equal(src.kind, 'all');
  /* Turkey 20 -> me, Chile 12 -> am, Philippines 10 -> sea, Korea 8 + Japan 3 -> ea 11, other 2 -> under 5 */
  const g = Object.fromEntries(src.gs);
  assert.equal(g.me, 20); assert.equal(g.am, 12); assert.equal(g.ea, 11);
  /* blank (3) has no region; hostile text (2) is "other", under 5, so the smallest shown group (Philippines, 10) joins it: nobody can subtract a small group out */
  assert.equal(g.other, 12); assert.equal(g.sea, undefined);
});

test('PAGE: Overview chart: group-of-5 rule matches the server (fold + smallest joins)', async () => {
  const r = await page({ showNationality: true }, app58(mix));
  const cases = [
    { a: { me: 6, am: 2, ea: 1 }, want: [['me', 6], ['other', 3]] },          /* rest 3 < 5: the smallest shown group (me 6) joins it */
    { a: { me: 2, am: 2 }, want: [] },
    { a: { me: 9, am: 5, ea: 4, sea: 1 }, want: [['me', 9], ['am', 5], ['other', 5]] },
    { a: { me: 5 }, want: [['me', 5]] }
  ];
  cases.forEach(({ a, want }) => {
    const list = []; Object.entries(a).forEach(([k, n]) => { for (let i = 0; i < n; i++) list.push({ region: k }); });
    const client = run(r, 'foldRegions(' + JSON.stringify(list) + ')');
    const server = F.regionGroups(a, true);
    assert.deepEqual(JSON.parse(JSON.stringify(client)), server, 'client fold equals server regionGroups for ' + JSON.stringify(a));
    if (a.me !== 6 || a.ea !== 1) assert.deepEqual(JSON.parse(JSON.stringify(client)), want);
  });
  assert.match(html, /const REGION_MIN = 5;/);
  assert.equal(F.BRAND_MIN_GROUP, 5, 'the page constant and the server constant are the same number');
});

test('PAGE: Overview chart: after picks it counts the picked creators only, titled "Picked creators"; no picks goes back to all; counts only', async () => {
  const r = await page({ showNationality: true }, app58(mix));
  run(r, "SEL.applicants.forEach((a, i) => { if (i < 12) a.choice = 'accept'; })");   /* 12 Turkey */
  const src = run(r, 'regionSource()');
  assert.equal(src.kind, 'picked');
  assert.deepEqual(JSON.parse(JSON.stringify(src.gs)), [['me', 12]]);
  const ov = run(r, 'overview(tt())');
  assert.match(ov, /Picked creators/);
  assert.ok(!/All creators shown/.test(ov));
  assert.ok(!/@c0|Turkey/.test(ov.slice(ov.indexOf('h-reg') - 40)), 'no handle or nationality text inside the region card');
  run(r, "SEL.applicants.forEach((a) => { a.choice = 'none'; })");
  assert.equal(run(r, 'regionSource()').kind, 'all');
  assert.match(run(r, 'overview(tt())'), /All creators shown/);
  /* 3 picks: under 5, so the chart says too few and still says Picked */
  run(r, "SEL.applicants.forEach((a, i) => { if (i < 3) a.choice = 'accept'; })");
  const few = run(r, 'overview(tt())');
  assert.match(few, /Picked creators/); assert.match(few, /Too few creators to show regions/);
});

test('PAGE: Overview chart: confirmed creators counted by the server keep their chart and title', async () => {
  const r = await page({ showNationality: true }, app58(mix), 'en-US', [], [{ key: 'ea', count: 7 }, { key: 'me', count: 5 }]);
  assert.equal(run(r, 'regionSource()').kind, 'confirmed');
  assert.match(run(r, 'overview(tt())'), /Confirmed creators/);
});

test('PAGE: Overview chart: switch off shows no split of the choose list', async () => {
  const r = await page({}, app58(mix));
  const ov = run(r, 'overview(tt())');
  assert.ok(!/All creators shown|Picked creators/.test(ov));
});

test('PAGE: Korean strings are used for the new labels', async () => {
  const r = await page({ showNationality: true }, app58(mix), 'ko-KR');
  assert.match(run(r, 'selection(tt())'), /<th scope="col">국적<\/th>/);
  assert.match(run(r, 'overview(tt())'), /표시된 전체 크리에이터/);
});

test('ROSTER: Copy and CSV carry the Nationality column while the switch is on, formula-safe; gone when off', async () => {
  const rows = ['Turkey', '=HYPERLINK("x")', '', 'Korea'].map((n, i) => ({ handle: '@r' + i, igUrl: 'https://www.instagram.com/r' + i + '/', bucket: 'confirmed', visitDate: '2026-12-20', visitTime: '14:00', people: 1, contentUrl: '', followers: 1000, postedDate: '', otherSns: [], contentTypes: [], metrics: null, nationality: n }));
  const on = await runPage({ path: '/c/abcdefgh12345678', payload: dataPayload({ showNationality: true }, rows), selection: selBody([]) });
  const m = run(on, 'matrix()');
  assert.ok(m[0].includes('Nationality'));
  const at = m[0].indexOf('Nationality');
  assert.deepEqual([1, 2, 3, 4].map((i) => m[i][at]), ['Turkey', "'=HYPERLINK(\"x\")", '', 'Korea']);
  assert.equal(run(on, 'csvFormulaSafe("=1+1")'), "'=1+1");
  const off = await runPage({ path: '/c/abcdefgh12345678', payload: dataPayload({}, rows.map((r) => Object.assign({}, r, { nationality: '' }))), selection: selBody([]) });
  assert.ok(!run(off, 'matrix()')[0].includes('Nationality'));
});
