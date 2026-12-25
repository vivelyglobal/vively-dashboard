import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* Self-hosted font on the brand page: the CSP gains font-src 'self' and nothing
   else, the font is served from /fonts/ only, and nothing else leaks through it. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FILE = 'plus-jakarta-sans-latin-wght-normal.woff2';
let child, PORT;
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject); r.end();
  });
}
// raw request so the client does not normalise "/fonts/../server.js"
function raw(path) {
  return new Promise((resolve, reject) => {
    const s = net.connect(PORT, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let b = ''; s.on('data', (d) => (b += d)); s.on('end', () => resolve(b)); s.on('error', reject);
  });
}
before(async () => {
  PORT = await freePort();
  const env = { PATH: process.env.PATH, PORT: String(PORT) };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 15000);
    child.stdout.on('data', (d) => { if (String(d).includes('VIVELY app listening on port')) { clearTimeout(t); resolve(); } });
    child.on('exit', () => reject(new Error('server exited early')));
  });
});
after(() => { if (child) child.kill(); });

test('csp: font-src self only, still locked down', async () => {
  const r = await req('/c/abcdefgh12345678');
  const csp = r.headers['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /font-src 'self'(;|$)/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(csp, /https?:|data:|blob:|\*/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(csp.split(';').map((s) => s.trim()).filter((s) => s.startsWith('font-src'))[0], "font-src 'self'");
  assert.match(r.headers['cache-control'], /no-store/); // the page itself stays no-store
});

test('page: self-hosted @font-face, fallback stack, no external URL', () => {
  const html = fs.readFileSync(ROOT + 'client.html', 'utf8');
  assert.match(html, /@font-face\{font-family:"Plus Jakarta Sans"[^}]*url\(\/fonts\/plus-jakarta-sans-latin-wght-normal\.woff2\) format\("woff2"\)/);
  assert.match(html, /--font:"Plus Jakarta Sans",Pretendard,"Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif/);
  assert.doesNotMatch(html, /(src|href)=["']?https?:|url\(\s*["']?https?:|@import/i);
});

test('font: 200, woff2 type, immutable cache, nosniff, real woff2 bytes', async () => {
  const r = await req('/fonts/' + FILE);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'font/woff2');
  assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(r.buf.subarray(0, 4).toString('latin1'), 'wOF2');
  assert.equal(r.buf.length, fs.statSync(ROOT + 'public-fonts/' + FILE).size);
});

test('font route leaks nothing: traversal, listing, unknown file, dotfiles', async () => {
  const src = fs.readFileSync(ROOT + 'server.js', 'utf8').slice(0, 200);
  for (const p of ['/fonts/../server.js', '/fonts/%2e%2e/server.js', '/fonts/..%2fserver.js', '/fonts/%2e%2e%2fpackage.json', '/fonts/..\\server.js']) {
    const t = await raw(p);
    assert.doesNotMatch(t, /require\(|express|"name"/, p);
    assert.doesNotMatch(t.split('\r\n')[0], /200/, p);
  }
  for (const p of ['/fonts/', '/fonts', '/fonts/nope.woff2', '/fonts/.env', '/fonts/%00']) {
    const r = await req(p);
    assert.notEqual(r.status, 200, p);
    const body = r.buf.toString('utf8');
    assert.ok(!body.includes(FILE), 'no directory listing: ' + p);
    assert.ok(!body.includes(src.slice(0, 40)), p);
  }
});
