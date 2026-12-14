/* The Applications screens in a real browser, with every request answered by this
   file (no server, no network, invented data). Skipped where no browser can start.
   Set SHOTS=<folder> to save screenshots. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
/* the dashboard's own head styles only (later "<style" strings are inside scripts) */
const styles = (read('index.html').split('/website-section/section.css')[0].match(/<style[^>]*>[\s\S]*?<\/style>/g) || []).join('');
const PAGE = `<!doctype html><html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
<link rel="stylesheet" href="/section.css"></head><body style="display:block;overflow:auto;height:auto;padding:16px;margin:0"><div id="view"></div>
<script src="/section.js"></script><script src="/applications.js"></script><script>
const draw = () => { const p = location.hash.split('/'); WebsiteSection.render(document.getElementById('view'), p[1] === 'website' && p[2] ? p[2] : 'applications', p[3] || ''); };
addEventListener('hashchange', draw); draw();</script></body></html>`;

const CID = 'c'.repeat(24);
const hex = (n) => n.toString(16).padStart(24, '0');
const EVIL = '<img src=x onerror="window.pwned=1">';

let browser = null;
before(async () => {
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {})
      .catch(() => chromium.launch({ channel: 'msedge' }));
  } catch (e) { browser = null; }
});
after(async () => { if (browser) await browser.close(); });

async function open(t, hash, answers = [], size = { width: 1280, height: 900 }, opts = {}) {
  if (!browser) { t.skip('no browser available'); return null; }
  const page = await browser.newPage({ viewport: size });
  const decides = [], errors = [], pickReads = [];
  const people = Array.from({ length: 4 }, (_, i) => ({ id: hex(i + 1), status: 'pending', fullName: i === 0 ? EVIL : 'Sample Person ' + (i + 1), instagram: 'sample_person_' + (i + 1),
    instagramFollowers: 1000 * (i + 1), nationality: 'Sample country', appliedAt: '2026-12-0' + (i + 1) + 'T01:00:00.000Z', contentType: 'Reel', campaignRemoved: false, isTest: i === 2 }));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    const json = (body) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    const data = (d) => json({ ok: true, source: 'website', fetchedAt: new Date().toISOString(), data: d });
    const list = (items) => data({ items, page: 1, pageSize: 50, total: items.length, totalPages: items.length ? 1 : 0, hiddenTest: 0 });
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (u.pathname.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: read('website-section/section.css') });
    if (u.pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: read('website-section' + u.pathname) });
    if (u.pathname === '/api/website/status') return json({ ok: true, mode: 'live', edit: 'on', approver: true });
    if (u.pathname === '/api/website/campaigns') return list([{ id: CID, title: 'Sample campaign', brand: 'Sample brand', status: 'published', live: true, paused: false, deadline: '2030-01-01', applicants: 4, approved: 1, spots: 2 }]);
    if (u.pathname === '/api/website/applications') return list(people.filter((p) => p.status === 'pending').map((p) => ({ id: p.id, campaignId: CID, username: p.instagram, status: p.status, campaignRemoved: false })));
    if (u.pathname === '/api/website/brand-picks') {
      pickReads.push(u.search);
      /* opts.picks(n) answers the n-th read: an object, or null for a failed one */
      const p = opts.picks ? await opts.picks(pickReads.length) : { hasList: true, sent: true, picks: { [hex(2)]: 'accept' } };
      return p ? data(p) : route.fulfill({ status: 503, contentType: 'application/json', body: '{"ok":false}' });
    }
    if (u.pathname === '/api/website/person') {
      const b = req.postDataJSON();
      if (b.action === 'applications') return json({ ok: true, page: 1, pageSize: 25, total: people.length, totalPages: 1, items: people });
      if (b.action === 'application') return json({ ok: true, application: { message: EVIL } });
      if (b.action === 'decide') {
        decides.push(b);
        await new Promise((r) => setTimeout(r, 30));
        const a = answers[decides.length - 1] || { ok: true, changed: true, emailSent: true, status: b.decision };
        return route.fulfill({ status: a.ok ? 200 : 409, contentType: 'application/json', body: JSON.stringify(a) });
      }
      return json({ ok: false });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://dash.test/' + hash);
  return { page, decides, errors, pickReads };
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/' + name + '.png', fullPage: true }); };
const review = '#/website/applications/c-' + CID;
const dlg = 'dialog.wa-dlg';

test('summary: the campaign, its counts and a Review link', async (t) => {
  const s = await open(t, '#/website/applications'); if (!s) return;
  const { page } = s;
  await page.waitForSelector('text=Review');
  assert.match(await page.textContent('.wa-stats'), /Waiting for a decision\s*4/);
  assert.equal(await page.getAttribute('a.wb-btn.primary', 'href'), review);
  await shot(page, 'summary');
  await page.setViewportSize({ width: 390, height: 800 });
  await shot(page, 'summary-phone');
  assert.deepEqual(s.errors, []);
  await page.close();
});

test('confirm before send: nothing preselected, nothing sent by marking, Enter cannot send; then one decide each', async (t) => {
  const s = await open(t, review); if (!s) return;
  const { page, decides } = s;
  await page.waitForSelector('[data-wa="sel"]');
  assert.deepEqual(await page.$$eval('input[type=checkbox]:checked', (x) => x.map((e) => e.outerHTML)), []);
  assert.equal(await page.$('[data-wa="send"]'), null);
  assert.equal(await page.$('#view img'), null, 'applicant text is escaped');
  assert.match(await page.textContent('#view'), /Brand picked/);
  await page.check('[data-wa="selall"]');
  await page.click('[data-wa="bulk"][data-d="approved"]');
  await shot(page, 'review');
  assert.equal(decides.length, 0);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  assert.match(await page.textContent(dlg), /Email 4 creators now\?[\s\S]*This makes 5 approved for 2 spots[\s\S]*not picked by the brand[\s\S]*Approve \(4\)/);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Back to list');
  assert.equal(await page.isDisabled(dlg + ' [data-d="yes"]'), true);
  await shot(page, 'confirm');
  await page.keyboard.press('Enter');
  await page.waitForSelector(dlg, { state: 'detached' });   /* it is removed on the close event, a tick later */
  assert.equal(decides.length, 0);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  await page.keyboard.press('Escape');
  await page.waitForSelector(dlg, { state: 'detached' });   /* it is removed on the close event, a tick later */
  assert.equal(decides.length, 0);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  await page.check(dlg + ' [data-d="ok"]');
  await page.click(dlg + ' [data-d="yes"]');
  await page.waitForSelector('text=Finished');
  assert.equal(decides.length, 4);
  assert.equal(new Set(decides.map((d) => d.applicationId)).size, 4);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.deepEqual(s.errors, []);
  await page.close();
});

test('partial failure on screen: stops, says who failed and how many are left, keeps the unsent marks', async (t) => {
  const s = await open(t, review, [null, { ok: false, code: 'conflict', error: 'Changed by someone else' }]); if (!s) return;
  const { page, decides } = s;
  await page.waitForSelector('[data-wa="sel"]');
  await page.check('[data-wa="selall"]');
  await page.click('[data-wa="bulk"][data-d="rejected"]');
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  await page.check(dlg + ' [data-d="ok"]');
  await page.click(dlg + ' [data-d="yes"]');
  await page.waitForSelector('text=Stopped: there was a problem');
  const text = await page.textContent(dlg);
  assert.match(text, /1 creator decided and emailed\. 2 not sent, still marked/);
  assert.match(text, /Sample Person 2[\s\S]*Changed by someone else/);
  await shot(page, 'failed');
  await page.click(dlg + ' [data-d="done"]');
  await page.waitForSelector('[data-wa="send"]');
  assert.match(await page.textContent('.wa-tray'), /0 to approve, 2 to reject/);
  assert.equal(decides.length, 2, 'no retry');
  await page.close();
});

test('one at a time: keys mark without sending; leaving with marks asks first', async (t) => {
  const s = await open(t, review, [], { width: 390, height: 800 }); if (!s) return;
  const { page, decides } = s;
  await page.waitForSelector('[data-wa="how"][data-d="one"]');
  await page.click('[data-wa="how"][data-d="one"]');
  await page.focus('.wa-one h2');
  await page.keyboard.press('a');
  await page.keyboard.press('r');
  assert.match(await page.textContent('.wa-tray'), /1 to approve, 1 to reject/);
  await page.waitForFunction(() => !/Loading/.test(document.querySelector('.wa-one').textContent));
  await shot(page, 'one-phone');
  page.once('dialog', (d) => d.dismiss());
  await page.click('text=Back to all campaigns');
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => location.hash), review);
  assert.ok(await page.$('.wa-tray'));
  page.once('dialog', (d) => d.accept());
  await page.click('text=Back to all campaigns');
  await page.waitForSelector('.wa-stats');
  assert.equal(decides.length, 0);
  assert.deepEqual(s.errors, []);
  await page.close();
});

const markAll = async (page) => {
  await page.waitForSelector('[data-wa="sel"]');
  await page.check('[data-wa="selall"]');
  await page.click('[data-wa="bulk"][data-d="approved"]');
};

test('confirm box: picks are read again when it opens, with the time; test accounts are marked', async (t) => {
  const s = await open(t, review, [], undefined, { picks: (n) => ({ hasList: true, sent: true, picks: n === 1 ? {} : { [hex(1)]: 'accept', [hex(4)]: 'accept' } }) }); if (!s) return;
  const { page } = s;
  await markAll(page);
  assert.equal(s.pickReads.length, 1);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  assert.equal(s.pickReads.length, 2);
  const text = await page.textContent(dlg);
  assert.match(text, /Brand picks read [A-Z][a-z]{2} \d+, \d{4}, \d\d:\d\d \(Korea time\)/);
  assert.match(text, /2 creators to be approved were not picked/);
  assert.equal(await page.$$eval(dlg + ' li .wa-pick', (x) => x.length), 2);
  assert.match(await page.textContent(dlg + ' li:nth-child(3)'), /Sample Person 3[\s\S]*Test/);
  assert.equal(await page.$$eval(dlg + ' li .wb-tag', (x) => x.length), 1);
  await shot(page, 'confirm-picks');
  await page.close();
});

test('confirm box: says clearly when brand picks could not be read, even if they were read before', async (t) => {
  const s = await open(t, review, [], undefined, { picks: (n) => (n === 1 ? { hasList: true, sent: true, picks: { [hex(2)]: 'accept' } } : null) }); if (!s) return;
  const { page } = s;
  await markAll(page);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  const text = await page.textContent(dlg);
  assert.match(text, /Brand picks could not be read/);
  assert.doesNotMatch(text, /Brand picked|Brand picks read/);
  assert.equal(s.decides.length, 0);
  await page.close();
});

test('confirm box: a double press opens one box; leaving while picks are read opens none', async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const s = await open(t, review, [], undefined, { picks: async (n) => { if (n > 1) await held; return { hasList: false, sent: false, picks: {} }; } }); if (!s) return;
  const { page } = s;
  await markAll(page);
  await page.evaluate(() => { const b = document.querySelector('[data-wa="send"]'); b.click(); b.click(); });
  page.once('dialog', (d) => d.accept());
  await page.click('text=Back to all campaigns');
  await page.waitForSelector('.wa-stats');
  release();
  await page.waitForTimeout(200);
  assert.equal(s.pickReads.length, 2);
  assert.equal(await page.$(dlg), null);
  assert.equal(s.decides.length, 0);
  assert.deepEqual(s.errors, []);
  await page.close();
});

test('sign-out: reset drops the marks and the box, and ends a send before the next person', async (t) => {
  const s = await open(t, review); if (!s) return;
  const { page, decides } = s;
  await markAll(page);
  await page.click('[data-wa="send"]');
  await page.waitForSelector(dlg);
  await page.check(dlg + ' [data-d="ok"]');
  await page.click(dlg + ' [data-d="yes"]');
  await page.waitForSelector('text=Sending decisions');
  await page.evaluate(() => WebsiteApplications.reset());
  await page.waitForTimeout(400);
  assert.equal(await page.$(dlg), null);
  assert.equal(decides.length, 1, 'only the request already on its way');
  await page.evaluate(() => { location.hash = '#/website/applications'; });   /* no question: nothing is marked */
  await page.waitForSelector('.wa-stats');
  assert.deepEqual(s.errors, []);
  await page.close();
});

test('shell: the lock and refusal clearing also resets the Applications screen', () => {
  const html = read('index.html');
  const from = html.indexOf('function clearStaffScreen() {');
  assert.match(html.slice(from, html.indexOf('\n}', from)), /WebsiteApplications\.reset\(\)/);
});
