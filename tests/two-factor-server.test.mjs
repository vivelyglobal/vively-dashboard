/* The real server.js, started on its own port with a scrubbed environment:
   no MONGODB_URI (so accounts live in a throwaway data/users.json and 2FA
   state in memory), a freshly made key, and made-up accounts. Checks that
   the wiring in the login route and the guard is what the unit tests assume. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const totp = require('../server/totp.js');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const usersFile = path.join(root, 'data', 'users.json');
const dataDirExisted = fs.existsSync(path.join(root, 'data'));
const usersFileExisted = fs.existsSync(usersFile);

const tag = crypto.randomBytes(4).toString('hex');
const STAFF = 'staff-' + tag + '@fake.test';
const ADMIN = 'admin-' + tag + '@fake.test';
const OUTSIDER = 'outsider-' + tag + '@fake.test';
const PW = 'fake-password-' + tag;
const SIGNUP = 'fake-signup-' + tag;
const SETUP = 'fake-setup-code-' + tag;

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function start(extraEnv) {
  const port = await freePort();
  const env = Object.assign({
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    PORT: String(port), STAFF_EMAILS: STAFF + ',' + ADMIN, ADMIN_EMAILS: ADMIN, SIGNUP_CODE: SIGNUP
  }, extraEnv);
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/me'); if (r.status === 401) break; } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, child, log: () => out, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}

function client(base) {
  const jar = {};
  const api = async (method, p, body) => {
    const cookie = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    const res = await fetch(base + p, { method, headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, cookie ? { Cookie: cookie } : {}), body: body ? JSON.stringify(body) : undefined });
    const raw = res.headers.getSetCookie();
    for (const sc of raw) { const [pair] = sc.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (/Max-Age=0/i.test(sc) || !v) delete jar[pair.slice(0, i)]; else jar[pair.slice(0, i)] = v; }
    let json = null; try { json = await res.json(); } catch (e) { /* none */ }
    return { status: res.status, json, raw };
  };
  return { jar, get: (p) => api('GET', p), post: (p, b) => api('POST', p, b) };
}

const KEY = crypto.randomBytes(32).toString('hex');
let srv, keyless, off, prod, limited;

before(async () => {
  srv = await start({ TOTP_ENC_KEY: KEY, TOTP_SETUP_CODE: SETUP });
  for (const [n, e] of [['S', STAFF], ['A', ADMIN], ['O', OUTSIDER]]) {
    const r = await client(srv.base).post('/api/signup', { name: n, email: e, password: PW, code: SIGNUP });
    assert.equal(r.status, 201, 'fake signup ' + n);
  }
});
after(async () => {
  if (srv) await srv.stop();
  if (keyless) await keyless.stop();
  if (off) await off.stop();
  if (prod) await prod.stop();
  if (limited) await limited.stop();
  /* remove only what this test created */
  if (!usersFileExisted) { try { fs.unlinkSync(usersFile); } catch (e) { /* none */ } }
  if (!dataDirExisted) { try { fs.rmdirSync(path.join(root, 'data')); } catch (e) { /* none */ } }
});

test('server: password alone gives no access; enrol then sign-in with a code', async () => {
  const c = client(srv.base);
  const wrong = await c.post('/api/login', { email: STAFF, password: 'nope-nope-nope' });
  assert.equal(wrong.status, 401);
  const r = await c.post('/api/login', { email: STAFF, password: PW });
  assert.equal(r.status, 200);
  assert.equal(r.json.twoFactor, 'enrol');
  assert.equal(r.json.user, undefined);
  assert.ok(!r.raw.some((s) => s.startsWith('vively_session=')));
  assert.equal((await c.get('/api/workspace')).status, 401, 'workspace refuses a pending sign-in');
  assert.equal((await c.get('/api/me')).status, 401);

  /* the password alone cannot enrol: the setup code is also needed */
  assert.equal((await c.post('/api/2fa/enrol/start', {})).status, 401);
  assert.equal((await c.post('/api/2fa/enrol/start', { setupCode: 'not-the-code-at-all' })).status, 401);
  const start1 = await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
  assert.equal(start1.status, 200);
  const secret = totp.base32Decode(start1.json.key);
  const conf = await c.post('/api/2fa/enrol/confirm', { code: totp.hotp(secret, totp.stepOf(Date.now()) - 1) });
  assert.equal(conf.status, 200, JSON.stringify(conf.json));
  assert.equal(conf.json.recoveryCodes.length, 10);
  const me = await c.get('/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.staff, true);
  assert.equal((await c.get('/api/workspace')).status !== 401, true, 'workspace now answers (not 401)');

  /* sign in again with a code from the current step; replay of the enrolling code refused */
  const c2 = client(srv.base);
  assert.equal((await c2.post('/api/login', { email: STAFF, password: PW })).json.twoFactor, 'verify');
  assert.equal((await c2.post('/api/2fa/verify', { code: totp.hotp(secret, totp.stepOf(Date.now()) - 1) })).status, 401, 'replay');
  assert.equal((await c2.get('/api/me')).status, 401);
  const ok = await c2.post('/api/2fa/verify', { code: totp.hotp(secret, totp.stepOf(Date.now())) });
  assert.equal(ok.status, 200);
  assert.equal((await c2.get('/api/me')).status, 200);
  assert.ok(ok.raw.some((s) => /^vively_session=/.test(s) && /HttpOnly/.test(s) && /SameSite=Lax/.test(s)));

  /* recovery code works once */
  const c3 = client(srv.base);
  await c3.post('/api/login', { email: STAFF, password: PW });
  assert.equal((await c3.post('/api/2fa/verify', { code: conf.json.recoveryCodes[0] })).status, 200);
  const c4 = client(srv.base);
  await c4.post('/api/login', { email: STAFF, password: PW });
  assert.equal((await c4.post('/api/2fa/verify', { code: conf.json.recoveryCodes[0] })).status, 401);
});

test('server: an account that is not staff signs in as before and still reaches nothing', async () => {
  const c = client(srv.base);
  const r = await c.post('/api/login', { email: OUTSIDER, password: PW });
  assert.equal(r.status, 200);
  assert.equal(r.json.staff, false);
  assert.equal(r.json.twoFactor, undefined);
  assert.equal((await c.get('/api/workspace')).status, 403);
});

test('server: admin reset needs an admin session and refuses self-reset', async () => {
  assert.equal((await client(srv.base).post('/api/admin/2fa/reset', { email: STAFF })).status, 401);
  const a = client(srv.base);
  await a.post('/api/login', { email: ADMIN, password: PW });
  const st = await a.post('/api/2fa/enrol/start', { setupCode: SETUP });
  const secret = totp.base32Decode(st.json.key);
  assert.equal((await a.post('/api/2fa/enrol/confirm', { code: totp.hotp(secret, totp.stepOf(Date.now())) })).status, 200);
  assert.equal((await a.post('/api/admin/2fa/reset', { email: ADMIN, code: totp.hotp(secret, totp.stepOf(Date.now()) + 1) })).status, 400);
  assert.equal((await a.post('/api/admin/2fa/reset', { email: STAFF })).status, 401, 'needs a current code');
  const r = await a.post('/api/admin/2fa/reset', { email: STAFF, code: totp.hotp(secret, totp.stepOf(Date.now()) + 1) });
  assert.equal(r.status, 200);
  assert.equal(r.json.cleared, true);
  assert.equal((await client(srv.base).post('/api/login', { email: STAFF, password: PW })).json.twoFactor, 'enrol');
});

test('server: no TOTP_ENC_KEY means staff cannot sign in (fails closed)', async () => {
  keyless = await start({ TOTP_SETUP_CODE: SETUP });
  const c = client(keyless.base);
  const r = await c.post('/api/login', { email: STAFF, password: PW });
  assert.equal(r.status, 503);
  assert.match(r.json.error, /sign-in is paused/);
  assert.equal(r.raw.length, 0);
  assert.equal((await c.get('/api/me')).status, 401);
  assert.match(keyless.log(), /TOTP_ENC_KEY is not set/);
  assert.ok(!keyless.log().includes(PW) && !keyless.log().includes(KEY));
});

test('server: TWO_FACTOR_ENFORCE=off restores password-only staff sign-in (test harness mode)', async () => {
  off = await start({ TWO_FACTOR_ENFORCE: 'off' });
  const c = client(off.base);
  const r = await c.post('/api/login', { email: STAFF, password: PW });
  assert.equal(r.status, 200);
  assert.equal(r.json.staff, true);
  assert.equal((await c.get('/api/me')).status, 200);
  assert.match(off.log(), /TWO_FACTOR_ENFORCE=off/);
});

test('server: no TOTP_SETUP_CODE means a new staff account cannot enrol', async () => {
  const noSetup = await start({ TOTP_ENC_KEY: KEY });
  try {
    const r = await client(noSetup.base).post('/api/login', { email: ADMIN, password: PW });
    /* the admin enrolled in an earlier test on a different process; this process has no 2FA state, so setup is needed */
    assert.equal(r.status, 503);
    assert.equal(r.json.twoFactor, 'setup-closed');
    assert.equal(r.raw.length, 0);
  } finally { await noSetup.stop(); }
});

test('server: TWO_FACTOR_ENFORCE=off is ignored in production', async () => {
  prod = await start({ TOTP_ENC_KEY: KEY, TOTP_SETUP_CODE: SETUP, TWO_FACTOR_ENFORCE: 'off', NODE_ENV: 'production' });
  const c = client(prod.base);
  const r = await c.post('/api/login', { email: STAFF, password: PW });
  assert.equal(r.status, 200);
  assert.equal(r.json.twoFactor, 'enrol', 'second step still required');
  assert.equal(r.json.staff, undefined);
  assert.equal((await c.get('/api/me')).status, 401);
  assert.match(prod.log(), /IGNORED/);
});

test('server: a flood of logins from one address is limited', async () => {
  limited = await start({ TOTP_ENC_KEY: KEY, TOTP_SETUP_CODE: SETUP });
  const c = client(limited.base);
  let last;
  for (let i = 0; i < 31; i++) last = await c.post('/api/login', { email: STAFF, password: 'wrong-wrong-' + i });
  assert.equal(last.status, 429);
  assert.equal(last.json.twoFactor, 'rate-limited');
  assert.equal((await c.post('/api/2fa/verify', { code: '123456' })).status, 401, '2FA calls have their own bucket (no pending state here)');
});
