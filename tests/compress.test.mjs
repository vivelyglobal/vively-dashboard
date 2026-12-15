import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import path from 'node:path';
import { createRequire } from 'node:module';

/* server/compress.js: Node's own zlib, GET + text + 200 + at least 1 KB only. Real express, real sockets. */
const require = createRequire(import.meta.url);
const express = require('express');
const { createCompression, pick } = require('../server/compress.js');
const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const big = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, text: 'row number ' + i + ' of the sample list' })) });
const small = JSON.stringify({ ok: true });

async function serve(setup) {
  const app = express();
  app.use(createCompression());
  setup(app);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = server.address().port;
  const get = (p, headers, method) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: method || 'GET', headers: headers || {}, agent: false, timeout: 5000 }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
  });
  return { get, port, close: () => { server.close(); server.closeAllConnections(); } };
}
const inflate = (r) => (r.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(r.body) : r.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.body) : r.body).toString();

test('pick: br over gzip, q=0 refuses, identity and nothing give none, * means either', () => {
  assert.equal(pick('gzip, deflate, br'), 'br');
  assert.equal(pick('gzip'), 'gzip');
  assert.equal(pick('br;q=0, gzip'), 'gzip');
  assert.equal(pick('gzip;q=0'), '');
  assert.equal(pick('identity'), '');
  assert.equal(pick(''), '');
  assert.equal(pick(undefined), '');
  assert.equal(pick('*'), 'br');
});

test('a big JSON GET is compressed (gzip and brotli) and decodes to the same bytes; Vary is set; Content-Length is the compressed one or absent', async () => {
  const s = await serve((app) => app.get('/j', (req, res) => res.json(JSON.parse(big))));
  try {
    const plain = await s.get('/j');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), big);
    for (const enc of ['gzip', 'br']) {
      const r = await s.get('/j', { 'accept-encoding': enc });
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-encoding'], enc);
      assert.match(r.headers['vary'], /Accept-Encoding/i);
      assert.equal(inflate(r), big);
      assert.ok(r.body.length < big.length / 3, enc + ' size ' + r.body.length + ' of ' + big.length);
      if (r.headers['content-length']) assert.equal(Number(r.headers['content-length']), r.body.length);
      assert.match(r.headers['content-type'], /json/);
    }
  } finally { s.close(); }
});

test('small bodies, non-text types, writes, HEAD, ranges, 304 and an already-encoded answer are left alone', async () => {
  const s = await serve((app) => {
    app.get('/small', (req, res) => res.json({ ok: true }));
    app.get('/png', (req, res) => res.type('image/png').send(Buffer.alloc(5000, 1)));
    app.post('/post', (req, res) => res.json(JSON.parse(big)));
    app.get('/enc', (req, res) => { res.set('Content-Encoding', 'identity'); res.type('json').send(big); });
    app.get('/nt', (req, res) => { res.set('Cache-Control', 'no-transform'); res.type('json').send(big); });
    app.get('/204', (req, res) => res.status(204).end());
    app.get('/404', (req, res) => res.status(404).json(JSON.parse(big)));
    app.get('/range', (req, res) => res.sendFile(path.join(ROOT, 'index.html'), { headers: { 'Cache-Control': 'no-store' } }));
  });
  try {
    const h = { 'accept-encoding': 'gzip, br' };
    assert.equal((await s.get('/small', h)).headers['content-encoding'], undefined);
    assert.equal((await s.get('/png', h)).headers['content-encoding'], undefined);
    assert.equal((await s.get('/enc', h)).headers['content-encoding'], 'identity');
    assert.equal((await s.get('/nt', h)).headers['content-encoding'], undefined);
    assert.equal((await s.get('/404', h)).headers['content-encoding'], undefined, 'only 200');
    assert.equal((await s.get('/204', h)).status, 204);
    const post = await s.get('/post', h, 'POST');
    assert.equal(post.headers['content-encoding'], undefined, 'a POST answer (where a secret link token may travel) is never compressed');
    const head = await s.get('/j', h, 'HEAD'); assert.equal(head.body.length, 0);
    const part = await s.get('/range', Object.assign({ range: 'bytes=0-99' }, h));
    assert.equal(part.status, 206); assert.equal(part.headers['content-encoding'], undefined); assert.equal(part.body.length, 100);
  } finally { s.close(); }
});

test('express.static: the real index.html is served compressed and decodes to the file; a conditional GET still answers 304; the ETag is weak when compressed', async () => {
  const fs = await import('node:fs');
  const s = await serve((app) => app.use(express.static(ROOT)));
  try {
    const file = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const r = await s.get('/', { 'accept-encoding': 'gzip, br' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    assert.equal(inflate(r), file);
    assert.ok(r.body.length < file.length * 0.4);
    assert.match(r.headers['etag'], /^W\//);
    assert.match(r.headers['cache-control'], /max-age=0/);
    const again = await s.get('/', { 'accept-encoding': 'gzip, br', 'if-none-match': r.headers['etag'] });
    assert.equal(again.status, 304); assert.equal(again.body.length, 0);
    const js = await s.get('/campaign-team.js', { 'accept-encoding': 'gzip' });
    assert.equal(js.headers['content-encoding'], 'gzip');
    assert.equal(inflate(js), fs.readFileSync(path.join(ROOT, 'campaign-team.js'), 'utf8'));
  } finally { s.close(); }
});

test('a chunked, streamed body is compressed as it is written, and a client that hangs up does not crash the server', async () => {
  const s = await serve((app) => app.get('/stream', (req, res) => {
    res.type('text/plain');
    let i = 0; const t = setInterval(() => { res.write('line ' + i + ' ' + 'x'.repeat(100) + '\n'); if (++i === 30) { clearInterval(t); res.end('done\n'); } }, 2);
    res.on('close', () => clearInterval(t));
  }));
  try {
    const r = await s.get('/stream', { 'accept-encoding': 'gzip' });
    const text = inflate(r);
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.ok(text.startsWith('line 0 ') && text.endsWith('done\n'));
    assert.equal(text.split('\n').length, 32);
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, path: '/stream', headers: { 'accept-encoding': 'gzip' }, agent: false });
      req.on('error', () => {}); req.on('response', (res) => { res.once('data', () => { req.destroy(); resolve(); }); }); req.end();
    });
    assert.equal((await s.get('/stream', { 'accept-encoding': 'gzip' })).status, 200, 'still serving');
  } finally { s.close(); }
});
