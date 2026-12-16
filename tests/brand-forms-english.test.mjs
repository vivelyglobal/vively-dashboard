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
    } else body = { sheets: Object.keys(tabs).map((title) => ({ properties: { title } })) };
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
  assert.equal(none.data.items.length, 3); assert.match(none.data.english.reason, /no tab named/);
  const bad = await load(withEn(['A', 'B', 'C'], [['1', '2', '3']]));
  assert.equal(bad.data.items.length, 3); assert.equal(bad.data.english.used, false); assert.match(bad.data.english.reason, /Timestamp/);
  const cols = await load(withEn(['Timestamp', 'Notes'], [['x', 'y']]));
  assert.match(cols.data.english.reason, /columns/);
  const nomatch = await load(withEn(EN, [['2020. 1. 1 오전 9:00:00', 'X', 'Delivery', 'e', 'Instagram', '', '', '']]));
  assert.match(nomatch.data.english.reason, /timestamp/); assert.equal(nomatch.data.items.length, 3);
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
