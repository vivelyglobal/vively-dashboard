/* Offline reset of one account's two-step sign-in.

   Run it on a machine that has the server's environment (MONGODB_URI,
   optionally MONGODB_DB) set in the shell. It does not read any file,
   prints no secrets and no connection details, and changes exactly one
   account:

     node tools/reset-2fa.cjs person@example.com --confirm

   What it does: removes that account's authenticator secret and
   recovery codes, ends that account's sessions, and writes one line to
   the audit_log collection. The next sign-in goes through setup again.
   Without --confirm it only reports what it would do.

   Break-glass for a lost or replaced TOTP_ENC_KEY (nobody's authenticator
   secret can be read any more):

     node tools/reset-2fa.cjs --all-and-rekey --confirm

   clears two-step sign-in for EVERY account, ends every session, and forgets
   the stored key check so the key now in the environment is adopted. Everyone
   then sets up again with the setup code. THE SERVER MUST BE RESTARTED (on
   Render: redeploy or restart) afterwards: a key mismatch is remembered until
   restart, so a running server stays paused. Rotate TOTP_SETUP_CODE first if
   it may have been seen. Prefer restoring the old key, or
   rolling the deploy back, if either is possible. */

const { MongoClient } = require("mongodb");
const { createMongoStore } = require("../server/two-factor.js");

async function resetOne(db, email, now) {
  const store = createMongoStore(db);
  const cleared = await store.clearTf(email);
  let sessions = 0;
  if (cleared) {
    const r = await db.collection("sessions").deleteMany({ email });
    sessions = (r && r.deletedCount) || 0;
  }
  await store.audit({ at: new Date(now || Date.now()), action: "2fa_reset", actor: "offline-command", target: email, cleared });
  return { cleared, sessions };
}

async function rekeyAll(db, now) {
  const users = await db.collection("users").updateMany({ twoFactor: { $exists: true } }, { $unset: { twoFactor: "" } });
  const sess = await db.collection("sessions").deleteMany({});
  await db.collection("two_factor_meta").deleteOne({ _id: "key-check" });
  await db.collection("audit_log").insertOne({ at: new Date(now || Date.now()), action: "2fa_reset_all_rekey", actor: "offline-command" });
  return { accounts: (users && users.modifiedCount) || 0, sessions: (sess && sess.deletedCount) || 0 };
}

async function main(argv, env) {
  if (argv.includes("--all-and-rekey")) {
    if (!env.MONGODB_URI) { console.error("MONGODB_URI is not set in this shell."); return 2; }
    if (!argv.includes("--confirm")) { console.log("Dry run: would clear two-step sign-in for ALL accounts, end all sessions and forget the stored key check. Add --confirm to do it. Afterwards the server must be restarted."); return 0; }
    const cl = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    try {
      await cl.connect();
      const r = await rekeyAll(cl.db(env.MONGODB_DB || "vively"));
      console.log("Cleared two-step sign-in for " + r.accounts + " account(s) and ended " + r.sessions + " session(s). Everyone must set up again.");
      console.log("IMPORTANT: restart the server now (on Render, redeploy or Manual Deploy > Restart). A running server remembers the old key check until it restarts and keeps sign-in paused. Rotate TOTP_SETUP_CODE first if it may have been seen.");
      return 0;
    } catch (e) { console.error("Reset failed:", e.message); return 1; } finally { await cl.close().catch(() => {}); }
  }
  const email = String(argv.find((a) => a.includes("@")) || "").trim().toLowerCase();
  const confirm = argv.includes("--confirm");
  if (!email) { console.error("Usage: node tools/reset-2fa.cjs person@example.com --confirm"); return 2; }
  if (!env.MONGODB_URI) { console.error("MONGODB_URI is not set in this shell."); return 2; }
  if (!confirm) { console.log("Dry run: would clear two-step sign-in for 1 account. Add --confirm to do it."); return 0; }
  const client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
  try {
    await client.connect();
    const r = await resetOne(client.db(env.MONGODB_DB || "vively"), email);
    console.log(r.cleared
      ? "Cleared two-step sign-in for 1 account and ended " + r.sessions + " session(s). It must set up again at next sign-in."
      : "Nothing to clear: that account had no two-step sign-in set up (or does not exist).");
    return 0;
  } catch (e) {
    console.error("Reset failed:", e.message);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}

module.exports = { resetOne, rekeyAll, main };
if (require.main === module) main(process.argv.slice(2), process.env).then((c) => process.exit(c));
