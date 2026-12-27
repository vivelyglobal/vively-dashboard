/* The visit rows are sorted so a booking is never lost in the list (research/pm-next/295).
   Upcoming visits nearest first, then visits already past (most recent first), then people with no valid date.
   FAKE DATA ONLY (@creator_a ...). The same function sits in campaign-ui.js (staff dashboard) and in client.html (the brand page
   loads no outside script), so both copies are pulled out of the files here and must be the same text and behave the same. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const block = (src) => {
  const a = src.indexOf('/* visit-order:begin'), b = src.indexOf('/* visit-order:end */');
  assert.ok(a >= 0 && b > a, 'the marked block is there');
  return src.slice(a, b + '/* visit-order:end */'.length);
};
const UI = read('campaign-ui.js'), CLIENT = read('client.html'), PAGE = read('index.html');
const make = (src) => new Function(block(src) + '\nreturn vivelyVisitOrder;')();
const copies = { 'campaign-ui.js': make(UI), 'client.html': make(CLIENT) };

/* 27 Dec 2026, 10:00 Korea time */
const NOW = Date.UTC(2026, 11, 27, 1, 0);
const row = (handle, slot) => ({ handle, slot });
const order = (sort, rows, now = NOW) => sort(rows, (r) => r.slot, (r) => r.handle, now).map((r) => r.handle);

test('the two copies are the same text', () => {
  assert.equal(block(UI), block(CLIENT));
});

for (const [name, sort] of Object.entries(copies)) {
  test(name + ': three bookings in different places come out in date order, nearest first', () => {
    const rows = [row('@creator_c', '2026-12-30T15:00'), row('@creator_a', '2026-12-28T11:00'), row('@creator_x', ''), row('@creator_b', '2026-12-29T09:30')];
    assert.deepEqual(order(sort, rows), ['@creator_a', '@creator_b', '@creator_c', '@creator_x']);
  });
  test(name + ': pending people (no date) come last and keep the order they came in', () => {
    const rows = [row('@p3', ''), row('@creator_b', '2027-01-05T10:00'), row('@p1', ''), row('@creator_a', '2026-12-28T10:00'), row('@p2', '')];
    assert.deepEqual(order(sort, rows), ['@creator_a', '@creator_b', '@p3', '@p1', '@p2']);
  });
  test(name + ': a missing, empty, malformed or impossible date counts as pending', () => {
    const rows = [row('@bad1', 'soon'), row('@bad2', '2026-02-30T10:00'), row('@bad3', '2026-13-01T10:00'), row('@bad4', '2026-12-28T25:00'),
      row('@bad5', null), row('@bad6', undefined), row('@bad7', '   '), row('@ok', '2026-12-28T10:00')];
    assert.deepEqual(order(sort, rows), ['@ok', '@bad1', '@bad2', '@bad3', '@bad4', '@bad5', '@bad6', '@bad7']);
  });
  test(name + ': the same time falls back to the handle, ignoring case and the @; then to the order given', () => {
    const rows = [row('@Creator_b', '2026-12-28T10:00'), row('creator_a', '2026-12-28T10:00'), row('@creator_c', '2026-12-28T10:00'), row('@CREATOR_A', '2026-12-28T10:00')];
    assert.deepEqual(order(sort, rows), ['creator_a', '@CREATOR_A', '@Creator_b', '@creator_c']);
  });
  test(name + ': upcoming first, then past (most recent first), then pending', () => {
    const rows = [row('@pending', ''), row('@old', '2026-12-01T10:00'), row('@later', '2027-01-10T10:00'), row('@recent', '2026-12-26T18:00'), row('@soon', '2026-12-27T10:30')];
    assert.deepEqual(order(sort, rows), ['@soon', '@later', '@recent', '@old', '@pending']);
  });
  test(name + ': times are compared in Korea time as real instants, not as text', () => {
    /* 09:00 is before 10:00 even when written without the leading zero; the visit at exactly "now" is still upcoming; one minute earlier is past */
    assert.deepEqual(order(sort, [row('@b', '2026-12-28T10:00'), row('@a', '2026-12-28T9:00')]), ['@a', '@b']);
    assert.deepEqual(order(sort, [row('@past', '2026-12-27T09:59'), row('@now', '2026-12-27T10:00')]), ['@now', '@past']);
    /* across a year end */
    assert.deepEqual(order(sort, [row('@jan', '2027-01-01T00:00'), row('@dec', '2026-12-31T23:59')]), ['@dec', '@jan']);
  });
  test(name + ': a date with no time sorts at the start of its day and stays upcoming for the whole day', () => {
    assert.deepEqual(order(sort, [row('@timed', '2026-12-27T20:00'), row('@dateonly', '2026-12-27T'), row('@dateonly2', '2026-12-27')]), ['@dateonly', '@dateonly2', '@timed']);
    /* yesterday's date-only row is past; today's date-only row is not */
    assert.deepEqual(order(sort, [row('@yesterday', '2026-12-26'), row('@today', '2026-12-27'), row('@tomorrow', '2026-12-28')]), ['@today', '@tomorrow', '@yesterday']);
  });
  test(name + ': does not change the rows or the array it was given, and returns the same row objects', () => {
    const rows = [row('@b', '2026-12-29T10:00'), row('@a', '2026-12-28T10:00'), row('@c', '')];
    const before = JSON.stringify(rows), first = rows[0];
    const out = sort(rows, (r) => r.slot, (r) => r.handle, NOW);
    assert.equal(JSON.stringify(rows), before);
    assert.notEqual(out, rows);
    assert.ok(out.includes(first));
    assert.deepEqual(out.map((r) => r.handle), ['@a', '@b', '@c']);
  });
  test(name + ': empty, missing and one-row lists, and rows with no handle', () => {
    assert.deepEqual(sort([], () => '', () => '', NOW), []);
    assert.deepEqual(sort(null, () => '', () => '', NOW), []);
    assert.deepEqual(sort([{ s: '2026-12-28T10:00' }], (r) => r.s, undefined, NOW).length, 1);
    const noHandle = [{ s: '2026-12-29T10:00' }, { s: '' }, { s: '2026-12-28T10:00' }];
    assert.deepEqual(sort(noHandle, (r) => r.s, () => null, NOW).map((r) => r.s), ['2026-12-28T10:00', '2026-12-29T10:00', '']);
  });
  test(name + ': a hostile handle or date string is only compared, never run', () => {
    const rows = [row('__proto__', '2026-12-29T10:00'), row('constructor', '2026-12-28T10:00'), row('<img src=x onerror=alert(1)>', '=2+2')];
    assert.deepEqual(order(sort, rows), ['constructor', '__proto__', '<img src=x onerror=alert(1)>']);
  });
  test(name + ': 500 rows with a shuffled mix stay in order', () => {
    const rows = [];
    for (let i = 0; i < 500; i++) rows.push(row('@c' + String(i).padStart(3, '0'), i % 5 === 0 ? '' : new Date(Date.UTC(2026, 11, 28 + ((i * 7) % 60), (i * 3) % 24, 0)).toISOString().slice(0, 16)));
    const out = sort(rows, (r) => r.slot, (r) => r.handle, NOW);
    assert.equal(out.length, 500);
    const dated = out.filter((r) => r.slot), pend = out.filter((r) => !r.slot);
    assert.deepEqual(out, dated.concat(pend));
    for (let i = 1; i < dated.length; i++) assert.ok(dated[i - 1].slot <= dated[i].slot);
  });
}

/* ---------- the three pages use it ---------- */
test('admin Campaign > Schedule: the "Visit schedule" rows come from the sort, drawn only when the board is drawn', () => {
  assert.match(PAGE, /const portalRows = vivelyVisitOrder\(brandAccepted, portalSlotOf, \(a\) => a\.handle\);/);
  assert.match(PAGE, /\$\{portalRows\.map\(a => \{/);
  assert.ok(!/\$\{brandAccepted\.map\(a => \{/.test(PAGE), 'the unsorted list is gone');
  /* the sort runs inside bookingBoard (draw time): nothing re-sorts on a keystroke */
  const i = PAGE.indexOf('const portalRows = vivelyVisitOrder'), j = PAGE.indexOf('function bookingBoard');
  assert.ok(j > 0 && i > j && i - j < 3000, 'inside bookingBoard');
  assert.ok(!/data-portal-slot[^\n]*addEventListener\(['"](input|change)['"]/.test(PAGE), 'no input handler re-sorts');
  assert.ok(/<script src="\/campaign-ui\.js"><\/script>/.test(PAGE), 'the function comes from campaign-ui.js, loaded before the page script');
});
test('brand campaign page, Scheduler tab: the visit rows come from the sort', () => {
  assert.match(CLIENT, /const accepted = vivelyVisitOrder\(selRows\(\)\.filter\(a => a\.choice === 'accept'\)/);
  assert.match(CLIENT, /const mine = accepted\.map\(a => \(\{ a, full:/);
});
test('team page Scheduler list: days still ahead first (nearest first), then days gone; inside a day by time (09:00 before 14:00) then handle', () => {
  assert.match(CLIENT, /\(a >= TODAY\) !== \(b >= TODAY\) \? \(a >= TODAY \? -1 : 1\) : a >= TODAY \? a\.localeCompare\(b\) : b\.localeCompare\(a\)/);
  assert.match(CLIENT, /const hhmm = \(t\) => \(\/\^\\d:\/\.test\(t \|\| ''\) \? '0' \+ t : t \|\| '99:99'\);/);
  const hhmm = (t) => (/^\d:/.test(t || '') ? '0' + t : t || '99:99');
  assert.ok(hhmm('9:00').localeCompare(hhmm('14:00')) < 0 && hhmm('14:00').localeCompare(hhmm('')) < 0);
});
test('staff Creators roster: sorting by visit puts people with no date last, not first', () => {
  assert.match(UI, /if\(sortKey==='visit'\)\{const ordered=vivelyVisitOrder\(rows,r=>r\.slot,r=>r\.h\);/);
});
test('the brand page keeps the function inline (its page policy allows no outside script)', () => {
  assert.ok(CLIENT.includes('function vivelyVisitOrder('));
  assert.ok(!/<script[^>]+\bsrc=["'][^"']*campaign-ui\.js/.test(CLIENT), 'client.html does not load campaign-ui.js');
});
test('the cursor fix: the title link of a campaign card is never moved on hover', () => {
  assert.ok(!/\.card-link:hover[^{]*\{[^}]*transform/.test(PAGE), 'no transform on .card-link:hover');
  assert.match(PAGE, /\.card-link::after \{ content: ''; position: absolute; inset: 0;/, 'the whole card is still the click target');
});
