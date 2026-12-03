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
const APPLICATION_STATUSES = ["pending", "applied", "under_review", "shortlisted", "selected", "rejected", "confirmed", "withdrawn"];

/* Route names and parameters follow the website's read API report (file 63):
   GET <base>/admin-service-overview | -creators | -applications | -campaigns. */
const ROUTES = {
  overview: { path: "/admin-service-overview", params: { ...TEST } },
  creators: { path: "/admin-service-creators", params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["joined_desc", "joined_asc", "username_asc"] },
    username: { type: "pattern", re: /^[a-z0-9._]{1,30}$/ } } },
  applications: { path: "/admin-service-applications", params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["created_desc", "created_asc"] },
    status: { type: "enum", values: APPLICATION_STATUSES },
    campaignId: { type: "pattern", re: /^[a-f0-9]{24}$/ } } },
  campaigns: { path: "/admin-service-campaigns", params: { ...PAGING, ...TEST,
    sort: { type: "enum", values: ["created_desc", "created_asc", "title_asc"] },
    status: { type: "enum", values: CAMPAIGN_STATUSES.concat(["legacy"]) } } }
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
      ? { last24h: int(a.last24h), last7d: int(a.last7d), last30d: int(a.last30d) } : null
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
  out.items = list.map((r) => ({
    id: str(r.id, 64),
    campaignId: str(r.campaignId, 64),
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
    applicants: int(r.applicationCount)
  }));
  return out;
}

ROUTES.overview.shape = shapeOverview;
ROUTES.creators.shape = shapeCreators;
ROUTES.applications.shape = shapeApplications;
ROUTES.campaigns.shape = shapeCampaigns;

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

async function fetchUpstream(cfg, fetchImpl, name, qs) {
  let res;
  try {
    res = await fetchImpl(cfg.base + ROUTES[name].path + (qs ? "?" + qs : ""), {
      method: "GET",
      headers: { [KEY_HEADER]: cfg.key, accept: "application/json", "user-agent": "vively-dashboard" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS)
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

  async function obtain(name, value, fresh) {
    const qs = queryString(value), key = name + "?" + qs;
    const hit = cache.get(key);
    const age = hit ? now() - hit.at : Infinity;
    if (hit && age < (fresh ? FORCE_GAP_MS : cacheMs)) return { data: hit.data, at: hit.at, cached: true };
    if (inflight.has(key)) return inflight.get(key).then((r) => ({ data: r.data, at: r.at, cached: false }));
    const p = (async () => {
      const data = cfg.mode === "mock"
        ? ROUTES[name].shape(mock.payload(name, new Date(now()), value))
        : await fetchUpstream(cfg, fetchImpl, name, qs);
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

  app.get("/api/website/status", guard((req, res) => {
    noStore(res);
    res.json({ ok: true, mode: cfg.mode === "off" ? "off" : cfg.mode === "mock" ? "sample" : "live",
      reason: cfg.mode === "off" ? cfg.reason : undefined, readOnly: true });
  }));

  for (const name of Object.keys(ROUTES)) {
    app.get("/api/website/" + name, guard(async (req, res) => {
      noStore(res);
      const q = parseParams(req.query, ROUTES[name].params);
      if (!q.ok) return fail(res, 400, "bad_request");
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
    res.set("Allow", "GET").status(405).json({ ok: false, code: "read_only", error: "The Website section is read-only for now." });
  }));
}

module.exports = { mountWebsiteApi, readConfig, parseParams, parseAllowList, ROUTES, KEY_HEADER,
  shapeOverview, shapeCreators, shapeApplications, shapeCampaigns, BadShape };
