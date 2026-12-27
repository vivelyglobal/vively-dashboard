import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NOW, good, open, clone } from './helpers/visit-fixture.mjs';
const require = createRequire(import.meta.url);
const V = require('../server/visit-hours.js');
const check = (p) => V.validate(p, NOW);
const bad = (p, why) => { const r = check(p); assert.equal(r.ok, false, why || 'should be rejected'); return r; };

test('SCHEMA: a good proposal passes and comes back cleaned', () => {
  const r = check(good());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.value.place.name, 'Sample Roastery');
  assert.deepEqual(Object.keys(r.value).sort(), ['capacity', 'closed', 'companions', 'hours', 'notes', 'place', 'visitMin']);
});

test('SCHEMA: unknown keys are rejected at every level', () => {
  const at = (fn) => { const p = good(); fn(p); bad(p); };
  at((p) => { p.status = 'confirmed'; });
  at((p) => { p.submittedAt = 'x'; });
  at((p) => { p.version = 3; });
  at((p) => { p.place.extra = 1; });
  at((p) => { p.closed.extra = 1; });
  at((p) => { p.closed.rules[0].extra = 1; });
  at((p) => { p.closed.holidays.extra = 1; });
  at((p) => { p.hours.extra = 1; });
  at((p) => { p.hours.temps = []; });
  at((p) => { p.hours.groups.a.extra = 1; });
  at((p) => { p.hours.groups.zz = null; });
});

test('SCHEMA: wrong types, enums and ranges are rejected', () => {
  const at = (fn) => { const p = good(); fn(p); bad(p); };
  [null, 'x', [], 5].forEach((x) => bad(x));
  at((p) => { p.place.name = 5; });
  at((p) => { p.place.name = '   '; });
  at((p) => { p.place.reserve = 'maybe'; });
  at((p) => { p.closed.has = 'maybe'; });
  at((p) => { p.closed.rules[0].freq = 'biweekly'; });
  at((p) => { p.closed.rules[0].dow = 7; });
  at((p) => { p.closed.rules[0].dow = '6'; });
  at((p) => { p.closed.rules[0].nth = 2; }); /* weekly has no nth */
  at((p) => { p.closed.rules = [{ freq: 'monthly', nth: null, dow: 1 }]; });
  at((p) => { p.closed.rules = [{ freq: 'monthly', nth: 6, dow: 1 }]; });
  at((p) => { p.hours.mode = 'x'; });
  at((p) => { p.hours.stepMin = 45; });
  at((p) => { p.capacity = 0; });
  at((p) => { p.capacity = 21; });
  at((p) => { p.capacity = '2'; });
  at((p) => { p.visitMin = 45; });
  at((p) => { p.companions = 4; });
  at((p) => { p.notes = 5; });
  at((p) => { p.closed.holidays.picks = ['설날', '설날']; });
  at((p) => { p.closed.holidays.picks = ['Christmas']; });
  at((p) => { p.closed.holidays.all = 'yes'; });
});

test('SCHEMA: 격주 (every other week) is gone for good', () => {
  const p = good(); p.closed.rules = [{ freq: 'biweekly', nth: 'odd', dow: 0 }];
  bad(p);
  assert.ok(!V.FREQS.includes('biweekly'));
});

test('SCHEMA: times are HH:MM on a 5-minute grid, last >= start, 24:00 only as a break end', () => {
  const at = (fn) => { const p = good(); fn(p); return bad(p); };
  at((p) => { p.hours.groups.a.start = '9:00'; });
  at((p) => { p.hours.groups.a.start = '10:07'; });
  at((p) => { p.hours.groups.a.start = '24:00'; });
  at((p) => { p.hours.groups.a.last = '24:00'; });
  at((p) => { p.hours.groups.a.last = '09:30'; });
  at((p) => { p.hours.groups.a.start = 1000; });
  const okp = good(); okp.hours.groups.a = { start: '10:05', last: '10:05', breaks: [] }; okp.visitMin = 30;
  assert.equal(check(okp).ok, true, '5-minute times are accepted');
  const brk = good(); brk.hours.groups.a = { start: '10:00', last: '23:30', breaks: [{ start: '23:00', end: '24:00' }] };
  assert.equal(check(brk).ok, false, 'break may not end after last');
});

test('SCHEMA: breaks are inside the window, ordered, not overlapping, at most 3', () => {
  const g = (breaks) => { const p = good(); p.hours.groups.a = { start: '10:00', last: '20:00', breaks }; return check(p); };
  assert.equal(g([{ start: '12:00', end: '13:00' }]).ok, true);
  assert.equal(g([{ start: '12:00', end: '13:00' }, { start: '15:00', end: '16:00' }, { start: '17:00', end: '18:00' }]).ok, true);
  assert.equal(g([{ start: '12:00', end: '13:00' }, { start: '15:00', end: '16:00' }, { start: '17:00', end: '18:00' }, { start: '18:30', end: '19:00' }]).ok, false, 'a 4th break');
  assert.equal(g([{ start: '13:00', end: '12:00' }]).ok, false, 'end before start');
  assert.equal(g([{ start: '09:00', end: '12:00' }]).ok, false, 'starts before the window');
  assert.equal(g([{ start: '19:00', end: '21:00' }]).ok, false, 'ends after last');
  assert.equal(g([{ start: '12:00', end: '14:00' }, { start: '13:00', end: '15:00' }]).ok, false, 'overlap');
  assert.equal(g([{ start: '12:00' }]).ok, false);
});

test('SCHEMA: every group the mode needs must be present; a weekly closed day needs none', () => {
  const p = good(); p.hours = { mode: 'wk', stepMin: 30, groups: { wd: { start: '10:00', last: '12:00', breaks: [] } } };
  bad(p, 'weekend group missing'); /* only Sunday is closed, Saturday is open */
  p.closed.rules = [{ freq: 'weekly', nth: null, dow: 5 }, { freq: 'weekly', nth: null, dow: 6 }];
  assert.equal(check(p).ok, true, 'both weekend days closed: no weekend group needed');
  const q = good(); q.hours = { mode: 'day', stepMin: 30, groups: { d0: { start: '10:00', last: '12:00', breaks: [] } } };
  bad(q, 'days 1-5 missing');
  const all = good(); all.closed.rules = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ freq: 'weekly', nth: null, dow: d }));
  bad(all, 'every weekday closed');
});

test('SCHEMA: a group the mode does not use is dropped, not stored', () => {
  const p = good(); p.hours.groups.d3 = { start: '10:00', last: '11:00', breaks: [] };
  const r = check(p); assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.value.hours.groups), ['a']);
});

test('SCHEMA: the visit must fit in every used group', () => {
  const p = good(); p.hours.groups.a = { start: '10:00', last: '10:45', breaks: [{ start: '10:30', end: '10:45' }] }; p.visitMin = 30;
  /* the 10:00 visit ends at 10:30 and fits */
  assert.equal(check(p).ok, true);
  p.hours.groups.a = { start: '10:00', last: '10:45', breaks: [{ start: '10:05', end: '10:45' }] };
  bad(p, 'both starts overlap the break');
});

test('SCHEMA: closed dates are real dates in range; a one-time date cannot be past; duplicates rejected', () => {
  const d = (x) => { const p = good(); p.closed.dates = x; return check(p); };
  assert.equal(d([{ kind: 'once', date: '2026-12-25', label: 'Holiday' }]).ok, true);
  assert.equal(d([{ kind: 'once', date: '2026-12-16', label: '' }]).ok, false, 'yesterday');
  assert.equal(d([{ kind: 'once', date: '2026-02-30', label: '' }]).ok, false, 'not a real date');
  assert.equal(d([{ kind: 'once', date: '2026-13-45', label: '' }]).ok, false, 'month 13 must not throw');
  assert.equal(d([{ kind: 'once', date: 20261225, label: '' }]).ok, false);
  assert.equal(d([{ kind: 'once', date: '2031-01-01', label: '' }]).ok, false, 'too far');
  assert.equal(d([{ kind: 'weekly', date: '2026-12-25' }]).ok, false);
  assert.equal(d([{ kind: 'monthly', date: '2020-05-15', label: '' }]).ok, true, 'monthly keeps only the day of month');
  assert.equal(d([{ kind: 'monthly', date: '2026-05-15' }, { kind: 'monthly', date: '2027-01-15' }]).ok, false, 'same day of month twice');
  assert.equal(d([{ kind: 'yearly', date: '2026-05-15' }, { kind: 'monthly', date: '2026-05-15' }]).ok, true);
  const many = Array.from({ length: 31 }, (_, i) => ({ kind: 'once', date: '2027-01-' + String((i % 28) + 1).padStart(2, '0') }));
  assert.equal(d(many).ok, false, 'more than 30');
});

/* CHANGED 2026-12-27 (scheduler sync, research/pm-next/293): the cap was 5, now 7, so the day chips can close up to six weekdays. The 6th rule is now valid; the 8th is refused. */
test('SCHEMA: at most 7 regular closed rules', () => {
  const p = good(); p.closed.rules = [0, 1, 2, 3, 4].map((d) => ({ freq: 'weekly', nth: null, dow: d }));
  p.hours.groups.a = { start: '10:00', last: '12:00', breaks: [] };
  assert.equal(check(p).ok, true);
  p.closed.rules.push({ freq: 'monthly', nth: 1, dow: 6 });
  assert.equal(check(p).ok, true, '6th rule');
  p.closed.rules.push({ freq: 'monthly', nth: 2, dow: 6 });
  assert.equal(check(p).ok, true, '7th rule');
  p.closed.rules.push({ freq: 'monthly', nth: 3, dow: 6 });
  bad(p, '8th rule');
});

test('SCHEMA: closed.has no must carry no closed days', () => {
  const p = open(); p.closed.rules = [{ freq: 'weekly', nth: null, dow: 1 }];
  bad(p);
});

test('SCHEMA: text is cleaned (control characters, angle brackets) and capped; huge text is rejected', () => {
  const p = good();
  p.place.name = 'Cafe\u0000 <script>alert(1)</script>\u0007';
  p.notes = 'line1\r\nline2\u200b\u0001 <b>x</b>';
  const r = check(p); assert.equal(r.ok, true);
  assert.ok(!/[<>\u0000\u0007\u0001]/.test(r.value.place.name + r.value.notes));
  assert.ok(r.value.notes.includes('line1\nline2'));
  const long = good(); long.place.name = 'a'.repeat(61);
  assert.equal(check(long).value.place.name.length, 60, 'capped');
  const huge = good(); huge.notes = 'a'.repeat(1000);
  bad(huge, 'far over the cap');
});

test('SCHEMA: Korean text is kept as written', () => {
  const p = good(); p.place.name = '성수 로스터리'; p.notes = '방문 10분 전에 도착해 주세요.';
  const r = check(p); assert.equal(r.value.place.name, '성수 로스터리'); assert.equal(r.value.notes, '방문 10분 전에 도착해 주세요.');
});

test('SCHEMA: the worst case body stays under the 8 KB cap', () => {
  const p = good();
  p.place = { name: '가'.repeat(60), address: '나'.repeat(120), reserve: 'need', directions: '다'.repeat(200) };
  p.closed = { has: 'yes', rules: [0, 1, 2, 3, 4].map((d) => ({ freq: 'monthly', nth: d + 1, dow: d })),
    holidays: { all: true, onlyDay: true, provisional: true, picks: ['설날', '삼일절', '어린이날', '부처님오신날', '현충일', '광복절', '추석', '개천절', '한글날', '성탄절', '새해 첫날'] },
    dates: Array.from({ length: 30 }, (_, i) => ({ kind: 'once', date: '2027-0' + (1 + (i % 9)) + '-' + String(1 + (i % 28)).padStart(2, '0'), label: '라'.repeat(20) })) };
  p.closed.rules = [{ freq: 'monthly', nth: 1, dow: 0 }, { freq: 'monthly', nth: 2, dow: 1 }];
  p.hours = { mode: 'day', stepMin: 30, groups: {} };
  for (let i = 0; i < 7; i++) p.hours.groups['d' + i] = { start: '10:00', last: '20:00', breaks: [{ start: '12:00', end: '12:30' }, { start: '14:00', end: '14:30' }, { start: '16:00', end: '16:30' }] };
  p.notes = '마'.repeat(300);
  const size = Buffer.byteLength(JSON.stringify(p), 'utf8');
  assert.ok(size < 8192, 'worst case is ' + size + ' bytes');
  const r = check(p); assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test('SCHEMA: bidi and zero-width characters are stripped from every text field', () => {
  const dirty = 'a\u202Eb\u200Bc\u200Dd\u2066e\uFEFFf\u2060g\u200Fh';
  const p = good(); p.place.name = dirty; p.place.address = dirty; p.place.directions = dirty; p.notes = dirty;
  p.closed.dates = [{ kind: 'once', date: '2026-12-25', label: dirty }];
  const r = check(p); assert.equal(r.ok, true, JSON.stringify(r.errors));
  [r.value.place.name, r.value.place.address, r.value.place.directions, r.value.notes, r.value.closed.dates[0].label].forEach((s) => assert.equal(s, 'abcdefgh'));
  const msg = require('../server/campaign-visit.js').parseChange({ version: 0, message: dirty });
  assert.equal(msg.message, 'abcdefgh');
});

test('SCHEMA: __proto__ and operator objects are rejected by validate itself', () => {
  assert.equal(check(JSON.parse('{"__proto__":{"x":1},"place":{}}')).ok, false);
  const p = good(); p.hours = JSON.parse('{"mode":"all","stepMin":30,"groups":{"__proto__":{"a":1}}}');
  assert.equal(check(p).ok, false);
  const q = good(); q.visitMin = { $gt: 0 }; assert.equal(check(q).ok, false);
  const r = good(); r.place.name = { $ne: '' }; assert.equal(check(r).ok, false);
  const s = good(); s.closed.rules = { length: 1 }; assert.equal(check(s).ok, false);
  assert.equal(({}).x, undefined);
});

test('SCHEMA: safeCell makes a leading = + - @ inert for sheets and CSV', () => {
  ['=SUM(1)', '+1', '-1', '@cmd', '\tx', '\rx'].forEach((s) => assert.equal(V.safeCell(s), "'" + s));
  ['2026-12-18 10:00', 'plain', '', null].forEach((s) => assert.equal(V.safeCell(s), String(s == null ? '' : s)));
});
