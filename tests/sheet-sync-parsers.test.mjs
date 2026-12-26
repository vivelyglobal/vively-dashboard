/* Sheet sync phase 1: the pure parts. Dates, times, ranges, junk, link checks, mapping, matcher and diff.
   No network, no Mongo. Every person, handle and id is made up (the repo is public). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const SS = require('../server/sheet-sync.js');

const TODAY = '2026-12-26';
const FAKE_ID = '1FAKEfakeFAKEfakeFAKEfakeFAKEfake0001';
const D = (s) => SS.parseDate(s, TODAY);
const T = (s, o) => SS.parseTime(s, o);

test('dates: year first in three separators, accepted as written', () => {
  for (const s of ['2027-01-05', '2027/01/05', '2027.1.5', '2027.01.05.', '2027년 1월 5일']) assert.deepEqual(D(s), { ok: true, date: '2027-01-05', yearAssumed: false }, s);
});

test('dates: no year means the next such date, and is flagged', () => {
  assert.deepEqual(D('1/5'), { ok: true, date: '2027-01-05', yearAssumed: true });
  assert.deepEqual(D('01.05'), { ok: true, date: '2027-01-05', yearAssumed: true });
  assert.deepEqual(D('12/28'), { ok: true, date: '2026-12-28', yearAssumed: true });
  assert.deepEqual(D('12월 28일'), { ok: true, date: '2026-12-28', yearAssumed: true });
  assert.deepEqual(D('28 Dec'), { ok: true, date: '2026-12-28', yearAssumed: true });
  assert.deepEqual(D('Dec 28'), { ok: true, date: '2026-12-28', yearAssumed: true });
  /* up to 30 days back still counts as this year's date (a sheet kept after the visit) */
  assert.equal(D('12/1').date, '2026-12-01');
  assert.equal(D('11/20').date, '2027-11-20');
  assert.equal(D('2/29').date, '2028-02-29', 'a leap day waits for the leap year');
});

test('dates: English months with a year, Korean weekday is checked', () => {
  assert.equal(D('December 28, 2026').date, '2026-12-28');
  assert.equal(D('28 Dec 2026').date, '2026-12-28');
  assert.equal(D('Jan 5th 2027').date, '2027-01-05');
  assert.equal(D('12월 28일(월)').date, '2026-12-28');
  assert.equal(D('12월28일 (월요일)').date, '2026-12-28');
  assert.equal(D('12월 28일(화)').code, 'weekday');
  assert.equal(D('Mon 28 Dec').date, '2026-12-28');
  assert.equal(D('Tue 28 Dec').code, 'weekday');
});

test('dates: day and month order is never guessed', () => {
  assert.equal(D('03/04/2027').code, 'ambiguous');
  assert.equal(D('05.06.2027').code, 'ambiguous');
  assert.equal(D('28/12/2026').date, '2026-12-28', 'a part above 12 settles it');
  assert.equal(D('12/28/2026').date, '2026-12-28');
  assert.equal(D('04/04/2027').date, '2027-04-04', 'same both ways');
});

test('dates: junk is named, not guessed', () => {
  for (const s of ['', '   ']) assert.equal(D(s).code, 'blank');
  for (const s of ['미정', 'TBD', '확인중', '-', '협의']) assert.equal(D(s).code, 'tbd', s);
  for (const s of ['취소', 'Cancelled', 'cancel']) assert.equal(D(s).code, 'cancel', s);
  assert.equal(D('46384').code, 'serial');
  assert.equal(D('12/28, 12/30').code, 'multiple');
  assert.equal(D('12/28~12/30').code, 'multiple');
  assert.equal(D('2027-02-30').code, 'bad');
  assert.equal(D('13/45').code, 'bad');
  assert.equal(D('hello').code, 'bad');
  assert.equal(D('2027-13-01').code, 'bad');
  assert.equal(D('=1+1').code, 'bad');
});

test('times: 24 hour, 12 hour with markers, Korean forms', () => {
  const ok = { '14:00': '14:00', '14:00:00': '14:00', '09:30': '09:30', '10:00': '10:00', '00:30': '00:30', '2:00 PM': '14:00', '2pm': '14:00', '2 pm': '14:00',
    '11am': '11:00', '12 AM': '00:00', '12 PM': '12:00', '12:30am': '00:30', '14시': '14:00', '14시 30분': '14:30', '오후 2시': '14:00', '오후 2시 30분': '14:30',
    '오전 11시': '11:00', '오후 2시 반': '14:30', '오전 12시': '00:00', '오후 12시': '12:00', '오후 2:30': '14:30', '오전 10:00': '10:00' };
  for (const [s, want] of Object.entries(ok)) assert.deepEqual([s, T(s).ok, T(s).time], [s, true, want]);
});

test('times: no marker and a small hour is ambiguous, unless staff said assume daytime', () => {
  for (const s of ['2:00', '9:00', '2시', '12시', '14', '3']) assert.equal(T(s).code, 'ambiguous', s);
  assert.equal(T('2:00', { assumeDaytime: true }).time, '14:00');
  assert.equal(T('9:00', { assumeDaytime: true }).time, '09:00');
});

test('times: ranges give a start and an end; the end must come after', () => {
  assert.deepEqual(T('14:00-16:00'), { ok: true, time: '14:00', end: '16:00' });
  assert.deepEqual(T('14:00~16:00'), { ok: true, time: '14:00', end: '16:00' });
  assert.deepEqual(T('2-4pm'), { ok: true, time: '14:00', end: '16:00' });
  assert.deepEqual(T('10-12pm'), { ok: true, time: '10:00', end: '12:00' });
  assert.deepEqual(T('오후 2시~4시'), { ok: true, time: '14:00', end: '16:00' });
  assert.deepEqual(T('오전 11시~1시'), { ok: true, time: '11:00', end: '13:00' });
  assert.equal(T('16:00-14:00').code, 'range-order');
  assert.equal(T('14:00-14:00').code, 'range-order');
  assert.equal(T('14:00-16:00-18:00').code, 'bad');
});

test('times: junk and impossible values', () => {
  assert.equal(T('').code, 'blank');
  assert.equal(T('미정').code, 'tbd');
  assert.equal(T('25:00').code, 'bad');
  assert.equal(T('14:75').code, 'bad');
  assert.equal(T('24:00').code, 'bad');
  assert.equal(T('13pm').code, 'bad');
  assert.equal(T('0am').code, 'bad');
  assert.equal(T('soon').code, 'bad');
});

test('one date and time cell is split on the first time-looking part', () => {
  const V = (s) => SS.parseVisit({ date: s, time: '' }, TODAY, { combined: true });
  assert.equal(V('2027-01-05 14:00').slot, '2027-01-05T14:00');
  assert.equal(V('2027-01-05T14:00').slot, '2027-01-05T14:00');
  assert.equal(V('1/5 14:00').slot, '2027-01-05T14:00');
  assert.equal(V('1월 5일 오후 2시').slot, '2027-01-05T14:00');
  assert.equal(V('1월 5일(화) 오후 2시~4시').end, '16:00');
  assert.equal(V('5 Jan 2027 2pm').slot, '2027-01-05T14:00');
  assert.equal(V('Jan 5 2027 10:30').slot, '2027-01-05T10:30');
  assert.equal(V('2027-01-05').code, 'no-time');
  assert.equal(V('14:00').code, 'blank', 'a time with no date');
});

test('a row: date and time in two cells; date only needs a time', () => {
  assert.equal(SS.parseVisit({ date: '2027-01-05', time: '2pm' }, TODAY, {}).slot, '2027-01-05T14:00');
  assert.equal(SS.parseVisit({ date: '2027-01-05', time: '' }, TODAY, {}).code, 'no-time');
  assert.equal(SS.parseVisit({ date: '2027-01-05', time: '미정' }, TODAY, {}).code, 'tbd');
  assert.equal(SS.parseVisit({ date: 'x', time: '2pm' }, TODAY, {}).field, 'date');
});

test('times never go through the server local time zone', () => {
  const saved = process.env.TZ;
  /* the result must not move when the process zone does: parseDate uses UTC arithmetic only */
  const a = D('1/5').date;
  process.env.TZ = 'Pacific/Auckland'; const b = D('1/5').date;
  process.env.TZ = 'America/Los_Angeles'; const c = D('1/5').date;
  if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  assert.deepEqual([a, b, c], ['2027-01-05', '2027-01-05', '2027-01-05']);
});

/* ---------------- links ---------------- */
const LINK = (id, tail) => 'https://docs.google.com/spreadsheets/d/' + id + (tail === undefined ? '/edit#gid=123456' : tail);

test('link: a Google Sheets tab link is accepted; id and gid only are kept', () => {
  const r = SS.parseLink(LINK(FAKE_ID));
  assert.deepEqual(r, { ok: true, id: FAKE_ID, published: false, gid: '123456' });
  assert.equal(SS.parseLink(LINK(FAKE_ID, '/edit?usp=sharing&gid=77#gid=77')).gid, '77');
});

test('link: no tab in the link asks for one', () => {
  assert.equal(SS.parseLink(LINK(FAKE_ID, '/edit?usp=sharing')).code, 'no-tab');
  assert.equal(SS.parseLink(FAKE_ID).code, 'no-tab', 'a bare id has no tab either');
});

test('link: not Google, OneDrive, Drive files and Excel files are refused, the file ones with the conversion message', () => {
  for (const bad of ['', 'hello', 'https://evil.example/spreadsheets/d/' + FAKE_ID + '/edit#gid=1', 'http://docs.google.com/spreadsheets/d/' + FAKE_ID + '#gid=1',
    'https://docs.google.com.evil.example/spreadsheets/d/' + FAKE_ID + '#gid=1', 'https://docs.google.com@evil.example/spreadsheets/d/' + FAKE_ID + '#gid=1',
    'https://docs.google.com:8443/spreadsheets/d/' + FAKE_ID + '#gid=1', 'https://127.0.0.1/spreadsheets/d/' + FAKE_ID + '#gid=1', 'evil.example/spreadsheets/d/' + FAKE_ID + '#gid=1',
    'https://docs.google.com/document/d/' + FAKE_ID + '/edit', 'https://docs.google.com/spreadsheets/d/short/edit#gid=1', '../../etc/passwd']) {
    const r = SS.parseLink(bad);
    assert.equal(r.ok, false, bad);
  }
  for (const conv of ['https://1drv.ms/x/s!Abcdef', 'https://contoso-my.sharepoint.com/:x:/g/personal/a/b', 'https://onedrive.live.com/edit?id=1',
    'https://drive.google.com/file/d/' + FAKE_ID + '/view', 'https://example.test/list.xlsx', 'https://example.test/list.xls?dl=1']) {
    const r = SS.parseLink(conv);
    assert.equal(r.ok, false, conv); assert.equal(r.code, 'convert', conv);
    assert.match(r.message, /Google Sheets/);
  }
});

/* ---------------- CSV ---------------- */
test('csv: quotes, commas, newlines in cells, CRLF, BOM, blank records keep their row numbers', () => {
  const rows = SS.parseCsv('\uFEFFname,date\r\n"Kim, A","a ""b""\nc"\r\n\r\nlast,1\r\n');
  assert.deepEqual(rows, [['name', 'date'], ['Kim, A', 'a "b"\nc'], [], ['last', '1']]);
});

test('csv: more than 2000 rows or 60 columns is refused', () => {
  const many = 'a,b\n' + Array.from({ length: 2011 }, () => 'x,y').join('\n');
  assert.throws(() => SS.parseCsv(many), (e) => e.code === 'too-many-rows');
  assert.equal(SS.parseCsv('a,b\n' + Array.from({ length: 1999 }, () => 'x,y').join('\n')).length, 2000);
  assert.throws(() => SS.parseCsv(Array.from({ length: 61 }, () => 'c').join(',')), (e) => e.code === 'too-many-cols');
  assert.equal(SS.parseCsv(Array.from({ length: 60 }, () => 'c').join(',')).length, 1);
  assert.equal(SS.parseCsv('a,b,,,,,,,').length, 1, 'trailing empty columns do not count');
});

/* ---------------- mapping ---------------- */
test('mapping: header text plus saved index; moved headers are followed, vanished ones stop', () => {
  const v = SS.validateMapping({ headerRow: 1, name: { header: 'Name', index: 0 }, handle: { header: 'IG', index: 1 }, date: { header: 'Visit date', index: 2 }, time: { header: 'Time', index: 3 } });
  assert.equal(v.ok, true);
  const r1 = SS.resolveMapping(['Name', 'IG', 'Visit date', 'Time'], v.mapping);
  assert.deepEqual([r1.ok, r1.cols, r1.moved], [true, { name: 0, handle: 1, date: 2, time: 3 }, []]);
  const r2 = SS.resolveMapping(['Note', 'Name', 'IG', 'Visit date', 'Time'], v.mapping);
  assert.deepEqual([r2.ok, r2.cols.date, r2.moved.length], [true, 3, 4]);
  const r3 = SS.resolveMapping(['Name', 'IG', 'Date of visit', 'Time'], v.mapping);
  assert.deepEqual([r3.ok, r3.code, r3.field], [false, 'header-changed', 'date']);
  const r4 = SS.resolveMapping(['Name', 'IG', 'Date', 'Time'], v.mapping);
  assert.equal(r4.code, 'header-changed');
  /* the header at the saved index changed to another header that exists elsewhere is followed only if it is unique */
  const r5 = SS.resolveMapping(['Time', 'IG', 'Name', 'Visit date', 'Visit date'], v.mapping);
  assert.equal(r5.code, 'header-duplicate');
  assert.equal(SS.resolveMapping([], v.mapping).code, 'header-row');
});

test('mapping: a column given by number only needs no header; duplicates and missing fields are refused', () => {
  const v = SS.validateMapping({ headerRow: 2, handle: { index: 1 }, date: { index: 4 } });
  assert.equal(v.ok, true);
  assert.deepEqual(SS.resolveMapping(['x', 'y'], v.mapping).cols, { handle: 1, date: 4 });
  for (const bad of [
    { date: { index: 1 } },
    { handle: { index: 1 } },
    { handle: { index: 1 }, date: { index: 1 } },
    { handle: { header: 'IG' }, date: { header: 'ig' } },
    { handle: { index: 1 }, date: { index: 99 } },
    { handle: { index: 1 }, date: { index: 2 }, headerRow: 11 },
    { handle: { index: 1 }, date: { index: 2 }, extra: 1 },
    { handle: { index: 1 }, date: { header: '' } },
    { handle: { index: '1' }, date: { index: 2 } },
    null, 'x', []
  ]) assert.equal(SS.validateMapping(bad).ok, false, JSON.stringify(bad));
  const c = SS.validateMapping({ handle: { index: 1 }, date: { index: 2 }, time: { index: 3 }, combined: true });
  assert.equal(c.mapping.time, null, 'one date-and-time column: the time column is dropped');
});

test('extract keeps only the mapped columns and only rows with content', () => {
  const rec = [['Name', 'IG', 'Phone', 'Date'], ['A', '@a', 'SECRET-PHONE', '1/5'], [], ['', '', 'SECRET-PHONE-2', ''], ['B', '', '', '']];
  const rows = SS.extractRows(rec, 1, { name: 0, handle: 1, date: 3 });
  assert.deepEqual(rows, [{ rowNo: 2, name: 'A', handle: '@a', date: '1/5', time: '', end: '', people: '' }, { rowNo: 5, name: 'B', handle: '', date: '', time: '', end: '', people: '' }]);
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});

/* ---------------- matcher and diff ---------------- */
const NOW = Date.parse('2026-12-26T03:00:00Z');   /* 12:00 in Korea */
const E = (handle, name, o) => Object.assign({ handle, name, choice: 'accept', slot: '', slotBy: '', slotState: '', slotProposed: '', openChange: false }, o || {});
const ROSTER = [
  E('@sample_one', 'Sample One'), E('@sample_two', 'Sample Two', { slot: '2027-01-05T10:00', slotBy: 'staff', slotState: 'awaiting_brand' }),
  E('@sample_three', 'Sample Three', { slot: '2027-01-06T10:00', slotBy: 'staff', slotState: 'brand_accepted' }),
  E('@sample_four', 'Sample Four', { slot: '2027-01-07T10:00', slotBy: 'staff', slotState: 'awaiting_brand' }),
  E('@sample_five', 'Sample Five', { choice: 'none' }),
  E('@twin_a', 'Same Name'), E('@twin_b', 'Same Name'),
  E('@sample_six', 'Sample Six', { slot: '2027-01-08T10:00', slotBy: 'staff', slotState: 'brand_requested', slotProposed: '2027-01-09T10:00' })
];
const R = (name, handle, date, time) => ({ name, handle, date, time });
const build = (cells, o) => SS.buildRows(Object.assign({ cells: cells.map((c, i) => Object.assign({ rowNo: i + 2 }, c)), roster: ROSTER, nowMs: NOW, opts: {} }, o || {}));

test('matcher: IG first (URL, tail, case, at sign), then a unique name; never creates anyone', () => {
  const before = JSON.stringify(ROSTER);
  const b = build([
    R('', 'https://www.instagram.com/Sample_One/?igsh=abc', '2027-02-01', '14:00'),
    R('Sample Two', '', '2027-02-02', '14:00'),
    R('Somebody', '@SAMPLE_THREE', '2027-02-03', '14:00'),
    R('Sample Four', '@nobody_here', '2027-02-04', '14:00')   /* handle unknown, falls back to the unique name */
  ]);
  assert.deepEqual(b.rows.map((r) => r.handle), ['@sample_one', '@sample_two', '@sample_three', '@sample_four']);
  assert.equal(JSON.stringify(ROSTER), before);
});

test('matcher: unmatched, not accepted, ambiguous name, no creator, all reported with a reason', () => {
  const b = build([
    R('', '@stranger', '2027-02-01', '14:00'), R('', '@sample_five', '2027-02-01', '14:00'), R('Same Name', '', '2027-02-01', '14:00'), R('', '', '2027-02-01', '14:00')
  ]);
  assert.deepEqual(b.rows.map((r) => [r.status, r.code]), [['error', 'not-listed'], ['error', 'not-accepted'], ['error', 'ambiguous_match'], ['error', 'no-creator']]);
  assert.equal(b.rows[1].handle, '@sample_five', 'a listed but not accepted creator is named');
});

test('diff: new, changed, unchanged, conflict', () => {
  const b = build([
    R('', '@sample_one', '2027-02-01', '14:00'),            /* none stored -> new */
    R('', '@sample_two', '2027-01-05', '11:00'),            /* awaiting brand -> changed */
    R('', '@sample_three', '2027-01-06', '11:00'),          /* the brand accepted it -> conflict */
    R('', '@sample_four', '2027-01-07', '10:00'),           /* same minute -> unchanged */
    R('', '@sample_six', '2027-01-10', '10:00')             /* the brand asked for another time -> conflict */
  ]);
  assert.deepEqual(b.rows.map((r) => r.status), ['new', 'changed', 'conflict', 'unchanged', 'conflict']);
  assert.deepEqual(b.counts, { new: 1, changed: 1, unchanged: 1, conflict: 2, error: 0, skipped: 0, deferred: 0 });
  assert.equal(b.rows[2].replaceable, true);
  assert.equal(b.rows[4].expectProposed, '2027-01-09T10:00');
  assert.equal(b.rows[1].old, '2027-01-05T10:00');
});

test('diff: date without time, no date, cancelled, junk, past, over a year, all listed and never applied', () => {
  const b = build([
    R('', '@sample_one', '2027-02-01', ''), R('', '@sample_one', '미정', ''), R('', '@sample_one', '취소', ''), R('', '@sample_one', 'hello', '14:00'),
    R('', '@sample_one', '2026-12-20', '14:00'), R('', '@sample_one', '2026-12-26', '11:00'), R('', '@sample_one', '2028-03-01', '14:00'), R('', '@sample_one', '2027-02-01', '14:00')
  ]);
  assert.deepEqual(b.rows.map((r) => r.code), ['no-time', 'no-date', 'cancel', 'bad', 'past', 'past', 'too-far', '']);
  assert.deepEqual(b.rows.slice(0, 7).map((r) => r.status), ['skipped', 'skipped', 'skipped', 'error', 'error', 'error', 'error']);
  /* the earlier rows of the same creator are not valid slots, so the last row stands alone */
  assert.equal(b.rows[7].status, 'new');
});

test('diff: the same creator twice, same time is fine, different times are both refused', () => {
  const same = build([R('', '@sample_one', '2027-02-01', '14:00'), R('', '@sample_one', '2027-02-01', '2pm')]);
  assert.deepEqual(same.rows.map((r) => [r.status, r.code]), [['new', ''], ['skipped', 'duplicate-same']]);
  const diff = build([R('', '@sample_one', '2027-02-01', '14:00'), R('', '@sample_one', '2027-02-02', '14:00')]);
  assert.deepEqual(diff.rows.map((r) => [r.status, r.code]), [['error', 'duplicate-different'], ['error', 'duplicate-different']]);
});

test('diff: soft warnings do not block (year assumed, under 24 hours, outside visit hours)', () => {
  const b = build([R('', '@sample_one', '12/27', '11:00'), R('', '@twin_a', '2027-02-01', '23:00')], { visitWindow: (slot) => slot.slice(11) < '18:00' });
  assert.equal(b.rows[0].status, 'new');
  assert.deepEqual(b.rows[0].warnings, ['year-assumed', 'under-24h']);
  assert.deepEqual([b.rows[1].status, b.rows[1].warnings], ['new', ['outside-hours']]);
  });

test('diff: at most 50 proposed times per run, the rest are deferred', () => {
  const roster = Array.from({ length: 60 }, (_, i) => E('@c' + i, 'C ' + i));
  const cells = roster.map((e, i) => ({ rowNo: i + 2, name: '', handle: e.handle, date: '2027-03-01', time: '10:00' }));
  const b = SS.buildRows({ cells, roster, nowMs: NOW, opts: {} });
  assert.deepEqual([b.counts.new, b.counts.deferred], [50, 10]);
});

test('diff: staff assignment resolves an ambiguous row, is checked against accepted creators, skip is honoured', () => {
  const cells = [{ rowNo: 2, name: 'Same Name', handle: '', date: '2027-02-01', time: '14:00' }, { rowNo: 3, name: 'x', handle: '', date: '2027-02-01', time: '14:00' }, { rowNo: 4, name: 'x', handle: '', date: '2027-02-01', time: '14:00' }];
  const b = SS.buildRows({ cells, roster: ROSTER, nowMs: NOW, opts: {}, assign: { 2: '@twin_b', 3: '@sample_five', 4: 'skip' } });
  assert.deepEqual(b.rows.map((r) => [r.status, r.code, r.handle]), [['new', '', '@twin_b'], ['error', 'assign-invalid', ''], ['skipped', 'assigned-skip', '']]);
  assert.equal(b.rows[0].assigned, true);
});

test('roster: only a sent list can be synced; names come from the lookup', () => {
  assert.equal(SS.rosterFromSummary(null).code, 'no-list');
  assert.equal(SS.rosterFromSummary({ hasLink: true, hasSnapshot: true, state: 'open', decisions: [] }).code, 'not-sent');
  const r = SS.rosterFromSummary({ hasLink: true, hasSnapshot: true, state: 'sent', decisions: [{ handle: '@A_b', choice: 'accept', slot: '2027-01-05T10:00', slotBy: 'staff', slotState: 'awaiting_brand', change: { status: 'requested' } }] }, (h) => (h === 'a_b' ? 'Ab Cd' : ''));
  assert.deepEqual([r.ok, r.items[0].name, r.items[0].openChange], [true, 'Ab Cd', true]);
});

/* ---------------- token ---------------- */
const SECRET = 'test-only-signing-secret-0123456789';
test('token: signed, expires, and any change to it is refused', () => {
  const p = { v: 1, c: 'cmp1', a: 'a@example.test', exp: NOW + 1000, run: 'r', rows: [{ k: 'r2', s: '2027-02-01T14:00' }] };
  const t = SS.signToken(SECRET, p);
  assert.equal(SS.verifyToken(SECRET, t, NOW).c, 'cmp1');
  assert.equal(SS.verifyToken(SECRET, t, NOW + 2000), null, 'expired');
  assert.equal(SS.verifyToken('another-secret-another-secret', t, NOW), null);
  const [body, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify(Object.assign({}, p, { rows: [{ k: 'r2', s: '2027-02-01T16:00' }] }))).toString('base64url');
  assert.equal(SS.verifyToken(SECRET, forged + '.' + sig, NOW), null, 'changed rows with the old signature');
  for (const bad of ['', 'x', body, body + '.', '.' + sig, body + '.' + sig + '.x', null, 5, {}]) assert.equal(SS.verifyToken(SECRET, bad, NOW), null);
});
