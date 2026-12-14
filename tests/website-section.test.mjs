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
const { ROUTE_OK, chartPoints, monthChange, share, trendPoints, monthCard, activeCard, nationalityBody, radarBody, donutBody, halfBody, overviewHtml, fmtDate, fmtShort, monthName, esc, buildQuery, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS, USERNAME_RE } = ws._t;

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

test('the top cards compare the last WHOLE month with the one before, never the unfinished one', () => {
  assert.deepEqual(monthChange(S), { month: 'Nov', value: 20, prevMonth: 'Oct', prev: 19, dir: 'up', pct: 5 });
  const m = (a, b) => monthChange({ monthly: [{ month: '2026-10', count: a }, { month: '2026-11', count: b }, { month: '2026-12', count: 99 }] });
  assert.equal(m(10, 5).dir, 'down'); assert.equal(m(10, 5).pct, 50);
  assert.equal(m(4, 4).dir, 'flat');
  assert.equal(m(0, 3).pct, null, 'no percentage of zero');
  assert.equal(monthChange({ monthly: monthly.slice(0, 2) }), null);
  assert.equal(monthChange(null), null);
  assert.ok(monthCard('New campaigns', null, '').includes('Not available yet'));
  assert.ok(monthCard('New creators', S, '').includes('New creators in Nov'));
  assert.equal(share(0, 0), '0%'); assert.equal(share(1, 500), 'under 1%'); assert.equal(share(1, 4), '25%');
});

test('the trend pairs both series and marks the unfinished period', () => {
  const p = trendPoints({ applications: S, creators: { ...S, monthly: monthly.map((r) => ({ ...r, count: 1 })) } }, 'month');
  assert.equal(p.length, 6); assert.deepEqual(p[5], { label: 'Dec', title: 'Dec (so far)', a: 21, s: 1 });
});

test('a website that has not been updated gives empty states, not errors or made-up figures', () => {
  const html = overviewHtml({ source: 'website', data: { asOfDate: '2026-12-03', includeTest: false, creators: { ...S, total: 40 }, applications: { ...S, total: 50 }, activeCreators: null } });
  for (const text of ['Nationality counts not available yet', 'Region counts not available yet', 'Platform counts not available yet', 'Engagement numbers are not collected yet', 'Not tracked yet', 'Not available yet']) assert.ok(html.includes(text), text);
  assert.ok(!/undefined|NaN/.test(html));
  assert.ok(activeCard({ last30d: 0 }, '').includes('>0<'), 'a tracked zero is a real zero');
});

test('overview widgets: counts are shown, names are escaped, zero data says so', () => {
  const nat = nationalityBody({ items: [['<img>', 5], ['B', 4], ['C', 3], ['D', 2], ['E', 1], ['F', 1], ['G', 1]].map(([name, count]) => ({ name, count })), unrecognised: 3 }, 20);
  assert.ok(!nat.includes('<img>') && nat.includes('&lt;img&gt;'));
  assert.ok(nat.includes('All other countries') && nat.includes('Not given or not recognised'));
  const keys = ['east_asia', 'southeast_asia', 'south_asia', 'europe', 'americas', 'elsewhere'];
  assert.ok(radarBody(keys.map((region) => ({ region, count: 0 }))).body.includes('No recognised nationalities yet'));
  const radar = radarBody(keys.map((region, i) => ({ region, count: i })));
  assert.ok(radar.tools.includes('data-tv="region"') && radar.body.includes('<polygon') && !radar.body.includes('NaN'));
  const donut = donutBody([{ group: 'instagram_only', count: 3 }, { group: 'tiktok_only', count: 0 }, { group: 'other', count: 1 }]);
  assert.ok(donut.includes('Instagram only') && !donut.includes('TikTok only') && donut.includes('75%'));
  assert.ok(donutBody([]).includes('No website campaigns yet'));
  const half = halfBody({ total: 400, daily });
  assert.ok(half.includes('registered creators') && half.includes('Joined in the last 30 days') && !half.includes('NaN'));
  assert.ok(!halfBody({ total: 0, daily: [] }).includes('NaN'));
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
  assert.deepEqual(TABS.creators.map((t) => t[0]), ['directory', 'insights'], 'creator tabs are two views, not status filters');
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
