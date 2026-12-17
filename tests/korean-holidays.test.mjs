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

test('HOLIDAYS: no 임시공휴일 and no election day are in the table; staff additions start empty', () => {
  const all = Object.values(H.YEARS).flatMap((y) => y.days);
  assert.deepEqual(all.filter((d) => d.kind === 'provisional'), []);
  assert.ok(!all.some((d) => d.date === '2028-04-12'), 'election day is not a holiday until announced');
  assert.deepEqual(H.STAFF_ADDED, []);
  all.filter((d) => d.kind === 'substitute').forEach((d) => assert.ok(H.NAMES.concat(H.EXTRA_NAMES).includes(d.replaces), d.date));
});

test('HOLIDAYS: counts: 2027 has 24 days (7 substitutes), 2028 has 18 rows (1 substitute)', () => {
  assert.equal(H.YEARS[2027].days.length, 24);
  assert.equal(H.YEARS[2027].days.filter((d) => d.kind === 'substitute').length, 7);
  assert.equal(H.YEARS[2028].days.length, 18);
  assert.equal(H.YEARS[2028].days.filter((d) => d.kind === 'substitute').length, 1);
});

test('HOLIDAYS: spot checks against the researched list (2026-12-25, 2027-02-09, 2027-05-03, 2027-09-15, 2027-10-11, 2027-12-27, 2028-10-05)', () => {
  const at = (d) => H.on(d).map((r) => r.name + '|' + r.part + '|' + r.kind + (r.replaces ? '>' + r.replaces : ''));
  assert.deepEqual(at('2026-12-25'), ['성탄절|day|statutory']);
  assert.deepEqual(at('2027-02-09'), ['설날|day|substitute>설날']);
  assert.deepEqual(at('2027-05-03'), ['노동절|day|substitute>노동절']);
  assert.deepEqual(at('2027-09-15'), ['추석|day|statutory']);
  assert.deepEqual(at('2027-10-11'), ['한글날|day|substitute>한글날']);
  assert.deepEqual(at('2027-12-27'), ['성탄절|day|substitute>성탄절']);
  assert.deepEqual(at('2028-10-05'), ['개천절|day|substitute>개천절']);
  assert.deepEqual(at('2027-06-06'), ['현충일|day|statutory'], 'Sunday 현충일 has no substitute');
  assert.deepEqual(at('2027-06-07'), []);
  assert.deepEqual(at('2027-02-06').concat(at('2027-02-08')), ['설날|eve|statutory', '설날|next|statutory']);
  const hol = (o) => Object.assign({ all: false, onlyDay: false, provisional: false, picks: [] }, o);
  assert.equal(H.closes(H.on('2027-05-03')[0], hol({ picks: ['어린이날'] })), false, '노동절 closes only on "all"');
  assert.equal(H.closes(H.on('2027-05-03')[0], hol({ all: true })), true);
});

test('HOLIDAYS: 2026 and 2027 are verified; 2028 is provisional so any window touching it warns', () => {
  assert.equal(H.YEARS[2026].verified && H.YEARS[2027].verified && H.YEARS[2026].complete && H.YEARS[2027].complete, true);
  assert.equal(H.YEARS[2028].verified, false); assert.equal(H.YEARS[2028].complete, false);
  assert.equal(H.verifiedThrough(2026), '2027-12-31'); assert.equal(H.coveredThrough(2026), '2027-12-31');
});

/* THE COVERAGE CHECK, date-relative: "today" is injected so the failing case is tested without freezing the clock. */
function coverageGaps(today) {
  const end = V.addMonths(today, 12), missing = [];
  for (let y = +today.slice(0, 4); y <= +end.slice(0, 4); y++) {
    const yr = H.YEARS[y];
    if (!yr) missing.push(y + ': no entry');
    else {
      if (yr.complete !== true) missing.push(y + ': not complete');
      if (yr.verified !== true) missing.push(y + ': not verified against the official 월력요항');
    }
  }
  return missing;
}

test('HOLIDAYS: the table covers 2026-12-18 to 2027-12-31 (the researched window)', () => {
  assert.deepEqual(coverageGaps('2026-12-18'), []);
  assert.deepEqual(coverageGaps('2026-12-31'), []);
  assert.ok(coverageGaps('2027-01-01').length > 0, 'from 2027-01-01 the 12-month window reaches 2028');
});

test('HOLIDAYS: the check fails clearly once the next 12 months leave the last verified year', () => {
  const gaps = coverageGaps('2027-06-01');
  assert.ok(gaps.length >= 2 && gaps.every((g) => g.startsWith('2028')), gaps.join('|'));
  assert.deepEqual(coverageGaps('2029-01-01'), ['2029: no entry', '2030: no entry']);
});

/* Today's real clock: passes while the next 12 months stay inside 2026-2027; from 2027-01-01 it fails ON PURPOSE
   (2028 is provisional) and tells staff to follow the header of server/korean-holidays.js. */
test('HOLIDAYS: holiday table covers the next 12 months (complete and verified)', () => {
  const today = V.kstDay(Date.now());
  assert.deepEqual(coverageGaps(today), [], 'The holiday table must cover ' + today + ' to ' + V.addMonths(today, 12) + '. Open server/korean-holidays.js and follow its header.');
});
