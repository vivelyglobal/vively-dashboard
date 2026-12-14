/* The staff card "Brand campaign links" (Setup -> Partners). Runs the real
   src/views/partners.js against a stub fetch, a stub confirm and a fake page,
   so it checks the request shapes, the show-once token, the escaping of
   campaign names, and the exact button labels. It does not check how the card
   looks (visuals unverified). */
import './helpers/browser-shim.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const els = {};
const mkEl = () => ({ innerHTML: '', textContent: '' });
globalThis.document.querySelector = (s) => els[s] || null;
globalThis.document.createElement = () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, select() {}, remove() {}, setAttribute() {} });
let calls = [], script = [], confirmAnswer = true, confirmSeen = [], copied = [];
globalThis.fetch = async (path, opts) => {
  calls.push({ path, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : undefined });
  const next = script.shift() || { status: 200, json: { ok: true, links: [] } };
  return { status: next.status, json: async () => next.json };
};
globalThis.confirm = (s) => { confirmSeen.push(s); return confirmAnswer; };
globalThis.location = { origin: 'https://dash.test', href: 'https://dash.test/', pathname: '/', search: '', hash: '' };
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { copied.push(t); } } }, configurable: true });

const P = await import('../src/views/partners.js');
const { DB } = await import('../src/model/db.js');
const callsAtImport = calls.length;

const HOSTILE = '<img src=x onerror=alert(1)>" onmouseover="alert(2)';
const reset = () => {
  calls = []; script = []; confirmSeen = []; copied = []; confirmAnswer = true;
  els['#clkBody'] = mkEl(); els['#clkTtl'] = mkEl();
  els['#toast'] = { textContent: '', classList: { add() {}, remove() {} }, setAttribute() {} };
  Object.assign(P.CLK, { links: [], projection: null, workspaceRevision: null, ttlDays: 90, loaded: false, error: '', busy: '', shown: null, msg: null, urls: {}, notes: {} });
  DB.campaigns = [{ id: 'c1', brand: 'Brand One', name: 'Sushi Jongno', status: 'live' }, { id: 'c2', brand: HOSTILE, name: HOSTILE, status: 'planning' },
    { id: 'c3', brand: 'Old', name: 'Wrapped One', status: 'wrapped' }];
};
const link = (o) => Object.assign({ id: 'lnk_abc123456', campaignId: 'c1', status: 'active', createdAt: '2026-11-24T10:00:00Z', expiresAt: '2027-02-22T10:00:00Z',
  revokedAt: null, lastOpenedAt: null, viewBuiltAt: '2026-11-24T10:00:00Z', viewRevision: 5, stale: false }, o);
const list = (links, extra) => ({ status: 200, json: Object.assign({ ok: true, ttlDays: 90, workspaceRevision: 5, projection: { lastError: null }, links }, extra) });

test('labels: a campaign with no link offers Create link; one with a link offers Regenerate and Revoke, never a second copy', async () => {
  reset(); script = [list([link()])];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  assert.match(html, /data-clk="create" data-cid="c2"[^>]*>Create link</);
  assert.match(html, /data-clk="regen"[^>]*>Regenerate</);
  assert.match(html, /data-clk="revoke"[^>]*>Revoke</);
  assert.match(html, />Rebuild now</);
  assert.match(html, /data-clk="recopy" data-id="lnk_abc123456" data-cid="c1"[^>]*>Copy link</, 'an active link can be copied again at any time');
  assert.ok(!/data-clk="recopy" data-id="[^"]*" data-cid="c2"/.test(html), 'a campaign with no link has nothing to copy');
  assert.ok(!/data-clk="copy"/.test(html), 'the show-once Copy box appears only right after a link is made');
  assert.ok(!/Wrapped One/.test(html), 'a wrapped campaign with no link is not listed');
  assert.match(html, /Active/);
  assert.match(html, /Never opened/);
});

test('escaping: a hostile campaign name or brand cannot inject markup into the card', async () => {
  reset(); script = [list([])];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  assert.ok(!html.includes('<img'), 'raw markup reached the card');
  assert.ok(html.includes('&lt;img'));
  assert.ok(!/<[^>]*\sonmouseover=/i.test(html));
});

test('create: POSTs the campaign id only, shows the link ONCE, and the token is not kept anywhere else', async () => {
  reset(); script = [list([]), { status: 200, json: { ok: true, token: 'TOKEN_ONCE_aaaaaaaaaaaaaaaaaaaaaa', path: '/c/TOKEN_ONCE_aaaaaaaaaaaaaaaaaaaaaa', viewReady: true, link: link() } },
    list([link()])];
  await P.clkLoad();
  await P.clkAction('create', '', 'c1');
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [['GET', '/api/client-links', undefined],
    ['POST', '/api/client-links', { campaignId: 'c1' }], ['GET', '/api/client-links', undefined]]);
  assert.equal(P.CLK.shown.url, 'https://dash.test/c/TOKEN_ONCE_aaaaaaaaaaaaaaaaaaaaaa');
  assert.match(els['#clkBody'].innerHTML, /Shown once/);
  assert.match(els['#clkBody'].innerHTML, /Copy link/);
  await P.clkAction('copy', '', '');
  assert.deepEqual(copied, ['https://dash.test/c/TOKEN_ONCE_aaaaaaaaaaaaaaaaaaaaaa']);
  await P.clkAction('dismiss', '', '');
  assert.equal(P.CLK.shown, null);
  assert.ok(!els['#clkBody'].innerHTML.includes('TOKEN_ONCE'), 'the token is gone from the page after dismissing');
  assert.ok(!JSON.stringify(P.CLK).includes('TOKEN_ONCE'), 'the token is not kept in the card state');
});

test('regenerate and revoke: ask first; a "no" sends nothing; a "yes" calls the right route', async () => {
  reset(); script = [list([link()])];
  await P.clkLoad(); calls = [];
  confirmAnswer = false;
  await P.clkAction('regen', 'lnk_abc123456', 'c1');
  await P.clkAction('revoke', 'lnk_abc123456', 'c1');
  assert.equal(calls.length, 0);
  assert.match(confirmSeen[0], /old link stops working immediately/);
  assert.match(confirmSeen[1], /stops being able to open the page, immediately/);
  confirmAnswer = true;
  script = [{ status: 200, json: { ok: true, token: 'NEWTOKEN_bbbbbbbbbbbbbbbbbbbbbbbb', path: '/c/NEWTOKEN_bbbbbbbbbbbbbbbbbbbbbbbb', viewReady: true } }, list([link()]),
    { status: 200, json: { ok: true } }, list([link({ status: 'revoked', revokedAt: '2026-11-25T00:00:00Z' })])];
  await P.clkAction('regen', 'lnk_abc123456', 'c1');
  await P.clkAction('revoke', 'lnk_abc123456', 'c1');
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['POST /api/client-links/lnk_abc123456/regenerate', 'GET /api/client-links',
    'POST /api/client-links/lnk_abc123456/revoke', 'GET /api/client-links']);
  assert.equal(P.CLK.shown, null, 'revoking clears a link that was on screen');
  assert.match(els['#clkBody'].innerHTML, /Revoked/);
  assert.match(els['#clkBody'].innerHTML, /data-clk="revoke"[^>]*disabled/);
});

test('status: expired, stale and failed projection are all said in words; last opened shows a time, never a viewer', async () => {
  reset();
  script = [list([link({ status: 'expired', lastOpenedAt: '2026-11-20T09:00:00Z' }), link({ id: 'lnk_zzzzzz1', campaignId: 'c2', stale: true })],
    { projection: { lastError: '1 view write(s) failed' } })];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  assert.match(html, /Expired/);
  assert.match(html, /Last opened/);
  assert.match(html, /behind your last save/);
  assert.match(html, /Last update failed \(1 view write\(s\) failed\)/);
});

test('errors: 401, 403 and 503 are plain sentences; a failed create changes nothing on screen', async () => {
  reset(); script = [{ status: 403, json: { error: 'x' } }];
  await P.clkLoad();
  assert.match(P.clkBodyHtml(), /not allowed to manage brand links/);
  reset(); script = [list([]), { status: 409, json: { error: 'That campaign already has a link. Use Regenerate.' } }, list([])];
  await P.clkLoad();
  await P.clkAction('create', '', 'c1');
  assert.equal(P.CLK.shown, null);
  assert.match(els['#clkBody'].innerHTML, /already has a link/);
});

test('importing the card makes no request (passive until staff open the page)', () => {
  assert.equal(callsAtImport, 0);
});


/* ---------- review 37 low findings: staff reminder, and Rebuild skips ---------- */
test('reminder: the one-line check before sharing renders above the Create link buttons, as escaped text', async () => {
  reset(); script = [list([link()])];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  const text = 'Before sharing: open the link yourself and check handles, campaign name and post links look right. Brands see handles only.';
  assert.ok(html.includes(text), 'reminder text missing');
  assert.ok(html.indexOf(text) < html.indexOf('data-clk="create"'), 'reminder is above the Create link button');
  assert.match(html, /<p class="card-sub" id="clkReminder"[^>]*>Before sharing:[^<]*<\/p>/, 'plain text paragraph, no inner markup');
  assert.equal(P.CLK_REMINDER, text);
});

test('rebuild: a skipped view is reported to staff, not hidden', async () => {
  reset(); script = [list([link()]), { status: 200, json: { ok: true, written: 1, skipped: 2 } }, list([link()])];
  await P.clkLoad();
  await P.clkAction('rebuild', '', '');
  assert.match(P.CLK.msg.text, /Rebuilt 1 brand view\./);
  assert.match(P.CLK.msg.text, /2 left as they were because a newer save is already shown/);
  assert.equal(P.CLK.msg.tone, 'warn');
});

/* ---------- partner row "Copy link" now gives the brand's /c/<token> link ---------- */
const TOKEN = 'tok_AAAAAAAAAAAAAAAAAAAAAAAA';
const made = (path) => ({ status: 200, json: { ok: true, token: TOKEN, path, viewReady: true, link: link() } });

test('Copy link (no link yet): makes one for THAT campaign, copies the /c/ address, asks nothing', async () => {
  reset(); script = [list([]), made('/c/' + TOKEN), list([link()])];
  await P.copyBrandLink('c1');
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['GET /api/client-links', 'POST /api/client-links', 'GET /api/client-links']);
  assert.deepEqual(calls[1].body, { campaignId: 'c1' });
  assert.equal(confirmSeen.length, 0, 'nothing to replace, so nothing to confirm');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(copied, ['https://dash.test/c/' + TOKEN]);
  assert.ok(!copied[0].includes('/partner/'));
  assert.equal(P.CLK.shown.url, 'https://dash.test/c/' + TOKEN, 'also shown on the card, in case the clipboard is blocked');
  assert.match(P.CLK.msg.text, /LOCKED/, 'a new link says it is locked until the campaign is opened');
  assert.equal(P.CLK.busy, '');
});

const madeCopyable = (path) => ({ status: 200, json: { ok: true, token: TOKEN, path, viewReady: true, copyable: true, link: link() } });

test('Copy link (a link made by this version): copies at any time, with NO question and NO new link; the token is never kept on the page', async () => {
  reset(); script = [list([link({ copyable: true })]), { status: 200, json: { ok: true, token: TOKEN, path: '/c/' + TOKEN } }, list([link({ copyable: true })])];
  await P.copyBrandLink('c1');
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['GET /api/client-links', 'POST /api/client-links/lnk_abc123456/copy', 'GET /api/client-links']);
  assert.equal(confirmSeen.length, 0, 'nothing is replaced, so nothing is asked');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(copied, ['https://dash.test/c/' + TOKEN]);
  assert.ok(!JSON.stringify(P.CLK.links).includes(TOKEN), 'the list of links never holds a token');
});

test('Copy link NEVER replaces a link: an older link, a refusal or a failed request asks nothing and regenerates nothing, and says why', async () => {
  for (const code of ['regenerate', 'no_key', 'inactive']) {
    reset(); script = [list([link({ copyable: true })]), { status: 409, json: { ok: false, code, error: 'Cannot show it: ' + code } }];
    await P.copyBrandLink('c1'); await P.copyBrandLink('c1');
    assert.equal(confirmSeen.length, 0, code);
    assert.ok(!calls.some((c) => /regenerate/.test(c.path)), code);
    assert.deepEqual(copied, [], code);
    assert.match(P.CLK.notes.c1 || '', /./, code);
  }
  reset(); script = [list([link({ copyable: true })]), { status: 502, json: { error: 'Could not copy the link.' } }];
  await P.copyBrandLink('c1');
  assert.match(P.CLK.notes.c1, /Could not copy the link\. The link you already sent still works\./); assert.deepEqual(copied, []);
});

test('the full link is kept for showing next to the button; a refused clipboard is said, never reported as copied', async () => {
  const good = navigator.clipboard.writeText;
  navigator.clipboard.writeText = async () => { throw new Error('NotAllowedError'); };
  try {
    reset(); script = [list([link({ copyable: true })]), { status: 200, json: { ok: true, token: TOKEN, path: '/c/' + TOKEN } }];
    await P.copyBrandLink('c1');
    assert.equal(P.CLK.urls.lnk_abc123456, 'https://dash.test/c/' + TOKEN);
    assert.match(P.CLK.notes.c1, /^Could not copy/);
    assert.ok(!/copied/i.test(els['#toast'].textContent), els['#toast'].textContent);
  } finally { navigator.clipboard.writeText = good; }
});

test('the card row: a locked campaign says so in words; several campaigns on one link say how many; Copy link is off for a revoked link', async () => {
  reset(); script = [list([link({ campaigns: [{ campaignId: 'c1', name: 'Sushi Jongno', open: false, primary: true }], copyable: true }), link({ id: 'lnk_zzzzzz1', campaignId: 'c2', status: 'revoked', revokedAt: '2026-12-01T00:00:00Z', campaigns: [{ campaignId: 'c2', name: 'x', open: true, primary: true }, { campaignId: 'c9', name: 'y', open: false, primary: false }] })])];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  assert.match(html, /Locked: the brand sees &quot;This page is locked&quot; until you open it on the campaign page/);
  assert.match(html, /data-clk="recopy" data-id="lnk_zzzzzz1" data-cid="c2"[^>]*disabled/);
  assert.ok(!/data-clk="recopy" data-id="lnk_abc123456"[^>]*disabled/.test(html));
});

test('Copy link on an older or turned-off link changes nothing; a failed request says why', async () => {
  for (const row of [link(), link({ status: 'revoked', revokedAt: '2026-12-01T00:00:00Z', copyable: true })]) {
    reset(); script = [list([row])];
    await P.copyBrandLink('c1');
    assert.equal(confirmSeen.length, 0);
    assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['GET /api/client-links'], 'no write at all');
    assert.deepEqual(copied, []); assert.match(P.CLK.notes.c1, /Regenerate/);
  }
  reset(); script = [list([]), { status: 403, json: { error: 'No' } }];
  await P.copyBrandLink('c1');
  assert.deepEqual(copied, []); assert.match(P.CLK.notes.c1, /not allowed/);
  reset(); script = [{ status: 401, json: {} }];
  await P.copyBrandLink('c1');
  assert.equal(calls.length, 1, 'if the list of links cannot be read, nothing is created or replaced');
  assert.equal(P.CLK.loaded, false);
});

test('Copy link: while another link action is running, a second click does nothing', async () => {
  reset(); P.CLK.busy = 'create'; script = [list([])];
  await P.copyBrandLink('c1');
  assert.equal(calls.length, 0);
});

test('FILES: neither src/ nor index.html copies a /partner/ address any more; the old route stays on the server; both files carry the same new code', async () => {
  const fs = await import('node:fs');
  const idx = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const part = fs.readFileSync(new URL('../src/views/partners.js', import.meta.url), 'utf8');
  for (const [name, t] of [['index.html', idx], ['partners.js', part]]) {
    assert.ok(!/copyText\(location\.origin \+ '\/partner\//.test(t), name + ' still copies a partner address');
    assert.ok(!/data-copy=/.test(t), name + ' still has the old copy button');
    assert.match(t, /data-bl="\$\{esc\(c\.id\)\}"/); assert.match(t, /data-linkbox=/);
    const copyFn = t.slice(t.indexOf('async function copyBrandLink'), t.indexOf('function wireClkCard'));
    assert.ok(copyFn.length > 200 && !/\/regenerate|confirm\(/.test(copyFn), name + ': Copy must not regenerate');
    assert.match(t, /\$\$\('\[data-bl\]'\)\.forEach/);
  }
  const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /app\.get\("\/partner\/:token"/, 'links already sent keep working');
  assert.match(server, /app\.get\("\/api\/partner\/:token"/);
});

/* ---------- one link per brand ---------- */
const two = () => { reset(); DB.campaigns = [{ id: 'c1', brand: 'Brand One', name: 'Sushi Jongno', status: 'live' }, { id: 'c2', brand: 'brand one', name: 'Second', status: 'live' }, { id: 'c3', brand: 'Other Co', name: 'Third', status: 'live' }]; };
const one = (o) => link(Object.assign({ campaigns: [{ campaignId: 'c1', name: 'Sushi Jongno', open: true, primary: true }] }, o));
const own = () => link({ id: 'lnk_own000001', campaignId: 'c2', campaigns: [{ campaignId: 'c2', name: 'Second', open: true, primary: true }] });

test('brand groups: a brand with a link is offered "Add to the link" first; same-brand campaigns come first in the picker; another brand only gets Create link', async () => {
  two(); script = [list([one()])];
  await P.clkLoad();
  const html = P.clkBodyHtml();
  assert.match(html, /class="btn xs primary" data-clk="add" data-id="lnk_abc123456" data-cid="c2"[^>]*>Add to the Brand One link</);
  assert.match(html, /class="btn xs" data-clk="create" data-cid="c2"[^>]*>Create separate link</);
  assert.match(html, /class="btn xs primary" data-clk="create" data-cid="c3"[^>]*>Create link</);
  assert.match(html, /<optgroup label="This brand"><option value="c2">Second<\/option><\/optgroup><optgroup label="Other brand names"><option value="c3">Third · Other Co<\/option>/);
  assert.equal((html.match(/<h4/g) || []).length, 2);
  assert.ok(!/do not share one brand name/.test(html));
});

test('brand groups: a second link of the same brand offers Move; a link that mixes brands is flagged', async () => {
  two(); script = [list([one(), own()])];
  await P.clkLoad();
  let html = P.clkBodyHtml();
  assert.match(html, /data-clk="move" data-id="lnk_abc123456" data-cid="c2"[^>]*>Move onto the Main link \(this link will stop working\)</);
  assert.equal((html.match(/>Main link<\/span>/g) || []).length, 1);
  assert.match(html, /keep the Main link, press Move on the other one/);
  two(); script = [list([own(), one({ campaigns: [{ campaignId: 'c1', open: true, primary: true }, { campaignId: 'c3', open: false }] })])];
  await P.clkLoad();
  const swapped = P.clkBodyHtml();
  assert.ok(swapped.indexOf('>Main link<') < swapped.indexOf('data-id="lnk_own000001"'), 'the main link is listed first');
  two(); script = [list([one(), own()])];
  await P.clkLoad(); html = P.clkBodyHtml();
  assert.match(html, /\(has its own link\)/);
  two(); script = [list([one({ campaigns: [{ campaignId: 'c1', open: true, primary: true }, { campaignId: 'c3', open: false }] })])];
  await P.clkLoad();
  assert.match(P.clkBodyHtml(), /do not share one brand name \(Brand One, Other Co\)/);
});

test('move: says what happens first; "no" sends nothing; "yes" posts move:true; an unsure brand is asked again with both names', async () => {
  two(); script = [list([one(), own()])];
  await P.clkLoad(); calls = [];
  confirmAnswer = false;
  await P.clkAction('move', 'lnk_abc123456', 'c2');
  assert.equal(calls.length, 0);
  assert.match(confirmSeen[0], /stops working immediately/);
  confirmAnswer = true; confirmSeen = [];
  script = [{ status: 409, json: { code: 'confirm_brand', linkBrand: 'Brand One', campaignBrand: 'Brand 0ne', error: 'Check the brand: "Brand One" and "Brand 0ne".' } },
    { status: 200, json: { ok: true, added: true, moved: true, open: true } }, list([one()])];
  await P.clkAction('add', 'lnk_abc123456', 'c2');
  assert.match(confirmSeen[1], /"Brand One" and "Brand 0ne"/);
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.path, c.body]), [['/api/client-links/lnk_abc123456/campaigns', { campaignId: 'c2', move: true }],
    ['/api/client-links/lnk_abc123456/campaigns', { confirmBrands: { linkBrand: 'Brand One', campaignBrand: 'Brand 0ne' }, campaignId: 'c2', move: true }]]);
  assert.match(P.CLK.msg.text, /old link no longer works.*OPEN/);
});

test('Copy link for a campaign whose brand already has a link makes nothing and says to add it', async () => {
  two(); script = [list([one()])];
  await P.copyBrandLink('c2');
  assert.deepEqual(calls.map((c) => c.method), ['GET']);
  assert.match(P.CLK.notes.c2, /already has a brand link/);
});
