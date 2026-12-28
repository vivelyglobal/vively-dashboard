/* Creator pictures: the sync-time step that fetches, checks, stores and sweeps (research/pm-next/337 sections 2, 3 and 4).

   runPicStep({ entries, picUrls, prevEntries, store, handles, fetchPic, logger, now })
     entries     the fresh reading entries from parseReachRows (no pictures yet)
     picUrls     Map handle -> { a, t:[u1,u2,u3] } the picture addresses of the same sheet rows (never stored)
     prevEntries the entries stored by the previous run (their keys say which pictures a creator already has)
     store       { listPics(), putPic(doc), deletePics(ids) } (Mongo collection creator_pics; a fake in tests)
     handles     Set of lower-case handles that are on an open brand link: only these are fetched
   It returns { entries, stats } where entries carry avatarKey and thumbKeys (newest first, "" where there is no picture) and stats
   is four COUNTS (fetched, failed, refused, unchanged). Nothing in the result holds an address.

   Instagram profile avatars (research/pm-next/359): with a.ig = { enabled, max, delayMs, successTtlMs, failTtlMs, fetchProfile, sleep }
   a creator on an open brand link with NO valid bot-written avatar_url gets their avatar from the public profile page (server/ig-profile.js).
   The og:image address it returns is used exactly like a sheet address: same checkPicUrl, same fetchPicture, same JPEG clean, same random key.
   Safety valves: at most ig.max profile fetches per run, ig.delayMs between them (always kept, also after a refusal), a success is remembered
   ig.successTtlMs and a failure ig.failTtlMs (only a fetched-at stamp, entry.igAt, and a fixed reason word, entry.igWhy, are stored, never an
   address). A profile failure leaves the avatar as it was (or empty) and never fails the step. With ig enabled the stats also hold the counts
   igFetched, igFailed, igCached, igBackoff.

   FAIL-SOFT POLICY (research/pm-next/385). One creator's refusal never decides for the others:
   - a refusal (HTTP 403, login wall, a page with no og:image, a redirect) is stamped for that creator for ig.failTtlMs (12 h) with reason igRefused or
     igNoImage, so the same creator is never retried in a tight loop and the run moves on to the next creator after the politeness delay;
   - after ig.maxRefusals (3) refusals IN A ROW the run stops asking Instagram (we are being walled); the creators not yet asked are counted skippedBackoff and
     are tried on the next run; one success or one non-refusal failure (timeout, 404) resets the streak;
   - HTTP 429 is a rate limit on us, not on the creator: it stops the run at once (skippedBackoff for the rest) and the creator is stamped like any refusal;
   - at most ig.max fetches per run; creators beyond it are skippedCap.

   COUNTS BY REASON (stats.counts, stats.considered, stats.withPicture, stats.at): every creator considered (a fresh reach row OR an active handle)
   is counted exactly once, so the counts add up to stats.considered. Reasons: fromBot, fromProfile (stored this run), cached (already held, nothing
   new needed), then the missing ones: off, notFresh, notOnLink, badHandle, noAvatarUrl, igRefused, igNoImage, badHost, badImage, tooBig, fetchError,
   skippedCap, skippedBackoff. withPicture = fromBot + fromProfile + cached (a total, not part of the sum). Counts only: no handle, no address.

   Rules (337): a blank cell, a refused address or a failed fetch keeps the previous picture of that slot; nothing half-written is
   stored (a document is written only after the bytes passed the JPEG check); the same host and path as before is not fetched again
   (the signed query changes on every read, the path does not); at most 40 fetches per run, 2 at a time; a creator's row that
   is gone from the sheet loses its pictures at the sweep, which runs after the new entries are written. */
"use strict";

const crypto = require("crypto");
const reach = require("./creator-reach.js");
const { checkPicUrl, fetchPicture } = require("./pic-fetch.js");
const { cleanJpeg } = require("./jpeg-clean.js");

const MAX_FETCHES_PER_RUN = 40;
const CONCURRENCY = 2;
const SLOTS = ["avatar", "t1", "t2", "t3"];
const COLLECTION = "creator_pics";
const IG_HANDLE_RE = /^(?=.*[a-z0-9])[a-z0-9._]{1,30}$/;
const IG_DEFAULTS = { max: 15, delayMs: 1500, successTtlMs: 5 * 86400000, failTtlMs: 12 * 3600000, maxRefusals: 3 };   /* ASSUMED starting values */
const COUNT_KEYS = ["fromBot", "fromProfile", "cached", "off", "notFresh", "notOnLink", "badHandle", "noAvatarUrl", "igRefused", "igNoImage", "badHost", "badImage", "tooBig", "fetchError", "skippedCap", "skippedBackoff"];
const emptyCounts = () => COUNT_KEYS.reduce((o, k) => { o[k] = 0; return o; }, {});
const REFUSAL_WORDS = new Set(["blocked", "login-wall", "no-image", "redirect"]);
/* the fixed reason words that may be stored on an entry (igWhy) so a cached failure is still counted under its reason */
const STORED_WHY = new Set(["igRefused", "igNoImage", "badHost", "fetchError"]);
const igReasonClass = (w) => (w === "no-image" || w === "not-found" ? "igNoImage" : w === "bad-image-host" ? "badHost" : w === "bad-handle" ? "badHandle" : (w === "blocked" || w === "rate-limit" || w === "login-wall" || w === "redirect") ? "igRefused" : "fetchError");
const picFailClass = (w) => (w === "too-big" ? "tooBig" : (w === "bad-url" || w === "private-address") ? "badHost" : w === "bad-image" ? "badImage" : "fetchError");
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const newKey = () => crypto.randomBytes(12).toString("hex");           /* 24 hex characters: random, not derived from a handle or an address */
const validKey = (k) => typeof k === "string" && reach.KEY_RE.test(k);
const keyOfSlot = (e, slot) => (slot === "avatar" ? e && e.avatarKey : (e && Array.isArray(e.thumbKeys) ? e.thumbKeys[Number(slot.charAt(1)) - 1] : ""));
const allKeys = (e) => SLOTS.map((s) => keyOfSlot(e, s)).filter(validKey);

async function runPicStep(a) {
  const entries = Array.isArray(a.entries) ? a.entries : [];
  const picUrls = a.picUrls instanceof Map ? a.picUrls : new Map();
  const store = a.store;
  const handles = a.handles instanceof Set ? a.handles : new Set();
  const doFetch = a.fetchPic || fetchPicture;
  const now = a.now || (() => new Date());
  const stats = { fetched: 0, failed: 0, refused: 0, unchanged: 0 };
  const whyMap = new Map();                       /* handle -> reason class for a creator that ends without a picture (this run) */
  const igWhyStore = new Map();                   /* handle -> fixed word stored next to igAt */
  const how = new Map();                          /* handle -> "fromBot" | "fromProfile" for an avatar stored this run */
  const jobFail = new Map();                      /* handle -> reason class when the avatar download failed */
  const ig = a.ig && a.ig.enabled ? Object.assign({}, IG_DEFAULTS, a.ig) : null;
  if (ig) Object.assign(stats, { igFetched: 0, igFailed: 0, igCached: 0, igBackoff: 0 });

  const existing = new Map(((await store.listPics()) || []).map((d) => [d._id, d]));
  const prev = new Map((Array.isArray(a.prevEntries) ? a.prevEntries : []).filter((e) => e && typeof e.handle === "string").map((e) => [e.handle, e]));
  /* the key a creator already holds for a slot, only if its document really is there and really is theirs */
  const heldKey = (handle, slot) => {
    const k = keyOfSlot(prev.get(handle), slot), d = validKey(k) ? existing.get(k) : null;
    return d && d.handle === handle && d.slot === slot ? k : "";
  };

  /* Instagram profile phase: handle -> og:image address (in memory for this run only), handle -> fetched-at stamp */
  const igText = new Map(), igStamp = new Map();
  if (ig && typeof ig.fetchProfile === "function") {
    const sleep = ig.sleep || defaultSleep;
    const t = new Date(now()).getTime();
    let asked = 0, blocked = false, streak = 0;
    for (const e of entries) {
      const h = e.handle;
      if (typeof h !== "string" || !handles.has(h)) continue;                               /* only a creator on an open brand link */
      const urls = picUrls.get(h);
      if (urls && urls.a && checkPicUrl(urls.a).ok) continue;                               /* a valid bot-written avatar_url wins */
      if (!IG_HANDLE_RE.test(h)) { whyMap.set(h, "badHandle"); continue; }                  /* only a plain handle */
      const prevE = prev.get(h);
      const at = prevE && typeof prevE.igAt === "string" ? Date.parse(prevE.igAt) : NaN;
      if (Number.isFinite(at)) { igStamp.set(h, prevE.igAt); if (prevE && STORED_WHY.has(prevE.igWhy)) igWhyStore.set(h, prevE.igWhy); }
      const age = t - at;
      if (Number.isFinite(at) && age >= -86400000 && age < (heldKey(h, "avatar") ? ig.successTtlMs : ig.failTtlMs)) {
        stats.igCached++;
        whyMap.set(h, prevE && STORED_WHY.has(prevE.igWhy) ? prevE.igWhy : "igRefused");   /* an older stamp without a word: ASSUMED a refusal */
        continue;
      }
      if (blocked) { whyMap.set(h, "skippedBackoff"); continue; }
      if (asked >= ig.max) { whyMap.set(h, "skippedCap"); continue; }
      if (asked > 0 && ig.delayMs > 0) await sleep(ig.delayMs);
      asked++;
      let r;
      try { r = await ig.fetchProfile(h); } catch (err) { r = { ok: false, reason: "network" }; }
      const stamp = new Date(t).toISOString();
      if (r && r.ok && typeof r.url === "string") { igText.set(h, r.url); igStamp.set(h, stamp); igWhyStore.delete(h); stats.igFetched++; streak = 0; continue; }
      stats.igFailed++;
      const word = r && typeof r.reason === "string" ? r.reason : "network";
      const cls = igReasonClass(word);
      whyMap.set(h, cls); igStamp.set(h, stamp); igWhyStore.set(h, cls);                    /* every failure is remembered for this creator for the short time */
      if (REFUSAL_WORDS.has(word)) streak++; else streak = 0;
      if (word === "rate-limit" || streak >= ig.maxRefusals) { blocked = true; stats.igBackoff = 1; }
    }
  }

  const jobs = [];
  const plan = entries.map((e) => {
    const keys = {};
    SLOTS.forEach((s) => { keys[s] = heldKey(e.handle, s); });
    const urls = picUrls.get(e.handle) || (igText.has(e.handle) ? { a: "", t: [] } : null);
    if (urls && handles.has(e.handle)) {
      SLOTS.forEach((slot) => {
        const botOk = !!(urls.a && checkPicUrl(urls.a).ok);
        const text = slot === "avatar" ? (botOk ? urls.a : (igText.get(e.handle) || urls.a)) : (urls.t || [])[Number(slot.charAt(1)) - 1];
        if (!text) return;                                              /* blank: keep what is there */
        const chk = checkPicUrl(text);
        if (!chk.ok) { stats.refused++; return; }
        const cur = keys[slot];
        if (cur && existing.get(cur).srcId === chk.srcId) { stats.unchanged++; return; }
        jobs.push({ keys, handle: e.handle, slot, text, srcId: chk.srcId, src: slot === "avatar" ? (botOk ? "fromBot" : "fromProfile") : "" });
      });
    }
    return { e, keys };
  });

  const todo = jobs.slice(0, MAX_FETCHES_PER_RUN);
  jobs.slice(MAX_FETCHES_PER_RUN).forEach((j) => { if (j.slot === "avatar") jobFail.set(j.handle, "skippedCap"); });
  const failJob = (j, cls) => { stats.failed++; if (j.slot === "avatar") jobFail.set(j.handle, cls); };
  let next = 0;
  async function worker() {
    for (;;) {
      const j = todo[next++];
      if (!j) return;
      try {
        const got = await doFetch(j.text);
        if (!got || !got.ok || !Buffer.isBuffer(got.bytes)) { failJob(j, picFailClass(got && got.reason)); continue; }
        const clean = cleanJpeg(got.bytes);
        if (!clean.ok) { failJob(j, "badImage"); continue; }
        const key = newKey();
        await store.putPic({ _id: key, handle: j.handle, slot: j.slot, bytes: clean.bytes, w: clean.w, h: clean.h, srcId: j.srcId, storedAt: new Date(now()).toISOString() });
        j.keys[j.slot] = key; stats.fetched++;
        if (j.src) { how.set(j.handle, j.src); jobFail.delete(j.handle); }
      } catch (err) { failJob(j, "fetchError"); }                                   /* a fetch or store error never fails the sync; the cause is not logged (it may hold an address) */
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const out = plan.map(({ e, keys }) => {
    const thumbs = [keys.t1, keys.t2, keys.t3];
    const o = Object.assign({}, e, { avatarKey: keys.avatar, thumbKeys: thumbs.some(Boolean) ? thumbs : [] });
    if (igStamp.has(e.handle)) o.igAt = igStamp.get(e.handle);
    if (igStamp.has(e.handle) && igWhyStore.has(e.handle)) o.igWhy = igWhyStore.get(e.handle);
    return o;
  });

  /* counts by reason: every creator considered (fresh reach row or active handle) is counted once */
  const counts = emptyCounts();
  const rowOf = new Map(plan.map((p) => [p.e.handle, p]));
  const considered = new Set([...rowOf.keys(), ...handles].filter((h) => typeof h === "string"));
  for (const h of considered) {
    const row = rowOf.get(h);
    let reason;
    if (a.off) reason = "off";
    else if (!row) reason = "notFresh";
    else if (!handles.has(h)) reason = "notOnLink";
    else if (row.keys.avatar) reason = how.get(h) || "cached";
    else {
      const urls = picUrls.get(h);
      reason = jobFail.get(h) || whyMap.get(h) || (igText.has(h) || (urls && urls.a) ? "badHost" : (IG_HANDLE_RE.test(h) ? "noAvatarUrl" : "badHandle"));
    }
    counts[reason]++;
  }
  stats.counts = counts;
  stats.considered = considered.size;
  stats.withPicture = counts.fromBot + counts.fromProfile + counts.cached;
  stats.at = new Date(now()).toISOString();
  return { entries: out, stats };
}

/* Delete every stored picture whose key no current entry points at. Run AFTER the entries were written, so a picture is never
   deleted while an entry still names it. Returns how many were removed. */
async function sweepPics(a) {
  const keep = new Set();
  (Array.isArray(a.entries) ? a.entries : []).forEach((e) => allKeys(e).forEach((k) => keep.add(k)));
  const gone = ((await a.store.listPics()) || []).map((d) => d._id).filter((id) => !keep.has(id));
  if (!gone.length) return 0;
  await a.store.deletePics(gone);
  return gone.length;
}

/* When the picture step itself could not run: the numbers are still written, with the keys the previous run held, and nothing is swept. */
function carryKeys(entries, prevEntries) {
  const prev = new Map((Array.isArray(prevEntries) ? prevEntries : []).filter((e) => e && typeof e.handle === "string").map((e) => [e.handle, e]));
  return (Array.isArray(entries) ? entries : []).map((e) => {
    const p = prev.get(e.handle);
    if (!p) return e;
    const tk = Array.isArray(p.thumbKeys) ? p.thumbKeys.map((k) => (validKey(k) ? k : "")) : [];
    const o = Object.assign({}, e, { avatarKey: validKey(p.avatarKey) ? p.avatarKey : "", thumbKeys: tk.some(Boolean) ? [tk[0] || "", tk[1] || "", tk[2] || ""] : [] });
    if (typeof p.igAt === "string") o.igAt = p.igAt;
    if (STORED_WHY.has(p.igWhy)) o.igWhy = p.igWhy;
    return o;
  });
}

/* ---- storage: the creator_pics collection ------------------------------------------------------------------------------- */
const asBuffer = (b) => {
  if (Buffer.isBuffer(b)) return b;
  if (b && b.buffer && typeof b.length === "function") return Buffer.from(b.buffer.subarray(0, b.length()));   /* a Mongo Binary */
  return null;
};
function makePicStore(getClient, dbName) {
  const col = async () => {
    const c = await getClient();
    if (!c) throw new Error("no database connection");
    return c.db(dbName).collection(COLLECTION);
  };
  return {
    /* every document WITHOUT its bytes */
    async listPics() { return await (await col()).find({}, { projection: { bytes: 0 } }).toArray(); },
    async putPic(doc) { await (await col()).replaceOne({ _id: doc._id }, doc, { upsert: true }); },
    async deletePics(ids) {
      if (!Array.isArray(ids) || !ids.length) return 0;
      const r = await (await col()).deleteMany({ _id: { $in: ids } });
      return (r && r.deletedCount) || 0;
    },
    /* one document with its bytes as a Buffer, or null */
    async getPic(key) {
      if (!validKey(key)) return null;
      const d = await (await col()).findOne({ _id: key });
      const bytes = d && asBuffer(d.bytes);
      return d && bytes ? { _id: d._id, handle: d.handle, slot: d.slot, bytes } : null;
    }
  };
}

/* The switch is off and nothing was fetched: every fresh row is counted as "off" (counts only). */
function offStats(entries, now) {
  const counts = emptyCounts();
  const n = new Set((Array.isArray(entries) ? entries : []).map((e) => e && e.handle).filter((h) => typeof h === "string")).size;
  counts.off = n;
  return { counts, considered: n, withPicture: 0, at: new Date((now || (() => new Date()))()).toISOString() };
}

module.exports = { offStats, COUNT_KEYS, runPicStep, sweepPics, carryKeys, makePicStore, newKey, MAX_FETCHES_PER_RUN, CONCURRENCY, SLOTS, COLLECTION, IG_DEFAULTS };
