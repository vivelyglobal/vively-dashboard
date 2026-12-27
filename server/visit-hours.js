"use strict";
/* ===================================================================
   Brand visit information ("방문 정보"): the proposal's shape and its checks. Pure code.

   The brand writes this with only its link (no login), so EVERY value is checked here and the
   page's own checks are a convenience. Rules:
     - an allow-list at every level: an unknown key rejects the whole body
     - types, enums, ranges and counts are exact; strings have length caps; control characters are
       removed; "<" and ">" are removed (a note is later shown as plain text only, never as HTML)
     - times are "HH:MM" on a 5-minute grid (the page offers 30 minutes)
     - status, dates sent, version and anything else the server owns are NOT part of the body
     - the cleaned value is returned; the raw body is never stored

   Phase 2 (not built): add `temps` (임시 영업 periods) as one more section in SECTIONS and one more
   case in slotGroupFor() in visit-slots.js. 격주 was dropped for good: FREQS has no such value.
   =================================================================== */

const H = require("./korean-holidays.js");

const SCHEMA = 1;
const FREQS = ["weekly", "monthly"];
const DATE_KINDS = ["once", "monthly", "yearly"];
const MODES = ["all", "wk", "day"];
const STEPS = [30, 60];
const RESERVE = ["need", "walk"];
const GROUP_IDS = ["a", "wd", "we", "d0", "d1", "d2", "d3", "d4", "d5", "d6"];
const MAX = { rules: 7, dates: 30, breaks: 3, name: 60, address: 120, directions: 200, notes: 300, label: 20, capacity: 20, companions: 3 };
const VISIT_MINUTES = [30, 60, 90, 120, 150, 180];
/* optional rest between two visits (minutes, 5-minute grid). When present, the next start is visitMin + gapMin after the last one;
   when absent hours.stepMin decides, exactly as before. */
const MAX_GAP = 30;
/* the distance between two start times (one definition, used by the checks and by the slot generator) */
const stepOf = (v) => (Number.isInteger(v.gapMin) ? v.visitMin + v.gapMin : v.hours.stepMin);
const BODY_LIMIT = "8kb";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
/* control characters, plus zero-width and bidirectional marks that can hide or reverse text (U+200B-200F, 202A-202E, 2060-2069, FEFF) */
const ctl = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
/* text that may one day go to a sheet or CSV: a leading = + - @ (or tab, CR) is made inert with a leading apostrophe */
const safeCell = (v) => { const s = String(v == null ? "" : v); return /^[=+\-@\t\r]/.test(s) ? "'" + s : s; };
/* text: control characters and angle brackets out, runs of spaces kept, trimmed, capped */
const clean = (v, max, multiline) => {
  let s = String(v).replace(/\r\n?/g, "\n").replace(ctl, "").replace(/[<>]/g, "");
  if (!multiline) s = s.replace(/\s*\n\s*/g, " ");
  return s.trim().slice(0, max);
};
const keysOnly = (o, allowed) => Object.keys(o).every((k) => allowed.indexOf(k) !== -1);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const toMin = (s) => { const m = /^(\d{2}):(\d{2})$/.exec(s); return m ? +m[1] * 60 + +m[2] : NaN; };
const hhmm = (m) => { const h = Math.floor(m / 60), mm = m % 60; return (h < 10 ? "0" : "") + h + ":" + (mm < 10 ? "0" : "") + mm; };
const realDay = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
/* KST calendar day of a time in ms */
const kstDay = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400e3).toISOString().slice(0, 10);
const addMonths = (day, n) => { const d = new Date(day + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };

/* the groups an owner must fill in, given the mode and the weekly closed days.
   Returns { needed:[ids], allClosed:bool } */
function neededGroups(mode, weeklyClosed) {
  const closed = (i) => weeklyClosed.indexOf(i) !== -1;
  const open = [0, 1, 2, 3, 4, 5, 6].filter((i) => !closed(i));
  if (!open.length) return { needed: [], allClosed: true };
  if (mode === "all") return { needed: ["a"], allClosed: false };
  if (mode === "wk") return { needed: [open.some((i) => i < 5) ? "wd" : null, open.some((i) => i >= 5) ? "we" : null].filter(Boolean), allClosed: false };
  return { needed: open.map((i) => "d" + i), allClosed: false };
}

/* Each section validates its own part and returns the cleaned part. `E(path, text)` records an error. */
function checkPlace(p, E) {
  if (!isObj(p) || !keysOnly(p, ["name", "address", "reserve", "directions"])) { E("place", "bad shape"); return null; }
  const out = { name: "", address: "", reserve: "", directions: "" };
  if (typeof p.name !== "string") E("place.name", "text"); else { out.name = clean(p.name, MAX.name); if (!out.name) E("place.name", "required"); if (p.name.length > MAX.name * 3) E("place.name", "too long"); }
  if (p.address !== undefined && typeof p.address !== "string") E("place.address", "text"); else out.address = clean(p.address || "", MAX.address);
  if (RESERVE.indexOf(p.reserve) === -1) E("place.reserve", "choice"); else out.reserve = p.reserve;
  if (p.directions !== undefined && typeof p.directions !== "string") E("place.directions", "text"); else out.directions = clean(p.directions || "", MAX.directions, true);
  [["address", MAX.address], ["directions", MAX.directions]].forEach((f) => { if (typeof p[f[0]] === "string" && p[f[0]].length > f[1] * 3) E("place." + f[0], "too long"); });
  return out;
}

function checkClosed(c, E, today) {
  const empty = { has: "no", rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] };
  if (!isObj(c) || !keysOnly(c, ["has", "rules", "holidays", "dates"])) { E("closed", "bad shape"); return empty; }
  if (c.has !== "yes" && c.has !== "no") { E("closed.has", "choice"); return empty; }
  if (c.has === "no") {
    if ((Array.isArray(c.rules) && c.rules.length) || (Array.isArray(c.dates) && c.dates.length)) E("closed", "closed days given but has is no");
    return empty;
  }
  const out = { has: "yes", rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] };
  if (!Array.isArray(c.rules) || c.rules.length > MAX.rules) E("closed.rules", "at most " + MAX.rules);
  else c.rules.forEach((r, i) => {
    if (!isObj(r) || !keysOnly(r, ["freq", "nth", "dow"])) return E("closed.rules." + i, "bad shape");
    if (FREQS.indexOf(r.freq) === -1) return E("closed.rules." + i + ".freq", "choice");
    if (!Number.isInteger(r.dow) || r.dow < 0 || r.dow > 6) return E("closed.rules." + i + ".dow", "0 to 6");
    let nth = null;
    if (r.freq === "monthly") { if (!Number.isInteger(r.nth) || r.nth < 1 || r.nth > 5) return E("closed.rules." + i + ".nth", "1 to 5"); nth = r.nth; }
    else if (r.nth !== null && r.nth !== undefined) return E("closed.rules." + i + ".nth", "weekly has no nth");
    if (out.rules.some((o) => o.freq === r.freq && o.dow === r.dow && o.nth === nth)) return E("closed.rules." + i, "duplicate");
    out.rules.push({ freq: r.freq, nth, dow: r.dow });
  });
  const h = c.holidays;
  if (!isObj(h) || !keysOnly(h, ["all", "onlyDay", "provisional", "picks"]) || typeof h.all !== "boolean" || typeof h.onlyDay !== "boolean" || typeof h.provisional !== "boolean" || !Array.isArray(h.picks) || h.picks.length > H.NAMES.length) E("closed.holidays", "bad shape");
  else {
    const seen = [];
    h.picks.forEach((n) => { if (H.NAMES.indexOf(n) === -1 || seen.indexOf(n) !== -1) E("closed.holidays.picks", "unknown or repeated name"); else seen.push(n); });
    out.holidays = { all: h.all, onlyDay: h.onlyDay, provisional: h.provisional, picks: H.NAMES.filter((n) => seen.indexOf(n) !== -1) };
  }
  const horizon = addMonths(today, 24);
  if (!Array.isArray(c.dates) || c.dates.length > MAX.dates) E("closed.dates", "at most " + MAX.dates);
  else c.dates.forEach((d, i) => {
    const p = "closed.dates." + i;
    if (!isObj(d) || !keysOnly(d, ["kind", "date", "label"])) return E(p, "bad shape");
    if (DATE_KINDS.indexOf(d.kind) === -1) return E(p + ".kind", "choice");
    if (!realDay(d.date) || d.date < "2020-01-01" || d.date > horizon) return E(p + ".date", "not a real date in range");
    if (d.kind === "once" && d.date < today) return E(p + ".date", "in the past");
    if (d.label !== undefined && typeof d.label !== "string") return E(p + ".label", "text");
    if (typeof d.label === "string" && d.label.length > MAX.label * 3) return E(p + ".label", "too long");
    const key = d.kind === "once" ? d.date : d.kind === "monthly" ? d.date.slice(8) : d.date.slice(5);
    if (out.dates.some((o) => o.kind === d.kind && (o.kind === "once" ? o.date : o.kind === "monthly" ? o.date.slice(8) : o.date.slice(5)) === key)) return E(p, "duplicate");
    out.dates.push({ kind: d.kind, date: d.date, label: clean(d.label || "", MAX.label) });
  });
  return out;
}

function checkGroup(g, id, E, step) {
  const p = "hours.groups." + id;
  if (!isObj(g) || !keysOnly(g, ["start", "last", "breaks"])) { E(p, "bad shape"); return null; }
  const out = { start: "", last: "", breaks: [] };
  const t = (v, path, maxMin) => {
    if (typeof v !== "string" || !TIME_RE.test(v)) { E(path, "HH:MM"); return NaN; }
    const m = toMin(v);
    if (m % 5 !== 0 || m > maxMin) { E(path, "5-minute grid, up to " + hhmm(maxMin)); return NaN; }
    return m;
  };
  const s = t(g.start, p + ".start", 23 * 60 + 55), l = t(g.last, p + ".last", 23 * 60 + 55);
  if (Number.isNaN(s) || Number.isNaN(l)) return null;
  if (l < s) { E(p + ".last", "before start"); return null; }
  out.start = hhmm(s); out.last = hhmm(l);
  if (!Array.isArray(g.breaks) || g.breaks.length > MAX.breaks) { E(p + ".breaks", "at most " + MAX.breaks); return out; }
  const done = [];
  g.breaks.forEach((b, k) => {
    const bp = p + ".breaks." + k;
    if (!isObj(b) || !keysOnly(b, ["start", "end"])) return E(bp, "bad shape");
    const bs = t(b.start, bp + ".start", 24 * 60), be = t(b.end, bp + ".end", 24 * 60);
    if (Number.isNaN(bs) || Number.isNaN(be)) return;
    if (be <= bs) return E(bp, "end before start");
    if (bs <= s || be > Math.max(l, s)) return E(bp, "outside the start window");
    if (done.some((o) => !(o[1] <= bs || be <= o[0]))) return E(bp, "overlaps another break");
    done.push([bs, be]);
    out.breaks.push({ start: hhmm(bs), end: be === 1440 ? "24:00" : hhmm(be) });
  });
  return out;
}

function checkHours(h, closed, E) {
  const empty = { mode: "all", stepMin: 30, groups: {} };
  if (!isObj(h) || !keysOnly(h, ["mode", "stepMin", "groups"])) { E("hours", "bad shape"); return empty; }
  if (MODES.indexOf(h.mode) === -1) { E("hours.mode", "choice"); return empty; }
  if (STEPS.indexOf(h.stepMin) === -1) { E("hours.stepMin", "30 or 60"); return empty; }
  if (!isObj(h.groups) || !keysOnly(h.groups, GROUP_IDS)) { E("hours.groups", "bad shape"); return empty; }
  const weekly = closed.has === "yes" ? closed.rules.filter((r) => r.freq === "weekly").map((r) => r.dow) : [];
  const need = neededGroups(h.mode, weekly);
  if (need.allClosed) E("hours", "every weekday is closed");
  const out = { mode: h.mode, stepMin: h.stepMin, groups: {} };
  GROUP_IDS.forEach((id) => {
    const g = h.groups[id];
    if (g === undefined || g === null) { if (need.needed.indexOf(id) !== -1) E("hours.groups." + id, "required"); return; }
    /* a group that the mode does not use is not stored */
    if (need.needed.indexOf(id) === -1) return;
    const c = checkGroup(g, id, E, h.stepMin);
    if (c) out.groups[id] = c;
  });
  return out;
}

/* Validates one proposal body. Returns { ok:true, value } or { ok:false, errors:[{path, why}] }.
   `now` is a time in ms (tests pass a fixed one). */
function validate(body, now) {
  const errors = [];
  const E = (path, why) => { if (errors.length < 20) errors.push({ path, why }); };
  const today = kstDay(now === undefined ? Date.now() : now);
  if (!isObj(body) || !keysOnly(body, ["place", "closed", "hours", "capacity", "visitMin", "gapMin", "companions", "notes"])) return { ok: false, errors: [{ path: "", why: "bad shape" }] };
  const place = checkPlace(body.place, E);
  const closed = checkClosed(body.closed, E, today);
  const hours = checkHours(body.hours, closed, E);
  let capacity = null, visitMin = null, companions = null, notes = "", gapMin;
  if (!Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > MAX.capacity) E("capacity", "1 to " + MAX.capacity); else capacity = body.capacity;
  if (VISIT_MINUTES.indexOf(body.visitMin) === -1) E("visitMin", "one of " + VISIT_MINUTES.join(",")); else visitMin = body.visitMin;
  if (body.gapMin !== undefined) { if (!Number.isInteger(body.gapMin) || body.gapMin < 0 || body.gapMin > MAX_GAP || body.gapMin % 5 !== 0) E("gapMin", "0 to " + MAX_GAP + ", 5-minute grid"); else gapMin = body.gapMin; }
  if (!Number.isInteger(body.companions) || body.companions < 0 || body.companions > MAX.companions) E("companions", "0 to " + MAX.companions); else companions = body.companions;
  if (body.notes !== undefined && typeof body.notes !== "string") E("notes", "text"); else if (typeof body.notes === "string" && body.notes.length > MAX.notes * 3) E("notes", "too long"); else notes = clean(body.notes || "", MAX.notes, true);
  /* the visit must fit at least once in every group that is used */
  if (visitMin !== null && !errors.length) {
    Object.keys(hours.groups).forEach((id) => {
      const g = hours.groups[id], s = toMin(g.start), l = toMin(g.last);
      let any = false;
      const stp = stepOf({ visitMin, gapMin, hours });
      for (let m = s; m <= l; m += stp) if (!g.breaks.some((b) => !(m + visitMin <= toMin(b.start) || m >= toMin(b.end)))) { any = true; break; }
      if (!any) E("hours.groups." + id, "no visit fits");
    });
  }
  if (errors.length) return { ok: false, errors };
  const value = { place, closed, hours, capacity, visitMin, companions, notes };
  if (gapMin !== undefined) value.gapMin = gapMin; /* only when given: a proposal written before this field is stored exactly as before */
  return { ok: true, value };
}

/* the largest body the page can send, used by a test */
module.exports = { SCHEMA, MAX_GAP, stepOf, FREQS, DATE_KINDS, MODES, STEPS, GROUP_IDS, MAX, VISIT_MINUTES, BODY_LIMIT, validate, neededGroups, toMin, hhmm, kstDay, addDays, addMonths, realDay, clean, safeCell };
