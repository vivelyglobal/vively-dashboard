/* Brand forms: sheet -> list -> prefilled editor. Google, the website and the
   database are stand-ins; every value is made up. The editor runs against a
   small fake page (no browser), so layout and looks are NOT covered here. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const forms = require('../server/brand-forms.js');
const { mountWebsiteApi } = require('../server/website-api.js');
const { parseEdit } = require('../server/website-edit.js');
const editor = require('../website-section/editor.js');
const section = require('../website-section/section.js');

const sample = () => forms.toItems(forms.sampleSheet().rows);
const byBrand = (b) => sample().find((i) => i.brand === b);

test('columns are found by how the header starts, not by position; unknown and contact columns are never mapped', () => {
  const found = forms.mapColumns(['비밀 메모', '1. 브랜드 / 업체명 *', '타임스탬프', '브랜드/업체명 담당자 연락처', '2차 활용 계획', '가격대']);
  assert.deepEqual(found, { brand: ['B'], timestamp: ['C'], secondary: ['E'], price: ['F'] });
});

test('columns naming a person or a messenger are never read, even when they start like a known one', () => {
  for (const h of ['브랜드/업체명 및 대표자 성함', '브랜드/업체명 (대표 이름)', '추가 요청 (카카오톡 ID)', '추가 요청 / 카톡', '참고 링크 및 담당 MD', '추가 요청 WeChat', 'KPI (KakaoTalk ID)',
    '참고 링크, LINE ID', '추가 요청 WhatsApp', '가격 문의 메일', '브랜드/업체명 representative name', '브랜드/업체명 신청자 이름', '추가 요청 성명']) {
    assert.deepEqual(forms.mapColumns([h]), {}, h);
  }
  assert.deepEqual(Object.keys(forms.mapColumns(['필수 언급 (제품 이름)', '한줄 소개 + USP (대표 제품)', '브랜드/업체명'])), ['mentions', 'intro', 'brand']);
});

test('a delivery answer maps to editor fields; nothing the form lacks is filled in', () => {
  const d = byBrand('Sample brand A').draft;
  assert.equal(d.fields.brand, 'Sample brand A');
  assert.equal(d.fields.title, 'Sample brand A');
  assert.equal(d.fields.experienceType, 'Online Only (No-visit)');
  assert.equal(d.fields.platform, 'Instagram/TikTok');
  assert.equal(d.fields.contentType, 'Reel');
  assert.equal(d.fields.referenceUrl, 'https://brand.example/sample-a');
  assert.deepEqual(d.fields.targetAudience, [{ label: 'Target country', value: '일본' }]);
  assert.equal(d.fields.applyQuestions, undefined, 'the bonus question is never switched on by the form');
  assert.match(d.notes.applyQuestions, /plans to reuse content.*₩50,000/);
  assert.match(JSON.stringify(d.staff), /plans to reuse content/);
  assert.deepEqual(d.fields.guidelines, ['자유롭게 촬영', '제품이 보이게']);
  for (const n of ['spots', 'deadline', 'imageUrl', 'category', 'visitSlots', 'visitTimeSlots', 'minFollowers']) assert.equal(d.fields[n], undefined, n);
  assert.deepEqual(d.blank, ['category', 'spots', 'deadline', 'imageUrl']);
  assert.deepEqual(d.flags.description, ['탈모', '완화']);
  const publicText = JSON.stringify(d.fields);
  assert.doesNotMatch(publicText, /Sample views goal|Sample extra request|brand\.example\/ref/, 'KPI, extra requests and reference links stay staff-only');
  assert.match(JSON.stringify(d.staff), /Sample views goal/);
  assert.doesNotMatch(JSON.stringify(sample()), /sample contact/, 'the contact column never leaves the reader');
});

test('a visit answer: venue kept, unknown platform told to staff, no secondary usage, visit dates listed as blank', () => {
  const d = byBrand('Sample shop B').draft;
  assert.equal(d.fields.experienceType, 'Offline Visit Needed');
  assert.equal(d.fields.contentType, 'Reel & Story');
  assert.equal(d.fields.venueAddress, 'Sample street 1, Seoul');
  assert.equal(d.fields.platform, 'Instagram');
  assert.equal(d.fields.applyQuestions, undefined);
  assert.equal(d.fields.location, undefined, 'target country is not used as the place of a visit');
  assert.ok(d.blank.includes('visitSlots'));
  assert.match(JSON.stringify(d.staff), /YouTube/);
});

test('unclear answers stay blank; only an https link is used; long text is cut and said so; contact details are pointed out', () => {
  const d = forms.toDraft({ brand: 'X', type: '택배형, 방문형', content: '릴스 + 피드', url: 'http://example.com/a javascript:alert(1) https://user:pw@example.com/', price: 'a'.repeat(101), intro: 'call 010-1234-5678 ' + 'b'.repeat(6000) });
  assert.equal(d.fields.experienceType, undefined);
  assert.equal(d.fields.contentType, undefined);
  assert.equal(d.fields.referenceUrl, undefined);
  assert.equal(d.fields.budget, undefined);
  assert.equal(d.fields.description.length, 5000);
  assert.deepEqual(d.contact, ['description']);
});

test('newest first, with Korean and US timestamps; the id does not depend on the row', () => {
  assert.equal(forms.parseStamp('2026. 12. 3 오후 3:30:00').day, '2026-12-03');
  assert.ok(forms.parseStamp('2026. 12. 3 오후 3:30:00').sort > forms.parseStamp('12/3/2026 11:00:00').sort);
  assert.deepEqual(sample().map((i) => i.brand), ['Sample shop B', 'Sample brand A']);
  const rows = forms.sampleSheet().rows;
  assert.deepEqual(forms.toItems(rows.slice().reverse()).map((i) => i.id), sample().map((i) => i.id));
  assert.equal(forms.toItems(Array.from({ length: 250 }, (_, i) => ({ timestamp: String(i), brand: 'b' + i }))).length, 200);
});

/* ---- the routes, with a stand-in Google ---------------------------------- */

const HEADERS = ['Secret column', '브랜드/업체명', '캠페인 유형', '한줄 소개', '희망 플랫폼', '타임스탬프'];
const ROW = ['do-not-read', 'Sheet brand', '택배형', 'intro', 'Instagram', '2026. 12. 2 오전 9:00:00'];
function google({ headers = HEADERS, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(decodeURIComponent(url));
    if (status !== 200) return { ok: false, status, text: async () => JSON.stringify({ error: { message: 'internal google detail' } }) };
    const u = new URL(url);
    const body = u.pathname.endsWith('values:batchGet')
      ? { valueRanges: u.searchParams.getAll('ranges').map((r) => {
        if (r.endsWith('!A1:ZZ1')) return { values: [headers] };
        const c = r.split('!')[1].split(':')[0].charCodeAt(0) - 65;
        return { values: [[headers[c]], [ROW[c]]] };
      }) }
      : { sheets: [{ properties: { title: 'Form Responses 1' } }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetchImpl, calls };
}
async function server({ env = {}, g = google(), email = 'a@vively.test', collection = null } = {}) {
  const scopes = [];
  const app = express();
  app.use(express.json());
  const requireStaff = (h) => (req, res) => { req.session = { email }; return h(req, res); };
  mountWebsiteApi(app, { requireStaff, fetchImpl: g.fetchImpl, env: Object.assign({ WEBSITE_SECTION_EMAILS: 'a@vively.test', BRAND_FORM_SHEET: 'x'.repeat(30) }, env),
    brandForms: { getToken: async (s) => { scopes.push(s); return 'token'; }, accountEmail: () => 'robot@vively.test', getCollection: async () => collection } });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  const get = async () => { const r = await fetch(base + '/api/website/brand-forms'); return { status: r.status, body: await r.json() }; };
  const mark = async (b, origin = base) => { const r = await fetch(base + '/api/website/brand-forms', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  return { get, mark, scopes, calls: g.calls, close: () => srv.close() };
}

test('reads only the known columns with a read-only scope, and caches', async () => {
  const s = await server();
  const r = await s.get();
  await s.get();
  s.close();
  assert.equal(r.status, 200);
  assert.equal(r.body.data.items[0].brand, 'Sheet brand');
  assert.doesNotMatch(JSON.stringify(r.body), /do-not-read/);
  assert.ok(r.body.data.missingColumns.includes('KPI'));
  assert.deepEqual([...new Set(s.scopes)], ['https://www.googleapis.com/auth/spreadsheets.readonly']);
  assert.ok(!s.calls.some((c) => c.includes('!A:A')), 'the unknown column is never requested');
  assert.equal(s.calls.length, 3, 'the second ask came from the cache');
});

test('clear states: not set up, not shared, columns changed; Google text is not passed on', async () => {
  for (const [opts, code] of [[{ env: { BRAND_FORM_SHEET: '' } }, 'not_set_up'], [{ g: google({ status: 403 }) }, 'not_shared'], [{ g: google({ headers: ['타임스탬프', '브랜드/업체명'] }) }, 'columns_changed']]) {
    const s = await server(opts);
    const r = await s.get();
    s.close();
    assert.equal(r.body.code, code);
    assert.doesNotMatch(r.body.error, /internal google detail/);
    if (code === 'columns_changed') assert.match(r.body.error, /캠페인 유형/);
    if (code === 'not_shared') assert.match(r.body.error, /robot@vively\.test/);
  }
});

test('a signed-in account that is not on the Website list gets nothing', async () => {
  const s = await server({ email: 'other@vively.test' });
  const r = await s.get(), w = await s.mark({ action: 'claim', id: 'a'.repeat(24) });
  s.close();
  assert.equal(r.status, 403); assert.equal(w.status, 403);
  assert.equal(s.calls.length, 0);
});

test('a response can be claimed once; release frees it; other origins and bad bodies are refused', async () => {
  const docs = new Map();
  const collection = {
    find: (q) => ({ toArray: async () => q._id.$in.filter((i) => docs.has(i)).map((i) => docs.get(i)) }),
    insertOne: async (d) => { if (docs.has(d._id)) throw Object.assign(new Error('dup'), { code: 11000 }); docs.set(d._id, d); },
    updateOne: async (q, u) => Object.assign(docs.get(q._id), u.$set), deleteOne: async (q) => docs.delete(q._id)
  };
  const s = await server({ collection });
  const id = (await s.get()).body.data.items[0].id;
  assert.equal((await s.mark({ action: 'claim', id })).body.claimed, true);
  assert.equal((await s.mark({ action: 'claim', id })).body.claimed, false);
  await s.mark({ action: 'attach', id, campaignId: 'b'.repeat(24) });
  const after = (await s.get()).body.data;
  assert.equal(after.items[0].state, 'drafted'); assert.equal(after.items[0].campaignId, 'b'.repeat(24)); assert.equal(after.marksKept, true);
  await s.mark({ action: 'release', id });
  assert.equal((await s.get()).body.data.items[0].state, 'new');
  assert.equal((await s.mark({ action: 'claim', id }, 'https://elsewhere.test')).status, 403);
  assert.equal((await s.mark({ action: 'claim', id: { $ne: 1 } })).status, 400);
  assert.equal((await s.mark({ action: 'drop', id })).status, 400);
  s.close();
});

test('sample mode needs no sheet; in production the sample switch is ignored', async () => {
  const s = await server({ env: { WEBSITE_API_MOCK: '1', BRAND_FORM_SHEET: '' } });
  const r = await s.get(); s.close();
  assert.equal(r.body.source, 'sample'); assert.equal(s.calls.length, 0);
  const p = await server({ env: { WEBSITE_API_MOCK: '1', BRAND_FORM_SHEET: '', NODE_ENV: 'production' } });
  const q = await p.get(); p.close();
  assert.equal(q.body.code, 'not_set_up');
});

test('the list escapes what the brand typed', () => {
  const [item] = forms.toItems([{ timestamp: '2026-12-01', brand: '<img src=x onerror=1>', type: '"><b>', platform: '<i>' }]);
  const data = { items: [Object.assign({ state: 'new', campaignId: '' }, item)], missingColumns: [], marksKept: true };
  assert.doesNotMatch(section._t.formsHtml({ data }) + editor._t.formPanel(data.items[0]), /<img|<b>"|<i>/);
});

/* ---- the editor on a fake page ------------------------------------------- */

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
function fakeElement(value, find) {
  const made = new Map(), on = {};
  const el = {
    value, textContent: '', innerHTML: '', style: {}, isConnected: true, added: '', on,
    addEventListener: (t, f) => { (on[t] = on[t] || []).push(f); },
    querySelector: (sel) => { if (!made.has(sel)) made.set(sel, find(sel)); return made.get(sel); },
    querySelectorAll: () => [], closest: () => el, focus() {}, removeAttribute() {},
    insertAdjacentHTML: (_, h) => { el.added += h; }
  };
  return el;
}
function fakeView() {
  let html = '', wrap = null;
  const valueIn = (name) => {
    let m;
    if ((m = new RegExp(`<textarea[^>]*data-f="${name}"[^>]*>([\\s\\S]*?)</textarea>`).exec(html))) return unescape(m[1]);
    if ((m = new RegExp(`<select[^>]*data-f="${name}"[^>]*>([\\s\\S]*?)</select>`).exec(html))) { const o = /<option value="([^"]*)" selected>/.exec(m[1]); return o ? unescape(o[1]) : ''; }
    if ((m = new RegExp(`<input[^>]*data-f="${name}"[^>]*>`).exec(html))) return unescape((/value="([^"]*)"/.exec(m[0]) || [])[1] || '');
    return null;
  };
  const inside = (sel) => {
    const m = /data-f="([^"]+)"/.exec(sel);
    if (m) return valueIn(m[1]) === null ? null : fakeElement(valueIn(m[1]), inside);
    return fakeElement('', inside);
  };
  return {
    isConnected: true,
    set innerHTML(h) { html = h; wrap = fakeElement('', inside); }, get innerHTML() { return html; },
    get firstElementChild() { return wrap; },
    querySelector: () => fakeElement('', inside)
  };
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const item = (brand = 'Sample brand A') => Object.assign({ state: 'new', campaignId: '' }, byBrand(brand));

async function openEditor({ claimed = true, createOk = true, brand } = {}) {
  const sent = [], it = item(brand);
  globalThis.location = { hash: '' };
  globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    const body = o && o.body ? JSON.parse(o.body) : null;
    if (body) sent.push(Object.assign({ url }, body));
    let j = { ok: true };
    if (url === '/api/website/status') j = { ok: true, edit: 'on', approver: false };
    else if (url === '/api/website/brand-forms' && !body) j = { ok: true, source: 'sheet', data: { items: [it] } };
    else if (url === '/api/website/brand-forms') j = { ok: true, claimed };
    else if (url === '/api/website/edit') j = createOk ? { ok: true, id: 'c'.repeat(24) } : { ok: false, error: 'refused' };
    return { ok: j.ok, status: j.ok ? 200 : 400, json: async () => j };
  };
  const view = fakeView();
  await editor.render(view, 'edit', 'form-' + it.id);
  const actions = view.firstElementChild.querySelector('[data-ed="actions"]');
  const save = async () => { actions.on.click[0]({ target: { closest: () => ({ dataset: { act: 'save' } }) } }); await tick(); };
  return { view, it, sent, save, done: () => { globalThis.fetch = real; }, state: view.firstElementChild.querySelector('[data-ed="savestate"]') };
}

test('the editor opens prefilled and sends nothing until Save draft; then it sends exactly the form\'s values', async () => {
  const e = await openEditor();
  assert.match(e.view.innerHTML, /From the brand form \(staff only\)/);
  assert.match(e.view.innerHTML, /value="Sample brand A"/);
  assert.equal(e.sent.length, 0, 'opening saves nothing');
  await e.save();
  e.done();
  assert.deepEqual(e.sent.map((s) => s.action), ['claim', 'create', 'attach']);
  const fields = e.sent[1].fields;
  assert.deepEqual(Object.keys(fields).sort(), Object.keys(e.it.draft.fields).sort());
  assert.equal(fields.applyQuestions, undefined);
  assert.match(e.view.innerHTML, /data-aq="secondaryUsage"(?! checked)/);
  assert.deepEqual(fields.targetAudience, e.it.draft.fields.targetAudience);
  assert.equal(parseEdit({ action: 'create', fields }).ok, true, 'the relay accepts it');
  assert.doesNotMatch(JSON.stringify(fields), /Sample views goal|Sample extra request/);
  assert.equal(globalThis.location.hash, '#/website/edit/' + 'c'.repeat(24));
});

test('a visit form also sets the visit scheduling kind', async () => {
  const e = await openEditor({ brand: 'Sample shop B' });
  await e.save();
  e.done();
  assert.equal(e.sent[1].fields.campaignKind, 'visit');
  assert.equal(e.sent[1].fields.visitSlots, undefined);
});

test('the Brand forms screen lists responses with a draft button, and the menu counts the new ones', async () => {
  const items = sample().map((i, n) => Object.assign({}, i, n ? { state: 'drafted', campaignId: 'd'.repeat(24) } : { state: 'new', campaignId: '' }));
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, source: 'sheet', data: { items, missingColumns: [], marksKept: true } }) });
  const made = new Map();
  const view = { isConnected: true, innerHTML: '', querySelector: (s) => { if (!made.has(s)) made.set(s, fakeElement('', () => fakeElement('', () => null))); return made.get(s); } };
  await section.render(view, 'brandforms');
  globalThis.fetch = real;
  const html = made.get('[data-wb="forms"]').innerHTML;
  assert.match(html, new RegExp('href="#/website/edit/form-' + items[0].id + '">Create draft campaign'));
  assert.match(html, /Draft created/);
  assert.match(html, /Open draft/);
  const menu = section.panel().groups.find((g) => g.label === 'Campaigns').items.find((i) => i.id === 'brandforms');
  assert.equal(menu.right, '1 new');
});

test('if a draft already exists, the first Save only warns; a second Save creates', async () => {
  const e = await openEditor({ claimed: false });
  await e.save();
  assert.deepEqual(e.sent.map((s) => s.action), ['claim']);
  assert.match(e.state.textContent, /already made/);
  await e.save();
  e.done();
  assert.deepEqual(e.sent.map((s) => s.action), ['claim', 'claim', 'create', 'attach']);
});

test('a refused create gives the mark back', async () => {
  const e = await openEditor({ createOk: false });
  await e.save();
  e.done();
  assert.deepEqual(e.sent.map((s) => s.action), ['claim', 'create', 'release']);
});

test('the live form headers are all recognised', () => {
  const headers = ['Timestamp', '브랜드/업체명', '캠페인 유형 ', '공동 작업자 등록 및 태그가 필요한 브랜드 계정 링크/아이디', '캠페인 종료 후 콘텐츠 2차 활용 계획 여부',
    '시딩할 제품 / 서비스의 대략적인 가격 (크리에이터 모집 시 안내용)', '제품/서비스 상세 페이지 URL (없는 경우 생략하셔도 됩니다)', '제품/서비스 한줄 소개 (없는 경우 생략하셔도 됩니다)',
    '핵심 셀링 포인트 (USP) (없는 경우 생략하셔도 됩니다)', '희망 플랫폼', '타겟 국가 / 시장', '타겟 국가 ', '필수 콘텐츠 형태', '필수 해시태그 및 태그 계정',
    '콘텐츠 내 필수 언급 포인트 (없는 경우 생략하셔도 됩니다) ', '제작 자율도 수준', '(택배형 캠페인에만 해당) 제품 배송 담당 주체',
    '(방문형 캠페인에만 해당) 방문할 매장/스토어 주소를 입력해 주세요. (여러 곳 입력 가능)', '참고 파일 / 링크 공유', '이번 캠페인/협업의 핵심 목표 (KPI)', '작성 정보 확인', '추가 요청사항 및 메모'];
  assert.deepEqual(forms.mapColumns(headers), { timestamp: ['A'], brand: ['B'], type: ['C'], collab: ['D'], secondary: ['E'], price: ['F'], url: ['G'], intro: ['H'], usp: ['I'],
    platform: ['J'], market: ['K'], country: ['L'], content: ['M'], hashtags: ['N'], mentions: ['O'], freedom: ['P'], shipper: ['Q'], address: ['R'], links: ['S'], kpi: ['T'], request: ['V'] });
});

test('only the who-ships question is exempt from the contact filter', () => {
  assert.deepEqual(forms.mapColumns(['(택배형) 제품 배송 담당 주체']), { shipper: ['A'] });
  for (const h of ['배송 담당 주체 이름', '배송 주체 이름', '배송 담당 주체 연락처', '배송 담당자']) assert.deepEqual(forms.mapColumns([h]), {}, h);
});
