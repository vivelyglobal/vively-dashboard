/* Creator reach: the numbers read from each creator's OWN last three posts, kept staff-side and
   shown to a brand while the switch BRAND_SHOW_CREATOR_METRICS is on. It is ON by default (founder decision 2026-12-27);
   only the values 0, false, off or no turn it off. With no readings stored, the brand page shows nothing of it.

   Pure functions, no network, no database, no settings: server/perf-sync.js reads the one sheet
   tab and hands cells here; server/client-views.js hands the stored entries here and sends what
   comes back. Security-privacy spec: research/pm-next/286, 292, 305.

   STAFF-SIDE ENTRY (one per creator handle, latest reading only, no history):
     handle      "demo_quill" (lower case, no @)
     views       [v1, v2, v3]  views of the last three non-pinned posts as the sheet lists them: views_1 = the NEWEST post,
                 views_3 = the oldest. A post that was not read is null (blank or 0 in the sheet is "not read", never a measured zero)
     posts       how many of the three were measured (0 to 3)
     readAt      the day the reading was taken (YYYY-MM-DD)
     thumbKeys   [k1, k2, k3] picture keys of the posts, SAME ORDER AS views (thumb_url_1 = the post of views_1 = the newest);
                 "" where a post has no picture; [] when the creator has none. Filled only by server/creator-pics.js
     avatarKey   "" picture key of the profile picture, filled the same way
                 (keys are random, 24 hex characters; the pictures live in the creator_pics collection, research/pm-next/337)

   ENGAGEMENT RATE IS PARKED (founder decision 2026-12-27): no er field, no er column in the sheet, nothing here reads or sends one.
   It needs likes and comments for each of the three posts (or another method the founder chooses) before it comes back.

   WHAT THE SHEET MAY CARRY (allow-list): handle, views_1..3, posts_measured, read_date, and (unless PERF_REACH_PICS is switched off)
   avatar_url, thumb_url_1..3: one https picture address each, kept OUT of the entry (see picUrls below) and never stored or sent.
   There is no note column and none is ever read. Text cells lose leading = + - @ tab CR before
   anything else; numbers are parsed strictly; a row that fails any rule is dropped, not repaired.

   WHAT A BRAND MAY GET (allow-list, numbers only): { v: [a, b, c], n, asOf }   (no engagement rate: parked)
     v    the three views, OLDEST first (so a chart reads left to right), only when all three were measured. This is the
          sheet order reversed: stored views are newest first, the brand answer is oldest first.
     n    posts measured; asOf the reading day
   AND, separately, per row with a real handle and a fresh reading: pics { a: "<avatar key>", t: ["<key>","<key>","<key>"] }
     t    index for index with v (oldest first), "" where there is no picture. Keys only: never an address, a source id or bytes.
   This file adds no handle, sheet text, picture key or email to what it returns (the handle already travels in the
   brand's existing rows; attachReach only looks it up). */

"use strict";

const TAB = "CreatorReach";
const LABELS = ["handle", "views_1", "views_2", "views_3", "posts_measured", "read_date"];
const MAX_ENTRIES = 3000;
const MAX_COUNT = 1e9;
const BRAND_REACH_FIELDS = ["v", "n", "asOf"];
/* Plausibility and freshness (security review 316 F3 and F4). All four numbers are ASSUMED starting points, not measured:
   a reading that breaks them is dropped whole and only a COUNT is reported, never the value or the handle. */
const MAX_AGE_DAYS = 45;              /* a reading older than this many days is ignored (a failed sync must not keep old numbers on screen) */
const MAX_VIEWS_ABSOLUTE = 1e8;       /* no single post may claim more views than this when the creator's followers are not known */
const MAX_VIEWS_PER_FOLLOWER = 50;    /* when followers ARE known, views above 50 times the followers are not believed ... */
const MIN_VIEWS_CAP = 100000;         /* ... but a small account is never held below this (a small account can go viral) */
const MAX_FUTURE_DAYS = 1;            /* a read day more than one day ahead of today (time zones) is not trusted */
const KEY_RE = /^[a-z0-9]{8,40}$/;                 /* shape of a picture key; nothing else may become one (the page checks the same shape) */
const PIC_LABELS = ["avatar_url", "thumb_url_1", "thumb_url_2", "thumb_url_3"];   /* optional columns after LABELS; read unless PERF_REACH_PICS is switched off */
const MAX_PIC_URL = 1200;

/* a text cell loses every leading formula character (and the blanks around them) */
function stripLead(text) {
  let s = String(text == null ? "" : text);
  for (;;) {
    const t = s.replace(/^[\s=+\-@\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]+/, "");
    if (t === s) break;
    s = t;
  }
  return s.trim();
}

/* one view cell: "blank" (empty or 0: not read), "ok" (n is a whole number 1..MAX_COUNT) or "bad" (negative, fractional, text, anything else) */
function readCount(cell) {
  if (!cell || cell.v == null || cell.v === "") return { state: "blank" };
  if (typeof cell.v === "string" && cell.v.trim() === "") return { state: "blank" };
  if (cell.v === 0 || (typeof cell.v === "string" && /^0+$/.test(cell.v.trim()))) return { state: "blank" };
  const n = strictCount(cell);
  return n == null ? { state: "bad" } : { state: "ok", n };
}

const dayNumber = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ""); return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : NaN; };

/* "@Demo_Quill" or "demo_quill" -> "demo_quill"; anything that is not an Instagram handle -> "" */
const IG_RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about", "web"]);
const IG_PROFILE_URL = /^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:[?#][^\s]*)?$/i;
function handleKey(cell) {
  if (!cell || cell.v == null || typeof cell.v === "object") return "";
  let s = String(cell.v).trim().slice(0, 200);
  /* a plain Instagram profile link (a bot may paste one) is reduced to its handle: no credentials, no port, no deeper path, no post link */
  const u = IG_PROFILE_URL.exec(s);
  if (u) { if (IG_RESERVED.has(u[1].toLowerCase())) return ""; s = u[1]; }
  else s = s.slice(0, 60);
  if (s.charAt(0) === "@") s = s.slice(1);            /* the one @ a handle may carry; the rest is stripped below */
  s = stripLead(s).toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(s) && !/^\.|\.$|\.\./.test(s) ? s : "";
}

/* whole number 1..1e9, or null. Blank, 0, negative, decimals and text are "not read". */
function strictCount(cell) {
  if (!cell || cell.v == null || cell.v === "") return null;
  let n;
  if (typeof cell.v === "number") n = cell.v;
  else if (typeof cell.v === "string") {
    const s = cell.v.trim();
    /* plain digits, thousands commas, or a whole number written with a trailing .0 (a spreadsheet or script may add it); never k/M, spaces or other decimals */
    const w = /^(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(?:\.0+)?$/.exec(s);
    if (w) n = Number(w[1].replace(/,/g, ""));
    else return null;
  } else return null;
  return Number.isInteger(n) && n >= 1 && n <= MAX_COUNT ? n : null;
}

const DATE_CELL = /^Date\((\d{4}),(\d{1,2}),(\d{1,2})(?:,\d{1,2},\d{1,2},\d{1,2}(?:,\d+)?)?\)$/;
const pad = (n) => String(n).padStart(2, "0");
function dayOf(cell) {
  if (!cell || typeof cell.v !== "string") return "";
  const s = cell.v.trim();
  let y, m, d;
  let x = s.match(DATE_CELL);
  if (x) { y = +x[1]; m = +x[2] + 1; d = +x[3]; }                 /* gviz months are zero-based */
  else if ((x = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
  else return "";
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (y < 2020 || y > 2100 || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return "";
  return y + "-" + pad(m) + "-" + pad(d);
}

/* rows: arrays of gviz cells in LABELS order.
   opts.today     "YYYY-MM-DD", the day the sync runs; with it, rows older than MAX_AGE_DAYS are ignored
   opts.followers Map of lower-case handle -> follower count (from the campaign sheet); with it, views above the follower cap are rejected
   opts.picLabels the picture labels that sit in cells 6.. of each row (a subset of PIC_LABELS, in column order); without it no address is read
   picUrls: Map handle -> { a, t: [u1, u2, u3] } from the row that won, plain text or "" (t[0] belongs to views_1, the newest post). The
   addresses are checked later, by server/pic-fetch.js; they never enter an entry, so they are never stored with the numbers.
   Returns { entries, picUrls, dropped, implausible, stale, rows, reasons, complete, incomplete, superseded, truncated }: everything except entries is a COUNT, never content.
     implausible and stale are part of dropped (implausible = badNumber + overCap + future, kept for the run log of 2026-12-27).
     reasons: one count per rule, each row counted under the FIRST rule it fails, checked in this order:
       badHandle, badNumber (text, negative, fractional), overCap, badDate, noViews (all three blank or 0), future, stale
     complete: kept entries with all three views (the only ones a brand can see); incomplete: kept with one or two
     superseded: older readings replaced by a newer row for the same handle; truncated: handles beyond MAX_ENTRIES */
function parseReachRows(rows, opts) {
  const o = opts || {};
  const todayN = dayNumber(o.today);
  const followers = o.followers instanceof Map ? o.followers : null;
  const byHandle = new Map(), urlsByHandle = new Map();
  const picLabels = Array.isArray(o.picLabels) ? o.picLabels.filter((l) => PIC_LABELS.indexOf(l) >= 0) : [];
  const urlCell = (cell) => { const v = cell && typeof cell.v === "string" ? cell.v.trim() : ""; return /^https:\/\//i.test(v) && v.length <= MAX_PIC_URL ? v : ""; };
  const reasons = { badHandle: 0, badNumber: 0, overCap: 0, badDate: 0, noViews: 0, future: 0, stale: 0 };
  let dropped = 0, implausible = 0, stale = 0, accepted = 0;
  const list = Array.isArray(rows) ? rows : [];
  list.forEach((cells) => {
    const c = Array.isArray(cells) ? cells : [];
    const handle = handleKey(c[0]);
    if (!handle) { dropped++; reasons.badHandle++; return; }
    const reads = [readCount(c[1]), readCount(c[2]), readCount(c[3])];
    const f = followers && followers.get(handle);
    const cap = f > 0 ? Math.min(Math.max(f * MAX_VIEWS_PER_FOLLOWER, MIN_VIEWS_CAP), MAX_VIEWS_ABSOLUTE) : MAX_VIEWS_ABSOLUTE;
    if (reads.some((r) => r.state === "bad")) { dropped++; implausible++; reasons.badNumber++; return; }
    if (reads.some((r) => r.state === "ok" && r.n > cap)) { dropped++; implausible++; reasons.overCap++; return; }
    const views = reads.map((r) => (r.state === "ok" ? r.n : null));
    const counted = views.filter((v) => v != null).length;
    const declared = strictCount(c[4]);                           /* 1..3 only; blank means "use the count" */
    const posts = declared != null && declared <= 3 ? Math.min(declared, counted) : counted;
    const readAt = dayOf(c[5]);
    if (!readAt) { dropped++; reasons.badDate++; return; }
    if (!counted) { dropped++; reasons.noViews++; return; }
    if (Number.isFinite(todayN)) {
      const age = todayN - dayNumber(readAt);
      if (age < -MAX_FUTURE_DAYS) { dropped++; implausible++; reasons.future++; return; }
      if (age > MAX_AGE_DAYS) { dropped++; stale++; reasons.stale++; return; }
    }
    accepted++;
    const entry = { handle, views, posts, readAt, thumbKeys: [], avatarKey: "" };
    const cur = byHandle.get(handle);
    if (!cur || entry.readAt >= cur.readAt) {                              /* latest reading only */
      byHandle.set(handle, entry);
      if (picLabels.length) {
        const u = { a: "", t: ["", "", ""] };
        picLabels.forEach((l, i) => { const v = urlCell(c[6 + i]); if (l === "avatar_url") u.a = v; else u.t[Number(l.slice(-1)) - 1] = v; });
        urlsByHandle.set(handle, u);
      }
    }
  });
  const all = [...byHandle.values()].sort((a, b) => (a.handle < b.handle ? -1 : 1));
  const entries = all.slice(0, MAX_ENTRIES);
  const picUrls = new Map(entries.filter((e) => urlsByHandle.has(e.handle)).map((e) => [e.handle, urlsByHandle.get(e.handle)]));
  const complete = entries.filter((e) => e.views.every((v) => v != null)).length;
  return { entries, picUrls, dropped, implausible, stale, rows: list.length, reasons, complete, incomplete: entries.length - complete,
    superseded: accepted - byHandle.size, truncated: all.length - entries.length };
}

/* the answer for one brand row, or null when there is nothing safe to show.
   today ("YYYY-MM-DD") is the READ-TIME age check (security 316 F4): a failed sync leaves the old document in the store, so the
   age is judged again on every brand request and a reading older than MAX_AGE_DAYS (or dated more than MAX_FUTURE_DAYS ahead, or
   undated) is not shown. Without today only the shape is checked; the brand route always passes it (a test pins that). */
function brandReach(entry, today) {
  if (!entry || typeof entry !== "object") return null;
  const vs = Array.isArray(entry.views) ? entry.views : [];
  const v3 = vs.length === 3 && vs.every((x) => Number.isInteger(x) && x >= 1 && x <= MAX_COUNT) ? vs.slice().reverse() : null;
  if (!v3) return null;
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.readAt || "")) ? entry.readAt : "";
  if (today != null) {
    const t = dayNumber(today), r = dayNumber(asOf);
    if (!Number.isFinite(t) || !Number.isFinite(r)) return null;
    const age = t - r;
    if (age > MAX_AGE_DAYS || age < -MAX_FUTURE_DAYS) return null;
  }
  const out = { v: v3, n: 3 };
  if (asOf) out.asOf = asOf;
  return out;
}

/* is this reading still fresh at read time (same age rule as brandReach, but it does not need three measured posts) */
function entryFresh(entry, today) {
  if (!entry || typeof entry !== "object") return false;
  const r = dayNumber(String(entry.readAt || ""));
  if (!Number.isFinite(r)) return false;
  if (today == null) return true;
  const t = dayNumber(today);
  if (!Number.isFinite(t)) return false;
  const age = t - r;
  return age <= MAX_AGE_DAYS && age >= -MAX_FUTURE_DAYS;
}

/* the picture answer for one brand row: { a, t:[3] } of KEYS ONLY, t index for index with brandReach.v (oldest first), or null
   when the reading is not fresh or no valid key exists. A key that does not have the shape of a real one is dropped, not repaired. */
function brandPics(entry, today) {
  if (!entryFresh(entry, today)) return null;
  const ok = (k) => (typeof k === "string" && KEY_RE.test(k) ? k : "");
  const tk = Array.isArray(entry.thumbKeys) ? entry.thumbKeys : [];
  const t = [ok(tk[2]), ok(tk[1]), ok(tk[0])];                    /* stored newest first; the brand answer is oldest first, like v */
  const a = ok(entry.avatarKey);
  return a || t.some(Boolean) ? { a, t } : null;
}

/* attach `pics` to every row that is a real handle ("@name") and has a fresh reading with picture keys; "Creator N" rows never get one */
function attachPics(rows, byHandle, today) {
  let any = 0;
  const out = (rows || []).map((r) => {
    const h = r && typeof r.handle === "string" && r.handle.charAt(0) === "@" ? r.handle.slice(1).toLowerCase() : "";
    const e = h && byHandle && byHandle.get(h);
    const p = e ? brandPics(e, today) : null;
    if (!p) return r;
    any++;
    return Object.assign({}, r, { pics: p });
  });
  return { rows: out, any };
}

/* attach a `reach` to every row that is a real handle ("@name"); "Creator N" rows never get one. today: see brandReach */
function attachReach(rows, byHandle, today) {
  let any = 0;
  const out = (rows || []).map((r) => {
    const h = r && typeof r.handle === "string" && r.handle.charAt(0) === "@" ? r.handle.slice(1).toLowerCase() : "";
    const e = h && byHandle && byHandle.get(h);
    const b = e ? brandReach(e, today) : null;
    if (!b) return r;
    any++;
    return Object.assign({}, r, { reach: b });
  });
  return { rows: out, any };
}

/* The founder switch. ON unless the value is 0, false, off or no (case and spaces ignored). Unset or empty is ON. */
const metricsSwitchOn = (v) => !/^(0|false|off|no)$/i.test(String(v == null ? "" : v).trim());
/* The picture switch BRAND_SHOW_CREATOR_PICS: same rule (ON unless 0, false, off or no), read on every request. It only matters while the numbers switch is on too. */
const picsSwitchOn = metricsSwitchOn;

module.exports = { metricsSwitchOn, picsSwitchOn, PIC_LABELS, entryFresh, brandPics, attachPics, IG_RESERVED, TAB, LABELS, MAX_ENTRIES, MAX_AGE_DAYS, MAX_VIEWS_ABSOLUTE, MAX_VIEWS_PER_FOLLOWER, MIN_VIEWS_CAP, BRAND_REACH_FIELDS, KEY_RE, stripLead, handleKey, strictCount, dayOf, parseReachRows, brandReach, attachReach };
