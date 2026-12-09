/* website-section/section.js: the labelling and comparison rules behind the
   Overview. Pure functions only; the screens themselves are checked in a
   browser. The website sends the series already counted (30 days, 12 weeks,
   12 months, Korea time); the page only chooses and labels them, and formats
   dates from the string so the browser's time zone cannot shift a day. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ws = require('../website-section/section.js');
const { ROUTE_OK, chartPoints, periodFigure, deltaText, fmtDate, fmtShort, monthName, esc, buildQuery, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS, USERNAME_RE } = ws._t;

const dayStr = (i) => new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10);     /* Nov 4 .. Dec 3 */
const daily = Array.from({ length: 30 }, (_, i) => ({ date: dayStr(i), count: i === 29 ? 7 : i === 28 ? 2 : i }));
const weekly = Array.from({ length: 12 }, (_, i) => ({ weekStart: new Date(Date.UTC(2026, 8, 14 + 7 * i)).toISOString().slice(0, 10), count: i }));
const monthly = Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}`, count: 10 + i }));
const S = { today: 7, thisWeek: 14, thisMonth: 14, daily, weekly, monthly };

test('chart points: 14 days, 12 weeks, 6 months, labelled from the date strings', () => {
  const d = chartPoints(S, 'day'), w = chartPoints(S, 'week'), m = chartPoints(S, 'month');
  assert.equal(d.length, 14); assert.equal(d[13].label, 'Dec 3'); assert.equal(d[13].v, 7);
  assert.equal(w.length, 12); assert.equal(w[0].label, 'Wk Sep 14');
  assert.equal(m.length, 6); assert.deepEqual(m.map((x) => x.label), ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']); assert.equal(m[5].v, 21);
});

test('a day is compared with yesterday', () => {
  assert.deepEqual(periodFigure(S, 'day'), { now: 7, text: '+5 vs yesterday' });
  assert.equal(deltaText(1, 4), '-3 vs yesterday');
  assert.equal(deltaText(2, 2), '0 vs yesterday');
  assert.equal(deltaText(2, null), 'no earlier data to compare');
});

test('a week or month is shown beside the previous WHOLE one, never as a change (it is not finished)', () => {
  const w = periodFigure(S, 'week'), m = periodFigure(S, 'month');
  assert.equal(w.now, 14); assert.equal(w.text, 'last week (whole): 10');
  assert.equal(m.now, 14); assert.equal(m.text, 'last month (whole): 20');
  assert.equal(periodFigure({ ...S, daily: [{ date: '2026-12-03', count: 1 }] }, 'day').text, 'no earlier data to compare');
  assert.equal(periodFigure({ ...S, weekly: [weekly[0]] }, 'week').text, 'no earlier data to compare');
});

test('dates are formatted from the string, never through the browser time zone', () => {
  assert.equal(fmtDate('2026-12-01'), 'Dec 1, 2026');
  assert.equal(fmtDate(''), '—'); assert.equal(fmtDate('garbage'), '—');
  assert.equal(fmtShort('2026-01-31'), 'Jan 31'); assert.equal(monthName('2026-02'), 'Feb'); assert.equal(monthName('x'), '');
});

test('esc: the five characters that matter, and null', () => {
  assert.equal(esc(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(esc(null), '');
});

test('queries sent to the dashboard server: sorted, empty values left out, values encoded', () => {
  assert.equal(buildQuery({ sort: 'a', page: 2, status: '', includeTest: undefined, username: null }), 'page=2&sort=a');
  assert.equal(buildQuery({ username: 'a b&c' }), 'username=a%20b%26c');
  assert.equal(buildQuery({}), '');
});

test('tabs are exactly the statuses the website accepts, and every one has a label and a word', () => {
  const camp = TABS.campaigns.map((t) => t[0]).filter((k) => k !== 'all');
  assert.deepEqual(camp.slice().sort(), ['approved', 'archived', 'application_closed', 'completed', 'draft', 'in_progress', 'legacy', 'pending_review', 'published', 'rejected', 'revision_requested'].sort());
  for (const k of camp) assert.ok(CAMPAIGN_STATUS[k], k);
  const app = TABS.applications.map((t) => t[0]).filter((k) => k !== 'all');
  assert.deepEqual(app.slice().sort(), ['applied', 'approved', 'confirmed', 'done', 'pending', 'rejected', 'selected', 'shortlisted', 'under_review', 'withdrawn'].sort());
  for (const k of app) assert.ok(APPLICATION_STATUS[k], k);
  assert.equal(TABS.creators, undefined, 'no creator tabs: the website cannot filter creators by status');
});

test('the username filter accepts what the website accepts and nothing else', () => {
  for (const ok of ['a', 'sample_creator_001', 'a.b_c9']) assert.ok(USERNAME_RE.test(ok), ok);
  for (const bad of ['', 'Upper', 'has space', 'a'.repeat(31), '$ne', 'a-b', 'é']) assert.ok(!USERNAME_RE.test(bad), bad);
});

test('the one link target built from data-adjacent code is limited to fixed internal routes', () => {
  for (const ok of ['#/website/applications', '#/website/campaigns', '#/website/creators', '#/website/overview']) assert.ok(ROUTE_OK.test(ok), ok);
  for (const bad of ['javascript:alert(1)', '"><img src=x onerror=1>', '#/website/applications"onmouseover="x', 'https://evil.example.invalid', '#/website/approval', '#/website/campaigns/x']) assert.ok(!ROUTE_OK.test(bad), bad);
});

test('without the server saying yes, the menu entry stays hidden (allowed() is false before any answer)', () => {
  assert.equal(ws.allowed(), false);
});
