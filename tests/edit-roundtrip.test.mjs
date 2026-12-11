/* Open the real listing editor in a browser, press Save without changing anything:
   nothing is sent, so the listing stays identical. Change one box: only that field
   is sent. Made-up data, a local stand-in server. Skipped where Edge is not installed. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const ID = 'a'.repeat(24);
const fields = {
  title: 'Made up', brand: 'Brand', category: 'Dining', description: 'Line one\r\nLine two', location: '1 Made-up Road', venueAddress: '',
  experienceType: 'Offline Visit Needed', campaignKind: '', contentType: 'Reel', platform: 'Instagram', minFollowers: '100', budget: '50000', spots: 3,
  deadline: 'end of May', imageUrl: '', guidelines: ['a', ''], targetAudience: [{ label: 'a|b', value: 'c' }], visitSlots: ['2027-02-01'], visitTimeSlots: [],
  contentRequirement: '5 photos', rewardItems: 'one\ntwo', rewardProducts: [{ name: 'Kit', imageUrl: '/assets/kit.jpg', option: '', color: '#caa785' }],
  shippingDetails: 'ship', brandAvatar: '/assets/img/a.png', selectionDate: 'May 5', shipmentDate: '2027-01-05', contentDueDate: '', referenceUrl: 'https://ref.example.test/x',
  avoidGuidelines: 'no', recommendedGuidelines: 'yes', tagAccounts: '@a', requiredHashtags: '#a #b', captionGuidelines: 'c', captionProhibitions: 'p', captionRecommendations: 'r'
};

async function launch() {
  try { return await require('playwright').chromium.launch({ channel: 'msedge' }); } catch (e) { return null; }
}

test('ROUND TRIP: every listing field is shown, saving unchanged sends nothing, one edit sends one field', async (t) => {
  const browser = await launch();
  if (!browser) return t.skip('no browser here');
  const writes = [];
  const js = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url));
  const server = http.createServer((req, res) => {
    const send = (type, body) => { res.setHeader('content-type', type); res.end(body); };
    const json = (o) => send('application/json', JSON.stringify(o));
    if (req.url === '/editor.js') return send('text/javascript', js);
    if (req.url === '/api/website/status') return json({ ok: true, edit: 'on', approver: false });
    if (req.url.startsWith('/api/website/campaign?')) return json({ ok: true, data: { id: ID, state: 'draft', version: 1, fields, revision: null } });
    if (req.url === '/api/website/edit') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { writes.push(JSON.parse(b)); json({ ok: true, id: ID, state: 'draft', version: 2, changed: true }); }); return; }
    send('text/html; charset=utf-8', '<div id="view"></div><script src="/editor.js"></script>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.evaluate((id) => window.WebsiteEditor.render(document.getElementById('view'), 'edit', id), ID);
    await page.waitForSelector('[data-act="save"]');
    const empty = await page.evaluate((names) => names.filter((n) => { const el = document.querySelector('[data-f="' + n + '"]'); return !el || !el.value; }),
      Object.keys(fields).filter((k) => k !== 'campaignKind'));
    /* only what is empty in the listing, or is not a real date (shown as a note instead) */
    assert.deepEqual(empty.sort(), ['contentDueDate', 'deadline', 'imageUrl', 'selectionDate', 'venueAddress', 'visitTimeSlots']);
    assert.match(await page.textContent('#view'), /Existing text: May 5/);
    await page.click('[data-act="save"]');
    await page.waitForTimeout(300);
    assert.equal(writes.length, 0, 'saving an unchanged listing must send nothing');
    await page.fill('[data-f="requiredHashtags"]', '#new');
    await page.click('[data-act="save"]');
    await page.waitForTimeout(300);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].fields, { requiredHashtags: '#new' });
  } finally { await browser.close(); server.close(); }
});
