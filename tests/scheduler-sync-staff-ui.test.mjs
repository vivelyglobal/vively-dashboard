import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { runPage, ROOT } from './helpers/client-page.mjs';
import { good, clone } from './helpers/visit-fixture.mjs';

/* Staff side of the scheduler sync (research/pm-next/297): the edit form on the team page (campaign-team.js) and the read-only brand card on
   the Booking tab (index.html). Stub DOM, no browser: this proves what the code WRITES and which requests it sends, not how it looks. */
const wait = (ms) => new Promise((r) => setTimeout(r, ms || 30));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const teamP = () => ({ ok: true, hasEdit: true, campaign: { id: 'cmp_a', brand: 'B', name: 'Cafe Alpha', start: '2026-12-01', end: '2026-12-31', status: { key: 'live', en: 'Live', ko: '' }, headcount: 4, type: 'offline', websiteCampaignId: '' }, counts: { confirmed: 0, waiting: 0, posted: 0, total: 0 }, regions: [], rows: [], selection: { hasLink: false, state: 'open', counts: {} } });
const visitDoc = (over) => Object.assign({ ok: true, hasLink: true, linkActive: true, state: 'sent', version: 3, proposal: good(), visitNeeded: true, eligible: true, sentAt: '2026-12-20T01:00:00Z' }, over || {});

async function team(doc, o) {
  const puts = [];
  let current = doc;
  const r = await runPage(Object.assign({ path: '/campaign/cmp_a', payload: teamP(), teamScript: true, confirmSeen: [] }, o || {}, {
    route: (url, init) => {
      if (url === '/api/campaign-dash/cmp_a/visit-hours' && (!init.method || init.method === 'GET')) return { status: 200, json: current };
      if (url === '/api/campaign-dash/cmp_a/visit-hours' && init.method === 'PUT') { puts.push(JSON.parse(init.body)); return (o && o.putReply) || { status: 200, json: { ok: true, version: 4, state: 'staff_changed' } }; }
      return null;
    }
  }));
  for (let i = 0; i < 50 && !r.window.VivelyTeam; i++) await wait(20);
  const T = r.window.VivelyTeam;
  let dirty = 0;
  const cx = { data: teamP(), esc, safeUrl: (u) => u, safeCell: String, icon: () => '', announce: () => {}, rerender: () => { dirty++; } };
  await T.visitProbe(cx);
  for (let i = 0; i < 20 && !/Visit information/.test(T.visitHtml(cx)) ; i++) await wait(20);
  await wait(30);
  const listeners = {}, stubs = {};
  const bind = () => {
    const html = T.visitHtml(cx);
    Object.keys(listeners).forEach((k) => delete listeners[k]);
    const stub = (key, attrs) => (stubs[key] = { value: (attrs && attrs.value) || '', getAttribute: (a) => (attrs ? attrs[a] : null), addEventListener: (ev, fn) => { (listeners[key + ':' + ev] = listeners[key + ':' + ev] || []).push(fn); }, focus() {} });
    const root = {
      querySelector: (sel) => (html.includes('id="' + sel.slice(1) + '"') ? stub(sel, null) : null),
      querySelectorAll: (sel) => {
        const attr = /^\[(.+)\]$/.exec(sel)[1], out = [];
        const re = new RegExp('<(?:input|button|select)[^>]*? ' + attr + '="([^"]*)"[^>]*>', 'g'); let m;
        while ((m = re.exec(html))) { const v = /value="([^"]*)"/.exec(m[0]); out.push(stub(attr + '=' + m[1], { [attr]: m[1].replace(/&amp;/g, '&'), value: v ? v[1] : '' })); }
        return out;
      }
    };
    T.bindVisit(root, cx);
    return html;
  };
  const fire = (key, ev, value) => { if (value !== undefined && stubs[key]) stubs[key].value = value; (listeners[key + ':' + ev] || []).forEach((fn) => fn.call(null, {})); };
  return { r, T, cx, bind, fire, listeners, puts, html: () => T.visitHtml(cx), setDoc: (d) => { current = d; } };
}

test('STAFF BADGES: confirmed shows "Brand settings confirmed"; staff_changed says it once in the header and shows what it was; plain text', async () => {
  const a = await team(visitDoc({ state: 'confirmed', confirmedAt: '2026-12-21T01:00:00Z' }));
  assert.match(a.html(), /data-vt-sync="in-sync">Brand settings confirmed</);
  assert.ok(!/waiting for brand/.test(a.html()));
  const prev = good(); prev.place.name = 'OLD_<img src=x onerror=alert(1)>_PLACE';
  const b = await team(visitDoc({ state: 'staff_changed', previousProposal: prev, previousState: 'confirmed' }));
  const h = b.html();
  assert.ok(!/data-vt-sync="staff-changed"/.test(h), "round 6: no second chip, the header line says it once");
  assert.equal((h.match(/waiting for (the )?brand/gi) || []).length, 1, "the waiting status appears once");
  assert.match(h, /Changed by Vively: waiting for the brand/);
  assert.match(h, /What it was before the change \(confirmed\)/);
  assert.ok(h.includes('OLD_&lt;img'), 'the old values are shown as text');
  assert.ok(!/<img src=x/.test(h));
});

test('STAFF BADGES: "no offline visit needed" has its own badge next to the state, the banner stays, and the slot box is hidden', async () => {
  const a = await team(visitDoc({ state: 'confirmed', visitNeeded: false }));
  const h = a.html();
  assert.match(h, /data-vt-novisit="1">Brand: no offline visit needed</);
  assert.match(h, /The brand says no offline visit is needed\./);
  assert.ok(!/Generate slots/.test(h));
  const b = await team(visitDoc({ state: 'confirmed', visitNeeded: true }));
  assert.ok(!/data-vt-novisit/.test(b.html()));
});

test('STAFF EDIT FORM: offered only while there is a proposal staff may edit; open and returned have no edit button', async () => {
  for (const st of ['sent', 'change_requested', 'confirmed', 'staff_changed']) assert.match((await team(visitDoc({ state: st }))).html(), /id="veOpen"/, st);
  assert.ok(!/id="veOpen"/.test((await team(visitDoc({ state: 'returned', staffNote: 'x' }))).html()));
  assert.ok(!/id="veOpen"/.test((await team(visitDoc({ state: 'open', proposal: null }))).html()));
});

test('STAFF EDIT FORM: open, change hours, gap and visit length, save: one PUT with the version and the whole proposal, confirm asked first', async () => {
  const t = await team(visitDoc({ state: 'confirmed' }));
  t.bind(); t.fire('#veOpen', 'click');
  let h = t.bind();
  assert.match(h, /id="veForm"/); assert.match(h, /data-vf="g\|a\|last"/);
  t.fire('data-vf=g|a|last', 'input', '15:00');
  t.fire('data-vf=gapMin', 'change', '10');
  t.fire('data-vf=visitMin', 'change', '60');
  t.fire('#veSave', 'click');
  await wait(60);
  assert.equal(t.puts.length, 1, 'one PUT');
  const put = t.puts[0];
  assert.equal(put.version, 3);
  assert.equal(put.proposal.hours.groups.a.last, '15:00'); assert.equal(put.proposal.gapMin, 10); assert.equal(put.proposal.visitMin, 60);
  const orig = good();
  assert.deepEqual(put.proposal.place, orig.place, 'the brand\'s place is sent back unchanged');
  assert.deepEqual(put.proposal.closed, orig.closed);
  assert.ok(t.r.fetches.filter((f) => f.init && f.init.method === 'PUT').every((f) => /\/api\/campaign-dash\/cmp_a\/visit-hours$/.test(f.url)));
});

test('STAFF EDIT FORM: the server\'s 400 paths are shown as plain text, the draft stays open', async () => {
  const t = await team(visitDoc({ state: 'sent' }), { putReply: { status: 400, json: { error: 'Some values are not valid.', errors: [{ path: 'hours.groups.a.last' }, { path: '<b>x</b>' }] } } });
  t.bind(); t.fire('#veOpen', 'click'); t.bind(); t.fire('#veSave', 'click'); await wait(60);
  const h = t.bind();
  assert.match(h, /id="veForm"/); assert.match(h, /Some values are not valid\./); assert.match(h, /hours\.groups\.a\.last/);
  assert.ok(h.includes('&lt;b&gt;x&lt;/b&gt;') && !/<b>x<\/b>/.test(h));
});

test('STAFF EDIT FORM: declining the confirm sends nothing', async () => {
  const t = await team(visitDoc({ state: 'sent' }), { confirmAnswer: false });
  t.bind(); t.fire('#veOpen', 'click'); t.bind(); t.fire('#veSave', 'click'); await wait(40);
  assert.equal(t.puts.length, 0);
});

/* ---- the Booking tab card (index.html) ---- */
const idx = fs.readFileSync(ROOT + 'index.html', 'utf8');
const block = idx.slice(idx.indexOf('const BRULE = {'), idx.indexOf('function bookingTab(mount, cp) {'));
function bookingCard(visit, extra) {
  const calls = []; let renders = 0; const btn = { listeners: {}, addEventListener(e, f) { this.listeners[e] = f; } };
  const sandbox = { esc, render: () => { renders++; }, $: (s) => (s === '#bkBrandRule' ? btn : null), Date, encodeURIComponent, Object, String, Math, Array, JSON,
    fetch: async (url, init) => { calls.push({ url, init: init || {} }); const r = (extra && extra.reply) ? extra.reply(url) : { ok: true, json: visit }; return { ok: r.ok, json: async () => r.json }; } };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.api = { BRULE, loadBrandVisit, bookingBrandCard, wireBookingBrand };', ctx);
  return { api: ctx.api, calls, btn, renders: () => renders, ctx };
}
const flush = () => new Promise((r) => setTimeout(r, 20));

test('BOOKING CARD: badges for in-sync, staff changed, brand no-visit; the rule button is only live for confirmed settings with a visit', async () => {
  const cp = { id: 'cmp_a' };
  const cases = [['confirmed', true, /data-brand-sync="in-sync">Brand settings confirmed/, false], ['staff_changed', true, /data-brand-sync="staff-changed">Staff changed, waiting for brand/, true], ['sent', true, /Brand sent, waiting for staff to confirm/, true], ['confirmed', false, /data-brand-novisit="1">Brand: no offline visit needed/, true]];
  for (const [state, needed, re, disabled] of cases) {
    const c = bookingCard(visitDoc({ state, visitNeeded: needed }));
    c.api.loadBrandVisit(cp); await flush();
    const h = c.api.bookingBrandCard(cp, false);
    assert.match(h, re, state + needed);
    assert.equal(/id="bkBrandRule" disabled/.test(h), disabled, state + ' button disabled');
  }
  const none = bookingCard({ ok: true, hasLink: false });
  none.api.loadBrandVisit(cp); await flush();
  assert.equal(none.api.bookingBrandCard(cp, false), '', 'no brand link: no card');
});

test('BOOKING CARD: the button reads the booking rule with GET only and shows it as text; nothing is written', async () => {
  const cp = { id: 'cmp_a' };
  const rule = { ok: true, sourceVersion: 3, from: '2026-12-28', days: 28, rule: { days: { Mon: null, Tue: ['10:00', '16:00'], Wed: ['10:00', '16:00'], Thu: null, Fri: null, Sat: null, Sun: null }, breaks: [['12:00', '13:00']], from: '2026-12-28', to: '2027-01-24' },
    slots: [{ date: '2026-12-29', time: '10:00' }, { date: '2026-12-29', time: '11:30' }], breaksJoined: false, schedule: { timezone: 'Asia/Seoul', slotMinutes: 90, maxPartySize: 2, closedDates: ['2026-12-31'] }, warnings: ['Check <b>this</b>'], holidayUnverified: true };
  const c = bookingCard(null, { reply: (url) => (/booking-rule/.test(url) ? { ok: true, json: rule } : { ok: true, json: visitDoc({ state: 'confirmed' }) }) });
  c.api.loadBrandVisit(cp); await flush();
  c.api.wireBookingBrand(cp);
  c.btn.listeners.click(); await flush();
  const h = c.api.bookingBrandCard(cp, false);
  assert.match(h, /2 start times on 1 dates/); assert.match(h, /Tue: 10:00 to 16:00/); assert.match(h, /Mon: closed/); assert.match(h, /version 3/);
  assert.match(h, /Holiday data for this window is not verified/);
  assert.ok(h.includes('Check &lt;b&gt;this&lt;/b&gt;') && !/<b>this/.test(h));
  assert.match(h, /Read only\. Nothing was saved/);
  assert.ok(c.calls.length >= 2 && c.calls.every((x) => !x.init.method || x.init.method === 'GET'), 'GET only: ' + JSON.stringify(c.calls.map((x) => x.init.method)));
  assert.ok(c.calls.every((x) => /^\/api\/campaign-dash\/cmp_a\/visit-hours/.test(x.url)), 'only the visit-hours routes');
});

test('BOOKING CARD: a refusal (offline-free, not confirmed) is shown as text; the source block has no write verbs and never touches the booking routes', async () => {
  const cp = { id: 'cmp_a' };
  const c = bookingCard(null, { reply: (url) => (/booking-rule/.test(url) ? { ok: false, json: { error: 'The brand says no offline visit is needed <i>x</i>' } } : { ok: true, json: visitDoc({ state: 'confirmed' }) }) });
  c.api.loadBrandVisit(cp); await flush(); c.api.wireBookingBrand(cp); c.btn.listeners.click(); await flush();
  const h = c.api.bookingBrandCard(cp, false);
  assert.ok(h.includes('no offline visit is needed &lt;i&gt;x&lt;/i&gt;'));
  assert.ok(!/method\s*:|'POST'|'PUT'|'DELETE'|\/api\/booking\/|bookingCall|persist\(|RULE_DRAFT/.test(block), 'the card block writes nothing');
  assert.match(idx, /\$\{bookingBrandCard\(cp, true\)\}/); assert.match(idx, /\$\{bookingBrandCard\(cp, false\)\}/);
});
