/* The Website section's read-only relay: browser -> this server -> the website.

   The browser never holds a key for the website. It calls /api/website/*
   on this server (staff only, behind the same session and two-step sign-in
   as everything else). This server then calls the website's read-only
   service endpoints (admin-service-*) with a read key that lives only in its
   own environment.

   What it does on purpose:
     - GET only. Every other method on /api/website/* is refused, so there
       is no write path to the website from here (that is a later release);
     - an allow-list of four routes. The browser never chooses the upstream
       path. It may send only the few query parameters each route declares
       (page, sort, status ...), each checked here with the same rules the
       website applies; anything else is refused and never forwarded;
     - an allow-list of FIELDS per route. Anything the website sends beyond
       the list (an email, a phone number, a real name, a message) is dropped
       here and never reaches the browser, even if the website adds it by
       mistake. Text fields that look like an email or phone number are
       replaced by "[hidden]" as a second line of defence;
     - fail closed. Missing, malformed or weak settings mean the routes
       answer "not set up" and nothing is fetched. A failed or malformed
       answer is an ERROR, never an empty list or a zero;
     - a timeout, a size cap, no redirects (a redirect would carry the key
       somewhere else), and a few minutes of cache (bounded) so the website
       is not hit on every click.

   Settings (names only; values live in the server environment):
     WEBSITE_API_URL            base address of the website's service endpoints,
                                e.g. https://<website host>/api  (the route names
                                admin-service-overview etc. are appended)
     WEBSITE_SERVICE_KEY_READ   the read-only key, sent as x-vively-service-key
     WEBSITE_API_MOCK=1         development only: FAKE data, no website needed.
                                Ignored when NODE_ENV=production or RENDER=true.
     WEBSITE_SECTION_EMAILS     who may use the section at all (named list; empty = nobody)
   The WRITE key is never read by this file. */

"use strict";

const mock = require("./website-mock.js");

const TIMEOUT_MS = 8000;
const CACHE_MS = 3 * 60 * 1000;
const APPLICATIONS_CACHE_MS = 10 * 1000;  /* a new application has to show up promptly */
const FORCE_GAP_MS = 10 * 1000;          /* "Refresh" cannot hammer the website */
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;
const KEY_HEADER = "x-vively-service-key";

/* ---- what the browser may ask for ------------------------------------ */

const PAGING = {
  page: { type: "int", min: 1, max: 100 },
  pageSize: { type: "int", min: 1, max: 50 }
};
const TEST = { includeTest: { type: "bool" } };
const CAMPAIGN_STATUSES = ["draft", "pending_review", "revision_requested", "rejected", "approved", "published",
  "application_closed", "in_progress", "completed", "archived"];
const APPLICATION_STATUSES = ["pending", "approved", "done", "applied", "under_review", "shortlisted", "selected", "rejected", "confirmed", "withdrawn"];

/* Route names and parameters follow the website's read API report (file 63):
   GET <base>/admin-service-overview | -creators | -applications | -campaigns. */
const ROUTES = {
  overview: { path: "/admin-service-overview", params: { ...TEST } },
  creators: { path: "/admin-service-creators", params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["joined_desc", "joined_asc", "username_asc"] },
    username: { type: "pattern", re: /^[a-z0-9._]{1,30}$/ } } },
  applications: { path: "/admin-service-applications", cacheMs: APPLICATIONS_CACHE_MS, params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["created_desc", "created_asc"] },
    status: { type: "enum", values: APPLICATION_STATUSES },
    campaignId: { type: "pattern", re: /^[a-f0-9]{24}$/ } } },
  campaigns: { path: "/admin-service-campaigns", params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["created_desc", "created_asc", "title_asc"] },
    status: { type: "enum", values: CAMPAIGN_STATUSES.concat(["legacy"]) } } },
  /* R2: one campaign in full (for the editor) and the approval queue / trash */
  campaign: { path: "/admin-service-campaign-detail", required: ["id"], params: { id: { type: "pattern", re: /^[a-f0-9]{24}$/ } } },
  approvals: { path: "/admin-service-approvals", params: { ...PAGING, view: { type: "enum", values: ["queue", "trash"] } } }
};

/* Returns { ok: true, value: {name: canonicalString}, force } or { ok: false }.
   Only plain strings are accepted (an array or nested object from a crafted
   query is refused), only declared names, only valid values. */
function parseParams(query, spec) {
  const value = {};
  let force = false;
  for (const name of Object.keys(query || {})) {
    const raw = query[name];
    if (typeof raw !== "string") return { ok: false };
    if (name === "fresh") { if (raw !== "1") return { ok: false }; force = true; continue; }
    const p = Object.prototype.hasOwnProperty.call(spec, name) ? spec[name] : null;
    if (!p || !raw.length || raw.length > 64 || raw.indexOf("$") !== -1) return { ok: false };
    if (p.type === "int") {
      if (!/^\d{1,9}$/.test(raw) || Number(raw) < p.min || Number(raw) > p.max) return { ok: false };
      value[name] = String(Number(raw));
    } else if (p.type === "bool") {
      if (raw === "true" || raw === "1") value[name] = "true";
      else if (raw === "false" || raw === "0") value[name] = "false";
      else return { ok: false };
    } else if (p.type === "enum") {
      if (p.values.indexOf(raw) === -1) return { ok: false };
      value[name] = raw;
    } else if (p.type === "pattern") {
      if (!p.re.test(raw)) return { ok: false };
      value[name] = raw;
    } else return { ok: false };
  }
  return { ok: true, value, force };
}
const queryString = (value) => Object.keys(value).sort().map((k) => k + "=" + encodeURIComponent(value[k])).join("&");

/* ---- settings --------------------------------------------------------- */

const isProduction = (env) =>
  String(env.NODE_ENV || "").trim().toLowerCase() === "production" ||
  String(env.RENDER || "").trim().toLowerCase() === "true";

const isLoopback = (h) => /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(h);

/* Returns { mode: "mock" } | { mode: "live", base, key } | { mode: "off", reason, missing }.
   Never returns or logs a value of the key. */
function readConfig(env) {
  env = env || {};
  const prod = isProduction(env);
  const wantsMock = String(env.WEBSITE_API_MOCK || "").trim() === "1";
  if (wantsMock && !prod) return { mode: "mock" };

  const url = String(env.WEBSITE_API_URL || "").trim();
  const key = String(env.WEBSITE_SERVICE_KEY_READ || "").trim();
  const missing = [];
  if (!url) missing.push("WEBSITE_API_URL");
  if (!key) missing.push("WEBSITE_SERVICE_KEY_READ");
  if (missing.length) return { mode: "off", reason: "missing", missing, mockIgnored: wantsMock && prod };

  let u;
  try { u = new URL(url); } catch (e) { return { mode: "off", reason: "bad_url", missing: ["WEBSITE_API_URL"] }; }
  const okProto = u.protocol === "https:" || (u.protocol === "http:" && !prod && isLoopback(u.hostname));
  if (!okProto || u.username || u.password || u.search || u.hash) {
    return { mode: "off", reason: "bad_url", missing: ["WEBSITE_API_URL"] };
  }
  /* header-safe, and at least as long as the website itself requires (32) */
  if (key.length < 32 || !/^[\x21-\x7e]+$/.test(key)) {
    return { mode: "off", reason: "weak_key", missing: ["WEBSITE_SERVICE_KEY_READ"] };
  }
  return { mode: "live", base: u.origin + u.pathname.replace(/\/+$/, ""), key };
}

/* ---- who may use the section ------------------------------------------
   Being staff is not enough: the creator list is identifying data, so the
   section has its own named list, WEBSITE_SECTION_EMAILS (comma, space or
   semicolon separated, like ADMIN_EMAILS). Empty or unset means NOBODY. The
   check runs here, on the server, on every route; hiding the menu entry in
   the browser is only a courtesy. */
function parseAllowList(raw) {
  return String(raw || "").split(/[,\s;]+/)
    .map((s) => s.trim().replace(/^["']+|["']+$/g, "").trim().toLowerCase())
    .filter((s) => s.indexOf("@") !== -1);
}

/* ---- cleaning what the website sends ---------------------------------- */

class BadShape extends Error {}

/* control characters, zero-width and line/paragraph separators */
const CONTROL_RE = new RegExp("[\u0000-\u001f\u007f​-‏  ]", "g");
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_RE = /\+?\d[\d\s().-]{8,}\d/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;
const KST_MS = 9 * 3600 * 1000;

/* plain text, capped, no control characters; looks like contact data -> hidden */
function str(v, max, opts) {
  if (typeof v !== "string") return "";
  const s = v.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim().slice(0, max || 120);
  if (EMAIL_RE.test(s)) return "[hidden]";
  if (opts && opts.phone && PHONE_RE.test(s)) return "[hidden]";
  return s;
}
const int = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1e9) : null);
const validDay = (d) => {
  const t = Date.parse(d + "T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? d : "";
};
/* A date, as the website's day in Korea time. A plain YYYY-MM-DD is kept as it
   is; a full timestamp (the website sends ISO instants) is moved to Korea time
   first, so a sign-up at 23:30 UTC lands on the right Korean day. The time of
   day is dropped: staff need the day, not the minute. */
function day(v) {
  if (typeof v !== "string" || !DATE_RE.test(v)) return "";
  if (v.length === 10) return validDay(v);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return "";
  return new Date(t + KST_MS).toISOString().slice(0, 10);
}
const month = (v) => (typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : "");
const oneOf = (v, list, fallback) => (typeof v === "string" && list.indexOf(v) !== -1 ? v : fallback);
const needObj = (v, what) => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new BadShape(what); return v; };
const needInt = (v, what) => { const n = int(v); if (n === null) throw new BadShape(what); return n; };
const needArr = (v, what) => { if (!Array.isArray(v)) throw new BadShape(what); return v; };

/* a page of rows: counts are required, rows are cleaned one by one */
function page(p, maxRows) {
  needObj(p, "payload");
  const list = needArr(p.items, "items").filter((r) => r && typeof r === "object" && !Array.isArray(r)).slice(0, maxRows || 50);
  const out = { page: needInt(p.page, "page"), pageSize: needInt(p.pageSize, "pageSize"), total: needInt(p.total, "total"), totalPages: needInt(p.totalPages, "totalPages") };
  return { list, out };
}

function series(s, what) {
  needObj(s, what);
  const pairs = (arr, keyName, check) => needArr(arr, what + "." + keyName).slice(-60).map((r) => {
    const k = r && check(r[keyName]), n = r && int(r.count);
    if (!k || n === null) throw new BadShape(what + " row");
    return { [keyName]: k, count: n };
  });
  return {
    total: needInt(s.total, what + ".total"), today: needInt(s.today, what + ".today"),
    thisWeek: needInt(s.thisWeek, what + ".thisWeek"), thisMonth: needInt(s.thisMonth, what + ".thisMonth"),
    daily: pairs(s.daily, "date", (d) => day(d)),
    weekly: pairs(s.weekly, "weekStart", (d) => day(d)),
    monthly: pairs(s.monthly, "month", month),
    truncated: s.truncated === true
  };
}

/* Aggregate counts a newer website sends. Absent or malformed means null, and
   the screen shows an empty state: an older website must not break the page.
   Names and keys are checked so typed text cannot ride along. */
const REGION_KEYS = ["east_asia", "southeast_asia", "south_asia", "europe", "americas", "elsewhere"];
const PLATFORM_KEYS = ["instagram_only", "instagram_tiktok", "tiktok_only", "other", "not_set"];
const COUNTRY_RE = /^[A-Za-z][A-Za-z .-]{1,39}$/;

function keyedCounts(list, name, keys) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const k of keys) {
    const row = list.find((r) => r && r[name] === k);
    const n = row ? int(row.count) : null;
    if (n === null) return null;
    out.push({ [name]: k, count: n });
  }
  return out;
}
function nationalityList(p) {
  if (!p || typeof p !== "object" || !Array.isArray(p.items)) return null;
  const unrecognised = int(p.unrecognised);
  if (unrecognised === null) return null;
  const items = p.items.slice(0, 200)
    .filter((r) => r && typeof r.name === "string" && COUNTRY_RE.test(r.name) && int(r.count) !== null)
    .map((r) => ({ name: r.name, count: int(r.count) }))
    .sort((a, b) => b.count - a.count);
  return { items, unrecognised };
}
function optionalSeries(s) {
  try { return s ? series(s, "campaigns") : null; } catch (e) { if (e instanceof BadShape) return null; throw e; }
}

function shapeOverview(p) {
  needObj(p, "payload");
  const t = Date.parse(p.asOf);
  if (typeof p.asOf !== "string" || !Number.isFinite(t)) throw new BadShape("asOf");
  const a = p.activeCreators && typeof p.activeCreators === "object" ? p.activeCreators : null;
  const tracked = a && a.status === "tracked";
  return {
    /* "today" is the website's own Korean calendar day, not the browser's */
    asOf: new Date(t).toISOString(), asOfDate: new Date(t + KST_MS).toISOString().slice(0, 10),
    timezone: str(p.timezone, 40), weekStartsOn: oneOf(p.weekStartsOn, ["Monday", "Sunday"], "Monday"),
    includeTest: p.includeTest === true,
    creators: series(p.creators, "creators"),
    applications: series(p.applications, "applications"),
    /* anything but a tracked answer is "not tracked yet": the screen says so instead of showing 0 */
    activeCreators: tracked && int(a.last30d) !== null
      ? { last24h: int(a.last24h), last7d: int(a.last7d), last30d: int(a.last30d) } : null,
    campaigns: optionalSeries(p.campaigns),
    nationalities: nationalityList(p.nationalities),
    regions: keyedCounts(p.regions, "region", REGION_KEYS),
    campaignPlatforms: keyedCounts(p.campaignPlatforms, "group", PLATFORM_KEYS)
  };
}

const CREATOR_ACTIVE = ["active", "inactive", "not tracked yet"];
function shapeCreators(p) {
  const { list, out } = page(p);
  out.activeMeaning = str(p.activeMeaning, 60);
  out.items = list.map((r) => {
    const a = r.applicationCounts && typeof r.applicationCounts === "object" ? r.applicationCounts : {};
    const by = {};
    if (a.byStatus && typeof a.byStatus === "object") {
      APPLICATION_STATUSES.forEach((s) => { const n = int(a.byStatus[s]); if (n !== null) by[s] = n; });
    }
    return {
      username: str(r.username, 40, { phone: true }),
      /* free text typed by the creator: contact-like patterns are hidden */
      nationality: str(r.nationality, 60, { phone: true }),
      residence: str(r.residence, 60, { phone: true }),
      joinedAt: day(r.joinedAt),
      isTest: r.isTest === true,
      applications: { total: int(a.total), byStatus: by },
      activeStatus: oneOf(r.activeStatus, CREATOR_ACTIVE, "not tracked yet")
    };
  });
  return out;
}

function shapeApplications(p) {
  const { list, out } = page(p);
  /* null = the website did not say (older website) */
  out.hiddenTest = int(p.hiddenTest);
  out.items = list.map((r) => ({
    id: str(r.id, 64),
    campaignId: str(r.campaignId, 64),
    campaignRemoved: r.campaignRemoved === true,
    campaignTitle: str(r.campaignTitle, 150),
    username: str(r.creatorUsername, 40, { phone: true }),
    status: oneOf(r.status, APPLICATION_STATUSES, "unknown"),
    appliedAt: day(r.appliedAt),
    reviewedAt: day(r.reviewedAt)
  }));
  return out;
}

function shapeCampaigns(p) {
  const { list, out } = page(p);
  out.items = list.map((r) => ({
    id: str(r.id, 64),
    title: str(r.title, 150),
    brand: str(r.brand, 100),
    category: str(r.category, 60),
    status: oneOf(r.status, CAMPAIGN_STATUSES.concat(["legacy"]), "unknown"),
    isActive: typeof r.isActive === "boolean" ? r.isActive : null,
    deadline: day(r.deadline),
    applicants: int(r.applicationCount),
    approved: int(r.approvedCount),
    spots: int(r.spots),
    live: r.live === true,
    paused: r.paused === true
  }));
  return out;
}

/* ---- R2: campaign detail, approvals ------------------------------------
   Campaign text is the campaign's own business text, not creator data, so it is
   NOT masked (masking would corrupt a save). It is only stripped of control
   characters and capped; every screen escapes it. Who-can-apply is stored by
   the website but never passed to the browser. */
const CONTROL_KEEP_NL = new RegExp("[" + [[0, 8], [11, 12], [14, 31], [127, 127]].map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");
const longText = (v, max) => (typeof v === "string" ? v.replace(CONTROL_KEEP_NL, "").slice(0, max) : "");
const plain = (v, max) => (typeof v === "string" ? v.replace(CONTROL_RE, " ").slice(0, max) : "");
/* a staff address (not creator data); anything that is not shaped like one is dropped */
const staff = (v) => (typeof v === "string" && /^[^\s@<>"']{1,64}@[^\s@<>"']{1,120}$/.test(v.trim()) ? v.trim().toLowerCase() : "");
const EDIT_STATES = ["draft", "pending_review", "revision_requested", "rejected", "live", "hidden", "trashed", "locked"];
const REVISION_KINDS = ["listing", "edit", "show"];
const REVISION_STATES = ["draft", "pending", "changes_requested"];
const CONTENT_NAMES = ["title", "brand", "category", "description", "location", "experienceType", "contentType", "platform",
  "minFollowers", "budget", "deadline", "spots", "imageUrl", "guidelines", "targetAudience", "campaignKind", "venueAddress", "applyQuestions",
  "visitSlots", "visitTimeSlots", "allowVisitReschedule", "rewardProducts",
  "shippingDetails", "brandAvatar", "contentRequirement", "rewardItems", "selectionDate", "shipmentDate", "contentDueDate", "referenceUrl", "avoidGuidelines", "recommendedGuidelines", "tagAccounts", "requiredHashtags", "captionGuidelines", "captionProhibitions", "captionRecommendations"];
/* the rest of the listing, with the website's own caps */
const LONG_FIELDS = { shippingDetails: 1000, brandAvatar: 1000, contentRequirement: 200, rewardItems: 4000, selectionDate: 40, shipmentDate: 40, contentDueDate: 40,
  referenceUrl: 1000, avoidGuidelines: 4000, recommendedGuidelines: 4000, tagAccounts: 1000, requiredHashtags: 1000, captionGuidelines: 4000, captionProhibitions: 4000, captionRecommendations: 4000 };

function shapeFields(f) {
  const o = isPlainObj(f) ? f : {}, out = {};
  const s = (k, max) => { if (o[k] !== undefined && o[k] !== null) out[k] = plain(typeof o[k] === "number" ? String(o[k]) : o[k], max); };
  s("title", 200); s("brand", 200); s("category", 100); s("location", 200); s("experienceType", 200); s("contentType", 200);
  s("platform", 100); s("minFollowers", 50); s("budget", 100); s("deadline", 40); s("imageUrl", 500); s("campaignKind", 10);
  if (o.description !== undefined && o.description !== null) out.description = longText(o.description, 5000);
  if (o.spots === null || int(o.spots) !== null) { if (o.spots !== undefined) out.spots = o.spots === null ? null : int(o.spots); }
  if (Array.isArray(o.guidelines)) out.guidelines = o.guidelines.slice(0, 50).map((g) => plain(g, 500));
  if (Array.isArray(o.targetAudience)) out.targetAudience = o.targetAudience.slice(0, 30).filter(isPlainObj).map((r) => ({ label: plain(r.label, 100), value: plain(r.value, 300) }));
  s("venueAddress", 300);
  for (const [k, max] of Object.entries(LONG_FIELDS)) if (typeof o[k] === "string") out[k] = longText(o[k], max);
  if (Array.isArray(o.rewardProducts)) out.rewardProducts = o.rewardProducts.slice(0, 20).filter(isPlainObj).map((x) => ({ name: plain(x.name, 200), imageUrl: plain(x.imageUrl, 1000), option: plain(x.option, 200), color: plain(x.color, 20) }));
  if (Array.isArray(o.visitSlots)) out.visitSlots = o.visitSlots.slice(0, 60).map((v) => plain(v, 10));
  if (Array.isArray(o.visitTimeSlots)) out.visitTimeSlots = o.visitTimeSlots.slice(0, 120).map((v) => plain(v, 16));
  if (typeof o.allowVisitReschedule === "boolean") out.allowVisitReschedule = o.allowVisitReschedule;
  const q = o.applyQuestions;
  if (isPlainObj(q)) out.applyQuestions = { secondaryUsage: q.secondaryUsage === true, contentTypes: q.contentTypes !== false, otherSns: q.otherSns !== false };
  return out;
}
function isPlainObj(v) { return v && typeof v === "object" && !Array.isArray(v); }

function shapeDetail(p) {
  needObj(p, "payload");
  const state = oneOf(p.state, EDIT_STATES, null);
  if (!state || typeof p.id !== "string" || !/^[a-f0-9]{24}$/.test(p.id)) throw new BadShape("detail");
  let revision = null;
  if (p.revision) {
    const r = needObj(p.revision, "revision");
    const kind = oneOf(r.kind, REVISION_KINDS, null), rs = oneOf(r.state, REVISION_STATES, null);
    if (!kind || !rs || typeof r.id !== "string" || !/^[a-f0-9]{24}$/.test(r.id) || int(r.version) === null) throw new BadShape("revision");
    revision = { id: r.id, kind, state: rs, version: r.version, fields: shapeFields(r.fields), submittedBy: staff(r.submittedBy),
      submittedAt: day(r.submittedAt), reviewNote: longText(r.reviewNote, 500) };
  }
  return {
    id: p.id, state, status: plain(p.status, 30), isActive: p.isActive === true, hidden: p.hidden === true, closed: p.closed === true, paused: p.paused === true,
    trashed: p.trashed === true, version: needInt(p.version, "version"), fields: shapeFields(p.fields), reviewNote: longText(p.reviewNote, 500),
    approvedBy: staff(p.approvedBy), approvedAt: day(p.approvedAt), submittedBy: staff(p.submittedBy), createdAt: day(p.createdAt), updatedAt: day(p.updatedAt), revision
  };
}

function shapeApprovals(p) {
  const { list, out } = page(p);
  out.view = oneOf(p.view, ["queue", "trash"], "queue");
  if (out.view === "trash") {
    out.items = list.map((r) => ({ campaignId: plain(r.campaignId, 40), title: plain(r.title, 150), brand: plain(r.brand, 100), trashedAt: day(r.trashedAt), trashedBy: staff(r.trashedBy) }));
    return out;
  }
  const c = isPlainObj(p.counts) ? p.counts : {};
  out.counts = { listing: int(c.listing) || 0, edit: int(c.edit) || 0, show: int(c.show) || 0 };
  out.items = list.map((r) => ({
    revisionId: plain(r.revisionId, 40), campaignId: plain(r.campaignId, 40), kind: oneOf(r.kind, REVISION_KINDS, "edit"),
    title: plain(r.title, 150), brand: plain(r.brand, 100),
    changedFields: (Array.isArray(r.changedFields) ? r.changedFields : []).filter((n) => CONTENT_NAMES.concat(["applyRules"]).indexOf(n) !== -1).slice(0, 30),
    submittedBy: staff(r.submittedBy), submittedAt: day(r.submittedAt)
  }));
  return out;
}

ROUTES.overview.shape = shapeOverview;
ROUTES.creators.shape = shapeCreators;
ROUTES.applications.shape = shapeApplications;
ROUTES.campaigns.shape = shapeCampaigns;
ROUTES.campaign.shape = shapeDetail;
ROUTES.approvals.shape = shapeApprovals;

/* ---- talking to the website ------------------------------------------- */

class UpstreamError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function readCapped(res) {
  const len = Number(res.headers && res.headers.get && res.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_BYTES) throw new UpstreamError(502, "bad_response", "too large");
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new UpstreamError(502, "bad_response", "too large");
  return text;
}

async function fetchUpstream(cfg, fetchImpl, name, qs, timeoutMs) {
  let res;
  try {
    res = await fetchImpl(cfg.base + ROUTES[name].path + (qs ? "?" + qs : ""), {
      method: "GET",
      headers: { [KEY_HEADER]: cfg.key, accept: "application/json", "user-agent": "vively-dashboard" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS)
    });
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new UpstreamError(timedOut ? 504 : 502, timedOut ? "timeout" : "unreachable", "no answer");
  }
  if (res.status === 401 || res.status === 403) throw new UpstreamError(502, "upstream_refused", "refused");
  if (res.status === 429) throw new UpstreamError(502, "upstream_busy", "rate limited");
  if (!res.ok) throw new UpstreamError(502, "upstream_error", "status " + res.status);
  let json;
  try { json = JSON.parse(await readCapped(res)); }
  catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError(502, "bad_response", "not json");
  }
  try { return ROUTES[name].shape(json); }
  catch (e) {
    if (e instanceof BadShape) throw new UpstreamError(502, "bad_response", "unexpected shape");
    throw e;
  }
}

const MESSAGES = {
  not_configured: "The website connection is not set up on the dashboard server, so nothing is shown.",
  timeout: "The website did not answer in time.",
  unreachable: "The website could not be reached.",
  upstream_refused: "The website refused the dashboard's key.",
  upstream_busy: "The website asked the dashboard to slow down. Try again in a minute.",
  upstream_error: "The website returned an error.",
  bad_response: "The website sent an answer the dashboard could not read.",
  bad_request: "That request was not understood.",
  no_access: "You do not have access to the Website section."
};

/* ---- routes ------------------------------------------------------------- */

function mountWebsiteApi(app, deps) {
  const requireStaff = deps.requireStaff;
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now || Date.now;
  const cacheMs = deps.cacheMs == null ? CACHE_MS : deps.cacheMs;
  const cfg = readConfig(env);
  const allowed = parseAllowList(env.WEBSITE_SECTION_EMAILS);
  if (!allowed.length) console.error("Website section: WEBSITE_SECTION_EMAILS is empty, so nobody can use it.");
  /* staff first (401 / 403 from requireStaff), then the section's own list */
  const guard = (handler) => requireStaff((req, res) => {
    const who = String((req.session && req.session.email) || "").trim().toLowerCase();
    if (!who || allowed.indexOf(who) === -1) {
      res.set("Cache-Control", "no-store");
      return res.status(403).json({ ok: false, code: "no_access", error: MESSAGES.no_access });
    }
    return handler(req, res);
  });

  if (cfg.mode === "mock") console.log("WEBSITE_API_MOCK is on: the Website section shows SAMPLE data only (development).");
  else if (cfg.mode === "live") console.log("Website section: read-only connection configured.");
  else console.error("Website section is OFF (" + cfg.reason + "; check: " + cfg.missing.join(", ") + ")." +
    (cfg.mockIgnored ? " WEBSITE_API_MOCK is ignored in production." : ""));

  const cache = new Map();      /* "route?query" -> { at, data }, oldest first, bounded */
  const inflight = new Map();   /* same key -> Promise<{at, data}> */

  const fail = (res, status, code) => res.status(status).json({ ok: false, code, error: MESSAGES[code] || "The website data could not be loaded." });

  async function obtain(name, value, fresh, timeoutMs) {
    const qs = queryString(value), key = name + "?" + qs;
    const hit = cache.get(key);
    const age = hit ? now() - hit.at : Infinity;
    const keep = ROUTES[name].cacheMs == null ? cacheMs : Math.min(cacheMs, ROUTES[name].cacheMs);
    if (hit && age < (fresh ? Math.min(keep, FORCE_GAP_MS) : keep)) return { data: hit.data, at: hit.at, cached: true };
    if (inflight.has(key)) return inflight.get(key).then((r) => ({ data: r.data, at: r.at, cached: false }));
    const p = (async () => {
      const data = cfg.mode === "mock"
        ? ROUTES[name].shape(mock.payload(name, new Date(now()), value))
        : await fetchUpstream(cfg, fetchImpl, name, qs, timeoutMs);
      const rec = { at: now(), data };
      cache.delete(key);
      cache.set(key, rec);        /* only a good answer is ever cached */
      while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      return rec;
    })();
    inflight.set(key, p);
    try { const r = await p; return { data: r.data, at: r.at, cached: false }; }
    finally { inflight.delete(key); }
  }

  const noStore = (res) => res.set("Cache-Control", "no-store");

  /* R2: the one write route (POST /api/website/edit), in its own file. It is
     mounted here so it sits behind the same two guards and BEFORE the
     catch-all at the bottom. */
  const edit = require("./website-edit.js").mount(app, { env, fetchImpl, now, guard, readCfg: cfg, invalidate: () => cache.clear(), onDecision: deps.onDecision, visitFor: deps.visitFor, bookTokenFor: deps.bookTokenFor, syncFor: deps.syncFor, onVisitSynced: deps.onVisitSynced, onCreatorRead: deps.onCreatorRead });

  /* brand application forms (one Google Sheet, read only), in its own file */
  require("./brand-forms.js").mount(app, Object.assign({ env, fetchImpl, now, guard, sameOrigin: edit.sameOrigin, sample: cfg.mode === "mock" }, deps.brandForms || {}));

  app.get("/api/website/status", guard((req, res) => {
    noStore(res);
    const info = edit.info(req);
    res.json({ ok: true, mode: cfg.mode === "off" ? "off" : cfg.mode === "mock" ? "sample" : "live",
      reason: cfg.mode === "off" ? cfg.reason : undefined, readOnly: info.edit !== "on", edit: info.edit, approver: info.approver });
  }));

  /* The brand's picks for one website campaign, for the review screen: application
     ids and "accept" / "optional" only, from the dashboard's own selection data.
     Read only; approvers only; the website is not asked. */
  app.get("/api/website/brand-picks", guard(async (req, res) => {
    noStore(res);
    if (!edit.info(req).approver) return res.status(403).json({ ok: false, code: "not_approver", error: "Only an approver can do this." });
    const wid = req.query.campaignId;
    if (typeof wid !== "string" || !/^[a-f0-9]{24}$/.test(wid)) return fail(res, 400, "bad_request");
    try {
      const data = deps.brandPicks ? await deps.brandPicks(wid) : null;
      if (data) return res.json({ ok: true, data });
    } catch (e) { console.error("Brand picks could not be read: %s", e && e.message); }
    res.status(503).json({ ok: false, code: "picks_unavailable", error: "Brand picks could not be read." });
  }));

  for (const name of Object.keys(ROUTES)) {
    app.get("/api/website/" + name, guard(async (req, res) => {
      noStore(res);
      const q = parseParams(req.query, ROUTES[name].params);
      if (!q.ok) return fail(res, 400, "bad_request");
      if ((ROUTES[name].required || []).some((k) => !q.value[k])) return fail(res, 400, "bad_request");
      if (cfg.mode === "off") return fail(res, 503, "not_configured");
      try {
        const r = await obtain(name, q.value, q.force);
        res.json({ ok: true, source: cfg.mode === "mock" ? "sample" : "website", fetchedAt: new Date(r.at).toISOString(), cached: r.cached, data: r.data });
      } catch (e) {
        if (e instanceof UpstreamError) {
          console.error("Website read failed: %s (%s)", name, e.code);
          return fail(res, e.status, e.code);
        }
        console.error("Website read crashed: %s: %s", name, e && e.message);
        return fail(res, 500, "upstream_error");
      }
    }));
  }

  /* Anything else under /api/website is refused here, so it never falls
     through to the page catch-all and no write method can reach anything. */
  app.all("/api/website/*", guard((req, res) => {
    noStore(res);
    if (req.method === "GET" || req.method === "HEAD") return res.status(404).json({ ok: false, code: "not_found", error: "No such website view." });
    res.set("Allow", "GET").status(405).json({ ok: false, code: "read_only", error: "Changes go through POST /api/website/edit only." });
  }));

  /* The same relay, callable from other SERVER code (the campaign dashboard). The caller is
     already behind requireStaff; this applies the section's own named list, the same route
     allow-list, parameter checks, field allow-list, timeout, cache and fail-closed rules as the
     routes above. It never reaches the website's write routes and never returns a key.
     Returns { ok: true, data } or { ok: false, status, code, error }. */
  async function read(req, name, query) {
    const who = String((req.session && req.session.email) || "").trim().toLowerCase();
    if (!who || allowed.indexOf(who) === -1) return { ok: false, status: 403, code: "no_access", error: MESSAGES.no_access };
    if (!Object.prototype.hasOwnProperty.call(ROUTES, name)) return { ok: false, status: 400, code: "bad_request", error: MESSAGES.bad_request };
    const q = parseParams(query || {}, ROUTES[name].params);
    if (!q.ok || (ROUTES[name].required || []).some((k) => !q.value[k])) return { ok: false, status: 400, code: "bad_request", error: MESSAGES.bad_request };
    if (cfg.mode === "off") return { ok: false, status: 503, code: "not_configured", error: MESSAGES.not_configured };
    try {
      const r = await obtain(name, q.value, q.force);
      return { ok: true, data: r.data, source: cfg.mode === "mock" ? "sample" : "website" };
    } catch (e) {
      if (e instanceof UpstreamError) { console.error("Website read failed: %s (%s)", name, e.code); return { ok: false, status: e.status, code: e.code, error: MESSAGES[e.code] || "The website data could not be loaded." }; }
      console.error("Website read crashed: %s: %s", name, e && e.message);
      return { ok: false, status: 500, code: "upstream_error", error: MESSAGES.upstream_error };
    }
  }
  /* personal details: the section's list first (as the route's guard does), then the approver check inside */
  async function people(req, raw) {
    const who = String((req.session && req.session.email) || "").trim().toLowerCase();
    if (!who || allowed.indexOf(who) === -1) return { ok: false, status: 403, code: "no_access", error: MESSAGES.no_access };
    return edit.people(req, raw);
  }
  /* is this staff session an approver? (no data is read) */
  const approver = (req) => !!edit.info(req).approver;
  /* SERVER-INTERNAL, no staff session needed: the one word the listing's experienceType holds, for the 방문 정보 gate.
     Callers are server routes that already resolved a valid brand link or a staff session; the id is checked here.
     Returns the string (at most 200 characters, controls removed) or null when unknown. Nothing else of the listing leaves this function. */
  const xp = new Map();           /* wid -> { at, value } ; value null = a failure or "not said"; bounded */
  let xpLogged = 0;
  const XP_MS = 60000, XP_TIMEOUT_MS = 2000, XP_LOG_GAP_MS = 5 * 60000, XP_MAX = 500;
  async function experienceOf(wid) {
    if (typeof wid !== "string" || !/^[a-f0-9]{24}$/.test(wid) || cfg.mode === "off") return null;
    const t0 = now(), hit = xp.get(wid);
    if (hit && t0 - hit.at < XP_MS) return hit.value;       /* success and failure are both kept for 60 s */
    let value = null;
    try {
      const r = await obtain("campaign", { id: wid }, false, XP_TIMEOUT_MS);
      const d = r && r.data;
      /* the listing, with a waiting edit laid over it (only a revision of kind "edit" that is in state "pending", i.e. waiting for approval;
         draft and changes_requested revisions are ignored; other states are refused by the shape check) */
      const rv = d && d.revision && d.revision.kind === "edit" && d.revision.state === "pending" ? d.revision.fields : {};
      const f = d && Object.assign({}, d.fields, rv);
      value = f && typeof f.experienceType === "string" && f.experienceType ? f.experienceType : null;
    } catch (e) {
      value = null;
      if (t0 - xpLogged >= XP_LOG_GAP_MS) { xpLogged = t0; console.error("Experience type could not be read (cached for 60 s)."); }
    }
    xp.delete(wid); xp.set(wid, { at: t0, value });
    while (xp.size > XP_MAX) xp.delete(xp.keys().next().value);
    return value;
  }
  return { read, people, approver, experienceOf };
}

module.exports = { mountWebsiteApi, readConfig, parseParams, parseAllowList, ROUTES, KEY_HEADER,
  shapeOverview, shapeCreators, shapeApplications, shapeCampaigns, BadShape };
