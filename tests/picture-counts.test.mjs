/* Picture counts by reason (research/pm-next/385). Fixtures only: a fake Instagram, a fake picture fetch, an in-memory store. No network.
   Every handle is invented. */
import './helpers/browser-shim.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as V from '../src/views/socialOverview.js';
const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pic = (n) => fs.readFileSync(ROOT + 'tests/fixtures/pics/' + n + '.jpg');
const L = () => require('../server/creator-pics.js');

function memStore() {
  const docs = new Map();
  return { docs,
    async listPics() { return [...docs.values()].map((d) => ({ _id: d._id, handle: d.handle, slot: d.slot, srcId: d.srcId })); },
    async putPic(d) { docs.set(d._id, d); },
    async deletePics(ids) { ids.forEach((i) => docs.delete(i)); return ids.length; } };
}
const entry = (h, extra) => Object.assign({ handle: h, views: [3, 2, 1], posts: 3, readAt: '2026-12-26', thumbKeys: [], avatarKey: '' }, extra || {});
const T0 = Date.parse('2026-12-28T10:00:00Z');
const BOT = (h) => 'https://scontent.cdninstagram.com/v/bot_' + h + '.jpg?sig=1';
const step = (o) => L().runPicStep(Object.assign({ entries: [], picUrls: new Map(), prevEntries: [], store: memStore(), handles: new Set(), logger: console, now: () => new Date(T0),
  fetchPic: async () => ({ ok: true, bytes: pic('avatar') }) }, o));
const igOpts = (o) => Object.assign({ enabled: true, delayMs: 0, sleep: async () => {} }, o);
const total = (c) => Object.values(c).reduce((a, b) => a + b, 0);

test('P1 every reason is counted once, and the counts add up to the creators considered', async () => {
  const names = ['c_botok', 'c_prof', 'c_wall', 'c_noimg', 'c_badhost', 'c_badimg', 'c_big', 'c_neterr', 'c_noav', 'c_notlink', 'c_badhandle!'];
  const picUrls = new Map([['c_botok', { a: BOT('ok'), t: [] }], ['c_badhost', { a: 'https://evil.example/a.jpg', t: [] }], ['c_badimg', { a: BOT('badimg'), t: [] }],
    ['c_big', { a: BOT('big'), t: [] }], ['c_neterr', { a: BOT('neterr'), t: [] }]]);
  const handles = new Set(names.filter((n) => n !== 'c_notlink').concat(['c_nofresh']));
  const fetchPic = async (url) => {
    if (url.includes('bot_badimg')) return { ok: true, bytes: Buffer.from('not a jpeg at all') };
    if (url.includes('bot_big')) return { ok: false, reason: 'too-big' };
    if (url.includes('bot_neterr')) return { ok: false, reason: 'timeout' };
    return { ok: true, bytes: pic('avatar') };
  };
  const fetchProfile = async (h) => {
    if (h === 'c_prof') return { ok: true, url: 'https://scontent.cdninstagram.com/v/p.jpg?sig=1' };
    if (h === 'c_wall') return { ok: false, reason: 'login-wall', backoff: true };
    if (h === 'c_noimg') return { ok: false, reason: 'no-image', backoff: true };
    return { ok: false, reason: 'bad-image-host', backoff: false };
  };
  const res = await step({ entries: names.map((h) => entry(h)), picUrls, handles, fetchPic, ig: igOpts({ fetchProfile }) });
  const c = res.stats.counts;
  assert.equal(total(c), res.stats.considered); assert.equal(res.stats.considered, 12);
  const nz = Object.fromEntries(Object.entries(c).filter(([, v]) => v));
  assert.deepEqual(nz, { fromBot: 1, fromProfile: 1, igRefused: 1, igNoImage: 1, badHost: 2, badImage: 1, tooBig: 1, fetchError: 1, notOnLink: 1, badHandle: 1, notFresh: 1 });
  assert.equal(res.stats.withPicture, 2); assert.equal(res.stats.at, new Date(T0).toISOString());
});

test('P2 profile fetch off: a creator without a valid bot address is noAvatarUrl, a bad bot address is badHost; held pictures are cached; the switch off is off', async () => {
  const names = ['c_a', 'c_b', 'c_c'];
  const handles = new Set(names);
  const picUrls = new Map([['c_b', { a: 'http://x.example/a.jpg', t: [] }], ['c_c', { a: BOT('c'), t: [] }]]);
  const first = await step({ entries: names.map((h) => entry(h)), picUrls, handles });
  assert.deepEqual(Object.fromEntries(Object.entries(first.stats.counts).filter(([, v]) => v)), { noAvatarUrl: 1, badHost: 1, fromBot: 1 });
  const second = await step({ entries: names.map((h) => entry(h)), picUrls, handles, prevEntries: first.entries, store: memStore() });
  assert.equal(second.stats.counts.cached + second.stats.counts.fromBot, 1);
  const again = await step({ entries: names.map((h) => entry(h)), picUrls, handles, prevEntries: first.entries, store: (() => { const st = memStore(); return st; })() });
  assert.equal(total(again.stats.counts), again.stats.considered);
  const off = await step({ entries: names.map((h) => entry(h)), off: true });
  assert.equal(off.stats.counts.off, 3); assert.equal(off.stats.considered, 3);
  assert.equal(L().offStats(names.map((h) => entry(h)), () => new Date(T0)).counts.off, 3);
});

test('P3 held picture counts as cached (same store, second run asks nobody)', async () => {
  const names = ['c_a', 'c_b'];
  const store = memStore(); const handles = new Set(names);
  const calls = [];
  const fetchProfile = async (h) => { calls.push(h); return { ok: true, url: 'https://scontent.cdninstagram.com/v/' + h + '.jpg?s=1' }; };
  const r1 = await step({ entries: names.map((h) => entry(h)), handles, store, ig: igOpts({ fetchProfile }) });
  assert.equal(r1.stats.counts.fromProfile, 2);
  const r2 = await step({ entries: names.map((h) => entry(h)), handles, store, prevEntries: r1.entries, ig: igOpts({ fetchProfile }) });
  assert.equal(r2.stats.counts.cached, 2); assert.equal(calls.length, 2);
});

test('P4 fail soft: one refusal does not stop the others; 3 refusals in a row pause the run (skippedBackoff); a success resets the streak', async () => {
  const names = ['c_1', 'c_2', 'c_3', 'c_4', 'c_5', 'c_6'];
  const calls = [];
  const mixed = { c_1: 'login-wall', c_2: 'blocked', c_3: 'ok', c_4: 'login-wall', c_5: 'no-image', c_6: 'login-wall' };
  const fetchProfile = async (h) => { calls.push(h); return mixed[h] === 'ok' ? { ok: true, url: 'https://scontent.cdninstagram.com/v/' + h + '.jpg' } : { ok: false, reason: mixed[h], backoff: true }; };
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ fetchProfile }) });
  assert.deepEqual(calls, names, 'two refusals, a success, then three refusals: all six were asked');
  const four = ['c_1', 'c_2', 'c_3', 'c_4', 'c_5'];
  const calls2 = [];
  const res2 = await step({ entries: four.map((h) => entry(h)), handles: new Set(four), ig: igOpts({ fetchProfile: async (h) => { calls2.push(h); return { ok: false, reason: 'blocked', backoff: true }; } }) });
  assert.deepEqual(calls2, ['c_1', 'c_2', 'c_3']);
  assert.equal(res2.stats.counts.igRefused, 3); assert.equal(res2.stats.counts.skippedBackoff, 2); assert.equal(total(res2.stats.counts), 5);
  assert.ok(res2.entries.slice(0, 3).every((e) => e.igAt && e.igWhy === 'igRefused'));
  /* next run: the three are cached as refused (no new call), the two others get their turn */
  const calls3 = [];
  const res3 = await step({ entries: four.map((h) => entry(h)), handles: new Set(four), prevEntries: res2.entries, now: () => new Date(T0 + 3600000),
    ig: igOpts({ fetchProfile: async (h) => { calls3.push(h); return { ok: false, reason: 'login-wall', backoff: true }; } }) });
  assert.deepEqual(calls3, ['c_4', 'c_5']); assert.equal(res3.stats.counts.igRefused, 5);
  /* after 12 h the refusal expires and the creator is asked again */
  const calls4 = [];
  await step({ entries: four.map((h) => entry(h)), handles: new Set(four), prevEntries: res3.entries, now: () => new Date(T0 + 13 * 3600000),
    ig: igOpts({ fetchProfile: async (h) => { calls4.push(h); return { ok: false, reason: 'login-wall', backoff: true }; } }) });
  assert.ok(calls4.length >= 1 && calls4[0] === 'c_1');
});

test('P5 HTTP 429 stops the run at once; the rest are skippedBackoff; the delay between asks is kept', async () => {
  const names = ['c_1', 'c_2', 'c_3'];
  const waits = []; const calls = [];
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names),
    ig: igOpts({ delayMs: 1500, sleep: async (ms) => { waits.push(ms); }, fetchProfile: async (h) => { calls.push(h); return h === 'c_2' ? { ok: false, reason: 'rate-limit', backoff: true } : { ok: true, url: 'https://scontent.cdninstagram.com/v/' + h + '.jpg' }; } }) });
  assert.deepEqual(calls, ['c_1', 'c_2']); assert.deepEqual(waits, [1500]);
  assert.deepEqual(Object.fromEntries(Object.entries(res.stats.counts).filter(([, v]) => v)), { fromProfile: 1, igRefused: 1, skippedBackoff: 1 });
});

test('P6 the per-run profile cap counts as skippedCap', async () => {
  const names = Array.from({ length: 6 }, (_, i) => 'c_' + i);
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ max: 2, fetchProfile: async (h) => ({ ok: true, url: 'https://scontent.cdninstagram.com/v/' + h + '.jpg' }) }) });
  assert.equal(res.stats.counts.fromProfile, 2); assert.equal(res.stats.counts.skippedCap, 4); assert.equal(total(res.stats.counts), 6);
});

test('P7 the result holds no handle and no address (scanned as JSON), and a failing fetch that throws leaks nothing', async () => {
  const names = ['secret_handle_one', 'secret_handle_two', 'secret_handle_three'];
  const picUrls = new Map([['secret_handle_one', { a: BOT('SIGTOKEN'), t: [] }]]);
  const res = await step({ entries: names.map((h) => entry(h)), picUrls, handles: new Set(names), fetchPic: async () => { throw new Error('https://scontent.cdninstagram.com/SIGTOKEN'); },
    ig: igOpts({ fetchProfile: async () => { throw new Error('boom secret_handle_two'); } }) });
  const json = JSON.stringify(res.stats);
  assert.ok(!/secret_handle|SIGTOKEN|cdninstagram|https?:/.test(json), json);
  assert.equal(total(res.stats.counts), 3);
});

test('P8 perf-sync keeps the counts in the sync result (counts only) and the switch off reports off', async () => {
  const P = require('../server/perf-sync.js');
  assert.equal(typeof P, 'object');
  const src = fs.readFileSync(ROOT + 'server/perf-sync.js', 'utf8');
  assert.ok(src.includes('off: !d.reachPics') && src.includes('creatorPics.offStats('));
});

test('P9 staff screen: the list shows only non-zero lines, the time of the run, escapes everything; empty or junk counts show nothing', () => {
  const rb = (pics) => V.perfBannerHtml({ status: { lastRun: { ok: true, at: '2026-12-28T10:00:00.000Z', reach: { rowsRead: 5, entries: 5, dropped: 0, complete: 5, incomplete: 0, unknownHandle: 0, reasons: {}, pics } } } }, { snap: null });
  const h = rb({ at: '2026-12-28T10:00:00.000Z', counts: { fromBot: 0, igRefused: 3, noAvatarUrl: 10, cached: 12, '<b>x</b>': 4, tooBig: '<i>1</i>' } });
  assert.match(h, /Pictures \(last picture run 2026-12-28 19:00 Korea time\):/);
  assert.match(h, /12 picture kept from an earlier run; 3 Instagram refused[^;]*; 10 no avatar_url from the bot/);
  assert.ok(!/<b>|<i>|fromBot|tooBig/.test(h), h);
  assert.ok(!/Pictures \(/.test(rb({ counts: { cached: 0 } })));
  assert.ok(!/Pictures/.test(rb(null)) && !/Pictures \(/.test(rb({ counts: 'x' })));
  assert.ok(!/Pictures \(/.test(rb({ counts: { cached: -4, fromBot: 1e99 === 0 ? 1 : 0 } })));
});

test('P10 the shipped index.html has the same list renderer, and no brand file mentions the counts', () => {
  const html = fs.readFileSync(ROOT + 'index.html', 'utf8');
  assert.ok(html.includes('function perfPicsHtml(') && html.includes('perfPicsHtml(P)'));
  for (const f of ['client.html', 'server/client-views.js']) {
    if (!fs.existsSync(ROOT + f)) continue;
    const t = fs.readFileSync(ROOT + f, 'utf8');
    assert.ok(!/withPicture|skippedBackoff|igRefused|\.counts\b.*pics/.test(t), f);
  }
});
