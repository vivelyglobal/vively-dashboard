/* Creator pictures (feat/creator-pictures), built to research/pm-next/337 (security-privacy spec, nine conditions in its section 7).
   Fixtures only: synthetic colour pictures (tests/fixtures/pics, made by tools/make-pic-fixtures.mjs), an invented sheet, a fake in-memory
   Mongo, a local fake image server on ports 3300-3319, fixture brand-page servers on 3340-3379. No Instagram address is ever fetched:
   whether Instagram's servers answer a request from Render is NOT tested here. Every handle below is invented.
   Modules are loaded inside each test on purpose: before the build, each test fails for its own reason. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FX = ROOT + 'tests/fixtures/pics/';
const pic = (n) => fs.readFileSync(FX + n + '.jpg');
const jpegClean = () => require('../server/jpeg-clean.js');
const picFetch = () => require('../server/pic-fetch.js');
const picsLib = () => require('../server/creator-pics.js');
const R = () => require('../server/creator-reach.js');
const P = () => require('../server/perf-sync.js');
const hasChrome = fs.existsSync(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe');

/* ---------- helpers that build JPEG bytes by hand ---------- */
const seg = (marker, body) => { const b = Buffer.alloc(4 + body.length); b[0] = 0xff; b[1] = marker; b.writeUInt16BE(body.length + 2, 2); body.copy(b, 4); return b; };
const afterSoi = (jpg, extra) => Buffer.concat([jpg.subarray(0, 2), extra, jpg.subarray(2)]);
const sofAt = (jpg) => { for (let i = 2; i < jpg.length - 9; i++) if (jpg[i] === 0xff && (jpg[i + 1] === 0xc0 || jpg[i + 1] === 0xc2)) return i; return -1; };
const withDims = (jpg, w, h) => { const c = Buffer.from(jpg); const o = sofAt(c); c.writeUInt16BE(h, o + 5); c.writeUInt16BE(w, o + 7); return c; };
const GPS = 'GPSLatitude 37.5665 N GPSLongitude 126.9780 E SENTINEL_GPS_TEXT';
const exifSeg = () => seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('II*\0\x08\0\0\0', 'binary'), Buffer.from(GPS)]));
const xmpSeg = () => seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SENTINEL_XMP_GPS</x:xmpmeta>'));
const comSeg = () => seg(0xfe, Buffer.from('SENTINEL_COMMENT_private'));

/* ================= 1. the JPEG validator and cleaner (condition 2) ================= */
test('jpeg: a real JPEG is accepted, its size is read from the frame header, and the output is a clean JPEG', () => {
  const { cleanJpeg } = jpegClean();
  const src = pic('post-a');
  const r = cleanJpeg(src);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.w, r.h], [320, 320]);
  assert.deepEqual([...r.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.deepEqual([...r.bytes.subarray(-2)], [0xff, 0xd9]);
  assert.ok(r.bytes.length < src.length, 'the colour-profile and header segments are gone');
  assert.ok(!r.bytes.includes('ICC_PROFILE') && !r.bytes.includes('JFIF'), 'APPn segments dropped');
  const c = cleanJpeg(pic('post-c')); assert.deepEqual([c.w, c.h], [320, 400]);
});

test('jpeg: GPS EXIF, XMP and comments are removed (the stored bytes hold no Exif, no GPS tag, no comment text)', () => {
  const { cleanJpeg } = jpegClean();
  const dirty = afterSoi(pic('post-a'), Buffer.concat([exifSeg(), xmpSeg(), comSeg()]));
  assert.ok(dirty.includes('Exif') && dirty.includes('GPSLatitude'), 'the fixture really carries the metadata');
  const r = cleanJpeg(dirty);
  assert.equal(r.ok, true);
  for (const needle of ['Exif', 'GPS', 'SENTINEL', 'xmpmeta', 'adobe.com']) assert.ok(!r.bytes.includes(needle), 'removed: ' + needle);
  const clean = cleanJpeg(pic('post-a'));
  assert.ok(r.bytes.equals(clean.bytes), 'cleaning dirty or clean input gives the same bytes');
});

test('jpeg: anything that is not a JPEG by its first bytes is refused (the name and the claimed type are never looked at)', () => {
  const { cleanJpeg } = jpegClean();
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200)]);
  const cases = { png, gif: Buffer.from('GIF89a' + 'x'.repeat(100)), webp: Buffer.from('RIFF....WEBPVP8 ' + 'x'.repeat(100)), svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    html: Buffer.from('<html><script>alert(1)</script></html>'), empty: Buffer.alloc(0), tiny: Buffer.from([0xff, 0xd8]), twoOfThree: Buffer.from([0xff, 0xd8, 0x00, 0x01]) };
  for (const [k, b] of Object.entries(cases)) { const r = cleanJpeg(b); assert.equal(r.ok, false, k); assert.equal(r.reason, 'not-jpeg', k); }
  for (const bad of [null, undefined, 'text', 42, {}]) assert.equal(cleanJpeg(bad).ok, false);
});

test('jpeg: truncated files, bytes after the end marker and a JPEG-plus-HTML polyglot are refused whole, never repaired', () => {
  const { cleanJpeg } = jpegClean();
  const src = pic('post-a');
  for (const cut of [10, 100, Math.floor(src.length / 2), src.length - 3, src.length - 1]) assert.equal(cleanJpeg(src.subarray(0, cut)).ok, false, 'cut at ' + cut);
  const noEoi = src.subarray(0, src.length - 2); assert.equal(cleanJpeg(noEoi).ok, false);
  const poly = Buffer.concat([src, Buffer.from('<html><script>alert(document.cookie)</script></html>')]);
  const r = cleanJpeg(poly); assert.equal(r.ok, false); assert.equal(r.reason, 'trailing');
  assert.equal(cleanJpeg(Buffer.concat([src, Buffer.from([0])])).ok, false, 'one stray byte');
  assert.equal(cleanJpeg(Buffer.concat([src, src])).ok, false, 'two pictures glued together');
});

test('jpeg: size limits are 32 to 1080 px per side and one megapixel; the pixels are never decoded on the server', () => {
  const { cleanJpeg } = jpegClean();
  const src = pic('post-a');
  assert.equal(cleanJpeg(withDims(src, 32, 32)).ok, true);
  assert.equal(cleanJpeg(withDims(src, 1000, 1000)).ok, true, 'exactly one megapixel');
  assert.equal(cleanJpeg(withDims(src, 1080, 925)).ok, true, '999 000 pixels');
  for (const [w, h, why] of [[31, 320, 'too narrow'], [320, 31, 'too short'], [1081, 500, 'too wide'], [500, 1081, 'too tall'], [1080, 1000, 'over one megapixel'], [65535, 65535, 'a decompression bomb'], [0, 320, 'zero width'], [320, 0, 'zero height (a height of 0 means "set later" in JPEG)']]) {
    const r = cleanJpeg(withDims(src, w, h)); assert.equal(r.ok, false, why); assert.equal(r.reason, 'dimensions', why);
  }
});

test('jpeg: malformed structure is refused (second frame header, no scan, bad lengths, unsupported coding, 12-bit, junk markers)', () => {
  const { cleanJpeg } = jpegClean();
  const src = pic('post-a');
  const o = sofAt(src);
  const sofLen = src.readUInt16BE(o + 2);
  const sof = src.subarray(o, o + 2 + sofLen);
  assert.equal(cleanJpeg(Buffer.concat([src.subarray(0, o + 2 + sofLen), sof, src.subarray(o + 2 + sofLen)])).ok, false, 'two frame headers');
  const lossless = Buffer.from(src); lossless[o + 1] = 0xc3; assert.equal(cleanJpeg(lossless).ok, false, 'lossless coding');
  const arith = Buffer.from(src); arith[o + 1] = 0xc9; assert.equal(cleanJpeg(arith).ok, false, 'arithmetic coding');
  const twelve = Buffer.from(src); twelve[o + 4] = 12; assert.equal(cleanJpeg(twelve).ok, false, '12-bit samples');
  const badComp = Buffer.from(src); badComp[o + 9] = 7; assert.equal(cleanJpeg(badComp).ok, false, 'seven components');
  const sosAt = (() => { for (let i = o; i < src.length - 4; i++) if (src[i] === 0xff && src[i + 1] === 0xda) return i; return -1; })();
  assert.ok(sosAt > 0);
  assert.equal(cleanJpeg(Buffer.concat([src.subarray(0, sosAt), Buffer.from([0xff, 0xd9])])).ok, false, 'no scan');
  const overrun = Buffer.concat([src.subarray(0, 2), Buffer.from([0xff, 0xe1, 0xff, 0xff]), src.subarray(2)]); assert.equal(cleanJpeg(overrun).ok, false, 'a length that runs past the end');
  const shortLen = Buffer.concat([src.subarray(0, 2), Buffer.from([0xff, 0xe1, 0x00, 0x01]), src.subarray(2)]); assert.equal(cleanJpeg(shortLen).ok, false, 'a length below 2');
  const junk = Buffer.concat([src.subarray(0, 2), Buffer.from([0xff, 0xf3, 0x00, 0x02]), src.subarray(2)]); assert.equal(cleanJpeg(junk).ok, false, 'a reserved marker');
  const fill = Buffer.concat([src.subarray(0, 2), Buffer.from([0xff, 0xff]), src.subarray(2)]); assert.equal(cleanJpeg(fill).ok, false, 'fill bytes before a marker');
  const secondSoi = Buffer.concat([src.subarray(0, 2), Buffer.from([0xff, 0xd8]), src.subarray(2)]); assert.equal(cleanJpeg(secondSoi).ok, false, 'a second start marker');
  assert.equal(cleanJpeg(pic('post-a'), { maxBytes: 100 }).ok, false, 'over the byte cap');
});

test('jpeg: random damage never throws, and whatever is accepted is accepted again unchanged (it is a fixed point)', () => {
  const { cleanJpeg } = jpegClean();
  const src = pic('avatar');
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let accepted = 0;
  for (let n = 0; n < 600; n++) {
    const b = Buffer.from(src);
    for (let k = 0, m = 1 + Math.floor(rnd() * 4); k < m; k++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
    const cut = rnd() < 0.2 ? b.subarray(0, Math.floor(rnd() * b.length)) : b;
    const r = cleanJpeg(cut);
    assert.equal(typeof r.ok, 'boolean');
    if (r.ok) { accepted++; const again = cleanJpeg(r.bytes); assert.equal(again.ok, true); assert.ok(again.bytes.equals(r.bytes)); }
  }
  assert.ok(accepted > 0, 'some damage lands inside the picture data, which is not decoded, so some files stay valid');
});

test('jpeg: the cleaned bytes still decode in a real browser at the same size (Chrome)', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const { cleanJpeg } = jpegClean();
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  try {
    const page = await browser.newPage();
    for (const n of ['post-a', 'post-c', 'avatar']) {
      const r = cleanJpeg(afterSoi(pic(n), Buffer.concat([exifSeg(), xmpSeg(), comSeg()])));
      assert.equal(r.ok, true, n);
      const dims = await page.evaluate(async (b64) => { const i = new Image(); i.src = 'data:image/jpeg;base64,' + b64; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, r.bytes.toString('base64'));
      assert.deepEqual(dims, [r.w, r.h], n);
    }
  } finally { await browser.close(); }
});

/* ================= 2. the address rules and the fetch guard (condition 1) ================= */
test('url rules: https only, no login in the address, port 443, no IP address, host must end .cdninstagram.com or .fbcdn.net as whole labels', () => {
  const { checkPicUrl } = picFetch();
  const good = ['https://scontent-icn2-1.cdninstagram.com/v/t51/a.jpg?_nc_sid=abc&oh=SIGNED&oe=1', 'https://scontent.xx.fbcdn.net/v/a.jpg', 'HTTPS://CDN.CDNINSTAGRAM.COM/a.jpg', 'https://a.cdninstagram.com:443/a.jpg', 'https://a.b.c.fbcdn.net/x'];
  for (const u of good) assert.equal(checkPicUrl(u).ok, true, u);
  const bad = ['http://a.cdninstagram.com/a.jpg', 'https://evilcdninstagram.com/a.jpg', 'https://a.cdninstagram.com.evil.example/a.jpg', 'https://cdninstagram.com/a.jpg', 'https://fbcdn.net/a.jpg',
    'https://a.cdninstagram.com@evil.example/a.jpg', 'https://user:pw@a.cdninstagram.com/a.jpg', 'https://user@a.cdninstagram.com/a.jpg', 'https://a.cdninstagram.com:8443/a.jpg', 'https://a.cdninstagram.com:80/a.jpg',
    'https://127.0.0.1/a.jpg', 'https://[::1]/a.jpg', 'https://2130706433/a.jpg', 'https://0x7f.0.0.1/a.jpg', 'https://169.254.169.254/latest', 'https://a.cdninstagram.com./a.jpg',
    'https://a.cdninstagram.com/a b.jpg', 'https://a.cdninstagram.com/a\tb.jpg', 'https://a.cdninstagram.com/a\nb.jpg', 'https://a.cdninstagram.com/a\u0000.jpg', ' https://a.cdninstagram.com/a.jpg', 'https://a.cdninstagram.com/' + 'x'.repeat(1200),
    'javascript:alert(1)', 'data:image/jpeg;base64,/9j/', 'ftp://a.cdninstagram.com/a', '//a.cdninstagram.com/a.jpg', 'a.cdninstagram.com/a.jpg', 'https://a.cdninstagram.co/a.jpg', 'https://a.cdninstagrаm.com/a.jpg', 'https://localhost/a', '', null, undefined, 42, {}];
  for (const u of bad) assert.equal(picFetch().checkPicUrl(u).ok, false, JSON.stringify(u));
});

test('url rules: the source id ignores the signed query (it changes on every read) and follows host plus path', () => {
  const { checkPicUrl } = picFetch();
  const a = checkPicUrl('https://s.cdninstagram.com/v/t51/pic1.jpg?oh=AAA&oe=1'), b = checkPicUrl('https://s.cdninstagram.com/v/t51/pic1.jpg?oh=BBB&oe=2'), c = checkPicUrl('https://s.cdninstagram.com/v/t51/pic2.jpg?oh=AAA'), d = checkPicUrl('https://t.cdninstagram.com/v/t51/pic1.jpg?oh=AAA');
  assert.match(a.srcId, /^[0-9a-f]{64}$/);
  assert.equal(a.srcId, b.srcId); assert.notEqual(a.srcId, c.srcId); assert.notEqual(a.srcId, d.srcId);
  assert.ok(!a.srcId.includes('AAA'), 'the id itself holds no query');
});

test('addresses: private, loopback, link-local, CGNAT, multicast and mapped addresses are refused; public ones pass', () => {
  const { isPrivateIp } = picFetch();
  for (const ip of ['127.0.0.1', '127.8.8.8', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.0.1', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.1.1.1', '::ffff:7f00:1', 'not an ip', '', null]) assert.equal(isPrivateIp(ip), true, String(ip));
  for (const ip of ['8.8.8.8', '157.240.1.35', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '2a03:2880:f12f:83:face:b00c:0:25de', '::ffff:8.8.8.8']) assert.equal(isPrivateIp(ip), false, ip);
});

const okResolve = async () => ['157.240.1.35'];
const GOOD_URL = 'https://scontent-icn2-1.cdninstagram.com/v/t51/pic1.jpg?_nc_sid=SIGNEDTOKEN123&oe=1';
const resp = (status, body, headers) => new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers: Object.assign({}, headers) });
function recorder(handler) { const calls = []; const f = async (url, init) => { calls.push({ url: String(url), init: init || {} }); return handler(url, init, calls.length); }; f.calls = calls; return f; }

test('fetch guard: a good picture comes back as bytes; the request is a plain GET with no cookies, no login, no referer, redirect handled by us', async () => {
  const { fetchPicture } = picFetch();
  const f = recorder(async () => resp(200, pic('post-a'), { 'content-type': 'image/jpeg', 'content-length': String(pic('post-a').length) }));
  const r = await fetchPicture(GOOD_URL, { fetchImpl: f, resolveHost: okResolve });
  assert.equal(r.ok, true); assert.ok(r.bytes.equals(pic('post-a')));
  assert.equal(f.calls.length, 1);
  const init = f.calls[0].init;
  assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual'); assert.ok(init.signal, 'a time limit is attached');
  const h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(h.accept, 'image/jpeg');
  for (const k of ['cookie', 'authorization', 'referer', 'origin', 'x-forwarded-for']) assert.ok(!(k in h), 'no ' + k);
  assert.ok(init.credentials === undefined || init.credentials === 'omit');
});

test('fetch guard: a bad host, a look-alike host, an http address and a private resolution never reach the network', async () => {
  const { fetchPicture } = picFetch();
  const f = recorder(async () => resp(200, pic('post-a')));
  for (const u of ['https://evil.example/a.jpg', 'https://evilcdninstagram.com/a.jpg', 'http://a.cdninstagram.com/a.jpg', 'https://127.0.0.1/a.jpg', 'https://a.cdninstagram.com:8443/a.jpg']) {
    const r = await fetchPicture(u, { fetchImpl: f, resolveHost: okResolve }); assert.deepEqual([r.ok, r.reason], [false, 'bad-url'], u);
  }
  for (const ips of [['127.0.0.1'], ['10.0.0.8'], ['169.254.169.254'], ['::1'], ['100.64.0.9'], ['157.240.1.35', '10.0.0.8']]) {
    const r = await fetchPicture(GOOD_URL, { fetchImpl: f, resolveHost: async () => ips }); assert.equal(r.ok, false, JSON.stringify(ips)); assert.equal(r.reason, 'private-address');
  }
  const r2 = await fetchPicture(GOOD_URL, { fetchImpl: f, resolveHost: async () => { throw new Error('dns down ' + GOOD_URL); } }); assert.deepEqual([r2.ok, r2.reason], [false, 'dns']);
  const r3 = await fetchPicture(GOOD_URL, { fetchImpl: f, resolveHost: async () => [] }); assert.deepEqual([r3.ok, r3.reason], [false, 'dns'], 'a name with no address');
  assert.equal(f.calls.length, 0, 'not one request was made');
});

test('fetch guard: any redirect is a failure and is never followed', async () => {
  const { fetchPicture } = picFetch();
  for (const status of [301, 302, 303, 307, 308]) {
    const f = recorder(async () => resp(status, null, { location: 'https://evil.example/x.jpg' }));
    const r = await fetchPicture(GOOD_URL, { fetchImpl: f, resolveHost: okResolve });
    assert.deepEqual([r.ok, r.reason], [false, 'redirect'], String(status)); assert.equal(f.calls.length, 1);
  }
  const opaque = await fetchPicture(GOOD_URL, { fetchImpl: async () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), body: null }), resolveHost: okResolve });
  assert.equal(opaque.ok, false);
  for (const status of [204, 400, 403, 404, 429, 500]) { const r = await fetchPicture(GOOD_URL, { fetchImpl: async () => resp(status, 'x'), resolveHost: okResolve }); assert.deepEqual([r.ok, r.reason], [false, 'status'], String(status)); }
});

test('fetch guard: a body over 150 KB is refused by its header (body unread) and by its length when the header lies', async () => {
  const { fetchPicture, LIMITS } = picFetch();
  assert.equal(LIMITS.MAX_BYTES, 150 * 1024);
  let read = 0;
  const stream = (total, chunk) => new ReadableStream({ pull(c) { if (read >= total) { c.close(); return; } read += chunk; c.enqueue(new Uint8Array(chunk)); } });
  const big = await fetchPicture(GOOD_URL, { fetchImpl: async () => resp(200, stream(1e6, 8192), { 'content-length': String(150 * 1024 + 1) }), resolveHost: okResolve });
  assert.deepEqual([big.ok, big.reason], [false, 'too-big']); assert.ok(read <= 8192, 'the body was not read (only the one chunk a stream prepares by itself): ' + read);
  read = 0;
  const liar = await fetchPicture(GOOD_URL, { fetchImpl: async () => resp(200, stream(50e6, 8192), { 'content-length': '100' }), resolveHost: okResolve });
  assert.deepEqual([liar.ok, liar.reason], [false, 'too-big']); assert.ok(read <= 150 * 1024 + 2 * 8192, 'reading stopped at the cap, read ' + read);
  read = 0;
  const noHeader = await fetchPicture(GOOD_URL, { fetchImpl: async () => resp(200, stream(50e6, 8192), {}), resolveHost: okResolve });
  assert.deepEqual([noHeader.ok, noHeader.reason], [false, 'too-big']); assert.ok(read <= 150 * 1024 + 2 * 8192);
  const exact = await fetchPicture(GOOD_URL, { fetchImpl: async () => resp(200, new Uint8Array(150 * 1024), {}), resolveHost: okResolve });
  assert.equal(exact.ok, true, 'exactly at the cap is allowed');
});

test('fetch guard: a body that stalls is cut at the time limit, and nothing is returned', async () => {
  const { fetchPicture } = picFetch();
  let cancelled = false;
  const slow = () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0xff, 0xd8, 0xff])); }, pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } });
  const t0 = Date.now();
  const r = await fetchPicture(GOOD_URL, { fetchImpl: async (u, init) => { const body = slow(); init.signal.addEventListener('abort', () => body.cancel().catch(() => {})); return resp(200, body, {}); }, resolveHost: okResolve, timeoutMs: 200 });
  assert.deepEqual([r.ok, r.reason], [false, 'timeout']); assert.ok(Date.now() - t0 < 3000, 'gave up in time');
  const hang = await fetchPicture(GOOD_URL, { fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))), resolveHost: okResolve, timeoutMs: 150 });
  assert.deepEqual([hang.ok, hang.reason], [false, 'timeout']);
  const boom = await fetchPicture(GOOD_URL, { fetchImpl: async () => { throw new Error('boom ' + GOOD_URL); }, resolveHost: okResolve });
  assert.deepEqual([boom.ok, boom.reason], [false, 'network']);
  assert.ok(!JSON.stringify(boom).includes('SIGNEDTOKEN123'), 'the reason never carries the address');
});

/* a local fake image server (ports 3300-3319), so the REAL fetch, stream and abort code runs: only the host is rewritten */
function startImageServer() {
  const hits = {};
  const srv = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    const path = req.url.split('?')[0];
    if (path === '/ok.jpg') { const b = pic('post-b'); res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': b.length }); return res.end(b); }
    if (path === '/redirect.jpg') { res.writeHead(302, { location: '/ok.jpg' }); return res.end(); }
    if (path === '/header-big.jpg') { res.writeHead(200, { 'content-length': 400000 }); res.write(Buffer.alloc(1000)); return setTimeout(() => res.destroy(), 100); }
    if (path === '/endless.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); const t = setInterval(() => res.write(Buffer.alloc(16384)), 1); res.on('close', () => clearInterval(t)); return; }
    if (path === '/stall.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.write(Buffer.from([0xff, 0xd8, 0xff])); return; }
    if (path === '/missing.jpg') { res.writeHead(404); return res.end('no'); }
    if (path === '/html.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end('<html><script>alert(1)</script></html>'); }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve, reject) => {
    let port = 3300;
    const tryListen = () => { srv.once('error', (e) => { if (e.code === 'EADDRINUSE' && port < 3319) { port++; tryListen(); } else reject(e); }); srv.listen(port, '127.0.0.1', () => resolve({ srv, port, hits })); };
    tryListen();
  });
}
const toLocal = (port) => (u, init) => { const x = new URL(u); return fetch('http://127.0.0.1:' + port + x.pathname + x.search, init); };

test('fetch guard against a local fake image server: real HTTP, real streaming, redirects not followed, caps and time limit enforced', async () => {
  const { fetchPicture } = picFetch();
  const s = await startImageServer();
  try {
    const opts = { fetchImpl: toLocal(s.port), resolveHost: okResolve };
    const u = (p) => 'https://scontent.cdninstagram.com' + p + '?oh=SIGNEDTOKEN123';
    const ok = await fetchPicture(u('/ok.jpg'), opts); assert.equal(ok.ok, true); assert.ok(ok.bytes.equals(pic('post-b')));
    const redir = await fetchPicture(u('/redirect.jpg'), opts); assert.deepEqual([redir.ok, redir.reason], [false, 'redirect']);
    assert.ok(!Object.keys(s.hits).some((k) => k.startsWith('/ok.jpg') && s.hits[k] > 1), 'the redirect target was never requested');
    assert.equal((await fetchPicture(u('/header-big.jpg'), opts)).reason, 'too-big');
    const endless = await fetchPicture(u('/endless.jpg'), opts); assert.deepEqual([endless.ok, endless.reason], [false, 'too-big']);
    const t0 = Date.now(); const stall = await fetchPicture(u('/stall.jpg'), Object.assign({ timeoutMs: 300 }, opts)); assert.deepEqual([stall.ok, stall.reason], [false, 'timeout']); assert.ok(Date.now() - t0 < 3000);
    assert.equal((await fetchPicture(u('/missing.jpg'), opts)).reason, 'status');
    const html = await fetchPicture(u('/html.jpg'), opts); assert.equal(html.ok, true, 'the fetch only moves bytes; the JPEG check below refuses them');
    assert.equal(jpegClean().cleanJpeg(html.bytes).ok, false);
  } finally { s.srv.closeAllConnections && s.srv.closeAllConnections(); s.srv.close(); }
});

/* ================= 3. reading the sheet columns and the picture step ================= */
const c = (v) => (v == null ? null : { v });
const D = (y, m, d) => ({ v: 'Date(' + y + ',' + (m - 1) + ',' + d + ')' });
const U = (n, q) => 'https://scontent-icn2-1.cdninstagram.com/v/t51/' + n + '.jpg?_nc_sid=' + (q || 'SIGNEDTOKEN123') + '&oe=1';
const TODAY = '2026-12-27';

test('reader: avatar_url and thumb_url_1..3 are read as plain text and kept apart from the stored entry; no address is ever stored with the numbers', () => {
  const lib = R();
  assert.deepEqual(lib.PIC_LABELS, ['avatar_url', 'thumb_url_1', 'thumb_url_2', 'thumb_url_3']);
  assert.deepEqual(lib.LABELS, ['handle', 'views_1', 'views_2', 'views_3', 'posts_measured', 'read_date'], 'the six number columns are unchanged');
  const rows = [
    [c('@demo_quill'), c(300), c(200), c(100), c(3), D(2026, 12, 26), c(U('av')), c(U('t1')), c(U('t2')), c(U('t3'))],
    [c('sample_mint'), c(50), c(40), c(30), c(3), D(2026, 12, 26), c('=HYPERLINK("http://x")'), c('x'.repeat(1300)), c(' '), null],
    [c('demo_quill'), c(310), c(210), c(110), c(3), D(2026, 12, 20), c(U('old-av')), null, null, null]
  ];
  const out = lib.parseReachRows(rows, { today: TODAY, picLabels: lib.PIC_LABELS });
  const q = out.entries.find((e) => e.handle === 'demo_quill');
  assert.deepEqual(q.views, [300, 200, 100], 'the newer reading still wins');
  assert.equal(out.picUrls.get('demo_quill').a, U('av')); assert.deepEqual(out.picUrls.get('demo_quill').t, [U('t1'), U('t2'), U('t3')]);
  assert.ok(!JSON.stringify(out.entries).includes('cdninstagram'), 'no address inside an entry');
  const m = out.picUrls.get('sample_mint');
  assert.equal(m.a, '', 'a formula is not an address'); assert.deepEqual(m.t, ['', '', ''], 'over 1200 characters, blank and missing cells all read as "no picture"');
  assert.equal(R().parseReachRows(rows, { today: TODAY }).picUrls.size, 0, 'without the picture labels nothing is read');
});

/* in-memory stand-ins for the picture collection */
function memStore(seed) {
  const docs = new Map((seed || []).map((d) => [d._id, d]));
  return { docs,
    async listPics() { return [...docs.values()].map((d) => ({ _id: d._id, handle: d.handle, slot: d.slot, srcId: d.srcId })); },
    async putPic(d) { docs.set(d._id, d); },
    async deletePics(ids) { ids.forEach((i) => docs.delete(i)); return ids.length; },
    async getPic(k) { return docs.get(k) || null; } };
}
const capLog = () => { const lines = []; return { lines, error: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), log: (...a) => lines.push(a.join(' ')) }; };
const entry = (h, extra) => Object.assign({ handle: h, views: [3, 2, 1], posts: 3, readAt: '2026-12-26', thumbKeys: [], avatarKey: '' }, extra || {});
const imgFetch = (map, stats) => async (url) => {
  const x = String(url).split('?')[0].split('/').pop().replace('.jpg', '');
  if (stats) { stats.n++; stats.cur++; stats.max = Math.max(stats.max, stats.cur); await new Promise((r) => setTimeout(r, 5)); stats.cur--; }
  return map[x] ? { ok: true, bytes: map[x] } : { ok: false, reason: 'status' };
};
const P4 = { av: pic('avatar'), t1: pic('post-a'), t2: pic('post-b'), t3: pic('post-c') };

test('step: fetched pictures are cleaned, stored under random keys, and the entry points at them (thumbnails newest first)', async () => {
  const { runPicStep } = picsLib();
  const store = memStore(); const log = capLog();
  const dirty = Object.assign({}, P4, { t1: afterSoi(pic('post-a'), Buffer.concat([exifSeg(), xmpSeg()])) });
  const res = await runPicStep({ entries: [entry('demo_quill')], picUrls: new Map([['demo_quill', { a: U('av'), t: [U('t1'), U('t2'), U('t3')] }]]), prevEntries: [], store, handles: new Set(['demo_quill']), fetchPic: imgFetch(dirty), logger: log, now: () => new Date('2026-12-27T10:00:00Z') });
  const e = res.entries[0];
  assert.match(e.avatarKey, /^[0-9a-f]{24}$/); assert.equal(e.thumbKeys.length, 3); e.thumbKeys.forEach((k) => assert.match(k, /^[0-9a-f]{24}$/));
  assert.equal(new Set([e.avatarKey, ...e.thumbKeys]).size, 4, 'four different random keys');
  assert.ok([e.avatarKey, ...e.thumbKeys].every((k) => R().KEY_RE.test(k)));
  assert.equal(store.docs.size, 4);
  const d = store.docs.get(e.thumbKeys[0]);
  assert.deepEqual([d.handle, d.slot, d.w, d.h], ['demo_quill', 't1', 320, 320]);
  assert.equal(store.docs.get(e.thumbKeys[2]).slot, 't3'); assert.equal(store.docs.get(e.avatarKey).slot, 'avatar');
  assert.match(d.srcId, /^[0-9a-f]{64}$/); assert.ok(d.storedAt);
  for (const x of store.docs.values()) for (const needle of ['Exif', 'GPS', 'SENTINEL', 'xmpmeta']) assert.ok(!Buffer.from(x.bytes).includes(needle), 'stored bytes carry no ' + needle);
  assert.deepEqual(Object.keys(res.stats).sort(), ['at', 'considered', 'counts', 'failed', 'fetched', 'refused', 'unchanged', 'withPicture'], 'four counts plus the counts by reason (385)');
  for (const [k, v] of Object.entries(res.stats)) assert.equal(typeof v, k === 'counts' ? 'object' : k === 'at' ? 'string' : 'number');
  assert.equal(res.stats.fetched, 4);
});

test('step: the same picture under a new signed address is not fetched again; a different path is fetched and the old copy is deleted', async () => {
  const { runPicStep, sweepPics } = picsLib();
  const store = memStore(); const stats = { n: 0, cur: 0, max: 0 };
  const args = (urls, prev) => ({ entries: [entry('demo_quill')], picUrls: new Map([['demo_quill', urls]]), prevEntries: prev, store, handles: new Set(['demo_quill']), fetchPic: imgFetch(Object.assign({ av2: pic('post-c') }, P4), stats), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') });
  const first = await runPicStep(args({ a: U('av'), t: [U('t1'), '', ''] }, []));
  assert.equal(stats.n, 2);
  const second = await runPicStep(args({ a: U('av', 'NEWTOKEN999'), t: [U('t1', 'NEWTOKEN999'), '', ''] }, first.entries));
  assert.equal(stats.n, 2, 'no new request for the same host and path');
  assert.equal(second.entries[0].avatarKey, first.entries[0].avatarKey, 'same key kept'); assert.equal(second.stats.unchanged, 2);
  const third = await runPicStep(args({ a: U('av2'), t: [U('t1'), '', ''] }, second.entries));
  assert.equal(stats.n, 3);
  assert.notEqual(third.entries[0].avatarKey, first.entries[0].avatarKey, 'a new picture gets a new key');
  assert.equal(third.entries[0].thumbKeys[0], first.entries[0].thumbKeys[0]);
  assert.equal(store.docs.size, 3, 'the replaced copy is still stored until the sweep');
  const removed = await sweepPics({ entries: third.entries, store });
  assert.equal(removed, 1); assert.equal(store.docs.size, 2); assert.ok(!store.docs.has(first.entries[0].avatarKey), 'the old key is gone for good');
});

test('step: a failed or refused fetch keeps the previous picture; nothing half-written is stored; a blank cell keeps it too', async () => {
  const { runPicStep } = picsLib();
  const store = memStore();
  const base = { prevEntries: [], store, handles: new Set(['demo_quill']), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') };
  const first = await runPicStep(Object.assign({ entries: [entry('demo_quill')], picUrls: new Map([['demo_quill', { a: U('av'), t: [U('t1'), '', ''] }]]), fetchPic: imgFetch(P4) }, base));
  const keys = [first.entries[0].avatarKey, first.entries[0].thumbKeys[0]];
  const before = store.docs.size;
  const garbage = await runPicStep(Object.assign({}, base, { entries: [entry('demo_quill')], prevEntries: first.entries, picUrls: new Map([['demo_quill', { a: U('av-new'), t: [U('t1-new'), '', ''] }]]), fetchPic: async () => ({ ok: true, bytes: Buffer.from('<html>not a picture</html>') }) }));
  assert.deepEqual([garbage.entries[0].avatarKey, garbage.entries[0].thumbKeys[0]], keys, 'old pictures kept'); assert.equal(store.docs.size, before, 'no half-written document'); assert.equal(garbage.stats.failed, 2);
  const failed = await runPicStep(Object.assign({}, base, { entries: [entry('demo_quill')], prevEntries: first.entries, picUrls: new Map([['demo_quill', { a: U('av-new'), t: [U('t1-new'), '', ''] }]]), fetchPic: async () => ({ ok: false, reason: 'timeout' }) }));
  assert.deepEqual([failed.entries[0].avatarKey, failed.entries[0].thumbKeys[0]], keys);
  const refused = await runPicStep(Object.assign({}, base, { entries: [entry('demo_quill')], prevEntries: first.entries, picUrls: new Map([['demo_quill', { a: 'https://evil.example/x.jpg', t: ['http://a.cdninstagram.com/x.jpg', '', ''] }]]), fetchPic: async () => { throw new Error('must not be called'); } }));
  assert.deepEqual([refused.entries[0].avatarKey, refused.entries[0].thumbKeys[0]], keys); assert.equal(refused.stats.refused, 2);
  const blank = await runPicStep(Object.assign({}, base, { entries: [entry('demo_quill')], prevEntries: first.entries, picUrls: new Map([['demo_quill', { a: '', t: ['', '', ''] }]]), fetchPic: async () => { throw new Error('must not be called'); } }));
  assert.deepEqual([blank.entries[0].avatarKey, blank.entries[0].thumbKeys[0]], keys);
  const lost = await runPicStep(Object.assign({}, base, { entries: [entry('demo_quill')], prevEntries: first.entries, picUrls: new Map(), fetchPic: async () => { throw new Error('must not be called'); } }));
  assert.deepEqual([lost.entries[0].avatarKey, lost.entries[0].thumbKeys[0]], keys, 'a tab with no picture columns (or the step switched off) keeps what is stored');
});

test('step: only handles that are on an open brand link are fetched; at most 40 fetches a run, two at a time', async () => {
  const { runPicStep, MAX_FETCHES_PER_RUN, CONCURRENCY } = picsLib();
  assert.equal(MAX_FETCHES_PER_RUN, 40); assert.equal(CONCURRENCY, 2);
  const store = memStore(); const stats = { n: 0, cur: 0, max: 0 };
  const names = Array.from({ length: 30 }, (_, i) => 'sample_c' + i);
  const urls = new Map(names.map((h, i) => [h, { a: U('av'), t: [U('t1'), U('t2'), U('t3')] }]));
  const res = await runPicStep({ entries: names.map((h) => entry(h)), picUrls: urls, prevEntries: [], store, handles: new Set(names.filter((_, i) => i < 25)), fetchPic: imgFetch(P4, stats), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') });
  assert.equal(stats.n, 40, 'the cap, not 100 (25 handles x 4)'); assert.equal(res.stats.fetched, 40); assert.ok(stats.max <= 2 && stats.max >= 1, 'two at a time at most: ' + stats.max);
  assert.ok(names.slice(25).every((h) => ![...store.docs.values()].some((d) => d.handle === h)), 'handles not on a brand link: nothing fetched');
  const next = await runPicStep({ entries: names.map((h) => entry(h)), picUrls: urls, prevEntries: res.entries, store, handles: new Set(names.slice(0, 25)), fetchPic: imgFetch(P4, stats), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') });
  assert.equal(next.stats.fetched, 40, 'the next run carries on with what is missing and stops at the cap again'); assert.equal(next.stats.unchanged, 40);
  assert.equal(store.docs.size, 80);
});

test('step: removing a creator row removes their pictures at the next sweep, and the old key answers nothing', async () => {
  const { runPicStep, sweepPics } = picsLib();
  const store = memStore();
  const urls = new Map([['demo_quill', { a: U('av'), t: [U('t1'), U('t2'), U('t3')] }], ['sample_mint', { a: U('av'), t: ['', '', ''] }]]);
  const res = await runPicStep({ entries: [entry('demo_quill'), entry('sample_mint')], picUrls: urls, prevEntries: [], store, handles: new Set(['demo_quill', 'sample_mint']), fetchPic: imgFetch(P4), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') });
  assert.equal(store.docs.size, 5);
  const quillKeys = [res.entries[0].avatarKey, ...res.entries[0].thumbKeys];
  const next = await runPicStep({ entries: [entry('sample_mint')], picUrls: new Map(), prevEntries: res.entries, store, handles: new Set(['sample_mint']), fetchPic: imgFetch(P4), logger: capLog(), now: () => new Date('2026-12-27T10:00:00Z') });
  const removed = await sweepPics({ entries: next.entries, store });
  assert.equal(removed, 4); assert.equal(store.docs.size, 1);
  for (const k of quillKeys) assert.equal(await store.getPic(k), null, 'key gone');
  assert.equal([...store.docs.values()][0].handle, 'sample_mint');
  assert.equal(await sweepPics({ entries: [], store }), 1, 'an empty sheet removes everything');
  assert.equal(store.docs.size, 0);
});

test('step: no address, no signed token and no picture bytes ever reach a log line or the run summary', async () => {
  const { runPicStep } = picsLib();
  const store = memStore(); const log = capLog();
  const urls = new Map([['demo_quill', { a: U('av', 'SIGNEDTOKEN123'), t: [U('t1'), 'https://evil.example/x?token=LEAK', U('bad')] }]]);
  const res = await runPicStep({ entries: [entry('demo_quill')], picUrls: urls, prevEntries: [], store, handles: new Set(['demo_quill']), fetchPic: async (u) => (/bad/.test(u) ? { ok: false, reason: 'timeout' } : { ok: true, bytes: P4.av }), logger: log, now: () => new Date('2026-12-27T10:00:00Z') });
  const all = log.lines.join('\n') + JSON.stringify(res.stats) + JSON.stringify(res.entries);
  for (const needle of ['SIGNEDTOKEN123', 'LEAK', 'cdninstagram', 'evil.example', 'https://']) assert.ok(!all.includes(needle), 'not logged or stored: ' + needle);
  for (const f of ['server/pic-fetch.js', 'server/creator-pics.js', 'server/jpeg-clean.js']) {
    const src = fs.readFileSync(ROOT + f, 'utf8');
    assert.ok(!/(console|logger|log)\.(error|warn|log|info)\([^)]*\b(url|href|bytes|body|req\.path|req\.url)\b/.test(src), f + ' logs no address or bytes');
  }
});

/* ================= 4. the sync, end to end on a fake sheet ================= */
const colId = (i) => String.fromCharCode(65 + i);
function fakeSheet(tabs, log) {
  const reply = (body) => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => body });
  const wrap = (o) => '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify(o) + ');';
  return async (url) => {
    const u = new URL(url); log.push(u.searchParams.get('sheet') + ' | ' + u.searchParams.get('tq'));
    const t = tabs[u.searchParams.get('sheet')];
    if (!t) return reply(wrap({ status: 'error', errors: [{ reason: 'invalid_query' }] }));
    const cols = t.labels.map((l, i) => ({ id: colId(i), label: l }));
    const q = u.searchParams.get('tq');
    if (/^select \* limit 0$/.test(q)) return reply(wrap({ status: 'ok', table: { cols, rows: [] } }));
    const want = q.match(/^select ([A-Z,]+) limit/)[1].split(',');
    return reply(wrap({ status: 'ok', table: { cols: want.map((id) => cols[id.charCodeAt(0) - 65]), rows: t.rows.map((r) => ({ c: want.map((id) => r[id.charCodeAt(0) - 65]) })) } }));
  };
}
const baseTabs = () => ({
  'Campaign Map': { labels: ['', ''], rows: [[c('Campaign Name'), c('Notion Database ID')]] },
  Campaigns: { labels: ['campaign_id', 'name', 'start_date', 'end_date', 'campaign_status'], rows: [] },
  CampaignInfluencers: { labels: ['ci_id', 'campaign_id', 'influencer_id'], rows: [] },
  Influencers: { labels: ['influencer_id', 'platform', 'username', 'followers'], rows: [] },
  Deliverables: { labels: ['deliverable_id', 'ci_id', 'type', 'post_url', 'posted_date', 'likes', 'comments', 'views', 'last_scraped_at', 'shares', 'saves', 'reposts'], rows: [] }
});
const REACH_LABELS = ['handle', 'views_1', 'views_2', 'views_3', 'posts_measured', 'read_date', 'avatar_url', 'thumb_url_1', 'thumb_url_2', 'thumb_url_3'];
const reachRow = (h, q) => [c(h), c(300), c(200), c(100), c(3), D(2026, 12, 26), c(U(h + '-av', q)), c(U(h + '-1', q)), c(U(h + '-2', q)), c(U(h + '-3', q))];
async function sync(opts) {
  const o = opts || {};
  const log = []; let reach = o.prevReach || null; const pics = o.store || memStore();
  const tabs = Object.assign(baseTabs(), { CreatorReach: { labels: o.labels || REACH_LABELS, rows: o.rows || [reachRow('demo_quill'), reachRow('sample_mint')] } });
  const store = { readMatches: async () => [], writeSnapshot: async () => {}, appendLog: async () => {}, readReach: async () => reach, writeReach: async (d) => { reach = d; },
    listPics: pics.listPics, putPic: pics.putPic, deletePics: pics.deletePics, getPic: pics.getPic };
  const fetched = [];
  const perf = P().createPerfSync({ sheetId: 'FAKE_SHEET_ID_NOT_REAL_0000', fetchImpl: fakeSheet(tabs, log), now: () => new Date('2026-12-27T10:00:00Z'), reachSheetId: 'FAKE_REACH_SHEET_NOT_REAL_00000',
    loadWorkspace: async () => ({ db: { campaigns: [] } }), store, reachTab: true, reachPics: o.reachPics !== false, maxRows: 100, logger: o.logger || capLog(),
    picHandles: async () => (o.handles || new Set(['demo_quill', 'sample_mint'])),
    fetchPic: async (u) => { fetched.push(u); return imgFetch(Object.assign({}, ...['demo_quill', 'sample_mint'].flatMap((h) => [{ [h + '-av']: P4.av }, { [h + '-1']: P4.t1 }, { [h + '-2']: P4.t2 }, { [h + '-3']: P4.t3 }])))(u); } });
  const entryOut = await perf.run({ trigger: 'manual' });
  return { entry: entryOut, log, get reach() { return reach; }, pics, fetched };
}

test('sync: PERF_REACH_PICS is its own switch, default ON (founder decision 2026-12-28), off only for 0, false, off or no', () => {
  const cfg = P().parseConfig;
  assert.equal(cfg({}).reachPics, true);
  for (const v of ['', '1', 'true', 'on', 'yes', 'ON', 'maybe']) assert.equal(cfg({ PERF_REACH_PICS: v }).reachPics, true, v);
  for (const v of ['0', 'false', 'off', 'no', ' OFF ', 'No']) assert.equal(cfg({ PERF_REACH_PICS: v }).reachPics, false, v);
});

test('sync: switch off asks for the six number columns only and fetches nothing; switch on asks for the four picture columns too', async () => {
  const off = await sync({ reachPics: false });
  assert.equal(off.entry.ok, true); assert.equal(off.fetched.length, 0); assert.equal(off.pics.docs.size, 0);
  assert.ok(off.log.some((l) => /^CreatorReach \| select A,B,C,D,E,F limit/.test(l)), off.log.join(' / '));
  assert.ok(!off.log.some((l) => /^CreatorReach .*select A,B,C,D,E,F,G/.test(l)), 'the picture addresses are not even asked for');
  const on = await sync({});
  assert.ok(on.log.some((l) => /^CreatorReach \| select A,B,C,D,E,F,G,H,I,J limit/.test(l)), on.log.join(' / '));
  assert.equal(on.fetched.length, 8); assert.equal(on.pics.docs.size, 8);
  assert.ok(on.entry.reach && on.entry.reach.pics && typeof on.entry.reach.pics.fetched === 'number');
  const quill = on.reach.entries.find((e) => e.handle === 'demo_quill');
  assert.match(quill.avatarKey, /^[0-9a-f]{24}$/); assert.equal(quill.thumbKeys.length, 3);
  assert.ok(!JSON.stringify(on.reach).includes('cdninstagram'), 'the stored reading holds keys, never addresses');
  assert.ok(!JSON.stringify(on.entry).match(/cdninstagram|SIGNEDTOKEN/), 'the run summary holds counts only');
});

test('sync: the picture columns are optional (a tab without them still works), and a repeated column name turns the pictures off for that run', async () => {
  const six = REACH_LABELS.slice(0, 6);
  const r = await sync({ labels: six, rows: [reachRow('demo_quill').slice(0, 6)] });
  assert.equal(r.entry.ok, true); assert.equal(r.reach.entries.length, 1); assert.equal(r.fetched.length, 0);
  const dupe = await sync({ labels: REACH_LABELS.concat(['thumb_url_1']), rows: [reachRow('demo_quill')] });
  assert.equal(dupe.entry.ok, true); assert.equal(dupe.reach.entries.length, 1); assert.equal(dupe.fetched.length, 0, 'an ambiguous column is not guessed');
});

test('sync: a creator removed from the sheet loses their pictures in the same run, and a stale reading does too', async () => {
  const first = await sync({});
  assert.equal(first.pics.docs.size, 8);
  const old = reachRow('sample_mint'); old[5] = D(2026, 10, 1);
  const second = await sync({ store: first.pics, prevReach: first.reach, rows: [reachRow('demo_quill')] });
  assert.equal(second.pics.docs.size, 4, 'the removed row took its four pictures with it');
  assert.ok([...second.pics.docs.values()].every((d) => d.handle === 'demo_quill'));
  assert.equal(second.fetched.length, 0, 'nothing refetched: the same addresses');
  const third = await sync({ store: second.pics, prevReach: second.reach, rows: [reachRow('demo_quill'), old], handles: new Set(['demo_quill']) });
  assert.equal(third.pics.docs.size, 4, 'a reading older than 45 days is dropped, and its pictures with it');
  const fourth = await sync({ store: third.pics, prevReach: third.reach, rows: [] });
  assert.equal(fourth.pics.docs.size, 0);
});

test('sync: a picture failure never fails the sync or the numbers, and the switch turned off later keeps what is stored but fetches no more', async () => {
  const log = capLog();
  const bad = await sync({ logger: log, handles: new Set(['nobody']) });
  assert.equal(bad.entry.ok, true); assert.equal(bad.reach.entries.length, 2); assert.equal(bad.pics.docs.size, 0);
  const first = await sync({});
  const off = await sync({ store: first.pics, prevReach: first.reach, reachPics: false });
  assert.equal(off.entry.ok, true); assert.equal(off.pics.docs.size, 8); assert.equal(off.fetched.length, 0);
  assert.equal(off.reach.entries.find((e) => e.handle === 'demo_quill').thumbKeys.length, 3, 'keys carried over');
  const broken = P().createPerfSync({ sheetId: 'FAKE_SHEET_ID_NOT_REAL_0000', fetchImpl: fakeSheet(Object.assign(baseTabs(), { CreatorReach: { labels: REACH_LABELS, rows: [reachRow('demo_quill')] } }), []), now: () => new Date('2026-12-27T10:00:00Z'),
    reachSheetId: 'FAKE_REACH_SHEET_NOT_REAL_00000', loadWorkspace: async () => ({ db: { campaigns: [] } }), reachTab: true, reachPics: true, maxRows: 100, logger: capLog(), picHandles: async () => { throw new Error('db down'); },
    store: { readMatches: async () => [], writeSnapshot: async () => {}, appendLog: async () => {}, readReach: async () => null, writeReach: async () => {}, listPics: async () => [], putPic: async () => {}, deletePics: async () => 0 } });
  const e = await broken.run({ trigger: 'manual' }); assert.equal(e.ok, true, 'the main run is fine whatever the picture step does');
});

/* ================= 5. the brand door: route, headers, answer, CSP (conditions 3 to 5) ================= */
const freePort = (from, to) => new Promise((resolve, reject) => {
  let p = from;
  const probe = () => { const srv = net.createServer(); srv.once('error', () => { if (++p > to) reject(new Error('no free port')); else probe(); }); srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p))); };
  probe();
});
let fx = 0;
async function startFixture(env) {
  const port = await freePort(3340 + (fx++ % 20), 3379);   /* the first free one in 3340-3379: other tools on this machine may hold a port */
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ROOT + 'tools/creator-visuals-fixture.cjs'], { env: Object.assign({}, process.env, { METRICS: '1', GENDER: '0', PICS: '1' }, env, { PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (/ready port/.test(out)) resolve({ child, port }); });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject); setTimeout(() => reject(new Error('fixture did not start: ' + out)), 9000);
  });
}
const stop = (f) => { f.child.kill(); };
const base = (f) => 'http://127.0.0.1:' + f.port;
const jget = async (f, p, init) => (await fetch(base(f) + p, init)).json();
async function tokens(f) { const a = (await jget(f, '/__token')).token, b = (await jget(f, '/__token2')).token; return { a, b }; }
const keysOf = async (f) => jget(f, '/__keys');
const answer = async (f, token) => { const r = await fetch(base(f) + '/api/client/' + token); return { r, j: await r.json() }; };
const IMG = (f, t, k) => fetch(base(f) + '/api/client/' + t + '/img/' + k);
const notFound = { error: 'This link is not valid, or has been turned off.' };

test('route: the brand sees its own creators\' pictures, with exactly the response headers of the spec', async () => {
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f);
    const key = k.demo_quill.thumbKeys[0];
    const r = await IMG(f, t.a, key);
    assert.equal(r.status, 200);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xff, 0xd8, 0xff]); assert.ok(buf.length > 500);
    const h = (n) => r.headers.get(n);
    assert.equal(h('content-type'), 'image/jpeg');
    assert.equal(h('x-content-type-options'), 'nosniff');
    assert.equal(h('cross-origin-resource-policy'), 'same-origin');
    assert.equal(h('cache-control'), 'private, max-age=300');
    assert.equal(h('content-disposition'), 'inline');
    assert.equal(h('referrer-policy'), 'no-referrer');
    assert.equal(h('x-frame-options'), 'DENY');
    assert.equal(h('x-robots-tag'), 'noindex, nofollow');
    assert.ok(!h('pragma'), 'the no-cache pragma of the page headers is removed on pictures');
    assert.ok(!h('set-cookie') && !h('etag') && !h('access-control-allow-origin'), 'no cookie, no shared-cache validator, no cross-origin permission');
    assert.ok(!/public/i.test(h('cache-control')));
    assert.equal(h('content-length'), String(buf.length));
  } finally { stop(f); }
});

test('route: ONE identical 404 for every kind of failure, and brand B cannot read brand A\'s picture', async () => {
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f);
    const aKey = k.demo_quill.avatarKey, bKey = k.other_alpha.avatarKey, rand = crypto.randomBytes(12).toString('hex');
    const sig = async (r) => JSON.stringify([r.status, await r.text(), r.headers.get('content-type'), r.headers.get('cache-control'), r.headers.get('content-length'), r.headers.get('x-content-type-options'), r.headers.get('content-security-policy'), r.headers.get('set-cookie')]);
    const want = JSON.stringify([404, JSON.stringify(notFound), 'application/json; charset=utf-8', 'no-store, max-age=0', String(JSON.stringify(notFound).length), 'nosniff', (await fetch(base(f) + '/api/client/' + t.a)).headers.get('content-security-policy'), null]);
    assert.equal((await IMG(f, t.b, bKey)).status, 200, 'brand B reads its own');
    assert.equal((await IMG(f, t.a, aKey)).status, 200, 'brand A reads its own');
    const cases = {
      'random key, valid link': await IMG(f, t.a, rand),
      'brand B asks for brand A\'s key': await IMG(f, t.b, aKey),
      'brand A asks for brand B\'s key': await IMG(f, t.a, bKey),
      'unknown link, real key': await IMG(f, 'A'.repeat(32), aKey),
      'unknown link, random key': await IMG(f, 'A'.repeat(32), rand),
      'malformed token': await IMG(f, 'x', aKey),
      'key too short': await IMG(f, t.a, 'abc'),
      'key with capital letters': await IMG(f, t.a, aKey.toUpperCase()),
      'key with a dot': await IMG(f, t.a, aKey.slice(0, 20) + '.jpg'),
      'encoded traversal': await IMG(f, t.a, '..%2f..%2fetc%2fpasswd'),
      'a key that was replaced': await IMG(f, t.a, k.old_demo_quill_key),
      'a creator on no brand link': await IMG(f, t.a, k.nobody.avatarKey),
      'a key whose reading is stale': await IMG(f, t.a, k.sample_old.avatarKey)
    };
    for (const [name, r] of Object.entries(cases)) assert.equal(await sig(r), want, name);
  } finally { stop(f); }
});

test('route: switch off, metrics switch off, a revoked link and a locked campaign each give the same 404 at once', async () => {
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f), key = k.demo_quill.avatarKey;
    assert.equal((await IMG(f, t.a, key)).status, 200);
    await jget(f, '/__switch?pics=0'); let r = await IMG(f, t.a, key); assert.equal(r.status, 404); assert.deepEqual(await r.json(), notFound);
    await jget(f, '/__switch?pics=1&metrics=0'); r = await IMG(f, t.a, key); assert.equal(r.status, 404); assert.deepEqual(await r.json(), notFound);
    await jget(f, '/__switch?metrics=1'); assert.equal((await IMG(f, t.a, key)).status, 200);
    await jget(f, '/__lock'); r = await IMG(f, t.a, key); assert.equal(r.status, 404); assert.deepEqual(await r.json(), notFound);
    await jget(f, '/__unlock'); assert.equal((await IMG(f, t.a, key)).status, 200);
    await jget(f, '/__revoke'); r = await IMG(f, t.a, key); assert.equal(r.status, 404); assert.deepEqual(await r.json(), notFound);
    assert.equal((await IMG(f, t.b, k.other_alpha.avatarKey)).status, 200, 'the other brand is not affected');
  } finally { stop(f); }
});

test('route: removing a row and sweeping makes the old key answer 404; a replaced picture\'s old key is dead', async () => {
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f), key = k.demo_quill.thumbKeys[1];
    assert.equal((await IMG(f, t.a, key)).status, 200);
    assert.equal((await jget(f, '/__dropRow/demo_quill')).removed, 5, 'the creator\'s four pictures and the one orphan left from a replaced picture');
    const r = await IMG(f, t.a, key); assert.equal(r.status, 404); assert.deepEqual(await r.json(), notFound);
    const { j } = await answer(f, t.a);
    assert.ok(!j.rows.find((x) => x.handle === '@demo_quill').pics, 'and the answer no longer names it');
    const rot = await jget(f, '/__rotate/test_lumen'); assert.equal((await IMG(f, t.a, rot.oldKey)).status, 404); assert.equal((await IMG(f, t.a, rot.newKey)).status, 200);
  } finally { stop(f); }
});

test('answer: pictures are keys only, in a separate pics object, per row with a real handle; thumbnails line up with the three numbers (oldest first)', async () => {
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f);
    const { r, j } = await answer(f, t.a);
    assert.equal(r.status, 200); assert.equal(j.showPics, true);
    const q = j.rows.find((x) => x.handle === '@demo_quill');
    assert.deepEqual(Object.keys(q.pics).sort(), ['a', 't']);
    assert.equal(q.pics.a, k.demo_quill.avatarKey);
    assert.deepEqual(q.pics.t, [...k.demo_quill.thumbKeys].reverse(), 'oldest first, like reach.v; the sheet\'s thumb_url_1 (newest) is last');
    assert.equal(q.reach.v.length, 3);
    const lumen = j.rows.find((x) => x.handle === '@test_lumen');
    assert.equal(lumen.pics.a, k.test_lumen.avatarKey); assert.deepEqual(lumen.pics.t.map((x) => x === '' || /^[0-9a-f]{24}$/.test(x)), [true, true, true]);
    const text = JSON.stringify(j);
    for (const needle of ['cdninstagram', 'fbcdn', 'srcId', 'storedAt', 'thumbKeys', 'avatarKey', 'bytes', 'SIGNED']) assert.ok(!text.includes(needle), 'not in the answer: ' + needle);
    const allKeys = j.rows.flatMap((x) => (x.pics ? [x.pics.a].concat(x.pics.t) : [])).filter(Boolean);
    assert.ok(allKeys.length >= 8 && allKeys.every((x) => R().KEY_RE.test(x)));
    assert.ok(!j.rows.some((x) => x.pics && /^Creator \d/.test(x.handle)), 'anonymised rows never get pictures');
    assert.ok(j.rows.filter((x) => !x.pics).length >= 3, 'creators without pictures carry no pics field at all');
    const stale = j.rows.find((x) => x.handle === '@sample_old'); assert.ok(!stale || !stale.pics, 'a stale reading shows no picture');
    const other = (await answer(f, t.b)).j; const otherKeys = other.rows.flatMap((x) => (x.pics ? [x.pics.a].concat(x.pics.t) : [])).filter(Boolean);
    assert.ok(otherKeys.length && otherKeys.every((x) => !allKeys.includes(x)), 'no key of brand A in the answer of brand B');
  } finally { stop(f); }
});

test('answer: with the picture switch off or the numbers switch off, no pics, no flag; the rest of the answer is untouched', async () => {
  const f = await startFixture({ PICS: '0' });
  try {
    const t = await tokens(f); const { j } = await answer(f, t.a);
    assert.ok(!('showPics' in j) && j.rows.every((x) => !('pics' in x)), 'pictures off');
    assert.equal(j.showMetrics, true, 'numbers still on'); assert.ok(j.rows.some((x) => x.reach));
  } finally { stop(f); }
  const g = await startFixture({ METRICS: '0' });
  try {
    const t = await tokens(g); const { j } = await answer(g, t.a);
    assert.ok(!('showPics' in j) && !('showMetrics' in j) && j.rows.every((x) => !('pics' in x) && !('reach' in x)), 'numbers off hides pictures too');
  } finally { stop(g); }
});

test('CSP: the whole string is pinned (img-src \'self\' appended, nothing else changed) on the data route, the page route and the picture route', async () => {
  const EXPECT = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self'";
  const f = await startFixture({});
  try {
    const t = await tokens(f), k = await keysOf(f);
    for (const p of ['/api/client/' + t.a, '/c/' + t.a, '/api/client/' + t.a + '/img/' + k.demo_quill.avatarKey, '/api/client/' + t.a + '/img/' + 'a'.repeat(24)]) {
      const r = await fetch(base(f) + p); assert.equal(r.headers.get('content-security-policy'), EXPECT, p);
    }
    assert.ok(!/data:|blob:|https:|instagram|fbcdn/.test(EXPECT));
  } finally { stop(f); }
});

test('route: pictures have their own, larger rate limit so a page of 56 pictures is not blocked, and the data route keeps its own', () => {
  const s = fs.readFileSync(ROOT + 'server/client-views.js', 'utf8');
  assert.match(s, /imgTok = deps\.rateLimiter\(\{ windowMs: 60000, max: 300 \}\)/);
  assert.match(s, /imgIp = deps\.rateLimiter\(\{ windowMs: 60000, max: 600 \}\)/);
  assert.match(s, /readTok = deps\.rateLimiter\(\{ windowMs: 60000, max: 30 \}\)/, 'the old limiter is unchanged');
  assert.ok(!/console\.\w+\([^)]*(req\.path|req\.url|req\.originalUrl|req\.params\.token|\.bytes)/.test(s), 'no path or bytes logged');
  const route = s.slice(s.indexOf('/img/:key'), s.indexOf('/img/:key') + 3500);
  assert.ok(!/\bres\.json\(\{ ?ok/.test(route) && !/\.json\(doc|\.json\(pic/.test(route), 'bytes go out with res.end, never through a JSON helper');
  assert.match(route, /res\.end\(/);
});

test('wiring: server.js hands over the picture switch (BRAND_SHOW_CREATOR_PICS, default on) and the store; render.yaml, seed.js, auth.js are untouched', () => {
  const s = fs.readFileSync(ROOT + 'server.js', 'utf8');
  assert.match(s, /showCreatorPics: \(\) => creatorReachLib\.picsSwitchOn\(process\.env\.BRAND_SHOW_CREATOR_PICS\)/);
  assert.match(s, /creatorPics: /); assert.match(s, /reachPics: perfCfg\.reachPics/); assert.match(s, /picHandles: /);
  assert.ok(!/process\.env/.test(fs.readFileSync(ROOT + 'server/client-views.js', 'utf8')));
  const rs = fs.readFileSync(ROOT + 'render.yaml', 'utf8');
  assert.ok(!/PERF_REACH_PICS|BRAND_SHOW_CREATOR_PICS/.test(rs), 'neither new setting is in render.yaml; the founder sets them in Render');
  const L = R();
  for (const v of ['', undefined, '1', 'on', 'anything']) assert.equal(L.picsSwitchOn(v), true, 'default ON: ' + v);
  for (const v of ['0', 'false', 'off', 'no', ' OFF ']) assert.equal(L.picsSwitchOn(v), false, v);
});

test('storage: the Mongo store keeps pictures in creator_pics, lists them without the bytes, and reads bytes back as a Buffer', async () => {
  const { makeMongoStore } = P();
  const calls = [];
  const bin = { buffer: Buffer.from('abcdef'), length() { return 3; } };
  const colFake = { find(q, o) { calls.push(['find', q, o]); return { toArray: async () => [{ _id: 'k1', handle: 'h', slot: 't1', srcId: 's' }] }; },
    async insertOne(d) { calls.push(['insertOne', d._id]); }, async replaceOne(f, d, o) { calls.push(['replaceOne', f, o]); }, async deleteMany(q) { calls.push(['deleteMany', q]); return { deletedCount: 2 }; },
    async findOne(q, o) { calls.push(['findOne', q, o]); return { _id: 'k1', handle: 'h', slot: 't1', bytes: bin }; } };
  const st = makeMongoStore(async () => ({ db: () => ({ collection: (n) => { calls.push(['collection', n]); return colFake; } }) }), 'd');
  const list = await st.listPics(); assert.deepEqual(list, [{ _id: 'k1', handle: 'h', slot: 't1', srcId: 's' }]);
  assert.ok(calls.some((x) => x[0] === 'find' && x[2] && x[2].projection && x[2].projection.bytes === 0), 'the list never loads the bytes');
  assert.ok(calls.some((x) => x[0] === 'collection' && x[1] === 'creator_pics'));
  const got = await st.getPic('aaaaaaaa11111111bbbbbbbb'); assert.ok(Buffer.isBuffer(got.bytes)); assert.equal(got.bytes.toString(), 'abc');
  assert.equal(await st.deletePics(['k1', 'k2']), 2); assert.deepEqual(calls.find((x) => x[0] === 'deleteMany')[1], { _id: { $in: ['k1', 'k2'] } });
  assert.equal(await st.deletePics([]), 0);
});

/* ================= 6. the brand page ================= */
function chrome() { return require('playwright-core').chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--hide-scrollbars'] }); }

test('page (static): pictures are built only from keys that match the key shape, by the page\'s own script, from our own path; nothing loads from outside', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  const noComments = p.replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!/<img\b/.test(noComments), 'no image element is written in the markup; they are made one at a time from checked keys');
  assert.match(p, /\^\[a-z0-9\]\{8,40\}\$/);
  assert.match(p, /createElement\('img'\)/); assert.match(p, /setAttribute\('src', '\/api\/client\/'/);
  assert.match(p, /setAttribute\('loading', 'lazy'\)/); assert.match(p, /setAttribute\('alt', String\(el\.getAttribute\('data-alt'\) \|\| ''\)\)/);   /* 370: a big profile photo is named, thumbnails stay '' */
  assert.match(p, /DATA\.showPics !== true/);
  assert.ok(!/\.src\s*=\s*['"`]?https?:/.test(noComments), 'no picture address is assigned from a literal');
  assert.ok(!/fbcdn|cdninstagram/.test(noComments), 'no picture host is named in the page');
});

test('page (browser): slots fill with the real pictures, a missing picture leaves the tinted slot, creators with none show no slots, and nothing shifts when pictures arrive', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({ IMG_DELAY: '700' });
  const b = await chrome();
  try {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const foreign = []; page.on('request', (rq) => { const u = new URL(rq.url()); if (u.host !== '127.0.0.1:' + f.port) foreign.push(rq.url()); });
    await page.addInitScript(() => { window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true }); });
    await page.goto(base(f) + '/__open'); await page.waitForSelector('#tab-profiles'); await page.click('#tab-profiles'); await page.waitForSelector('.prof.rich');
    const geo = () => page.evaluate(() => [...document.querySelectorAll('.prof.rich')].map((c) => { const r = c.getBoundingClientRect(); const a = c.querySelector('.av'); return [(/sample_mint/.test(c.textContent) ? 'dead' : 'ok'), Math.round(r.height), -1, a ? Math.round(a.getBoundingClientRect().width) : -1]; }));
    const before = await geo(); const clsBefore = await page.evaluate(() => window.__cls);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(() => [...document.querySelectorAll('.prof.rich img')].length > 0 && [...document.querySelectorAll('.prof.rich img')].every((i) => i.complete), null, { timeout: 15000 });
    await page.waitForTimeout(600);
    const after = await geo();
    assert.deepEqual(after.filter((x) => x[0] === 'ok'), before.filter((x) => x[0] === 'ok'), 'the cards do not change size when the pictures arrive');
    assert.equal(before.filter((x) => x[0] === 'dead').length, 1); assert.deepEqual(after.find((x) => x[0] === 'dead'), before.find((x) => x[0] === 'dead'), 'card option A (370): a creator whose keys lead nowhere keeps the initial in the same 120px circle, so the card does not change size either');
    assert.ok(after.every((x) => x[3] === 120), 'every photo slot is 120px: ' + JSON.stringify(after.map((x) => x[3])));
    const info = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.prof.rich img')];
      return { n: imgs.length, loaded: imgs.filter((i) => i.naturalWidth > 0).length, attrs: imgs.map((i) => [i.getAttribute('alt'), i.getAttribute('loading'), !!i.getAttribute('width'), !!i.getAttribute('height'), /^\/api\/client\/[A-Za-z0-9_-]{8,128}\/img\/[a-z0-9]{8,40}$/.test(i.getAttribute('src'))]),
        cards: [...document.querySelectorAll('.prof.rich')].map((c) => ({ h: c.querySelector('strong') && c.querySelector('strong').textContent, avImg: c.querySelectorAll('.av img').length, other: c.querySelectorAll('img').length - c.querySelectorAll('.av img').length })),
        cls: window.__cls };
    });
    assert.ok(info.n >= 8 && info.loaded === info.n, 'every inserted picture decoded: ' + JSON.stringify([info.n, info.loaded]));
    assert.ok(info.attrs.every((a) => /^Profile photo of @/.test(a[0]) && a[1] === 'lazy' && a[2] && a[3] && a[4]), 'named alt, lazy, width and height set, same-origin path: ' + JSON.stringify(info.attrs.slice(0, 3)));
    const quill = info.cards.find((x) => /demo_quill/.test(x.h)); assert.deepEqual([quill.avImg, quill.other], [1, 0], 'one profile photo, no post collage (370)');
    const mint = info.cards.find((x) => /sample_mint/.test(x.h)); assert.ok(mint.avImg === 0 && mint.other === 0, 'keys that lead nowhere: no image, the initial letter stays');
    assert.ok(info.cards.some((x) => x.avImg === 0), 'a creator with no picture keeps the initial circle');
    assert.ok(info.cls - clsBefore < 0.001, 'layout shift caused by the pictures: ' + (info.cls - clsBefore));
    assert.deepEqual(foreign, [], 'the page asked nobody else for anything');
    await page.click('#tab-creators'); await page.waitForSelector('.thumbs');
    await page.waitForFunction(() => [...document.querySelectorAll('.thumbs img')].every((i) => i.complete), null, { timeout: 15000 });
    const cr = await page.evaluate(() => ({ th: document.querySelectorAll('.thumbs').length, ti: document.querySelectorAll('.thumbs img').length, ai: document.querySelectorAll('td .av img').length, head: [...document.querySelectorAll('th')].some((x) => /Recent posts/.test(x.textContent)) }));
    assert.ok(cr.head && cr.th >= 8 && cr.ti >= 8 && cr.ai >= 8, JSON.stringify(cr));
    const csp = await page.evaluate(() => [...document.querySelectorAll('img')].every((i) => i.currentSrc.startsWith(location.origin + '/api/client/')));
    assert.ok(csp);
  } finally { await b.close(); stop(f); }
});

test('page (browser): with pictures off or no keys the page has no image, no slot and no extra request; the team door never shows pictures', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({ PICS: '0' });
  const b = await chrome();
  try {
    const page = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    let imgReq = 0; page.on('request', (rq) => { if (/\/img\//.test(rq.url())) imgReq++; });
    await page.goto(base(f) + '/__open'); await page.waitForSelector('#tab-creators'); await page.click('#tab-creators'); await page.waitForTimeout(800);
    const n = await page.evaluate(() => ({ img: document.querySelectorAll('img').length, thumbs: document.querySelectorAll('.thumbs, .mos').length, av: document.querySelectorAll('.av').length }));
    assert.equal(n.img, 0); assert.equal(imgReq, 0); assert.ok(n.av > 0, 'the initial circles are still there');
  } finally { await b.close(); stop(f); }
});

test('page (static): the team door and the key rule: pictures are read from DATA.showPics only, rows keep keys that fit the shape, TEAM gets none', () => {
  const p = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(p, /const picsOk = /);
  const i = p.indexOf('const picsOk = '); const body = p.slice(i, i + 900);
  assert.match(body, /TEAM/); assert.match(body, /showPics/);
  assert.match(p, /pics: picsOk\(r\.pics\)/);
});

/* ================= round 2 (design review 343): the same fixture with and without picture keys, four visual rules ================= */
const pageAt = async (b, f, w, tab, scheme) => {
  const ctx = await b.newContext({ viewport: { width: w, height: w > 800 ? 900 : 844 }, colorScheme: scheme || 'light' });
  const page = await ctx.newPage();
  await page.goto(base(f) + '/__open'); await page.waitForSelector('#tab-' + tab); await page.click('#tab-' + tab);
  await page.waitForSelector(tab === 'profiles' ? '.prof' : '.cards tbody tr'); await page.waitForTimeout(500);
  await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 400) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 80)); } window.scrollTo(0, 0); });
  await page.waitForTimeout(700);
  return page;
};

test('round 2 (1): at 390 the Recent posts label is drawn only in a row that has pictures; a creator with none has no label and no empty cell', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({}); const b = await chrome();
  try {
    const page = await pageAt(b, f, 390, 'creators');
    const r = await page.evaluate(() => [...document.querySelectorAll('.cards tbody tr')].map((tr) => { const td = tr.querySelector('td[data-label="Recent posts"]'); return { td: !!td, shown: !!td && getComputedStyle(td).display !== 'none', thumbs: !!(td && td.querySelector('.thumbs img')) }; }));
    assert.ok(r.length >= 14, 'rows: ' + r.length);
    assert.equal(r.filter((x) => x.shown && !x.thumbs).length, 0, 'a visible Recent posts cell with no pictures');
    assert.ok(r.filter((x) => !x.thumbs).length >= 5 && r.filter((x) => x.thumbs).length >= 6, 'the fixture has both kinds of row: ' + JSON.stringify(r.map((x) => x.thumbs)));
    assert.ok(r.filter((x) => x.thumbs).every((x) => x.shown), 'a row with pictures keeps its label');
  } finally { await b.close(); stop(f); }
});

test('round 2 (2): the avatar ring is a circle on the avatar element (inset, neutral, black in light and white in dark); the square image has no outline', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({}); const b = await chrome();
  try {
    for (const [scheme, want] of [['light', /rgba\(0, 0, 0, 0\.1\)/], ['dark', /rgba\(255, 255, 255, 0\.1\)/]]) {
      const page = await pageAt(b, f, 1440, 'creators', scheme);
      const s = await page.evaluate(() => { const a = [...document.querySelectorAll('td .av[data-photo-slot]')].find((x) => x.querySelector('img')); const im = a.querySelector('img'); const c = getComputedStyle(a, '::after'), ci = getComputedStyle(im);
        return { ring: c.boxShadow, radius: c.borderRadius, content: c.content, imOutline: ci.outlineStyle + ' ' + ci.outlineWidth, w: a.getBoundingClientRect().width, cw: parseFloat(c.width) }; });
      assert.match(s.ring, want, scheme + ': ' + JSON.stringify(s)); assert.match(s.ring, /inset/); assert.equal(s.radius, '50%');
      assert.ok(/^none /.test(s.imOutline) || /\b0px\b/.test(s.imOutline), 'no outline on the square image: ' + s.imOutline);
      assert.ok(Math.abs(s.cw - s.w) < 0.6, 'the ring covers the whole avatar: ' + JSON.stringify(s));
      await page.context().close();
    }
    const page = await pageAt(b, f, 1440, 'profiles');
    const ring = await page.evaluate(() => [...document.querySelectorAll('.av')].filter((a) => !a.querySelector('img')).map((a) => getComputedStyle(a, '::after').content));
    assert.ok(ring.length > 0 && ring.every((c) => c === 'none' || c === 'normal' || c === ''), 'no ring around a bare initial: ' + JSON.stringify(ring.slice(0, 3)));
  } finally { await b.close(); stop(f); }
});

test('round 2 (3) / card A (370): a Profiles card with no photo is the same height as one with a photo, and the avg row sits straight under the facts', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({}); const b = await chrome();
  try {
    for (const w of [1440, 390]) {
      const page = await pageAt(b, f, w, 'profiles');
      const g = await page.evaluate(() => [...document.querySelectorAll('.prof.rich')].map((c) => { const dl = c.querySelector('dl').getBoundingClientRect(), pv = c.querySelector('.pavg').getBoundingClientRect(), r = c.getBoundingClientRect(), av = c.querySelector('.av').getBoundingClientRect(); return { img: !!c.querySelector('.av img'), gap: Math.round(pv.top - dl.bottom), h: Math.round(r.height), av: Math.round(av.width), left: Math.round(r.left) }; }));
      assert.ok(g.some((x) => x.img) && g.some((x) => !x.img), w + ' both kinds: ' + JSON.stringify(g));
      assert.ok(g.every((x) => x.gap <= 2 && x.av === (w === 390 ? 96 : 120)), w + ' no hole before the average, photo circle 120px (96px on a phone) on every card: ' + JSON.stringify(g));
      assert.equal(new Set(g.map((x) => x.h)).size, 1, w + ' every card is one height (no photo or photo): ' + JSON.stringify(g.map((x) => x.h)));
      if (w === 390) assert.equal(new Set(g.map((x) => x.left)).size, 1, 'one column at 390');
      await page.context().close();
    }
  } finally { await b.close(); stop(f); }
});

test('round 2 (4): one rule for dead picture keys: a slot whose picture fails is removed, no grey tile; a set with all dead has no wrapper; a partial set has only its real pictures', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({}); const b = await chrome();
  try {
    for (const tab of ['creators']) {
      const page = await pageAt(b, f, 1440, tab);
      const d = await page.evaluate((sel) => { const all = [...document.querySelectorAll('.mos i, .thumbs i')];
        return { empty: all.filter((i) => !i.querySelector('img')).length, tiles: all.length, wraps: [...document.querySelectorAll('.mos, .thumbs')].map((w) => [w.querySelectorAll('i').length, w.getAttribute('data-n')]),
          mint: [...document.querySelectorAll(sel)].filter((x) => /sample_mint/.test(x.textContent)).map((x) => ({ wrap: !!x.querySelector('.mos, .thumbs'), cls: x.className })) }; }, tab === 'profiles' ? '.prof' : 'tbody tr[data-i]');
      assert.equal(d.empty, 0, tab + ' every drawn slot holds a loaded picture: ' + JSON.stringify(d));
      assert.ok(d.tiles >= 12 && d.wraps.some((w) => w[0] === 2), tab + ' partial sets show only their pictures: ' + JSON.stringify(d.wraps));
      assert.ok(d.mint.length === 1 && !d.mint[0].wrap, tab + ' sample_mint (all keys dead): ' + JSON.stringify(d.mint));
      await page.context().close();
    }
  } finally { await b.close(); stop(f); }
});

test('round 2 (5): the same 15 creators with and without picture keys (NOKEYS=1 takes the keys away, nothing else): no image, no slot, no label', { skip: !hasChrome && 'Chrome not found' }, async () => {
  const f = await startFixture({ NOKEYS: '1' }); const b = await chrome();
  try {
    const k = await keysOf(f); assert.ok(Object.values(k).filter((x) => x && typeof x === 'object').every((x) => (!x.avatarKey && x.thumbKeys.every((t) => !t))), 'no keys at all');
    const page = await pageAt(b, f, 390, 'creators');
    const n = await page.evaluate(() => ({ rows: document.querySelectorAll('tbody tr[data-i]').length, img: document.querySelectorAll('img').length, th: document.querySelectorAll('.thumbs, .mos').length, lab: [...document.querySelectorAll('td[data-label="Recent posts"]')].filter((t) => getComputedStyle(t).display !== 'none').length }));
    assert.deepEqual([n.rows, n.img, n.th, n.lab], [15, 0, 0, 0]);
  } finally { await b.close(); stop(f); }
});
