import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { pageScript } from './helpers/client-page.mjs';

/* Scheduler round 6 (PR 46): no sideways scroll at 390, one waiting status on the staff view, short seg labels,
   same shape for weekday and weekend rows, even calendar numbers, one spelling of Korea time, short card title,
   plain "Vively" in Korean on the Scheduler screen. Layout itself is checked in a browser (round9 overflow-check). */
const src = pageScript();
const html = fs.readFileSync(new URL('../client.html', import.meta.url), 'utf8');
const team = fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8');
const phone = () => { const m = /@media \(max-width:639px\)\{\/\* scheduler gaps \*\/([^@]*?)\n\}/.exec(html); assert.ok(m, 'phone block'); return m[1]; };

test('PHONE: the two settings buttons stack full width instead of running past the card edge', () => {
  assert.match(phone(), /\.vh \.acts2\{[^}]*flex-direction:column/);
  assert.match(phone(), /\.vh \.acts2 \.btn\{[^}]*width:100%/);
});

test('SEG LABELS: weekday/weekend label is short, balanced, and the three choices stack on a phone', () => {
  assert.ok(!src.includes("'Weekdays and weekends differ'"), 'old long label gone');
  assert.match(src, /\['평일·주말 달라요', 'Weekday and weekend differ'\]/);
  assert.match(html, /\.vh \.sg span\{[^}]*text-wrap:balance/);
  assert.match(phone(), /\.vh \.segs:not\(\.two\)\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
});

test('SUMMARY ROWS: weekday and weekend rows share one grid shape, stacked on a phone', () => {
  assert.match(html, /\.vh \.sdays \.row\{[^}]*display:grid;[^}]*grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,150px\),1fr\)\)/);
  assert.match(phone(), /\.vh \.sdays \.row\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
});

test('START-TIME CALENDAR: the day number sits on one top line, the count goes below it', () => {
  assert.match(html, /\.mcal \.mc-d\{[^}]*justify-content:flex-start;[^}]*padding:8px 0 0/);
  assert.ok(!/\.mcal \.mc-d\{[^}]*justify-content:center/.test(html), 'no vertical centring that moves counted days up');
  assert.match(html, /\.mcal \.mc-d b\{[^}]*line-height:20px/);
});

test('STAFF VIEW: the waiting status is said once (header line), no second chip', () => {
  assert.ok(!/data-vt-sync="staff-changed"/.test(team), 'chip removed');
  assert.ok(!/Staff changed, waiting for brand/.test(team));
  assert.match(team, /staff_changed: 'Changed by Vively: waiting for the brand/);
});

test('KOREA TIME: one spelling, 한국 시간(KST), no space, everywhere', () => {
  assert.ok(!/한국 시간 \(KST\)/.test(html));
  assert.match(html, /agendaZone: '한국 시간\(KST\)'/);
});

const slotWord = () => { const i = src.indexOf('const SLOT_WORD'), j = src.indexOf('let slotAsk', i); return vm.runInNewContext(src.slice(i, j) + '; SLOT_WORD'); };

test('CARD TITLE: the title is a short label with no period; the sentence moves to the sub line (en and ko)', () => {
  const w = slotWord();
  for (const l of ['en', 'ko']) {
    assert.ok(w[l].reqTitle && w[l].reqSub, l + ' keys');
    assert.ok(!/[.。]/.test(w[l].reqTitle), l + ' title has no period');
    assert.ok(w[l].reqTitle.length <= 20, l + ' title is short');
  }
  assert.equal(w.en.reqTitle, 'Change requested');
  assert.equal(w.en.reqSub, 'Waiting for Vively');
  assert.equal(w.ko.reqTitle, '변경 요청 중');
  assert.match(src, /nWait \? w\.waiting \+ ' · ' \+ nWait : w\.reqTitle, nWait \? w\.waitSub : w\.reqSub/);
});

test('KOREAN NAME: the Scheduler screen says Vively, not Vively 팀', () => {
  const w = slotWord();
  for (const v of Object.values(w.ko)) assert.ok(!/Vively 팀/.test(v), v);
  const i = src.indexOf('const SLOT_WORD'), j = src.indexOf('async function answerChange');
  assert.ok(!/Vively 팀/.test(src.slice(i, j)), 'answer cards and change block');
  for (const needle of ['오프라인 방문 없이 진행하는', '이 캠페인은 Vively']) {
    const k = src.indexOf(needle); assert.ok(k > 0, needle);
    assert.ok(!/Vively 팀/.test(src.slice(k, k + 120)), needle);
  }
});
