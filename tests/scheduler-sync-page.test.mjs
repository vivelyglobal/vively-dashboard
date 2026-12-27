import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { NOW, good, clone } from './helpers/visit-fixture.mjs';
import { pageScript } from './helpers/client-page.mjs';
const require = createRequire(import.meta.url);
const V = require('../server/visit-hours.js');
const S = require('../server/visit-slots.js');

/* The brand page rebuilds the slot maths in the browser (client.html: slotsG, stepNow, closedOn, timesOn). This pins it to the
   server's generator (server/visit-slots.js) so the month the brand sees is the one the server makes. Holidays are the one
   thing the page does not apply (it says so on screen). Page code is cut out of client.html and run in a bare vm; no browser. */
const src = pageScript();
const between = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i > 0 && j > i, 'page markers: ' + a.slice(0, 40)); return src.slice(i, j); };
const code = [
  "const isN = (v) => typeof v === 'number' && Number.isFinite(v);",
  between('  const stepNow = ', '  const empty = '),
  between('  const dowOfDay = ', '  const monthLabel = '),
  between('  function wc() {', '  /* groups that apply'),
  between('  function gids() {', '  const stepNow = ')
].join('\n');
function pageApi(state, today) {
  const ctx = vm.createContext({ S: state, TODAY: today, DAYF: ['월요일', '화요일', '수요일', '목요일', '금요일', '토요일', '일요일'], Math, Array, Object });
  vm.runInContext(code + '\nthis.api = { slotsG, stepNow, timesOn, closedOn, gids, getG: (id) => S.g[id] };', ctx);
  return ctx.api;
}
const tm = (s) => { const m = /^(\d\d):(\d\d)$/.exec(s); return +m[1] * 60 + +m[2]; };
const fmt = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
/* the page's model from a (validated) server proposal: what fromProposal() builds, for the fields the slot maths reads */
function model(p) {
  const g = {}; ['a', 'wd', 'we', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6'].forEach((id) => { g[id] = { start: '', last: '', breaks: [] }; });
  Object.keys(p.hours.groups).forEach((id) => { const x = p.hours.groups[id]; g[id] = { start: tm(x.start), last: tm(x.last), breaks: x.breaks.map((b) => ({ s: tm(b.start), e: b.end === '24:00' ? 1440 : tm(b.end) })) }; });
  return {
    hasClosed: p.closed.has, rules: p.closed.rules.map((r) => ({ freq: r.freq, nth: r.nth === null ? '' : r.nth, dow: r.dow })),
    dates: p.closed.dates.map((d) => ({ kind: d.kind, d: d.date, l: d.label })), mode: p.hours.mode, g, step: p.hours.stepMin,
    gap: Number.isInteger(p.gapMin) ? p.gapMin : '', dur: p.visitMin, cap: p.capacity, comp: p.companions
  };
}
const FIX = (() => {
  const a = good(); a.hours.groups.a = { start: '10:00', last: '16:00', breaks: [{ start: '12:00', end: '13:00' }] };
  const b = clone(a); b.hours.stepMin = 60; b.visitMin = 90;
  const c = clone(a); c.gapMin = 15; c.visitMin = 60;
  const d = clone(a); d.gapMin = 0; d.visitMin = 30; d.hours.groups.a = { start: '09:00', last: '20:00', breaks: [{ start: '12:00', end: '14:00' }, { start: '18:00', end: '20:00' }] };
  const e = clone(a); e.hours = { mode: 'wk', stepMin: 30, groups: { wd: { start: '10:00', last: '12:00', breaks: [] }, we: { start: '13:00', last: '15:00', breaks: [{ start: '14:00', end: '14:30' }] } } };
  const f = clone(a); f.closed = { has: 'yes', rules: [{ freq: 'weekly', nth: null, dow: 5 }, { freq: 'weekly', nth: null, dow: 6 }, { freq: 'monthly', nth: 2, dow: 2 }, { freq: 'monthly', nth: 5, dow: 4 }], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [{ kind: 'once', date: '2026-12-23', label: '' }, { kind: 'monthly', date: '2026-01-05', label: '' }, { kind: 'yearly', date: '2026-01-01', label: '' }] };
  const g = clone(a); g.hours = { mode: 'day', stepMin: 30, groups: { d0: { start: '10:00', last: '11:00', breaks: [] }, d1: { start: '11:00', last: '12:00', breaks: [] }, d2: { start: '12:00', last: '13:00', breaks: [] }, d3: { start: '13:00', last: '14:00', breaks: [] }, d4: { start: '14:00', last: '15:00', breaks: [] }, d5: { start: '15:00', last: '16:00', breaks: [] } } }; g.closed.rules = [{ freq: 'weekly', nth: null, dow: 6 }];
  return { a, b, c, d, e, f, g };
})();

test('PARITY: the page start times equal the server generator for every fixture (step, rest, several breaks)', () => {
  for (const [name, p] of Object.entries(FIX)) {
    const v = V.validate(p, NOW); assert.equal(v.ok, true, name + ' ' + JSON.stringify(v.errors));
    const api = pageApi(model(v.value), '2026-12-17');
    assert.equal(api.stepNow(), V.stepOf(v.value), name + ' step');
    for (const id of Object.keys(v.value.hours.groups)) {
      const server = S.startsOf(v.value, v.value.hours.groups[id]);
      const page = Array.from(api.slotsG(api.getG(id))).map(fmt);
      assert.deepEqual(page, server, name + ' group ' + id);
    }
  }
});

test('PARITY: a month on the page (closed rules, nth weekdays, dates, per-day hours) gives the server\'s dates and times for 4 weeks', () => {
  for (const [name, p] of Object.entries(FIX)) {
    const v = V.validate(p, NOW); assert.equal(v.ok, true, name);
    const api = pageApi(model(v.value), '2026-12-17');
    const gen = S.generate(v.value, { from: '2026-12-17', now: Date.parse('2026-12-17T00:00:00+09:00') , days: 28, maxTimed: 5000 });
    const server = {}; gen.slots.forEach((s) => { (server[s.slice(0, 10)] = server[s.slice(0, 10)] || []).push(s.slice(11)); });
    for (let i = 0; i < 28; i++) {
      const day = V.addDays('2026-12-17', i), page = Array.from(api.timesOn(day)).map(fmt);
      assert.deepEqual(page, server[day] || [], name + ' ' + day);
    }
  }
});

test('PARITY: days before today have no times on the page, and the page\'s "today" is Korea\'s day (2026-12-31T16:00Z is 1 January in Seoul)', () => {
  const v = V.validate(FIX.a, NOW).value, api = pageApi(model(v), '2026-12-17');
  assert.equal(api.timesOn('2026-12-16').length, 0);
  assert.ok(api.timesOn('2026-12-17').length > 0);
  const t = between('const todayKst = () => {', 'const TODAY');
  const RealDate = Date;
  class Fake extends RealDate { constructor(...a) { if (a.length) super(...a); else super('2026-12-31T16:00:00Z'); } }
  const ctx = vm.createContext({ Date: Fake, isoOk: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) });
  vm.runInContext(t + '\nthis.r = todayKst();', ctx);
  assert.equal(ctx.r, '2027-01-01');
});

test('PAGE: legacy proposals (no gapMin, wk and day modes, 5-minute breaks, stepMin 60) still load: gap stays "", step rules, groups are not flattened', () => {
  const stepOfPage = (gap, dur, step) => pageApi({ gap, dur, step, g: {}, rules: [], dates: [], hasClosed: 'no', mode: 'all' }, '2026-12-17').stepNow();
  assert.equal(stepOfPage('', 60, 60), 60); assert.equal(stepOfPage('', 60, 30), 30);
  assert.equal(stepOfPage(15, 60, 30), 75); assert.equal(stepOfPage(0, 90, 30), 90);
  assert.equal(stepOfPage(15, '', 30), 30, 'no visit length yet: the old interval');
  const t = src;
  assert.match(t, /s\.gap = isN\(p\.gapMin\) && p\.gapMin >= 0 && p\.gapMin <= 30 \? p\.gapMin : '';/);
  assert.match(t, /if \(isN\(S\.gap\)\) out\.gapMin = S\.gap;/);
  assert.match(t, /if \(o\.gap === undefined\) S\.gap = '';/);
});

test('PAGE: the new state is accepted, the accept / no-visit / request-change calls go only to the visit-hours routes with a version', () => {
  assert.match(src, /\['open', 'sent', 'change_requested', 'returned', 'confirmed', 'staff_changed'\]\.indexOf\(b\.state\) < 0/);
  assert.match(src, /post\('\/accept', \{ version: srv \? srv\.version : 0 \}\)/);
  assert.match(src, /post\('\/no-visit', \{ version: srv\.version, noVisit: srv\.visitNeeded !== false \}\)/);
  assert.match(src, /else if \(st === 'staff_changed'\) \{ S\.locked = true; S\.status = 'staffchanged';/);
});
