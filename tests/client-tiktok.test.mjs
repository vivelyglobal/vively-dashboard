import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";
import { runPage } from "./helpers/client-page.mjs";
const require = createRequire(import.meta.url);
const CV = require("../server/client-views.js");
const SEL = require("../server/campaign-select.js");

/* TikTok column for brands (founder 2026-12-28): account (link) and follower count, public data only. Fixtures only, no real handles. */

test("ttHandle: letters, digits, dot, underscore, 1 to 24; @ stripped; a bare profile link is reduced; everything else is dropped", () => {
  assert.equal(CV.ttHandle("@sample_tt.one"), "sample_tt.one");
  assert.equal(CV.ttHandle("sample_tt"), "sample_tt");
  assert.equal(CV.ttHandle("https://www.tiktok.com/@sample_tt"), "sample_tt");
  assert.equal(CV.ttHandle("tiktok.com/@sample_tt/"), "sample_tt");
  assert.equal(CV.ttHandle("a".repeat(24)), "a".repeat(24));
  const bad = ["", null, undefined, 5, {}, [], "a".repeat(25), "two words", "a@b.co", "@a@b", "https://evil.test/@x", "javascript:alert(1)", "//evil.test", "x/y", "sample.", "...", "___", "<b>x</b>", "x\"y", "01012345678", "010.1234.5678", "kim 민지", "민지", "@"];
  bad.forEach((b) => assert.equal(CV.ttHandle(b), "", "dropped: " + JSON.stringify(b)));
});

test("ttHandle: real pasted forms (query, video path, spaces around) reduce to the handle only", () => {
  const ok = { "https://www.tiktok.com/@sample_tt?lang=en": "sample_tt", "tiktok.com/@sample_tt?_t=8abc&_r=1": "sample_tt", "https://www.tiktok.com/@sample_tt/video/7123456789012345678?is_from_webapp=1": "sample_tt",
    "  @sample_tt  ": "sample_tt", "https://m.tiktok.com/@sample_tt/#top": "sample_tt", "HTTPS://WWW.TIKTOK.COM/@Sample_TT": "Sample_TT" };
  Object.keys(ok).forEach((k) => assert.equal(CV.ttHandle(k), ok[k], k));
  ["https://evil.test/@x?u=tiktok.com/@y", "https://tiktok.com.evil.test/@x", "https://www.tiktok.com/@x y", "https://www.tiktok.com/@x?a b", "https://www.tiktok.com/@"].forEach((b) => assert.equal(CV.ttHandle(b), "", b));
});

test("ttFollowers: typed forms 12.5K, 1.2M, 1,200 and plain numbers are read; vague text stays unknown", () => {
  const ok = { "12.5K": 12500, "12.5k": 12500, "1.2M": 1200000, "3K": 3000, "1,200": 1200, "1,234,567": 1234567, " 900 ": 900, "12345": 12345 };
  Object.keys(ok).forEach((k) => assert.equal(CV.ttFollowers(k), ok[k], k));
  assert.equal(CV.ttFollowers("2000M"), 0);
});

test("ttFollowers: whole numbers 1 to 1e9 (numeric strings coerced); anything else is unknown (0), never a made-up figure", () => {
  assert.equal(CV.ttFollowers(12345), 12345);
  assert.equal(CV.ttFollowers("12345"), 12345);
  assert.equal(CV.ttFollowers(1e9), 1e9);
  for (const b of [0, -1, 1.5, NaN, Infinity, 1e9 + 1, 1e12, "12.5", "1e3", "12.5.5", "1.2.3K", "K", "12 followers", "-4", "abc", "", null, undefined, {}, [5], true]) assert.equal(CV.ttFollowers(b), 0, JSON.stringify(b));
});

test("ttPair: the count stands on its own (a failing handle never hides it)", () => {
  assert.deepEqual(CV.ttPair("@sample_tt", 900), { tiktok: "sample_tt", tiktokFollowers: 900 });
  assert.deepEqual(CV.ttPair("bad handle", 900), { tiktok: "", tiktokFollowers: 900 });
  assert.deepEqual(CV.ttPair("", 900), { tiktok: "", tiktokFollowers: 900 });
  assert.deepEqual(CV.ttPair("sample_tt", null), { tiktok: "sample_tt", tiktokFollowers: 0 });
});

const FIELDS = CV.CLIENT_ROW_FIELDS;
const app = (o) => Object.assign({ handle: "@sample_a", igUrl: "https://www.instagram.com/sample_a/", followers: 1200, visitDate: "2026-12-30", visitTime: "14:00", otherSns: ["TikTok"], contentTypes: ["Reel"] }, o);

test("the brand row field list carries TikTok details and a checked YouTube profile", () => {
  const before = ["handle", "igUrl", "bucket", "visitDate", "visitTime", "people", "contentUrl", "followers", "postedDate", "otherSns", "contentTypes", "metrics", "ageRange"];
  assert.deepEqual(FIELDS.filter((k) => before.indexOf(k) < 0), ["tiktok", "tiktokFollowers", "youtubeUrl"]);
  assert.deepEqual(before.filter((k) => FIELDS.indexOf(k) < 0), []);
  [false, true].forEach((g) => [false, true].forEach((n) => assert.ok(CV.rowFields(g, n).includes("tiktok") && CV.rowFields(g, n).includes("tiktokFollowers") && CV.rowFields(g, n).includes("youtubeUrl"))));
});

test("website applicant rows: TikTok details and YouTube profile are allow-listed", () => {
  const out = CV.mergeConfirmed([], [
    app({ tiktok: "@sample_tt", tiktokFollowers: 4321 }),
    app({ handle: "@sample_b", tiktok: "https://evil.test/x", tiktokFollowers: 99 }),
    app({ handle: "@sample_c", tiktok: "sample_c_tt", tiktokFollowers: 1e12 }),
    app({ handle: "@sample_d" })
  ], FIELDS);
  assert.deepEqual([out[0].tiktok, out[0].tiktokFollowers], ["sample_tt", 4321]);
  assert.deepEqual([out[1].tiktok, out[1].tiktokFollowers], ["", 99], "URL-like account dropped; its count is still shown");
  assert.deepEqual([out[2].tiktok, out[2].tiktokFollowers], ["sample_c_tt", 0], "an absurd count is not shown");
  assert.deepEqual([out[3].tiktok, out[3].tiktokFollowers], ["", 0]);
  const plantedAll = CV.mergeConfirmed([], [app({ tiktok: "sample_tt", tiktokFollowers: 5, tiktokUrl: "https://x.test", youtube: "yt", email: "a@b.co", fullName: "X Y", kakao: "k" })], FIELDS);
  assert.deepEqual(Object.keys(plantedAll[0]).filter((k) => FIELDS.indexOf(k) < 0), []);
  const old = ["handle", "igUrl", "bucket", "visitDate", "visitTime", "people", "contentUrl", "followers", "postedDate", "otherSns", "contentTypes", "metrics", "ageRange", "nationality"];
  assert.deepEqual(Object.keys(CV.mergeConfirmed([], [app()], FIELDS.concat(["nationality"]))[0]).filter((k) => old.indexOf(k) < 0).sort(), ["tiktok", "tiktokFollowers", "youtubeUrl"]);
});

test("a creator already in the workspace rows gets the applicant's TikTok pair, and nothing else changes on that row", () => {
  const row = { handle: "@Sample_A", bucket: "posted", followers: 77 };
  const out = CV.mergeConfirmed([row], [app({ tiktok: "sample_tt", tiktokFollowers: 800, followers: 5 })], FIELDS);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { handle: "@Sample_A", bucket: "posted", followers: 77, tiktok: "sample_tt", tiktokFollowers: 800 });
  assert.equal(row.tiktok, undefined, "the input row is not mutated");
  const without = CV.mergeConfirmed([row], [app({ tiktok: "bad handle" })], FIELDS);
  assert.deepEqual(without[0], row);
  const off = CV.mergeConfirmed([row], [app({ tiktok: "sample_tt" })], ["handle", "bucket"]);
  assert.deepEqual(off[0], row, "a field list without TikTok adds nothing");
});

/* the stored brand list item (campaign-select) */
const website = (o) => Object.assign({ id: "a".repeat(24), status: "approved", instagram: "@sample_a", instagramFollowers: 1000 }, o);

test("brandItem path: checked social profiles are included in the brand choose-list payload", () => {
  const list = SEL.buildBrandApplicants([website({ tiktok: "@sample_tt", tiktokFollowers: 250 }), website({ id: "b".repeat(24), tiktok: "x y z", tiktokFollowers: 250 })], "salt");
  assert.deepEqual([list[0].tiktok, list[0].tiktokFollowers], ["sample_tt", 250]);
  assert.deepEqual([list[1].tiktok, list[1].tiktokFollowers], ["", 250]);
  assert.equal(SEL.BRAND_APPLICANT_FIELDS.includes("tiktok") && SEL.BRAND_APPLICANT_FIELDS.includes("tiktokFollowers"), true);
  const sel = SEL.brandSelection({ items: list.map((a) => Object.assign({}, a, { vivelyConfirmed: true })) }, { choices: {}, state: "open" }, 3);
  assert.equal(sel.applicants[0].tiktok, "sample_tt");
  assert.equal(sel.applicants[0].tiktokFollowers, 250);
});

/* ---- the page ---- */
const payload = (rows, over) => Object.assign({ ok: true, updatedAt: "2026-12-09T01:00:00Z",
  campaign: { name: "Fixture", start: "2026-12-01", end: "2026-12-31", status: { key: "live", en: "Live", ko: "진행 중" }, headcount: 4, type: "offline" },
  counts: { confirmed: rows.length, waiting: 0, posted: 0, total: rows.length }, regions: [],
  rows: rows.map((r, i) => Object.assign({ handle: "@sample_" + i, igUrl: "https://www.instagram.com/sample_" + i + "/", bucket: "confirmed", visitDate: "2026-12-20", visitTime: "11:00", people: 1, contentUrl: "", followers: 1000 * (i + 1), postedDate: "", otherSns: [], contentTypes: [], metrics: null }, r)) }, over || {});

const FIX = [{ tiktok: "sample_tt0", tiktokFollowers: 12345 }, { tiktok: "sample_tt1", tiktokFollowers: 0 }, {}, { tiktok: "x\"><img src=x onerror=alert(1)>", tiktokFollowers: 5 }];

test("PAGE: TikTok handle and followers are separate columns beside Instagram followers", async () => {
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload(FIX) });
  const cols = vm.runInContext("rosterCols()", run.ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(cols)).slice(0, 5), ["ig", "followers", "tiktok", "ttFollowers", "views"]);
  const t = run.out();
  assert.ok(t.includes("TikTok handle") && t.includes("TikTok followers"));
  assert.ok(t.includes('href="https://www.tiktok.com/@sample_tt0"'));
  assert.ok(/<a class="link" href="https:\/\/www\.tiktok\.com\/@sample_tt0" target="_blank" rel="noopener noreferrer"/.test(t));
  assert.ok(t.includes("12,345"), "follower count has the same number format as Instagram followers");
  assert.ok(t.includes('href="https://www.tiktok.com/@sample_tt1"') , "account without a count still links");
  assert.ok(!t.includes("onerror") && !t.includes("<img src=x"), "a hostile handle never reaches the page");
  assert.equal((t.match(/https:\/\/www\.tiktok\.com\/@/g) || []).length >= 2, true);
  /* the two rows without a valid account carry a dash cell, marked quiet */
  const rows = JSON.parse(JSON.stringify(vm.runInContext("rows().map((r) => [rosterCell(r, 'tiktok', tt()), rosterCell(r, 'ttFollowers', tt())])", run.ctx)));
  assert.deepEqual(rows[2], ["–", "–"]);
  assert.deepEqual(rows[3], ["–", "5"], "a refused handle shows the dash, the valid count still shows");
});

test("PAGE: a creator with only a follower count shows the dash and the count; the columns appear for followers alone", async () => {
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload([{ tiktok: "", tiktokFollowers: 875 }, {}]) });
  assert.ok(JSON.parse(JSON.stringify(vm.runInContext("rosterCols()", run.ctx))).includes("tiktok"));
  const rows = JSON.parse(JSON.stringify(vm.runInContext("rows().map((r) => [rosterCell(r, 'tiktok', tt()), rosterCell(r, 'ttFollowers', tt())])", run.ctx)));
  assert.deepEqual(rows[0], ["–", "875"]);
  assert.deepEqual(rows[1], ["–", "–"]);
});

test("PAGE: no row has an account, so the column is not there at all", async () => {
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload([{}, {}]) });
  assert.ok(!JSON.parse(JSON.stringify(vm.runInContext("rosterCols()", run.ctx))).includes("tiktok"));
  assert.ok(!run.out().includes("TikTok handle") && !run.out().includes("TikTok followers"));
  const m = JSON.parse(JSON.stringify(vm.runInContext("matrix()", run.ctx)));
  assert.ok(!m[0].includes("TikTok handle") && !m[0].includes("TikTok followers"));
});

test("PAGE: Copy and CSV hold the column (link and count), same number format, no names; Korean label", async () => {
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload(FIX) });
  const m = JSON.parse(JSON.stringify(vm.runInContext("matrix()", run.ctx)));
  assert.deepEqual(m[0].slice(0, 3), ["Status", "Instagram link", "Instagram followers"]);
  const i = m[0].indexOf("TikTok handle"), j = m[0].indexOf("TikTok followers");
  assert.equal(i, 3, "straight after Instagram followers");
  assert.equal(m[1][i], "https://www.tiktok.com/@sample_tt0");
  assert.equal(m[2][i], "https://www.tiktok.com/@sample_tt1");
  assert.equal(m[3][i], "");
  assert.equal(m[4][i], "", "an unsafe account is not exported");
  assert.equal(String(m[1][j]), "12345");
  assert.equal(m[2][j], "");
  assert.ok(!JSON.stringify(m).includes("onerror"));
  const ko = await runPage({ path: "/c/abcdefgh12345678", payload: payload(FIX), lang: "ko-KR" });
  assert.ok(ko.out().includes("틱톡 계정") && ko.out().includes("틱톡 팔로워"));
});

test("PAGE: the brand door has the TikTok column, the team door column list does not", async () => {
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload(FIX) });
  assert.equal(vm.runInContext("TEAM", run.ctx), false);
  assert.equal(vm.runInContext("cols().indexOf('tiktok')", run.ctx) > 0, true);
  assert.equal(vm.runInContext("TEAM_COLS.indexOf('tiktok')", run.ctx), -1);
});

test("PAGE: the count is sorted as a number, blanks last", async () => {
  const rowsIn = [{ tiktok: "sample_a", tiktokFollowers: 900 }, { tiktok: "sample_b", tiktokFollowers: 12000 }, { tiktok: "sample_c" }];
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload(rowsIn) });
  vm.runInContext("creatorSort.key = 'ttFollowers'; creatorSort.order = 'descending';", run.ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext("sortedRows(tt()).map((r) => r.tiktok)", run.ctx))), ["sample_b", "sample_a", "sample_c"]);
  vm.runInContext("creatorSort.order = 'ascending';", run.ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext("sortedRows(tt()).map((r) => r.tiktok)", run.ctx))), ["sample_a", "sample_b", "sample_c"]);
});

/* Real contract shape (website admin-service-people.js and apply-form.js prefill): an application carries `tiktok` from the profile
   (what the creator typed at sign-up, often a profile link) and `tiktokFollowers` only for newer sign-ups; older ones hold the account
   only inside the free text otherSns, written as "TikTok: <value>, YouTube: <value>". Fixtures use made-up names. */
test("ttFromText: reads the account out of the real pre-filled text, never from a bare platform name", () => {
  const ok = { "TikTok: sample_tt": "sample_tt", "TikTok: @sample_tt, YouTube: yt_sample": "sample_tt", "TikTok: https://www.tiktok.com/@sample_tt, YouTube: https://www.youtube.com/@yt": "sample_tt",
    "Instagram only, tiktok.com/@sample_tt?lang=en": "sample_tt", "tiktok @sample_tt": "sample_tt", "TikTok = sample_tt": "sample_tt", "틱톡: sample_tt": "sample_tt" };
  Object.keys(ok).forEach((k) => assert.equal(CV.ttFromText(k), ok[k], k));
  ["", null, 5, "TikTok, YouTube", "TikTok YouTube", "TikTok: two words", "TikTok: none", "TikTok: n/a", "TikTok: https://evil.test/@x", "TikTok: a@b.co", "TikTok: 0123456789", "see https://tiktok.com.evil.test/@x", "nottiktok.com/@x"].forEach((b) =>
    assert.equal(CV.ttFromText(b), "", "dropped: " + JSON.stringify(b)));
});

test("brandItem: account only in the otherSns text is found; followers come only from the count field; a valid own field wins", () => {
  const ids = ["a", "b", "c", "d"].map((c) => c.repeat(24));
  const base = (i, x) => Object.assign({ id: ids[i], status: "approved", instagram: "https://www.instagram.com/sample_ig" + i, instagramFollowers: 100 }, x);
  const list = SEL.buildBrandApplicants([
    base(0, { otherSns: "TikTok: https://www.tiktok.com/@sample_text, YouTube: yt" }),
    base(1, { otherSns: "TikTok: @from_text", tiktok: "own_field", tiktokFollowers: 700 }),
    base(2, { otherSns: "TikTok, YouTube" }),
    base(3, { otherSns: "TikTok: @with_count", tiktokFollowers: 1234 })
  ], "salt");
  const got = list.map((a) => [a.tiktok, a.tiktokFollowers]);
  assert.deepEqual(got, [["sample_text", 0], ["own_field", 700], ["", 0], ["with_count", 1234]]);
  assert.deepEqual(list[0].otherSns.sort(), ["TikTok", "YouTube"]);
});

/* Shapes the staff Applicants table really shows (founder 2026-12-29, shapes only, made-up names): the TikTok cell holds a link with tracking,
   a link with an underscore handle, @name, tiktok.com/@name, www.tiktok.com/@name, or a bare handle that the table marks "added by team" (the mark is
   a separate span from r.teamFields, but the stored text is also cleaned defensively). The followers cell is a plain whole number, small ones are real. */
const SHAPES = [
  ["https://www.tiktok.com/@sample_one?_t=ZS-8abcDEFghi&_r=1", "sample_one", 47500],
  ["https://www.tiktok.com/@sample_two_x", "sample_two_x", 11800],
  ["@sample_three", "sample_three", 283400],
  ["tiktok.com/@sample_four", "sample_four", 888],
  ["www.tiktok.com/@sample_five", "sample_five", 5],
  ["sample_six added by team", "sample_six", "744 added by team"],
  ["sample_seven", "sample_seven", null],
  ["", "", 600],
  ["www.tiktok.com/sample_nine", "sample_nine", 875],
  ["https:// www.tiktok.com/@sample_ten_official", "sample_ten_official", "2031 added by team"],
  ["tiktok.com/@sample_eleven", "sample_eleven", 517],
  ["", "", ""]
];
test("real staff-table shapes: relay item -> brandItem -> mergeConfirmed row -> the brand page cell", async () => {
  const ids = SHAPES.map((_, i) => String(i).repeat(24));
  const items = SHAPES.map(([t, , f], i) => ({ id: ids[i], status: "approved", instagram: "@ig_other_" + i, instagramFollowers: 100, tiktok: t, tiktokFollowers: f, teamFields: i === 5 ? ["tiktok", "tiktokFollowers"] : [] }));
  const list = SEL.buildBrandApplicants(items, "salt");
  assert.deepEqual(list.map((a) => a.tiktok), SHAPES.map((s) => s[1]));
  assert.deepEqual(list.map((a) => a.tiktokFollowers), [47500, 11800, 283400, 888, 5, 744, 0, 600, 875, 2031, 517, 0]);
  list.forEach((a) => assert.ok(!/ig_other/.test(a.tiktok)));
  const extra = list.map((a) => Object.assign({}, a, { vivelyConfirmed: true }));
  const rows = CV.mergeConfirmed([], extra, CV.rowFields(false, false));
  assert.deepEqual(rows.map((r) => [r.tiktok, r.tiktokFollowers]), list.map((a) => [a.tiktok, a.tiktokFollowers]));
  rows.forEach((r) => assert.deepEqual(Object.keys(r).filter((k) => /tik/i.test(k)).sort(), ["tiktok", "tiktokFollowers"]));
  const run = await runPage({ path: "/c/abcdefgh12345678", payload: payload(rows.map((r) => ({ tiktok: r.tiktok, tiktokFollowers: r.tiktokFollowers }))) });
  const t = run.out();
  assert.ok(t.includes('href="https://www.tiktok.com/@sample_one"') && !t.includes("_t=ZS"), "tracking text is not carried");
  assert.ok(t.includes("47,500") && t.includes("744"));
  assert.ok(!t.includes("added by team"));
});

test("ttHandle and ttFollowers: long runs of spaces or junk are cut and cannot make the label match slow", () => {
  const t0 = Date.now();
  for (const bad of [" ".repeat(100000), "added by team" + " ".repeat(100000), "(" .repeat(100000)]) {
    assert.equal(CV.ttHandle(bad), "");
    assert.equal(CV.ttFollowers(bad), 0);
  }
  assert.ok(Date.now() - t0 < 500, "must stay fast");
  assert.equal(CV.ttHandle("name added by team   "), "name");
  assert.equal(CV.ttFollowers("744 added by team"), 744);
});

/* No-@ links, stray spaces, followers independent of the handle (2026-12-29). Made-up names of the same shapes as the real pastes. */
test("ttHandle: profile links without @, with stray spaces, any case, query, fragment, trailing slash, video path", () => {
  const ok = {
    "www.tiktok.com/samplea": "samplea", "tiktok.com/sampleb": "sampleb", "m.tiktok.com/samplec": "samplec", "https://tiktok.com/sampled": "sampled",
    "https:// www.tiktok.com/@sampleone_official": "sampleone_official", "www. tiktok.com / @samplee": "samplee", "https : // www . tiktok . com / @samplef": "samplef",
    "HTTPS://WWW.TIKTOK.COM/@Sample": "Sample", "Www.TikTok.com/Sample": "Sample", "tiktok.com/@sampleg": "sampleg",
    "https://www.tiktok.com/@sampleh?_t=8abc&_r=1": "sampleh", "https://www.tiktok.com/sampleh2?lang=en": "sampleh2", "tiktok.com/@samplei#top": "samplei", "tiktok.com/samplej/": "samplej",
    "https://www.tiktok.com/@samplek/video/7123456789012345678": "samplek", "tiktok.com/samplel/video/12": "samplel", "@samplem": "samplem", "samplen": "samplen",
    "tiktok.com/@samplep added by team": "samplep", "samplep2 (added by team)": "samplep2", "tiktok.com/@video": "video"
  };
  Object.keys(ok).forEach((k) => assert.equal(CV.ttHandle(k), ok[k], k));
  const bad = ["https://www.instagram.com/samplea", "instagram.com/@samplea", "https://youtu.be/abc123", "https://youtube.com/@x", "tiktok.com/discover", "tiktok.com/tag/food", "tiktok.com/video/123", "tiktok.com/t/ZT8abc", "https://vm.tiktok.com/ZSabc123/", "vm.tiktok.com/ZSabc",
    "tiktok.com", "www.tiktok.com/", "https://www.tiktok.com/@", "a@tiktok.com", "me@mail.com", "my name", "kim minji", "ftp://tiktok.com/@x", "javascript://tiktok.com/@x", "https://tiktok.com.evil.test/@x", "https://evil.test/tiktok.com/@x",
    "01012345678", "tiktok.com/@01012345678", "https://www.tiktok.com/@x y z", "tiktok.com/@" + "a".repeat(25)];
  bad.forEach((b) => assert.equal(CV.ttHandle(b), "", "dropped: " + b));
});

test("ttHandle: long space runs stay fast (no ReDoS)", () => {
  const t = Date.now();
  CV.ttHandle("https://" + " ".repeat(5000) + "www.tiktok.com/@x");
  CV.ttHandle("tiktok" + " ".repeat(5000) + ".com/@x");
  CV.ttHandle(" ".repeat(5000) + "x ".repeat(2000));
  assert.ok(Date.now() - t < 200);
});

test("ttPair: followers stand on their own; a failing handle never hides a valid count; blank and dash give nothing", () => {
  assert.deepEqual(CV.ttPair("https:// www.tiktok.com/@sampleone", "2031 added by team"), { tiktok: "sampleone", tiktokFollowers: 2031 });
  assert.deepEqual(CV.ttPair("www.tiktok.com/samplea", 875), { tiktok: "samplea", tiktokFollowers: 875 });
  assert.deepEqual(CV.ttPair("tiktok.com/@sampleb", "517"), { tiktok: "sampleb", tiktokFollowers: 517 });
  assert.deepEqual(CV.ttPair("", "1,200"), { tiktok: "", tiktokFollowers: 1200 });
  assert.deepEqual(CV.ttPair("my name", 900), { tiktok: "", tiktokFollowers: 900 });
  assert.deepEqual(CV.ttPair("", ""), { tiktok: "", tiktokFollowers: 0 });
  assert.deepEqual(CV.ttPair("-", "-"), { tiktok: "", tiktokFollowers: 0 });
  assert.deepEqual(CV.ttPair(null, undefined), { tiktok: "", tiktokFollowers: 0 });
});

test("mergeConfirmed: a followers-only applicant adds the count to an existing row without a handle", () => {
  const rows = [{ handle: "@kim_a", tiktok: "", tiktokFollowers: 0 }];
  const out = CV.mergeConfirmed(rows, [{ handle: "@kim_a", tiktok: "", tiktokFollowers: "2031 added by team" }], ["handle", "tiktok", "tiktokFollowers"]);
  assert.equal(out[0].tiktokFollowers, 2031);
  assert.equal(out[0].tiktok, "");
});
