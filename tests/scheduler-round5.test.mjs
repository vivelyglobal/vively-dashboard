import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { pageScript } from './helpers/client-page.mjs';

/* Scheduler round 5 (PR 46): page order like the prototype, one status label, one answer path per visit,
   short summary lines, axis labels on the visit-hours bar, readable header date, an even start-time calendar.
   These tests read what the page code writes; how it looks is in the round8 screenshots. */
const src = pageScript();
const html = fs.readFileSync(new URL('../client.html', import.meta.url), 'utf8');
const between = (a, b, from = 0) => { const i = src.indexOf(a, from), j = src.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, a + ' .. ' + b); return src.slice(i, j); };

test('ORDER: settings and calendar first, then the answers, like the prototype Scheduler tab', () => {
  const body = between('const scheduler = (t) =>', 'const VIEWS');
  const form = body.indexOf('sch-form'), side = body.indexOf('sch-side'), ans = body.indexOf('sch-ans');
  assert.ok(form > 0 && side > form && ans > side, 'form, then calendar column, then answers');
});

test('SUMMARY: the gap between visits is its own row, no long comma line', () => {
  const body = between('function lockedHtml', '/* ---- draft in this browser');
  assert.ok(!/', ' \+ \(isN\(S\.gap\)/.test(body), 'no mode + gap joined with a comma');
  assert.ok(body.includes("row('방문 사이 여유 시간'"), 'gap row');
  assert.ok(body.includes("row('방문 시작 간격'"), 'old proposals keep their interval row');
});

test('BREAK BAR: every bar carries 06:00, 12:00, 18:00 and 24:00 labels, filled or empty', () => {
  const body = between('  const AXIS = ', '  /* one group = start');
  const f = vm.runInNewContext('(function(validG,isN){ ' + body + '; return railG; })')(
    (g) => g.start !== '' && g.last !== '' && g.last >= g.start, (v) => typeof v === 'number');
  for (const g of [{ start: 600, last: 960, breaks: [{ s: 720, e: 780 }] }, { start: '', last: '', breaks: [] }]) {
    const h = f(g);
    for (const t of ['06:00', '12:00', '18:00', '24:00']) assert.ok(h.includes('>' + t + '<'), t);
    assert.ok(h.includes('aria-hidden="true"'));
  }
});

test('HEADER DATE: day and month with hours and minutes, no seconds, no numeric day-first date', () => {
  const body = between('const updatedWords', 'function render() {\n  const restore');
  const f = vm.runInNewContext('(function(locale, TODAY){ ' + body + '; return updatedWords; })')(() => 'en-GB', '2026-12-27');
  assert.equal(f(new Date('2026-12-27T05:53:47Z')), '27 Dec, 14:53');
  const k = vm.runInNewContext('(function(locale, TODAY){ ' + body + '; return updatedWords; })')(() => 'ko-KR', '2026-12-27');
  assert.match(k(new Date('2026-12-27T05:53:47Z')), /^12월 27일 14:53$/);
  assert.match(f(new Date('2025-03-02T05:53:47Z')), /2025/, 'another year says the year');
});

test('SUBTITLE: the brand Scheduler states what the page does, in both languages; the team door keeps the zone', () => {
  assert.equal((src.match(/schedSub:/g) || []).length, 2, 'en and ko');
  assert.match(src, /schedSub: 'Set when creators can visit/);
  assert.match(src, /schedSub: '[^']*[\uAC00-\uD7A3][^']*'/);
  const body = between('function pageHead', 'const ids = ()');
  assert.ok(body.includes('t.schedSub') && body.includes('t.agendaZone'));
});

test('ONE WAITING LABEL: the settings card has no status chip while it waits; the list card names it once', () => {
  const body = between('function render() {\n    const pl', '    let h = \'<div class="h1row">');
  assert.ok(!/staffchanged: \['wait'/.test(body), 'no chip for the staff-changed state');
  assert.ok(!/waiting: 'Changed by Vively: waiting for your answer/.test(src));
  assert.match(src, /waiting: 'Times changed by Vively/);
});

const slotCtx = (lang) => {
  const ctx = vm.createContext({ Date, Number, String, Object, RegExp, Math, Intl, Promise });
  vm.runInContext("let lang = '" + lang + "'; const TODAY = '2026-12-27'; const esc = (s) => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/\"/g,'&quot;');\n" +
    between('const SLOT_WORD', 'function answerSlot') + '\n' + between('const CH_WORD', 'async function answerChange') + '\nthis.api = { answerRow, changeBlock, stampWords, slotWords };', ctx);
  return ctx.api;
};
const FULL = { slot: '2027-01-07T15:00', slotBy: 'staff', slotState: 'awaiting_brand' };

test('ONE ANSWER PATH PER VISIT: while a change request is open the row has no Accept or Request change', () => {
  const a = slotCtx('en');
  const plain = a.answerRow('k1', '@a', FULL);
  assert.ok(plain.includes('data-answer="accept"') && plain.includes('data-answer="ask"'));
  const open = a.answerRow('k1', '@a', Object.assign({ change: { id: '0123456789abcdef', status: 'requested', source: 'creator', proposed: '2027-01-08T16:00' } }, FULL));
  assert.ok(!open.includes('data-answer="accept"') && !open.includes('data-answer="ask"'), 'row buttons hidden');
  const blk = a.changeBlock('k1', Object.assign({ change: { id: '0123456789abcdef', status: 'requested', source: 'creator', proposed: '2027-01-08T16:00' } }, FULL));
  assert.ok(blk.includes('data-change-act="accept"'), 'the block keeps its own answers');
});

test('ANSWER TIME IN WORDS: the accepted stamp reads like the waiting rows, no raw month-day, no zone', () => {
  const a = slotCtx('en');
  assert.equal(a.stampWords('2026-12-22T03:00:00.000Z'), 'Tue, Dec 22, 12:00');
  assert.match(slotCtx('ko').stampWords('2026-12-22T03:00:00.000Z'), /12월 22일.*12:00/);
  assert.equal(a.stampWords('nope'), '');
});

test('PROPOSE ANOTHER TIME: the label sits above the field', () => {
  const a = slotCtx('en');
  const blk = a.changeBlock('k1', Object.assign({ change: { id: '0123456789abcdef', status: 'requested', source: 'creator', proposed: '2027-01-08T16:00' } }, FULL));
  assert.match(blk, /<label class="fld"><span>Propose another time/);
});

test('START-TIME CALENDAR: fixed row height, no dot beside the count, readable arrows, 40px arrow hit', () => {
  assert.match(html, /\.mcal td\{[^}]*height:52px/);
  assert.match(html, /\.mcal \.mc-d\{[^}]*height:52px/);
  assert.ok(!/\.mcal button\.mc-d::after/.test(html), 'the count already says it; no second marker');
  assert.match(html, /\.mcal \.mc-h \.ib\{[^}]*width:40px;height:40px[^}]*color:var\(--text\)/);
});

test('GRID: the answer rows sit on the 4px grid and phones get 16px gaps', () => {
  assert.ok(!/\.ans-card \.row\[data-visit\][^{]*\{[^}]*(gap|padding):[^;}]*[^0-9](14|6)px/.test(html), "no 14px or 6px gap or padding in the answer rows");
  const m = /@media \(max-width:639px\)\{\/\* scheduler gaps \*\/([^@]*?)\n\}/.exec(html);
  assert.ok(m, 'a phone block for the scheduler gaps');
  assert.ok(!/12px/.test(m[1]) && m[1].includes('16px'), 'sixteen, not twelve');
});

test('COPY: no em dash in the new strings', () => {
  const block = between('const SLOT_WORD', 'function answerSlot');
  assert.ok(!block.includes('\u2014') && !block.includes('\u2013'));
});
