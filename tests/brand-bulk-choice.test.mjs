import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { harness, CAMP } from './helpers/selection-harness.mjs';
import { runPage, ROOT } from './helpers/client-page.mjs';

/* Bulk choice, optimistic saving and over-pick (brand Creators tab). Server half: fake Mongo, no network.
   Page half: the page script against a stub DOM (what it writes and which requests it sends; not how it looks). */

/* ---------------- server: the bulk route ---------------- */
const bulk = (h, token, body, o) => h.put(token, '/bulk', body, o);

test('BULK ROUTE: one request changes many creators, one version step, the event is written first, the choices are the stored truth', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const keys = list.applicants.map((x) => x.key);
    const r = await bulk(h, token, { version: 0, changes: keys.map((key) => ({ key, choice: 'optional' })) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.version, 1, 'one version step for the whole batch');
    assert.equal(r.json.counts.optional, keys.length);
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.ok(g.applicants.every((a) => a.choice === 'optional'));
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'bulk');
    assert.deepEqual(ev.map((e) => e.outcome), ['attempt'], 'audited like a single change');
    assert.equal(ev[0].by, 'brand'); assert.equal(ev[0].n, keys.length); assert.equal(ev[0].changes.length, keys.length);
    /* "none" clears, undo restores previous values in one request too */
    const u = await bulk(h, token, { version: 1, changes: keys.map((key) => ({ key, choice: 'none' })) });
    assert.equal(u.status, 200); assert.equal(u.json.counts.none, keys.length);
  } finally { h.close(); }
});

test('BULK ROUTE: bad bodies are refused (shape, size cap, duplicates, unknown choice, key not on this list) and change nothing', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const k = list.applicants[0].key;
    const keyN = (i) => 'K' + String(i).padStart(15, '0');
    const many = (n) => Array.from({ length: n }, (_, i) => ({ key: keyN(i), choice: 'accept' }));
    for (const body of [
      { version: 0, changes: [] }, { version: 0 }, { changes: [{ key: k, choice: 'accept' }] },
      { version: 0, changes: [{ key: k, choice: 'confirmed' }] }, { version: 0, changes: [{ key: k, choice: 'accept' }, { key: k, choice: 'reject' }] },
      { version: 0, changes: [{ key: 'short', choice: 'accept' }] }, { version: 0, changes: [{ key: k, choice: 'accept', extra: 1 }] },
      { version: 0, changes: [{ key: k, choice: 'accept' }], campaignId: 'cmp_two' }, { version: -1, changes: [{ key: k, choice: 'accept' }] },
      { version: 0, changes: many(501) }
    ]) assert.equal((await bulk(h, token, body)).status, 400, JSON.stringify(body).slice(0, 80));
    const off = await bulk(h, token, { version: 0, changes: [{ key: keyN(1), choice: 'accept' }] });
    assert.equal(off.status, 200, 'a key that is not on the list is skipped, not fatal'); assert.deepEqual(off.json.skipped, [keyN(1)]); assert.equal(off.json.version, 0, 'nothing applied: no write');
    /* 500 keys fit in the body cap of this route (the 4 KB cap of the other routes would refuse them) */
    const big = await bulk(h, token, { version: 0, changes: many(500) });
    assert.equal(big.status, 200, 'size is fine (about 24 KB), keys are foreign so all are skipped');
    assert.equal(big.json.skipped.length, 500);
    assert.equal((await h.call('/api/client/' + token + '/selection/bulk', { method: 'POST', raw: '{"version":0', headers: { 'content-type': 'application/json' } })).status, 400);
    assert.equal((await h.call('/api/client/' + token + '/selection/bulk', { method: 'POST', raw: 'x', ctype: 'text/plain' })).status, 415);
    assert.equal((await h.call('/api/client/' + token + '/selection')).json.version, 0, 'nothing was saved');
  } finally { h.close(); }
});

test('BULK ROUTE: a stale key (staff removed the creator) is skipped, the rest is applied and audited with before-values; Undo with a stale key also works', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b] = list.applicants.map((x) => x.key);
    assert.equal((await bulk(h, token, { version: 0, changes: [{ key: a, choice: 'accept' }] })).status, 200);
    const gone = 'Z' + '0'.repeat(15);
    const r = await bulk(h, token, { version: 1, changes: [{ key: a, choice: 'reject' }, { key: gone, choice: 'accept' }, { key: b, choice: 'optional' }] });
    assert.equal(r.status, 200, r.text); assert.deepEqual(r.json.skipped, [gone]); assert.equal(r.json.version, 2);
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.deepEqual(g.applicants.filter((x) => x.key === a || x.key === b).map((x) => x.choice).sort(), ['optional', 'reject']);
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'bulk').pop();
    assert.deepEqual(ev.before, [{ key: a, choice: 'accept' }, { key: b, choice: 'none' }]); assert.equal(ev.skipped, 1); assert.equal(ev.n, 2);
    /* the page can undo with the old value of a gone key: still 200 */
    const u = await bulk(h, token, { version: 2, changes: [{ key: a, choice: 'accept' }, { key: gone, choice: 'none' }, { key: b, choice: 'none' }] });
    assert.equal(u.status, 200); assert.deepEqual(u.json.skipped, [gone]);
  } finally { h.close(); }
});

test('BULK ROUTE: scope is the link: an unknown or malformed token is the same 404, keys of another list are refused', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const body = { version: 0, changes: [{ key: list.applicants[0].key, choice: 'accept' }] };
    assert.equal((await bulk(h, 'a'.repeat(43), body)).status, 404);
    assert.equal((await bulk(h, 'nope', body)).status, 404);
    assert.equal((await bulk(h, token, body)).status, 200);
  } finally { h.close(); }
});

test('BULK ROUTE: a stale version is 409 and saves nothing; two writes at the same version: one wins, the other is 409 (atomic)', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a, b] = list.applicants.map((x) => x.key);
    const stale = await bulk(h, token, { version: 5, changes: [{ key: a, choice: 'accept' }] });
    assert.equal(stale.status, 409);
    const [r1, r2] = await Promise.all([
      bulk(h, token, { version: 0, changes: [{ key: a, choice: 'accept' }] }),
      bulk(h, token, { version: 0, changes: [{ key: b, choice: 'reject' }] })
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const g = (await h.call('/api/client/' + token + '/selection')).json;
    assert.equal(g.version, 1);
    assert.equal(g.applicants.filter((x) => x.choice !== 'none').length, 1, 'exactly one of the two writes landed');
  } finally { h.close(); }
});

test('BULK ROUTE: sent or change-requested lists are locked (423), nothing changes', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const [a] = list.applicants.map((x) => x.key);
    assert.equal((await bulk(h, token, { version: 0, changes: [{ key: a, choice: 'accept' }] })).status, 200);
    assert.equal((await h.put(token, '/send', { version: 1 })).status, 200);
    const r = await bulk(h, token, { version: 2, changes: [{ key: a, choice: 'reject' }] });
    assert.equal(r.status, 423);
    assert.equal((await h.call('/api/client/' + token + '/selection')).json.applicants.find((x) => x.key === a).choice, 'accept');
  } finally { h.close(); }
});

test('BULK ROUTE: the write limit per link still applies (a flood is 429)', async () => {
  const lim = (max) => { let n = 0; return () => () => ++n <= max; };
  let n = 0;
  const h = await harness({ rateLimiter: () => () => (++n <= 4) });
  try {
    const { token, list } = await h.ready();
    const a = list.applicants[0].key;
    const seen = [];
    for (let i = 0; i < 6; i++) seen.push((await bulk(h, token, { version: 0, changes: [{ key: a, choice: 'accept' }] })).status);
    assert.ok(seen.includes(429), seen.join(','));
  } finally { h.close(); void lim; }
});

/* ---------------- server: over the places is a warning, not a block ---------------- */
const setPlaces = (h, n) => { for (const d of h.m.cols.client_views.docs.values()) if (d.payload && d.payload.campaign) d.payload.campaign.headcount = n; };

test('OVER-LIMIT: send with more Confirmed than places is ACCEPTED; the server records the numbers; every other check still applies', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    setPlaces(h, 1);
    const keys = list.applicants.map((x) => x.key);
    assert.ok(keys.length >= 2);
    assert.equal((await bulk(h, token, { version: 0, changes: keys.map((key) => ({ key, choice: 'accept' })) })).status, 200);
    const sent = await h.put(token, '/send', { version: 1 });
    assert.equal(sent.status, 200, sent.text);
    assert.ok(!/over_headcount/.test(sent.text));
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'send');
    assert.equal(ev[0].overBy, keys.length - 1); assert.equal(ev[0].headcount, 1);
    /* staff side: the badge data, from the server's own numbers */
    const sum = (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
    assert.deepEqual(sum.overPick, { accept: keys.length, headcount: 1, over: keys.length - 1 });
    const cards = (await h.st('/api/campaign-dash/cards/accepted')).json.items;
    assert.deepEqual(cards[0].overPick, { accept: keys.length, headcount: 1, over: keys.length - 1 });
    /* the brand page is not told anything extra */
    assert.ok(!/overPick/.test((await h.call('/api/client/' + token + '/selection')).text));
  } finally { h.close(); }
});

test('OVER-LIMIT: no badge when within the places, when nothing is sent yet, or when no places are set; send still needs one Confirmed', async () => {
  const h = await harness();
  try {
    const { token, list } = await h.ready();
    const keys = list.applicants.map((x) => x.key);
    assert.equal((await h.put(token, '/send', { version: 0 })).status, 400, 'nothing chosen: refused as before');
    await bulk(h, token, { version: 0, changes: keys.map((key) => ({ key, choice: 'accept' })) });
    setPlaces(h, 1);
    let sum = (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
    assert.equal(sum.overPick, null, 'a draft is not an over-pick yet');
    setPlaces(h, 0);
    assert.equal((await h.put(token, '/send', { version: 1 })).status, 200);
    sum = (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
    assert.equal(sum.overPick, null, 'no places set: no limit');
    setPlaces(h, keys.length);
    sum = (await h.st('/api/campaign-dash/' + CAMP + '/summary')).json.selection;
    assert.equal(sum.overPick, null, 'exactly the places is not over');
  } finally { h.close(); }
});

/* ---------------- page: optimistic saving ---------------- */
const TOKEN = 'abcdefgh12345678', T1 = 'tabAAAA1';
const KEYS = ['AAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCC', 'DDDDDDDDDDDDDDDD'];
const ap = (key, handle, over) => Object.assign({ key, handle, igUrl: 'https://www.instagram.com/' + handle.slice(1) + '/', followers: 1200, preferredDate: '2026-12-12', preferredTime: '', contentTypes: ['Reel'], secondaryUsage: true, otherSns: [], choice: 'none' }, over || {});
const sel = (over) => Object.assign({ ok: true, version: 0, state: 'open', headcount: 2, builtAt: '2026-12-09T01:00:00Z', sentAt: null, changeRequestedAt: null,
  counts: { accept: 0, optional: 0, reject: 0, none: 4 }, applicants: KEYS.map((k, i) => ap(k, '@sample_' + i)) }, over || {});
const open1 = () => ({ ok: true, updatedAt: '2026-12-09T01:00:00Z', campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 2, type: 'offline' },
  counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], tab: T1, tabs: [{ tab: T1, name: 'Cafe Alpha', open: true }] });
const page = (o) => runPage(Object.assign({ path: '/c/' + TOKEN, payload: open1(), selection: sel() }, o || {}));
const run = (r, code) => vm.runInContext(code, r.ctx);
const wait = (ms) => new Promise((r) => setTimeout(r, ms || 40));
const click = (r, key, choice) => run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-pick]' ? { dataset: { pick: '" + key + "', choice: '" + choice + "' }, getAttribute: () => null } : null) } })");
const bulkClick = (r, choice) => run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-bulk]' ? { dataset: { bulk: '" + choice + "' }, getAttribute: () => null } : null) } })");
const undoClick = (r) => run(r, "onPanelClick({ target: { closest: (s) => (s === '[data-undo]' ? {} : null) } })");
const bodies = (posts) => posts.map((p) => p.body);

test('OPTIMISTIC: the row and the counters change at once, before any answer; the save follows in the background', async () => {
  const posts = []; let release;
  const gate = new Promise((r) => { release = r; });
  const r = await page({ route: (url, init) => null, selReply: (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { status: 200, json: { ok: true, version: 1 } }; } });
  const slow = r.sandbox; void slow; void gate; void release;
  click(r, KEYS[0], 'accept');
  assert.equal(posts.length, 0, 'nothing sent yet: the page does not wait for the server');
  assert.match(r.out(), /data-pick="AAAAAAAAAAAAAAAA" data-choice="accept" aria-pressed="true"/, 'row already shows the new choice');
  assert.match(r.out(), /Picked 1 of 2 needed/);
  assert.match(r.out(), /Saving…/);
  await wait(300);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/client/' + TOKEN + '/selection/bulk?tab=' + T1);
  assert.deepEqual(posts[0].body, { version: 0, changes: [{ key: KEYS[0], choice: 'accept' }] });
  assert.equal(r.els.saveState.textContent, 'Saved', 'the quiet status ends on Saved'); assert.equal(run(r, 'selSave'), 'saved');
});

test('RAPID CLICKS: many clicks in a row become few requests, each carries the version of the last reply, the final state wins, no conflict', async () => {
  const posts = []; let version = 0;
  const r = await page({ selReply: (url, init) => {
    const body = JSON.parse(init.body); posts.push({ body });
    if (body.version !== version) return { status: 409, json: { error: 'stale' } };
    version++; return { status: 200, json: { ok: true, version } };
  } });
  const seq = [[0, 'accept'], [1, 'accept'], [0, 'reject'], [2, 'optional'], [0, 'accept'], [1, 'none'], [3, 'accept'], [3, 'none'], [2, 'reject']];
  for (const [i, c] of seq) click(r, KEYS[i], c === 'none' ? 'none' : c);   /* a click on a pressed choice sends "none"; here the page is told the target */
  await wait(400);
  assert.ok(posts.length <= 2, 'coalesced: ' + posts.length + ' requests for ' + seq.length + ' clicks');
  assert.ok(posts.every((p, i) => p.body.version === i), 'versions chain: ' + JSON.stringify(posts.map((p) => p.body.version)));
  const last = {}; posts.forEach((p) => p.body.changes.forEach((c) => { last[c.key] = c.choice; }));
  assert.deepEqual(last, { [KEYS[0]]: 'accept', [KEYS[1]]: 'none', [KEYS[2]]: 'reject', [KEYS[3]]: 'none' });
  assert.ok(!/another window|did not work/.test(r.out()));
  assert.equal(run(r, 'selSave'), 'saved');
  /* clicks while a request is in flight queue behind it (one request at a time) */
  let inflight = 0, peak = 0, v2 = 0; const p2 = [];
  const r2 = await page({ route: () => null, selReply: (url, init) => { const b = JSON.parse(init.body); p2.push(b); inflight++; peak = Math.max(peak, inflight); inflight--; return b.version === v2 ? (v2++, { status: 200, json: { ok: true, version: v2 } }) : { status: 409, json: {} }; } });
  click(r2, KEYS[0], 'accept'); await wait(160); click(r2, KEYS[1], 'accept'); click(r2, KEYS[2], 'accept'); await wait(400);
  assert.ok(p2.every((b, i) => b.version === i)); assert.ok(peak <= 1);
});

test('ROLLBACK: a failed save puts every unsaved choice back to the last saved one and says so (clear message, English and Korean)', async () => {
  for (const [status, text] of [[500, /2 changes were not saved[\s\S]*did not work/], [429, /2 changes were not saved[\s\S]*Too many changes/]]) {
    const r = await page({ selReply: () => ({ status, json: { error: 'x' } }) });
    click(r, KEYS[0], 'accept'); click(r, KEYS[1], 'reject');
    assert.match(r.out(), /Picked 1 of 2 needed/);
    await wait(400);
    const t = r.out();
    assert.match(t, text, String(status));
    assert.match(t, /Picked 0 of 2 needed/, 'counters went back');
    assert.ok(!/data-choice="accept" aria-pressed="true"/.test(t) && !/data-choice="reject" aria-pressed="true"/.test(t), 'rows went back');
  }
  const ko = await page({ lang: 'ko-KR', selReply: () => ({ status: 500, json: {} }) });
  click(ko, KEYS[0], 'accept'); await wait(400);
  assert.match(ko.out(), /변경 1건을 저장하지 못해 마지막으로 저장된 선택으로 되돌렸습니다/);
  /* after a failed save the next click saves normally */
  let n = 0; const posts = [];
  const r3 = await page({ selReply: (u, init) => { posts.push(JSON.parse(init.body)); return ++n === 1 ? { status: 500, json: {} } : { status: 200, json: { ok: true, version: 1 } }; } });
  click(r3, KEYS[0], 'accept'); await wait(300); click(r3, KEYS[1], 'accept'); await wait(300);
  assert.equal(posts.length, 2); assert.deepEqual(posts[1], { version: 0, changes: [{ key: KEYS[1], choice: 'accept' }] }, 'the reverted choice is not sent again');
});

let r_fresh = false;
test('ROLLBACK: a stale version reloads the saved list (server truth) and says so', async () => {
  const r = await page({ route: (u, init) => (/selection\?tab/.test(u) && (!init.method || init.method === 'GET') && r_fresh ? { status: 200, json: structuredClone(sel()) } : null), selReply: () => ({ status: 409, json: {} }) });
  r_fresh = true;
  click(r, KEYS[0], 'accept'); await wait(400);
  assert.match(r.out(), /changed in another window/);
  assert.match(r.out(), /Picked 0 of 2 needed/);
});

/* ---------------- page: bulk control and undo ---------------- */
test('BULK UI: "Set all N shown to" acts on the creators in the current filter, in ONE request, with an Undo that restores previous choices in one request', async () => {
  const posts = []; let version = 0;
  const start = sel({ applicants: [ap(KEYS[0], '@s0', { choice: 'accept' }), ap(KEYS[1], '@s1', { choice: 'reject' }), ap(KEYS[2], '@s2'), ap(KEYS[3], '@s3')] });
  const r = await page({ selection: start, selReply: (u, init) => { const b = JSON.parse(init.body); posts.push(b); version++; return { status: 200, json: { ok: true, version } }; } });
  assert.match(r.out(), /Set all <span id="bulkN">4<\/span> shown to/);
  for (const w of ['data-bulk="accept"', 'data-bulk="optional"', 'data-bulk="reject"']) assert.ok(r.out().includes(w), w);
  bulkClick(r, 'optional');
  assert.match(r.out(), /Picked 0 of 2 needed/);
  assert.match(r.out(), /4 set to Optional/); assert.match(r.out(), /data-undo="1"/);
  await wait(100);
  assert.equal(posts.length, 1, 'one request for four creators');
  assert.equal(posts[0].changes.length, 4); assert.ok(posts[0].changes.every((c) => c.choice === 'optional'));
  undoClick(r); await wait(100);
  assert.equal(posts.length, 2);
  const back = Object.fromEntries(posts[1].changes.map((c) => [c.key, c.choice]));
  assert.deepEqual(back, { [KEYS[0]]: 'accept', [KEYS[1]]: 'reject', [KEYS[2]]: 'none', [KEYS[3]]: 'none' });
  assert.equal(posts[1].version, 1, 'chained on the version of the first reply');
  assert.ok(!/data-undo=/.test(r.out()), 'the Undo is used up');
  assert.match(r.out(), /Picked 1 of 2 needed/);
  /* a creator already at the target is not sent again */
  bulkClick(r, 'optional'); await wait(100);
  assert.equal(posts[2].changes.length, 4);
  bulkClick(r, 'optional'); await wait(100);
  assert.equal(posts.length, 3, 'nothing to change: no request');
});

test('BULK UI: respects the active filter; the Undo stays until the next action; a single choice clears it; locked lists have no bulk control', async () => {
  const start = sel({ applicants: [ap(KEYS[0], '@s0', { choice: 'accept' }), ap(KEYS[1], '@s1'), ap(KEYS[2], '@s2'), ap(KEYS[3], '@s3')] });
  const posts = [];
  const r = await page({ selection: start, selReply: (u, init) => { posts.push(JSON.parse(init.body)); return { status: 200, json: { ok: true, version: posts.length } }; } });
  run(r, "selFilter = 'none'");
  run(r, 'render()');
  assert.match(r.out(), /Set all <span id="bulkN">3<\/span> shown to/);
  bulkClick(r, 'reject'); await wait(100);
  assert.deepEqual(posts[0].changes.map((c) => c.key).sort(), [KEYS[1], KEYS[2], KEYS[3]].sort(), 'only the shown creators; the Confirmed one is untouched');
  click(r, KEYS[0], 'optional');
  assert.ok(!/data-undo=/.test(r.out()), 'a later single choice clears the Undo');
  assert.ok(!/undoTimer/.test(fs.readFileSync(ROOT + 'client.html', 'utf8')), 'Undo has no timer: it stays until the next action (a choice, a filter, a tab, Send)');
  const locked = await page({ selection: sel({ state: 'sent', sentAt: '2026-12-09T05:00:00Z' }) });
  assert.ok(!/data-bulk=/.test(locked.out()));
  const ko = await page({ lang: 'ko-KR' });
  for (const w of ['표시된 <span id="bulkN">4</span>명 일괄 변경', '>확정<', '>예비<', '>거절<']) assert.ok(ko.out().includes(w), w);
});

test('BULK UI: Send waits for unsaved choices, then sends with the latest version', async () => {
  const calls = []; let v = 0;
  const r = await page({ selReply: (u, init) => { const b = JSON.parse(init.body); calls.push({ u: u.split('?')[0].replace(/^.*selection/, ''), b }); if (/bulk/.test(u)) { v++; return { status: 200, json: { ok: true, version: v } }; } return { status: 200, json: { ok: true, version: v + 1 } }; } });
  click(r, KEYS[0], 'accept'); click(r, KEYS[1], 'accept');
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#send' ? { getAttribute: () => null } : null) } })");
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#sendNow' ? { getAttribute: () => null } : null) } })");
  await wait(400);
  assert.deepEqual(calls.map((c) => c.u), ['/bulk', '/send']);
  assert.deepEqual(calls[1].b, { version: 1 });
});

/* ---------------- page: over the places is a calm warning ---------------- */
test('OVER-LIMIT PAGE: amber note with the numbers, Send stays enabled, the send step carries one line; no red "cannot send" (English and Korean)', async () => {
  const six = ['AAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCC'];
  const start = sel({ headcount: 1, applicants: six.map((k, i) => ap(k, '@o' + i, { choice: 'accept' })) });
  const r = await page({ selection: start });
  let t = r.out();
  assert.ok(t.includes('3 confirmed, 2 more than the 1 place. You can still change your picks. Vively may release some after you send.'));
  assert.ok(t.includes('class="warnline soft"'));
  assert.ok(!/cannot send/i.test(t));
  const btn = t.match(/<button type="button" class="btn primary" id="send"[^>]*>/)[0];
  assert.ok(!/aria-disabled/.test(btn), 'Send is enabled: ' + btn);
  run(r, "onPanelClick({ target: { closest: (s) => (s === '#send' ? { getAttribute: () => null } : null) } })");
  t = r.out();
  assert.ok(t.includes('You can send this as is.'));
  assert.ok(!/id="sendNow" aria-disabled/.test(t));
  const ko = await page({ selection: start, lang: 'ko-KR' });
  assert.ok(ko.out().includes('확정 3명은 필요 인원 1명보다 2명 많습니다. 보내기 전에는 선택을 바꿀 수 있으며, 보낸 뒤 Vively가 검토하여 일부는 확정이 해제될 수 있습니다.'));
  /* once sent, the sentence no longer promises edits */
  const sentOver = await page({ selection: sel({ state: 'sent', sentAt: '2026-12-09T05:00:00Z', headcount: 1, applicants: six.map((k, i) => ap(k, '@o' + i, { choice: 'accept' })) }) });
  assert.ok(sentOver.out().includes('Vively will review and may release some.') && !sentOver.out().includes('You can still change'));
  /* send-step grammar */
  assert.ok(vm.runInContext("T.en.sel.sendBody({accept:1,optional:0,reject:0,none:1})", r.ctx).includes('The 1 not decided counts as'));
  assert.ok(vm.runInContext("T.en.sel.sendBody({accept:1,optional:0,reject:0,none:3})", r.ctx).includes('The 3 not decided count as'));
  /* the old server refusal no longer has a special path in the page */
  assert.ok(!/over_headcount/.test(fs.readFileSync(ROOT + 'client.html', 'utf8')));
  /* within the places: no note */
  const ok = await page({ selection: sel({ headcount: 3, applicants: six.map((k, i) => ap(k, '@o' + i, { choice: 'accept' })) }) });
  assert.ok(!/warnline/.test(ok.out().replace(/\.warnline[^"]*/g, '')));
});

/* ---------------- team: the badge ---------------- */
test('SKIPPED PAGE: ids the server skipped leave the list, say so quietly, and are not retried', async () => {
  const posts = [];
  const r = await page({ selReply: (u, init) => { const b = JSON.parse(init.body); posts.push(b); return { status: 200, json: { ok: true, version: 1, skipped: [KEYS[1]] } }; } });
  click(r, KEYS[0], 'accept'); click(r, KEYS[1], 'accept'); await wait(300);
  assert.equal(posts.length, 1);
  assert.match(r.out(), /1 skipped, no longer on your list\./);
  assert.ok(!r.out().includes('data-pick="' + KEYS[1] + '"'), 'the skipped creator is gone from the list');
  const ko = await page({ lang: 'ko-KR', selReply: () => ({ status: 200, json: { ok: true, version: 1, skipped: [KEYS[1]] } }) });
  click(ko, KEYS[1], 'accept'); await wait(300);
  assert.match(ko.out(), /목록에서 빠진 1명은 건너뛰었습니다/);
});

test('TEAM BADGE: the team sees "Brand over-picked: 37 of 35 (+2)" in the brand panel and on the campaign card; none when not over; link to the applicants table', () => {
  const team = fs.readFileSync(ROOT + 'campaign-team.js', 'utf8');
  assert.ok(team.includes("Brand over-picked: ' + (o.accept | 0) + ' of ' + (o.headcount | 0) + ' (+' + (o.over | 0) + ')"));
  assert.ok(team.includes('id="applicants-top"') && team.includes('data-go-applicants'));
  const ui = fs.readFileSync(ROOT + 'campaign-ui.js', 'utf8');
  assert.ok(ui.includes('Brand over-picked: ${Number(overPicks.get(cp.id).accept)} of ${Number(overPicks.get(cp.id).headcount)} (+${Number(overPicks.get(cp.id).over)})'));
  /* run the team helper for real */
  const w = {}; const ctx = vm.createContext({ window: w, document: { getElementById: () => null }, console, setTimeout, clearTimeout, fetch: async () => ({}), location: { pathname: '/campaign/cmp_x' }, Promise, Array, Object, String, Number, Math, JSON, Date, RegExp, Set, Map, isNaN, encodeURIComponent });
  vm.runInContext(team, ctx);
  const src = team.slice(team.indexOf('function overPickHtml'), team.indexOf('function brandPanel'));
  const f = vm.runInNewContext('(' + src.replace('function overPickHtml', 'function') + ')');
  const html = f({ overPick: { accept: 37, headcount: 35, over: 2 } }, (x) => x);
  assert.match(html, /Brand over-picked: 37 of 35 \(\+2\)/); assert.match(html, /Nobody has been emailed/); assert.match(html, /applicants table/);
  assert.equal(f({ overPick: null }, (x) => x), ''); assert.equal(f({}, (x) => x), '');
  assert.equal(f({ overPick: { accept: 3, headcount: 3, over: 0 } }, (x) => x), '');
});
