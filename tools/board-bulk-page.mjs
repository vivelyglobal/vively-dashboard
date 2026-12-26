/* The Creator status board, multi-select and bulk move, in a real browser against a fake API (research/pm-next/289).

   FAKE DATA ONLY: the seed workspace (tools/seed.mjs) plus 100 made-up creators (@fake_000 ...) on its first campaign.
   Nothing here talks to Notion, the website or a real server: /api/notion/status and /api/workspace are answered by
   this file and every call to them is counted.

   Run:  node tools/seed.mjs > tmp/seed.json && node tools/board-bulk-page.mjs
   Browser: PW_CHROME=<path to a Chromium or Chrome binary> (default /opt/pw-browsers/chromium).
   Screenshots (optional): SHOTS=<folder>. */

import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '';
const errs = [];
const ok = (n, cond, extra) => {
  if (cond) console.log('ok   ' + n + (extra ? '   ' + extra : ''));
  else { console.log('FAIL ' + n + (extra ? '   ' + extra : '')); errs.push(n); }
};

/* ---- the fake workspace ---- */
function fixture(notion) {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp/seed.json'), 'utf8'));
  const db = seed.db, cp = db.campaigns[0];
  if (!notion) { cp.source = 'Excel'; delete cp.notionDatabaseId; delete cp.notionMapping; }
  for (let i = 0; i < 100; i++) {
    const id = 'fk' + String(i).padStart(3, '0'), group = i < 70 ? 'applied' : i < 80 ? 'vively' : i < 90 ? 'brand' : 'rejected';
    db.creators.push({ id, handle: '@fake_' + String(i).padStart(3, '0'), name: 'Sample Creator ' + String(i).padStart(3, '0'), platform: 'Instagram',
      followers: 1000 + i * 37, er: 3, avgViews: 1000, categories: [], country: 'Korea', source: 'Fixture', tags: [], notes: '' });
    const p = { id: 'p-' + id, campaignId: cp.id, creatorId: id, source: 'Fixture', fee: 0, content: null, dropReason: null,
      notionPageId: i % 2 === 0 ? '20000000-0000-4000-8000-' + String(i).padStart(12, '0') : undefined };
    if (group === 'applied') { p.stage = 'shortlisted'; p.importedStatus = 'Waiting Approval'; }
    else if (group === 'vively') { p.stage = 'confirmed'; p.importedStatus = 'Vively confirmed'; p.adminDecision = 'vively-accepted'; p.confirmedAt = '2026-12-01'; }
    else if (group === 'brand') { p.stage = 'confirmed'; p.importedStatus = 'Brand accepted'; p.adminDecision = 'brand-accepted'; p.confirmedAt = '2026-12-01'; }
    else { p.stage = 'dropped'; p.importedStatus = 'Rejected'; p.dropReason = 'Rejected'; p.adminDecision = 'rejected'; }
    db.participants.push(p);
  }
  return { db, cp: cp.id };
}

async function serve(notion) {
  const { db, cp } = fixture(notion);
  const app = express();
  const calls = { notion: [], workspace: 0 };
  app.use(express.json({ limit: '20mb' }));
  app.get('/api/me', (q, r) => r.json({ user: { email: 'fixture@example.test', name: 'Harness' }, staff: true }));
  let WS = { db, settings: {}, savedAt: new Date().toISOString(), revision: 1 };
  app.get('/api/workspace', (q, r) => r.json({ ok: true, data: WS }));
  app.post('/api/workspace', (q, r) => { calls.workspace++; WS = { ...WS, db: (q.body || {}).db || WS.db, revision: WS.revision + 1 }; r.json({ ok: true, savedAt: new Date().toISOString(), revision: WS.revision }); });
  app.post('/api/notion/status', (q, r) => { calls.notion.push(q.body); r.json({ ok: true }); });
  app.use(express.static(ROOT));
  app.get('*', (q, r) => r.sendFile(path.join(ROOT, 'index.html')));
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  return { srv, cp, calls, base: 'http://127.0.0.1:' + srv.address().port };
}

const browser = await chromium.launch({ executablePath: process.env.PW_CHROME || '/opt/pw-browsers/chromium' });

async function open(s, width, opts) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 500 ? 800 : 1000 }, colorScheme: (opts && opts.dark) ? 'dark' : 'light', reducedMotion: 'reduce' });
  await ctx.addInitScript((dark) => {
    localStorage.setItem('vively-auth-user-v1', JSON.stringify({ email: 'fixture@example.test', name: 'K' }));
    if (dark) localStorage.setItem('vively-theme', 'dark');
  }, !!(opts && opts.dark));
  const p = await ctx.newPage();
  const pageErrors = [];
  p.on('pageerror', (e) => pageErrors.push(e.message));
  await p.goto(s.base + '/#/blank'); await p.goto(s.base + '/#/campaigns/' + s.cp + '/roster'); await p.waitForSelector('.cv-status-board', { timeout: 15000 });
  if (opts && opts.dark) await p.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  /* count the calls that matter; the wrappers call straight through */
  await p.evaluate(() => {
    window.__c = { persistNow: 0, persist: 0, render: 0, save: 0 };
    const w = (name, f) => { const o = window[name]; window[name] = function () { f(arguments); return o.apply(this, arguments); }; };
    w('persist', (a) => { window.__c.persist++; if (a[0] === true) window.__c.persistNow++; });
    w('render', () => { window.__c.render++; });
    w('serverSave', () => { window.__c.save++; });
  });
  return { ctx, p, pageErrors };
}
const counts = (p) => p.evaluate(() => ({ ...window.__c }));
const reset = (p) => p.evaluate(() => { window.__c = { persistNow: 0, persist: 0, render: 0, save: 0 }; });
const colCount = (p, k) => p.$$eval('[data-board-status="' + k + '"] .cv-status-card', (c) => c.length);
const tick = (p, nth, col) => p.click('[data-board-status="' + col + '"] .cv-status-card:nth-of-type(' + nth + ') input[data-board-pick]');
const barText = (p) => p.textContent('[data-bulk-count]');
const barShown = (p) => p.$eval('[data-bulk-bar]', (e) => !e.hidden && getComputedStyle(e).display !== 'none');
const statusOf = (p, handle) => p.evaluate((h) => { const c = DB.creators.find((x) => x.handle === h); const x = DB.participants.find((q) => q.creatorId === c.id); return [x.adminDecision || '', x.importedStatus, x.stage].join('|'); }, handle);

/* ============ A. selecting does not draw the board again; header boxes; cap; Escape; Clear ============ */
{
  const s = await serve(false);
  const { ctx, p, pageErrors } = await open(s, 1440);
  const total = { applied: await colCount(p, 'applied'), vively: await colCount(p, 'vively'), brand: await colCount(p, 'brand'), rejected: await colCount(p, 'rejected') };
  ok('the board has four columns and the fake creators in them', total.applied >= 70 && total.vively >= 10 && total.brand >= 10 && total.rejected >= 10, JSON.stringify(total));
  ok('every card has a tick box named after the creator', await p.$$eval('.cv-status-card', (cs) => cs.every((c) => /^Select .+/.test(c.querySelector('[data-board-pick]').getAttribute('aria-label')))));
  ok('every column header has a select-all box named with its count', await p.$$eval('[data-board-all]', (bs) => bs.length === 4 && bs.every((b) => /^Select all in .+ \(\d+\)$/.test(b.getAttribute('aria-label')))));
  ok('no bar before anything is ticked', !(await barShown(p)));

  await p.evaluate(() => { document.querySelector('.cv-status-board').__mark = 1; document.querySelector('[data-board-status="vively"] .cv-status-card').__mark = 1; });
  await reset(p);
  await tick(p, 1, 'vively'); await tick(p, 2, 'vively');
  ok('ticking shows the bar with the count', (await barShown(p)) && (await barText(p)) === '2 selected', await barText(p));
  ok('ticking did not draw the board again (same nodes, no render, no save, no persist)',
    await p.evaluate(() => document.querySelector('.cv-status-board').__mark === 1 && document.querySelector('[data-board-status="vively"] .cv-status-card').__mark === 1)
    && JSON.stringify(await counts(p)) === JSON.stringify({ persistNow: 0, persist: 0, render: 0, save: 0 }), JSON.stringify(await counts(p)));
  ok('the ticked cards are marked', (await p.$$('.cv-status-card.is-selected')).length === 2);
  ok('the live region says how many', (await p.textContent('[data-bulk-live]')) === '2 selected');
  ok('the column box is half-way (indeterminate), not checked', await p.$eval('[data-board-all="vively"]', (b) => b.indeterminate && !b.checked));
  ok('Move is off until a status is chosen', await p.$eval('[data-bulk-go]', (b) => b.disabled));

  await p.click('[data-board-all="vively"]');
  ok('select all in a column ticks every card in that column only', (await p.$$('.cv-status-card.is-selected')).length === total.vively && (await barText(p)) === total.vively + ' selected', await barText(p));
  ok('the column box is now checked, not indeterminate', await p.$eval('[data-board-all="vively"]', (b) => b.checked && !b.indeterminate));
  await p.click('[data-board-all="vively"]');
  ok('clicking it again unticks the column and hides the bar', (await p.$$('.cv-status-card.is-selected')).length === 0 && !(await barShown(p)));

  await p.click('[data-board-all="applied"]');
  ok('select all in a column of ' + total.applied + ' stops at the cap of 50', (await barText(p)) === '50 selected', await barText(p));
  ok('and says so', /Limit reached: up to 50/.test(await p.textContent('[data-bulk-live]')), await p.textContent('[data-bulk-live]'));
  ok('the column box is indeterminate at the cap', await p.$eval('[data-board-all="applied"]', (b) => b.indeterminate));
  await p.click('[data-board-all="brand"]');
  ok('at the cap another column cannot be added', (await barText(p)) === '50 selected');
  ok('a single card cannot be added past the cap, and its box un-ticks itself', await (async () => {
    const box = await p.$('[data-board-status="rejected"] input[data-board-pick]'); await box.click();
    return (await box.isChecked()) === false && (await barText(p)) === '50 selected';
  })());
  await p.keyboard.press('Escape');
  ok('Escape clears the selection', !(await barShown(p)) && (await p.$$('.cv-status-card.is-selected')).length === 0 && (await p.textContent('[data-bulk-live]')) === 'Selection cleared');
  await tick(p, 1, 'brand'); await p.click('[data-bulk-clear]');
  ok('Clear clears the selection', !(await barShown(p)));

  /* leaving the board drops the selection */
  await tick(p, 1, 'brand');
  await p.goto(s.base + '/#/campaigns/' + s.cp + '/overview'); await p.waitForTimeout(400);
  await p.goto(s.base + '/#/campaigns/' + s.cp + '/roster'); await p.waitForSelector('.cv-status-board');
  ok('leaving the board and coming back starts with nothing ticked', (await p.$$('.cv-status-card.is-selected')).length === 0 && !(await barShown(p)));

  /* a filter redraw keeps what was ticked */
  await tick(p, 1, 'brand');
  await p.selectOption('[data-roster-sort]', 'followers'); await p.waitForTimeout(200);
  ok('changing the table filter keeps the ticks', (await barText(p)) === '1 selected' && (await p.$$('.cv-status-card.is-selected')).length === 1);
  ok('no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close(); s.srv.close();
}

/* ============ B. bulk move: confirmation, one persist, one render, one save; exactly the ticked creators ============ */
{
  const s = await serve(false);
  const { ctx, p, pageErrors } = await open(s, 1440);
  const before = await p.evaluate(() => JSON.stringify(DB.participants));
  await tick(p, 1, 'applied'); await tick(p, 2, 'applied'); await tick(p, 3, 'applied'); await tick(p, 1, 'rejected');
  const handles = await p.$$eval('.cv-status-card.is-selected', (cs) => cs.map((c) => c.querySelector('a').textContent));
  await p.selectOption('[data-bulk-status]', 'brand');
  await reset(p);
  await p.click('[data-bulk-go]');
  const dlg = await p.textContent('dialog.cv-status-confirm');
  ok('the confirmation names the count and the target', /Move 4 creators\?/.test(dlg) && /Brand accepted/.test(dlg), dlg.replace(/\s+/g, ' ').slice(0, 200));
  ok('and where they come from', /From Applied \(3\), Rejected \(1\)\./.test(dlg), dlg.replace(/\s+/g, ' '));
  ok('a non-Notion campaign has no Notion warning', !/Notion/.test(dlg));
  await p.click('dialog.cv-status-confirm button[value="no"]'); await p.waitForTimeout(100);
  ok('No changes nothing and keeps the ticks', (await p.evaluate(() => JSON.stringify(DB.participants))) === before && (await barText(p)) === '4 selected' && JSON.stringify(await counts(p)) === JSON.stringify({ persistNow: 0, persist: 0, render: 0, save: 0 }), JSON.stringify(await counts(p)));
  await p.click('[data-bulk-go]');
  const postsBefore = s.calls.workspace;
  await p.click('dialog.cv-status-confirm button[value="yes"]');
  await p.waitForFunction(() => window.__c.render >= 1 && window.__c.save >= 1); await p.waitForTimeout(500);
  const c = await counts(p);
  await p.waitForTimeout(2600); /* past the 2 s autosave timer that a redraw arms: it must find nothing new to send */
  ok('one persist now, one render, one server save for 4 creators', c.persistNow === 1 && c.render === 1 && c.save === 1, JSON.stringify(c));
  ok('the server got exactly one workspace save for the move (after the autosave timer too)', s.calls.workspace - postsBefore === 1, String(s.calls.workspace - postsBefore));
  ok('no call to Notion for a campaign that is not from Notion', s.calls.notion.length === 0);
  ok('the four ticked creators are Brand accepted', (await Promise.all(handles.map((h) => statusOf(p, h)))).every((x) => x === 'brand-accepted|Brand accepted|confirmed'), handles.join(','));
  const changed = await p.evaluate((b) => { const was = JSON.parse(b); return DB.participants.filter((x, i) => JSON.stringify(x) !== JSON.stringify(was[i])).length; }, before);
  ok('no other creator changed', changed === 4, String(changed));
  ok('the selection is cleared and the board shows the new counts', !(await barShown(p)) && (await colCount(p, 'brand')) >= 14);
  ok('no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close(); s.srv.close();
}

/* ============ C. a Notion campaign: the confirmation says Notion is also updated, once per row, one render ============ */
{
  const s = await serve(true);
  const { ctx, p, pageErrors } = await open(s, 1440);
  await tick(p, 1, 'applied'); await tick(p, 2, 'applied'); await tick(p, 3, 'applied'); await tick(p, 4, 'applied'); await tick(p, 5, 'applied'); await tick(p, 6, 'applied');
  const linked = await p.evaluate(() => [...document.querySelectorAll('.cv-status-card.is-selected a')].map((a) => DB.creators.find((c) => c.handle === a.textContent)).map((cr) => DB.participants.find((q) => q.creatorId === cr.id)).filter((q) => q.notionPageId).length);
  await p.selectOption('[data-bulk-status]', 'brand'); await reset(p);
  await p.click('[data-bulk-go]');
  const dlg = (await p.textContent('dialog.cv-status-confirm')).replace(/\s+/g, ' ');
  ok('the confirmation says Notion is also updated, with the count', new RegExp('updates the status in Notion for up to ' + linked + ' creators').test(dlg) && linked > 0, dlg);
  await p.click('dialog.cv-status-confirm button[value="yes"]');
  await p.waitForFunction((n) => window.__c.render >= 1, 0); await p.waitForTimeout(1500);
  const c = await counts(p);
  ok('one render, one persist now', c.render === 1 && c.persistNow === 1, JSON.stringify(c));
  ok('Notion was written once for each linked row, none for others', s.calls.notion.length === linked, s.calls.notion.length + ' of ' + linked);
  ok('server saves: the move, plus one more because Notion changed rows (2 at most)', c.save === 2 && s.calls.workspace <= 2, JSON.stringify(c) + ' posts ' + s.calls.workspace);
  ok('no page errors', pageErrors.length === 0, pageErrors.join('; '));

  /* single move is unchanged: its own confirmation, one persist and render per move */
  await reset(p);
  const handle = await p.$eval('[data-board-status="applied"] .cv-status-card a', (a) => a.textContent);
  await p.selectOption('[data-board-status="applied"] .cv-status-card [data-board-move]', 'rejected');
  ok('a single move still asks "Move creator?"', /Move creator\?/.test(await p.textContent('dialog.cv-status-confirm')));
  await p.click('dialog.cv-status-confirm button[value="yes"]'); await p.waitForTimeout(800);
  ok('and moves that one creator to Rejected', (await statusOf(p, handle)) === 'rejected|Rejected|dropped', await statusOf(p, handle));
  await ctx.close(); s.srv.close();
}

/* ============ D. keyboard, 44px hit areas, phone, dark, screenshots ============ */
for (const [width, dark] of [[1440, false], [1440, true], [390, false], [390, true]]) {
  const s = await serve(false);
  const { ctx, p } = await open(s, width, { dark });
  const tag = width + (dark ? '-dark' : '-light');
  await p.click('[data-board-all="vively"]');
  await p.selectOption('[data-bulk-status]', 'brand');
  const hit = await p.$eval('[data-board-status="vively"] .cv-status-card .cv-pick', (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  ok(tag + ': the tick box hit area is 44 by 44', hit[0] === 44 && hit[1] === 44, hit.join('x'));
  const headHit = await p.$eval('[data-board-status="vively"] header .cv-pick', (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
  ok(tag + ': the header box hit area is 44 by 44', headHit[0] === 44 && headHit[1] === 44, headHit.join('x'));
  await p.$eval('[data-board-status="vively"]', (e) => e.scrollIntoView({ block: 'start' })); await p.waitForTimeout(150);
  const bar = await p.$eval('[data-bulk-bar]', (e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), vh: innerHeight, vw: innerWidth }; });
  ok(tag + ': the bar is inside the window (sticky)', bar.bottom <= bar.vh && bar.top >= 0 && bar.left >= 0 && bar.right <= bar.vw, JSON.stringify(bar));
  const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  ok(tag + ': no sideways scroll on the page', over <= 0, String(over));
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, 'board-' + tag + '.png') }); }
  await ctx.close(); s.srv.close();
}

await browser.close();
console.log(errs.length ? '\n' + errs.length + ' FAILED' : '\nall ok');
process.exit(errs.length ? 1 : 0);
