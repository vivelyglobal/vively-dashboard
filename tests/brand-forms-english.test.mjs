/* Brand forms: the English tab. Google is a stand-in; every value is made up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const { mountWebsiteApi } = require('../server/website-api.js');

const KO = ['타임스탬프', '브랜드/업체명', '캠페인 유형', '한줄 소개', '희망 플랫폼', '가격', '필수 언급', '추가 요청'];
const EN = ['Timestamp', 'Brand/Company name', 'Campaign type', 'One-line introduction', 'Preferred platform', 'Price', 'Required mentions', 'Additional request'];
const ORIG = [
  ['2026. 12. 1 오전 9:00:00', 'Brand One', '택배형', '한국어 소개 1', 'Instagram', '30000', '한국어 언급 1', '한국어 요청 1'],
  ['2026. 12. 2 오전 9:00:00', 'Brand Two', '방문형', '한국어 소개 2', 'TikTok', '', '한국어 언급 2', ''],
  ['2026. 12. 3 오후 3:00:00', 'Brand Three', '택배형', '한국어 소개 3', 'Instagram', '', '', '']
];
const ENG = [
  ['2026. 12. 1 오전 9:00:00', 'Brand One', 'Delivery', 'English intro 1', 'Instagram', '30,000 KRW', 'English mention 1', 'English request 1'],
  ['2026. 12. 2 오전 9:00:00', 'Brand Two', 'Visit', 'English intro 2', 'TikTok', '', 'English mention 2', ''],
  ['2026. 12. 3 오후 3:00:00', 'Brand Three', 'Delivery', 'English intro 3', 'Instagram', '', '', '']
];

/* tabs: { title: { headers, rows } } */
function google(tabs, { failTab = '' } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const dec = decodeURIComponent(url); calls.push(dec);
    const u = new URL(url);
    let body;
    if (u.pathname.endsWith('values:batchGet')) {
      body = { valueRanges: u.searchParams.getAll('ranges').map((r) => {
        const [t, rng] = r.split('!'); const title = t.slice(1, -1).replace(/''/g, "'");
        if (title === failTab) throw new Error('boom');
        const tab = tabs[title];
        if (rng === 'A1:ZZ1') return { values: [tab.headers] };
        const c = rng.split(':')[0].charCodeAt(0) - 65;
        return { values: [[tab.headers[c]]].concat(tab.rows.map((row) => [row[c]])) };
      }) };
    } else body = { sheets: Object.keys(tabs).map((title, i) => ({ properties: tabs[title].gid === null ? { title } : { title, sheetId: tabs[title].gid || 1000 + i } })) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetchImpl, calls };
}
async function load(tabs, opts) {
  const g = google(tabs, opts);
  const app = express(); app.use(express.json());
  mountWebsiteApi(app, { requireStaff: (h) => (req, res) => { req.session = { email: 'a@vively.test' }; return h(req, res); }, fetchImpl: g.fetchImpl,
    env: { WEBSITE_SECTION_EMAILS: 'a@vively.test', BRAND_FORM_SHEET: 'x'.repeat(30) }, brandForms: { getToken: async () => 't', getCollection: async () => null } });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const r = await fetch('http://127.0.0.1:' + srv.address().port + '/api/website/brand-forms');
  const body = await r.json(); srv.close();
  return { body, data: body.data, calls: g.calls, item: (b) => body.data.items.find((i) => i.brand === b) };
}
const orig = (rows = ORIG) => ({ 'Form Responses 1': { headers: KO, rows } });
const withEn = (headers, rows, title = 'Form Response English', o = ORIG) => Object.assign({ 'Form Responses 1': { headers: KO, rows: o } }, { [title]: { headers, rows } });

test('English tab with English headers: free text in English, ids identical to the original-only import', async () => {
  const base = await load(orig());
  const r = await load(withEn(EN, ENG));
  assert.deepEqual(r.data.items.map((i) => i.id), base.data.items.map((i) => i.id));
  assert.deepEqual(r.data.items.map((i) => i.brand), base.data.items.map((i) => i.brand));
  assert.equal(r.data.english.used, true); assert.equal(r.data.english.joined, 3);
  const one = r.item('Brand One');
  assert.match(one.draft.fields.description, /English intro 1/);
  assert.equal(one.draft.fields.captionGuidelines, 'English mention 1');
  assert.equal(one.draft.fields.budget, '30,000 KRW');
  assert.equal(one.draft.fields.experienceType, 'Online Only (No-visit)', 'classification still from the original wording');
  assert.equal(r.item('Brand Two').draft.fields.experienceType, 'Offline Visit Needed');
  assert.deepEqual(one.english.fields.sort(), ['intro', 'mentions', 'price', 'request'].sort());
  assert.match(base.item('Brand One').draft.fields.description, /한국어 소개 1/);
  assert.equal(base.data.english.used, false);
});

test('English tab with Korean headers works too (also the plural tab name, any case)', async () => {
  const r = await load(withEn(KO, ENG, 'FORM RESPONSES ENGLISH'));
  assert.equal(r.data.english.used, true);
  assert.match(r.item('Brand Two').draft.fields.description, /English intro 2/);
});

test('#N/A, Loading and empty English cells fall back to the original wording per field', async () => {
  const eng = ENG.map((x) => x.slice());
  eng[0][3] = '#N/A'; eng[0][6] = 'Loading...'; eng[0][7] = 'Loading…'; eng[0][5] = '#ERROR!';
  eng[1][3] = ''; eng[1][6] = '#VALUE!';
  const r = await load(withEn(EN, eng));
  const one = r.item('Brand One').draft, two = r.item('Brand Two').draft;
  assert.match(one.fields.description, /한국어 소개 1/);
  assert.equal(one.fields.captionGuidelines, '한국어 언급 1');
  assert.equal(one.fields.budget, '30000');
  assert.match(JSON.stringify(one.staff), /한국어 요청 1/);
  assert.match(two.fields.description, /한국어 소개 2/);
  assert.equal(two.fields.captionGuidelines, '한국어 언급 2');
  assert.doesNotMatch(JSON.stringify(r.body), /#N\/A|#VALUE|Loading|#ERROR/);
});

test('rows in another order are joined by timestamp, not by row number', async () => {
  const r = await load(withEn(EN, ENG.slice().reverse()));
  assert.match(r.item('Brand One').draft.fields.description, /English intro 1/);
  assert.match(r.item('Brand Three').draft.fields.description, /English intro 3/);
  const shifted = ENG.slice(1);                        /* the first row is missing */
  const s = await load(withEn(EN, shifted));
  assert.match(s.item('Brand One').draft.fields.description, /한국어 소개 1/, 'no match: original, never the next row');
  assert.match(s.item('Brand Two').draft.fields.description, /English intro 2/);
  assert.equal(s.data.english.unmatched, 1);
});

test('duplicate timestamps are not joined (original kept)', async () => {
  const dupOrig = ORIG.map((x) => x.slice()); dupOrig[1][0] = dupOrig[0][0];
  const dupEng = ENG.map((x) => x.slice()); dupEng[1][0] = dupEng[0][0];
  const a = await load(withEn(EN, dupEng, undefined, dupOrig));
  assert.match(a.item('Brand One').draft.fields.description, /한국어 소개 1/);
  assert.match(a.item('Brand Two').draft.fields.description, /한국어 소개 2/);
  assert.match(a.item('Brand Three').draft.fields.description, /English intro 3/);
  assert.equal(a.data.english.ambiguous, 2);
  const b = await load(withEn(EN, dupEng));            /* duplicate only on the English side */
  assert.match(b.item('Brand One').draft.fields.description, /한국어 소개 1/);
});

test('no English tab, or one that cannot be mapped or read: works as today with a reason', async () => {
  const none = await load(orig());
  assert.equal(none.data.items.length, 3); assert.match(none.data.english.reason, /was not found/);
  const bad = await load(withEn(['A', 'B', 'C'], [['1', '2', '3']]));
  assert.equal(bad.data.items.length, 3); assert.equal(bad.data.english.used, false); assert.match(bad.data.english.reason, /no Timestamp/);
  const cols = await load(withEn(['Timestamp', 'Notes'], [['x', 'y']]));
  assert.match(cols.data.english.reason, /brand column/);
  const nomatch = await load(withEn(EN, [['2020. 1. 1 오전 9:00:00', 'X', 'Delivery', 'e', 'Instagram', '', '', '']]));
  assert.match(nomatch.data.english.reason, /not matched on timestamp/); assert.equal(nomatch.data.items.length, 3);
  const fail = await load(withEn(EN, ENG), { failTab: 'Form Response English' });
  assert.equal(fail.body.ok, true); assert.match(fail.data.english.reason, /could not be read/);
  assert.match(fail.item('Brand One').draft.fields.description, /한국어 소개 1/);
});

test('the English tab is never taken as the original, even when listed first; contact columns on it are never read', async () => {
  const tabs = { 'Form Response English': { headers: EN.concat(['Contact email']), rows: ENG.map((x) => x.concat(['x@y.test'])) }, 'Form Responses 1': { headers: KO, rows: ORIG } };
  const r = await load(tabs);
  assert.deepEqual(r.data.items.map((i) => i.id), (await load(orig())).data.items.map((i) => i.id));
  assert.doesNotMatch(JSON.stringify(r.body), /x@y\.test/);
  assert.ok(!r.calls.some((c) => c.includes('!I:I')));
});

test('only the read-only calls are made and the English tab adds reads only of mapped columns', async () => {
  const r = await load(withEn(EN.concat(['Secret']), ENG.map((x) => x.concat(['hidden']))));
  assert.ok(!r.calls.some((c) => c.includes('!I:I')));
  assert.doesNotMatch(JSON.stringify(r.body), /hidden/);
});

/* ---- security review conditions ---- */

test('a brand that does not match is never attached: the whole response stays original and is counted', async () => {
  const eng = ENG.map((x) => x.slice()); eng[1][1] = 'Totally Other Brand';
  eng.push(['2026. 12. 9 오전 9:00:00', 'Extra', 'Delivery', 'e', 'Instagram', '', '', '']);   /* row counts differ: no position match */
  const r = await load(withEn(EN, eng));
  assert.match(r.item('Brand Two').draft.fields.description, /한국어 소개 2/);
  assert.equal(r.item('Brand Two').english, undefined);
  assert.match(r.item('Brand One').draft.fields.description, /English intro 1/);
  assert.equal(r.data.english.brandMismatch, 1);
});

test('a translated brand name is a mismatch (no attach); spacing, case, punctuation and width differences still match', async () => {
  const ko = ORIG.map((x) => x.slice()); ko[0][1] = '비비리';
  const eng = ENG.map((x) => x.slice()); eng[0][1] = 'Vivily';
  const t = await load(withEn(EN, eng.concat([['2026. 12. 9 오전 9:00:00', 'Extra', 'Delivery', 'e', 'Instagram', '', '', '']]), undefined, ko));
  assert.match(t.item('비비리').draft.fields.description, /한국어 소개 1/);
  assert.equal(t.data.english.brandMismatch, 1);
  const ok = ORIG.map((x) => x.slice()); ok[0][1] = 'Ｂrand  One!';
  const e2 = ENG.map((x) => x.slice()); e2[0][1] = 'brand-one';
  const m = await load(withEn(EN, e2, undefined, ok));
  assert.match(m.item('Ｂrand One!').draft.fields.description, /English intro 1/);
});

test('an ambiguous or odd timestamp only matches identical text', async () => {
  const ko = ORIG.map((x) => x.slice()), eng = ENG.map((x) => x.slice());
  ko[0][0] = '12/3/2026 15:00:00'; eng[0][0] = '3/12/2026 15:00:00';   /* day/month order unclear and different */
  ko[1][0] = '2026-12-02T09:00:00Z'; eng[1][0] = '2026-12-02 09:00:00';  /* time zone mismatch */
  ko[2][0] = '2026-02-31 09:00:00'; eng[2][0] = '2026-02-31 09:00:00';   /* impossible date, identical text */
  const r = await load(withEn(EN, eng, undefined, ko));
  assert.match(r.item('Brand One').draft.fields.description, /한국어 소개 1/);
  assert.match(r.item('Brand Two').draft.fields.description, /한국어 소개 2/);
  assert.match(r.item('Brand Three').draft.fields.description, /English intro 3/, 'identical text is a match');
  const same = ORIG.map((x) => x.slice()), e2 = ENG.map((x) => x.slice());
  same[0][0] = e2[0][0] = '12/3/2026 15:00:00';
  assert.match((await load(withEn(EN, e2, undefined, same))).item('Brand One').draft.fields.description, /English intro 1/);
  assert.equal(require('../server/brand-forms.js').mergeEnglish.length, 2);
});

test('only exact placeholders are dropped: "Loading dock ..." and "Error-free" text are kept', async () => {
  const eng = ENG.map((x) => x.slice());
  eng[0][3] = 'Loading dock service for brands'; eng[0][6] = 'Error-free packaging'; eng[0][7] = ' loading... ';
  const r = await load(withEn(EN, eng)), d = r.item('Brand One').draft;
  assert.match(d.fields.description, /Loading dock service/);
  assert.equal(d.fields.captionGuidelines, 'Error-free packaging');
  assert.match(JSON.stringify(d.staff), /한국어 요청 1/);
});

test('health and contact flags still look at the original Korean when English replaces it', async () => {
  const ko = ORIG.map((x) => x.slice()); ko[0][3] = '탈모 완화 샴푸 010-1234-5678';
  const r = await load(withEn(EN, ENG, undefined, ko));
  const d = r.item('Brand One').draft;
  assert.match(d.fields.description, /English intro 1/);
  assert.ok(d.flags.description && d.flags.description.includes('탈모'));
  assert.ok(d.contact.includes('description'));
});

/* ---- gid selection, position fallback (founder report: live import still Korean) ---- */
const ORIG_GID = 1102178768, EN_GID = 807184997;
const ROWS_ENG_TRANSLATED = ['Time stamp', 'Brand', 'Type of campaign', 'Short intro', 'Platform wanted', 'Rough price', 'Must mention', 'Other requests'];

test('tabs are picked by gid: English tab at position 7 behind other tabs, odd name, original not first', async () => {
  const tabs = {};
  for (let i = 1; i <= 5; i++) tabs['Notes ' + i] = { headers: ['x'], rows: [] };
  tabs['Original data'] = { headers: KO, rows: ORIG, gid: ORIG_GID };
  tabs['Totally renamed'] = { headers: EN, rows: ENG, gid: EN_GID };
  const r = await load(tabs);
  assert.equal(r.data.english.used, true);
  assert.equal(r.data.english.viaGid, true);
  assert.match(r.item('Brand One').draft.fields.description, /English intro 1/);
  assert.deepEqual(r.data.items.map((i) => i.id), (await load(orig())).data.items.map((i) => i.id));
});

test('gid tab missing: header scan and tab name still work, and a missing English gid gets its own reason', async () => {
  const r = await load(withEn(EN, ENG));            /* sheet ids here are not the gids */
  assert.equal(r.data.english.used, true); assert.equal(r.data.english.viaGid, false);
  const n = await load(orig());
  assert.match(n.data.english.reason, /gid 807184997 was not found/);
  const empty = await load(withEn([], []));
  assert.match(empty.data.english.reason, /empty/);
  const nohead = await load(withEn(['aa', 'bb'], [['1', '2']]));
  assert.match(nohead.data.english.reason, /no header row recognised/);
});

test('translated headers (no synonym known) are taken from the same column position', async () => {
  const r = await load(withEn(ROWS_ENG_TRANSLATED, ENG));
  assert.equal(r.data.english.used, true);
  const one = r.item('Brand One').draft;
  assert.match(one.fields.description, /English intro 1/);
  assert.equal(one.fields.captionGuidelines, 'English mention 1');
  const fewer = await load(withEn(ROWS_ENG_TRANSLATED.slice(0, 7), ENG.map((x) => x.slice(0, 7))));
  assert.equal(fewer.data.english.used, false, 'different column count: no position guessing');
});

const KOB = ['브랜드 하나', '브랜드 둘', '브랜드 셋'];
const koOrig = (f) => ORIG.map((x, i) => { const y = x.slice(); y[1] = KOB[i]; if (f) f(y, i); return y; });

test('founder case: Korean brands in the original, Latin brands in the English tab, same count and order: matched by position', async () => {
  const r = await load(withEn(EN, ENG, undefined, koOrig()));
  assert.equal(r.data.english.used, true);
  assert.equal(r.data.english.byPosition, 3); assert.equal(r.data.english.joined, 0);
  assert.match(r.item('브랜드 둘').draft.fields.description, /English intro 2/);
  assert.equal(r.item('브랜드 둘').english.byPosition, true);
  assert.deepEqual(r.data.items.map((i) => i.id), (await load(orig(koOrig()))).data.items.map((i) => i.id));
});

test('position match needs different scripts: two Latin brands that differ are not attached', async () => {
  const eng = ENG.map((x) => x.slice()); eng.forEach((x, i) => { x[1] = 'Other ' + i; });
  const r = await load(withEn(EN, eng));
  assert.equal(r.data.english.used, false); assert.match(r.data.english.reason, /3 not matched on brand/);
  const ko = await load(withEn(EN, eng, undefined, koOrig((y) => { y[1] = '가나다'; y[1] += ''; })));
  assert.equal(ko.data.english.byPosition, 3);
});

test('links, numbers and handles that both rows contain must agree, else that row keeps the original', async () => {
  const ko = koOrig((y, i) => { if (i === 0) y[3] = '소개 https://shop.example/a @shop_a'; if (i === 1) y[3] = '소개 연락 010 1234 5678'; });
  const eng = ENG.map((x) => x.slice());
  eng[0][3] = 'Intro https://shop.example/OTHER'; eng[1][3] = 'Intro call 010 1234 5678';
  const r = await load(withEn(EN, eng, undefined, ko));
  assert.match(r.item('브랜드 하나').draft.fields.description, /소개 https/, 'disagreeing link: original');
  assert.match(r.item('브랜드 둘').draft.fields.description, /Intro call/, 'agreeing number: English');
  assert.match(r.item('브랜드 셋').draft.fields.description, /English intro 3/);
  assert.equal(r.data.english.crossCheck, 1);
  assert.equal(r.data.english.byPosition, 2);
});

test('fewer than 2 position matches are all dropped', async () => {
  const ko = koOrig((y, i) => { if (i > 0) y[1] = 'Latin ' + i; });     /* only row 0 could match by position */
  const eng = ENG.map((x, i) => { const y = x.slice(); if (i > 0) y[1] = 'Different ' + i; return y; });
  const r = await load(withEn(EN, eng, undefined, ko));
  assert.equal(r.data.english.used, false);
  assert.match(r.item('브랜드 하나').draft.fields.description, /한국어 소개 1/);
});

test('an English tab sorted differently switches position matching off', async () => {
  const r = await load(withEn(EN, ENG.map((x) => x.slice()).reverse().map((x, i) => { x[1] = ['T0', 'T1', 'T2'][i]; return x; }), undefined, koOrig()));
  assert.equal(r.data.english.byPosition, 0); assert.equal(r.data.english.used, false);
  assert.match(r.data.english.reason, /sorted differently/);
});

test('rule 3 (different timestamp text) needs a time part on both and different scripts', async () => {
  const eng = ENG.map((x) => x.slice()); eng[0][0] = '2026-12-01 09:00:00'; eng[0][1] = 'Translated';
  const r = await load(withEn(EN, eng, undefined, koOrig()));
  assert.match(r.item('브랜드 하나').draft.fields.description, /English intro 1/);
  assert.equal(r.data.english.byPosition, 3);
  const dateOnly = ORIG.map((x) => x.slice()), e2 = ENG.map((x) => x.slice());
  dateOnly.forEach((y, i) => { y[0] = '2026. 12. ' + (i + 1); y[1] = KOB[i]; });
  e2.forEach((y, i) => { y[0] = '2026-12-0' + (i + 1); });
  const d = await load(withEn(EN, e2, undefined, dateOnly));
  assert.equal(d.data.english.used, false, 'no time part: no loosened match');
});

test('same-column-count fallback never reads a column whose English header is a contact header', async () => {
  const hdr = EN.slice(); hdr[6] = 'Representative phone';             /* the original's 필수 언급 column */
  const r = await load(withEn(hdr, ENG, undefined, koOrig()));
  assert.ok(!r.calls.some((c) => c.includes("!G:G") && c.includes('Form Response English')));
  assert.doesNotMatch(JSON.stringify(r.body), /English mention/);
  assert.match(r.item('브랜드 하나').draft.fields.description, /English intro 1/);
});

test('badge per position match is in the section code', async () => {
  const fs = await import('node:fs');
  assert.match(fs.readFileSync(new URL('../website-section/section.js', import.meta.url), 'utf8'), /matched by position, check/);
});

test('mismatched row counts switch the position match off and are told', async () => {
  const eng = ENG.map((x) => x.slice()); eng.forEach((x, i) => { x[1] = 'T' + i; });
  const r = await load(withEn(EN, eng.slice(0, 2)));
  assert.equal(r.data.english.used, false);
  assert.match(r.data.english.reason, /row counts differ/);
  assert.match(r.data.english.reason, /not matched on brand/);
});

