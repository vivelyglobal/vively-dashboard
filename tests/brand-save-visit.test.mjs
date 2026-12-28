import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { harness, sentList, setSlot, SLOT1, SLOT2, json } from './helpers/selection-harness.mjs';
import { runPage } from './helpers/client-page.mjs';

/* Brand "Save visit" (Scheduler tab, Visit agenda).
   Bug (founder screenshot, 2026-12-28): pressing Save visit on an unchanged time that is less than 24 hours away answered
   "Reload and try again." because the server applied the 24-hour window to a save that changes nothing, and the page hid the reason.
   Server half: fake Mongo, no network. Page half: the page script against a stub DOM (what it writes, not how it looks).
   Every handle, key and time is made up. The harness clock starts 2026-12-09T02:00Z; SLOT1 is 2027-01-05T13:30 Korea time (04:30Z). */

const T0 = Date.parse('2026-12-09T02:00:00Z');
const atMs = (iso) => Date.parse(iso) - T0;
const FIVE_HOURS_BEFORE = '2027-01-04T23:30:00Z';   /* 5 h before SLOT1 */
const save = async (s, slot, version) => s.h.put(s.token, '/schedule', { version: version === undefined ? (await s.brandGet()).version : version, key: s.a, slot });
async function ready(h) {
  const s = await sentList(h);
  s.h = h;
  return s;
}
/* the team sets SLOT1, the brand accepts it (the founder's row: "Set by the Vively team . Accepted") */
async function accepted(h) {
  const s = await ready(h);
  assert.equal((await setSlot(h, s.handle, SLOT1, 'x')).status, 200);
  const a = await h.put(s.token, '/slot-answer', { key: s.a, version: (await s.brandGet()).version, decision: 'accept', seen: SLOT1 });
  assert.equal(a.status, 200, a.text);
  return s;
}

/* ---------------- server ---------------- */
test('UNCHANGED near time: an accepted visit 5 hours away saves again; nothing about it changes', async () => {
  const h = await harness();
  try {
    const s = await accepted(h);
    h.clock(atMs(FIVE_HOURS_BEFORE));
    const metaBefore = structuredClone(s.sel().scheduleMeta[s.a]);
    const r = await save(s, SLOT1);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true); assert.equal(r.json.state, 'sent');
    assert.equal(s.sel().schedule[s.a], SLOT1, 'the time is the same');
    assert.deepEqual(s.sel().scheduleMeta[s.a], metaBefore, 'accepted state, who set it and when it was answered all stand');
    const g = (await s.brandGet()).applicants.find((x) => x.key === s.a);
    assert.deepEqual([g.slot, g.slotBy, g.slotState], [SLOT1, 'staff', 'brand_accepted']);
    /* the save is audited like any other */
    const ev = [...h.m.cols.selection_events.docs.values()].filter((e) => e.action === 'schedule');
    assert.equal(ev.length, 1); assert.deepEqual([ev[0].from, ev[0].slot, ev[0].fromState, ev[0].toState], [SLOT1, SLOT1, 'brand_accepted', 'brand_accepted']);
  } finally { h.close(); }
});

test('UNCHANGED near time, still waiting for an answer: saving the very time the team set is still an acceptance', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    await setSlot(h, s.handle, SLOT1, 'x');
    h.clock(atMs(FIVE_HOURS_BEFORE));
    assert.equal((await save(s, SLOT1)).status, 200);
    assert.equal(s.sel().scheduleMeta[s.a].state, 'brand_accepted');
    assert.equal(s.sel().scheduleMeta[s.a].by, 'staff', 'the team stays the source');
    assert.equal(s.sel().schedule[s.a], SLOT1);
  } finally { h.close(); }
});

test('UNCHANGED near time, a time the brand set itself or a confirmed request: saves, stays the brand\'s own, no wrong state', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    assert.equal((await save(s, SLOT2)).status, 200);   /* far ahead: a new time */
    assert.deepEqual([s.sel().scheduleMeta[s.a].by, s.sel().scheduleMeta[s.a].state], ['brand', undefined]);
    h.clock(atMs('2027-01-05T23:00:00Z'));               /* SLOT2 is 2027-01-06T10:00 KST = 01:00Z on the 6th: 2 h away */
    const r = await save(s, SLOT2);
    assert.equal(r.status, 200, r.text);
    assert.equal(s.sel().schedule[s.a], SLOT2);
    assert.equal(s.sel().scheduleMeta[s.a].by, 'brand');
    assert.notEqual(s.sel().scheduleMeta[s.a].state, 'brand_accepted');
  } finally { h.close(); }
});

test('A DIFFERENT time under 24 hours (or over a year) is still refused, with a code the page maps to a message; the stored time does not move', async () => {
  const h = await harness();
  try {
    const s = await accepted(h);
    h.clock(atMs(FIVE_HOURS_BEFORE));
    const metaBefore = structuredClone(s.sel().scheduleMeta[s.a]);
    /* the clock is 2027-01-04T23:30Z = 2027-01-05T08:30 KST */
    const soon = await save(s, '2027-01-05T15:00');
    assert.equal(soon.status, 400); assert.equal(soon.json.error, 'Choose a time at least one day ahead and within a year.'); assert.equal(soon.json.code, 'too_soon');
    const sameDayEarlier = await save(s, '2027-01-05T09:00');
    assert.equal(sameDayEarlier.json.code, 'too_soon');
    const far = await save(s, '2029-01-05T15:00');
    assert.equal(far.status, 400); assert.equal(far.json.code, 'too_far');
    assert.equal(s.sel().schedule[s.a], SLOT1); assert.deepEqual(s.sel().scheduleMeta[s.a], metaBefore);
    /* a time past the 24 hour line is fine */
    assert.equal((await save(s, '2027-01-07T10:00')).status, 200);
    assert.equal(s.sel().schedule[s.a], '2027-01-07T10:00');
  } finally { h.close(); }
});

test('ABUSE: the unchanged rule opens no way to set a near time; a creator with no time, a staff time under 24 h and a repeated save all stay closed', async () => {
  const h = await harness();
  try {
    const s = await ready(h);
    h.clock(atMs('2027-01-04T20:00:00Z'));
    /* nothing stored yet: any time under 24 h is a new time */
    const first = await save(s, '2027-01-05T10:00');
    assert.equal(first.status, 400); assert.equal(first.json.code, 'too_soon');
    assert.equal(s.sel().schedule && s.sel().schedule[s.a], undefined);
    /* the team sets a near time (staff route is untouched); the brand may keep it but not move it to another near time */
    assert.equal((await setSlot(h, s.handle, '2027-01-05T13:30', 'x')).status, 200);
    const other = await save(s, '2027-01-05T14:30');
    assert.equal(other.status, 400); assert.equal(other.json.code, 'too_soon');
    assert.equal(s.sel().schedule[s.a], '2027-01-05T13:30');
    assert.equal((await save(s, '2027-01-05T13:30')).status, 200, 'keeping the stored time is allowed');
    assert.equal(s.sel().schedule[s.a], '2027-01-05T13:30');
    /* a different creator's key with no time still cannot take the stored time of another */
    const bOther = await h.put(s.token, '/schedule', { version: (await s.brandGet()).version, key: s.b, slot: '2027-01-05T13:30' });
    assert.equal(bOther.status, 400, 'not an accepted creator');
  } finally { h.close(); }
});

test('PASSED visit: the same time and a different time are both refused with the "passed" code; nothing is written', async () => {
  const h = await harness();
  try {
    const s = await accepted(h);
    h.clock(atMs('2027-01-05T06:00:00Z'));   /* 15:00 KST, after the 13:30 visit */
    const metaBefore = structuredClone(s.sel().scheduleMeta[s.a]);
    for (const slot of [SLOT1, SLOT2]) {
      const r = await save(s, slot);
      assert.equal(r.status, 400, slot);
      assert.equal(r.json.error, 'This visit time has already passed, so it can no longer be changed.'); assert.equal(r.json.code, 'passed');
    }
    assert.equal(s.sel().schedule[s.a], SLOT1); assert.deepEqual(s.sel().scheduleMeta[s.a], metaBefore);
  } finally { h.close(); }
});

test('VERSION CONFLICT and LOCKED list: 409 and 423, with the latest version, nothing written', async () => {
  const h = await harness();
  try {
    const s = await accepted(h);
    h.clock(atMs(FIVE_HOURS_BEFORE));
    const stale = await save(s, SLOT1, 0);
    assert.equal(stale.status, 409); assert.equal(stale.json.version, (await s.brandGet()).version); assert.equal(stale.json.code, undefined);
    assert.equal((await h.st('/api/campaign-dash/' + 'cmp_sel' + '/selection/reopen', { method: 'POST', body: {} })).status, 200);
    const locked = await save(s, SLOT1);
    assert.equal(locked.status, 423);
  } finally { h.close(); }
});

/* ---------------- page ---------------- */
const TOKEN = 'abcdefgh12345678', T1 = 'tabAAAA1', KEY = 'AAAAAAAAAAAAAAAA';
const sample = (over) => Object.assign({ ok: true, version: 3, state: 'sent', headcount: 1, builtAt: '2026-12-09T01:00:00Z', sentAt: '2026-12-09T01:30:00Z', changeRequestedAt: null,
  counts: { accept: 1, optional: 0, reject: 0, none: 0 },
  applicants: [{ key: KEY, handle: '@creator_a', igUrl: 'https://www.instagram.com/creator_a/', followers: 1200, preferredDate: '2026-12-12', preferredTime: '', contentTypes: ['Reel'], secondaryUsage: true, otherSns: [], choice: 'accept',
    slot: '2026-12-28T17:30', slotBy: 'staff', slotState: 'brand_accepted', slotAnsweredAt: '2026-12-28T02:08:00.000Z' }] }, over || {});
const open1 = () => ({ ok: true, updatedAt: '2026-12-09T01:00:00Z', campaign: { name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '진행 중' }, headcount: 1, type: 'offline' },
  counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], tab: T1, tabs: [{ tab: T1, name: 'Cafe Alpha', open: true }] });
const page = (o) => runPage(Object.assign({ path: '/c/' + TOKEN, payload: open1(), selection: sample() }, o || {}));
const run = (r, code) => vm.runInContext(code, r.ctx);
/* a stub for one Save visit row: the input holds the time, the output is where the page writes its message */
const row = (value) => {
  const out = { textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const input = { value, reportValidity: () => true };
  return { out, form: { dataset: { visit: KEY }, querySelector: (q) => (q === 'input' ? input : q === 'output' ? out : null) } };
};
const press = async (r, reply, value) => {
  const x = row(value || '2026-12-28T17:30');
  r.ctx.__form = x.form; r.ctx.__reply = reply;
  await run(r, 'saveBrandVisit(__form)');
  return x;
};
const asReply = (reply) => (url, init) => (/\/schedule(\?|$)/.test(url) && init && init.method === 'POST' ? (typeof reply === 'function' ? reply(url, init) : reply) : null);

const EN = {
  too_soon: 'This time is less than 24 hours away. Choose a time at least 24 hours from now.',
  too_far: 'This time is more than a year away. Choose a time within the next year.',
  passed: 'This visit time has already passed, so it can no longer be changed.',
  conflict: 'The list was changed in another window. The latest version has been reloaded. Check it and save again if needed.',
  locked: 'This list is locked, so visit times cannot be changed. Ask Vively to reopen it if you need a change.',
  busy: 'Too many saves in a minute. Please wait a minute and try again.',
  offline: 'Could not reach the server. Check your connection and try again.',
  link: 'This link is not valid or has been turned off. Please contact Vively.',
  generic: 'Could not save this visit time. Please try again.'
};
const KO = {
  too_soon: '선택하신 시간이 지금부터 24시간 이내입니다. 24시간 이후의 시간을 선택해 주세요.',
  too_far: '선택하신 시간이 지금부터 1년을 넘었습니다. 지금부터 1년 이내의 시간을 선택해 주세요.',
  passed: '이미 지난 방문 시간은 변경할 수 없습니다.',
  conflict: '다른 창에서 목록이 바뀌어 최신 내용을 새로 불러왔습니다. 확인하신 뒤 필요하면 다시 저장해 주세요.',
  locked: '목록이 잠겨 있어 방문 시간을 변경할 수 없습니다. 변경이 필요하면 Vively에 다시 열어 달라고 요청해 주세요.',
  busy: '저장 요청이 너무 많습니다. 1분 정도 기다린 뒤 다시 시도해 주세요.',
  offline: '서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.',
  link: '이 링크는 올바르지 않거나 사용이 중지되었습니다. Vively에 문의해 주세요.',
  generic: '방문 시간을 저장하지 못했습니다. 다시 시도해 주세요.'
};
const CASES = [
  ['too_soon', { status: 400, json: { error: 'x', code: 'too_soon' } }],
  ['too_far', { status: 400, json: { error: 'x', code: 'too_far' } }],
  ['passed', { status: 400, json: { error: 'x', code: 'passed' } }],
  ['conflict', { status: 409, json: { error: 'x', version: 4, state: 'sent' } }],
  ['locked', { status: 423, json: { error: 'x', state: 'open', version: 4 } }],
  ['busy', { status: 429, json: { error: 'x' } }],
  ['link', { status: 404, json: { error: 'x' } }],
  ['generic', { status: 400, json: { error: 'Choose an accepted creator.' } }],
  ['generic', { status: 400, json: { error: 'That request was not understood.' } }],
  ['generic', { status: 502, json: { error: 'Could not reach the database.' } }],
  ['generic', { status: 200, json: {} }]
];

for (const [lang, TABLE, nav] of [['en', EN, 'en-US'], ['ko', KO, 'ko-KR']]) {
  test('PAGE (' + lang + '): every failed save says its own reason, not "Reload and try again."', async () => {
    for (const [name, reply] of CASES) {
      const r = await page({ lang: nav, route: asReply(reply) });
      assert.equal(run(r, 'lang'), lang);
      const x = await press(r, reply);
      if (name === 'conflict' || name === 'locked') {
        /* these reload the list, then redraw the row with the message beside it */
        const html = run(r, 'brandScheduleForm()');
        assert.ok(html.includes(TABLE[name]), name + ' shown after the reload: ' + html.slice(0, 80));
        assert.ok(html.includes('role="alert"'));
      } else {
        assert.equal(x.out.textContent, TABLE[name], name + ' ' + JSON.stringify(reply));
        assert.equal(x.out.attrs.role, 'alert');
      }
      assert.ok(!/Reload and try again|새로고침한 뒤/.test(JSON.stringify(x.out) + run(r, 'brandScheduleForm()')), 'the old catch-all is gone');
    }
  });
  test('PAGE (' + lang + '): a lost connection says so', async () => {
    const r = await page({ lang: nav, route: (url, init) => { if (/\/schedule(\?|$)/.test(url)) throw new Error('offline'); return null; } });
    const x = await press(r, null);
    assert.equal(x.out.textContent, TABLE.offline);
  });
}

test('PAGE: a good save shows no error and keeps the state; the same-time save of a near visit is sent as it is', async () => {
  const r = await page({ route: asReply({ status: 200, json: { ok: true, version: 4, state: 'sent' } }) });
  const x = await press(r, null);
  assert.equal(x.out.textContent, '');
  const post = r.fetches.filter((f) => /\/schedule(\?|$)/.test(f.url));
  assert.equal(post.length, 1);
  assert.deepEqual(JSON.parse(post[0].init.body), { version: 3, key: KEY, slot: '2026-12-28T17:30' });
  assert.equal(run(r, 'SEL.applicants[0].slotState'), 'brand_accepted', 'an unchanged accepted time keeps its state on the page');
  assert.equal(run(r, 'SEL.version'), 4);
});

test('PAGE: server text is never drawn (the message comes from the status and code), and the message is escaped where it is redrawn', async () => {
  const evil = '<img src=x onerror=alert(1)><script>boom()</script>';
  const r = await page({ route: asReply({ status: 400, json: { error: evil, code: 'too_soon' } }) });
  const x = await press(r, null);
  assert.equal(x.out.textContent, EN.too_soon);
  assert.ok(!x.out.textContent.includes('<'));
  /* the redraw path: even a message with markup in the map is escaped by the row template */
  run(r, 'visitOut = {}; visitOut[' + JSON.stringify(KEY) + '] = ' + JSON.stringify(evil));
  const html = run(r, 'brandScheduleForm()');
  assert.ok(!html.includes('<img src=x') && !html.includes('<script>boom'), html.slice(0, 200));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('PAGE: the message table has the same cases in English and Korean, and Korean is not the English text', () => {
  assert.deepEqual(Object.keys(EN), Object.keys(KO));
  for (const k of Object.keys(EN)) assert.notEqual(EN[k], KO[k]);
  assert.ok(json(KO).includes('24시간'));
});
