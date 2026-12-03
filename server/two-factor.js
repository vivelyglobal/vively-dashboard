/* ===================================================================
   Two-step sign-in: the password proves one thing, an authenticator
   app (or a recovery code) proves another, and only both together
   produce a session.

   The shape that matters:

     step 1  POST /api/login       correct password for a staff account
                                   -> a PENDING record and a short cookie
                                      (vively_2fa). It is stored in its
                                      own collection and read by none of
                                      the session code, so holding it
                                      grants nothing.
     step 2  POST /api/2fa/verify          (already enrolled)
             POST /api/2fa/enrol/start     (not yet enrolled: get a key)
             POST /api/2fa/enrol/confirm   (prove the app has the key)
                                   -> only now is a session created, with
                                      a NEW id; any session cookie the
                                      browser arrived with is destroyed.

   Everything that touches storage goes through a small store object so
   the same logic runs against MongoDB, against memory (tests, and the
   no-database development mode), or against a fake.
   =================================================================== */

const crypto = require("crypto");
const totp = require("./totp.js");

/* ASSUMED numbers, constants so they are easy to change. */
const PENDING_MS = 5 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const PENDING_COOKIE = "vively_2fa";
const ISSUER = "Vively";
const SETUP_CODE_MIN = 16;       /* a shorter TOTP_SETUP_CODE is treated as unset */
/* Wrong setup codes are also counted per ADDRESS, across fresh sign-ins, so
   logging in again for a new pending record does not reset the guess budget.
   In memory (per instance, forgotten on restart). ASSUMED numbers. */
const SETUP_IP_MAX = 10;
const SETUP_IP_LOCK_MS = 15 * 60 * 1000;
/* Per-address limits (fixed windows, ASSUMED numbers). They exist so the
   per-account lockout cannot be used to lock people out from one machine
   at will, and to bound password guessing. A shared office address shares
   one bucket, which is why they are generous. */
const LOGIN_LIMIT = { windowMs: 15 * 60 * 1000, max: 30 };
const TWOFA_LIMIT = { windowMs: 15 * 60 * 1000, max: 40 };

/* ---- configuration -------------------------------------------------- */

/* Enforced unless TWO_FACTOR_ENFORCE is exactly "off". The off switch
   exists for the test harnesses and for a staged rollout; the server
   says so loudly at startup when it is used. A missing or malformed
   TOTP_ENC_KEY while enforcement is on is NOT a way in: staff sign-in
   is refused (see handleLogin). */
function readConfig(env) {
  const e = env || process.env;
  const val = (k) => String(e[k] || "").trim();
  /* Render sets RENDER=true on every service as well as NODE_ENV in most
     setups; either one means this is the live site. */
  const production = val("NODE_ENV").toLowerCase() === "production" || val("RENDER").toLowerCase() === "true";
  const wantsOff = val("TWO_FACTOR_ENFORCE").toLowerCase() === "off";
  const setup = val("TOTP_SETUP_CODE");
  return {
    production,
    /* "off" is honoured only outside production */
    enforce: !(wantsOff && !production),
    offIgnored: wantsOff && production,
    setupCode: setup.length >= SETUP_CODE_MIN ? setup : "",
    setupCodePresent: !!setup,
    key: totp.loadKey(e.TOTP_ENC_KEY),
    keyPresent: !!val("TOTP_ENC_KEY"),
    admins: val("ADMIN_EMAILS").split(/[,\s;]+/).map((s) => s.trim().replace(/^["']+|["']+$/g, "").toLowerCase()).filter((s) => s.includes("@"))
  };
}

/* ---- stores ---------------------------------------------------------- */

function newTf(secretEnc, step, recoveryHashes, now) {
  return {
    secretEnc,
    enrolledAt: new Date(now),
    lastStep: step,
    failCount: 0,
    lockedUntil: 0,
    recovery: recoveryHashes.map((h) => ({ h, used: false }))
  };
}

/* Memory store: tests, and the no-database mode. State vanishes on
   restart, which in that mode means "enrol again" and nothing worse. */
function createMemoryStore() {
  const tf = new Map();
  const pending = new Map();
  const audit = [];
  let keyCheck = null;
  return {
    kind: "memory",
    _audit: audit,
    async getTf(email) { const t = tf.get(email); return t ? JSON.parse(JSON.stringify(t)) : null; },
    async enrol(email, rec) {
      if (tf.has(email)) return false;
      tf.set(email, JSON.parse(JSON.stringify(rec)));
      return true;
    },
    async acceptStep(email, step) {
      const t = tf.get(email);
      if (!t || !(t.lastStep < step)) return false;
      t.lastStep = step;
      return true;
    },
    async consumeRecovery(email, h) {
      const t = tf.get(email);
      if (!t) return false;
      const r = t.recovery.find((x) => x.h === h && !x.used);
      if (!r) return false;
      r.used = true;
      return true;
    },
    /* Counted BEFORE the code is checked, atomically, so parallel guesses
       each take a number and only the first MAX_FAILS are ever verified. */
    async beginAttempt(email) {
      const t = tf.get(email);
      if (!t) return { count: 0, lockedUntil: 0 };
      t.failCount = (t.failCount || 0) + 1;
      return { count: t.failCount, lockedUntil: t.lockedUntil || 0 };
    },
    async lock(email, until) {
      const t = tf.get(email);
      if (t) { t.failCount = 0; t.lockedUntil = until; }
    },
    async getKeyCheck() { return keyCheck; },
    async setKeyCheck(blob) { if (keyCheck) return false; keyCheck = blob; return true; },
    async clearFailures(email) {
      const t = tf.get(email);
      if (t) { t.failCount = 0; t.lockedUntil = 0; }
    },
    async clearTf(email) { return tf.delete(email); },
    async createPending(rec) { pending.set(rec._id, rec); },
    async getPending(id) { return pending.get(id) || null; },
    async setPendingSecret(id, secretEnc) {
      const p = pending.get(id); if (p) { p.enrolSecretEnc = secretEnc; p.attempts = 0; }
    },
    async bumpPending(id) {
      const p = pending.get(id); if (!p) return 0;
      p.attempts = (p.attempts || 0) + 1; return p.attempts;
    },
    async deletePending(id) { pending.delete(id); },
    async audit(entry) { audit.push(entry); }
  };
}

/* MongoDB store. 2FA state is the `twoFactor` field of the user's own
   document in `users`; pending sign-ins and the audit trail get their
   own collections. Every "only once" rule is a conditional update, so
   two simultaneous requests cannot both win. */
function createMongoStore(db) {
  const users = db.collection("users");
  const pend = db.collection("login_pending");
  const aud = db.collection("audit_log");
  const meta = db.collection("two_factor_meta");
  let ready = false;
  function ensure() {
    if (ready) return;
    ready = true;
    pend.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => console.error("login_pending TTL index:", e.message));
  }
  return {
    kind: "mongo",
    async getTf(email) {
      const u = await users.findOne({ email }, { projection: { twoFactor: 1 } });
      return (u && u.twoFactor) || null;
    },
    async enrol(email, rec) {
      const r = await users.updateOne({ email, twoFactor: { $exists: false } }, { $set: { twoFactor: rec } });
      return r.modifiedCount === 1;
    },
    async acceptStep(email, step) {
      const r = await users.updateOne({ email, "twoFactor.lastStep": { $lt: step } }, { $set: { "twoFactor.lastStep": step } });
      return r.modifiedCount === 1;
    },
    async consumeRecovery(email, h) {
      const r = await users.updateOne(
        { email, "twoFactor.recovery": { $elemMatch: { h, used: false } } },
        { $set: { "twoFactor.recovery.$.used": true, "twoFactor.recovery.$.usedAt": new Date() } });
      return r.modifiedCount === 1;
    },
    async beginAttempt(email) {
      const r = await users.findOneAndUpdate({ email, twoFactor: { $exists: true } },
        { $inc: { "twoFactor.failCount": 1 } }, { returnDocument: "after", projection: { twoFactor: 1 } });
      const doc = r && (r.value !== undefined ? r.value : r);
      const t = doc && doc.twoFactor;
      return { count: t ? t.failCount : 0, lockedUntil: t ? (t.lockedUntil || 0) : 0 };
    },
    async lock(email, until) {
      await users.updateOne({ email, twoFactor: { $exists: true } }, { $set: { "twoFactor.failCount": 0, "twoFactor.lockedUntil": until } });
    },
    async getKeyCheck() {
      const d = await meta.findOne({ _id: "key-check" });
      return d ? d.blob : null;
    },
    async setKeyCheck(blob) {
      try { await meta.insertOne({ _id: "key-check", blob, at: new Date() }); return true; }
      catch (e) { if (e && e.code === 11000) return false; throw e; }
    },
    async clearFailures(email) {
      await users.updateOne({ email, twoFactor: { $exists: true } }, { $set: { "twoFactor.failCount": 0, "twoFactor.lockedUntil": 0 } });
    },
    async clearTf(email) {
      const r = await users.updateOne({ email, twoFactor: { $exists: true } }, { $unset: { twoFactor: "" } });
      return r.modifiedCount === 1;
    },
    async createPending(rec) { ensure(); await pend.insertOne(rec); },
    async getPending(id) { return pend.findOne({ _id: id }); },
    async setPendingSecret(id, secretEnc) {
      await pend.updateOne({ _id: id }, { $set: { enrolSecretEnc: secretEnc, attempts: 0 } });
    },
    async bumpPending(id) {
      const r = await pend.findOneAndUpdate({ _id: id }, { $inc: { attempts: 1 } }, { returnDocument: "after" });
      const doc = r && (r.value !== undefined ? r.value : r);
      return doc ? doc.attempts : 0;
    },
    async deletePending(id) { await pend.deleteOne({ _id: id }); },
    async audit(entry) { await aud.insertOne(entry); }
  };
}

/* ---- the service ------------------------------------------------------ */

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest();
/* both sides are hashed first so the comparison is constant-time whatever
   the lengths are */
function secretEquals(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

const MSG_PAUSED = "Two-step sign-in is not configured on this server yet, so sign-in is paused. Ask whoever runs the server.";
const MSG_MISMATCH = "The two-step sign-in key on this server does not match the one used before, so sign-in is paused. Ask whoever runs the server.";
const MSG_SETUP_CLOSED = "Two-step sign-in setup is not open yet. Ask whoever runs the server for the setup code.";

/* Per-address limits as Express middleware. rateLimiter and clientIp are
   passed in (server.js already has both) so this file stays free of them. */
function createIpLimits(rateLimiter, clientIp) {
  const make = (limit, what) => {
    const check = rateLimiter({ windowMs: limit.windowMs, max: limit.max });
    return (req, res, next) => {
      if (check(what + "|" + clientIp(req))) return next();
      res.set("Retry-After", String(Math.round(limit.windowMs / 1000)));
      return res.status(429).json({ error: "Too many attempts from this network. Wait a few minutes and try again.", twoFactor: "rate-limited" });
    };
  };
  return { login: make(LOGIN_LIMIT, "login"), twoFactor: make(TWOFA_LIMIT, "2fa") };
}

/* deps:
     store, config (readConfig result), authLib (server/auth.js),
     isStaff(email), createSession(user) -> session, destroySession(sid),
     destroySessionsFor(email), loadSession(req), now() -> ms, clientIp(req) */
function createTwoFactor(deps) {
  const { store, config, authLib } = deps;
  const now = deps.now || (() => Date.now());
  const log = deps.log || ((m) => console.error(m));

  const clientIp = deps.clientIp || ((req) => (req.socket && req.socket.remoteAddress) || "unknown");
  const setupFails = new Map();     /* address -> { n, until } */
  const setupLocked = (ip) => { const f = setupFails.get(ip); return !!(f && f.until > now()); };
  function setupMiss(ip) {
    const f = setupFails.get(ip) || { n: 0, until: 0 };
    if (f.until && f.until <= now()) { f.n = 0; f.until = 0; }
    f.n += 1;
    if (f.n >= SETUP_IP_MAX) { f.until = now() + SETUP_IP_LOCK_MS; f.n = 0; }
    if (setupFails.size > 5000) setupFails.delete(setupFails.keys().next().value);
    setupFails.set(ip, f);
    return f.until > now();
  }

  const keyOk = () => !!config.key;
  const required = () => !!config.enforce;
  const setupOpen = () => !!config.setupCode;

  /* Is the key usable, and is it the SAME key as before? Decided once per
     process. A canary is encrypted with the key and stored the first time;
     every later start must be able to open it. A wrong or swapped key is
     then reported at startup, in plain words and without any value, rather
     than discovered by a locked-out colleague. Storage errors are not
     cached (the next request tries again). */
  let keyState = null;
  async function keyReady() {
    if (keyState) return keyState;
    let state;
    if (!config.key) {
      state = { ok: false, error: MSG_PAUSED };
      log("Two-step sign-in: TOTP_ENC_KEY is " + (config.keyPresent ? "not a valid 32-byte key" : "not set") + "; staff sign-in is paused until it is fixed.");
    } else {
      let selfOk = false;
      try {
        const probe = crypto.randomBytes(16);
        selfOk = totp.decryptSecret(config.key, totp.encryptSecret(config.key, probe, "self-check"), "self-check").equals(probe);
      } catch (e) { selfOk = false; }
      if (!selfOk) {
        state = { ok: false, error: MSG_PAUSED };
        log("Two-step sign-in: the key failed an encrypt/decrypt self-check; staff sign-in is paused.");
      } else {
        let blob = await store.getKeyCheck();
        if (!blob) {
          const fresh = totp.encryptSecret(config.key, crypto.randomBytes(16), "key-check");
          blob = (await store.setKeyCheck(fresh)) ? fresh : await store.getKeyCheck();
        }
        let same = false;
        try { totp.decryptSecret(config.key, blob, "key-check"); same = true; } catch (e) { same = false; }
        if (same) state = { ok: true };
        else {
          state = { ok: false, error: MSG_MISMATCH };
          log("Two-step sign-in: TOTP_ENC_KEY does not match the key used before. Restore the previous key, or roll back the deploy, or run the offline reset with --all-and-rekey (see docs/TWO-STEP-SIGN-IN.md). Staff sign-in is paused.");
        }
      }
    }
    keyState = state;
    return state;
  }
  const paused = (res, st) => res.status(503).json({ error: st.error, twoFactor: "unavailable" });

  function cookie(value, req, maxAgeSec) {
    const bits = [PENDING_COOKIE + "=" + encodeURIComponent(value), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + maxAgeSec];
    if (authLib.isSecureRequest(req)) bits.push("Secure");
    return bits.join("; ");
  }

  function setCookies(res, list) {
    const prev = res.getHeader("Set-Cookie");
    const all = (Array.isArray(prev) ? prev : prev ? [prev] : []).concat(list);
    res.setHeader("Set-Cookie", all);
  }

  async function pendingFrom(req) {
    const id = authLib.parseCookies(req.headers.cookie)[PENDING_COOKIE];
    if (!id || !/^[0-9a-f]{64}$/.test(id)) return null;
    const p = await store.getPending(id);
    if (!p || !p.expiresAt || new Date(p.expiresAt).getTime() <= now()) return null;
    return p;
  }

  const expired = (res, req) => {
    setCookies(res, [cookie("", req, 0)]);
    return res.status(401).json({ error: "That sign-in has timed out. Enter your password again.", twoFactor: "expired" });
  };

  /* Called by /api/login after the password was right and the account
     is staff. Sends the response itself. */
  async function handleLogin(user, req, res) {
    const st = await keyReady();
    if (!st.ok) return paused(res, st);          /* fail closed, with the reason */
    const email = String(user.email || "").toLowerCase();
    const tf = await store.getTf(email);
    if (!tf && !setupOpen()) {
      /* someone needs to enrol but no setup code is configured: refuse
         before any pending state exists */
      log("Two-step sign-in: an account needs setup but TOTP_SETUP_CODE is " + (config.setupCodePresent ? "shorter than " + SETUP_CODE_MIN + " characters" : "not set") + ".");
      return res.status(503).json({ error: MSG_SETUP_CLOSED, twoFactor: "setup-closed" });
    }
    const id = crypto.randomBytes(32).toString("hex");
    const at = now();
    await store.createPending({
      _id: id, userId: user.id || null, email, name: user.name || "",
      createdAt: new Date(at), expiresAt: new Date(at + PENDING_MS), attempts: 0
    });
    setCookies(res, [cookie(id, req, Math.round(PENDING_MS / 1000))]);
    return res.json({ ok: true, twoFactor: tf ? "verify" : "enrol" });
  }

  async function finish(p, req, res, extra) {
    if (!deps.isStaff(p.email)) {
      await store.deletePending(p._id);
      return res.status(403).json({ error: "This account does not have access to the workspace.", auth: "forbidden" });
    }
    /* fixation: whatever session cookie arrived is ended, and the new
       one is a fresh id that did not exist before this moment */
    const old = authLib.parseCookies(req.headers.cookie)[authLib.SESSION_COOKIE];
    if (old) { try { await deps.destroySession(old); } catch (e) { /* best effort */ } }
    const session = await deps.createSession({ id: p.userId, email: p.email, name: p.name });
    await store.deletePending(p._id);
    const secure = authLib.isSecureRequest(req);
    setCookies(res, [authLib.sessionCookie(session._id, { secure }), cookie("", req, 0)]);
    return res.json(Object.assign({
      ok: true, staff: true,
      user: { id: p.userId, name: p.name, email: p.email }
    }, extra || {}));
  }

  const bad = (res, msg) => res.status(401).json({ error: msg || "That code is not right.", twoFactor: "wrong" });

  const lockedBody = (tf) => {
    const mins = Math.max(1, Math.ceil((tf.lockedUntil - now()) / 60000));
    return { error: "Too many wrong codes. Try again in about " + mins + " minute(s).", twoFactor: "locked" };
  };

  /* Checks a code (or, unless totpOnly, a recovery code) for an enrolled
     account. Returns { ok:true, extra } or { ok:false, status, body }.
     The attempt is COUNTED FIRST, atomically, and only then checked, so a
     burst of parallel guesses cannot slip past the lock: of any number of
     simultaneous guesses only the first MAX_FAILS are ever verified. */
  async function checkFactor(email, input, opts) {
    const tf = await store.getTf(email);
    if (!tf) return { ok: false, status: 409, body: { error: "Two-step sign-in has been reset for this account. Sign in again to set it up.", twoFactor: "expired" } };
    if (tf.lockedUntil && tf.lockedUntil > now()) return { ok: false, status: 429, body: lockedBody(tf) };

    const a = await store.beginAttempt(email, now());
    if (a.lockedUntil > now()) return { ok: false, status: 429, body: lockedBody({ lockedUntil: a.lockedUntil }) };
    const lockNow = async () => {
      await store.lock(email, now() + LOCK_MS);
      await store.audit({ at: new Date(now()), action: "2fa_locked", target: email });
      log("Two-step sign-in: an account was locked after repeated wrong codes.");
      return { ok: false, status: 429, body: { error: "Too many wrong codes. This account is locked for " + Math.round(LOCK_MS / 60000) + " minutes.", twoFactor: "locked" } };
    };
    if (a.count > MAX_FAILS) return lockNow();

    let extra = null;
    if (totp.looksLikeRecovery(input)) {
      if (!(opts && opts.totpOnly)) {
        let ok = false;
        try { ok = await store.consumeRecovery(email, totp.hashRecovery(config.key, input)); } catch (e) { log("Two-step sign-in: recovery check failed."); }
        if (ok) {
          const after = await store.getTf(email);
          extra = { usedRecovery: true, recoveryLeft: after ? after.recovery.filter((r) => !r.used).length : 0 };
          await store.audit({ at: new Date(now()), action: "2fa_recovery_used", target: email });
        }
      }
    } else {
      let secret;
      try { secret = totp.decryptSecret(config.key, tf.secretEnc, email); } catch (e) {
        log("Two-step sign-in: stored secret could not be decrypted (wrong TOTP_ENC_KEY?).");
        return { ok: false, status: 500, body: { error: "Two-step sign-in could not be checked. Ask whoever runs the server.", twoFactor: "unavailable" } };
      }
      const v = totp.verifyTotp(secret, input, now(), tf.lastStep);
      /* acceptStep is the atomic part: of two requests carrying the same
         valid code at the same moment, exactly one is let through */
      if (v.ok && (await store.acceptStep(email, v.step))) extra = {};
    }

    if (!extra) {
      if (a.count >= MAX_FAILS) return lockNow();
      await store.audit({ at: new Date(now()), action: "2fa_failed", target: email });
      log("Two-step sign-in: a wrong code was entered.");
      return { ok: false, status: 401, body: { error: "That code is not right.", twoFactor: "wrong" } };
    }
    await store.clearFailures(email);
    return { ok: true, extra };
  }

  /* ---- already enrolled: a code or a recovery code ------------------ */
  async function verify(req, res) {
    const st = await keyReady();
    if (!st.ok) return paused(res, st);
    const p = await pendingFrom(req);
    if (!p) return expired(res, req);
    const r = await checkFactor(p.email, String((req.body && req.body.code) || ""));
    if (!r.ok) return res.status(r.status).json(r.body);
    return finish(p, req, res, r.extra);
  }

  /* ---- not enrolled yet: setup code, then a key shown once ----------- */
  async function enrolStart(req, res) {
    const st = await keyReady();
    if (!st.ok) return paused(res, st);
    const p = await pendingFrom(req);
    if (!p) return expired(res, req);
    if (await store.getTf(p.email)) return res.status(409).json({ error: "Two-step sign-in is already set up. Enter a code from your authenticator app.", twoFactor: "verify" });
    if (!setupOpen()) return res.status(503).json({ error: MSG_SETUP_CLOSED, twoFactor: "setup-closed" });

    /* The password alone is not enough to enrol: whoever could do that
       first would own the account's second step. The setup code lives only
       in the server's settings and is handed to each person directly. */
    const ip = clientIp(req);
    if (setupLocked(ip)) {
      /* refused even for the right code: the budget for this address is spent */
      return res.status(429).json({ error: "Too many wrong setup codes from this network. Try again in about " + Math.round(SETUP_IP_LOCK_MS / 60000) + " minutes.", twoFactor: "locked" });
    }
    const given = String((req.body && req.body.setupCode) || "");
    if (!given || !secretEquals(given, config.setupCode)) {
      setupMiss(ip);
      const tries = await store.bumpPending(p._id);
      await store.audit({ at: new Date(now()), action: "2fa_setup_code_wrong", target: p.email });
      log("Two-step sign-in: a wrong setup code was entered.");
      if (tries >= MAX_FAILS) {
        await store.deletePending(p._id);
        return res.status(429).json({ error: "Too many wrong setup codes. Enter your password again.", twoFactor: "expired" });
      }
      return res.status(401).json({ error: "That setup code is not right.", twoFactor: "wrong" });
    }
    const secret = totp.generateSecret();
    await store.setPendingSecret(p._id, totp.encryptSecret(config.key, secret, p.email));
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      ok: true,
      key: totp.groupKey(totp.base32Encode(secret)),
      otpauth: totp.otpauthUri({ secret, account: p.email, issuer: ISSUER })
    });
  }

  async function enrolConfirm(req, res) {
    const st = await keyReady();
    if (!st.ok) return paused(res, st);
    const p = await pendingFrom(req);
    if (!p) return expired(res, req);
    /* enrolSecretEnc exists only after enrolStart accepted the setup code */
    if (!p.enrolSecretEnc) return res.status(409).json({ error: "Start setup first.", twoFactor: "enrol" });
    if (await store.getTf(p.email)) return res.status(409).json({ error: "Two-step sign-in is already set up.", twoFactor: "verify" });

    const tries = await store.bumpPending(p._id);
    if (tries > MAX_FAILS) {
      await store.deletePending(p._id);
      await store.audit({ at: new Date(now()), action: "2fa_enrol_abandoned", target: p.email });
      return res.status(429).json({ error: "Too many wrong codes. Enter your password again.", twoFactor: "expired" });
    }
    let secret;
    try { secret = totp.decryptSecret(config.key, p.enrolSecretEnc, p.email); } catch (e) {
      return res.status(500).json({ error: "Setup could not be checked. Start again.", twoFactor: "unavailable" });
    }
    const v = totp.verifyTotp(secret, (req.body && req.body.code) || "", now(), 0);
    if (!v.ok) {
      await store.audit({ at: new Date(now()), action: "2fa_enrol_wrong_code", target: p.email });
      log("Two-step sign-in: a wrong code was entered during setup.");
      return bad(res, "That code is not right. Check the key was entered correctly and the phone clock is automatic.");
    }
    const codes = totp.generateRecoveryCodes(totp.RECOVERY_COUNT);
    const rec = newTf(totp.encryptSecret(config.key, secret, p.email), v.step, codes.map((c) => totp.hashRecovery(config.key, c)), now());
    if (!(await store.enrol(p.email, rec))) {
      return res.status(409).json({ error: "Two-step sign-in is already set up.", twoFactor: "verify" });
    }
    await store.audit({ at: new Date(now()), action: "2fa_enrolled", target: p.email });
    res.setHeader("Cache-Control", "no-store");
    /* the recovery codes leave the server exactly once, here */
    return finish(p, req, res, { recoveryCodes: codes });
  }

  /* ---- another admin clears someone's setup --------------------------- */
  async function adminReset(req, res) {
    const st = await keyReady();
    if (!st.ok) return paused(res, st);
    const session = await deps.loadSession(req);
    if (!session) return res.status(401).json({ error: "Sign in to continue.", auth: "required" });
    const me = String(session.email || "").toLowerCase();
    if (!deps.isStaff(me) || !config.admins.includes(me)) {
      return res.status(403).json({ error: "Only an administrator can reset two-step sign-in.", auth: "forbidden" });
    }
    const target = String((req.body && req.body.email) || "").trim().toLowerCase();
    if (!target || !target.includes("@")) return res.status(400).json({ error: "Which account?" });
    if (target === me) {
      return res.status(400).json({ error: "You cannot reset your own two-step sign-in here. Ask another administrator, or use the offline command on the server." });
    }
    /* A stolen admin session alone must not be able to clear anyone: the
       request also needs the admin's current authenticator code (a
       recovery code is not accepted here). It counts toward their lockout. */
    const r = await checkFactor(me, String((req.body && req.body.code) || ""), { totpOnly: true });
    if (!r.ok) return res.status(r.status === 409 ? 401 : r.status).json(r.body);
    const cleared = await store.clearTf(target);
    if (cleared) await deps.destroySessionsFor(target);
    await store.audit({ at: new Date(now()), action: "2fa_reset", actor: me, target, cleared });
    log("Two-step sign-in reset by an administrator.");
    return res.json({ ok: true, cleared });
  }

  const guard = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      console.error("two-factor route failed:", e.message);
      if (!res.headersSent) res.status(502).json({ error: "Could not complete that. Try again." });
    }
  };

  function registerRoutes(app) {
    app.post("/api/2fa/verify", guard(verify));
    app.post("/api/2fa/enrol/start", guard(enrolStart));
    app.post("/api/2fa/enrol/confirm", guard(enrolConfirm));
    app.post("/api/admin/2fa/reset", guard(adminReset));
  }

  return { required, keyOk, keyReady, handleLogin, registerRoutes, config };
}

module.exports = {
  PENDING_MS, MAX_FAILS, LOCK_MS, PENDING_COOKIE, SETUP_CODE_MIN, SETUP_IP_MAX, SETUP_IP_LOCK_MS, LOGIN_LIMIT, TWOFA_LIMIT,
  readConfig, createMemoryStore, createMongoStore, createTwoFactor, createIpLimits
};
