"use strict";
/* ===================================================================
   Creator age, DECADE ONLY (founder decision 2026-12-26).

   The dashboard stores two things on a creator and nothing else about age:
       ageDecade   "Under 20" | "20s" | "30s" ... "90s"
       ageAsOf     YYYY-MM-DD, the Seoul-time day the decade was worked out

   The date of birth and the exact age are used inside bucketOf() and are
   never stored, logged, returned or passed on. syncCreatorAge() removes any
   dateOfBirth / birthday / age field it finds on a creator it touches.

   Time zone: "today" is the Asia/Seoul calendar day (UTC+9, no daylight
   saving), so a birthday turns over at 00:00 in Seoul, not 09:00.

   WRITES: the record is changed (and the workspace saved) only when the decade changes or
   ageAsOf is older than REFRESH_ASOF_DAYS; opening the same creator again changes nothing.
   STALENESS: the decade is CHECKED each time staff open that creator's
   details (the website "creator" read; see server.js onCreatorRead). Between
   refreshes it can be wrong for up to one refresh interval after a birthday
   that crosses a decade (once per ten years per creator). As a backstop the
   brand board drops a decade whose ageAsOf is more than MAX_AGE_ASOF_DAYS
   old (ASSUMED value, not tested against real data) or is in the future.
   =================================================================== */

const KST_MS = 9 * 3600 * 1000;
const MAX_AGE_ASOF_DAYS = 400;
/* An unchanged decade is NOT rewritten (every write is a new workspace revision and can 409 other staff).
   The one exception: when ageAsOf is older than this (ASSUMED value, half the backstop above), it is refreshed so a
   still-correct decade does not vanish from the brand board. At most about two writes a year per creator. */
const REFRESH_ASOF_DAYS = 200;
const AGE_LABEL_RE = /^(Under 20|[2-9]0s)$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const validLabel = (v) => typeof v === "string" && AGE_LABEL_RE.test(v);

/* the Seoul calendar day for a clock reading, as { y, m, d } and "YYYY-MM-DD" */
function seoulDay(nowMs) {
  const t = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + KST_MS);
  const y = t.getUTCFullYear(), m = t.getUTCMonth() + 1, d = t.getUTCDate();
  return { y, m, d, iso: String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0") };
}

/* "Under 20" for 10-19, "20s".."90s", "" when unknown, invalid, in the future, under 10 or over 99 */
function bucketOf(dob, nowMs) {
  const m = typeof dob === "string" ? dob.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/) : null;
  if (!m) return "";
  const y = +m[1], mo = +m[2], d = +m[3];
  const chk = new Date(Date.UTC(y, mo - 1, d));
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return "";
  const t = seoulDay(nowMs);
  let age = t.y - y;
  if (t.m < mo || (t.m === mo && t.d < d)) age--;
  if (!Number.isInteger(age) || age < 10 || age > 99) return "";
  return age < 20 ? "Under 20" : Math.floor(age / 10) * 10 + "s";
}

/* the label a brand row may carry, from a creator record: a valid, fresh, not-future decade or "" */
function storedAgeLabel(cr, nowMs) {
  if (!cr || !validLabel(cr.ageDecade)) return "";
  const m = typeof cr.ageAsOf === "string" ? cr.ageAsOf.match(DAY_RE) : null;
  if (!m) return "";
  const asOf = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const today = seoulDay(nowMs);
  const todayMs = Date.UTC(today.y, today.m - 1, today.d);
  if (!Number.isFinite(asOf) || asOf > todayMs) return "";
  if ((todayMs - asOf) / 86400000 > MAX_AGE_ASOF_DAYS) return "";
  return cr.ageDecade;
}

const SECRET_AGE_KEYS = ["dateOfBirth", "birthday", "birthDate", "dob", "age"];

/* Apply one website creator answer ({ instagram, dateOfBirth, ... }) to the workspace creators whose
   handle matches. Returns { matched, changed }. Mutates db. The date of birth is read and dropped. */
function syncCreatorAge(db, person, nowMs, igHandle) {
  const out = { matched: 0, changed: 0 };
  if (!db || !Array.isArray(db.creators) || !person || typeof igHandle !== "function") return out;
  const want = igHandle(person.instagram);
  if (!want) return out;
  const decade = bucketOf(person.dateOfBirth, nowMs);
  const asOf = seoulDay(nowMs).iso;
  db.creators.forEach((cr) => {
    if (!cr || igHandle(cr.handle).toLowerCase() !== want.toLowerCase()) return;
    out.matched++;
    let ch = false;
    SECRET_AGE_KEYS.forEach((k) => { if (k in cr) { delete cr[k]; ch = true; } });
    if (decade) {
      const todayMs = Date.parse(asOf + "T00:00:00Z");
      const old = typeof cr.ageAsOf === "string" && DAY_RE.test(cr.ageAsOf) ? Date.parse(cr.ageAsOf + "T00:00:00Z") : NaN;
      const stale = !Number.isFinite(old) || (todayMs - old) / 86400000 > REFRESH_ASOF_DAYS || old > todayMs;
      if (cr.ageDecade !== decade || stale) { cr.ageDecade = decade; cr.ageAsOf = asOf; ch = true; }
    } else if ("ageDecade" in cr || "ageAsOf" in cr) { delete cr.ageDecade; delete cr.ageAsOf; ch = true; }   /* unknown now: do not keep an old guess */
    if (ch) out.changed++;
  });
  return out;
}

module.exports = { REFRESH_ASOF_DAYS, bucketOf, storedAgeLabel, syncCreatorAge, validLabel, seoulDay, AGE_LABEL_RE, MAX_AGE_ASOF_DAYS };
