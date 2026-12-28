/* Instagram profile avatars (research/pm-next/359). Fixtures only: a fake fetch stands in for Instagram, a fake in-memory store for Mongo.
   No network is touched here. Whether Instagram answers a request from Render is NOT tested by this file. Every handle is invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pic = (n) => fs.readFileSync(ROOT + 'tests/fixtures/pics/' + n + '.jpg');
const IG = () => require('../server/ig-profile.js');
const picsLib = () => require('../server/creator-pics.js');
const P = () => require('../server/perf-sync.js');

const OG = 'https://scontent-xyz1-1.cdninstagram.com/v/t51/avatar_1.jpg?stp=dst-jpg&amp;_nc_ht=scontent.cdninstagram.com&amp;oh=00_A1';
const page = (og) => '<!doctype html><html><head><title>x</title>' + (og == null ? '' : '<meta property="og:image" content="' + og + '" />') + '</head><body></body></html>';
const respond = (body, status) => new Response(body, { status: status || 200, headers: { 'content-type': 'text/html' } });

function memStore() {
  const docs = new Map();
  return { docs,
    async listPics() { return [...docs.values()].map((d) => ({ _id: d._id, handle: d.handle, slot: d.slot, srcId: d.srcId })); },
    async putPic(d) { docs.set(d._id, d); },
    async deletePics(ids) { ids.forEach((i) => docs.delete(i)); return ids.length; } };
}
const entry = (h, extra) => Object.assign({ handle: h, views: [3, 2, 1], posts: 3, readAt: '2026-12-26', thumbKeys: [], avatarKey: '' }, extra || {});
const T0 = Date.parse('2026-12-28T10:00:00Z');
const at = (ms) => () => new Date(ms);
const okProfile = (calls) => async (h) => { calls.push(h); return { ok: true, url: 'https://scontent.cdninstagram.com/v/' + h + '.jpg?sig=1' }; };
const picOk = (calls) => async (url) => { calls && calls.push(url); return { ok: true, bytes: pic('avatar') }; };
const step = (o) => picsLib().runPicStep(Object.assign({ entries: [], picUrls: new Map(), prevEntries: [], store: memStore(), handles: new Set(), fetchPic: picOk(), logger: console, now: at(T0) }, o));
const igOpts = (o) => Object.assign({ enabled: true, delayMs: 0, sleep: async () => {} }, o);

/* ---------- the page reader ---------- */
test('og:image: parsed in either attribute order and quote style, and the entities are decoded (&amp; becomes &)', () => {
  const { parseOgImage, decodeEntities } = IG();
  assert.equal(parseOgImage(page(OG)), 'https://scontent-xyz1-1.cdninstagram.com/v/t51/avatar_1.jpg?stp=dst-jpg&_nc_ht=scontent.cdninstagram.com&oh=00_A1');
  assert.equal(parseOgImage("<meta content='https://a.cdninstagram.com/x.jpg?a=1&#38;b=2&#x26;c=3' property='og:image'>"), 'https://a.cdninstagram.com/x.jpg?a=1&b=2&c=3');
  assert.equal(parseOgImage('<meta property="og:title" content="no"><meta property="og:description" content="x">'), '');
  assert.equal(parseOgImage(''), '');
  assert.equal(decodeEntities('a&amp;amp;b'), 'a&amp;b', 'decoded once, not twice');
  assert.equal(decodeEntities('x&bogus;y&#0;z&#x7f;'), 'x&bogus;yz', 'unknown names stay, control characters go');
});

test('profile fetch: fixed https host and path, redirect handled by us, no cookies, no login, desktop agent; returns the decoded address', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return respond(page(OG)); };
  const r = await IG().fetchProfileOgImage('Demo_Quill.1', { fetchImpl });
  assert.equal(r.ok, true); assert.ok(!r.url.includes('&amp;'));
  assert.equal(seen.length, 1); assert.equal(seen[0].url, 'https://www.instagram.com/Demo_Quill.1/');
  assert.equal(seen[0].init.redirect, 'manual'); assert.equal(seen[0].init.method, 'GET');
  const h = Object.keys(seen[0].init.headers).map((k) => k.toLowerCase());
  assert.ok(!h.includes('cookie') && !h.includes('authorization') && !h.includes('referer'));
  assert.match(seen[0].init.headers['user-agent'], /^VivelyDashboard\/1\.0/);
});

test('profile fetch: a handle that is not letters, digits, dot or underscore (1 to 30) is never fetched', async () => {
  let n = 0; const fetchImpl = async () => { n++; return respond(page(OG)); };
  for (const bad of ['', 'a b', 'a/b', 'a?x=1', 'https://evil.example/', '../x', 'a'.repeat(31), 'né', 'a\nb', '@demo', null, undefined, 5, '/', 'a#b'])
    assert.deepEqual(await IG().fetchProfileOgImage(bad, { fetchImpl }), { ok: false, reason: 'bad-handle', backoff: false }, String(bad));
  assert.equal(n, 0);
  assert.equal((await IG().fetchProfileOgImage('a'.repeat(30), { fetchImpl })).ok, true);
});

test('profile fetch: a redirect to another host is refused and never followed; a redirect to the login page is a wall', async () => {
  const calls = [];
  const to = (loc) => async (url) => { calls.push(url); return new Response(null, { status: 302, headers: { location: loc } }); };
  const off = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: to('https://evil.example/steal') });
  assert.deepEqual(off, { ok: false, reason: 'redirect', backoff: false }); assert.equal(calls.length, 1, 'the target was not requested');
  const same = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: to('https://www.instagram.com/demo_quill/') });
  assert.equal(same.reason, 'redirect'); assert.equal(calls.length, 2, 'not even a same-host redirect is followed');
  const wall = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: to('https://www.instagram.com/accounts/login/?next=/demo_quill/') });
  assert.deepEqual(wall, { ok: false, reason: 'login-wall', backoff: true });
});

test('profile fetch: a page with no og:image is "no-image"; 429 is a rate limit, 403 a block; 404 is a plain failure', async () => {
  assert.deepEqual(await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond(page(null)) }), { ok: false, reason: 'no-image', backoff: true });
  assert.deepEqual(await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond('no', 429) }), { ok: false, reason: 'rate-limit', backoff: true });
  assert.deepEqual(await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond('no', 403) }), { ok: false, reason: 'blocked', backoff: true });
  assert.deepEqual(await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond('no', 404) }), { ok: false, reason: 'not-found', backoff: false });
  assert.equal((await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond('no', 500) })).backoff, false);
  assert.equal((await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => { throw new Error('boom https://secret.example/?t=1'); } })).reason, 'network');
});

test('profile fetch: an og:image on a host that is not cdninstagram.com or fbcdn.net, or not https, is refused', async () => {
  for (const bad of ['https://evil.example/a.jpg', 'https://evilcdninstagram.com/a.jpg', 'http://a.cdninstagram.com/a.jpg', 'https://a.cdninstagram.com.evil.example/a.jpg', 'https://169.254.169.254/a.jpg', 'javascript:alert(1)']) {
    const r = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond(page(bad)) });
    assert.deepEqual(r, { ok: false, reason: 'bad-image-host', backoff: false }, bad);
  }
  assert.equal((await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => respond(page('https://scontent.fbcdn.net/a.jpg')) })).ok, true);
});

test('profile fetch: the body is read as a stream and cut at the cap; an og:image after the cap is not seen, and reading stops', async () => {
  let pulled = 0;
  const chunk = Buffer.alloc(64 * 1024, 32);
  const body = new ReadableStream({ pull(c) { if (pulled >= 40) { c.enqueue(Buffer.from(page(OG))); c.close(); return; } pulled++; c.enqueue(chunk); } });
  const r = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => new Response(body, { status: 200 }) });
  assert.equal(r.ok, false); assert.ok(pulled <= 10, 'stopped near 512 KB, not at 2.5 MB: ' + pulled);
  const early = new Response(Buffer.concat([Buffer.from(page(OG)), Buffer.alloc(2 * 1024 * 1024, 32)]), { status: 200 });
  assert.equal((await IG().fetchProfileOgImage('demo_quill', { fetchImpl: async () => early })).ok, true, 'an og:image inside the cap is found');
});

test('profile fetch: a stalled page is cut at the time limit', async () => {
  const stall = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const t = Date.now();
  const r = await IG().fetchProfileOgImage('demo_quill', { fetchImpl: stall, timeoutMs: 80 });
  assert.deepEqual(r, { ok: false, reason: 'timeout', backoff: false }); assert.ok(Date.now() - t < 2000);
});

/* ---------- inside the picture step ---------- */
test('step: with no bot avatar the profile picture goes through the unchanged pipeline (clean JPEG, random key, only a stamp stored)', async () => {
  const profile = [], pics = [];
  const store = memStore();
  const res = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), store, fetchPic: picOk(pics), ig: igOpts({ fetchProfile: okProfile(profile) }) });
  const e = res.entries[0];
  assert.match(e.avatarKey, /^[0-9a-f]{24}$/); assert.equal(store.docs.size, 1); assert.equal(store.docs.get(e.avatarKey).slot, 'avatar');
  assert.deepEqual(profile, ['demo_quill']); assert.equal(pics.length, 1);
  assert.equal(e.igAt, '2026-12-28T10:00:00.000Z');
  assert.ok(!JSON.stringify(e).includes('cdninstagram'), 'no address inside the entry'); assert.ok(!JSON.stringify(res.stats).includes('cdninstagram'));
  assert.equal(res.stats.igFetched, 1); assert.equal(res.stats.fetched, 1);
});

test('step: a valid bot-written avatar_url wins and no profile is fetched; an invalid one lets the profile fill in', async () => {
  const profile = [], pics = [];
  const good = new Map([['demo_quill', { a: 'https://a.cdninstagram.com/v/bot.jpg?x=1', t: ['', '', ''] }]]);
  const r1 = await step({ entries: [entry('demo_quill')], picUrls: good, handles: new Set(['demo_quill']), fetchPic: picOk(pics), ig: igOpts({ fetchProfile: okProfile(profile) }) });
  assert.equal(profile.length, 0); assert.match(pics[0], /bot\.jpg/); assert.ok(r1.entries[0].avatarKey); assert.equal(r1.entries[0].igAt, undefined);
  const bad = new Map([['demo_quill', { a: 'https://evil.example/x.jpg', t: ['', '', ''] }]]);
  const r2 = await step({ entries: [entry('demo_quill')], picUrls: bad, handles: new Set(['demo_quill']), fetchPic: picOk(pics), ig: igOpts({ fetchProfile: okProfile(profile) }) });
  assert.deepEqual(profile, ['demo_quill']); assert.ok(r2.entries[0].avatarKey);
});

test('step: an invalid handle, or one not on an open brand link, never reaches the profile fetch', async () => {
  const profile = [];
  const names = ['bad handle', 'a/b', 'x'.repeat(31), 'UPPER', 'not_open', 'good_one'];
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names.filter((n) => n !== 'not_open')), ig: igOpts({ fetchProfile: okProfile(profile) }) });
  assert.deepEqual(profile, ['good_one']); assert.equal(res.entries.length, 6);
});

test('step: an address that is not on the picture host list is refused by the pipeline even if the profile reader returned it', async () => {
  let n = 0;
  const res = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), fetchPic: async () => { n++; return { ok: true, bytes: pic('avatar') }; },
    ig: igOpts({ fetchProfile: async () => ({ ok: true, url: 'https://evil.example/a.jpg' }) }) });
  assert.equal(n, 0); assert.equal(res.entries[0].avatarKey, ''); assert.equal(res.stats.refused, 1);
});

test('step: HTTP 429 stops the run at once; a login wall or 403 only after 3 refusals in a row; every asked creator is remembered', async () => {
  const names = ['sample_a', 'sample_b', 'sample_c', 'sample_d', 'sample_e'];
  const calls = [];
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ fetchProfile: async (h) => { calls.push(h); return { ok: false, reason: 'rate-limit', backoff: true }; } }) });
  assert.deepEqual(calls, ['sample_a']); assert.equal(res.stats.igBackoff, 1); assert.equal(res.stats.igFailed, 1);
  assert.ok(res.entries[0].igAt && res.entries[1].igAt === undefined);
  const calls2 = [];
  const wall = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ fetchProfile: async (h) => { calls2.push(h); return { ok: false, reason: 'login-wall', backoff: true }; } }) });
  assert.deepEqual(calls2, ['sample_a', 'sample_b', 'sample_c']); assert.ok(wall.entries[2].igAt); assert.equal(wall.entries[3].igAt, undefined);
});

test('step: at most max profile fetches per run (default 15); the rest wait for the next run', async () => {
  assert.equal(picsLib().IG_DEFAULTS.max, 15); assert.equal(picsLib().IG_DEFAULTS.delayMs, 1500);
  const names = Array.from({ length: 30 }, (_, i) => 'sample_c' + i);
  const calls = [];
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ fetchProfile: okProfile(calls) }) });
  assert.equal(calls.length, 15); assert.equal(res.entries.filter((e) => e.avatarKey).length, 15);
  const next = await step({ entries: names.map((h) => entry(h)), handles: new Set(names), prevEntries: res.entries, store: memStore(), ig: igOpts({ fetchProfile: okProfile(calls) }) });
  assert.equal(calls.length, 30, 'the second run takes the other 15 (the first 15 are cached)');
  assert.equal(next.stats.igCached, 15);
  const three = []; await step({ entries: names.map((h) => entry(h)), handles: new Set(names), ig: igOpts({ max: 3, fetchProfile: okProfile(three) }) });
  assert.equal(three.length, 3);
});

test('step: a pause between profile fetches (none before the first)', async () => {
  const waits = [];
  await step({ entries: ['sample_a', 'sample_b', 'sample_c'].map((h) => entry(h)), handles: new Set(['sample_a', 'sample_b', 'sample_c']),
    ig: igOpts({ delayMs: 1500, sleep: async (ms) => { waits.push(ms); }, fetchProfile: okProfile([]) }) });
  assert.deepEqual(waits, [1500, 1500]);
});

test('step: a success is cached for days (no fetch, same key); a failure only for hours, then it is tried again', async () => {
  const calls = [];
  const first = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), store: memStore(), ig: igOpts({ fetchProfile: okProfile(calls) }) });
  const keep = first.entries[0].avatarKey; assert.ok(keep);
  const store = memStore(); const seed = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), store, ig: igOpts({ fetchProfile: okProfile([]) }) });
  const again = await step({ entries: [entry('demo_quill')], prevEntries: seed.entries, store, handles: new Set(['demo_quill']), now: at(T0 + 4 * 86400000), ig: igOpts({ fetchProfile: okProfile(calls) }) });
  assert.equal(calls.length, 1, 'no new profile fetch after 4 days'); assert.equal(again.entries[0].avatarKey, seed.entries[0].avatarKey); assert.equal(again.stats.igCached, 1);
  const later = await step({ entries: [entry('demo_quill')], prevEntries: seed.entries, store, handles: new Set(['demo_quill']), now: at(T0 + 6 * 86400000), ig: igOpts({ fetchProfile: okProfile(calls) }) });
  assert.equal(calls.length, 2, 'after 6 days it is read again'); assert.equal(later.stats.igCached, 0);
  const failing = await step({ entries: [entry('sample_f')], handles: new Set(['sample_f']), ig: igOpts({ fetchProfile: async () => ({ ok: false, reason: 'not-found' }) }) });
  assert.ok(failing.entries[0].igAt);
  const fcalls = [];
  const soon = await step({ entries: [entry('sample_f')], prevEntries: failing.entries, handles: new Set(['sample_f']), now: at(T0 + 3600000), ig: igOpts({ fetchProfile: okProfile(fcalls) }) });
  assert.equal(fcalls.length, 0, 'a failure is remembered for a while'); assert.equal(soon.stats.igCached, 1);
  const retry = await step({ entries: [entry('sample_f')], prevEntries: failing.entries, handles: new Set(['sample_f']), now: at(T0 + 13 * 3600000), ig: igOpts({ fetchProfile: okProfile(fcalls) }) });
  assert.equal(fcalls.length, 1, 'but much shorter than a success'); assert.ok(retry.entries[0].avatarKey);
});

test('step: switch off (ig not enabled, or no ig at all) fetches no profile and adds no stamp and no extra stats', async () => {
  const calls = [];
  for (const ig of [undefined, { enabled: false, fetchProfile: okProfile(calls) }]) {
    const res = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), ig });
    assert.equal(calls.length, 0); assert.equal(res.entries[0].avatarKey, ''); assert.equal(res.entries[0].igAt, undefined);
    assert.deepEqual(Object.keys(res.stats).sort(), ['at', 'considered', 'counts', 'failed', 'fetched', 'refused', 'unchanged', 'withPicture']);
  }
});

test('step: a profile failure or crash leaves the avatar empty (or as it was) and the step still succeeds for everyone else', async () => {
  const names = ['sample_a', 'sample_b', 'sample_c'];
  const res = await step({ entries: names.map((h) => entry(h)), handles: new Set(names),
    ig: igOpts({ fetchProfile: async (h) => { if (h === 'sample_a') throw new Error('boom'); if (h === 'sample_b') return { ok: false, reason: 'not-found' }; return { ok: true, url: 'https://a.cdninstagram.com/v/c.jpg' }; } }) });
  assert.equal(res.entries[0].avatarKey, ''); assert.equal(res.entries[1].avatarKey, ''); assert.ok(res.entries[2].avatarKey);
  assert.equal(res.stats.igFailed, 2);
  const held = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), ig: igOpts({ fetchProfile: okProfile([]) }) });
  const store = memStore(); const first = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), store, ig: igOpts({ fetchProfile: okProfile([]) }) });
  const failed = await step({ entries: [entry('demo_quill')], prevEntries: first.entries, store, handles: new Set(['demo_quill']), now: at(T0 + 9 * 86400000), ig: igOpts({ fetchProfile: async () => ({ ok: false, reason: 'timeout' }) }) });
  assert.equal(failed.entries[0].avatarKey, first.entries[0].avatarKey, 'the old picture is kept when the profile cannot be read'); assert.ok(held);
  const picFail = await step({ entries: [entry('demo_quill')], handles: new Set(['demo_quill']), fetchPic: async () => ({ ok: false, reason: 'status' }), ig: igOpts({ fetchProfile: okProfile([]) }) });
  assert.equal(picFail.entries[0].avatarKey, ''); assert.equal(picFail.stats.failed, 1);
});

/* ---------- the switch and the wiring ---------- */
test('config: PERF_IG_PROFILE_PICS defaults ON, is off for 0 false off no; max defaults 15; delay defaults 1500; bad numbers fall back', () => {
  const cfg = P().parseConfig;
  assert.equal(cfg({}).igProfilePics, true);
  for (const v of ['', '1', 'true', 'on', 'maybe']) assert.equal(cfg({ PERF_IG_PROFILE_PICS: v }).igProfilePics, true, v);
  for (const v of ['0', 'false', 'off', 'no', ' OFF ', 'No']) assert.equal(cfg({ PERF_IG_PROFILE_PICS: v }).igProfilePics, false, v);
  assert.equal(cfg({}).igProfileMax, 15); assert.equal(cfg({ PERF_IG_PROFILE_MAX: '5' }).igProfileMax, 5); assert.equal(cfg({ PERF_IG_PROFILE_MAX: '0' }).igProfileMax, 0);
  for (const v of ['x', '-1', '1.5', '101', '']) assert.equal(cfg({ PERF_IG_PROFILE_MAX: v }).igProfileMax, 15, v);
  assert.equal(cfg({}).igProfileDelayMs, 1500); assert.equal(cfg({ PERF_IG_PROFILE_DELAY_MS: '0' }).igProfileDelayMs, 0); assert.equal(cfg({ PERF_IG_PROFILE_DELAY_MS: 'x' }).igProfileDelayMs, 1500);
});

test('wiring: server.js hands the three settings to the sync; the profile reader is only used with PERF_REACH_PICS on', () => {
  const src = fs.readFileSync(ROOT + 'server.js', 'utf8');
  for (const k of ['igProfilePics: perfCfg.igProfilePics', 'igProfileMax: perfCfg.igProfileMax', 'igProfileDelayMs: perfCfg.igProfileDelayMs']) assert.ok(src.includes(k), k);
  const ps = fs.readFileSync(ROOT + 'server/perf-sync.js', 'utf8');
  assert.ok(ps.includes('enabled: !!(d.reachPics && d.igProfilePics)'));
  assert.ok(!/instagram\.com/.test(fs.readFileSync(ROOT + 'server/creator-pics.js', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')), 'the host lives only in ig-profile.js');
});
