import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const CV = require("../server/client-views.js");

const FIELDS = ["handle", "igUrl", "bucket", "visitDate", "visitTime", "people", "contentUrl", "followers", "postedDate", "otherSns", "contentTypes", "metrics", "ageRange"];
const app = (o) => Object.assign({ handle: "@sample_a", igUrl: "https://www.instagram.com/sample_a/", followers: 1200, visitDate: "2026-12-30", visitTime: "14:00", otherSns: ["TikTok"], contentTypes: ["Reel"] }, o);

test("website applicants Vively confirmed become roster rows", () => {
  const out = CV.mergeConfirmed([], [app(), app({ handle: "@sample_b", visitDate: "", visitTime: "" })], FIELDS);
  assert.equal(out.length, 2);
  assert.equal(out[0].bucket, "confirmed");
  assert.equal(out[0].people, 1);
  assert.equal(out[1].visitDate, "");
  assert.equal(out[1].people, 0);
});

test("a creator already in the workspace rows is not added twice (case and @ ignored)", () => {
  const out = CV.mergeConfirmed([{ handle: "@Sample_A", bucket: "posted" }], [app(), app({ handle: "sample_a" })], FIELDS);
  assert.equal(out.length, 1);
  assert.equal(out[0].bucket, "posted");
});

test("only allow-listed fields survive; no name, nationality, gender, age or email rides along", () => {
  const out = CV.mergeConfirmed([], [app({ fullName: "X Y", nationality: "Korean", gender: "F", ageRange: "20s", email: "a@b.c", contentUrl: "https://x.test/" })], FIELDS);
  assert.deepEqual(Object.keys(out[0]).filter((k) => FIELDS.indexOf(k) < 0), []);
  assert.equal(out[0].ageRange, "");
  assert.equal(out[0].contentUrl, "");
  assert.equal(out[0].gender, undefined);
});

test("bad input is ignored, a bad visit date is dropped", () => {
  assert.deepEqual(CV.mergeConfirmed([], null, FIELDS), []);
  const out = CV.mergeConfirmed([], [null, {}, { handle: 5 }, app({ visitDate: "30/12/2026", visitTime: "14:00" })], FIELDS);
  assert.equal(out.length, 1);
  assert.equal(out[0].visitDate, "");
  assert.equal(out[0].visitTime, "");
});

test("scheduler visit-hours row cannot collapse its value column to nothing", () => {
  const html = fs.readFileSync(new URL("../client.html", import.meta.url), "utf8");
  assert.match(html, /\.vh \.sdays \.row\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,150px\),1fr\)\)/);
});

test("the picture route and the picture sync both count the added website applicants (so their pictures are fetched and served)", () => {
  const src = fs.readFileSync(new URL("../server/client-views.js", import.meta.url), "utf8");
  const route = src.slice(src.indexOf('"/api/client/:token/img/:key"'), src.indexOf('"/api/client/:token/img/:key"') + 3000);
  assert.match(route, /deps\.confirmedApplicants/);
  const sync = src.slice(src.indexOf("async function activeHandles"), src.indexOf("async function activeHandles") + 1800);
  assert.match(sync, /deps\.confirmedApplicants/);
});

/* ---- nationality for brands (founder 2026-12-28) ---- */
const FIELDS_NAT = FIELDS.concat(["nationality"]);

test("nationality: a website applicant row carries it only when the field list has it; contact-like text is dropped", () => {
  const withNat = CV.mergeConfirmed([], [app({ nationality: "Japanese" })], FIELDS_NAT);
  assert.equal(withNat[0].nationality, "Japanese");
  const off = CV.mergeConfirmed([], [app({ nationality: "Japanese" })], FIELDS);
  assert.equal("nationality" in off[0], false, "switch off: the field is not a row field at all");
  for (const bad of ["a@b.co", "https://x.test", "010 1234 5678", "<b>x</b>:y"]) {
    assert.equal(CV.mergeConfirmed([], [app({ nationality: bad })], FIELDS_NAT)[0].nationality || "", "", bad);
  }
  assert.ok(CV.natLabel("x".repeat(100)).length <= 40);
});

test("nationality: rowFields adds it only when the switch is on; gender stays separate", () => {
  assert.equal(CV.rowFields(false, false).includes("nationality"), false);
  assert.equal(CV.rowFields(false, true).includes("nationality"), true);
  assert.equal(CV.rowFields(false, true).includes("gender"), false);
  assert.equal(CV.rowFields(true, false).includes("gender"), true);
});

test("regions are counted from the rows the brand sees, five or more per group, small groups pooled", () => {
  const mk = (n, nat) => Array.from({ length: n }, () => ({ nationality: nat }));
  /* ea 6, am 5, eu 1: the lone creator is pooled with the smallest shown group (5), so it cannot be read off */
  assert.deepEqual(CV.regionsOf(mk(6, "Korean").concat(mk(5, "American"), mk(1, "French"))), [{ key: "ea", count: 6 }, { key: "other", count: 6 }]);
  assert.deepEqual(CV.regionsOf(mk(6, "Korean").concat(mk(5, "American"), mk(5, "Thai"))), [{ key: "ea", count: 6 }, { key: "sea", count: 5 }, { key: "am", count: 5 }]);
  assert.deepEqual(CV.regionsOf(mk(4, "Korean").concat(mk(3, "American"), [{ nationality: "" }, {}])), [], "no group of 5, and creators without a nationality are not counted");
});

/* ---- change against last month: our own daily aggregates, nothing invented ---- */
test("history: statsOf counts creators, followers and posted rows; nothing personal is kept", () => {
  assert.deepEqual(CV.statsOf([{ followers: 1000, bucket: "posted" }, { followers: 0 }, { followers: 250.9, postedDate: "2026-12-01" }, null]), { n: 4, fol: 1250, posted: 2 });
  assert.deepEqual(CV.statsOf(null), { n: 0, fol: 0, posted: 0 });
});

test("history: a baseline is used only when a snapshot is 25 to 45 days old; the one nearest 30 days wins; none means no figure", () => {
  const s = (day, n) => ({ day, n, fol: n, posted: n });
  assert.equal(CV.pickBaseline([s("2026-12-20", 1), s("2027-01-01", 2)], "2027-01-10"), null, "too recent");
  assert.equal(CV.pickBaseline([s("2026-10-01", 1)], "2027-01-10"), null, "too old");
  assert.equal(CV.pickBaseline([s("2026-12-01", 1), s("2026-12-11", 9)], "2027-01-10").n, 9, "30 days old beats 40 days old");
  assert.equal(CV.pickBaseline([], "2027-01-10"), null);
  assert.equal(CV.pickBaseline([{ day: "bad", n: 1 }], "2027-01-10"), null);
});
