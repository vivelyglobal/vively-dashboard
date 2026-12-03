/* Exercises the REAL MongoDB store in server/two-factor.js against a SCRATCH
   database. Reads the connection string only from TWO_FACTOR_SCRATCH_URI.
   Prints pass/fail lines and counts only: never the URI, codes or keys.
   Usage (PowerShell): $env:TWO_FACTOR_SCRATCH_URI = "..." ; node tools/two-factor-mongo-check.mjs */
import { createRequire } from "module";
import crypto from "crypto";
const require = createRequire(import.meta.url);
const { MongoClient } = require("mongodb");
const totp = require("../server/totp.js");
const tf = require("../server/two-factor.js");
const reset = require("./reset-2fa.cjs");

const uri = process.env.TWO_FACTOR_SCRATCH_URI || "";
if (process.argv.length > 2) { console.error("Refusing: no command-line arguments are accepted."); process.exit(2); }
if (!uri) { console.error("Refusing: TWO_FACTOR_SCRATCH_URI is not set."); process.exit(2); }
let dbName = "", host = "";
try { const u = new URL(uri); dbName = decodeURIComponent(u.pathname.replace(/^\//, "")); host = u.hostname.toLowerCase(); } catch (e) { /* fall through */ }
if (!dbName || !host) { console.error("Refusing: the URI could not be read (use one host and a database name)."); process.exit(2); }
if (!/scratch/i.test(dbName)) { console.error("Refusing: database name in the URI must contain 'scratch'."); process.exit(2); }
if (process.env.MONGODB_URI) {
  const live = process.env.MONGODB_URI;
  let lh = "", ld = "";
  try { const l = new URL(live); lh = l.hostname.toLowerCase(); ld = decodeURIComponent(l.pathname.replace(/^\//, "")); } catch (e) { /* unreadable live URI: refuse below */ }
  if (uri === live || !lh || host === lh || (ld && dbName.toLowerCase() === ld.toLowerCase())) {
    console.error("Refusing: scratch URI matches MONGODB_URI (same string, host or database name)."); process.exit(2);
  }
}
/* Last gate: a human types the database name. Only the name is printed, never the host or URI. */
async function confirmDb() {
  const rl = (await import("readline")).createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question("This run will create and then drop collections in database '" + dbName + "'. Type that exact database name to continue: ", res));
  rl.close();
  if (String(ans).trim() !== dbName) { console.error("Refusing: confirmation did not match."); process.exit(2); }
}

const prefix = "tfchk_" + Date.now().toString(36) + "_" + crypto.randomBytes(3).toString("hex") + "_";
const touched = new Set();
let passed = 0, failed = 0;
function check(name, cond) { if (cond) { passed++; console.log("PASS " + name); } else { failed++; console.log("FAIL " + name); } }
async function attempt(name, fn) {
  try { await fn(); } catch (e) { failed++; console.log("FAIL " + name + " (threw " + (e && e.name || "Error") + ")"); }
}

const key = crypto.randomBytes(32);
const otherKey = crypto.randomBytes(32);
const A = "alice.check@example.test", B = "bob.check@example.test", C = "carol.check@example.test";
const MAX = tf.MAX_FAILS;

async function main() {
  await confirmDb();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const real = client.db(dbName);
  /* every collection the code touches gets the unique prefix */
  const db = { collection: (n) => { touched.add(prefix + n); return real.collection(prefix + n); } };
  try {
    const users = db.collection("users");
    await users.insertMany([A, B, C].map((email) => ({ email, name: "Fake " + email.split(".")[0] })));
    const store = tf.createMongoStore(db);
    const log = () => {};

    /* enrol + verify */
    const secret = totp.generateSecret();
    const codes = totp.generateRecoveryCodes(totp.RECOVERY_COUNT);
    const step0 = totp.stepOf(Date.now());
    const rec = {
      secretEnc: totp.encryptSecret(key, secret, A), enrolledAt: new Date(), lastStep: step0 - 1, failCount: 0, lockedUntil: 0,
      recovery: codes.map((c) => ({ h: totp.hashRecovery(key, c), used: false }))
    };
    await attempt("enrol", async () => {
      check("enrol first time succeeds", (await store.enrol(A, rec)) === true);
      check("enrol second time refused", (await store.enrol(A, rec)) === false);
      check("enrol unknown account refused", (await store.enrol("nobody.check@example.test", rec)) === false);
      const got = await store.getTf(A);
      check("getTf returns the record", !!got && got.recovery.length === codes.length);
      check("getTf null when not enrolled", (await store.getTf(B)) === null);
      const dec = totp.decryptSecret(key, got.secretEnc, A);
      check("stored secret decrypts with the key", dec.equals(secret));
      const v = totp.verifyTotp(dec, totp.totpAt(dec, Date.now()), Date.now(), got.lastStep);
      check("current code verifies", v.ok === true);
      check("acceptStep takes the step", (await store.acceptStep(A, v.step)) === true);
    });

    /* replay */
    await attempt("replay", async () => {
      const got = await store.getTf(A);
      const dec = totp.decryptSecret(key, got.secretEnc, A);
      const v = totp.verifyTotp(dec, totp.totpAt(dec, Date.now()), Date.now(), got.lastStep);
      check("same code rejected after use (replay)", v.ok === false && v.replay === true);
      check("acceptStep of an old step refused", (await store.acceptStep(A, got.lastStep)) === false);
      const next = got.lastStep + 1;
      const wins = (await Promise.all([1, 2, 3, 4, 5].map(() => store.acceptStep(A, next)))).filter(Boolean).length;
      check("5 parallel acceptStep: exactly one wins", wins === 1);
    });

    /* lock after MAX wrong codes (sequential, as one user would) */
    await attempt("lock", async () => {
      let last = null;
      for (let i = 0; i < MAX; i++) last = await store.beginAttempt(A);
      check("beginAttempt counts up to " + MAX, last.count === MAX);
      await store.lock(A, Date.now() + tf.LOCK_MS);
      const t = await store.getTf(A);
      check("lock sets lockedUntil in the future and resets the count", t.lockedUntil > Date.now() && t.failCount === 0);
      const again = await store.beginAttempt(A);
      check("beginAttempt reports the lock", again.lockedUntil > Date.now());
      await store.clearFailures(A);
      const t2 = await store.getTf(A);
      check("clearFailures clears count and lock", t2.failCount === 0 && t2.lockedUntil === 0);
      check("beginAttempt on unenrolled account returns zero", (await store.beginAttempt(B)).count === 0);
    });

    /* recovery code use-once, including in parallel */
    await attempt("recovery", async () => {
      const h0 = totp.hashRecovery(key, codes[0]);
      check("recovery code works once", (await store.consumeRecovery(A, h0)) === true);
      check("recovery code refused the second time", (await store.consumeRecovery(A, h0)) === false);
      const h1 = totp.hashRecovery(key, codes[1]);
      const wins = (await Promise.all([1, 2, 3, 4, 5, 6].map(() => store.consumeRecovery(A, h1)))).filter(Boolean).length;
      check("6 parallel uses of one recovery code: exactly one wins", wins === 1);
      check("unknown recovery hash refused", (await store.consumeRecovery(A, totp.hashRecovery(key, "ZZZZZ-ZZZZZ"))) === false);
      const t = await store.getTf(A);
      check("used recovery codes counted", t.recovery.filter((r) => r.used).length === 2);
    });

    /* concurrent wrong guesses cannot beat the lock */
    await attempt("concurrent", async () => {
      const recC = Object.assign({}, rec, { secretEnc: totp.encryptSecret(key, secret, C), recovery: [] });
      await store.enrol(C, recC);
      const N = 25;
      const results = await Promise.all(Array.from({ length: N }, () => store.beginAttempt(C)));
      const counts = results.map((r) => r.count).sort((x, y) => x - y);
      const unique = new Set(counts).size === N;
      const verifiable = results.filter((r) => r.count <= MAX).length;
      check("25 parallel guesses each take a distinct number", unique && counts[0] === 1 && counts[N - 1] === N);
      check("only " + MAX + " of 25 parallel guesses would ever be verified", verifiable === MAX);
    });

    /* key-check record and mismatch detection */
    await attempt("keycheck", async () => {
      check("no key-check at the start", (await store.getKeyCheck()) === null);
      const blobA = totp.encryptSecret(key, crypto.randomBytes(16), "key-check");
      check("setKeyCheck first write wins", (await store.setKeyCheck(blobA)) === true);
      const race = (await Promise.all([1, 2, 3, 4].map(() => store.setKeyCheck(totp.encryptSecret(key, crypto.randomBytes(16), "key-check"))))).filter(Boolean).length;
      check("setKeyCheck later writes refused (duplicate id)", race === 0);
      check("getKeyCheck returns the stored blob", (await store.getKeyCheck()) === blobA);
      const base = { enforce: true, setupCode: "", admins: [], keyPresent: true };
      const good = await tf.createTwoFactor({ store, config: Object.assign({ key }, base), authLib: {}, log }).keyReady();
      check("same key passes the key check", good.ok === true);
      const bad = await tf.createTwoFactor({ store, config: Object.assign({ key: otherKey }, base), authLib: {}, log }).keyReady();
      check("a different key is detected as a mismatch", bad.ok === false);
    });

    /* adminReset: the store/offline pieces it relies on */
    await attempt("adminReset", async () => {
      await db.collection("sessions").insertMany([{ email: A }, { email: A }, { email: B }]);
      check("clearTf on unenrolled account returns false", (await store.clearTf(B)) === false);
      const r = await reset.resetOne(db, A);
      check("resetOne clears the enrolled account", r.cleared === true);
      check("resetOne removed that account's sessions only", r.sessions === 2 && (await db.collection("sessions").countDocuments({})) === 1);
      check("account has no twoFactor afterwards", (await store.getTf(A)) === null);
      check("account can enrol again after reset", (await store.enrol(A, rec)) === true);
      check("audit entry written", (await db.collection("audit_log").countDocuments({ action: "2fa_reset", target: A })) === 1);
      await store.audit({ at: new Date(), action: "2fa_failed", target: A });
      check("store.audit inserts", (await db.collection("audit_log").countDocuments({ action: "2fa_failed" })) === 1);
    });

    /* rekeyAll */
    await attempt("rekeyAll", async () => {
      const enrolledBefore = await users.countDocuments({ twoFactor: { $exists: true } });
      const r = await reset.rekeyAll(db);
      check("rekeyAll reports the enrolled accounts it cleared", r.accounts === enrolledBefore && enrolledBefore >= 2);
      check("rekeyAll leaves no twoFactor fields", (await users.countDocuments({ twoFactor: { $exists: true } })) === 0);
      check("rekeyAll removed all sessions", (await db.collection("sessions").countDocuments({})) === 0);
      check("rekeyAll removed the key-check", (await store.getKeyCheck()) === null);
      check("rekeyAll wrote its audit entry", (await db.collection("audit_log").countDocuments({ action: "2fa_reset_all_rekey" })) === 1);
      const fresh = await tf.createTwoFactor({ store, config: { key: otherKey, enforce: true, setupCode: "", admins: [], keyPresent: true }, authLib: {}, log }).keyReady();
      check("after rekeyAll the new key is accepted", fresh.ok === true);
    });

    /* pending sign-ins, TTL index, queries do not throw */
    await attempt("pending", async () => {
      const id = crypto.randomBytes(32).toString("hex");
      await store.createPending({ _id: id, email: B, name: "Fake", createdAt: new Date(), expiresAt: new Date(Date.now() + 60000), attempts: 0 });
      check("pending record readable", (await store.getPending(id)).email === B);
      await store.setPendingSecret(id, "x");
      check("setPendingSecret stored", (await store.getPending(id)).enrolSecretEnc === "x");
      check("bumpPending counts", (await store.bumpPending(id)) === 1 && (await store.bumpPending(id)) === 2);
      const parallel = await Promise.all([1, 2, 3].map(() => store.bumpPending(id)));
      check("bumpPending parallel gives distinct numbers", new Set(parallel).size === 3);
      await store.deletePending(id);
      check("deletePending removes it", (await store.getPending(id)) === null);
      check("bumpPending on a missing record returns 0", (await store.bumpPending(id)) === 0);
      await new Promise((r) => setTimeout(r, 500));
      const idx = await db.collection("login_pending").indexes();
      check("TTL index on expiresAt exists", idx.some((i) => i.key && i.key.expiresAt === 1 && i.expireAfterSeconds === 0));
    });
  } finally {
    let dropped = 0;
    for (const n of touched) {
      try { await real.collection(n).drop(); dropped++; } catch (e) { /* collection may not exist */ }
    }
    console.log("Dropped " + dropped + " of " + touched.size + " scratch collections.");
    await client.close();
  }
}

main().then(() => {
  console.log("Result: " + passed + " passed, " + failed + " failed.");
  process.exit(failed ? 1 : 0);
}).catch((e) => {
  console.log("Run aborted: " + (e && e.name || "Error") + " (details withheld so no connection data is printed).");
  console.log("Result so far: " + passed + " passed, " + failed + " failed.");
  process.exit(1);
});
