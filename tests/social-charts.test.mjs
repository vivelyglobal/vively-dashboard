/* The Social charts: nothing hostile survives as markup, a comparison appears
   only when there really is a month to compare, and a number nobody read is
   never drawn as zero. All data is made up. */

import './helpers/browser-shim.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../src/views/socialOverview.js';
import { lineChart } from '../src/charts/index.js';

const NOW = Date.parse('2026-12-10T00:00:00Z');
const BAD = '<img src=x onerror=1>"';
const post = (o) => Object.assign({ deliverableId: 'd', sheetCampaignId: 'A', platform: 'Instagram', postedDate: '2026-11-05',
  views: 100, likes: 10, er: 5, creator: { handle: '@fixture', platform: 'Instagram' }, flags: {} }, o);
const state = (posts, extra) => Object.assign({}, V.PERF, {
  status: {}, problem: null, loading: null, campaign: '', platform: '', period: 'all',
  snapResp: { snapshot: { posts, campaigns: [{ sheetCampaignId: 'A', name: 'Fixture A', match: {} }], needsMatch: [] } }
}, extra);
const page = (posts, extra) => V.perfHtml(state(posts, extra), { nowMs: NOW, dash: [] });

test('every shared chart escapes a hostile label', () => {
  const items = [BAD, 'b', 'c'].map((label, i) => ({ label, value: 10 - i }));
  for (const h of [V.sxBarsHtml([{ label: BAD, value: 1, text: BAD, note: BAD, attr: 'data-x', key: BAD }]),
    V.sxDonutHtml(items, 'views'), V.sxRadarHtml(items, BAD, 'views'),
    V.sxGaugeHtml(2, BAD, { label: BAD, value: 1 }, { label: BAD, value: 1 }), V.sxCard('x', BAD, BAD, '')]) {
    assert.ok(!h.includes('<img'), h.slice(0, 120));
    assert.ok(h.includes('&lt;img'));
  }
});

test('radar needs three categories with a number, otherwise bars', () => {
  const two = V.sxRadarHtml([{ label: 'a', value: 5 }, { label: 'b', value: 3 }, { label: 'c', value: null }], 'Market', 'views');
  assert.ok(!two.includes('sx-radar') && two.includes('sx-bars') && two.includes('not read'));
  const three = V.sxRadarHtml([{ label: 'a', value: 5 }, { label: 'b', value: 3 }, { label: 'c', value: 1 }], 'Market', 'views');
  assert.ok(three.includes('sx-radar') && three.includes('View as table') && !three.includes('NaN'));
});

test('empty donut, gauge and radar say so and draw nothing', () => {
  for (const h of [V.sxDonutHtml([{ label: 'a', value: null }], 'views'), V.sxGaugeHtml(0, 'posts', {}, {}), V.sxRadarHtml([], 'Market', 'views')]) {
    assert.ok(h.includes('sx-none') && !h.includes('<svg'));
  }
});

test('the month change compares the last whole month with the one before', () => {
  const h = page([post({ views: 150 }), post({ deliverableId: 'e', postedDate: '2026-10-05', views: 100 }),
    post({ deliverableId: 'f', postedDate: '2026-12-02', views: 9999 })]);
  assert.match(h, /▲ Up 50%<\/span> posted in Nov \(150\) vs Oct \(100\)/);
});

test('no previous month, an unread month or a date filter leaves the comparison off', () => {
  assert.ok(!page([post()]).includes('sx-vs'));
  const unread = page([post(), post({ deliverableId: 'e', postedDate: '2026-10-05', views: null, likes: null, er: null })]);
  assert.ok(!/posted in Nov \([\d,]+\) vs Oct \(0\)/.test(unread));
  const both = [post(), post({ deliverableId: 'e', postedDate: '2026-10-05' })];
  assert.ok(page(both).includes('sx-vs'));
  assert.ok(!page(both, { period: '90' }).includes('sx-vs'));
});

test('live section: ranked campaigns, reactions, platform share and gauge are drawn from the snapshot', () => {
  const h = page([post({ comments: 3 })]);
  for (const t of ['Top campaigns', 'Reactions', 'Views by platform', 'Posts tracked']) assert.ok(h.includes('<h4>' + t + '</h4>'), t);
  assert.ok(h.includes('data-pf-open="A"'));
  assert.ok(h.includes('not read'), 'saves were never read');
  const none = page([post({ views: null, likes: null, er: null })]);
  assert.ok(none.includes('No views to rank yet') && none.includes('Posts by platform') && none.includes('No reactions read yet'));
});

test('a null in a line is a gap, not a zero', () => {
  const made = [];
  const node = (tag) => ({ tag, attrs: {}, style: {}, children: [], innerHTML: '', textContent: '', classList: { add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(c) { this.children.push(c); return c; }, addEventListener() {} });
  const keep = { c: document.createElement, n: document.createElementNS };
  document.createElement = node;
  document.createElementNS = (ns, tag) => { const n = node(tag); made.push(n); return n; };
  try {
    const mount = Object.assign(node('div'), { clientWidth: 360 });
    lineChart(mount, { labels: ['2026-11-01', '2026-11-02', '2026-11-03'], fit: true,
      series: [{ name: 'Views', values: [10, null, 30], color: 'green', area: true }] });
  } finally { document.createElement = keep.c; document.createElementNS = keep.n; }
  const line = made.find((n) => n.attrs.class === 'serieline');
  assert.equal((line.attrs.d.match(/M/g) || []).length, 2);
  assert.ok(!line.attrs.d.includes('L'), 'the gap is not bridged');
  assert.equal(made.filter((n) => n.tag === 'circle' && n.attrs.r === '3').length, 2, 'lone points stay visible');
  assert.ok(made.find((n) => n.tag === 'svg').attrs.viewBox.startsWith('0 0 360 '));
});
