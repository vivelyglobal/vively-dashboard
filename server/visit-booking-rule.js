"use strict";
/* ===================================================================
   The booking schedule's rule, DERIVED from the confirmed visit settings (server/visit-hours.js shape).
   Pure: no database, no network, no clock of its own. One source of truth: the visit settings. Nothing here is
   typed in twice; the booking tab reads what this returns and never carries its own copy of the shared fields.

   What it returns (all built on the same generator the website slot list uses, server/visit-slots.js):
     rule      the weekly rule in the booking tab's shape ({days:{Mon..Sun:[firstStart,lastStart]|null}, slotsPerDay,
               perDay, breaks, from, to, skipHolidays}). It is the DISPLAY copy: the bookable truth is `slots`.
               Breaks in the booking rule are one global list, so when the weekday groups carry different breaks
               they are joined here and `breaksJoined` says so.
     slots     [{date, time}] exactly the generator's start times for the window (the generator's own closed days,
               holidays and break handling), with no website cap.
     schedule  the booking-only fields the settings decide: slotMinutes = visit length, maxPartySize = the creator
               plus the per-creator guests, timezone forced to Asia/Seoul, closedDates = the generator's closed days.
               Nothing else of the booking schedule (deadline, mode, language, status) is touched.
   Money and rates are not part of it. The caller never supplies the rule: only the stored proposal and a start day.
   =================================================================== */
const V = require("./visit-hours.js");
const S = require("./visit-slots.js");

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MAX_DAYS = 62;
const DEFAULT_DAYS = 28;
const MAX_SLOTS = 1500; /* a safety bound only (62 days of many short visits); the website's 120 cap does not apply here */

function derive(value, opts) {
  const days = Math.max(1, Math.min(MAX_DAYS, Number.isInteger(opts.days) ? opts.days : DEFAULT_DAYS));
  const gen = S.generate(value, { from: opts.from, now: opts.now, days, maxTimed: MAX_SLOTS });
  const slots = gen.slots.map((s) => ({ date: s.slice(0, 10), time: s.slice(11, 16) }));
  /* a weekday window from the group that day uses, unless a weekly rule closes that weekday for good */
  const weeklyClosed = value.closed && value.closed.has === "yes" ? value.closed.rules.filter((r) => r.freq === "weekly").map((r) => r.dow) : [];
  const breaks = [], seen = new Set();
  const rdays = {};
  DAYS.forEach((name, dow) => {
    const id = value.hours.mode === "all" ? "a" : value.hours.mode === "wk" ? (dow < 5 ? "wd" : "we") : "d" + dow;
    const g = weeklyClosed.indexOf(dow) !== -1 ? null : value.hours.groups[id] || null;
    rdays[name] = g ? [g.start, g.last] : null;
    if (g) g.breaks.forEach((b) => { const k = b.start + "-" + b.end; if (!seen.has(k)) { seen.add(k); breaks.push([b.start, b.end]); } });
  });
  const perGroupBreaks = new Set(Object.keys(value.hours.groups).map((id) => JSON.stringify(value.hours.groups[id].breaks)));
  const firstOpen = DAYS.find((d) => rdays[d]);
  const perDay0 = firstOpen ? S.startsOf(value, value.hours.groups[value.hours.mode === "all" ? "a" : value.hours.mode === "wk" ? (DAYS.indexOf(firstOpen) < 5 ? "wd" : "we") : "d" + DAYS.indexOf(firstOpen)]).length : 1;
  const hol = value.closed && value.closed.has === "yes" && value.closed.holidays;
  const rule = {
    days: rdays, slotsPerDay: Math.max(1, perDay0), perDay: value.capacity, breaks, from: opts.from, to: V.addDays(opts.from, days - 1),
    skipHolidays: !!(hol && (hol.all || hol.onlyDay || hol.provisional || hol.picks.length))
  };
  return {
    rule, slots, breaksJoined: perGroupBreaks.size > 1,
    schedule: { timezone: "Asia/Seoul", slotMinutes: value.visitMin, maxPartySize: 1 + value.companions, closedDates: gen.closedDays.map((c) => c.date) },
    warnings: gen.warnings, holidayUnverified: !!gen.holidayUnverified, capacityNote: gen.capacityNote
  };
}

module.exports = { derive, DAYS, MAX_DAYS, DEFAULT_DAYS };
