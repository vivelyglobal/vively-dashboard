import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* The REAL server.js on its own port, with sample mode on (development),
   no database and no website. Proves the wiring that the unit tests with a
   stand-in cannot: /api/website/* sits behind the real requireStaff
   (401 with no session, 403 for a signed-in account that is not staff),
   writes are refused, the key is nowhere in a response, the browser files
   are served, and the server-side files (including the sample data) are not.
   TWO_FACTOR_ENFORCE=off is for this local test only; the server ignores it
   on the live site. */
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUN = Math.random().toString(36).slice(2, 8);
const STAFF = `staff-${RUN}@vively.test`, STAFF_OTHER = `other-${RUN}@vively.test`, OUTSIDER = `outsider-${RUN}@example.test`, PASSWORD = 'correct-horse-battery', CODE = 'harness-signup-code';
let child, PORT;
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject); r.end(body ? JSON.stringify(body) : undefined);
  });
}
async function cookieFor(email) {
  await req('/api/signup', { method: 'POST', body: { name: 'Test', email, password: PASSWORD, code: CODE } });
  const r = await req('/api/login', { method: 'POST', body: { email, password: PASSWORD } });
  assert.equal(r.status, 200, 'login ' + r.body.slice(0, 120));
  const m = String(r.headers['set-cookie'] || '').match(/vively_session=([^;]*)/);
  assert.ok(m, 'a session cookie');
  return 'vively_session=' + m[1];
}
before(async () => {
  PORT = await freePort();
  const env = { PATH: process.env.PATH, PORT: String(PORT), STAFF_EMAILS: STAFF + ',' + STAFF_OTHER, WEBSITE_SECTION_EMAILS: STAFF, SIGNUP_CODE: CODE, TWO_FACTOR_ENFORCE: 'off', WEBSITE_API_MOCK: '1' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 15000);
    child.stdout.on('data', (d) => { if (String(d).includes('VIVELY app listening on port')) { clearTimeout(t); resolve(); } });
    child.on('exit', () => reject(new Error('server exited early')));
  });
});
after(() => { if (child) child.kill(); });

const ROUTES = ['/api/website/status', '/api/website/overview', '/api/website/creators', '/api/website/applications', '/api/website/campaigns', '/api/website/brand-forms'];

test('no session: every Website route is 401, reads and writes alike', async () => {
  for (const p of ROUTES) assert.equal((await req(p)).status, 401, p);
  for (const m of ['POST', 'PUT']) assert.equal((await req('/api/website/campaigns', { method: m, body: {} })).status, 401, m);
  assert.equal((await req('/api/website/campaigns', { method: 'DELETE' })).status, 401, 'DELETE');
  assert.equal((await req('/api/website/anything-else')).status, 401);
});

test('signed in but not staff: 403, and no sample data in the answer', async () => {
  const c = await cookieFor(OUTSIDER);
  for (const p of ROUTES) {
    const r = await req(p, { headers: { cookie: c } });
    assert.equal(r.status, 403, p); assert.doesNotMatch(r.body, /sample_creator|Sample campaign/);
  }
});

test('staff NOT on the Website list: plain 403 on every route (real requireStaff, real list check), no sample data', async () => {
  const c = await cookieFor(STAFF_OTHER);
  for (const p of ROUTES) {
    const r = await req(p, { headers: { cookie: c } });
    assert.equal(r.status, 403, p); assert.equal(JSON.parse(r.body).error, 'You do not have access to the Website section.'); assert.doesNotMatch(r.body, /sample_creator|Sample campaign/);
  }
  assert.equal((await req('/api/website/campaigns', { method: 'POST', headers: { cookie: c }, body: {} })).status, 403);
});

test('staff: sample data answers, labelled sample; writes are refused; unknown paths are JSON 404', async () => {
  const c = await cookieFor(STAFF);
  const st = await req('/api/website/status', { headers: { cookie: c } });
  assert.equal(JSON.parse(st.body).mode, 'sample');
  for (const p of ROUTES.slice(1)) {
    const r = await req(p, { headers: { cookie: c } });
    assert.equal(r.status, 200, p); assert.equal(JSON.parse(r.body).source, 'sample', p);
    assert.match(r.headers['cache-control'], /no-store/);
  }
  const w = await req('/api/website/campaigns', { method: 'POST', headers: { cookie: c }, body: { title: 'x' } });
  assert.equal(w.status, 405);
  const nf = await req('/api/website/nothing-here', { headers: { cookie: c } });
  assert.equal(nf.status, 404); assert.equal(JSON.parse(nf.body).code, 'not_found');
});

test('files: the browser files are served and carry no key or sample data; server files are not', async () => {
  for (const p of ['/website-section/section.js', '/website-section/editor.js', '/website-section/section.css']) {
    const r = await req(p); assert.equal(r.status, 200, p);
    assert.doesNotMatch(r.body, /sample_creator|SERVICE_KEY|x-vively-service-key/i, p + ' must not hold keys or sample records');
  }
  for (const p of ['/server/website-api.js', '/server/website-mock.js', '/server/website-edit.js', '/tests/website-api.test.mjs']) assert.equal((await req(p)).status, 404, p);
  const page = await req('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /<script src="\/website-section\/section\.js"><\/script>/);
  assert.match(page.body, /<link rel="stylesheet" href="\/website-section\/section\.css">/);
});

test('the file on disk holds no key, email address or address of the website', () => {
  for (const f of ['server/website-api.js', 'server/website-mock.js', 'server/website-edit.js', 'website-section/section.js', 'website-section/editor.js', 'website-section/section.css']) {
    const t = fs.readFileSync(ROOT + f, 'utf8');
    assert.doesNotMatch(t, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, f + ' has an email-like string');
    /* the one outside address: the profile link built from an Instagram handle */
    assert.doesNotMatch(t, /https?:\/\/(?!www\.w3\.org|www\.instagram\.com\/')[a-z0-9.-]+\.(com|kr|app|io|net)/i, f + ' has a hard-coded address');
  }
});
