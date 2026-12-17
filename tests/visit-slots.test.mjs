import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NOW, good, open, clone } from './helpers/visit-fixture.mjs';
const require = createRequire(import.meta.url);
const V = require('../server/visit-hours.js');
const S = require('../server/visit-slots.js');

/* Made-up holiday rows for the tests. These are NOT real Korean holidays or dates. */
const ROWS = [
  { date: '2026-12-21', name: '설날', part: 'eve', kind: 'statutory' },
  { date: '2026-12-22', name: '설날', part: 'day', kind: 'statutory' },
  { date: '2026-12-23', name: '설날', part: 'next', kind: 'statutory' },
  { date: '2026-12-24', name: '설날', part: 'day', kind: 'substitute', replaces: '설날' },
  { date: '2026-12-25', name: '성탄절', part: 'day', kind: 'statutory' },
  { date: '2026-12-26', name: '임시공휴일', part: 'day', kind: 'provisional' }
];
const mk = (fn) => { const p = open(); if (fn) fn(p); const r = V.validate(p, NOW); assert.ok(r.ok, JSON.stringify(r.errors)); return r.value; };
const gen = (value, o) => S.generate(value, Object.assign({ from: '2026-12-17', now: NOW, holidayRows: ROWS }, o || {}));
const dates = (r) => r.openDates;
const holi = (h) => (p) => { p.closed = { has: 'yes', rules: [], holidays: Object.assign({ all: false, onlyDay: false, provisional: false, picks: [] }, h), dates: [] }; };
const hours = (g, extra) => (p) => { p.hours.groups.a = g; if (extra) extra(p); };

test('SLOTS: starts every step from start to last; the visit may end after the last start', () => {
  const v = mk(hours({ start: '10:00', last: '12:00', breaks: [] }));
  const r = gen(v, { from: '2026-12-18' });
  assert.deepEqual(r.slots.filter((s) => s.startsWith('2026-12-18')), ['2026-12-18T10:00', '2026-12-18T10:30', '2026-12-18T11:00', '2026-12-18T11:30', '2026-12-18T12:00']);
  const v60 = mk((p) => { p.hours.stepMin = 60; hours({ start: '10:00', last: '12:30', breaks: [] })(p); });
  assert.deepEqual(gen(v60, { from: '2026-12-18' }).slots.filter((s) => s.startsWith('2026-12-18')), ['2026-12-18T10:00', '2026-12-18T11:00', '2026-12-18T12:00']);
});

test('SLOTS: a start whose visit overlaps a break is dropped, and the break time itself is never offered', () => {
  const v = mk(hours({ start: '10:00', last: '18:30', breaks: [{ start: '14:30', end: '16:00' }] }));
  const day = gen(v, { from: '2026-12-18' }).slots.filter((s) => s.startsWith('2026-12-18')).map((s) => s.slice(11));
  assert.ok(day.includes('13:30'), 'a 60-minute visit at 13:30 ends exactly at the break');
  ['14:00', '14:30', '15:00', '15:30'].forEach((t) => assert.ok(!day.includes(t), t + ' overlaps the break'));
  assert.ok(day.includes('16:00'));
  const two = mk(hours({ start: '10:00', last: '20:00', breaks: [{ start: '12:00', end: '13:00' }, { start: '15:00', end: '16:00' }] }));
  const d2 = gen(two, { from: '2026-12-18' }).slots.filter((s) => s.startsWith('2026-12-18')).map((s) => s.slice(11));
  ['11:30', '12:00', '12:30', '14:30', '15:00', '15:30'].forEach((t) => assert.ok(!d2.includes(t), t));
});

test('SLOTS: closed weekdays get nothing (weekly rule)', () => {
  const v = mk((p) => { p.closed = { has: 'yes', rules: [{ freq: 'weekly', nth: null, dow: 6 }], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; });
  const r = gen(v);
  assert.ok(!dates(r).includes('2026-12-20') && !dates(r).includes('2026-12-27'), 'Sundays');
  assert.ok(dates(r).includes('2026-12-19'));
  assert.deepEqual(r.closedDays.filter((c) => c.why === 'rule').map((c) => c.date), ['2026-12-20', '2026-12-27']);
});

test('SLOTS: nth weekday of the month, including the last one', () => {
  const rule = (nth, dow) => ({ freq: 'monthly', nth, dow });
  assert.equal(S.ruleCloses(rule(1, 0), '2027-01-04'), true, 'first Monday');
  assert.equal(S.ruleCloses(rule(1, 0), '2027-01-11'), false);
  assert.equal(S.ruleCloses(rule(3, 0), '2027-01-18'), true);
  assert.equal(S.ruleCloses(rule(5, 0), '2027-01-25'), true, 'last Monday of Jan 2027 is the 25th');
  assert.equal(S.ruleCloses(rule(5, 0), '2027-01-18'), false);
  assert.equal(S.ruleCloses(rule(5, 0), '2027-02-22'), true, 'last Monday of Feb 2027 (28 days)');
  assert.equal(S.ruleCloses(rule(4, 0), '2027-02-22'), true, 'also the fourth');
  assert.equal(S.ruleCloses(rule(5, 2), '2027-02-24'), true);
  assert.equal(S.ruleCloses(rule(2, 6), '2027-01-10'), true, 'second Sunday');
});

test('SLOTS: dated closures: once, every month (days that do not exist are skipped), every year (Feb 29 only in leap years)', () => {
  assert.equal(S.dateCloses({ kind: 'once', date: '2026-12-25' }, '2026-12-25'), true);
  assert.equal(S.dateCloses({ kind: 'once', date: '2026-12-25' }, '2027-12-25'), false);
  assert.equal(S.dateCloses({ kind: 'monthly', date: '2026-05-15' }, '2027-03-15'), true);
  assert.equal(S.dateCloses({ kind: 'monthly', date: '2026-05-31' }, '2027-04-30'), false, 'April has no 31st: the rule does not fire on the 30th');
  assert.equal(S.dateCloses({ kind: 'monthly', date: '2026-05-31' }, '2027-05-31'), true);
  assert.equal(S.dateCloses({ kind: 'yearly', date: '2024-02-29' }, '2028-02-29'), true);
  assert.equal(S.dateCloses({ kind: 'yearly', date: '2024-02-29' }, '2027-02-28'), false);
  assert.equal(S.dateCloses({ kind: 'yearly', date: '2026-12-25' }, '2027-12-25'), true);
  const v = mk((p) => { p.closed = { has: 'yes', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [{ kind: 'once', date: '2026-12-19', label: '' }, { kind: 'monthly', date: '2026-01-22', label: '' }] }; });
  const r = gen(v); assert.ok(!dates(r).includes('2026-12-19') && !dates(r).includes('2026-12-22'));
});

test('SLOTS: holidays: all, a pick, 당일만, substitute, provisional', () => {
  const closed = (r) => r.closedDays.filter((c) => c.why === 'holiday').map((c) => c.date);
  assert.deepEqual(closed(gen(mk(holi({ all: true })))), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'], 'all: every statutory and substitute row, not 임시공휴일');
  assert.deepEqual(closed(gen(mk(holi({ picks: ['설날'] })))), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'], '설날 closes its whole span and its substitute');
  assert.deepEqual(closed(gen(mk(holi({ picks: ['설날'], onlyDay: true })))), ['2026-12-22', '2026-12-24'], '당일만: the day itself (and its substitute), not the days around it');
  assert.deepEqual(closed(gen(mk(holi({ all: true, onlyDay: true })))), ['2026-12-22', '2026-12-24', '2026-12-25']);
  assert.deepEqual(closed(gen(mk(holi({ picks: ['성탄절'] })))), ['2026-12-25']);
  assert.deepEqual(closed(gen(mk(holi({ provisional: true })))), ['2026-12-26']);
  assert.deepEqual(closed(gen(mk(holi({})))), [], 'nothing picked');
  assert.deepEqual(closed(gen(mk((p) => { p.closed = { has: 'no', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; }))), []);
});

test('SLOTS: an owner who says no closed days gets slots on a holiday row day', () => {
  const r = gen(mk());
  assert.ok(dates(r).includes('2026-12-25'));
});

test('SLOTS: 14-day window from the approval day, and nothing outside it', () => {
  const r = gen(mk(hours({ start: '10:00', last: '10:00', breaks: [] })), { from: '2026-12-18' });
  assert.equal(r.from, '2026-12-18');
  assert.equal(r.openDates.length, 14);
  assert.equal(r.openDates[0], '2026-12-18'); assert.equal(r.openDates[13], '2026-12-31');
  assert.ok(r.slots.every((s) => s >= '2026-12-18' && s < '2027-01-01'), 'inside 2026-12-18..2026-12-31');
  assert.equal(r.to, '2026-12-31');
});

test('SLOTS: past times in Korean time are dropped', () => {
  const v = mk(hours({ start: '10:00', last: '14:00', breaks: [] }));
  const r = gen(v, { from: '2026-12-17' }); /* NOW is 11:00 on the 17th in Korea */
  const today = r.slots.filter((s) => s.startsWith('2026-12-17')).map((s) => s.slice(11));
  assert.deepEqual(today, ['11:30', '12:00', '12:30', '13:00', '13:30', '14:00'], '10:00, 10:30 and 11:00 (not later than now) are gone');
  const early = gen(v, { from: '2026-12-16' }); /* a start day in the past */
  assert.ok(!early.slots.some((s) => s < '2026-12-17T11:30'));
});

test('SLOTS: Korea time, not the server zone: 16:00 UTC is already the next day in Korea', () => {
  const late = Date.parse('2026-12-16T16:00:00Z'); /* 2026-12-17 01:00 KST */
  assert.equal(V.kstDay(late), '2026-12-17');
  const v = mk(hours({ start: '00:30', last: '02:00', breaks: [] }));
  const r = gen(v, { from: '2026-12-17', now: late });
  assert.deepEqual(r.slots.filter((s) => s.startsWith('2026-12-17')).map((s) => s.slice(11)), ['01:30', '02:00'], 'only after 01:00 KST');
});

test('SLOTS: the 120 cap stops at a whole day, names the date, counts what was left out', () => {
  const v = mk(hours({ start: '10:00', last: '20:00', breaks: [] }, (p) => { p.visitMin = 30; })); /* 21 starts a day */
  const r = gen(v, { from: '2026-12-18' });
  assert.equal(r.capReached, true);
  assert.equal(r.slots.length, 105, '5 whole days of 21');
  assert.equal(r.stoppedBefore, '2026-12-23');
  assert.equal(r.coveredThrough, '2026-12-22');
  assert.equal(r.droppedCount, 21 * 9, 'the other 9 days of the window');
  assert.ok(r.slots.length <= S.MAX_TIMED);
  assert.ok(!r.slots.some((s) => s >= '2026-12-23'));
  const perDay = {}; r.slots.forEach((s) => { perDay[s.slice(0, 10)] = (perDay[s.slice(0, 10)] || 0) + 1; });
  Object.values(perDay).forEach((n) => assert.equal(n, 21, 'no half days'));
});

test('SLOTS: a window that fits is not cut and reports no drop', () => {
  const r = gen(mk(hours({ start: '10:00', last: '11:00', breaks: [] }, (p) => { p.visitMin = 30; })), { from: '2026-12-18' });
  assert.equal(r.capReached, false); assert.equal(r.droppedCount, 0); assert.equal(r.coveredThrough, '2026-12-31'); assert.equal(r.stoppedBefore, '');
});

test('SLOTS: the cap itself is not raised: 120 and 60 are the website limits', () => {
  assert.equal(S.MAX_TIMED, 120); assert.equal(S.MAX_DATES, 60); assert.equal(S.WINDOW_DAYS, 14);
});

test('SLOTS: slots already booked by creators are kept (even on a closed day) and count toward the cap', () => {
  const v = mk((p) => { p.closed = { has: 'yes', rules: [{ freq: 'weekly', nth: null, dow: 6 }], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; });
  const r = gen(v, { keep: ['2026-12-20T15:00', '2026-12-10T10:00', 'junk'] });
  assert.ok(r.slots.includes('2026-12-20T15:00'), 'a booked Sunday slot stays');
  assert.ok(!r.slots.includes('2026-12-10T10:00'), 'a past booking is not carried');
  assert.equal(r.keptCount, 1);
  const dense = mk(hours({ start: '10:00', last: '20:00', breaks: [] }, (p) => { p.visitMin = 30; }));
  const keep = Array.from({ length: 30 }, (_, i) => '2027-02-' + String(1 + (i % 28)).padStart(2, '0') + 'T1' + (i % 10) + ':00');
  const k = gen(dense, { from: '2026-12-18', keep });
  assert.ok(k.slots.length <= 120);
});

test('SLOTS: per-mode groups (weekday / weekend / each day) are used', () => {
  const wk = mk((p) => { p.hours = { mode: 'wk', stepMin: 30, groups: { wd: { start: '10:00', last: '10:00', breaks: [] }, we: { start: '12:00', last: '12:00', breaks: [] } } }; p.closed = { has: 'no', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; });
  const r = gen(wk, { from: '2026-12-18' });
  assert.ok(r.slots.includes('2026-12-18T10:00') && r.slots.includes('2026-12-19T12:00') && r.slots.includes('2026-12-20T12:00'));
  const day = mk((p) => { p.hours = { mode: 'day', stepMin: 30, groups: {} }; for (let i = 0; i < 7; i++) p.hours.groups['d' + i] = { start: '1' + i + ':00', last: '1' + i + ':00', breaks: [] }; p.hours.groups.d6 = { start: '09:00', last: '09:00', breaks: [] }; });
  const d = gen(day, { from: '2026-12-18' }); /* Friday = d4 */
  assert.ok(d.slots.includes('2026-12-18T14:00') && d.slots.includes('2026-12-20T09:00'));
});

test('SLOTS: nothing is generated for a day with no group (a closed weekly day)', () => {
  const v = mk((p) => { p.closed = { has: 'yes', rules: [{ freq: 'weekly', nth: null, dow: 6 }], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; p.hours = { mode: 'day', stepMin: 30, groups: {} }; for (let i = 0; i < 6; i++) p.hours.groups['d' + i] = { start: '10:00', last: '10:00', breaks: [] }; });
  assert.equal(v.hours.groups.d6, undefined);
  assert.ok(!gen(v).openDates.includes('2026-12-20'));
});

test('SLOTS: with the real table, a window past the table says so', () => {
  const v = mk((p) => { p.closed = { has: 'yes', rules: [], holidays: { all: true, onlyDay: false, provisional: false, picks: [] }, dates: [] }; });
  const r = S.generate(v, { from: '2027-12-25', now: Date.parse('2027-12-24T02:00:00Z') });
  assert.ok(r.warnings.some((w) => /holiday table is complete only through 2027-12-31/.test(w)), r.warnings.join('|'));
  assert.equal(r.holidayTableEnd, '2027-12-31');
  assert.equal(r.holidayUnverified, true, 'F2: a window touching 2028 is marked');
  assert.ok(r.warnings.some((w) => /UNVERIFIED HOLIDAY DATA for 2028 \(not checked against KASI/.test(w) && !/2027 \(/.test(w)), r.warnings.join('|'));
  assert.equal(r.holidayVerifiedThrough, '2027-12-31');
  assert.ok(!r.openDates.includes('2027-12-25') && !r.openDates.includes('2027-12-27'), '성탄절 and its substitute are closed from the real table');
  const inside = S.generate(v, { from: '2026-12-18', now: NOW });
  assert.equal(inside.holidayUnverified, undefined, 'a window inside verified years is not marked');
  assert.deepEqual(inside.warnings, []);
  assert.ok(!inside.openDates.includes('2026-12-25'), '성탄절 2026-12-25 is closed');
  const none = S.generate(mk(), { from: '2026-12-25', now: NOW });
  assert.deepEqual(none.warnings, [], 'no holiday choice, no warning');
});

test('SLOTS: the capacity is reported as not enforced', () => {
  assert.match(gen(mk()).capacityNote, /not enforced/);
});

test('SLOTS: output is sorted, unique and in the format the website editor accepts', () => {
  const r = gen(mk(hours({ start: '10:00', last: '12:00', breaks: [] })));
  assert.deepEqual(r.slots, [...new Set(r.slots)].sort());
  assert.ok(r.slots.every((s) => /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(s)));
});

test('SLOTS: F2: a window inside a fully verified year is not marked; one that leaves it is', () => {
  const H = require('../server/korean-holidays.js');
  assert.equal(H.verifiedThrough(2030, { 2030: { complete: true, verified: true }, 2031: { complete: true, verified: false } }), '2030-12-31');
  assert.equal(H.verifiedThrough(2030, { 2030: { complete: false, verified: true } }), '');
  const v = mk((p) => { p.closed = { has: 'yes', rules: [], holidays: { all: true, onlyDay: false, provisional: false, picks: [] }, dates: [] }; });
  const none = S.generate(mk(), { from: '2026-12-25', now: NOW });
  assert.equal(none.holidayUnverified, undefined, 'no holiday choice, nothing to be wrong');
  assert.equal(S.generate(v, { from: '2026-12-18', now: NOW }).holidayUnverified, undefined, 'inside 2026-2027: verified');
  assert.equal(S.generate(v, { from: '2027-12-25', now: Date.parse('2027-12-24T02:00:00Z') }).holidayUnverified, true, 'reaches 2028: provisional');
});
