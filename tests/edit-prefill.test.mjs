import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPage } from './helpers/client-page.mjs';

/* The campaign page's Edit tab starts empty fields from the website listing. Made-up data only. */
const WID = 'a'.repeat(24);
const payload = () => ({
  ok: true, team: true, revision: 1, counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], booked: [],
  campaign: { id: 'cmp_a', brand: 'Made Up', name: 'Sample', start: '2026-12-01', end: '2026-12-31', status: { key: 'planning', en: 'Planning', ko: 'Planning' }, headcount: 7, type: 'offline',
    brief: '', deliverables: '', venue: 'Saved <venue>', websiteCampaignId: WID },
  selection: null, applicants: { available: true }, edit: { fields: [], scope: 'dashboard', note: 'Changes the dashboard record only.' }
});
const listing = { state: 'live', fields: { title: 'Listing title', description: 'From the <listing>', contentType: 'Reel', platform: 'Instagram', venueAddress: 'Listing venue', budget: '50000', visitSlots: ['2027-01-02'] } };

test('EDIT prefill: empty fields come from the listing, saved values win, opening writes nothing', async () => {
  const p = payload(), fetches = [];
  const run = await runPage({ path: '/campaign/cmp_a', payload: p, teamScript: true, fetches,
    route: (url) => (/\/api\/website\/status$/.test(url) ? { status: 200, json: { edit: 'on', approver: false } }
      : /\/api\/website\/campaign\?/.test(url) ? { status: 200, json: { ok: true, data: listing } } : null) });
  const html = run.window.VivelyTeam.editHtml({ data: p, esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') });
  assert.match(html, /name="brief">From the &lt;listing>/);
  assert.match(html, /name="deliverables">Reel \(Instagram\)</);
  assert.match(html, /Saved &lt;venue>/);
  assert.doesNotMatch(html, /name="venue"[^>]*value="Listing venue"/);
  for (const t of ['Listing title', '50000', '2027-01-02']) assert.ok(html.includes(t), t);
  assert.ok(fetches.every((f) => !f.init.method || f.init.method === 'GET'), 'a write was sent just by opening');
});
