/* The invite message panel on the team campaign page, in a real browser. Every request is answered by this
   file (no server, no network, invented data). Skipped where no browser can start.
   Set SHOTS=<folder> to save screenshots. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const WID = 'a1b2c3d4e5f60718293a4b5c';
const LISTING = (state, over) => ({ id: WID, state, hidden: false, paused: false, closed: false, fields: Object.assign({
  title: 'MINTREE Hair Care Campaign', brand: 'MINTREE', platform: 'TikTok', rewardProducts: [{ name: 'Scalp Shampoo' }, { name: 'Leave-In Hair Treatment' }],
  shippingDetails: 'Free delivery to Korea addresses.', contentRequirement: '1 TikTok video showcasing your hair care routine and results.' }, over || {}) });
const TEAM = (wid) => ({ ok: true, team: true, revision: 7, updatedAt: '2026-12-09T01:00:00Z', edit: { fields: ['brief', 'deliverables', 'start', 'end', 'venue', 'target', 'websiteCampaignId'], scope: 'dashboard', note: 'x' },
  campaign: { id: 'cmp_a', brand: 'MINTREE', name: 'Hair Care', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '' }, headcount: 4, type: 'seeding', websiteCampaignId: wid },
  counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], selection: null, booked: [] });

let browser = null;
before(async () => {
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}).catch(() => chromium.launch({ channel: 'msedge' }));
  } catch (e) { browser = null; }
});
after(async () => { if (browser) await browser.close(); });

async function open(t, { listing, wid = WID, size = { width: 1280, height: 900 }, clipboard = true } = {}) {
  if (!browser) { t.skip('no browser available'); return null; }
  const ctx = await browser.newContext({ viewport: size, permissions: clipboard ? ['clipboard-read', 'clipboard-write'] : [] });
  const page = await ctx.newPage();
  const errors = [], writes = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (req.method() !== 'GET') writes.push(req.method() + ' ' + u.pathname);
    if (u.pathname === '/campaign/cmp_a') return route.fulfill({ contentType: 'text/html', body: read('client.html') });
    if (u.pathname === '/campaign-team.js') return route.fulfill({ contentType: 'text/javascript', body: read('campaign-team.js') });
    if (u.pathname === '/invite-message.js') return route.fulfill({ contentType: 'text/javascript', body: read('invite-message.js') });
    if (u.pathname === '/api/campaign-dash/cmp_a') return json(TEAM(wid));
    if (u.pathname === '/api/website/status') return json({ ok: true, mode: 'live', edit: 'on', approver: true });
    if (u.pathname === '/api/website/campaign') return json({ ok: true, source: 'website', data: listing });
    if (u.pathname.endsWith('/website-campaigns')) return json({ ok: true, items: [] });
    return json({ ok: false, error: 'not in this test' }, 404);
  });
  await page.goto('http://127.0.0.1:9/campaign/cmp_a#creators');
  await page.waitForSelector('#panel-creators', { timeout: 5000 });
  return { page, ctx, errors, writes };
}
const SHOTS = process.env.SHOTS;
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: SHOTS + '/' + name + '.png', fullPage: true }); } };

test('PAGE: a live campaign shows the filled message in a read-only box, copy works, and Copied is announced politely', async (t) => {
  const o = await open(t, { listing: LISTING('live') }); if (!o) return;
  const { page } = o;
  await page.waitForSelector('#inviteText');
  const val = await page.inputValue('#inviteText');
  assert.match(val, /^Hi there! 💚 We're looking for TikTok Creator ☺️/);
  assert.ok(val.includes('/campaigns.html?campaign=' + WID));
  assert.equal(await page.getAttribute('#inviteText', 'readonly'), '');
  assert.equal(await page.isHidden('#inviteWarn'), true);
  assert.equal(await page.getAttribute('#inviteState', 'aria-live'), 'polite');
  const box = await page.locator('#inviteCopy').boundingBox();
  assert.ok(box.height >= 44 && box.width >= 44, 'tap target ' + box.width + 'x' + box.height);
  await page.focus('#inviteCopy');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('inviteState').textContent === 'Copied');
  assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), val); /* Windows clipboard turns line breaks into CRLF */
  await shot(page, 'invite-1280-live');
  assert.deepEqual(o.errors, []);
  assert.deepEqual(o.writes, [], 'the panel sends nothing');
  await o.ctx.close();
});

test('PAGE: an unpublished campaign shows the warning above the text; missing fields are listed as text', async (t) => {
  const o = await open(t, { listing: LISTING('draft', { rewardProducts: [], rewardItems: '', shippingDetails: '', title: '<img src=x onerror=window.pwned=1>' }), size: { width: 390, height: 844 } }); if (!o) return;
  const { page } = o;
  await page.waitForSelector('#inviteText');
  assert.match(await page.textContent('#inviteWarn'), /Not published yet: this link will not work until the campaign is live/);
  assert.equal(await page.isVisible('#inviteWarn'), true);
  const missing = await page.locator('#inviteMissing li').allTextContents();
  assert.ok(missing.includes('No products listed'), missing.join('|'));
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#invitePanel img').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no sideways scroll at 390');
  await shot(page, 'invite-390-unpublished');
  await o.ctx.close();
});

test('PAGE: a campaign with no website link explains what to do and builds nothing', async (t) => {
  const o = await open(t, { listing: null, wid: '' }); if (!o) return;
  await o.page.waitForSelector('#invitePanel');
  assert.match(await o.page.textContent('#invitePanel'), /Choose the website campaign on the Edit tab first/);
  assert.equal(await o.page.locator('#inviteText').count(), 0);
  await o.ctx.close();
});

test('PAGE: when the clipboard is refused the text is selected and the page says so', async (t) => {
  const o = await open(t, { listing: LISTING('live'), clipboard: false }); if (!o) return;
  const { page } = o;
  await page.waitForSelector('#inviteText');
  await page.addInitScript(() => {});
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no')) }, configurable: true }); document.execCommand = () => false; });
  await page.click('#inviteCopy');
  await page.waitForFunction(() => /Could not copy automatically/.test(document.getElementById('inviteState').textContent));
  assert.equal(await page.evaluate(() => { const t = document.getElementById('inviteText'); return t.selectionEnd - t.selectionStart === t.value.length; }), true);
  await o.ctx.close();
});
