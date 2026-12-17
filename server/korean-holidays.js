"use strict";
/* ===================================================================
   Korean public holidays: a static, versioned table. No network, no library.

   WHY A TABLE: 설날, 부처님오신날 and 추석 follow the lunar calendar, and the government
   adds 대체공휴일 (substitute holidays) and 임시공휴일 (one-off holidays) at short notice.
   The dashboard cannot look them up at run time, so a person puts them here once a year.

   OFFICIAL SOURCE (the only one to build from): the national calendar published by
   한국천문연구원 (KASI), 월력요항 / 특일 정보, https://www.kasi.re.kr . Do not copy dates from
   a news site, a phone calendar or another app.

   STATUS OF THIS FILE (read this first):
     - The KASI page could not be read in the session that created this file (the page loads its
       data with scripts; no machine-readable list was reachable). So NOTHING below was checked
       against KASI. The two groups are:
         FIXED_SOLAR  holidays fixed by statute on one solar date every year (공휴일에 관한 법률
                      / 대통령령). Rule-derived, not copied from KASI: a person must still confirm
                      them against 월력요항 for each year.
         LUNAR_TODO   설날 (3 days), 부처님오신날, 추석 (3 days): NOT FILLED IN. Leaving them empty
                      is deliberate: no date is guessed.
     - 대체공휴일 and 임시공휴일 are NEVER derived here. Staff add them under STAFF_ADDED
       when the government announces them (kind "substitute" or "provisional").
     - The test "holiday table covers the next 12 months" FAILS until every year in the
       12-month window is marked complete: true. That is on purpose.

   HOW TO UPDATE (once a year, around November, and whenever 임시공휴일 is announced):
     1. Open KASI 월력요항 for the coming year (and 특일 정보 for announced extras).
     2. Add the year under YEARS: one row per day { date: "YYYY-MM-DD", name, part, kind }.
          name  one of NAMES (the exact Korean words below)
          part  "day" for a normal holiday; for 설날 and 추석: "eve", "day", "next"
          kind  "statutory" | "substitute" | "provisional"
          replaces  for kind "substitute": the NAME it replaces (so picking 설날 also closes
                    its substitute day)
     3. Set complete: true when every holiday of the year is present, and verified: true ONLY after
        a person has compared each day with KASI 월력요항 (the coverage test needs both).
     4. Fill source: "KASI 월력요항 <year>, checked by <name> on <date>".
     5. Bump VERSION, run  npm test  and make sure "holiday table covers the next 12 months" passes.
   =================================================================== */

const VERSION = 1;

/* the eleven names an owner can pick (same words as the brand page) */
const NAMES = ["설날", "삼일절", "어린이날", "부처님오신날", "현충일", "광복절", "추석", "개천절", "한글날", "성탄절", "새해 첫날"];
/* holidays that last three days around the day itself */
const SPAN_NAMES = ["설날", "추석"];
const KINDS = ["statutory", "substitute", "provisional"];
const PARTS = ["eve", "day", "next"];

/* fixed solar dates by statute: [month, day, name] */
const FIXED_SOLAR = [[1, 1, "새해 첫날"], [3, 1, "삼일절"], [5, 5, "어린이날"], [6, 6, "현충일"], [8, 15, "광복절"], [10, 3, "개천절"], [10, 9, "한글날"], [12, 25, "성탄절"]];

const pad = (n) => (n < 10 ? "0" : "") + n;
const fixed = (year) => FIXED_SOLAR.map((f) => ({ date: year + "-" + pad(f[0]) + "-" + pad(f[1]), name: f[2], part: "day", kind: "statutory" }));

/* Per year: the days, whether the year is COMPLETE (every holiday present and checked against
   KASI), and where the dates came from. A year that is not complete is still applied (what is
   there is real) but the generator tells staff the table ends before the year does. */
const YEARS = {
  2026: {
    /* complete: true means ONLY "the part of 2026 from 2026-12-17 on is present" (every other 2026 holiday is in the past).
       It is not full-year coverage, and verified is false, so the generator still warns. */
    complete: true,
    verified: false,
    source: "only 2026-12-25 (statute, fixed solar date) is needed from the window start; NOT checked against KASI",
    days: fixed(2026).filter((d) => d.date >= "2026-12-17")
  },
  2027: {
    complete: false,
    verified: false,
    source: "TODO: fixed solar dates by statute only; 설날, 부처님오신날, 추석 not filled in; not checked against KASI",
    days: fixed(2027)
  }
};

/* substitute and provisional holidays, added by staff when announced. Empty on purpose. */
const STAFF_ADDED = [];

/* ---- lookups (pure) ---- */
const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

function allDays() {
  const out = [];
  Object.keys(YEARS).forEach((y) => YEARS[y].days.forEach((d) => out.push(d)));
  return out.concat(STAFF_ADDED).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/* the table rows on one date ("YYYY-MM-DD"); usually zero or one */
function on(date, rows) {
  return (rows || allDays()).filter((d) => d.date === date);
}

/* the last day up to which the table is complete: the end of the last year in an unbroken run of
   complete years that starts at `fromYear`. "" when the first year is not complete. */
function coveredThrough(fromYear, years) {
  const Y = years || YEARS;
  let y = fromYear, last = "";
  while (Y[y] && Y[y].complete === true) { last = y + "-12-31"; y++; }
  return last;
}

/* the last day up to which every year is complete AND verified against KASI ("" when none) */
function verifiedThrough(fromYear, years) {
  const Y = years || YEARS;
  let y = fromYear, last = "";
  while (Y[y] && Y[y].complete === true && Y[y].verified === true) { last = y + "-12-31"; y++; }
  return last;
}

/* does a holiday row close the day under the owner's choices?
   hol = { all, onlyDay, provisional, picks:[names] } */
function closes(row, hol) {
  if (!hol || !row) return false;
  const picked = (n) => hol.all === true || (Array.isArray(hol.picks) && hol.picks.indexOf(n) !== -1);
  if (row.kind === "provisional") return hol.provisional === true;
  const name = row.kind === "substitute" ? row.replaces : row.name;
  if (!picked(name)) return false;
  if (row.kind === "statutory" && hol.onlyDay === true && SPAN_NAMES.indexOf(row.name) !== -1) return row.part === "day";
  return true;
}

/* a mistake in the table is a failed test, not a quiet wrong day */
function problems(years, staff) {
  const out = [], seen = new Set();
  const rows = [];
  Object.keys(years).forEach((y) => (years[y].days || []).forEach((d) => rows.push([y, d])));
  (staff || []).forEach((d) => rows.push([String(d.date || "").slice(0, 4), d]));
  rows.forEach(([y, d]) => {
    if (!isDay(d.date) || Number.isNaN(Date.parse(d.date + "T00:00:00Z")) || new Date(d.date + "T00:00:00Z").toISOString().slice(0, 10) !== d.date) out.push("bad date " + d.date);
    else if (d.date.slice(0, 4) !== String(y)) out.push(d.date + " is under year " + y);
    if (NAMES.indexOf(d.name) === -1 && d.kind !== "provisional") out.push("unknown name " + d.name);
    if (KINDS.indexOf(d.kind) === -1) out.push("bad kind " + d.kind);
    if (PARTS.indexOf(d.part) === -1) out.push("bad part " + d.part);
    if (d.part !== "day" && SPAN_NAMES.indexOf(d.name) === -1) out.push(d.name + " has no eve or next day");
    if (d.kind === "substitute" && NAMES.indexOf(d.replaces) === -1) out.push("substitute " + d.date + " needs replaces");
    const k = d.date + "|" + d.name + "|" + d.part;
    if (seen.has(k)) out.push("duplicate " + k);
    seen.add(k);
  });
  return out;
}

module.exports = { VERSION, NAMES, SPAN_NAMES, KINDS, PARTS, YEARS, STAFF_ADDED, allDays, on, coveredThrough, verifiedThrough, closes, problems, FIXED_SOLAR };
