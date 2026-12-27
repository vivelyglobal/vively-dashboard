/* The creator's personal booking page when the invite lacks a name or a handle (research/pm-next/293), in a phone-size
   Chrome against the real Express routes over the fake booking database. FAKE DATA ONLY.

   Run:  PW_CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe" SHOTS=<folder> node tools/booking-invite-name-page.mjs
   OLD=1 serves the page and routes as they were on main before the fix, for before-screenshots only: it needs
   tmp/old-book.html and server/_old-booking-routes.js (copies of the old files; not committed). */
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { fakeClient } from './fake-booking-db.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD = process.env.OLD === '1';
const routes = require(OLD ? '../server/_old-booking-routes.js' : '../server/booking-routes.js');
const SHOTS = process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const errs = [];
const ok = (n, c, x) => { if (c) console.log('ok   ' + n + (x ? '   ' + x : '')); else { console.log('FAIL ' + n + (x ? '   ' + x : '')); errs.push(n); } };

const app = express();
app.use(express.json({ limit: '1mb' }));
routes.mountBookingRoutes(app, {
  getMongoClient: async () => fakeClient, MONGODB_DB: 'test', MONGODB_URI: 'mongodb://fake',
  loadWorkspaceDoc: async () => ({ db: {} }), requireStaff: (h) => h, isBrandAccepted: async () => true
});
const PAGE = OLD ? path.join(ROOT, 'tmp/old-book.html') : path.join(ROOT, 'book.html');
app.get(['/book/i/:token', '/book/manage/:token', '/book/:token'], (q, r) => r.sendFile(PAGE));
const srv = app.listen(0);
await new Promise((r) => srv.once('listening', r));
const BASE = 'http://127.0.0.1:' + srv.address().port;
const post = async (p, body) => (await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify(body) })).json();

const sched = await post('/api/booking/schedule', { campaignId: 'cp_n', timezone: 'Asia/Seoul', venueName: 'Fake Venue', maxPartySize: 1, deadlineHours: 24, slotMinutes: 90 });
const publicToken = sched.schedule.publicToken, scheduleId = sched.schedule._id;
const day = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
for (const t of ['12:00', '13:00', '14:00', '15:00', '16:00']) await post('/api/booking/slot', { scheduleId, date: day, time: t, capacity: 2 });
const inv = async (pid, name, handle) => (await post('/api/booking/invite', { campaignId: 'cp_n', participantId: pid, creatorId: 'c_' + pid, name, handle })).invite._id;
const tokens = {
  both: await inv('pa', 'Ana Fakename', '@ana_fake'), noName: await inv('pb', '', '@bo_fake'),
  noHandle: await inv('pc', 'Cy Fakename', ''), neither: await inv('pd', '', '')
};

const b = await chromium.launch({ executablePath: process.env.PW_CHROME || '/opt/pw-browsers/chromium' });
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, (OLD ? 'before-' : 'after-') + n + '.png'), fullPage: true }); };
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

async function open(url) {
  const p = await ctx.newPage();
  const pageErrors = []; p.on('pageerror', (e) => pageErrors.push(e.message));
  await p.goto(BASE + url);
  await p.waitForSelector('.date', { timeout: 8000 });
  return { p, pageErrors };
}
const pick = (p, i) => p.locator('.slot').nth(i).click();

async function runCase(label, token, expect, typed, slotIx) {
  const { p, pageErrors } = await open(token === publicToken ? '/book/' + token : '/book/i/' + token);
  const nameBox = await p.$('#f_name'), handleBox = await p.$('#f_handle'), who = await p.$('#who');
  if (OLD) {
    await pick(p, slotIx);
    await shot(p, label + '-1-form');
    const ro = nameBox ? await nameBox.getAttribute('readonly') : null;
    const val = nameBox ? await nameBox.inputValue() : '';
    console.log('old page: ' + label + ': name box ' + (nameBox ? 'present, value "' + val + '"' + (ro !== null ? ', READONLY' : '') : 'absent') + ', instagram box ' + (handleBox ? 'present' : 'absent'));
    await p.click('#go');
    await p.waitForTimeout(700);
    await shot(p, label + '-2-after-book');
    const m = await p.textContent('#main');
    console.log('old page: ' + label + ': after Book: ' + (m.includes('Please enter your name') ? 'ERROR "Please enter your name and Instagram handle."' : m.includes('Fake Venue') && (await p.$('.ok-mark')) ? 'BOOKED' : 'no name error'));
    await p.close(); return;
  }
  ok(label + ': name is ' + expect.name, expect.name === 'text' ? (!!who && !nameBox && (await who.textContent()).includes(expect.greet)) : (!!nameBox && (await nameBox.getAttribute('readonly')) === null));
  ok(label + ': instagram is ' + expect.handle, expect.handle === 'input' ? (!!handleBox && (await handleBox.getAttribute('readonly')) === null) : !handleBox);
  ok(label + ': no read-only box anywhere', (await p.$$('input[readonly]')).length === 0);
  ok(label + ': no sideways scroll at 390px', await noSideways(p));
  await pick(p, slotIx);
  await shot(p, label + '-1-form');
  if (expect.name === 'input' || expect.handle === 'input') {
    /* pressing Book with the box empty gives a clear, specific message and books nothing */
    await p.click('#go');
    await p.waitForSelector('.note.bad', { timeout: 4000 });
    const m = await p.textContent('.note.bad');
    ok(label + ': empty box gives a friendly message', /Please enter your/.test(m), m);
    await shot(p, label + '-2-asked');
    if (expect.name === 'input') await p.fill('#f_name', typed.name);
    if (expect.handle === 'input') await p.fill('#f_handle', typed.handle);
    /* typing survives choosing another time (the grid redraws) */
    await pick(p, slotIx);
    if (expect.name === 'input') ok(label + ': typed name survives a redraw', (await p.inputValue('#f_name')) === typed.name);
    await shot(p, label + '-3-typed');
  }
  await p.click('#go');
  await p.waitForSelector('.ok-mark', { timeout: 8000 });
  ok(label + ': booking confirmed', (await p.textContent('#main')).includes('Fake Venue'));
  await shot(p, label + '-4-done');
  ok(label + ': no page errors', pageErrors.length === 0, pageErrors.join('|'));
  await p.close();
}

await runCase('invite-name-and-handle', tokens.both, { name: 'text', greet: 'Ana', handle: 'none' }, {}, 0);
await runCase('invite-empty-name', tokens.noName, { name: 'input', handle: 'none' }, { name: 'Bo Fakename' }, 1);
await runCase('invite-empty-handle', tokens.noHandle, { name: 'text', greet: 'Cy', handle: 'input' }, { handle: '@cy_fake' }, 2);
await runCase('invite-both-empty', tokens.neither, { name: 'input', handle: 'input' }, { name: 'Di Fakename', handle: '@di_fake' }, 3);
await runCase('public-link', publicToken, { name: 'input', handle: 'input' }, { name: 'Fay Fakename', handle: '@fay_fake' }, 4);

if (!OLD) {
  /* a refused booking shows a plain sentence and keeps the form; so does a lost connection */
  const t = await inv('pe', '', '');
  const { p } = await open('/book/i/' + t);
  await pick(p, 0);
  await p.fill('#f_name', 'Eve Fakename'); await p.fill('#f_handle', 'constructor');
  await p.click('#go');
  await p.waitForSelector('.note.bad', { timeout: 4000 });
  const msg = await p.textContent('.note.bad');
  ok('a refused handle says what to do', /Instagram handle does not look right/.test(msg), msg);
  ok('and keeps what was typed', (await p.inputValue('#f_name')) === 'Eve Fakename');
  await shot(p, 'refused-handle');
  await p.fill('#f_handle', '@eve_fake');
  await p.route('**/confirm', (r) => r.abort());
  await p.click('#go');
  await p.waitForFunction(() => /could not reach Vively/.test(document.body.textContent), null, { timeout: 4000 });
  ok('offline: plain sentence, button usable again', !(await p.isDisabled('#go')));
  await shot(p, 'offline');
  await p.close();
}
await b.close(); srv.close();
if (!OLD) { console.log(errs.length ? 'FAILED: ' + errs.join('; ') : 'ALL OK'); process.exit(errs.length ? 1 : 0); }
process.exit(0);
