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
