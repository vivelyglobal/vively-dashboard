/* The Notifications screens in a real browser, with every request answered by this file
   (no server, no network, invented data). Skipped where no browser can start.
   Set SHOTS=<folder> to save screenshots. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const styles = (read('index.html').split('/website-section/section.css')[0].match(/<style[^>]*>[\s\S]*?<\/style>/g) || []).join('');
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
<link rel="stylesheet" href="/section.css"></head><body style="display:block;overflow:auto;height:auto;padding:16px;margin:0"><div id="view"></div>
<script src="/section.js"></script><script src="/notifications.js"></script><script>
const draw = () => { const p = location.hash.split('/'); WebsiteSection.render(document.getElementById('view'), 'notifications', p[3] || ''); };
addEventListener('hashchange', draw); draw();</script></body></html>`;

const CID = 'c'.repeat(24), NID = 'a'.repeat(24), NID2 = 'b'.repeat(24), SID = 'd'.repeat(24);
const EVIL = '<img src=x onerror="window.pwned=1">';
const counts0 = { delivered: 0, read: 0, emailQueued: 0, emailSent: 0, emailFailed: 0, emailSkipped: 0, emailDryRun: 0, skippedNoOptIn: 0, skippedNoEmail: 0 };
const N1 = { id: NID, kind: 'launch', category: 'promo', audience: 'all_creators', campaignId: null, channels: { bell: true, email: true }, title: EVIL, state: 'partial', createdBy: 'staff-a', createdAt: '2026-12-18T01:00:00.000Z', scheduledFor: '2026-12-18T01:00:00.000Z', sentAt: '2026-12-18T01:00:10.000Z', confirmedCount: 340, emailMode: 'live', counts: { ...counts0, delivered: 340, read: 128, emailSent: 52, emailFailed: 6, emailSkipped: 100, skippedNoOptIn: 90, skippedNoEmail: 10 } };
const N2 = { id: NID2, kind: 'update', category: 'service', audience: 'campaign', campaignId: CID, channels: { bell: true, email: false }, title: 'Upload due Friday', state: 'scheduled', createdBy: 'staff-a', createdAt: '2026-12-18T01:00:00.000Z', scheduledFor: '2099-12-20T00:00:00.000Z', sentAt: '', confirmedCount: 24, emailMode: 'dry-run', counts: counts0 };

let browser = null;
before(async () => {
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}).catch(() => chromium.launch({ channel: 'msedge' }));
  } catch (e) { browser = null; }
});
after(async () => { if (browser) await browser.close(); });

async function open(t, hash, opts = {}) {
  if (!browser) { t.skip('no browser available'); return null; }
  const page = await browser.newPage({ viewport: opts.size || { width: 1280, height: 900 } });
  const calls = [], errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const staff = [{ id: SID, title: 'Upload due ' + EVIL, message: 'Ask creators', campaignId: CID, dueDate: '2026-12-28', link: '', createdBy: 'staff-b', createdAt: '2026-12-17T01:00:00.000Z', done: false, doneBy: null, doneAt: '', read: false, readCount: 0 }];
  await page.route('**/*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (u.pathname.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: read('website-section/section.css') });
    if (u.pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: read('website-section' + u.pathname) });
    if (u.pathname === '/api/website/campaigns') return json({ ok: true, source: 'website', data: { items: [{ id: CID, title: 'Skincare clinic visit' }], page: 1, pageSize: 50, total: 1, totalPages: 1 } });
    if (u.pathname === '/api/website/notices') {
      const b = req.postDataJSON(); calls.push(b);
      if (opts.fail && b.action === opts.fail) return json({ ok: false, code: 'upstream_error', error: 'The website returned an error.' }, 502);
      if (b.action === 'list') return json({ ok: true, items: opts.empty ? [] : [N1, N2], hasMore: false, page: 1 });
      if (b.action === 'detail') return json({ ok: true, notice: { ...(b.noticeId === NID ? N1 : N2), message: 'Body text', titleKo: '', messageKo: '', link: '' } });
      if (b.action === 'preview') return json({ ok: true, ...(b.kind === 'application_result' ? { result: b.result, statuses: [b.result === 'selected' ? 'confirmed' : 'rejected'], text: { title: 'Update on your application to "Skincare clinic visit"', message: 'Thank you for applying.', titleKo: '"Skincare clinic visit" 지원 결과를 알려드려요', messageKo: '지원해 주셔서 감사해요.', link: 'campaigns.html' } } : {}), audience: b.audience.type, category: b.kind === 'update' || b.kind === 'application_result' ? 'service' : 'promo', count: b.kind === 'application_result' ? 2 : 340, staffCount: 0, channels: b.channels, email: { eligible: 120, skippedNoOptIn: 200, skippedNoEmail: 20, mode: 'live', promoAudience: 'optin', sendHours: '08:00-20:59' }, caps: { recipients: 2000, creatorWideToday: 0, creatorWidePerDay: 2, emailPerCreatorPerDay: 1, wouldExceed: false } });
      if (b.action === 'send') return json({ ok: true, noticeId: NID, state: 'sent', count: 340, bell: 340, emailQueued: 120 });
      if (b.action === 'send-test') return json({ ok: true, sent: false, reason: 'brevo-error' });
      if (b.action === 'cancel') return json({ ok: true, state: 'cancelled' });
      if (b.action === 'staff-list') return json({ ok: true, items: staff, openCount: 1, unreadForYou: 1, staff: 3 });
      if (b.action === 'staff-done') { staff[0].done = b.done; staff[0].doneBy = 'staff-a'; staff[0].doneAt = '2026-12-18T05:00:00.000Z'; staff[0].read = true; return json({ ok: true, done: b.done, doneBy: 'staff-a', doneAt: staff[0].doneAt }); }
      if (b.action === 'staff-readers') return json({ ok: true, read: 1, unread: ['staff-c'] });
      if (b.action === 'staff-read') return json({ ok: true, marked: 1 });
      if (b.action === 'staff-create') return json({ ok: true, id: SID });
      return json({ ok: false }, 400);
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://dash.test/' + hash);
  return { page, calls, errors };
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/' + name + '.png', fullPage: true }); };
const noScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

test('sent list: rows, escaped title, read and email cells, campaign filter is a real request, honesty line, no sideways scroll at 390px', async (t) => {
  const o = await open(t, '#/website/notifications'); if (!o) return;
  const { page } = o;
  try {
    await page.waitForSelector('.wn-tbl tr.row');
    assert.equal(await page.locator('.wn-tbl tr.row').count(), 2);
    assert.equal(await page.evaluate(() => window.pwned), undefined, 'a title is text, never markup');
    assert.match(await page.locator('.wn-tbl tr.row').first().innerText(), /128 of 340/);
    assert.match(await page.locator('.wn-tbl tr.row').first().innerText(), /52 delivered, 6 failed/);
    assert.match(await page.locator('.wn').innerText(), /Email open tracking is not offered/);
    await page.selectOption('#f-camp', CID);
    await page.waitForFunction(() => document.querySelectorAll('.wn-tbl tr.row').length >= 1);
    assert.ok(o.calls.some((c) => c.action === 'list' && c.campaignId === CID), 'the campaign filter is a real request');
    await shot(page, 'notifications-list-1280');
    await page.setViewportSize({ width: 390, height: 800 });
    assert.ok(await noScroll(page), 'no sideways scroll at 390px');
    await shot(page, 'notifications-list-390');
    await page.click('[data-wn="lang"][data-l="ko"]');
    assert.match(await page.locator('.wn').innerText(), /이메일은 열람 여부를 추적하지 않습니다/);
    assert.equal(o.errors.length, 0, o.errors.join('; '));
  } finally { await page.close(); }
});

test('sent list: empty and error states say so plainly (an error is never shown as an empty list)', async (t) => {
  let o = await open(t, '#/website/notifications', { empty: true }); if (!o) return;
  try { await o.page.waitForSelector('.wn-state'); assert.match(await o.page.locator('.wn').innerText(), /No notifications sent yet/); } finally { await o.page.close(); }
  o = await open(t, '#/website/notifications', { fail: 'list' });
  try { await o.page.waitForSelector('[role=alert]'); const x = await o.page.locator('.wn').innerText(); assert.match(x, /Could not load the sent list/); assert.doesNotMatch(x, /No notifications sent yet/); } finally { await o.page.close(); }
});

test('compose: nothing is sent while fields are missing; Send checks the count, shows the confirm step, then sends once with no type and the counted number', async (t) => {
  const o = await open(t, '#/website/notifications/new'); if (!o) return;
  const { page, calls } = o;
  try {
    await page.waitForSelector('#wn-form');
    await page.click('#wn-send');
    await page.waitForSelector('#wn-errs:not([hidden])');
    assert.match(await page.locator('#wn-errs').innerText(), /Add an English title/);
    assert.equal(calls.filter((c) => c.action === 'preview' || c.action === 'send').length, 0, 'nothing asked, nothing sent');
    await page.fill('#m-title', 'New campaign: Skincare'); await page.fill('#m-body', 'Applications are open.');
    await page.check('#ch-email');
    await page.click('#wn-send');
    await page.waitForSelector('dialog.wn-dlg[open]');
    const text = await page.locator('dialog.wn-dlg').innerText();
    assert.match(text, /Send to 340 creators\?/); assert.match(text, /120 will be emailed/); assert.match(text, /Promotional/);
    assert.equal(calls.filter((c) => c.action === 'send').length, 0, 'not sent before the yes');
    await shot(page, 'notifications-confirm');
    await page.click('dialog.wn-dlg [data-yes]');
    await page.waitForSelector('#wn-ok:not([hidden])');
    const sends = calls.filter((c) => c.action === 'send');
    assert.equal(sends.length, 1); assert.equal(sends[0].confirmCount, 340); assert.ok(/^[A-Za-z0-9_-]{16,64}$/.test(sends[0].requestId)); assert.ok(!('category' in sends[0]));
    assert.deepEqual(sends[0].channels, { bell: true, email: true });
    assert.match(await page.locator('#wn-ok').innerText(), /Sent to 340 creators/);
    await shot(page, 'notifications-compose-1280');
    assert.equal(o.errors.length, 0, o.errors.join('; '));
  } finally { await page.close(); }
});

test('compose: a campaign update is service and needs a campaign; a test send that fails says why', async (t) => {
  const o = await open(t, '#/website/notifications/new'); if (!o) return;
  const { page, calls } = o;
  try {
    await page.waitForSelector('#wn-form');
    assert.equal(await page.locator('#k-update').isDisabled(), true, 'update is for one campaign only');
    await page.check('input[name=aud][value=campaign]');
    await page.selectOption('#c-camp', CID);
    await page.check('#k-update');
    await page.fill('#m-title', 'Upload due'); await page.fill('#m-body', 'Please upload by Friday.');
    await page.click('[data-wn="test"]');
    await page.waitForSelector('#wn-ok:not([hidden])');
    assert.match(await page.locator('#wn-ok').innerText(), /test email was not sent \(brevo-error\)/);
    await page.click('#wn-send');
    await page.waitForSelector('dialog.wn-dlg[open]');
    assert.match(await page.locator('dialog.wn-dlg').innerText(), /Service/);
    const pv = calls.filter((c) => c.action === 'preview').pop();
    assert.equal(pv.kind, 'update'); assert.equal(pv.audience.campaignId, CID); assert.ok(!('statuses' in pv.audience));
    await page.click('dialog.wn-dlg [data-no]');
    assert.equal(calls.filter((c) => c.action === 'send').length, 0);
  } finally { await page.close(); }
});

test('detail: counts, creators counted not named; a scheduled one is cancelled only after a confirm', async (t) => {
  let o = await open(t, '#/website/notifications/n-' + NID); if (!o) return;
  try {
    await o.page.waitForSelector('.wn-sum');
    const x = await o.page.locator('.wn').innerText();
    assert.match(x, /340/); assert.match(x, /128/); assert.match(x, /counted, not named/);
    await shot(o.page, 'notifications-detail');
  } finally { await o.page.close(); }
  o = await open(t, '#/website/notifications/n-' + NID2);
  try {
    await o.page.waitForSelector('[data-wn="cancel-notice"]');
    await o.page.click('[data-wn="cancel-notice"]');
    await o.page.waitForSelector('dialog.wn-dlg[open]');
    assert.equal(o.calls.filter((c) => c.action === 'cancel').length, 0);
    await o.page.click('dialog.wn-dlg [data-yes]');
    await o.page.waitForTimeout(200);
    assert.equal(o.calls.filter((c) => c.action === 'cancel').length, 1);
  } finally { await o.page.close(); }
});

test('staff inbox: unread dot, Done is a real request, who has not read it is staff only, text is escaped', async (t) => {
  const o = await open(t, '#/website/notifications/staff'); if (!o) return;
  const { page, calls } = o;
  try {
    await page.waitForSelector('.wn-stafflist li');
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.match(await page.locator('.wn').innerText(), /1 open reminders, 1 unread/);
    await shot(page, 'notifications-staff');
    await page.click('[data-wn="readers"]');
    await page.waitForSelector('.wn-readers:not([hidden])');
    assert.match(await page.locator('.wn-readers').innerText(), /staff-c/);
    await page.check('[data-wn="done"]');
    await page.waitForTimeout(200);
    const d = calls.filter((c) => c.action === 'staff-done');
    assert.equal(d.length, 1); assert.equal(d[0].done, true); assert.equal(d[0].id, SID);
    await page.click('[data-wn="lang"][data-l="ko"]');
    assert.match(await page.locator('.wn').innerText(), /스태프 알림함/);
  } finally { await page.close(); }
});

test('rules screen shows the fixed reminders and the email limits and fits a phone', async (t) => {
  const o = await open(t, '#/website/notifications/rules'); if (!o) return;
  try {
    const x = await o.page.locator('.wn').innerText();
    assert.match(x, /3 days before the visit/); assert.match(x, /7 days before the content upload date/); assert.match(x, /at most 1 email per creator per day/);
    await shot(o.page, 'notifications-rules');
    await o.page.setViewportSize({ width: 390, height: 800 });
    assert.ok(await noScroll(o.page));
  } finally { await o.page.close(); }
});

test('application results: pick campaign and result, see the exact text in both languages and the count, confirm, send once with a requestId', async (t) => {
  const o = await open(t, '#/website/notifications/result'); if (!o) return;
  const { page } = o;
  try {
    await page.waitForSelector('#r-camp');
    await page.getByRole('button', { name: 'Preview and send' }).click();
    assert.match(await page.locator('#r-err').innerText(), /Pick a campaign/);
    await page.selectOption('#r-camp', CID);
    await page.fill('#r-reason', 'Thanks for the effort');
    await page.getByRole('button', { name: 'Preview and send' }).click();
    await page.waitForSelector('dialog.wn-dlg');
    const dlg = await page.locator('dialog.wn-dlg').innerText();
    assert.match(dlg, /Application status\s*Not selected/); assert.match(dlg, /Thank you for applying/); assert.match(dlg, /지원해 주셔서 감사해요/); assert.match(dlg, /Service/);
    const pv = o.calls.find((c) => c.action === 'preview');
    assert.equal(pv.kind, 'application_result'); assert.equal(pv.result, 'not_selected'); assert.equal(pv.reason, 'Thanks for the effort');
    assert.ok(!('category' in pv) && !('title' in pv) && !('statuses' in pv.audience), 'the text, statuses and type are never typed here');
    await shot(page, 'notifications-results-confirm');
    await page.locator('dialog.wn-dlg [data-yes]').click();
    await page.waitForSelector('#r-ok:not([hidden])');
    const send = o.calls.find((c) => c.action === 'send');
    assert.equal(send.confirmCount, 2); assert.match(send.requestId, /^[A-Za-z0-9_-]{16,64}$/);
    assert.equal(o.errors.length, 0, o.errors.join('\n'));
  } finally { await page.close(); }
});
