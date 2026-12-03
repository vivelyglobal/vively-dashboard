/* Two-step sign-in: the code maths, the secrets at rest, and the sign-in
   state machine. Fake accounts, a fake key, a fake clock and an in-memory
   stand-in for the database. Nothing here touches a real account. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('express');
const auth = require('../server/auth.js');
const totp = require('../server/totp.js');
const tfLib = require('../server/two-factor.js');

const KEY_HEX = crypto.randomBytes(32).toString('hex');   /* made up per run, never printed */
const RFC_SECRET = Buffer.from('12345678901234567890');

/* ---- RFC 6238 test vectors (SHA-1, 8 digits; 6 digits are the last six) -- */

test('RFC 6238 SHA-1 vectors', () => {
  const v = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
             [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [t, want] of v) {
    assert.equal(totp.hotp(RFC_SECRET, Math.floor(t / 30), 8), want, 'time ' + t);
    assert.equal(totp.totpAt(RFC_SECRET, t * 1000), want.slice(2), '6 digits at ' + t);
  }
});

test('RFC 4226 HOTP vectors', () => {
  const want = ['755224', '287082', '359152', '969429', '338314', '254676'];
  want.forEach((w, i) => assert.equal(totp.hotp(RFC_SECRET, i), w));
});

test('base32 matches the known encoding and round-trips', () => {
  assert.equal(totp.base32Encode(RFC_SECRET), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(totp.base32Decode('gezd gnbv-GY3TQOJQGEZDGNBVGY3TQOJQ'), RFC_SECRET);
  const r = crypto.randomBytes(20);
  assert.deepEqual(totp.base32Decode(totp.base32Encode(r)), r);
  assert.throws(() => totp.base32Decode('not*base32'));
});

test('a code is accepted one step either side and refused two steps away', () => {
  const t = 1111111111 * 1000;
  const cur = totp.totpAt(RFC_SECRET, t);
  const prev = totp.totpAt(RFC_SECRET, t - 30000);
  const next = totp.totpAt(RFC_SECRET, t + 30000);
  const old = totp.totpAt(RFC_SECRET, t - 60000);
  const far = totp.totpAt(RFC_SECRET, t + 60000);
  for (const c of [cur, prev, next]) assert.equal(totp.verifyTotp(RFC_SECRET, c, t, 0).ok, true);
  assert.equal(totp.verifyTotp(RFC_SECRET, old, t, 0).ok, false);
  assert.equal(totp.verifyTotp(RFC_SECRET, far, t, 0).ok, false);
});

test('a code that was already accepted is refused (replay)', () => {
  const t = 1111111111 * 1000;
  const c = totp.totpAt(RFC_SECRET, t);
  const first = totp.verifyTotp(RFC_SECRET, c, t, 0);
  assert.equal(first.ok, true);
  const again = totp.verifyTotp(RFC_SECRET, c, t, first.step);
  assert.equal(again.ok, false);
  assert.equal(again.replay, true);
  /* an earlier step than the last accepted one is also refused */
  const earlier = totp.totpAt(RFC_SECRET, t - 30000);
  assert.equal(totp.verifyTotp(RFC_SECRET, earlier, t, first.step).ok, false);
});

test('malformed codes never match', () => {
  const t = 1111111111 * 1000;
  for (const bad of ['', '12345', '1234567', 'abcdef', '12 34', null, undefined, '000000x']) {
    assert.equal(totp.verifyTotp(RFC_SECRET, bad, t, 0).ok, false, String(bad));
  }
  /* spaces inside what an app shows ("123 456") are tolerated */
  const c = totp.totpAt(RFC_SECRET, t);
  assert.equal(totp.verifyTotp(RFC_SECRET, c.slice(0, 3) + ' ' + c.slice(3), t, 0).ok, true);
});

test('the otpauth link names the issuer, account and standard parameters', () => {
  const u = totp.otpauthUri({ secret: RFC_SECRET, account: 'a@b.test', issuer: 'Vively' });
  assert.match(u, /^otpauth:\/\/totp\/Vively:a%40b\.test\?/);
  assert.match(u, /secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ/);
  assert.match(u, /algorithm=SHA1&digits=6&period=30/);
});

/* ---- the key and secrets at rest ----------------------------------------- */

test('the key must be exactly 32 bytes, as hex or base64; anything else is "unset"', () => {
  assert.equal(totp.loadKey(KEY_HEX).length, 32);
  assert.equal(totp.loadKey(crypto.randomBytes(32).toString('base64')).length, 32);
  for (const bad of ['', undefined, null, 'short', 'zz'.repeat(32), crypto.randomBytes(16).toString('hex'),
                     crypto.randomBytes(31).toString('base64'), crypto.randomBytes(33).toString('base64')]) {
    assert.equal(totp.loadKey(bad), null, String(bad).slice(0, 6));
  }
});

test('a secret is encrypted with AES-256-GCM and only opens for the same account and key', () => {
  const key = totp.loadKey(KEY_HEX);
  const blob = totp.encryptSecret(key, RFC_SECRET, 'a@b.test');
  assert.ok(!blob.includes(RFC_SECRET.toString('base64')) && !blob.includes(totp.base32Encode(RFC_SECRET)));
  assert.deepEqual(totp.decryptSecret(key, blob, 'a@b.test'), RFC_SECRET);
  assert.throws(() => totp.decryptSecret(key, blob, 'someone@else.test'), 'bound to the account');
  assert.throws(() => totp.decryptSecret(totp.loadKey(crypto.randomBytes(32).toString('hex')), blob, 'a@b.test'), 'wrong key');
  const p = blob.split(':'); p[3] = Buffer.from('tampered-bytes-here!').toString('base64');
  assert.throws(() => totp.decryptSecret(key, p.join(':'), 'a@b.test'), 'tampered');
  assert.notEqual(blob, totp.encryptSecret(key, RFC_SECRET, 'a@b.test'), 'fresh nonce each time');
});

test('encryption refuses to run without a key (fails closed)', () => {
  assert.throws(() => totp.encryptSecret(null, RFC_SECRET, 'a'));
  assert.throws(() => totp.decryptSecret(null, 'v1:a:b:c', 'a'));
  assert.throws(() => totp.hashRecovery(null, 'AAAAA-BBBBB'));
});

test('recovery codes: ten distinct, formatted, and hashed with a key', () => {
  const codes = totp.generateRecoveryCodes(10);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  const key = totp.loadKey(KEY_HEX);
  const h = totp.hashRecovery(key, codes[0]);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, totp.hashRecovery(key, codes[0].toLowerCase().replace('-', ' ')), 'case and separators ignored');
  assert.notEqual(h, totp.hashRecovery(totp.loadKey(crypto.randomBytes(32).toString('hex')), codes[0]), 'keyed');
  assert.ok(totp.looksLikeRecovery(codes[0]));
  assert.ok(!totp.looksLikeRecovery('123456'));
});

/* ---- the sign-in state machine, over HTTP, with a fake clock ---------- */

const SETUP = 'setup-code-for-tests-0123';
const STAFF = 'staff@vively.test', ADMIN = 'admin@vively.test', OTHER = 'other@vively.test';

async function build(opts) {
  const o = Object.assign({ key: KEY_HEX, enforce: true, setupCode: SETUP }, opts || {});
  const clock = { t: 1700000000000 };
  const sessions = new Map();
  const store = o.store || tfLib.createMemoryStore();
  const logs = [];
  const config = { enforce: o.enforce, key: totp.loadKey(o.key), keyPresent: !!o.key, admins: [ADMIN],
                   setupCode: o.setupCode, setupCodePresent: !!o.setupCode };
  const people = { [STAFF]: 'S', [ADMIN]: 'A', [OTHER]: 'O' };
  const tf = tfLib.createTwoFactor({
    store, config, authLib: auth, now: () => clock.t, clientIp: (req) => String(req.headers['x-test-ip'] || 'a'), log: (m) => logs.push(m),
    isStaff: (e) => [STAFF, ADMIN].includes(e),
    createSession: async (u) => { const s = auth.newSession(u); sessions.set(s._id, s); return s; },
    destroySession: async (id) => { sessions.delete(id); },
    destroySessionsFor: async (e) => { for (const [id, s] of sessions) if (s.email === e) sessions.delete(id); },
    loadSession: async (req) => {
      const s = sessions.get(auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE]);
      return s && !auth.sessionExpired(s, new Date(clock.t)) ? s : null;
    }
  });
  const app = express();
  app.use(express.json());
  app.post('/api/login', async (req, res) => {
    const email = String(req.body.email || '').toLowerCase();
    if (!people[email] || req.body.password !== 'right-password') return res.status(401).json({ error: 'no' });
    const user = { id: 'id-' + people[email], email, name: 'Name ' + people[email] };
    if (tf.required() && [STAFF, ADMIN].includes(email)) return tf.handleLogin(user, req, res);
    const s = auth.newSession(user); sessions.set(s._id, s);
    res.setHeader('Set-Cookie', auth.sessionCookie(s._id, {}));
    res.json({ ok: true, user, staff: false });
  });
  /* stands in for requireStaff: a session, and staff */
  app.get('/api/secret', async (req, res) => {
    const s = sessions.get(auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE]);
    if (!s) return res.status(401).json({ error: 'sign in' });
    res.json({ ok: true, email: s.email });
  });
  tf.registerRoutes(app);
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;

  function client(ip) {
    const jar = {};
    const api = async (method, path, body) => {
      const cookie = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
      const res = await fetch(base + path, {
        method, redirect: 'manual',
        headers: Object.assign({}, body ? { 'Content-Type': 'application/json' } : {}, cookie ? { Cookie: cookie } : {}, ip ? { 'x-test-ip': ip } : {}),
        body: body ? JSON.stringify(body) : undefined
      });
      for (const sc of res.headers.getSetCookie()) {
        const [pair] = sc.split(';'); const i = pair.indexOf('=');
        const k = pair.slice(0, i), v = pair.slice(i + 1);
        if (/Max-Age=0/i.test(sc) || v === '') delete jar[k]; else jar[k] = v;
      }
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
      return { status: res.status, json, headers: res.headers, raw: res.headers.getSetCookie() };
    };
    return { jar, get: (p) => api('GET', p), post: (p, b) => api('POST', p, b) };
  }
  return { clock, store, sessions, logs, base, client, tf, close: () => new Promise((r) => server.close(r)) };
}

const codeNow = (secret, clock, stepOffset) => totp.hotp(secret, totp.stepOf(clock.t) + (stepOffset || 0));

/* signs in and enrols; returns { c, secret, recovery } */
async function enrolled(h, email) {
  const c = h.client();
  let r = await c.post('/api/login', { email: email || STAFF, password: 'right-password' });
  assert.equal(r.json.twoFactor, 'enrol');
  r = await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
  const secret = totp.base32Decode(r.json.key);
  r = await c.post('/api/2fa/enrol/confirm', { code: codeNow(secret, h.clock) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { c, secret, recovery: r.json.recoveryCodes };
}

test('the password alone gives a pending state that grants no access', async () => {
  const h = await build();
  try {
    const c = h.client();
    const r = await c.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal(r.status, 200);
    assert.equal(r.json.twoFactor, 'enrol');
    assert.equal(r.json.user, undefined, 'no user object before the second step');
    assert.ok(r.raw.some((s) => s.startsWith(tfLib.PENDING_COOKIE + '=')), 'pending cookie set');
    assert.ok(!r.raw.some((s) => s.startsWith(auth.SESSION_COOKIE + '=')), 'no session cookie set');
    assert.ok(/HttpOnly/.test(r.raw[0]) && /SameSite=Lax/.test(r.raw[0]) && /Max-Age=300/.test(r.raw[0]));
    assert.equal((await c.get('/api/secret')).status, 401);
    assert.equal(h.sessions.size, 0);
    /* even if the pending id is offered as a session id, it opens nothing */
    const spoof = { Cookie: auth.SESSION_COOKIE + '=' + c.jar[tfLib.PENDING_COOKIE] };
    const s = await fetch(h.base + '/api/secret', { headers: spoof });
    assert.equal(s.status, 401);
  } finally { await h.close(); }
});

test('a wrong password produces no pending state at all', async () => {
  const h = await build();
  try {
    const c = h.client();
    const r = await c.post('/api/login', { email: STAFF, password: 'wrong' });
    assert.equal(r.status, 401);
    assert.equal(r.raw.length, 0);
    assert.equal((await c.post('/api/2fa/verify', { code: '123456' })).status, 401);
  } finally { await h.close(); }
});

test('fails closed: no key (or a bad key) means staff cannot sign in at all', async () => {
  for (const key of ['', 'tooshort']) {
    const h = await build({ key });
    try {
      const c = h.client();
      const r = await c.post('/api/login', { email: STAFF, password: 'right-password' });
      assert.equal(r.status, 503);
      assert.equal(r.json.twoFactor, 'unavailable');
      assert.equal(r.raw.length, 0, 'no cookie of any kind');
      assert.equal(h.sessions.size, 0);
      for (const p of ['/api/2fa/verify', '/api/2fa/enrol/start', '/api/2fa/enrol/confirm']) {
        assert.equal((await c.post(p, { code: '123456' })).status, 503, p);
      }
      assert.ok(h.logs.some((m) => /TOTP_ENC_KEY/.test(m)));
    } finally { await h.close(); }
  }
});

test('first sign-in: a setup key is shown, a right code enrols, and only then is there a session', async () => {
  const h = await build();
  try {
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    const start = await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
    assert.equal(start.status, 200);
    assert.match(start.json.key, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    assert.match(start.json.otpauth, /^otpauth:\/\/totp\//);
    assert.equal(start.headers.get('cache-control'), 'no-store');
    const secret = totp.base32Decode(start.json.key);

    const wrong = await c.post('/api/2fa/enrol/confirm', { code: '000000' });
    assert.equal(wrong.status, 401);
    assert.equal((await c.get('/api/secret')).status, 401, 'still nothing after a wrong code');
    assert.equal(await h.store.getTf(STAFF), null, 'nothing stored until a code is proven');

    const ok = await c.post('/api/2fa/enrol/confirm', { code: codeNow(secret, h.clock) });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.staff, true);
    assert.equal(ok.json.recoveryCodes.length, 10);
    const sess = ok.raw.find((s) => s.startsWith(auth.SESSION_COOKIE + '='));
    assert.ok(sess && /HttpOnly/.test(sess) && /SameSite=Lax/.test(sess), 'session cookie keeps its flags');
    assert.ok(ok.raw.some((s) => s.startsWith(tfLib.PENDING_COOKIE + '=;') || /vively_2fa=;/.test(s)), 'pending cookie cleared');
    assert.equal((await c.get('/api/secret')).status, 200);

    /* at rest: encrypted secret, hashed recovery codes, no plaintext anywhere */
    const rec = await h.store.getTf(STAFF);
    const dump = JSON.stringify(rec);
    assert.ok(!dump.includes(totp.base32Encode(secret)));
    for (const code of ok.json.recoveryCodes) assert.ok(!dump.includes(code) && !dump.includes(code.replace('-', '')));
    assert.equal(rec.recovery.length, 10);
    assert.deepEqual(totp.decryptSecret(totp.loadKey(KEY_HEX), rec.secretEnc, STAFF), secret);
  } finally { await h.close(); }
});

test('the second sign-in asks for a code; wrong, replayed and right codes behave', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);                       /* used the current step */
    const c = h.client();
    let r = await c.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal(r.json.twoFactor, 'verify');
    assert.equal((await c.post('/api/2fa/verify', { code: '111111' })).status, 401);
    assert.equal((await c.get('/api/secret')).status, 401);
    /* the code that enrolled the account cannot be used again */
    const replay = await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock) });
    assert.equal(replay.status, 401, 'replay of the enrolment code');
    /* the next step's code is fresh and inside the window */
    const good = await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) });
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(good.json.recoveryCodes, undefined);
    assert.equal((await c.get('/api/secret')).status, 200);
    /* and that one cannot be used twice either, from another browser */
    const c2 = h.client();
    await c2.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c2.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) })).status, 401);
    /* a day later a current code works again */
    h.clock.t += 86400000;
    assert.equal((await c2.post('/api/login', { email: STAFF, password: 'right-password' })).status, 200);
    assert.equal((await c2.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock) })).status, 200);
  } finally { await h.close(); }
});

test('two requests with the same valid code: exactly one gets in', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const a = h.client(), b = h.client();
    await a.post('/api/login', { email: STAFF, password: 'right-password' });
    await b.post('/api/login', { email: STAFF, password: 'right-password' });
    const code = codeNow(first.secret, h.clock, 1);
    const [ra, rb] = await Promise.all([a.post('/api/2fa/verify', { code }), b.post('/api/2fa/verify', { code })]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 401]);
  } finally { await h.close(); }
});

test('five wrong codes lock the account for 15 minutes, even against the right code', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    for (let i = 1; i <= 4; i++) assert.equal((await c.post('/api/2fa/verify', { code: '00000' + i })).status, 401);
    const fifth = await c.post('/api/2fa/verify', { code: '000009' });
    assert.equal(fifth.status, 429);
    assert.equal(fifth.json.twoFactor, 'locked');
    const right = codeNow(first.secret, h.clock, 1);
    assert.equal((await c.post('/api/2fa/verify', { code: right })).status, 429, 'the right code is refused while locked');
    assert.equal((await c.get('/api/secret')).status, 401);
    h.clock.t += tfLib.LOCK_MS - 60000;
    /* the pending state lasts only 5 minutes, so a fresh password step is needed to try again */
    const c3 = h.client();
    await c3.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c3.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) })).status, 429, 'still locked at 14 minutes');
    h.clock.t += 120000;
    const c2 = h.client();
    await c2.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c2.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock) })).status, 200);
    /* nothing logged contains a code or a secret */
    const all = h.logs.join('\n') + JSON.stringify(h.store._audit);
    assert.ok(!/000009|00000[1-4]/.test(all));
    assert.ok(!all.includes(totp.base32Encode(first.secret)));
    assert.ok(h.store._audit.some((a) => a.action === '2fa_locked'));
  } finally { await h.close(); }
});

test('a right code resets the wrong-code count', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    for (let i = 0; i < 4; i++) await c.post('/api/2fa/verify', { code: '123450' });
    assert.equal((await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) })).status, 200);
    assert.equal((await h.store.getTf(STAFF)).failCount, 0);
  } finally { await h.close(); }
});

test('recovery codes work once each, and a used one is refused', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    const use = await c.post('/api/2fa/verify', { code: first.recovery[3].toLowerCase() });
    assert.equal(use.status, 200);
    assert.equal(use.json.usedRecovery, true);
    assert.equal(use.json.recoveryLeft, 9);
    const c2 = h.client();
    await c2.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c2.post('/api/2fa/verify', { code: first.recovery[3] })).status, 401, 'used once, gone');
    assert.equal((await c2.post('/api/2fa/verify', { code: first.recovery[4] })).status, 200, 'a different one still works');
    assert.equal((await c2.post('/api/2fa/verify', { code: 'AAAAA-AAAAA' })).status, 401);
  } finally { await h.close(); }
});

test('a wrong recovery code counts toward the lockout too', async () => {
  const h = await build();
  try {
    await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    let last;
    for (let i = 0; i < 5; i++) last = await c.post('/api/2fa/verify', { code: 'AAAAA-AAAAB' });
    assert.equal(last.status, 429);
  } finally { await h.close(); }
});

test('the pending state expires after five minutes', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    h.clock.t += tfLib.PENDING_MS + 1000;
    const r = await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) });
    assert.equal(r.status, 401);
    assert.equal(r.json.twoFactor, 'expired');
    assert.equal(h.sessions.size, 1, 'only the enrolment session exists');
  } finally { await h.close(); }
});

test('session fixation: the old cookie is ended and the new session id is different', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const before = first.c.jar[auth.SESSION_COOKIE];
    assert.ok(before);
    /* same browser (cookie kept) signs in again */
    await first.c.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal(first.c.jar[auth.SESSION_COOKIE], before, 'step 1 does not touch the session cookie');
    const r = await first.c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) });
    assert.equal(r.status, 200);
    assert.notEqual(first.c.jar[auth.SESSION_COOKIE], before);
    assert.ok(!h.sessions.has(before), 'the old session record is gone');
    assert.equal(h.sessions.size, 1);
  } finally { await h.close(); }
});

test('an attacker cannot enrol a second authenticator on an enrolled account', async () => {
  const h = await build();
  try {
    await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });   /* password known, no code */
    const r = await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
    assert.equal(r.status, 409);
    assert.equal((await c.post('/api/2fa/enrol/confirm', { code: '123456' })).status, 409);
  } finally { await h.close(); }
});

test('setup is abandoned after too many wrong codes', async () => {
  const h = await build();
  try {
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
    let last;
    for (let i = 0; i < 6; i++) last = await c.post('/api/2fa/enrol/confirm', { code: '000000' });
    assert.equal(last.status, 429);
    assert.equal((await c.post('/api/2fa/enrol/start', { setupCode: SETUP })).status, 401, 'pending is gone; password again');
  } finally { await h.close(); }
});

test('confirm without start is refused', async () => {
  const h = await build();
  try {
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c.post('/api/2fa/enrol/confirm', { code: '123456' })).status, 409);
  } finally { await h.close(); }
});

test('accounts that are not staff, and enforcement switched off, keep the old behaviour', async () => {
  const h = await build();
  try {
    const c = h.client();
    const r = await c.post('/api/login', { email: OTHER, password: 'right-password' });
    assert.equal(r.json.twoFactor, undefined);
    assert.equal(r.json.staff, false);
  } finally { await h.close(); }
  const off = await build({ enforce: false, key: '' });
  try {
    assert.equal(off.tf.required(), false);
  } finally { await off.close(); }
});

/* ---- admin reset ------------------------------------------------------ */

test('only another admin can reset; it is logged, ends sessions, and forces re-enrolment', async () => {
  const h = await build();
  try {
    const victim = await enrolled(h, STAFF);
    const admin = await enrolled(h, ADMIN);
    const lowly = h.client();                       /* staff but not an admin */
    /* staff (non-admin) refused */
    h.clock.t += 31000;
    await lowly.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await lowly.post('/api/2fa/verify', { code: codeNow(victim.secret, h.clock) })).status, 200);
    assert.equal((await lowly.post('/api/admin/2fa/reset', { email: ADMIN, code: codeNow(victim.secret, h.clock, 1) })).status, 403);
    /* anonymous refused */
    assert.equal((await h.client().post('/api/admin/2fa/reset', { email: STAFF })).status, 401);
    /* an admin cannot reset themselves */
    assert.equal((await admin.c.post('/api/admin/2fa/reset', { email: ADMIN, code: codeNow(admin.secret, h.clock) })).status, 400);
    assert.ok(await h.store.getTf(ADMIN));
    /* a stolen admin session with no current code cannot clear anyone */
    assert.equal((await admin.c.post('/api/admin/2fa/reset', { email: STAFF })).status, 401);
    assert.equal((await admin.c.post('/api/admin/2fa/reset', { email: STAFF, code: '000000' })).status, 401);
    assert.equal((await admin.c.post('/api/admin/2fa/reset', { email: STAFF, code: admin.recovery[0] })).status, 401, 'a recovery code is not accepted here');
    assert.ok(await h.store.getTf(STAFF), 'still enrolled');
    /* but with the current code can reset someone else */
    const r = await admin.c.post('/api/admin/2fa/reset', { email: STAFF.toUpperCase(), code: codeNow(admin.secret, h.clock) });
    assert.equal(r.status, 200);
    assert.equal(r.json.cleared, true);
    assert.equal(await h.store.getTf(STAFF), null);
    assert.equal((await victim.c.get('/api/secret')).status, 401, 'their sessions ended');
    const entry = h.store._audit.find((a) => a.action === '2fa_reset');
    assert.equal(entry.actor, ADMIN);
    assert.equal(entry.target, STAFF);
    /* they must enrol again */
    const again = h.client();
    assert.equal((await again.post('/api/login', { email: STAFF, password: 'right-password' })).json.twoFactor, 'enrol');
    /* old authenticator and old recovery codes no longer work */
    assert.equal((await again.post('/api/2fa/verify', { code: victim.recovery[0] })).status, 409);
  } finally { await h.close(); }
});

/* ---- the offline command ---------------------------------------------- */

test('offline reset clears one account, ends its sessions and writes an audit line', async () => {
  const { resetOne } = require('../tools/reset-2fa.cjs');
  const rows = { users: { [STAFF]: { twoFactor: { secretEnc: 'x' } }, [OTHER]: { twoFactor: { secretEnc: 'y' } } },
                 sessions: [{ email: STAFF }, { email: STAFF }, { email: OTHER }], audit: [] };
  const db = { collection: (n) => ({
    updateOne: async (f, u) => {
      const row = rows.users[f.email];
      if (n === 'users' && row && row.twoFactor && u.$unset) { delete row.twoFactor; return { modifiedCount: 1 }; }
      return { modifiedCount: 0 };
    },
    deleteMany: async (f) => { const b = rows.sessions.length; rows.sessions = rows.sessions.filter((s) => s.email !== f.email); return { deletedCount: b - rows.sessions.length }; },
    insertOne: async (d) => { rows.audit.push(d); },
    createIndex: async () => {}
  }) };
  const r = await resetOne(db, STAFF, 1700000000000);
  assert.deepEqual(r, { cleared: true, sessions: 2 });
  assert.equal(rows.users[STAFF].twoFactor, undefined);
  assert.ok(rows.users[OTHER].twoFactor, 'the other account is untouched');
  assert.equal(rows.sessions.length, 1);
  assert.equal(rows.audit[0].actor, 'offline-command');
  const none = await resetOne(db, STAFF);
  assert.equal(none.cleared, false);
});

test('config: enforcement is on unless explicitly "off"; admins are parsed; key is validated', () => {
  assert.equal(tfLib.readConfig({}).enforce, true);
  assert.equal(tfLib.readConfig({ TWO_FACTOR_ENFORCE: 'false' }).enforce, true);
  assert.equal(tfLib.readConfig({ TWO_FACTOR_ENFORCE: ' OFF ' }).enforce, false);
  assert.deepEqual(tfLib.readConfig({ ADMIN_EMAILS: '"A@x.test", b@y.test' }).admins, ['a@x.test', 'b@y.test']);
  assert.equal(tfLib.readConfig({}).key, null);
  assert.equal(tfLib.readConfig({ TOTP_ENC_KEY: KEY_HEX }).key.length, 32);
  assert.equal(tfLib.readConfig({ TOTP_ENC_KEY: 'bad' }).keyPresent, true);
});

/* ======================== after the security review ======================== */

test('setup code: with none configured nobody can start enrolling, and no pending state is made', async () => {
  for (const setupCode of ['', 'too-short']) {
    const h = await build({ setupCode: setupCode === 'too-short' ? '' : setupCode });
    try {
      const c = h.client();
      const r = await c.post('/api/login', { email: STAFF, password: 'right-password' });
      assert.equal(r.status, 503);
      assert.equal(r.json.twoFactor, 'setup-closed');
      assert.match(r.json.error, /setup code/i);
      assert.equal(r.raw.length, 0);
      assert.ok(h.logs.some((m) => /TOTP_SETUP_CODE/.test(m)));
    } finally { await h.close(); }
  }
  /* config: under 16 characters counts as unset */
  assert.equal(tfLib.SETUP_CODE_MIN, 16);
  assert.equal(tfLib.readConfig({ TOTP_SETUP_CODE: 'short' }).setupCode, '');
  assert.equal(tfLib.readConfig({ TOTP_SETUP_CODE: 'x'.repeat(15) }).setupCode, '', '15 characters is too short');
  assert.equal(tfLib.readConfig({ TOTP_SETUP_CODE: 'x'.repeat(16) }).setupCode.length, 16);
});

test('setup code: already-enrolled accounts still sign in when it is removed', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    h.tf.config.setupCode = '';               /* founder removed the setting after everyone enrolled */
    const c = h.client();
    assert.equal((await c.post('/api/login', { email: STAFF, password: 'right-password' })).json.twoFactor, 'verify');
    assert.equal((await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) })).status, 200);
  } finally { await h.close(); }
});

test('first-enrolment takeover: the password alone cannot enrol; the right setup code can', async () => {
  const h = await build();
  try {
    const attacker = h.client();
    assert.equal((await attacker.post('/api/login', { email: STAFF, password: 'right-password' })).json.twoFactor, 'enrol');
    for (const bad of [undefined, '', 'wrong-setup-code-0123', SETUP.slice(0, -1)]) {   /* four tries; the fifth ends the pending sign-in */
      const r = await attacker.post('/api/2fa/enrol/start', bad === undefined ? {} : { setupCode: bad });
      assert.equal(r.status, 401, String(bad));
      assert.equal(r.json.key, undefined, 'no key is shown');
    }
    /* skipping start and guessing a code is refused as well */
    assert.equal((await attacker.post('/api/2fa/enrol/confirm', { code: '123456' })).status, 409);
    assert.equal(await h.store.getTf(STAFF), null);
    assert.equal(h.sessions.size, 0);
    /* the owner, who was given the code, can still enrol */
    const owner = await enrolled(h, STAFF);
    assert.ok(await h.store.getTf(STAFF));
    assert.equal((await owner.c.get('/api/secret')).status, 200);
    assert.ok(h.store._audit.some((a) => a.action === '2fa_setup_code_wrong'));
    assert.ok(!h.logs.join('\n').includes(SETUP), 'the setup code is never logged');
  } finally { await h.close(); }
});

test('setup code: five wrong tries end the pending sign-in', async () => {
  const h = await build();
  try {
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    let last;
    for (let i = 0; i < 5; i++) last = await c.post('/api/2fa/enrol/start', { setupCode: 'nope-nope-nope-' + i });
    assert.equal(last.status, 429);
    const after = await c.post('/api/2fa/enrol/start', { setupCode: SETUP });
    assert.equal(after.status, 401, 'even the right code needs the password again');
    assert.equal(after.json.twoFactor, 'expired');
  } finally { await h.close(); }
});

test('key self-check: a missing key says so plainly and nobody gets in', async () => {
  const h = await build({ key: '' });
  try {
    const r = await h.client().post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal(r.status, 503);
    assert.match(r.json.error, /not configured on this server yet, so sign-in is paused/);
    assert.ok(h.logs.some((m) => /TOTP_ENC_KEY is not set/.test(m)));
    assert.equal((await h.tf.keyReady()).ok, false);
  } finally { await h.close(); }
});

test('key self-check: a replaced key is caught at once, with a clear non-secret message', async () => {
  const store = tfLib.createMemoryStore();
  const a = await build({ store });
  let first;
  try {
    assert.equal((await a.tf.keyReady()).ok, true, 'first start stores the canary');
    first = await enrolled(a);
  } finally { await a.close(); }
  /* same database, different key (a mistyped or regenerated setting) */
  const otherKey = crypto.randomBytes(32).toString('hex');
  const b = await build({ store, key: otherKey });
  try {
    const st = await b.tf.keyReady();
    assert.equal(st.ok, false);
    assert.ok(b.logs.some((m) => /does not match the key used before/.test(m) && /--all-and-rekey/.test(m)));
    const r = await b.client().post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal(r.status, 503);
    assert.match(r.json.error, /does not match the one used before/);
    assert.equal(r.raw.length, 0);
    const all = b.logs.join('\n') + JSON.stringify(r.json);
    assert.ok(!all.includes(otherKey) && !all.includes(KEY_HEX));
  } finally { await b.close(); }
  /* the right key again works */
  const c = await build({ store });
  try {
    assert.equal((await c.tf.keyReady()).ok, true);
    assert.equal((await c.client().post('/api/login', { email: STAFF, password: 'right-password' })).json.twoFactor, 'verify');
    assert.ok(first);
  } finally { await c.close(); }
});

test('NODE_ENV=production or RENDER=true ignores TWO_FACTOR_ENFORCE=off', () => {
  assert.equal(tfLib.readConfig({ TWO_FACTOR_ENFORCE: 'off' }).enforce, false);
  for (const env of [{ NODE_ENV: 'production' }, { RENDER: 'true' }, { NODE_ENV: ' Production ' }]) {
    const c = tfLib.readConfig(Object.assign({ TWO_FACTOR_ENFORCE: 'off' }, env));
    assert.equal(c.enforce, true, JSON.stringify(env));
    assert.equal(c.offIgnored, true);
  }
  assert.equal(tfLib.readConfig({ NODE_ENV: 'production' }).offIgnored, false);
});

test('per-address limits: logins and 2FA calls are capped per address', async () => {
  const { rateLimiter } = require('../server/booking-routes.js');
  const lim = tfLib.createIpLimits(rateLimiter, (req) => String(req.headers['x-test-ip'] || 'a'));
  const app = express();
  app.use(express.json());
  app.use('/api/login', lim.login);
  app.use('/api/2fa', lim.twoFactor);
  app.post('/api/login', (q, r) => r.json({ ok: true }));
  app.post('/api/2fa/verify', (q, r) => r.json({ ok: true }));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const hit = (p, ip) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-ip': ip }, body: '{}' });
  try {
    for (let i = 0; i < tfLib.LOGIN_LIMIT.max; i++) assert.equal((await hit('/api/login', 'a')).status, 200);
    const over = await hit('/api/login', 'a');
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    assert.equal((await over.json()).twoFactor, 'rate-limited');
    assert.equal((await hit('/api/login', 'b')).status, 200, 'another address is unaffected');
    assert.equal((await hit('/api/2fa/verify', 'a')).status, 200, 'separate bucket for 2FA');
    for (let i = 1; i < tfLib.TWOFA_LIMIT.max; i++) await hit('/api/2fa/verify', 'a');
    assert.equal((await hit('/api/2fa/verify', 'a')).status, 429);
  } finally { await new Promise((r) => server.close(r)); }
});

test('burst: twenty parallel wrong guesses verify at most five, then lock; the right code is then refused', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => c.post('/api/2fa/verify', { code: String(100000 + i) })));
    const by = (n) => rs.filter((r) => r.status === n).length;
    assert.equal(by(401), 4, 'only the first four are told "wrong"');
    assert.equal(by(429), 16);
    assert.equal((await c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) })).status, 429);
  } finally { await h.close(); }
});

test('burst: a correct code arriving after the guess budget is spent is not verified', async () => {
  const h = await build();
  try {
    const first = await enrolled(h);
    const c = h.client();
    await c.post('/api/login', { email: STAFF, password: 'right-password' });
    const guesses = Array.from({ length: 5 }, (_, i) => c.post('/api/2fa/verify', { code: String(200000 + i) }));
    const right = c.post('/api/2fa/verify', { code: codeNow(first.secret, h.clock, 1) });
    const [late] = await Promise.all([right, ...guesses]);
    assert.equal(late.status, 429);
    assert.equal((await c.get('/api/secret')).status, 401);
  } finally { await h.close(); }
});

test('offline rekey clears every account, every session and the stored key check', async () => {
  const { rekeyAll } = require('../tools/reset-2fa.cjs');
  const calls = [];
  const db = { collection: (n) => ({
    updateMany: async (f, u) => { calls.push([n, 'updateMany', JSON.stringify(u)]); return { modifiedCount: 3 }; },
    deleteMany: async () => { calls.push([n, 'deleteMany']); return { deletedCount: 7 }; },
    deleteOne: async (f) => { calls.push([n, 'deleteOne', f._id]); return {}; },
    insertOne: async (d) => { calls.push([n, 'insertOne', d.action]); }
  }) };
  assert.deepEqual(await rekeyAll(db, 1), { accounts: 3, sessions: 7 });
  assert.ok(calls.some((c) => c[0] === 'two_factor_meta' && c[2] === 'key-check'));
  assert.ok(calls.some((c) => c[0] === 'audit_log' && c[2] === '2fa_reset_all_rekey'));
});

test('setup code: wrong guesses are counted per address across fresh sign-ins, then locked', async () => {
  const h = await build();
  try {
    let wrong = 0;
    /* each fresh sign-in gets four wrong tries (its own limit is five), ten in all */
    while (wrong < tfLib.SETUP_IP_MAX) {
      const c = h.client('1.1.1.1');
      await c.post('/api/login', { email: STAFF, password: 'right-password' });
      for (let i = 0; i < 4 && wrong < tfLib.SETUP_IP_MAX; i++, wrong++) {
        assert.equal((await c.post('/api/2fa/enrol/start', { setupCode: 'guess-guess-guess-' + wrong })).status, 401);
      }
    }
    /* the budget for that address is spent: even the right code is refused */
    const c2 = h.client('1.1.1.1');
    await c2.post('/api/login', { email: STAFF, password: 'right-password' });
    const locked = await c2.post('/api/2fa/enrol/start', { setupCode: SETUP });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.key, undefined);
    /* a different address is unaffected */
    const other = h.client('2.2.2.2');
    await other.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await other.post('/api/2fa/enrol/start', { setupCode: SETUP })).status, 200);
    /* and the lock ends */
    h.clock.t += tfLib.SETUP_IP_LOCK_MS + 1000;
    const c3 = h.client('1.1.1.1');
    await c3.post('/api/login', { email: STAFF, password: 'right-password' });
    assert.equal((await c3.post('/api/2fa/enrol/start', { setupCode: SETUP })).status, 200);
  } finally { await h.close(); }
});
