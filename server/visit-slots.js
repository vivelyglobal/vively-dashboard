"use strict";
/* ===================================================================
   Slot generator: turns a CONFIRMED-or-proposed visit-hours value (server/visit-hours.js) into the
   lines staff paste into "Visit date and time slots" of the website listing. Pure: no database, no
   network, no clock of its own (the caller passes `now`).

   Rules (all pinned by tests/visit-slots.test.mjs):
     - window: 14 days, counted from `from` (the approval day, KST). Never a rolling "forever".
     - a day is closed when ANY of these holds: a weekly rule, a monthly nth-weekday rule, a one-time /
       monthly / yearly date, or a holiday the owner picked (server/korean-holidays.js).
       A closed day never has slots, even inside a break-free window.
     - starts run from the group's start to its last start in `stepMin` steps; a start is dropped when
       the visit (visitMin) overlaps a break (the visit may end after the last start).
     - times in the past (Korean time, `now`) are dropped.
     - caps are the website's own and are NOT raised: 120 timed slots. Days are added whole, in date
       order; the first day that would not fit stops the run (a day is never cut in half). The result
       says which date it stopped before and how many generated slots were left out.
     - creators' already booked slots (`keep`) are always kept and count toward the cap.
     - how many creators at once is recorded by the owner but the website does not count it: it is not
       enforced here (the result says so).
   Phase 2: groupFor() is the one place where 임시 영업 periods would take precedence.
   =================================================================== */

const V = require("./visit-hours.js");
const H = require("./korean-holidays.js");

const WINDOW_DAYS = 14;
const MAX_TIMED = 120;
const MAX_DATES = 60;

const dowOf = (day) => (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7; /* Monday = 0 */
const dayCount = (day) => new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7), 0)).getUTCDate();

function ruleCloses(r, day) {
  if (dowOf(day) !== r.dow) return false;
  if (r.freq === "weekly") return true;
  const d = +day.slice(8);
  if (r.nth === 5) return d + 7 > dayCount(day); /* the last such weekday of the month */
  return Math.ceil(d / 7) === r.nth;
}
function dateCloses(x, day) {
  if (x.kind === "once") return x.date === day;
  if (x.kind === "monthly") return x.date.slice(8) === day.slice(8); /* months without that day are skipped */
  return x.date.slice(5) === day.slice(5); /* yearly; Feb 29 only in a leap year */
}
/* why a day is closed, or "" */
function closedWhy(value, day, rows) {
  const c = value.closed;
  if (!c || c.has !== "yes") return "";
  if (c.rules.some((r) => ruleCloses(r, day))) return "rule";
  if (c.dates.some((x) => dateCloses(x, day))) return "date";
  if (H.on(day, rows).some((row) => H.closes(row, c.holidays))) return "holiday";
  return "";
}
/* the hours group for a day, or null (phase 2: a temporary period would be looked up first) */
function groupFor(value, day) {
  const h = value.hours, dow = dowOf(day);
  const id = h.mode === "all" ? "a" : h.mode === "wk" ? (dow < 5 ? "wd" : "we") : "d" + dow;
  return h.groups[id] || null;
}
/* the start times of one day, "HH:MM" */
function startsOf(value, g) {
  const out = [], s = V.toMin(g.start), l = V.toMin(g.last), dur = value.visitMin;
  const br = g.breaks.map((b) => [V.toMin(b.start), V.toMin(b.end)]);
  for (let m = s; m <= l; m += V.stepOf(value)) if (!br.some((b) => !(m + dur <= b[0] || m >= b[1]))) out.push(V.hhmm(m));
  return out;
}

/* opts: { from:"YYYY-MM-DD" (KST), now: ms, keep:["YYYY-MM-DDTHH:MM"], holidayRows (tests), days }.
   Returns { slots, openDates, from, to, coveredThrough, stoppedBefore, droppedCount, capReached,
             closedDays:[{date, why}], holidayTableEnd, warnings:[...], keptCount, capacityNote } */
function generate(value, opts) {
  const now = opts.now === undefined ? Date.now() : opts.now;
  const from = opts.from, rows = opts.holidayRows;
  const days = opts.days || WINDOW_DAYS;
  /* the website copy list keeps its own cap; only the booking-rule derivation passes a larger one */
  const cap = Number.isInteger(opts.maxTimed) && opts.maxTimed > 0 ? opts.maxTimed : MAX_TIMED;
  const nowKst = new Date(now + 9 * 3600e3).toISOString().slice(0, 16); /* "YYYY-MM-DDTHH:MM" */
  const to = V.addDays(from, days - 1);
  const keepRaw = (Array.isArray(opts.keep) ? opts.keep : []).filter((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) && s > nowKst);
  const kept = Array.from(new Set(keepRaw)).sort().slice(0, cap);
  const slots = new Set(kept);
  const result = { slots: [], from, to, coveredThrough: "", stoppedBefore: "", droppedCount: 0, capReached: false, closedDays: [], keptCount: kept.length, warnings: [], holidayTableEnd: "" };
  let stopped = false;
  for (let i = 0; i < days; i++) {
    const day = V.addDays(from, i);
    const why = closedWhy(value, day, rows);
    if (why) { result.closedDays.push({ date: day, why }); continue; }
    const g = groupFor(value, day);
    if (!g) continue;
    const todays = startsOf(value, g).map((t) => day + "T" + t).filter((s) => s > nowKst && !slots.has(s));
    if (stopped) { result.droppedCount += todays.length; continue; }
    if (slots.size + todays.length > cap) {
      stopped = true; result.capReached = true; result.stoppedBefore = day; result.droppedCount += todays.length;
      continue;
    }
    todays.forEach((s) => slots.add(s));
    result.coveredThrough = day;
  }
  if (!stopped) result.coveredThrough = to;
  else { /* the last whole day that made it in */ result.coveredThrough = V.addDays(result.stoppedBefore, -1); }
  result.slots = Array.from(slots).sort();
  result.openDates = Array.from(new Set(result.slots.map((s) => s.slice(0, 10))));
  if (result.openDates.length > MAX_DATES) result.warnings.push("more than " + MAX_DATES + " dates");
  /* how far the holiday table can be trusted */
  const yrs = rows ? null : H.YEARS;
  const through = yrs ? H.coveredThrough(+from.slice(0, 4)) : "";
  result.holidayTableEnd = through;
  result.holidayVerifiedThrough = yrs ? H.verifiedThrough(+from.slice(0, 4)) : "";
  if (value.closed && value.closed.has === "yes" && (value.closed.holidays.all || value.closed.holidays.picks.length || value.closed.holidays.provisional) && yrs && (!through || to > through)) {
    result.warnings.push("holiday table is complete only through " + (through || "(not at all for this year)") + "; holidays after that day were NOT applied (설날, 부처님오신날, 추석, 대체공휴일, 임시공휴일 are added by staff)");
  }
  /* F2: holiday closures were asked for, but the window touches days not covered by VERIFIED data */
  const wantsHol = value.closed && value.closed.has === "yes" && (value.closed.holidays.all || value.closed.holidays.picks.length || value.closed.holidays.provisional);
  if (wantsHol && yrs && (!result.holidayVerifiedThrough || to > result.holidayVerifiedThrough)) {
    result.holidayUnverified = true;
    const bad = [];
    for (let y = +from.slice(0, 4); y <= +to.slice(0, 4); y++) { const Y = H.YEARS[y]; if (!Y) bad.push(y + " (no data)"); else if (Y.verified !== true) bad.push(y + " (not checked against KASI: " + Y.source + ")"); }
    result.warnings.push("UNVERIFIED HOLIDAY DATA for " + bad.join("; ") + ". Holidays in this window may be missing or wrong. Check each date against KASI 월력요항 before pasting these slots.");
  }
  result.capacityNote = "The website does not count how many creators book the same time, so the owner's \"" + value.capacity + " at a time\" is not enforced.";
  return result;
}

module.exports = { generate, closedWhy, groupFor, startsOf, ruleCloses, dateCloses, dowOf, WINDOW_DAYS, MAX_TIMED, MAX_DATES };
