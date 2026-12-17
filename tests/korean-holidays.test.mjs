import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../server/korean-holidays.js');
const V = require('../server/visit-hours.js');

test('HOLIDAYS: the table has no structural mistakes (dates, names, parts, duplicates)', () => {
  assert.deepEqual(H.problems(H.YEARS, H.STAFF_ADDED), []);
});

test('HOLIDAYS: the checker catches mistakes', () => {
  const bad = { 2027: { complete: true, days: [
    { date: '2027-02-30', name: '설날', part: 'day', kind: 'statutory' },
    { date: '2027-03-01', name: '삼일절', part: 'eve', kind: 'statutory' },
    { date: '2027-05-05', name: 'Children', part: 'day', kind: 'statutory' },
    { date: '2027-05-05', name: '어린이날', part: 'day', kind: 'statutory' },
    { date: '2027-05-05', name: '어린이날', part: 'day', kind: 'statutory' },
    { date: '2027-05-06', name: '어린이날', part: 'day', kind: 'substitute' },
    { date: '2028-01-01', name: '새해 첫날', part: 'day', kind: 'statutory' }
  ] } };
  assert.ok(H.problems(bad, []).length >= 6);
});

test('HOLIDAYS: rules (closes) for 설날/추석 spans and substitutes', () => {
  const eve = { date: 'x', name: '추석', part: 'eve', kind: 'statutory' }, day = { date: 'x', name: '추석', part: 'day', kind: 'statutory' };
  const sub = { date: 'x', name: '추석', part: 'day', kind: 'substitute', replaces: '추석' };
  const hol = (o) => Object.assign({ all: false, onlyDay: false, provisional: false, picks: [] }, o);
  assert.equal(H.closes(eve, hol({ picks: ['추석'] })), true);
  assert.equal(H.closes(eve, hol({ picks: ['추석'], onlyDay: true })), false);
  assert.equal(H.closes(day, hol({ picks: ['추석'], onlyDay: true })), true);
  assert.equal(H.closes(sub, hol({ picks: ['추석'], onlyDay: true })), true);
  assert.equal(H.closes(sub, hol({ picks: ['설날'] })), false);
  assert.equal(H.closes({ name: '임시공휴일', part: 'day', kind: 'provisional' }, hol({ all: true })), false, 'provisional only by its own switch');
  assert.equal(H.closes({ name: '임시공휴일', part: 'day', kind: 'provisional' }, hol({ provisional: true })), true);
});

test('HOLIDAYS: 대체공휴일 and 임시공휴일 are only ever staff-added; none are derived', () => {
  const derived = Object.values(H.YEARS).flatMap((y) => y.days).filter((d) => d.kind !== 'statutory');
  assert.deepEqual(derived, [], 'the yearly table holds statutory rows only');
});

test('HOLIDAYS: the statutory fixed-date rows are the eight solar holidays', () => {
  assert.equal(H.FIXED_SOLAR.length, 8);
  assert.deepEqual(H.YEARS[2027].days.map((d) => d.date.slice(5)), ['01-01', '03-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25']);
});

/* THE COVERAGE TEST. It is MEANT to fail until a person has filled in and checked 설날, 부처님오신날
   and 추석 (and the rest) from the official KASI calendar for every year in the next 12 months,
   and set complete: true and verified: true for that year. See the header of server/korean-holidays.js. */
test('HOLIDAYS: holiday table covers the next 12 months (complete and verified against KASI)', () => {
  const today = V.kstDay(Date.now()), end = V.addMonths(today, 12);
  const missing = [];
  for (let y = +today.slice(0, 4); y <= +end.slice(0, 4); y++) {
    const yr = H.YEARS[y];
    if (!yr) missing.push(y + ': no entry');
    else {
      if (yr.complete !== true) missing.push(y + ': not complete (설날, 부처님오신날 and 추석 are TODO)');
      if (yr.verified !== true) missing.push(y + ': not verified against KASI 월력요항');
    }
  }
  assert.deepEqual(missing, [], 'The holiday table must cover ' + today + ' to ' + end + '. Open server/korean-holidays.js and follow its header.');
});
