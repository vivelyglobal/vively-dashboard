/* Fixture server for the creator visuals (feat/creator-visuals). Run it on your own port:
     PORT=3310 METRICS=1 GENDER=0 node tools/creator-visuals-fixture.cjs
   It serves the REAL server/client-views.js, the REAL brand-page headers and the REAL client.html over a fake in-memory
   Mongo, with OBVIOUSLY FAKE demo creators (demo_*, sample_*, test_*). Nothing here reads a real sheet, a real database or
   a real creator. METRICS=1 stands in for the founder switch BRAND_SHOW_CREATOR_METRICS, GENDER=1 for BRAND_SHOW_GENDER,
   Engagement rate is parked (no field, no column). Open  http://127.0.0.1:PORT/__open  to be sent to the brand page. */
"use strict";
const REPO = require("path").resolve(__dirname, "..");
const express = require(REPO + "/node_modules/express");
const fs = require("fs"), path = require("path"), vm = require("vm"), crypto = require("crypto");
const CV = require(REPO + "/server/client-views.js");
const src = fs.readFileSync(REPO + "/server.js", "utf8");
const ctx = vm.createContext({ Object, String, Set, RegExp, Math, console, crypto, Buffer, Map, Number });
vm.runInContext(src.slice(src.indexOf("const PARTNER_STATUS = {"), src.indexOf("async function partnerCommentsCollection")) +
  "\nthis.api = { partnerStatusOf, partnerVisitSlot, partnerContentUrl, partnerSafeUrl };", ctx);
const real = ctx.api;
const helpers = { statusOf: real.partnerStatusOf, visitSlot: real.partnerVisitSlot, contentUrl: real.partnerContentUrl, safeUrl: real.partnerSafeUrl };

const dup = () => Object.assign(new Error("E11000"), { code: 11000 });
class Col { constructor() { this.docs = new Map(); this.unique = []; }
  _m(d, f) { return Object.entries(f).every(([k, v]) => (v && typeof v === "object" && ("$lt" in v || "$lte" in v)) ? d[k] !== undefined && ("$lt" in v ? d[k] < v.$lt : d[k] <= v.$lte) : (v && typeof v === "object" && "$exists" in v) ? ((d[k] !== undefined) === v.$exists) : d[k] === v); }
  async createIndex(s, o) { if (o && o.unique) this.unique.push(Object.keys(s)[0]); }
  _u(doc, ex) { for (const [id, d] of this.docs) for (const u of this.unique) if (id !== ex && d[u] !== undefined && d[u] === doc[u]) throw dup(); }
  async findOne(f) { for (const d of this.docs.values()) if (this._m(d, f)) return structuredClone(d); return null; }
  find(f) { const out = [...this.docs.values()].filter((d) => this._m(d, f)).map((d) => structuredClone(d)); return { toArray: async () => out }; }
  async insertOne(doc) { if (doc._id === undefined) doc = Object.assign({ _id: "ev_" + this.docs.size + "_" + Math.random().toString(36).slice(2) }, doc); if (this.docs.has(doc._id)) throw dup(); this._u(doc, null); this.docs.set(doc._id, structuredClone(doc)); return {}; }
  async updateOne(f, u, o) {
    for (const [id, d] of this.docs) if (this._m(d, f)) {
      const n = Object.assign({}, d, structuredClone(u.$set || {})); if (u.$inc) Object.keys(u.$inc).forEach((k) => { n[k] = (n[k] || 0) + u.$inc[k]; });
      this._u(n, id); this.docs.set(id, n); return { matchedCount: 1 };
    }
    if (o && o.upsert) { if (this.docs.has(f._id)) throw dup(); const doc = Object.assign({ _id: f._id }, structuredClone(u.$set)); this._u(doc, null); this.docs.set(f._id, doc); } return { matchedCount: 0 }; }
  async deleteOne(f) { for (const [id, d] of this.docs) if (this._m(d, f)) { this.docs.delete(id); return { deletedCount: 1 }; } return { deletedCount: 0 }; } }
const cols = {};
const client = { db: () => ({ collection: (n) => (cols[n] = cols[n] || new Col()) }) };

const CAMP = "cmp_fixture";
const NAMES = ["quill", "lumen", "pebble", "birch", "larch", "eddy", "acorn", "reed", "fable", "ember", "mint", "cedar", "fennel", "dune"];
const PRE = ["demo", "test", "demo", "demo", "demo", "sample", "sample", "sample", "demo", "sample", "sample", "sample", "test", "demo"];
const NAT = ["Korean", "Japanese", "Korean", "Thai", "French", "American", "Japanese", "Korean", "Vietnamese", "Thai", "Korean", "French", "Japanese", "American"];
const GEN = ["Female", "Female", "Female", "Male", "Female", "Female", "Female", "Male", "Female", "Female", "Male", "Female", "Other", "Female"];
const ST = [["live", "Uploaded"], ["live", "Uploaded"], ["live", "Uploaded"], ["live", "Uploaded"], ["shipped", "Waiting For upload"], ["shipped", "Waiting For upload"],
  ["confirmed", "Confirmed"], ["confirmed", "Confirmed"], ["confirmed", "Confirmed"], ["confirmed", "Confirmed"], ["live", "Uploaded"], ["confirmed", "Confirmed"], ["confirmed", "Confirmed"], ["confirmed", "Confirmed"]];
const VISIT = ["2026-12-20 18:00", "2026-12-18 13:00", "2026-12-15 17:00", "2026-12-14 12:00", "2026-12-30 19:00", "2027-01-03 12:30", "2027-01-05 11:00", "", "2027-01-06 15:00", "2027-01-08 10:30", "2026-12-12 16:00", "", "2027-01-10 14:00", "2027-01-12 13:00"];
const creators = [], participants = [], socialContent = [];
NAMES.forEach((n, i) => {
  const handle = PRE[i] + "_" + n;
  creators.push({ id: "c" + i, handle: "@" + handle, name: "Fake Person " + i, followers: 25000 + ((i * 7919) % 14) * 41000, nationality: NAT[i], gender: GEN[i], age: 22 + i });
  participants.push({ id: "p" + i, campaignId: CAMP, creatorId: "c" + i, stage: ST[i][0], importedStatus: ST[i][1], confirmedVisitAt: VISIT[i], headcount: "2", ...(process.env.WIDE === "1" && i % 2 === 0 ? { otherSns: "YouTube, TikTok" } : {}) });
  if (ST[i][1] === "Uploaded") socialContent.push({ ...(process.env.WIDE === "1" ? { format: "Reel" } : {}), participantId: "p" + i, postedAt: new Date(Date.parse(VISIT[i].slice(0, 10)) + 2 * 864e5).toISOString().slice(0, 10), url: "https://www.instagram.com/reel/fake" + i + "/", postUrl: "https://www.instagram.com/reel/fake" + i + "/", views: 24000 + i * 5100, likes: 1200 + i * 90, comments: 40 + i, shares: 20 + i, saves: 55 });
});
const db = { campaigns: [{ id: CAMP, brand: "Sample Brand Co", name: "Sample Jongno visit (demo data)", status: "live", start: "2026-12-01", end: "2027-01-31", targetCreators: 14 }],
  creators, participants, socialContent, partnerLinks: [], settings: {} };

/* demo reach entries: handle, views newest first (as read), er, read day. One creator has only two posts read, three have no entry at all. */
const READ_AT = /^\d{4}-\d{2}-\d{2}$/.test(process.env.READ_AT || "") ? process.env.READ_AT : "2026-12-26";   /* READ_AT lets a test make every reading old or future */
const entry = (handle, views) => ({ handle, views, posts: views.filter(Boolean).length, readAt: READ_AT, thumbKeys: [], avatarKey: "" });
const reach = [
  entry("demo_quill", [166400, 131000, 142000]), entry("test_lumen", [159100, 118300, 99800]), entry("demo_pebble", [82700, 96000, 52000]),
  entry("demo_birch", [41200, 47000, 30500]), entry("demo_larch", [23800, 29600, 17900]), entry("sample_eddy", [15800, 19000, 11200]),
  entry("sample_acorn", [22200, 19800, 14100]), entry("sample_reed", [38000, 33500, 24100]), entry("demo_fable", [8400, 9700, 5200]),
  entry("sample_ember", [11600, null, 8800]), entry("sample_mint", [62900, 51000, 38700]), entry("sample_cedar", [27100, 21900, 17400])
];
if (process.env.EMPTY === "1") reach.length = 0;   /* EMPTY=1: no readings stored at all (the no-data state) */
const ON = (v) => /^(1|true|on|yes)$/i.test(String(v || ""));
const METRICS = ON(process.env.METRICS), GENDER = ON(process.env.GENDER);
const cv = CV.createClientViews({ getMongoClient: async () => client, MONGODB_DB: "fx", MONGODB_URI: "fake://",
  loadWorkspaceDoc: async () => ({ db, revision: 5, savedAt: "2026-12-25T09:00:00Z" }), getWorkspaceRevision: async () => 5,
  requireStaff: (h) => async (q, r) => { q.session = { email: "fixture@example.test" }; return h(q, r); },
  rateLimiter: () => () => true, clientIp: () => "10.0.0.1", helpers, pageFile: REPO + "/client.html",
  showGender: () => GENDER, showCreatorMetrics: () => METRICS, creatorReach: async () => reach,
  log: { error: console.error, warn() {}, log() {} } });
const app = express(); app.use(express.json()); cv.mount(app);
app.use("/fonts", express.static(path.join(REPO, "public-fonts"), { index: false, redirect: false, dotfiles: "ignore", etag: false, lastModified: false,
  setHeaders(res, f) { res.setHeader("X-Content-Type-Options", "nosniff"); if (/\.woff2$/i.test(f)) { res.setHeader("Content-Type", "font/woff2"); res.setHeader("Cross-Origin-Resource-Policy", "same-origin"); } } }));
const PORT = Number(process.env.PORT || 3310);
let TOKEN = "", LINK = "";
app.get("/__token", (q, r) => r.json({ token: TOKEN }));
app.post("/__drop", (q, r) => { reach.length = 0; r.json({ ok: true }); });   /* test only: empties the demo store to show nothing is cached */
app.get("/__open",(q, r) => r.redirect("/c/" + TOKEN));
const server = app.listen(PORT, "127.0.0.1", async () => {
  const post = (p, b) => fetch("http://127.0.0.1:" + PORT + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
  const j = await post("/api/client-links", { campaignId: CAMP, open: true });
  TOKEN = j.token; LINK = j.link && j.link.id;
  console.log("ready port", PORT, "pid", process.pid, "metrics", METRICS, "gender", GENDER);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
