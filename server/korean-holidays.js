"use strict";
/* ===================================================================
   Korean public holidays: a static, versioned table. No network, no library.

   WHY A TABLE: 설날, 부처님오신날 and 추석 follow the lunar calendar, and the government
   adds 대체공휴일 (substitute holidays) and 임시공휴일 (one-off holidays) at short notice.
   The dashboard cannot look them up at run time, so a person puts them here once a year.

   OFFICIAL SOURCE: 월력요항 (published each year by 우주항공청) and the KASI calendar,
   https://astro.kasi.re.kr . Do not copy dates from a news site, a phone calendar or another app.

   STATUS (VERSION 2, checked 2026-12-18 from public sources; research/pm-next/206-korean-holidays-verified.md):
     - 2026 (only 2026-12-25 matters, the rest is past) and 2027: complete and verified. Three
       sources agreed on every 2027 date: the KASI 2027 holiday text file, the 우주항공청 2027 월력요항
       press release (korea.kr), and the aggregator kholidayz.com. 2027 has 24 holiday days, 7 of them
       대체공휴일 (kind "substitute"), entered from that list, not derived by code.
     - 2028 is PROVISIONAL (complete: false, verified: false): the KASI 2028 page says it is not an official
       announcement and no 2028 월력요항 was found. The generator therefore warns for any window that
       touches 2028. Replace it when the 2028 월력요항 is published (expected mid-2027).
     - NOT added on purpose: 2028-04-12 (총선 election day; not officially announced) and any 임시공휴일
       (none found; the search was NOT exhaustive). Staff add them under STAFF_ADDED when announced.
     - 노동절 and 제헌절 became public holidays in 2026. They are not in the eleven names an owner can pick,
       so they close only when the owner chose "모든 공휴일" (EXTRA_NAMES).
     - OPEN UNKNOWNS: the 2027 월력요항 PDF itself and the article text of 관공서의 공휴일에 관한 규정 on
       law.go.kr were not opened (the dates come from the KASI text file and the press release); the
       substitute rule was taken from a secondary legal summary.

   HOW THE TEAM UPDATES IT (once a year, around November, and whenever 임시공휴일 is announced):
     1. Open the 월력요항 of the coming year (우주항공청 press release) and the KASI calendar; compare both.
     2. Add the year under YEARS: one row per day { date: "YYYY-MM-DD", name, part, kind }.
          name  one of NAMES or EXTRA_NAMES (the exact Korean words below)
          part  "day" for a normal holiday; for 설날 and 추석: "eve", "day", "next"
          kind  "statutory" | "substitute" | "provisional"
          replaces  for kind "substitute": the NAME it replaces (so picking 설날 also closes
                    its substitute day)
     3. Set complete: true when every holiday of the year is present, and verified: true ONLY after
        a person has compared each day with the official 월력요항 (the coverage test needs both).
     4. Fill source: "<document>, checked by <name> on <date>".
     5. Bump VERSION, run  npm test  and make sure "holiday table covers the next 12 months" passes.
        That test fails by design when the next 12 months leave the last verified year (end of 2027).
   =================================================================== */

const VERSION = 2;

/* the eleven names an owner can pick (same words as the brand page) */
const NAMES = ["설날", "삼일절", "어린이날", "부처님오신날", "현충일", "광복절", "추석", "개천절", "한글날", "성탄절", "새해 첫날"];
/* new public holidays (2026): in the table, closed only by "모든 공휴일" */
const EXTRA_NAMES = ["노동절", "제헌절"];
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
       It is not full-year coverage. */
    complete: true,
    verified: true,
    source: "KASI 2026 calendar and the statutory list: 2026-12-25 only (the rest of 2026 is past); checked 2026-12-18 from public sources",
    days: fixed(2026).filter((d) => d.date >= "2026-12-17")
  },
  2027: {
    complete: true,
    verified: true,
    source: "KASI 2027 holiday text file + 우주항공청 2027 월력요항 press release (korea.kr) + kholidayz.com, all three agree; checked 2026-12-18 from public sources (월력요항 PDF itself not opened)",
    days: [
      { date: "2027-01-01", name: "새해 첫날", part: "day", kind: "statutory" },
      { date: "2027-02-06", name: "설날", part: "eve", kind: "statutory" },
      { date: "2027-02-07", name: "설날", part: "day", kind: "statutory" },
      { date: "2027-02-08", name: "설날", part: "next", kind: "statutory" },
      { date: "2027-02-09", name: "설날", part: "day", kind: "substitute", replaces: "설날" },
      { date: "2027-03-01", name: "삼일절", part: "day", kind: "statutory" },
      { date: "2027-05-01", name: "노동절", part: "day", kind: "statutory" },
      { date: "2027-05-03", name: "노동절", part: "day", kind: "substitute", replaces: "노동절" },
      { date: "2027-05-05", name: "어린이날", part: "day", kind: "statutory" },
      { date: "2027-05-13", name: "부처님오신날", part: "day", kind: "statutory" },
      { date: "2027-06-06", name: "현충일", part: "day", kind: "statutory" },
      { date: "2027-07-17", name: "제헌절", part: "day", kind: "statutory" },
      { date: "2027-07-19", name: "제헌절", part: "day", kind: "substitute", replaces: "제헌절" },
      { date: "2027-08-15", name: "광복절", part: "day", kind: "statutory" },
      { date: "2027-08-16", name: "광복절", part: "day", kind: "substitute", replaces: "광복절" },
      { date: "2027-09-14", name: "추석", part: "eve", kind: "statutory" },
      { date: "2027-09-15", name: "추석", part: "day", kind: "statutory" },
      { date: "2027-09-16", name: "추석", part: "next", kind: "statutory" },
      { date: "2027-10-03", name: "개천절", part: "day", kind: "statutory" },
      { date: "2027-10-04", name: "개천절", part: "day", kind: "substitute", replaces: "개천절" },
      { date: "2027-10-09", name: "한글날", part: "day", kind: "statutory" },
      { date: "2027-10-11", name: "한글날", part: "day", kind: "substitute", replaces: "한글날" },
      { date: "2027-12-25", name: "성탄절", part: "day", kind: "statutory" },
      { date: "2027-12-27", name: "성탄절", part: "day", kind: "substitute", replaces: "성탄절" }
    ]
  },
  2028: {
    complete: false,
    verified: false,
    source: "PROVISIONAL: KASI 2028 page (says not official) + kholidayz + timeanddate; no 2028 월력요항 found; 2028-04-12 election day and any 임시공휴일 not added",
    days: [
      { date: "2028-01-01", name: "새해 첫날", part: "day", kind: "statutory" },
      { date: "2028-01-26", name: "설날", part: "eve", kind: "statutory" },
      { date: "2028-01-27", name: "설날", part: "day", kind: "statutory" },
      { date: "2028-01-28", name: "설날", part: "next", kind: "statutory" },
      { date: "2028-03-01", name: "삼일절", part: "day", kind: "statutory" },
      { date: "2028-05-01", name: "노동절", part: "day", kind: "statutory" },
      { date: "2028-05-02", name: "부처님오신날", part: "day", kind: "statutory" },
      { date: "2028-05-05", name: "어린이날", part: "day", kind: "statutory" },
      { date: "2028-06-06", name: "현충일", part: "day", kind: "statutory" },
      { date: "2028-07-17", name: "제헌절", part: "day", kind: "statutory" },
      { date: "2028-08-15", name: "광복절", part: "day", kind: "statutory" },
      { date: "2028-10-02", name: "추석", part: "eve", kind: "statutory" },
      { date: "2028-10-03", name: "추석", part: "day", kind: "statutory" },
      { date: "2028-10-03", name: "개천절", part: "day", kind: "statutory" },
      { date: "2028-10-04", name: "추석", part: "next", kind: "statutory" },
      { date: "2028-10-05", name: "개천절", part: "day", kind: "substitute", replaces: "개천절" },
      { date: "2028-10-09", name: "한글날", part: "day", kind: "statutory" },
      { date: "2028-12-25", name: "성탄절", part: "day", kind: "statutory" }
    ]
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
    if (NAMES.indexOf(d.name) === -1 && EXTRA_NAMES.indexOf(d.name) === -1 && d.kind !== "provisional") out.push("unknown name " + d.name);
    if (KINDS.indexOf(d.kind) === -1) out.push("bad kind " + d.kind);
    if (PARTS.indexOf(d.part) === -1) out.push("bad part " + d.part);
    if (d.part !== "day" && SPAN_NAMES.indexOf(d.name) === -1) out.push(d.name + " has no eve or next day");
    if (d.kind === "substitute" && NAMES.indexOf(d.replaces) === -1 && EXTRA_NAMES.indexOf(d.replaces) === -1) out.push("substitute " + d.date + " needs replaces");
    const k = d.date + "|" + d.name + "|" + d.part;
    if (seen.has(k)) out.push("duplicate " + k);
    seen.add(k);
  });
  return out;
}

module.exports = { VERSION, NAMES, EXTRA_NAMES, SPAN_NAMES, KINDS, PARTS, YEARS, STAFF_ADDED, allDays, on, coveredThrough, verifiedThrough, closes, problems, FIXED_SOLAR };
