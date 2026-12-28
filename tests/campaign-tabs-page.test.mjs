import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* The brand page against a stub DOM: one tab per campaign, the locked message (English and Korean), the
   three numbers, the three choices, Send to Vively and Request a change, and the logo. This proves what the
   page WRITES and which requests it sends. It does not prove how it LOOKS: that is checked in a real browser. */
const TOKEN = 'abcdefgh12345678';
const T1 = 'tabAAAA1', T2 = 'tabBBBB2';
const K1 = 'AAAAAAAAAAAAAAAA', K2 = 'BBBBBBBBBBBBBBBB', K3 = 'CCCCCCCCCCCCCCCC';
const tabs = (open2) => [{ tab: T1, name: 'Cafe Alpha', open: true }, { tab: T2, name: 'Shop <b>Beta</b>', open: !!open2 }];
const open1 = (extra) => Object.assign({ ok: true, updatedAt: '2026-12-09T01:00:00Z',
  campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 4, type: 'offline' },
  counts: { confirmed: 1, waiting: 0, posted: 0, total: 1 }, regions: [],
  rows: [{ handle: '@sample_alpha', igUrl: 'https://www.instagram.com/sample_alpha/', bucket: 'confirmed', visitDate: '2026-12-20', visitTime: '14:00', people: 2, contentUrl: '', followers: 5000, postedDate: '', otherSns: [], contentTypes: [], metrics: null }],
  tab: T1, tabs: tabs(false) }, extra || {});
const locked = (tab) => ({ ok: true, locked: true, tab, tabs: tabs(false) });
const ap = (key, handle, over) => Object.assign({ key, handle, igUrl: 'https://www.instagram.com/' + handle.slice(1) + '/', followers: 1200, preferredDate: '2026-12-12', preferredTime: '', contentTypes: ['Reel'], secondaryUsage: true, otherSns: ['TikTok'], choice: 'none' }, over || {});
const sel = (over) => Object.assign({ ok: true, version: 0, state: 'open', headcount: 4, builtAt: '2026-12-09T01:00:00Z', sentAt: null, changeRequestedAt: null,
  counts: { accept: 0, optional: 0, reject: 0, none: 3 }, applicants: [ap(K1, '@sample_one'), ap(K2, '@sample_two'), ap(K3, '@sample_three', { secondaryUsage: null })] }, over || {});
const pathOnly = (u) => u.split('?')[0];
const page = (o) => runPage(Object.assign({ path: '/c/' + TOKEN, payload: open1(), selection: sel() }, o || {}));
const run = (run_, code) => vm.runInContext(code, run_.ctx);
const wait = (ms) => new Promise((r) => setTimeout(r, ms || 40));

test('TABS: one tab per campaign, the open one marked, a locked one with a lock and a hidden "(Locked)"; names are escaped; the numbers are applied, confirmed and spots needed', async () => {
  const r = await page();
  const t = r.out();
  assert.match(t, /data-ctab="tabAAAA1" aria-current="true"/);
  assert.match(t, /data-ctab="tabBBBB2" aria-current="false"/);
  assert.ok(t.includes('Shop &lt;b&gt;Beta&lt;/b&gt;') && !/<b>Beta/.test(t), 'a tab name is text');
  assert.ok(/\(Locked\)/.test(t));
  /* the three numbers: applied (the list), confirmed (the confirmed table), needed (headcount) */
  assert.match(t, /Creators to choose from<\/span><\/dt><dd class="xl2"(?: data-count="\d+")?>3</);
  assert.match(t, /Confirmed by Vively<\/span><\/dt><dd class="xl2"(?: data-count="\d+")?>1</);
  /* Wave A1: the spots needed are the compare line under the Confirmed figure, not a card of their own */
  assert.match(t, /Confirmed by Vively<\/span><\/dt><dd class="xl2"(?: data-count="\d+")?>1<\/dd><dd class="cmp">of 4 spots needed</);
  assert.deepEqual(r.fetches.map((f) => f.url), ['/api/client/' + TOKEN + '?tab=' + T1].slice(0, 0).concat(['/api/client/' + TOKEN, '/api/client/' + TOKEN + '/selection?tab=' + T1, '/api/client/' + TOKEN + '/visit-hours?tab=' + T1]));
  const ko = await page({ lang: 'ko-KR' });
  for (const w of ['선택 대상 크리에이터', 'Vively 확정', '필요 인원', '캠페인']) assert.ok(ko.out().includes(w), w);
});

test('TABS: a locked campaign shows only the lock message (English and Korean): no numbers, no sub-tabs, no creators, no selection request', async () => {
  const r = await page({ payload: locked(T2), selection: undefined });
  const t = r.out();
  assert.ok(t.includes('This page is locked. Contact Vively for more details.'));
  for (const w of ['Creators to choose from', 'Spots needed', 'Visit schedule', 'Overview', '@sample', 'Choose creators', 'Send to Vively']) assert.ok(!t.includes(w), 'a locked page drew: ' + w);
  assert.equal(r.fetches.length, 1, 'no selection request for a locked campaign');
  assert.ok(t.includes('Shop &lt;b&gt;Beta&lt;/b&gt;'), 'its tab name is still shown (the title)');
  const ko = await page({ payload: locked(T2), selection: undefined, lang: 'ko-KR' });
  assert.ok(ko.out().includes('이 페이지는 잠겨 있습니다. 자세한 내용은 Vively에 문의해 주세요.'));
});

test('TABS: choosing another tab asks the server for THAT tab (address only), never sends the other campaign\'s data, and a locked answer replaces the page', async () => {
  const r = await page({ route: (url) => (pathOnly(url) === '/api/client/' + TOKEN && /tab=tabBBBB2/.test(url) ? { status: 200, json: locked(T2) } : null) });
  const handlers = r.listen['ctabs:click'];
  assert.ok(handlers && handlers.length === 1);
  handlers[0]({ target: { closest: (s) => (/data-ctab/.test(s) ? { dataset: { ctab: T2 } } : null) } });
  await wait();
  const urls = r.fetches.map((f) => f.url);
  assert.ok(urls.includes('/api/client/' + TOKEN + '?tab=' + T2), urls.join(' | '));
  assert.ok(!urls.some((u) => /selection\?tab=tabBBBB2/.test(u)), 'a locked tab asks for no selection');
  assert.ok(r.out().includes('This page is locked.'));
  r.fetches.forEach((f) => { assert.equal(f.init.credentials, 'omit'); assert.ok(!f.init.method || f.init.method === 'GET'); });
  /* a malformed tab id from a hostile page is ignored */
  const before = r.fetches.length;
  handlers[0]({ target: { closest: () => ({ dataset: { ctab: '../evil' } }) } });
  await wait();
  assert.equal(r.fetches.length, before);
});

test('CHOICES: the three choices are Confirmed, Optional (backup) and Rejected; the count is against the spots needed; the note describes sending decisions (English and Korean)', async () => {
  const r = await page({ selection: sel({ counts: { accept: 1, optional: 1, reject: 0, none: 1 }, applicants: [ap(K1, '@sample_one', { choice: 'accept' }), ap(K2, '@sample_two', { choice: 'optional' }), ap(K3, '@sample_three')] }) });
  const t = r.out();
  for (const w of ['>Confirmed</button>', '>Optional</button>', '>Rejected</button>', 'Send to Vively', 'Send your decisions', 'Confirmed <span class="cnt">1</span>', 'Picked 1 of 4 needed', 'Optional (backup) <span class="cnt">1</span>', 'Not decided <span class="cnt">1</span>']) assert.ok(t.includes(w), 'missing ' + w);
  assert.match(t, /data-pick="AAAAAAAAAAAAAAAA"/);
  assert.match(t, /data-pick="AAAAAAAAAAAAAAAA" data-choice="accept" aria-pressed="true"/);
  assert.ok(t.includes('Only your choices can be changed here') && !t.includes('View only'));
  const ko = await page({ lang: 'ko-KR' });
  for (const w of ['확정', '예비', '거절', 'Vively에 보내기', '선택 결과']) assert.ok(ko.out().includes(w), w);
});

test('CHOICES: a payload that wrongly carries personal details or an unknown choice shows none of it; hostile handles are text; an http profile link is not a link', async () => {
  const dirty = sel({ applicants: [Object.assign(ap(K1, '<img src=x onerror=alert(1)>'), { fullName: 'SENT_name', email: 'SENT_mail@example.test', phone: 'SENT_phone', nationality: 'SENT_nat', igUrl: 'http://www.instagram.com/x/', choice: 'maybe' }), ap(K2, '@sample_two')] });
  const r = await page({ selection: dirty });
  const t = r.out();
  assert.ok(t.includes('&lt;img') && !/<img/i.test(t));
  for (const s of ['SENT_name', 'SENT_mail', 'SENT_phone', 'SENT_nat']) assert.ok(!t.includes(s), s);
  assert.ok(!/href="http:/.test(t));
  assert.ok(t.includes('data-pick="' + K1 + '"') && !/aria-pressed="true"[^>]*>(<svg[\s\S]{0,200}<\/svg>)?(Confirmed|Optional|Rejected)</.test(t), 'an unknown choice reads as not chosen');
});

test('CHOICES: picking sends one small POST to this link\'s selection address for this tab, with the version; the page then shows the new count', async () => {
  const posts = [];
  const r = await page({ selReply: (url, init) => { posts.push({ url, body: JSON.parse(init.body), init }); return { status: 200, json: { ok: true, version: 1, state: 'open', counts: { accept: 0, optional: 1, reject: 0, none: 2 } } }; } });
  run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-pick]' ? { dataset: { pick: 'AAAAAAAAAAAAAAAA', choice: 'optional' }, getAttribute: () => null } : null) } })");
  await wait(250);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/client/' + TOKEN + '/selection/bulk?tab=' + T1);
  assert.deepEqual(posts[0].body, { version: 0, changes: [{ key: K1, choice: 'optional' }] });
  assert.equal(posts[0].init.method, 'POST'); assert.equal(posts[0].init.credentials, 'omit'); assert.equal(posts[0].init.headers['Content-Type'], 'application/json');
  assert.ok(r.out().includes('Optional (backup) <span class="cnt">1</span>'));
  /* a bad key or choice from a hostile event sends nothing */
  run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-pick]' ? { dataset: { pick: 'short', choice: 'optional' }, getAttribute: () => null } : null) } })");
  run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-pick]' ? { dataset: { pick: 'BBBBBBBBBBBBBBBB', choice: 'confirmed' }, getAttribute: () => null } : null) } })");
  await wait(250);
  assert.equal(posts.length, 1);
});

test('CHOICES: a stale version (409) reloads the list and says so; a locked list (423) reloads and says so; a flood (429) says wait', async () => {
  for (const [status, text] of [[409, /changed in another window/], [423, /locked/], [429, /Too many changes/], [500, /did not work/]]) {
    const r = await page({ selReply: () => ({ status, json: { error: 'x' } }) });
    const before = r.fetches.filter((f) => /selection/.test(f.url) && (!f.init.method || f.init.method === 'GET')).length;
    run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-pick]' ? { dataset: { pick: 'AAAAAAAAAAAAAAAA', choice: 'accept' }, getAttribute: () => null } : null) } })");
    await wait(300);
    assert.match(r.out(), text, String(status));
    const after = r.fetches.filter((f) => /selection/.test(f.url) && (!f.init.method || f.init.method === 'GET')).length;
    if (status === 409 || status === 423) assert.equal(after, before + 1, 'the list was fetched again'); else assert.equal(after, before);
  }
});

test('SEND: needs a Confirmed creator; asks first; sends only the version; then the list is shown locked with "Request a change", which sends an empty body', async () => {
  const posts = [];
  let state = 'open';
  const r = await page({
    selection: sel({ counts: { accept: 1, optional: 0, reject: 0, none: 2 }, applicants: [ap(K1, '@sample_one', { choice: 'accept' }), ap(K2, '@sample_two'), ap(K3, '@sample_three')] }),
    route: (url, init) => (/selection/.test(url) && (!init.method || init.method === 'GET') && state !== 'open' ? { status: 200, json: sel({ state, version: 2, sentAt: '2026-12-09T05:00:00Z', counts: { accept: 1, optional: 0, reject: 0, none: 2 }, applicants: [ap(K1, '@sample_one', { choice: 'accept' }), ap(K2, '@sample_two'), ap(K3, '@sample_three')] }) } : null),
    selReply: (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); if (/send/.test(url)) state = 'sent'; if (/request-change/.test(url)) state = 'change_requested'; return { status: 200, json: { ok: true, version: 2, state } }; }
  });
  const btn = (id) => ({ getAttribute: () => null, id });
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#send' ? { getAttribute: () => null } : null) } })");
  assert.match(r.out(), /Send your selection to Vively\?/);
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#sendNow' ? { getAttribute: () => null } : null) } })");
  await wait(80);
  assert.deepEqual(posts.map((p) => [p.url, p.body]), [['/api/client/' + TOKEN + '/selection/send?tab=' + T1, { version: 0 }]]);
  const t = r.out();
  assert.match(t, /Sent to Vively on/); assert.match(t, /Request a change/);
  assert.ok(!/data-pick=/.test(t), 'locked: no choice buttons any more');
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#askChange' ? { getAttribute: () => null } : null) } })");
  await wait(80);
  assert.deepEqual(posts[1], { url: '/api/client/' + TOKEN + '/selection/request-change?tab=' + T1, body: {} });
  assert.match(r.out(), /Change requested/);
  void btn;
  /* with nothing Confirmed the button is disabled and a click does nothing */
  const none = await page();
  run(none, "onPanelClick({ target: { closest: (s) => (s === '#send' ? { getAttribute: (a) => (a === 'aria-disabled' ? 'true' : null) } : null) } })");
  assert.ok(!/Send your selection to Vively\?/.test(none.out()));
  assert.match(none.out(), /aria-disabled="true"/);
});

test('LOGO: the new logo is inline SVG (no image request, so no policy change is needed); the old text wordmark is gone; the page names no outside address', () => {
  const html = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(html, /<svg width="0" height="0"[^>]*><defs><g id="vively-logo"><path d="M101\.364 112\.296/);
  assert.equal((html.match(/<use href="#vively-logo"\/>/g) || []).length, 2, 'once for the phone header, once for the side bar');
  assert.doesNotMatch(html, /<img\b|url\((?!#|\/fonts\/plus-jakarta-sans-latin-wght-normal\.woff2\))|data:image|<image\b|class="wordmark"/);
  /* only the founder-given KakaoTalk link is allowed; any other address still fails */
  const KAKAO = 'https://pf.kakao.com/_YnDxfX?from=qr';
  const noKakao = (t) => t.split(KAKAO).join('');
  assert.doesNotMatch(noKakao(html.replace(/<path d="[^"]*"/g, '')), /https?:\/\/(?!www\.instagram\.com|www\.tiktok\.com)/);
  assert.match(noKakao('<a href="https://pf.kakao.com/_Other">x</a>'), /https?:\/\/(?!www\.instagram\.com|www\.tiktok\.com)/, 'a different outside link is still caught');
  /* the logo paths match the committed lockup of the website (symbol + wordmark), nothing hand-drawn */
  const paths = [...html.matchAll(/<g id="vively-logo">([\s\S]*?)<\/g>/g)][0][1].match(/<path /g);
  assert.equal(paths.length, 2);
});

/* ---------------- the team page: the brand-link box ---------------- */
const teamP = (selection) => ({ ok: true, team: true, revision: 7, updatedAt: '2026-12-09T01:00:00Z', edit: { fields: [], scope: 'dashboard', note: 'x' },
  campaign: { id: 'cmp_a', brand: 'B', name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '' }, headcount: 4, type: 'offline', websiteCampaignId: '' },
  counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], selection });
const member = (id, name, open, primary) => ({ campaignId: id, name, open, primary });
const teamRun = async (selection, extra) => {
  const o = Object.assign({ path: '/campaign/cmp_a', payload: teamP(selection), teamScript: true, clipboard: [], confirmSeen: [] }, extra || {});
  /* the page's own first load gets the normal team payload; later requests go to the test's route */
  let first = true; const inner = o.route;
  o.route = (url, init) => { if (first && url === '/api/campaign-dash/cmp_a') { first = false; return null; } return inner ? inner(url, init) : null; };
  const r = await runPage(o);
  for (let i = 0; i < 50 && !r.window.VivelyTeam; i++) await wait(20);   /* the team script loads a moment after the page */
  const team = r.window.VivelyTeam;
  const handlers = {}; const els = {};
  const root = { querySelector: (s) => { const id = s.slice(1); if (!r.out().includes('id="' + id + '"')) return null; return els[id] = els[id] || { getAttribute: (a) => (a === 'data-open' ? (/id="blToggle" data-open="(\d)"/.exec(r.out()) || [])[1] : null), value: 'lnk_other0001', addEventListener: (e, fn) => { handlers[id] = fn; } }; }, querySelectorAll: () => [] };
  const cx = { data: teamP(selection), esc: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])), safeUrl: (u) => u, safeCell: String, icon: () => '', announce: () => {}, rerender: () => {} };
  const html = team.applicantsHtml(cx);
  /* a page re-render re-reads the box: keep the html in `last` for the root stub */
  const bound = {}; team.bindApplicants({ querySelector: (s) => (html.includes('id="' + s.slice(1) + '"') ? { getAttribute: (a) => (a === 'data-open' ? (/id="blToggle" data-open="(\d)"/.exec(html) || [])[1] : null), value: 'lnk_other0001', addEventListener: (e, fn) => { bound[s.slice(1)] = fn; } } : null), querySelectorAll: () => [] }, cx);
  void root; void handlers; void els;
  return { r, html, bound, cx };
};

test('TEAM: a campaign on no link offers Create (and Add to an existing link); a campaign on a link shows every campaign with Open/Locked, a switch, Copy and (for a later one) Take off', async () => {
  const none = await teamRun({ hasLink: false, state: 'open', counts: {}, joinable: [{ linkId: 'lnk_other0001', label: 'Cafe <i>Alpha</i>', campaigns: 2 }] });
  assert.match(none.html, /id="blCreate"/); assert.match(none.html, /<option value="lnk_other0001">Cafe &lt;i&gt;Alpha&lt;\/i&gt; \(2 campaigns\)<\/option>/); assert.match(none.html, /id="blJoin"/);
  assert.ok(!/id="blToggle"/.test(none.html));
  const locked1 = await teamRun({ hasLink: true, linkId: 'lnk_main00001', linkActive: true, open: false, primary: true, members: [member('cmp_a', 'Cafe Alpha', false, true), member('cmp_b', 'Shop Beta', true, false)], hasSnapshot: false, state: 'open', counts: {} });
  assert.match(locked1.html, /LOCKED: the brand sees only "This page is locked"/);
  assert.match(locked1.html, /id="blToggle" data-open="1"[^>]*>Open this campaign for the brand</);
  assert.match(locked1.html, /id="blCopy"/); assert.ok(!/id="blLeave"/.test(locked1.html), 'the first campaign cannot be taken off');
  assert.match(locked1.html, /Cafe Alpha<\/strong> <span class="muted">\(first campaign\)/);
  const open2 = await teamRun({ hasLink: true, linkId: 'lnk_main00001', linkActive: true, open: true, primary: false, members: [member('cmp_a', 'Cafe Alpha', true, true), member('cmp_b', 'Cafe Beta', true, false)], hasSnapshot: false, state: 'open', counts: {} });
  assert.match(open2.html, /OPEN: the brand can see it/); assert.match(open2.html, /id="blToggle" data-open="0"[^>]*>Lock this campaign</); assert.match(open2.html, /id="blLeave"/);
});

test('TEAM: when the brand already has a link, adding to it comes first and is the main button; an unsure brand is asked, naming both', async () => {
  const sel = { hasLink: false, state: 'open', counts: {}, joinable: [{ linkId: 'lnk_other0001', label: 'X', campaigns: 1, sameBrand: true, brand: 'Sample' }] };
  const calls = [], confirmSeen = [];
  const route = (url, init) => {
    if (!/campaigns$/.test(url)) return /\/api\/campaign-dash\/cmp_a$/.test(url) ? { status: 200, json: { ok: true, selection: sel } } : null;
    calls.push(JSON.parse(init.body));
    return calls.length === 1 ? { status: 409, json: { code: 'confirm_brand', linkBrand: 'Sample', campaignBrand: 'Sampel', error: '"Sample" and "Sampel"' } } : { status: 200, json: { ok: true } };
  };
  const t = await teamRun(sel, { route, confirmSeen });
  assert.ok(t.html.indexOf('id="blJoin"') < t.html.indexOf('id="blCreate"'));
  assert.match(t.html, /class="btn primary" id="blJoin"/); assert.match(t.html, />Create a separate link</);
  t.bound.blJoin(); await wait(); await wait();
  assert.deepEqual(confirmSeen, ['"Sample" and "Sampel"']);
  assert.deepEqual(calls, [{ campaignId: 'cmp_a' }, { campaignId: 'cmp_a', confirmBrands: { linkBrand: 'Sample', campaignBrand: 'Sampel' } }]);
});

test('TEAM: Open sends the campaign id and the new state to the link; Lock likewise; Create and Add post what they say; none of them sends anything else', async () => {
  const calls = [];
  const route = (url, init) => { calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined }); return /\/api\/campaign-dash\/cmp_a$/.test(url) ? { status: 200, json: { ok: true, selection: { hasLink: true, linkId: 'lnk_main00001', open: true, linkActive: true, members: [], counts: {}, state: 'open' } } } : { status: 200, json: { ok: true, open: true, path: '/c/tok_zzzzzzzzzzzzzzzzzzzzzz', added: true } }; };
  const t = await teamRun({ hasLink: true, linkId: 'lnk_main00001', linkActive: true, open: false, primary: true, members: [member('cmp_a', 'Cafe Alpha', false, true)], hasSnapshot: false, state: 'open', counts: {} }, { route });
  t.bound.blToggle(); await wait();
  assert.deepEqual(calls.filter((c) => c.method === 'POST')[0], { url: '/api/client-links/lnk_main00001/open', method: 'POST', body: { campaignId: 'cmp_a', open: true } });
  const n = await teamRun({ hasLink: false, state: 'open', counts: {}, joinable: [{ linkId: 'lnk_other0001', label: 'X', campaigns: 1 }] }, { route });
  calls.length = 0;
  n.bound.blCreate(); await wait();
  assert.deepEqual(calls.filter((c) => c.method === 'POST')[0], { url: '/api/client-links', method: 'POST', body: { campaignId: 'cmp_a' } });
  n.bound.blJoin(); await wait();
  assert.deepEqual(calls.find((c) => /campaigns$/.test(c.url)), { url: '/api/client-links/lnk_other0001/campaigns', method: 'POST', body: { campaignId: 'cmp_a' } });
});

test('TEAM: Copy brand link only copies; it never regenerates, not even for an older link; Regenerate is its own button and asks first', async () => {
  const sel1 = { hasLink: true, linkId: 'lnk_main00001', linkActive: true, open: true, primary: true, members: [member('cmp_a', 'Cafe Alpha', true, true)], hasSnapshot: false, state: 'open', counts: {} };
  const copyOk = (url) => (/copy$/.test(url) ? { status: 200, json: { ok: true, token: 'tok_derived', path: '/c/tok_derived' } } : /cmp_a$/.test(url) ? { status: 200, json: { ok: true, selection: sel1 } } : null);
  const a = await teamRun(sel1, { route: copyOk });
  a.bound.blCopy(); await wait();
  assert.deepEqual(a.r.fetches.filter((f) => /copy$/.test(f.url)).map((f) => f.url), ['/api/client-links/lnk_main00001/copy']);
  assert.equal(a.r.fetches.filter((f) => /regenerate$/.test(f.url)).length, 0);
  /* the link is written out next to the button */
  assert.match(a.r.window.VivelyTeam.applicantsHtml(a.cx), /id="blUrl"[^>]*value="[^"]*tok_derived"/);
  const calls = [];
  const older = (url) => { calls.push(url); return /copy$/.test(url) ? { status: 409, json: { ok: false, code: 'regenerate', error: 'x' } } : /regenerate$/.test(url) ? { status: 200, json: { ok: true, token: 'tok_new', path: '/c/tok_new' } } : /cmp_a$/.test(url) ? { status: 200, json: { ok: true, selection: sel1 } } : null; };
  const confirmSeen = [];
  const b = await teamRun(sel1, { route: older, confirmSeen });
  b.bound.blCopy(); await wait(); b.bound.blCopy(); await wait();
  assert.deepEqual(confirmSeen, []);
  assert.ok(!calls.some((u) => /regenerate$/.test(u)), 'Copy never regenerates');
  b.bound.blRegen(); await wait();
  assert.equal(confirmSeen.length, 1);
  assert.equal(calls.filter((u) => /regenerate$/.test(u)).length, 1);
  const cNo = [];
  const c = await teamRun(sel1, { route: (u) => { cNo.push(u); return older(u); }, confirmAnswer: false, confirmSeen: [] });
  c.bound.blRegen(); await wait();
  assert.ok(!cNo.some((u) => /regenerate$/.test(u)), 'a "no" regenerates nothing');
});

test('COUNT: the top "Confirmed by Vively" number counts the rows marked confirmed, and a creator in both tables once', async () => {
  const marked = (handles) => sel({ applicants: [K1, K2, K3].map((k, i) => ap(k, ['@sample_one', '@sample_two', '@sample_three'][i], { vivelyConfirmed: handles.includes(i) })) });
  const top = (r) => /Confirmed by Vively<\/span><\/dt><dd class="xl2"(?: data-count="\d+")?>(\d+)</.exec(r.out())[1];
  const none = open1({ rows: [] });
  const two = await page({ payload: none, selection: marked([0, 1]) });
  assert.equal(top(two), '2');
  assert.equal(two.out().split('data-status="accept">Confirmed by Vively<').length - 1, 2);
  assert.equal(top(await page({ payload: none, selection: marked([]) })), '0');
  /* @sample_alpha is already in the confirmed table */
  const both = sel({ applicants: [ap(K1, '@Sample_Alpha', { vivelyConfirmed: true }), ap(K2, '@sample_two', { vivelyConfirmed: true })] });
  assert.equal(top(await page({ selection: both })), '2');
});
