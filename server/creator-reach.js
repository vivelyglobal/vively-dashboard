/* Creator reach: the numbers read from each creator's OWN last three posts, kept staff-side and
   shown to a brand only through the default-off switch BRAND_SHOW_CREATOR_METRICS.

   Pure functions, no network, no database, no settings: server/perf-sync.js reads the one sheet
   tab and hands cells here; server/client-views.js hands the stored entries here and sends what
   comes back. Security-privacy spec: research/pm-next/286, 292, 305.

   STAFF-SIDE ENTRY (one per creator handle, latest reading only, no history):
     handle      "demo_quill" (lower case, no @)
     views       [v1, v2, v3]  views of the last three non-pinned posts, v1 = NEWEST; a post that was not
                 read is null (blank or 0 in the sheet is "not read", never a measured zero)
     posts       how many of the three were measured (0 to 3)
     readAt      the day the reading was taken (YYYY-MM-DD)
     thumbKeys   [] picture keys for the post thumbnails   } reserved for the image pipeline
     avatarKey   "" picture key for the profile picture    } (research/pm-next/314); never filled by the importer

   ENGAGEMENT RATE IS PARKED (founder decision 2026-12-27): no er field, no er column in the sheet, nothing here reads or sends one.
   It needs likes and comments for each of the three posts (or another method the founder chooses) before it comes back.

   WHAT THE SHEET MAY CARRY (allow-list): handle, views_1..3, posts_measured, read_date.
   There is no note column and none is ever read. Text cells lose leading = + - @ tab CR before
   anything else; numbers are parsed strictly; a row that fails any rule is dropped, not repaired.

   WHAT A BRAND MAY GET (allow-list, numbers only): { v: [a, b, c], er, n, asOf }
     v    the three views, OLDEST first (so a chart reads left to right), only when all three were measured
       n    posts measured; asOf the reading day
   No handle, no sheet text, no picture key, no email ever leaves through this file. */

"use strict";

const TAB = "CreatorReach";
const LABELS = ["handle", "views_1", "views_2", "views_3", "posts_measured", "read_date"];
const MAX_ENTRIES = 3000;
const MAX_COUNT = 1e9;
const BRAND_REACH_FIELDS = ["v", "n", "asOf"];
const KEY_RE = /^[a-z0-9]{8,40}$/;                 /* shape of a future picture key; nothing else may become one */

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

/* "@Demo_Quill" or "demo_quill" -> "demo_quill"; anything that is not an Instagram handle -> "" */
function handleKey(cell) {
  if (!cell || cell.v == null || typeof cell.v === "object") return "";
  let s = String(cell.v).trim().slice(0, 60);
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
    if (/^\d{1,10}$/.test(s) || /^\d{1,3}(,\d{3}){1,3}$/.test(s)) n = Number(s.replace(/,/g, ""));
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
  else if ((x = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+Z?)?$/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
  else return "";
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (y < 2020 || y > 2100 || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return "";
  return y + "-" + pad(m) + "-" + pad(d);
}

/* rows: arrays of gviz cells in LABELS order. Returns { entries, dropped } (dropped is a count, never content). */
function parseReachRows(rows) {
  const byHandle = new Map();
  let dropped = 0;
  (Array.isArray(rows) ? rows : []).forEach((cells) => {
    const c = Array.isArray(cells) ? cells : [];
    const handle = handleKey(c[0]);
    if (!handle) { dropped++; return; }
    const views = [strictCount(c[1]), strictCount(c[2]), strictCount(c[3])];
    const counted = views.filter((v) => v != null).length;
    const declared = strictCount(c[4]);                           /* 1..3 only; blank means "use the count" */
    const posts = declared != null && declared <= 3 ? Math.min(declared, counted) : counted;
    const readAt = dayOf(c[5]);
    if (!readAt || !counted) { dropped++; return; }
    const entry = { handle, views, posts, readAt, thumbKeys: [], avatarKey: "" };
    const cur = byHandle.get(handle);
    if (!cur || entry.readAt >= cur.readAt) byHandle.set(handle, entry);   /* latest reading only */
  });
  const entries = [...byHandle.values()].sort((a, b) => (a.handle < b.handle ? -1 : 1)).slice(0, MAX_ENTRIES);
  return { entries, dropped };
}

/* the answer for one brand row, or null when there is nothing safe to show */
function brandReach(entry) {
  if (!entry || typeof entry !== "object") return null;
  const vs = Array.isArray(entry.views) ? entry.views : [];
  const v3 = vs.length === 3 && vs.every((x) => Number.isInteger(x) && x >= 1 && x <= MAX_COUNT) ? vs.slice().reverse() : null;
  if (!v3) return null;
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.readAt || "")) ? entry.readAt : "";
  const out = { v: v3, n: 3 };
  if (asOf) out.asOf = asOf;
  return out;
}

/* attach a `reach` to every row that is a real handle ("@name"); "Creator N" rows never get one */
function attachReach(rows, byHandle) {
  let any = 0;
  const out = (rows || []).map((r) => {
    const h = r && typeof r.handle === "string" && r.handle.charAt(0) === "@" ? r.handle.slice(1).toLowerCase() : "";
    const e = h && byHandle && byHandle.get(h);
    const b = e ? brandReach(e) : null;
    if (!b) return r;
    any++;
    return Object.assign({}, r, { reach: b });
  });
  return { rows: out, any };
}

module.exports = { TAB, LABELS, MAX_ENTRIES, BRAND_REACH_FIELDS, KEY_RE, stripLead, handleKey, strictCount, dayOf, parseReachRows, brandReach, attachReach };
