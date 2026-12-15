"use strict";
/* A short, revision-checked, READ-ONLY copy of the shared workspace document.

   Why: small lookups (which website campaign is this record linked to, build one
   brand view) read the whole workspace (about 1 MB) from the database. Moving that
   is the cost, not the use of it.

   How it stays correct:
     - Every read first asks the database for only { revision, savedAt } (a few
       bytes). The held copy is used only when BOTH match what the database says now.
       So a save from another browser, another server process, or the Notion job is
       seen on the very next read: there is no stale window.
     - The workspace save calls invalidate() just before and just after its write.
     - The copy is keyed by the document's OWN revision and savedAt, never by what
       the small read said, so a save landing between the two reads cannot mislabel it.
     - A held copy is dropped after maxAgeMs even if nothing changed, so a hand edit
       in the database that did not move the revision is picked up within that time.
     - The copy is deep-frozen. A caller that tries to change it throws (strict
       mode), instead of silently changing what the next reader sees. Callers that
       change the workspace (the save paths) must keep using the plain, uncached read.

   Nothing here is written to disk. Nothing but the workspace itself is held. */

const MAX_AGE_MS = 2 * 60 * 1000;

function deepFreeze(root) {
  const stack = [root];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== "object" || Object.isFrozen(o)) continue;
    const plain = Array.isArray(o) || Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null;
    if (!plain) continue;          /* dates, ids and the like are left alone */
    Object.freeze(o);
    for (const k of Object.keys(o)) { const v = o[k]; if (v && typeof v === "object") stack.push(v); }
  }
  return root;
}

const keyOf = (d) => (d ? String(Number(d.revision || 0)) + "|" + String(d.savedAt || "") : "");

/* readMeta() -> { revision, savedAt } | null     (a projection: two fields)
   readFull() -> the whole document | null */
function createWorkspaceCache({ readMeta, readFull, now, maxAgeMs }) {
  const clock = now || Date.now;
  const ttl = Number.isFinite(maxAgeMs) ? maxAgeMs : MAX_AGE_MS;
  let held = null;                 /* { key, at, doc } */
  let inflight = null;             /* { key, promise } : one full read for one version */
  let epoch = 0;
  const stats = { hits: 0, misses: 0 };

  function invalidate() { held = null; inflight = null; epoch++; }

  async function get() {
    const meta = await readMeta();
    if (!meta) { held = null; return readFull(); }          /* no document yet, or no database: nothing to hold */
    const want = keyOf(meta);
    if (held && held.key === want && clock() - held.at < ttl) { stats.hits++; return held.doc; }
    if (inflight && inflight.key === want) return inflight.promise;
    stats.misses++;
    const mine = epoch;
    const promise = (async () => {
      const doc = await readFull();
      if (doc && doc.db && mine === epoch) held = { key: keyOf(doc), at: clock(), doc: deepFreeze(doc) };
      else if (doc) deepFreeze(doc);
      return doc;
    })();
    const slot = { key: want, promise };
    inflight = slot;
    try { return await promise; }
    finally { if (inflight === slot) inflight = null; }
  }

  return { get, invalidate, stats };
}

module.exports = { createWorkspaceCache, deepFreeze, MAX_AGE_MS };
