/* Creator pictures: the sync-time step that fetches, checks, stores and sweeps (research/pm-next/337 sections 2, 3 and 4).

   runPicStep({ entries, picUrls, prevEntries, store, handles, fetchPic, logger, now })
     entries     the fresh reading entries from parseReachRows (no pictures yet)
     picUrls     Map handle -> { a, t:[u1,u2,u3] } the picture addresses of the same sheet rows (never stored)
     prevEntries the entries stored by the previous run (their keys say which pictures a creator already has)
     store       { listPics(), putPic(doc), deletePics(ids) } (Mongo collection creator_pics; a fake in tests)
     handles     Set of lower-case handles that are on an open brand link: only these are fetched
   It returns { entries, stats } where entries carry avatarKey and thumbKeys (newest first, "" where there is no picture) and stats
   is four COUNTS (fetched, failed, refused, unchanged). Nothing in the result holds an address.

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

  const existing = new Map(((await store.listPics()) || []).map((d) => [d._id, d]));
  const prev = new Map((Array.isArray(a.prevEntries) ? a.prevEntries : []).filter((e) => e && typeof e.handle === "string").map((e) => [e.handle, e]));
  /* the key a creator already holds for a slot, only if its document really is there and really is theirs */
  const heldKey = (handle, slot) => {
    const k = keyOfSlot(prev.get(handle), slot), d = validKey(k) ? existing.get(k) : null;
    return d && d.handle === handle && d.slot === slot ? k : "";
  };

  const jobs = [];
  const plan = entries.map((e) => {
    const keys = {};
    SLOTS.forEach((s) => { keys[s] = heldKey(e.handle, s); });
    const urls = picUrls.get(e.handle);
    if (urls && handles.has(e.handle)) {
      SLOTS.forEach((slot) => {
        const text = slot === "avatar" ? urls.a : (urls.t || [])[Number(slot.charAt(1)) - 1];
        if (!text) return;                                              /* blank: keep what is there */
        const chk = checkPicUrl(text);
        if (!chk.ok) { stats.refused++; return; }
        const cur = keys[slot];
        if (cur && existing.get(cur).srcId === chk.srcId) { stats.unchanged++; return; }
        jobs.push({ keys, handle: e.handle, slot, text, srcId: chk.srcId });
      });
    }
    return { e, keys };
  });

  const todo = jobs.slice(0, MAX_FETCHES_PER_RUN);
  let next = 0;
  async function worker() {
    for (;;) {
      const j = todo[next++];
      if (!j) return;
      try {
        const got = await doFetch(j.text);
        if (!got || !got.ok || !Buffer.isBuffer(got.bytes)) { stats.failed++; continue; }
        const clean = cleanJpeg(got.bytes);
        if (!clean.ok) { stats.failed++; continue; }
        const key = newKey();
        await store.putPic({ _id: key, handle: j.handle, slot: j.slot, bytes: clean.bytes, w: clean.w, h: clean.h, srcId: j.srcId, storedAt: new Date(now()).toISOString() });
        j.keys[j.slot] = key; stats.fetched++;
      } catch (err) { stats.failed++; }                                   /* a fetch or store error never fails the sync; the cause is not logged (it may hold an address) */
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const out = plan.map(({ e, keys }) => {
    const thumbs = [keys.t1, keys.t2, keys.t3];
    return Object.assign({}, e, { avatarKey: keys.avatar, thumbKeys: thumbs.some(Boolean) ? thumbs : [] });
  });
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
    return Object.assign({}, e, { avatarKey: validKey(p.avatarKey) ? p.avatarKey : "", thumbKeys: tk.some(Boolean) ? [tk[0] || "", tk[1] || "", tk[2] || ""] : [] });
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

module.exports = { runPicStep, sweepPics, carryKeys, makePicStore, newKey, MAX_FETCHES_PER_RUN, CONCURRENCY, SLOTS, COLLECTION };
