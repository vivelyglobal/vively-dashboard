/* The Creator status board when a website applicant has no creator record (research/pm-next/290, fix in 291), in a real
   browser against a fake API.

   FAKE DATA ONLY: the seed workspace (tools/seed.mjs) plus made-up website applicants. Nothing here talks to Notion, the
   website or a real server: every /api call is answered by this file.

   Run:  node tools/seed.mjs > tmp/seed.json && node tools/board-move-record-page.mjs
   Browser: PW_CHROME=<path to Chrome or Chromium> (default: Chrome in Program Files, else /opt/pw-browsers/chromium).
   The observed toasts are printed so a person can read them. */

import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const errs = [];
const ok = (n, cond, extra) => {
  if (cond) console.log('ok   ' + n + (extra ? '   ' + extra : ''));
  else { console.log('FAIL ' + n + (extra ? '   ' + extra : '')); errs.push(n); }
};
const say = (label, v) => console.log('     ' + label + ': ' + JSON.stringify(v));
const CHROME = process.env.PW_CHROME || (fs.existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/opt/pw-browsers/chromium');

/* ---- the fake workspace: a website campaign, 3 applicants who have records, 12 who have none, 1 with an unusable handle ---- */
function fixture() {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp/seed.json'), 'utf8'));
  const db = seed.db, cp = db.campaigns[0];
  cp.source = 'website'; cp.websiteCampaignId = 'a1b2c3d4e5f60718293a4b5c'; delete cp.notionDatabaseId; delete cp.notionMapping;
  db.participants = db.participants.filter((p) => p.campaignId !== cp.id);
  const rows = [];
  const add = (i, handle, name, hasRecord) => {
    rows.push({ key: 'k' + i, id: 'a1b2c3d4e5f60718293a' + String(i).padStart(4, '0'), sent: false, canSend: true, submitted: '2026-12-01', status: 'pending',
      fullName: name, instagram: handle, followers: 2000 + i * 11, igUrl: '' });
    if (!hasRecord) return;
    db.creators.push({ id: 'w' + i, handle: '@' + handle, name, platform: 'Instagram', followers: 2000 + i * 11, source: 'Notion form', tags: [], categories: [] });
    db.participants.push({ id: 'pw' + i, campaignId: cp.id, creatorId: 'w' + i, source: 'Notion', stage: 'shortlisted', importedStatus: 'Waiting Approval', fee: 0, content: null });
  };
  for (let i = 0; i < 3; i++) add(i, 'fake_working_' + i, 'Working Fake ' + i, true);
  for (let i = 0; i < 12; i++) add(10 + i, 'fake_missing_' + i, 'Missing Fake ' + i, false);
  add(30, 'bad/handle here!', 'Unusable Fake', false);
  add(31, 'Dup_Fake.', 'Dup Fake', false); /* the record below spells the same handle another way */
  db.creators.push({ id: 'dupx', handle: 'https://www.instagram.com/dup_fake/', name: 'Dup Fake', platform: 'Instagram', followers: 5, source: 'Excel import', tags: [], categories: [] });
  return { db, cp: cp.id, rows };
}

async function serve({ loadDelayMs = 0 } = {}) {
  const { db, cp, rows } = fixture();
  const app = express();
  const calls = { posts: [], gets: 0 };
  app.use(express.json({ limit: '20mb' }));
  app.get('/api/me', (q, r) => r.json({ user: { email: 'fixture@example.test', name: 'Harness' }, staff: true }));
  let WS = { db, settings: {}, savedAt: new Date().toISOString(), revision: 1 };
  app.get('/api/workspace', async (q, r) => { calls.gets++; if (loadDelayMs) await new Promise((x) => setTimeout(x, loadDelayMs)); r.json({ ok: true, data: WS }); });
  app.post('/api/workspace', (q, r) => {
    const b = q.body || {};
    if (!b.revision || b.revision < WS.revision) { calls.posts.push({ conflict: true, rev: b.revision }); return r.status(409).json({ ok: false, error: 'stale', revision: WS.revision }); }
    calls.posts.push({ creators: (b.db.creators || []).length, participants: (b.db.participants || []).length, rev: b.revision });
    WS = { ...WS, db: b.db, revision: WS.revision + 1 }; r.json({ ok: true, savedAt: new Date().toISOString(), revision: WS.revision });
  });
  app.get('/api/campaign-dash/:id/applicants', (q, r) => r.json({ ok: true, rows, truncated: false, selection: { state: 'open', decisions: [] }, booked: [] }));
  app.get('/api/campaign-dash/:id/summary', (q, r) => r.json({ ok: true, selection: { state: 'open', decisions: [] }, booked: [] }));
  app.get('/api/campaign-dash/cards/accepted', (q, r) => r.json({ ok: true, items: [] }));
  app.get('/api/website/campaigns', (q, r) => r.json({ ok: true, data: { items: [], totalPages: 1 } }));
  app.get('/api/booking/campaign/:id', (q, r) => r.json({ ok: true, invites: [] }));
  app.post('/api/notion/status', (q, r) => r.json({ ok: true }));
  app.use(express.static(ROOT));
  app.get('*', (q, r) => r.sendFile(path.join(ROOT, 'index.html')));
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  return { srv, cp, calls, rows, getWS: () => WS, base: 'http://127.0.0.1:' + srv.address().port };
}

const browser = await chromium.launch({ executablePath: CHROME });

async function open(s, { waitBoard = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  await ctx.addInitScript(() => localStorage.setItem('vively-auth-user-v1', JSON.stringify({ email: 'fixture@example.test', name: 'K' })));
  const p = await ctx.newPage();
  const pageErrors = [];
  p.on('pageerror', (e) => pageErrors.push(e.message));
  await p.addInitScript(() => {
    window.__t = [];
    document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => { const t = document.querySelector('#toast'); if (t.textContent) window.__t.push({ text: t.textContent, at: Math.round(performance.now()) }); }).observe(document.querySelector('#toast'), { childList: true, characterData: true, subtree: true }));
  });
  await p.goto(s.base + '/#/blank'); await p.goto(s.base + '/#/campaigns/' + s.cp + '/roster');
  if (waitBoard) {
    await p.waitForSelector('.cv-status-board', { timeout: 15000 });
    await p.waitForFunction(() => document.querySelectorAll('.cv-status-card').length >= 17, null, { timeout: 15000 });
  }
  return { ctx, p, pageErrors };
}
const toasts = (p) => p.evaluate(() => { const o = window.__t.map((x) => x.text); window.__t = []; return o; });
const colOf = (p, name) => p.evaluate((n) => { for (const c of document.querySelectorAll('[data-board-status]')) for (const k of c.querySelectorAll('.cv-status-card')) if (k.querySelector('strong').textContent === n) return c.dataset.boardStatus; return ''; }, name);
const dbOf = (p, h) => p.evaluate((h) => { const k = normHandle(h); const cs = DB.creators.filter((c) => normHandle(c.handle) === k); return { creators: cs.length, participants: DB.participants.filter((x) => cs.some((c) => c.id === x.creatorId)).length, row: cs.map((c) => ({ handle: c.handle, name: c.name, source: c.source, email: c.email, phone: c.phone })) }; }, h);
async function single(p, name, to) {
  const idx = await p.evaluate((n) => [...document.querySelectorAll('.cv-status-card')].findIndex((k) => k.querySelector('strong').textContent === n), name);
  await (await p.$$('.cv-status-card'))[idx].$eval('[data-board-move]', (s, v) => { s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); }, to);
  await p.click('dialog.cv-status-confirm button[value="yes"]');
  await p.waitForTimeout(900);
  return toasts(p);
}
async function bulk(p, names, to) {
  await p.evaluate((ns) => { document.querySelectorAll('.cv-status-card').forEach((k) => { if (ns.includes(k.querySelector('strong').textContent)) k.querySelector('input[data-board-pick]').click(); }); }, names);
  await p.selectOption('[data-bulk-status]', to); await p.click('[data-bulk-go]');
  const dlg = (await p.textContent('dialog.cv-status-confirm')).replace(/\s+/g, ' ').trim();
  await p.click('dialog.cv-status-confirm button[value="yes"]');
  await p.waitForTimeout(1200);
  return { dlg, toasts: await toasts(p) };
}

/* ============ A. single moves ============ */
{
  const s = await serve();
  const { ctx, p, pageErrors } = await open(s);
  await toasts(p);
  say('before', { missing: await dbOf(p, 'fake_missing_0'), working: await dbOf(p, 'fake_working_0') });

  const t1 = await single(p, 'Working Fake 0', 'vively');
  say('single, record exists', t1);
  ok('A1 a creator that has a record moves, toast names the column and the save', t1.length > 0 && /^Working Fake 0 moved to Vively accepted — saved$/.test(t1.at(-1)), t1.at(-1));

  const t2 = await single(p, 'Missing Fake 0', 'vively');
  const d2 = await dbOf(p, 'fake_missing_0');
  say('single, no record', t2);
  ok('A2 a creator with no record moves to Vively accepted and says saved', /^Missing Fake 0 moved to Vively accepted — saved$/.test(t2.at(-1)), t2.at(-1));
  ok('A3 the board card is in the Vively accepted column', (await colOf(p, 'Missing Fake 0')) === 'vively');
  ok('A4 one record, one participant, source Website application, no email, no phone',
    d2.creators === 1 && d2.participants === 1 && d2.row[0].source === 'Website application' && d2.row[0].email === '' && d2.row[0].phone === undefined && d2.row[0].handle === '@fake_missing_0', JSON.stringify(d2));
  ok('A5 the participant carries the application id', await p.evaluate(() => { const c = DB.creators.find((x) => x.handle === '@fake_missing_0'); return /^a1b2c3d4e5f60718293a/.test(DB.participants.find((x) => x.creatorId === c.id).applicationId || ''); }));

  const t3 = await single(p, 'Missing Fake 0', 'brand');
  const d3 = await dbOf(p, 'fake_missing_0');
  ok('A6 moving the same creator again makes no second record or participant', d3.creators === 1 && d3.participants === 1 && /moved to Brand accepted — saved$/.test(t3.at(-1)), JSON.stringify(d3) + ' ' + t3.at(-1));

  const t4 = await single(p, 'Unusable Fake', 'vively');
  say('single, unusable handle', t4);
  ok('A7 an unusable handle is refused with a toast that names the creator and says why', /^Could not move Unusable Fake: no usable Instagram handle\.$/.test(t4.at(-1)), t4.at(-1));
  ok('A8 nothing was made for it and it stays where it was', (await dbOf(p, 'bad/handle here!')).creators === 0 && (await colOf(p, 'Unusable Fake')) === 'applied');
  const lasts = await p.evaluate(() => new Promise((res) => { const t = document.querySelector('#toast'); const a = performance.now(); const f = () => (t.classList.contains('show') ? setTimeout(f, 100) : res(Math.round(performance.now() - a))); f(); }));
  ok('A9 that failure toast stays on screen about 6 seconds', lasts > 4000 && lasts <= 6500, lasts + ' ms (measured from the end of the 900 ms wait)');

  const t5 = await single(p, 'Missing Fake 1', 'rejected');
  say('single, reject, no record', t5);
  ok('A10 rejecting a creator with no record makes no record and says so', /^Could not move Missing Fake 1: no creator record yet\.$/.test(t5.at(-1)) && (await dbOf(p, 'fake_missing_1')).creators === 0 && (await colOf(p, 'Missing Fake 1')) === 'applied', t5.at(-1));

  const t6 = await single(p, 'Dup Fake', 'vively');
  const d6 = await dbOf(p, 'dup_fake');
  ok('A11 a record spelled as a profile link is found, not duplicated', d6.creators === 1 && d6.participants === 1 && /moved to Vively accepted — saved$/.test(t6.at(-1)), JSON.stringify(d6) + ' ' + t6.at(-1));
  await p.waitForTimeout(2600);
  ok('A12 the server copy has the new record', (await p.evaluate(async () => { const j = await (await fetch('/api/workspace')).json(); return j.data.db.creators.some((c) => c.handle === '@fake_missing_0'); })) === true);
  ok('A13 no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close(); s.srv.close();
}

/* ============ B. a bulk move of the 12 with no record, the 3 working ones and the unusable one ============ */
{
  const s = await serve();
  const { ctx, p, pageErrors } = await open(s);
  await toasts(p);
  const names = [...Array.from({ length: 3 }, (_, i) => 'Working Fake ' + i), ...Array.from({ length: 12 }, (_, i) => 'Missing Fake ' + i), 'Unusable Fake'];
  await p.evaluate(() => { window.__c = { persistNow: 0, render: 0, save: 0 }; const w = (n, f) => { const o = window[n]; window[n] = function () { f(arguments); return o.apply(this, arguments); }; }; w('persist', (a) => { if (a[0] === true) window.__c.persistNow++; }); w('render', () => { window.__c.render++; }); w('serverSave', () => { window.__c.save++; }); });
  const before = await p.evaluate(() => DB.creators.length);
  const r = await bulk(p, names, 'vively');
  say('bulk dialog', r.dlg); say('bulk toasts', r.toasts);
  const c = await p.evaluate(() => ({ ...window.__c, creators: DB.creators.length }));
  ok('B1 the confirmation counts all 16', /Move 16 creators\?/.test(r.dlg), r.dlg.slice(0, 80));
  ok('B2 one persist, one render, one server save for the whole move', c.persistNow === 1 && c.render === 1 && c.save === 1, JSON.stringify(c));
  ok('B3 the 12 missing records were made (and only those)', c.creators === before + 12, before + ' -> ' + c.creators);
  ok('B4 the toast says 15 moved and names the one that could not, then saved', /^15 creators moved to Vively accepted\. Could not move 1 creator \(Unusable Fake\): no usable Instagram handle — saved$/.test(r.toasts.at(-1)), r.toasts.at(-1));
  ok('B5 the 15 are in the Vively accepted column, the unusable one is not', (await p.$$eval('[data-board-status="vively"] .cv-status-card', (k) => k.length)) === 15 && (await colOf(p, 'Unusable Fake')) === 'applied');
  const all = await p.evaluate(() => DB.creators.filter((x) => x.source === 'Website application').every((x) => x.email === '' && x.phone === undefined && /^@fake_missing_\d+$/.test(x.handle)));
  ok('B6 every new record has no email, no phone and a clean handle', all);
  await p.waitForTimeout(2600);
  ok('B7 the server saw exactly one save for the move (autosave found nothing new)', s.calls.posts.length === 1 && s.calls.posts[0].creators === before + 12, JSON.stringify(s.calls.posts));
  /* again with a Rejected bulk: nothing is made for creators with no record */
  const r2 = await bulk(p, ['Unusable Fake'], 'rejected');
  say('bulk reject, unusable', r2.toasts);
  ok('B8 a Rejected bulk for a creator with no record is refused and named', /^Could not move 1 creator \(Unusable Fake\): no usable Instagram handle\. Nothing was moved\.$/.test(r2.toasts.at(-1)), r2.toasts.at(-1));
  ok('B9 no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await ctx.close(); s.srv.close();
}

await browser.close();
console.log(errs.length ? '\n' + errs.length + ' FAILED' : '\nall ok');
process.exit(errs.length ? 1 : 0);
