/* Sheet sync for visit times, phase 1 (server side). Design: research/pm-next/276, security review: 277 (R1 to R6).

   Staff paste the link of ONE tab of a Google Sheet ("Anyone with the link: Viewer"). The server reads it as CSV,
   finds each creator's visit date and time, and PROPOSES them to the brand through adminSchedule (the same staff-set
   visit path, so the brand still gets Accept / Request change). Nothing is applied without a preview the staff approved.

   Rules this file keeps:
     - the URL is built here from a validated sheet id and gid; host docs.google.com only; manual redirects, byte cap,
       timeout (perf-sync googleGet); errors are scrubbed and carry no sheet id, URL or cell text;
     - all times are Korea wall-clock strings "YYYY-MM-DDTHH:mm", computed with UTC arithmetic, never a local Date;
     - R1: Apply is bound to a signed preview token (exact rows, slots, expected stored values, expiry, actor, campaign);
       the sheet is re-read at Apply and a row is written only when its re-parsed slot and creator still match;
     - R2: every write passes `expect` and `expectProposed` to adminSchedule; handles are validated there (403 when the
       creator is not brand-accepted); past times and times over a year ahead are blocked; at most 50 applied rows;
     - R3: the link lives in its own staff-only collection, per campaign; responses show only the last 4 characters;
     - R4: only mapped columns are kept; the raw CSV never outlives the read; no cell text in logs or audit rows;
     - R5: same-origin check and per-person limits on every route;
     - one batch audit row with counts only; a run record (handle keys and times) with a 30 day TTL for undo.
   Staff only (requireStaff). No email is sent. The sheet is never written. */

"use strict";

const crypto = require("crypto");
const perf = require("./perf-sync.js");
const { parseSheetRef, csvUrl } = require("./sheet-proxy.js");

const MAX_ROWS = 2000, MAX_COLS = 60, MAX_TOTAL_RECORDS = 20000, CELL_MAX = 200, RAW_SHOW = 40;
const MAX_APPLY = 50, MAX_CONFLICTS = 50;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const MIN_LEAD_MS = 24 * 3600 * 1000, MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
const RUN_TTL_DAYS = 30;
const HEADER_ROWS_SHOWN = 12, HEADER_CELL_SHOW = 60;
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const SLOT_RE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const CTL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

class SyncError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status || 400; }
}

const CONVERT = "Excel and OneDrive files cannot be read directly. Open the file in Google Sheets (File, Save as Google Sheets), then paste the link of that tab.";
const MSG = {
  "bad-link": "That does not look like a Google Sheets link.",
  "not-google": "Only Google Sheets links are supported.",
  "convert": CONVERT,
  "no-tab": "The link has no tab in it. Open the tab you want, then copy the link from the address bar (it ends with #gid=number).",
  "too-many-rows": "That tab has more than " + MAX_ROWS + " rows. Nothing was read.",
  "too-many-cols": "That tab has more than " + MAX_COLS + " columns. Nothing was read.",
  "empty": "The tab is empty.",
  "header-row": "The header row is empty or missing.",
  "mapping-missing": "Choose the date column, and the creator name or Instagram column, before syncing.",
  "header-changed": "A header in the sheet is not where it was saved. Check the column choices and save them again.",
  "header-duplicate": "Two columns have the same header. Choose the column by its number.",
  "duplicate-column": "The same column is chosen for two fields.",
  "no-settings": "No sheet is connected to this campaign yet.",
  "no-list": "Send the confirmed creator list to the brand first.",
  "not-sent": "Send the confirmed creator list to the brand first."
};
const msg = (code) => MSG[code] || "The sheet could not be read.";

/* ================= small helpers ================= */
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const pad = (n) => String(n).padStart(2, "0");
const safeTab = (s) => { const t = cleanText(s, 60); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; };
const cleanText = (s, n) => String(s == null ? "" : s).replace(CTL, "").replace(/[<>]/g, "").trim().slice(0, n);
const norm = (s) => String(s == null ? "" : s).normalize("NFC").replace(CTL, "").replace(/\s+/g, " ").trim();
const normName = (s) => norm(s).toLowerCase();
const bare = (h) => String(h || "").replace(/^@+/, "").trim().toLowerCase();
const kstAt = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 16);

/* same logic as ciHandle in src/views/creators.js (the browser import): a bare name, an @name or a profile link */
function ciHandle(v) {
  const raw = String(v == null ? "" : v).trim();
  if (!raw) return "";
  const m = raw.match(/(?:instagram\.com|tiktok\.com|youtube\.com)\/@?([\w.\-]+)/i);
  let h = m ? m[1] : raw.replace(/^https?:\/\/[^/]+\//, "").replace(/[/?#].*$/, "");
  h = h.replace(/^@+/, "").trim();
  if (!h || /\s/.test(h) || h.length > 60) return "";
  return "@" + h;
}

/* ================= 1. link ================= */
function parseLink(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  const no = (code) => ({ ok: false, code, message: msg(code) });
  if (!raw || raw.length > 2000) return no("bad-link");
  if (/1drv\.ms|onedrive\.|sharepoint\.com|live\.com|\/file\/d\/|\.xlsx?(?:[?#]|$)/i.test(raw)) return no("convert");
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch (e) { return no("bad-link"); }
    if (u.protocol !== "https:" || u.hostname !== "docs.google.com" || u.username || u.password || u.port) return no("not-google");
    if (!/^\/spreadsheets\/d\//.test(u.pathname)) return no("bad-link");
  } else if (!/^[A-Za-z0-9_-]{20,200}$/.test(raw)) return no("not-google");
  const ref = parseSheetRef(raw);
  if (!ref) return no("bad-link");
  if (!ref.gidHint) return no("no-tab");
  return { ok: true, id: ref.id, published: !!ref.published, gid: ref.gidHint };
}

/* ================= 1b. hardened read + CSV ================= */
async function readSheet(fetchImpl, set) {
  const id = String(set.sheetId || ""), gid = String(set.gid || "");
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(id) || !/^\d{1,12}$/.test(gid)) throw new SyncError("bad-link", msg("bad-link"), 400);
  const scrub = perf.makeScrub(id);
  let body;
  try {
    body = await perf.googleGet(fetchImpl, csvUrl({ id, published: !!set.published }, gid, ""));
  } catch (err) {
    if (err instanceof perf.PerfError) {
      const status = err.code === "not-shared" ? 403 : err.code === "sheet-missing" ? 404 : err.code === "too-big" ? 413 : 502;
      throw new SyncError(err.code, scrub(err.message), status);
    }
    throw new SyncError("google-down", "Google did not answer.", 502);
  }
  if (/^\s*<(!doctype|html)/i.test(body)) throw new SyncError("not-shared", "Google returned a web page instead of the tab's data. Set sharing to Anyone with the link, Viewer.", 403);
  if (!body.trim()) throw new SyncError("empty", msg("empty"), 422);
  return parseCsv(body);
}

/* RFC 4180 reader with caps. Returns every record (blank ones too, so the row numbers match the sheet). */
function parseCsv(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  const rows = []; let row = [], cell = "", q = false, nonEmpty = 0;
  const endCell = () => { row.push(cell.length > CELL_MAX ? cell.slice(0, CELL_MAX) : cell); cell = ""; };
  const endRow = () => {
    endCell();
    while (row.length && row[row.length - 1] === "") row.pop();
    if (row.length > MAX_COLS) throw new SyncError("too-many-cols", msg("too-many-cols"), 413);
    if (row.length) { nonEmpty++; if (nonEmpty > MAX_ROWS + 10) throw new SyncError("too-many-rows", msg("too-many-rows"), 413); }
    rows.push(row); row = [];
    if (rows.length > MAX_TOTAL_RECORDS) throw new SyncError("too-many-rows", msg("too-many-rows"), 413);
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { if (cell.length <= CELL_MAX) cell += '"'; i++; } else q = false; }
      else if (cell.length <= CELL_MAX) cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { endCell(); if (row.length > MAX_COLS + 1) throw new SyncError("too-many-cols", msg("too-many-cols"), 413); }
    else if (ch === "\n") endRow();
    else if (ch === "\r") { if (s[i + 1] === "\n") i++; endRow(); }
    else if (cell.length <= CELL_MAX) cell += ch;
  }
  if (cell !== "" || row.length) endRow();
  return rows;
}

/* ================= 2. dates and times (pure; Korea wall-clock) ================= */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const monthOf = (w) => { const k = String(w || "").toLowerCase().replace(/\.$/, ""); return /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*$/.test(k) && k.length >= 3 ? MONTHS[k.slice(0, 3)] : 0; };
const validYmd = (y, m, d) => {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const ymd = (y, m, d) => y + "-" + pad(m) + "-" + pad(d);
const dowOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const addDays = (day, n) => { const [y, m, d] = day.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10); };
const TBD_RE = /^(?:-+|\?+|tbd|tba|n\/?a|미정|확인\s*중|협의|협의\s*중|조율\s*중|조율|없음|대기)$/i;
const CANCEL_RE = /^(?:취소|cancel(?:l?ed)?)$/i;
const KO_DAYS = "일월화수목금토";
const EN_DAY_RE = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)\b\.?,?/i;

/* the next date with this month and day on or after (today minus 30 days); null when none within 5 years */
function inferYear(m, d, todayKst) {
  const floor = addDays(todayKst, -30);
  const y0 = Number(floor.slice(0, 4));
  for (let y = y0; y <= y0 + 5; y++) if (validYmd(y, m, d) && ymd(y, m, d) >= floor) return y;
  return null;
}

function parseDate(input, todayKst) {
  const bad = (code) => ({ ok: false, code });
  let t = norm(input);
  if (!t) return bad("blank");
  if (TBD_RE.test(t)) return bad("tbd");
  if (CANCEL_RE.test(t)) return bad("cancel");
  let wd = null;
  t = t.replace(/\(\s*([일월화수목금토])\s*(?:요일)?\s*\)|([일월화수목금토])요일/, (all, a, b) => { wd = KO_DAYS.indexOf(a || b); return " "; });
  t = t.replace(EN_DAY_RE, (all, w) => { wd = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(w.slice(0, 3).toLowerCase()); return " "; });
  t = norm(t);
  if (!t) return bad("bad");
  if (/^\d{5,}$/.test(t)) return bad("serial");
  let y, m, d, assumed = false, r;
  if ((r = t.match(/^(\d{4})\s*[-\/.]\s*(\d{1,2})\s*[-\/.]\s*(\d{1,2})\.?$/)) || (r = t.match(/^(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일?$/))) { y = +r[1]; m = +r[2]; d = +r[3]; }
  else if ((r = t.match(/^(\d{1,2})\s*월\s*(\d{1,2})\s*일?$/))) { m = +r[1]; d = +r[2]; assumed = true; }
  else if ((r = t.match(/^(\d{1,2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{4})$/))) {
    const a = +r[1], b = +r[2]; y = +r[3];
    if (a > 12 && b <= 12) { d = a; m = b; }
    else if (b > 12 && a <= 12) { m = a; d = b; }
    else if (a <= 12 && b <= 12) { if (a !== b) return bad("ambiguous"); m = a; d = b; }
    else return bad("bad");
  } else if ((r = t.match(/^(\d{1,2})\s*[\/.-]\s*(\d{1,2})\.?$/))) {
    const a = +r[1], b = +r[2];
    if (a > 12 && b <= 12) { d = a; m = b; } else { m = a; d = b; }
    assumed = true;
  } else if ((r = t.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?(?:,?\s*(\d{4}))?$/)) && monthOf(r[2])) { d = +r[1]; m = monthOf(r[2]); if (r[3]) y = +r[3]; else assumed = true; }
  else if ((r = t.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?$/)) && monthOf(r[1])) { m = monthOf(r[1]); d = +r[2]; if (r[3]) y = +r[3]; else assumed = true; }
  else {
    const parts = t.match(/(?<!\d)\d{1,2}\s*[\/.\-월]\s*\d{1,2}(?!\d)/g);
    return bad(parts && parts.length > 1 ? "multiple" : "bad");
  }
  if (assumed) { y = (m >= 1 && m <= 12 && d >= 1 && d <= 31) ? inferYear(m, d, todayKst) : null; if (y === null) return bad("bad"); }
  if (!validYmd(y, m, d)) return bad("bad");
  if (wd !== null && dowOf(y, m, d) !== wd) return bad("weekday");
  return { ok: true, date: ymd(y, m, d), yearAssumed: assumed };
}

const KO_MARK = { "오전": "am", "새벽": "am", "오후": "pm", "저녁": "pm", "밤": "pm", "낮": "pm" };
const markOf = (s) => {
  const t = String(s);
  if (/오전|새벽/.test(t)) return "am";
  if (/오후|저녁|밤|낮/.test(t)) return "pm";
  if (/a\.?m\.?\s*$/i.test(t)) return "am";
  if (/p\.?m\.?\s*$/i.test(t)) return "pm";
  return "";
};
const fmtMin = (n) => pad(Math.floor(n / 60)) + ":" + pad(n % 60);

/* one time of day -> minutes since midnight, or { err } */
function oneTime(tok, inherit, opts) {
  tok = tok.trim();
  let mk = "", h, mi = 0, colon = false, twoDigit = false, r;
  if ((r = tok.match(/^(오전|오후|새벽|저녁|밤|낮)?\s*(\d{1,2})\s*시\s*(?:(\d{1,2})\s*분?|(반))?$/))) {
    mk = KO_MARK[r[1]] || ""; h = +r[2]; mi = r[4] ? 30 : (r[3] ? +r[3] : 0);
  } else if ((r = tok.match(/^(?:(오전|오후|새벽|저녁|밤|낮)\s*)?(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i))) {
    h = +r[2]; if (r[3] !== undefined) { colon = true; mi = +r[3]; }
    if (r[4] !== undefined && +r[4] > 59) return { err: "bad" };
    mk = r[1] ? KO_MARK[r[1]] : (r[5] ? (r[5][0].toLowerCase() === "a" ? "am" : "pm") : "");
    twoDigit = r[2].length === 2;
    if (!colon && !mk && !inherit) return { err: "ambiguous" };
  } else return { err: "bad" };
  if (mi > 59) return { err: "bad" };
  mk = mk || inherit || "";
  if (mk) {
    if (h < 1 || h > 12) return { err: "bad" };
    h = mk === "am" ? (h === 12 ? 0 : h) : (h === 12 ? 12 : h + 12);
  } else {
    if (h > 23) return { err: "bad" };
    const fromKo = /시/.test(tok);
    if (h >= 1 && h <= 12) {
      /* "10:00" or "09:00" is a 24 hour time; "2:00", "9:00" and "2시" are not clear without am/pm */
      const clear = !fromKo && colon && twoDigit;
      if (!clear) {
        if (!(opts && opts.assumeDaytime)) return { err: "ambiguous" };
        h = h >= 7 ? h : h + 12;
      }
    }
  }
  return { min: h * 60 + mi };
}

function parseTime(input, opts) {
  const bad = (code) => ({ ok: false, code });
  const t = norm(input);
  if (!t) return bad("blank");
  if (TBD_RE.test(t)) return bad("tbd");
  if (CANCEL_RE.test(t)) return bad("cancel");
  const parts = t.split(/\s*(?:[~～–—-]|\bto\b)\s*/i).filter((x) => x !== "");
  if (!parts.length || parts.length > 2) return bad("bad");
  if (parts.length === 1) { const a = oneTime(parts[0], "", opts); return a.err ? bad(a.err) : { ok: true, time: fmtMin(a.min), end: "" }; }
  const m0 = markOf(parts[0]), m1 = markOf(parts[1]), other = (m) => (m === "am" ? "pm" : "am");
  let a, b;
  if (!m0 && m1) {
    b = oneTime(parts[1], "", opts); if (b.err) return bad(b.err);
    for (const mk of [m1, other(m1)]) { const x = oneTime(parts[0], mk, opts); if (!x.err && x.min < b.min) { a = x; break; } }
    if (!a) a = oneTime(parts[0], "", opts);
  } else if (m0 && !m1) {
    a = oneTime(parts[0], "", opts); if (a.err) return bad(a.err);
    for (const mk of [m0, other(m0)]) { const x = oneTime(parts[1], mk, opts); if (!x.err && x.min > a.min) { b = x; break; } }
    if (!b) b = oneTime(parts[1], m0, opts);
  } else { a = oneTime(parts[0], "", opts); b = oneTime(parts[1], "", opts); }
  if (a.err) return bad(a.err);
  if (b.err) return bad(b.err);
  if (!(a.min < b.min)) return bad("range-order");
  return { ok: true, time: fmtMin(a.min), end: fmtMin(b.min) };
}

/* "12/28 14:00", "12월 28일 오후 2시", "2026-12-28T14:00": split on the first time-looking token */
const TIME_TOKEN = /(?:(?:오전|오후|새벽|저녁|밤|낮)\s*)?(?<![\d:\/.\-])\d{1,2}\s*(?::\d{2}(?::\d{2})?|시)|(?<![\d:\/.\-])\d{1,2}\s*(?:am|pm)\b/i;
function splitDateTime(text) {
  const t = norm(text), m = TIME_TOKEN.exec(t);
  if (!m) return { date: t, time: "" };
  return { date: t.slice(0, m.index).replace(/T$/, "").trim(), time: t.slice(m.index).trim() };
}

/* one row's date and time cells -> { ok, slot, end, yearAssumed } or { ok:false, code, field } */
function parseVisit(cells, todayKst, opts) {
  let dText = cells.date, tText = cells.time;
  if (opts && opts.combined) { const sp = splitDateTime(cells.date); dText = sp.date; tText = sp.time; }
  const d = parseDate(dText, todayKst);
  if (!d.ok) return { ok: false, code: d.code, field: "date" };
  if (!norm(tText)) return { ok: false, code: "no-time", field: "time", date: d.date };
  const t = parseTime(tText, opts);
  if (!t.ok) return { ok: false, code: t.code === "blank" ? "no-time" : t.code, field: "time", date: d.date };
  return { ok: true, slot: d.date + "T" + t.time, end: t.end, yearAssumed: d.yearAssumed };
}

/* ================= 3. column mapping ================= */
const FIELDS = ["name", "handle", "date", "time"];
/* shown in the preview only, never stored and never used to match or write */
const OPT = ["end", "people"], ALL = FIELDS.concat(OPT);
const normHeader = (s) => norm(s).toLowerCase();

function cleanSpec(v) {
  if (v === undefined || v === null) return { ok: true, spec: null };
  if (!isObj(v) || Object.keys(v).some((k) => k !== "header" && k !== "index")) return { ok: false };
  const spec = {};
  if (v.header !== undefined) { if (typeof v.header !== "string" || !v.header.trim() || v.header.length > 80) return { ok: false }; spec.header = norm(v.header).slice(0, 80); }
  if (v.index !== undefined) { if (!Number.isInteger(v.index) || v.index < 0 || v.index >= MAX_COLS) return { ok: false }; spec.index = v.index; }
  if (spec.header === undefined && spec.index === undefined) return { ok: false };
  return { ok: true, spec };
}

/* what staff saved: { headerRow, combined, name, handle, date, time } -> cleaned, or { ok:false, code } */
function validateMapping(input) {
  const m = isObj(input) ? input : null;
  const bad = (code) => ({ ok: false, code, message: msg(code) });
  if (!m || Object.keys(m).some((k) => ["headerRow", "combined", ...ALL].indexOf(k) === -1)) return bad("mapping-missing");
  const headerRow = m.headerRow === undefined ? 1 : m.headerRow;
  if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > 10) return bad("header-row");
  const out = { headerRow, combined: m.combined === true };
  for (const f of ALL) { const c = cleanSpec(m[f]); if (!c.ok) return bad("mapping-missing"); out[f] = c.spec; }
  if (out.combined) out.time = null;
  if (!out.date || (!out.name && !out.handle)) return bad("mapping-missing");
  const seenIdx = new Set(), seenHead = new Set();
  for (const f of ALL) {
    const s = out[f]; if (!s) continue;
    if (s.index !== undefined) { if (seenIdx.has(s.index)) return bad("duplicate-column"); seenIdx.add(s.index); }
    if (s.header !== undefined) { const h = normHeader(s.header); if (seenHead.has(h)) return bad("duplicate-column"); seenHead.add(h); }
  }
  return { ok: true, mapping: out };
}

/* find each chosen column in the header row now. The saved index is a hint: when the header text is no longer there,
   stop and ask; when it moved to a single other place, follow it. */
function resolveMapping(headerCells, mapping) {
  const fail = (code, field) => ({ ok: false, code, field, message: msg(code) });
  const heads = (headerCells || []).map(normHeader);
  if (!heads.some((h) => h)) return fail("header-row");
  const cols = {}, moved = [];
  for (const f of ALL) {
    const s = mapping[f]; if (!s) continue;
    if (s.header === undefined) { cols[f] = s.index; continue; }
    const want = normHeader(s.header);
    if (s.index !== undefined && heads[s.index] === want) { cols[f] = s.index; continue; }
    const hits = []; heads.forEach((h, i) => { if (h === want) hits.push(i); });
    if (hits.length === 1) { cols[f] = hits[0]; moved.push(f); }
    else if (hits.length > 1) return fail("header-duplicate", f);
    else return fail("header-changed", f);
  }
  const used = new Set();
  for (const f of ALL) if (cols[f] !== undefined) { if (used.has(cols[f])) return fail("duplicate-column", f); used.add(cols[f]); }
  return { ok: true, cols, moved };
}

/* keep ONLY the mapped columns; the rest of the sheet is dropped here */
function extractRows(records, headerRow, cols) {
  const out = [];
  for (let i = headerRow; i < records.length; i++) {
    const rec = records[i];
    const get = (f) => (cols[f] === undefined ? "" : String(rec[cols[f]] == null ? "" : rec[cols[f]]));
    const row = { rowNo: i + 1, name: get("name"), handle: get("handle"), date: get("date"), time: get("time"), end: get("end"), people: get("people") };
    if (FIELDS.some((f) => row[f].trim())) out.push(row);
  }
  return out;
}

/* ================= 4. matcher and diff ================= */
const ANSWERED = ["brand_accepted", "agreed", "brand_requested"];
const ERR_TEXT = {
  blank: "No date", tbd: "No date yet", cancel: "Marked as cancelled in the sheet (not applied)", bad: "Could not read it", ambiguous: "Could be day or month, or am or pm: write it in full",
  weekday: "The weekday does not match the date", multiple: "More than one date in the cell", serial: "A raw number, not a date", "range-order": "The end time is before the start",
  "no-time": "Date but no time (add a time in the sheet)", past: "That time has already passed", "too-far": "More than a year ahead", "not-accepted": "This creator is not brand-accepted",
  "not-listed": "Not on this campaign's creator list", ambiguous_match: "More than one creator matches", "no-creator": "No creator name or Instagram in the row",
  "assign-invalid": "That creator is not brand-accepted on this campaign", "duplicate-different": "The same creator appears in several rows with different times",
  "assigned-skip": "Skipped by staff"
};

function buildRows(args) {
  const roster = Array.isArray(args.roster) ? args.roster : [];
  const assign = isObj(args.assign) ? args.assign : {};
  const nowMs = args.nowMs, opts = args.opts || {};
  const nowK = kstAt(nowMs), todayK = nowK.slice(0, 10), minK = kstAt(nowMs + MIN_LEAD_MS), maxK = kstAt(nowMs + MAX_AHEAD_MS);
  const byHandle = new Map(), byName = new Map();
  for (const e of roster) {
    const k = bare(e.handle); if (k) byHandle.set(k, e);
    const n = normName(e.name); if (n) { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(e); }
  }
  const rows = [];
  for (const c of args.cells) {
    const row = {
      key: "r" + c.rowNo, rowNo: c.rowNo, status: "", code: "", message: "", handle: "", name: "", slot: "", end: "", old: "", oldState: "", expectProposed: "",
      yearAssumed: false, assigned: false, warnings: [], replaceable: false,
      raw: { name: cleanText(c.name, RAW_SHOW), handle: cleanText(c.handle, RAW_SHOW), date: cleanText(c.date, RAW_SHOW), time: cleanText(c.time, RAW_SHOW), end: cleanText(c.end, 12), people: cleanText(c.people, 4) }
    };
    const finish = (status, code) => { row.status = status; row.code = code || ""; row.message = code ? (ERR_TEXT[code] || "") : ""; rows.push(row); };
    const v = parseVisit(c, todayK, opts);
    if (!v.ok && (v.code === "blank" || v.code === "tbd")) { finish("skipped", "no-date"); row.message = "No date yet"; continue; }
    if (!v.ok && v.code === "cancel") { finish("skipped", "cancel"); continue; }
    /* who is it */
    let entry = null, why = "";
    const asg = Object.prototype.hasOwnProperty.call(assign, String(c.rowNo)) ? assign[String(c.rowNo)] : undefined;
    if (asg !== undefined) {
      row.assigned = true;
      if (asg === "skip") { finish("skipped", "assigned-skip"); continue; }
      const e = byHandle.get(bare(asg));
      if (e && e.choice === "accept") entry = e; else why = "assign-invalid";
    } else {
      const h = ciHandle(c.handle);
      if (h) { const e = byHandle.get(bare(h)); if (e) entry = e; }
      if (!entry) {
        const n = normName(c.name), list = n ? byName.get(n) || [] : [];
        if (list.length === 1) entry = list[0]; else if (list.length > 1) why = "ambiguous_match";
        else if (h || n) why = "not-listed"; else why = "no-creator";
      }
    }
    if (!entry) { finish("error", why); continue; }
    row.handle = entry.handle; row.name = cleanText(entry.name, 80);
    if (entry.choice !== "accept") { finish("error", "not-accepted"); continue; }
    if (!v.ok) { finish(v.code === "no-time" ? "skipped" : "error", v.code); continue; }
    row.slot = v.slot; row.end = v.end; row.yearAssumed = !!v.yearAssumed;
    if (v.yearAssumed) row.warnings.push("year-assumed");
    if (v.slot <= nowK) { finish("error", "past"); continue; }
    if (v.slot > maxK) { finish("error", "too-far"); continue; }
    if (v.slot < minK) row.warnings.push("under-24h");
    if (typeof args.visitWindow === "function" && args.visitWindow(v.slot) === false) row.warnings.push("outside-hours");
    const stored = SLOT_RE.test(entry.slot || "") ? entry.slot : "";
    row.old = stored; row.oldState = entry.slotState || "";
    row.expectProposed = entry.slotState === "brand_requested" && SLOT_RE.test(entry.slotProposed || "") ? entry.slotProposed : "";
    if (stored === v.slot) { finish("unchanged"); continue; }
    if (!stored) { finish("new"); continue; }
    const why2 = ANSWERED.indexOf(entry.slotState) !== -1 ? "accepted" : entry.slotBy === "brand" ? "brand-set" : entry.openChange ? "open-change" : "";
    if (why2) { row.replaceable = true; row.conflict = why2; finish("conflict"); row.message = "The brand already answered or set this time. Tick the row to replace it and ask the brand again."; continue; }
    finish("changed");
  }
  /* the same creator in several rows */
  const groups = new Map();
  for (const r of rows) if (r.handle && ["new", "changed", "conflict", "unchanged"].indexOf(r.status) !== -1) { const k = bare(r.handle); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    if (g.every((r) => r.slot === g[0].slot)) {
      g.slice(1).forEach((r) => { r.status = "skipped"; r.code = "duplicate-same"; r.message = "Same creator and time as an earlier row"; });
    } else g.forEach((r) => { r.status = "error"; r.code = "duplicate-different"; r.message = ERR_TEXT["duplicate-different"]; r.replaceable = false; });
  }
  /* caps: at most 50 proposed times per run, 50 conflicts listed for a decision */
  let applicable = 0, conflicts = 0;
  for (const r of rows) {
    if (r.status === "new" || r.status === "changed") { if (++applicable > MAX_APPLY) { r.status = "deferred"; r.code = "over-cap"; r.message = "Over the " + MAX_APPLY + " per run limit. Run the sync again after applying."; } }
    else if (r.status === "conflict") { if (++conflicts > MAX_CONFLICTS) { r.status = "deferred"; r.code = "over-cap"; r.message = "Over the limit. Run the sync again."; r.replaceable = false; } }
  }
  const counts = { new: 0, changed: 0, unchanged: 0, conflict: 0, error: 0, skipped: 0, deferred: 0 };
  rows.forEach((r) => { counts[r.status]++; });
  return { rows, counts };
}

/* the roster the matcher reads: from campaign-select's summary() and a name lookup. Names stay in memory only. */
function rosterFromSummary(summary, nameOf) {
  if (!summary || !summary.hasLink || !summary.hasSnapshot) return { ok: false, code: "no-list", message: msg("no-list") };
  if (["sent", "change_requested"].indexOf(summary.state) === -1) return { ok: false, code: "not-sent", message: msg("not-sent") };
  const items = (summary.decisions || []).map((d) => ({
    handle: String(d.handle || ""), name: nameOf ? String(nameOf(bare(d.handle)) || "") : "", choice: d.choice,
    slot: d.slot || "", slotBy: d.slotBy || "", slotState: d.slotState || "", slotProposed: d.slotProposed || "",
    openChange: !!(d.change && d.change.status === "requested")
  }));
  return { ok: true, items };
}

/* The soft "outside visit hours" warning. `doc` is the saved visit details of the campaign (proposal, state). Returns a
   function slot -> true (inside) or false (a closed day, no hours that day, before the first or after the last start, or inside a break),
   or null when there is nothing usable to compare with. Never blocks anything. */
function windowFromProposal(doc) {
  const p = doc && isObj(doc.proposal) ? doc.proposal : null;
  if (!p || ["sent", "change_requested", "confirmed"].indexOf(doc.state) === -1 || !isObj(p.hours) || !isObj(p.hours.groups)) return null;
  const S = require("./visit-slots.js"), V = require("./visit-hours.js");
  return (slot) => {
    if (!SLOT_RE.test(slot)) return true;
    const day = slot.slice(0, 10);
    try {
      if (S.closedWhy(p, day)) return false;
      const g = S.groupFor(p, day);
      if (!g) return false;
      const m = V.toMin(slot.slice(11)), s = V.toMin(g.start), l = V.toMin(g.last), dur = Number(p.visitMin) || 60;
      if (m < s || m > l) return false;
      return !(g.breaks || []).some((b) => !(m + dur <= V.toMin(b.start) || m >= V.toMin(b.end)));
    } catch (e) { return true; }
  };
}

/* ================= 5. signed preview token ================= */
const b64 = (buf) => Buffer.from(buf).toString("base64url");
function signKey(secret) { return crypto.createHmac("sha256", String(secret)).update("sheet-sync|v1").digest(); }
function signToken(secret, payload) {
  const body = b64(JSON.stringify(payload));
  return body + "." + b64(crypto.createHmac("sha256", signKey(secret)).update(body).digest());
}
function verifyToken(secret, token, nowMs) {
  if (typeof token !== "string" || token.length > 60000) return null;
  const i = token.indexOf(".");
  if (i < 1 || token.indexOf(".", i + 1) !== -1) return null;
  const body = token.slice(0, i), sig = Buffer.from(token.slice(i + 1), "base64url");
  const want = crypto.createHmac("sha256", signKey(secret)).update(body).digest();
  if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch (e) { return null; }
  if (!isObj(p) || p.v !== 1 || !Array.isArray(p.rows) || typeof p.exp !== "number" || p.exp < nowMs) return null;
  return p;
}

/* ================= 6. the module: routes, settings, apply, undo ================= */
function createSheetSync(deps) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const fetchImpl = deps.fetchImpl || ((u, o) => fetch(u, o));
  const limiter = deps.rateLimiter || require("./booking-routes.js").rateLimiter;
  const lPreview = limiter({ windowMs: 60000, max: 5 }), lApply = limiter({ windowMs: 60000, max: 3 }), lUndo = limiter({ windowMs: 60000, max: 3 }), lSettings = limiter({ windowMs: 60000, max: 10 });
  const lHeader = limiter({ windowMs: 60000, max: 8 });
  const applying = new Set();
  let indexed = false;

  const actorOf = (req) => String((req.session && req.session.email) || "").slice(0, 120);
  const secretOf = () => { const s = deps.secret ? deps.secret() : null; return typeof s === "string" && s.length >= 16 ? s : null; };
  function sameOrigin(req) {
    const o = req.get("origin");
    if (o) { try { return new URL(o).host === req.get("host"); } catch (e) { return false; } }
    return req.get("sec-fetch-site") === "same-origin";
  }
  const fail = (res, status, code, text, extra) => res.status(status).json(Object.assign({ ok: false, code, error: text || msg(code) }, extra || {}));

  async function cols() {
    const c = await deps.collections();
    if (!c) return null;
    if (!indexed) {
      indexed = true;
      try { await c.runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); } catch (e) { indexed = false; log.error("sheet sync index failed"); }
    }
    return c;
  }

  const settingsView = (s) => s ? {
    connected: true, tail: String(s.sheetId || "").slice(-4), gid: s.gid, tabName: s.tabName || "", headerRow: s.mapping && s.mapping.headerRow,
    mapping: s.mapping, published: !!s.published, lastRun: s.lastRun || null
  } : { connected: false };

  /* read the sheet and build the rows (shared by preview and by apply's re-read) */
  async function compute(campaignId, set, assign) {
    const roster = await deps.roster(campaignId);
    if (!roster || !roster.ok) throw new SyncError((roster && roster.code) || "no-list", (roster && roster.message) || msg("no-list"), 409);
    const records = await readSheet(fetchImpl, set);
    const m = set.mapping, hdr = records[m.headerRow - 1] || [];
    const res = resolveMapping(hdr, m);
    if (!res.ok) throw new SyncError(res.code, res.message, 409);
    const cells = extractRows(records, m.headerRow, res.cols);
    let win = deps.visitWindow ? (slot) => deps.visitWindow(campaignId, slot) : null;
    if (deps.visitDetails) {
      /* the brand's saved visit hours, when there are any; a read that fails only means no warning */
      try { const w = windowFromProposal(await deps.visitDetails(campaignId)); if (w) win = w; } catch (e) { /* no warning */ }
    }
    const built = buildRows({ cells, roster: roster.items, assign, nowMs: now(), opts: { combined: !!m.combined }, visitWindow: win });
    return Object.assign(built, { moved: res.moved });
  }

  const tokenRows = (rows) => rows.filter((r) => r.status === "new" || r.status === "changed" || r.status === "conflict")
    .map((r) => ({ k: r.key, r: r.rowNo, h: r.handle, s: r.slot, e: r.old, ep: r.expectProposed, cf: r.status === "conflict" ? 1 : 0, as: r.assigned ? 1 : 0 }));

  function route(handler, o) {
    return deps.requireStaff(async (req, res) => {
      try {
        res.set("Cache-Control", "no-store");
        if (req.method !== "GET" && !sameOrigin(req)) return fail(res, 403, "origin", "That request did not come from this site.");
        if (o && o.limit && !o.limit("ss|" + actorOf(req))) { res.set("Retry-After", "60"); return fail(res, 429, "rate", "Too many requests. Please wait a minute and try again."); }
        if (!deps.MONGODB_URI) return fail(res, 503, "no-db", "Database not configured on the server yet.");
        const id = String(req.params.id || "");
        if (!ID_RE.test(id)) return fail(res, 404, "no-campaign", "No such campaign.");
        if (deps.campaignExists && !(await deps.campaignExists(id))) return fail(res, 404, "no-campaign", "No such campaign.");
        const c = await cols();
        if (!c) return fail(res, 503, "no-db", "Database not configured on the server yet.");
        return await handler(req, res, id, c);
      } catch (err) {
        if (err instanceof SyncError) return fail(res, err.status, err.code, err.message);
        log.error("sheet sync route failed:", err && err.code ? String(err.code) : "error");
        return fail(res, 502, "failed", "Could not complete the sheet sync.");
      }
    });
  }

  function mount(app) {
    const base = "/api/campaign-dash/:id/sheet-sync";

    app.get(base + "/settings", route(async (req, res, id, c) => {
      const s = await c.settings.findOne({ _id: id });
      res.json({ ok: true, settings: settingsView(s) });
    }));

    app.put(base + "/settings", route(async (req, res, id, c) => {
      const b = isObj(req.body) ? req.body : {};
      if (Object.keys(b).some((k) => ["link", "tabName", "mapping"].indexOf(k) === -1)) return fail(res, 400, "bad-request", "That request was not understood.");
      const old = await c.settings.findOne({ _id: id });
      let ref = old ? { id: old.sheetId, published: !!old.published, gid: old.gid } : null;
      if (b.link !== undefined) { const p = parseLink(b.link); if (!p.ok) return fail(res, 400, p.code, p.message); ref = { id: p.id, published: p.published, gid: p.gid }; }
      if (!ref) return fail(res, 400, "no-settings", "Paste the link of the tab first.");
      const v = validateMapping(b.mapping !== undefined ? b.mapping : old && old.mapping);
      if (!v.ok) return fail(res, 400, v.code, v.message);
      const doc = { sheetId: ref.id, published: ref.published, gid: ref.gid, tabName: b.tabName !== undefined ? cleanText(b.tabName, 60) : (old && old.tabName) || "", mapping: v.mapping,
        updatedAt: new Date(now()).toISOString(), updatedBy: actorOf(req), lastRun: (old && old.lastRun) || null };
      await c.settings.updateOne({ _id: id }, { $set: doc }, { upsert: true });
      res.json({ ok: true, settings: settingsView(doc) });
    }, { limit: lSettings }));

    app.delete(base + "/settings", route(async (req, res, id, c) => {
      await c.settings.deleteOne({ _id: id });
      res.json({ ok: true, settings: settingsView(null) });
    }, { limit: lSettings }));

    /* The first rows of the tab as plain text, for choosing the header row and the columns. Nothing is stored; the answer is
       for the staff member's screen only. Same read as preview (hardened fetch, row and column caps), same gate. */
    app.post(base + "/header-rows", route(async (req, res, id, c) => {
      const b = isObj(req.body) ? req.body : {};
      if (Object.keys(b).some((k) => k !== "link")) return fail(res, 400, "bad-request", "That request was not understood.");
      let ref;
      if (b.link !== undefined) { const p = parseLink(b.link); if (!p.ok) return fail(res, 400, p.code, p.message); ref = { sheetId: p.id, published: p.published, gid: p.gid }; }
      else { const set = await c.settings.findOne({ _id: id }); if (!set) return fail(res, 409, "no-settings"); ref = { sheetId: set.sheetId, published: !!set.published, gid: set.gid }; }
      const records = await readSheet(fetchImpl, ref);
      const rows = records.slice(0, HEADER_ROWS_SHOWN).map((r) => r.map((x) => cleanText(x, HEADER_CELL_SHOW)));
      const used = rows.reduce((n, r) => Math.max(n, r.length), 0);
      res.json({ ok: true, rows, columns: used, tail: ref.sheetId.slice(-4), gid: ref.gid, shown: rows.length, total: records.length });
    }, { limit: lHeader }));

    app.post(base + "/preview", route(async (req, res, id, c) => {
      const secret = secretOf();
      if (!secret) return fail(res, 503, "no-secret", "Sheet sync is not set up on this server yet.");
      const b = isObj(req.body) ? req.body : {};
      if (Object.keys(b).some((k) => k !== "assign")) return fail(res, 400, "bad-request", "That request was not understood.");
      let assign = {};
      if (b.assign !== undefined) {
        if (!isObj(b.assign) || Object.keys(b.assign).length > 200) return fail(res, 400, "bad-request", "That request was not understood.");
        for (const [k, v] of Object.entries(b.assign)) { if (!/^\d{1,6}$/.test(k) || typeof v !== "string" || v.length > 80) return fail(res, 400, "bad-request", "That request was not understood."); assign[k] = v; }
      }
      const set = await c.settings.findOne({ _id: id });
      if (!set) return fail(res, 409, "no-settings");
      const built = await compute(id, set, assign);
      const runId = crypto.randomBytes(12).toString("hex"), exp = now() + TOKEN_TTL_MS;
      const rows = tokenRows(built.rows);
      const token = signToken(secret, { v: 1, c: id, a: actorOf(req), exp, run: runId, tab: safeTab(set.tabName), sid: String(set.sheetId || ""), gid: String(set.gid || ""), rows });
      res.json({ ok: true, token, expiresAt: new Date(exp).toISOString(), tabName: cleanText(set.tabName, 60), rows: built.rows, counts: built.counts, moved: built.moved, cap: MAX_APPLY });
    }, { limit: lPreview }));

    app.post(base + "/apply", route(async (req, res, id, c) => {
      const secret = secretOf();
      if (!secret) return fail(res, 503, "no-secret", "Sheet sync is not set up on this server yet.");
      const b = isObj(req.body) ? req.body : {};
      const keys = (v) => (Array.isArray(v) && v.length <= 300 && v.every((x) => typeof x === "string" && x.length <= 12) ? new Set(v) : null);
      const replace = b.replace === undefined ? new Set() : keys(b.replace), skip = b.skip === undefined ? new Set() : keys(b.skip);
      if (Object.keys(b).some((k) => ["token", "replace", "skip"].indexOf(k) === -1) || !replace || !skip) return fail(res, 400, "bad-request", "That request was not understood.");
      const tok = verifyToken(secret, b.token, now());
      if (!tok || tok.c !== id || tok.a !== actorOf(req)) return fail(res, 400, "bad-token", "That preview has expired or is not valid. Preview again.");
      const chosen = tok.rows.filter((r) => !skip.has(r.k) && (!r.cf || replace.has(r.k)));
      if (chosen.length > MAX_APPLY) return fail(res, 400, "over-cap", "At most " + MAX_APPLY + " times can be applied at once.");
      if (!chosen.length) return fail(res, 400, "nothing", "Nothing is selected to apply.");
      if (applying.has(id)) return fail(res, 409, "busy", "A sync is already running for this campaign.");
      applying.add(id);
      try {
        const set = await c.settings.findOne({ _id: id });
        if (!set) return fail(res, 409, "no-settings");
        if (tok.sid !== String(set.sheetId || "") || tok.gid !== String(set.gid || "")) return fail(res, 400, "bad-token", "That preview has expired or is not valid. Preview again.");
        const startedAt = new Date(now()).toISOString();
        try { await c.runs.insertOne({ _id: tok.run, campaignId: id, by: actorOf(req), at: startedAt, status: "running", rows: [], expiresAt: new Date(now() + RUN_TTL_DAYS * 86400000) }); }
        catch (err) { if (err && err.code === 11000) return fail(res, 409, "already", "This preview was already applied. Preview again."); throw err; }
        /* R1: read the sheet again; a row goes through only when it still says what staff approved */
        const assign = {}; tok.rows.forEach((r) => { if (r.as) assign[String(r.r)] = r.h; });
        let fresh = null, readErr = null;
        try { fresh = await compute(id, set, assign); } catch (err) { readErr = err; }
        const freshBy = new Map(fresh ? fresh.rows.map((r) => [r.key, r]) : []);
        const results = [], done = [];
        const reason = "Sheet sync " + cleanText(tok.tab, 60);
        for (const r of chosen) {
          const out = { key: r.k, rowNo: r.r, handle: r.h, slot: r.s };
          const f = freshBy.get(r.k);
          if (readErr) { out.result = "sheet_unreadable"; results.push(out); continue; }
          const cls = f && f.status;
          const okClass = r.cf ? ["conflict", "new", "changed"].indexOf(cls) !== -1 : ["new", "changed"].indexOf(cls) !== -1;
          if (!f || f.slot !== r.s || bare(f.handle) !== bare(r.h)) { out.result = "sheet_changed"; results.push(out); continue; }
          if (!okClass || f.old !== r.e) { out.result = "changed_meanwhile"; results.push(out); continue; }
          const w = await deps.schedule(id, r.h, r.s, reason, actorOf(req), r.e, r.ep);
          const st = w && w.status;
          out.result = st === 200 ? "applied" : st === 409 ? "changed_meanwhile" : st === 403 ? "not_accepted" : st === 400 ? "rejected" : "failed";
          if (st === 200) done.push({ h: r.h, before: r.e, after: r.s });
          results.push(out);
        }
        const counts = {}; results.forEach((x) => { counts[x.result] = (counts[x.result] || 0) + 1; });
        await c.runs.updateOne({ _id: tok.run }, { $set: { status: "done", rows: done, counts, doneAt: new Date(now()).toISOString() } });
        /* one batch audit row: counts and a run id, no names, no times, no cell text */
        try { await c.events.insertOne({ at: new Date(now()).toISOString(), campaignId: id, by: actorOf(req), action: "sheet_sync_apply", counts, tabName: safeTab(tok.tab), runId: tok.run, outcome: "done" }); }
        catch (err) { log.error("sheet sync audit write failed"); }
        await c.settings.updateOne({ _id: id }, { $set: { lastRun: { at: startedAt, counts, runId: tok.run } } });
        return res.json({ ok: true, runId: tok.run, counts, results });
      } finally { applying.delete(id); }
    }, { limit: lApply }));

    app.post(base + "/undo", route(async (req, res, id, c) => {
      const b = isObj(req.body) ? req.body : {};
      if (Object.keys(b).some((k) => k !== "runId") || typeof b.runId !== "string" || !/^[a-f0-9]{24}$/.test(b.runId)) return fail(res, 400, "bad-request", "That request was not understood.");
      const run = await c.runs.findOne({ _id: b.runId });
      if (!run || run.campaignId !== id || run.status !== "done") return fail(res, 404, "no-run", "No such sync run, or it is older than " + RUN_TTL_DAYS + " days.");
      if (applying.has(id)) return fail(res, 409, "busy", "A sync is already running for this campaign.");
      if (run.undoneAt) return fail(res, 409, "already", "This sync was already undone.");
      applying.add(id);
      try {
        const roster = await deps.roster(id);
        const byH = new Map((roster && roster.ok ? roster.items : []).map((e) => [bare(e.handle), e]));
        const results = [];
        for (const r of run.rows || []) {
          const out = { handle: r.h, restored: r.before };
          const e = byH.get(bare(r.h));
          if (e && (ANSWERED.indexOf(e.slotState) !== -1 || e.openChange)) { out.result = "answered_not_undone"; results.push(out); continue; }
          const w = await deps.schedule(id, r.h, r.before || "", "Undo sheet sync", actorOf(req), r.after, undefined);
          out.result = w && w.status === 200 ? "undone" : w && w.status === 409 ? "changed_since" : "failed";
          results.push(out);
        }
        const counts = {}; results.forEach((x) => { counts[x.result] = (counts[x.result] || 0) + 1; });
        /* claim the run only after the work is done, so a failure part-way can be retried */
        const claim = await c.runs.updateOne({ _id: run._id, undoneAt: { $exists: false } }, { $set: { undoneAt: new Date(now()).toISOString(), undoneBy: actorOf(req) } });
        if (!claim || claim.matchedCount !== 1) return fail(res, 409, "already", "This sync was already undone.");
        try { await c.events.insertOne({ at: new Date(now()).toISOString(), campaignId: id, by: actorOf(req), action: "sheet_sync_undo", counts, runId: run._id, outcome: "done" }); }
        catch (err) { log.error("sheet sync audit write failed"); }
        return res.json({ ok: true, counts, results });
      } finally { applying.delete(id); }
    }, { limit: lUndo }));
  }

  return { mount, compute, readSheet: (set) => readSheet(fetchImpl, set) };
}

/* the body parser for these routes: small, before the global 10 MB one (server.js) */
function bodyParser(express) {
  const p = express.json({ limit: "64kb" });
  return (req, res, next) => p(req, res, (err) => {
    if (!err) return next();
    res.status(err.type === "entity.too.large" ? 413 : 400).json({ ok: false, error: "That request could not be read." });
  });
}

module.exports = {
  createSheetSync, bodyParser, windowFromProposal, parseLink, readSheet, parseCsv, parseDate, parseTime, splitDateTime, parseVisit, validateMapping, resolveMapping, extractRows,
  buildRows, rosterFromSummary, signToken, verifyToken, ciHandle, SyncError, MAX_ROWS, MAX_COLS, MAX_APPLY, TOKEN_TTL_MS
};
