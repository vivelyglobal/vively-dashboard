/* The Website section's WRITE relay: browser -> this server -> the website.

   Release R2 (campaign editing and approval). The browser never holds a key or
   a signing key. It POSTs one small JSON message to /api/website/edit; this
   server checks who is asking, checks the message against allow-lists, signs
   a short-lived "approval note" saying WHICH staff member is acting, and
   sends it with the write key to the website's one write route
   (admin-service-campaign-write). The website checks everything again; it is
   the authority, this is the first gate.

   POST /api/website/upload passes one picture the same way (same checks 1, 2,
   5 and 6) to admin-service-image-upload and returns the stored address.

   Order of checks, each one refuses:
     1. staff session + two-step sign-in (requireStaff) and the section's own
        named list (WEBSITE_SECTION_EMAILS), both from website-api.js;
     2. same-origin, JSON only (a page on another site cannot post here);
     3. the action and every field name and value must be on the allow-lists
        below; anything else is refused and never forwarded;
     4. approving, rejecting and requesting changes need the person to be on
        ADMIN_EMAILS (the website checks its own approver list too);
     5. a per-person write limit;
     6. the note is signed here with the private signing key, and the write
        key is added. Both live only in this server's environment.
   No redirects, a timeout, a size cap, no retry (a retry could double-apply),
   and the website's answer is cut down to a fixed list of fields.

   Settings (names only; values live in the server environment):
     WEBSITE_API_URL              same base address as the read relay
     WEBSITE_SERVICE_KEY_WRITE    the write key (32+ characters), header only
     WEBSITE_APPROVAL_SIGNING_KEY base64 of the Ed25519 private key (PKCS8 DER)
     ADMIN_EMAILS                 who may approve (existing setting)
   Sample mode (WEBSITE_API_MOCK) never writes: it answers "read only". */

"use strict";

const crypto = require("crypto");
const people = require("./website-people.js");
const notices = require("./website-notices.js");

const KEY_HEADER = "x-vively-service-key";
const NOTE_HEADER = "x-vively-approval-note";
const NOTE_LABEL = "vively-approval-note-v1\n";
const WRITE_PATH = "/admin-service-campaign-write";
const TIMEOUT_MS = 8000;
const PEOPLE_TIMEOUT_MS = 20000;    /* a decision waits for the email to the creator */
const NOTICES_PER_MINUTE = 60;      /* per person; ASSUMED, the website counts this route separately */
const PEOPLE_PER_MINUTE = 60;       /* per person; ASSUMED, the website counts this route separately */
const UPLOAD_PATH = "/admin-service-image-upload";
const UPLOAD_TIMEOUT_MS = 30000;
const UPLOADS_PER_MINUTE = 10;    /* per person; ASSUMED, same as the website's own upload limit */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MAX_BYTES = 256 * 1024;
const WRITES_PER_MINUTE = 30;     /* per person; the website also limits all writes to 20 a minute */

const ID_RE = /^[a-f0-9]{24}$/;
const KEYS_TO_REFUSE = /^\$|\./;

/* ---- what the browser may send ---------------------------------------- */

const ACTIONS = {
  create:            { keys: ["fields"], need: ["fields"] },
  save:              { keys: ["campaignId", "fields", "expectedVersion", "expectedRevisionVersion"], need: ["campaignId", "fields", "expectedVersion"] },
  submit:            { keys: ["campaignId", "expectedVersion", "expectedRevisionVersion"], need: ["campaignId", "expectedVersion"] },
  /* a decision names the exact revision version the reviewer was shown */
  approve:           { keys: ["campaignId", "revisionId", "expectedRevisionVersion"], need: ["campaignId", "revisionId", "expectedRevisionVersion"], approver: true },
  "request-changes": { keys: ["campaignId", "revisionId", "expectedRevisionVersion", "note"], need: ["campaignId", "revisionId", "expectedRevisionVersion", "note"], approver: true },
  reject:            { keys: ["campaignId", "revisionId", "expectedRevisionVersion", "note"], need: ["campaignId", "revisionId", "expectedRevisionVersion", "note"], approver: true },
  withdraw:          { keys: ["campaignId", "revisionId"], need: ["campaignId", "revisionId"] },
  unpublish:         { keys: ["campaignId"], need: ["campaignId"] },
  hide:              { keys: ["campaignId"], need: ["campaignId"] },
  /* stop new applications (any editor, at once); reopening needs an approver */
  pause:             { keys: ["campaignId"], need: ["campaignId"] },
  resume:            { keys: ["campaignId"], need: ["campaignId"], approver: true },
  "request-show":    { keys: ["campaignId"], need: ["campaignId"] },
  trash:             { keys: ["campaignId"], need: ["campaignId"] },
  /* off the website (if on it) and into the trash, one step */
  remove:            { keys: ["campaignId"], need: ["campaignId"] },
  restore:           { keys: ["campaignId"], need: ["campaignId"] }
};

/* Content fields the editor may send. Same names and caps as the website's own
   rules; the website remains the authority. Who-can-apply (applyRules) is NOT
   offered here: it is stored by the website but waits for legal advice. */
const text = (max, min) => (v) => (typeof v === "string" && v.length <= max && v.trim().length >= (min || 0) ? v : undefined);
const date = (v) => (typeof v === "string" && (v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v)) ? v : undefined);
const FIELDS = {
  title: text(200, 1), brand: text(200), category: text(100), description: text(5000),
  location: text(200), experienceType: text(200), contentType: text(200), platform: text(100),
  minFollowers: (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : text(50)(v)),
  budget: (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : text(100)(v)),
  deadline: (v) => (typeof v === "string" && (v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v)) ? v : undefined),
  spots: (v) => {
    if (v === null || v === "") return null;
    const n = typeof v === "string" ? Number(v) : v;
    return Number.isInteger(n) && n >= 0 && n <= 100000 ? n : undefined;
  },
  imageUrl: text(500),
  /* the rest of the listing (the same caps as the website's own rules) */
  shippingDetails: text(1000), brandAvatar: text(1000), contentRequirement: text(200), rewardItems: text(4000),
  rewardProducts: (v) => (Array.isArray(v) && v.length <= 20 && v.every((p) => isObj(p) && Object.keys(p).every((k) => ["name", "imageUrl", "option", "color"].indexOf(k) !== -1) &&
    typeof p.name === "string" && p.name.trim() && p.name.length <= 200 && ["imageUrl", "option", "color"].every((k) => p[k] === undefined || (typeof p[k] === "string" && p[k].length <= 1000)))
    ? v.map((p) => ({ name: p.name, imageUrl: p.imageUrl || "", option: p.option || "", color: p.color || "" })) : undefined),
  selectionDate: (v) => date(v), shipmentDate: (v) => date(v), contentDueDate: (v) => date(v),
  referenceUrl: text(1000), avoidGuidelines: text(4000), recommendedGuidelines: text(4000), tagAccounts: text(1000),
  requiredHashtags: text(1000), captionGuidelines: text(4000), captionProhibitions: text(4000), captionRecommendations: text(4000),
  venueAddress: text(300),
  /* bookable visit dates; the same caps as the website's own rules */
  visitSlots: (v) => (Array.isArray(v) && v.length <= 60 && v.every((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) ? v : undefined),
  visitTimeSlots: (v) => (Array.isArray(v) && v.length <= 120 && v.every((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(d)) ? v : undefined),
  allowVisitReschedule: (v) => (typeof v === "boolean" ? v : undefined),
  /* which optional questions the website's application form asks */
  applyQuestions: (v) => (isObj(v) && Object.keys(v).length === 3 && ["secondaryUsage", "contentTypes", "otherSns"].every((k) => typeof v[k] === "boolean")
    ? { secondaryUsage: v.secondaryUsage, contentTypes: v.contentTypes, otherSns: v.otherSns } : undefined),
  campaignKind: (v) => (v === "" || v === "visit" || v === "product" ? v : undefined),
  guidelines: (v) => (Array.isArray(v) && v.length <= 50 && v.every((g) => typeof g === "string" && g.length <= 500) ? v : undefined),
  targetAudience: (v) => (Array.isArray(v) && v.length <= 30 && v.every((r) => r && typeof r === "object" && !Array.isArray(r) &&
    Object.keys(r).every((k) => k === "label" || k === "value") && typeof r.label === "string" && typeof r.value === "string" && r.label.length <= 100 && r.value.length <= 300)
    ? v.map((r) => ({ label: r.label, value: r.value })) : undefined)
};

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const int = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;

/* Returns { ok: true, body } (what is sent on) or { ok: false }. */
function parseEdit(raw) {
  if (!isObj(raw) || typeof raw.action !== "string" || !Object.prototype.hasOwnProperty.call(ACTIONS, raw.action)) return { ok: false };
  const spec = ACTIONS[raw.action];
  for (const k of Object.keys(raw)) if (k !== "action" && spec.keys.indexOf(k) === -1) return { ok: false };
  for (const k of spec.need) if (raw[k] === undefined) return { ok: false };
  const body = { action: raw.action };
  for (const k of spec.keys) {
    const v = raw[k];
    if (v === undefined) continue;
    if (k === "campaignId" || k === "revisionId") { if (typeof v !== "string" || !ID_RE.test(v)) return { ok: false }; body[k] = v; }
    else if (k === "expectedVersion" || k === "expectedRevisionVersion") { if (!int(v)) return { ok: false }; body[k] = v; }
    else if (k === "note") { if (typeof v !== "string" || !v.trim() || v.length > 500) return { ok: false }; body[k] = v; }
    else if (k === "fields") {
      if (!isObj(v)) return { ok: false };
      const out = {};
      for (const f of Object.keys(v)) {
        if (KEYS_TO_REFUSE.test(f) || !Object.prototype.hasOwnProperty.call(FIELDS, f)) return { ok: false };
        const cleaned = FIELDS[f](v[f]);
        if (cleaned === undefined) return { ok: false };
        out[f] = cleaned;
      }
      if (raw.action === "create" && !Object.keys(out).length) return { ok: false };
      body.fields = out;
    }
  }
  return { ok: true, body, approver: spec.approver === true };
}

/* ---- image upload ------------------------------------------------------- */

/* The browser sends one picture as base64 text. Nothing is ever fetched from an
   address. The website checks the real bytes again before storing them. */
function parseUpload(raw) {
  if (!isObj(raw) || Object.keys(raw).some((k) => k !== "contentType" && k !== "file")) return { ok: false };
  const { contentType, file } = raw;
  if (IMAGE_TYPES.indexOf(contentType) === -1 || typeof file !== "string" || !file) return { ok: false };
  if (file.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { ok: false, tooLarge: true };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(file)) return { ok: false };
  return { ok: true, body: { action: "upload", contentType, file } };
}
/* only the two kinds of address the website's own storage produces */
const storedImage = (u) => typeof u === "string" && u.length <= 500 &&
  (/^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_\-./,%]+$/.test(u) || /^\/assets\/uploads\/[A-Za-z0-9._-]{1,120}$/.test(u)) && u.indexOf("..") === -1;

/* ---- the signed note ----------------------------------------------------- */

/* Same output for the same data whatever the key order: sorted keys, no spaces.
   The website computes the hash the same way. */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(value).sort().filter((k) => value[k] !== undefined)
    .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}
const bodyHash = (body) => crypto.createHash("sha256").update(canonicalJson(body), "utf8").digest("hex");

function signNote(body, actor, privateKey, nowMs, route) {
  const payload = {
    v: 1, route: route || WRITE_PATH.slice(1), action: body.action,
    campaignId: body.campaignId === undefined ? null : body.campaignId,
    revisionId: body.revisionId === undefined ? null : body.revisionId,
    actor: String(actor).toLowerCase(), iat: nowMs,
    nonce: crypto.randomBytes(16).toString("base64url"), bodyHash: bodyHash(body)
  };
  const p = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(NOTE_LABEL + p, "utf8"), privateKey).toString("base64url");
  return "v1." + p + "." + sig;
}

/* ---- settings -------------------------------------------------------------- */

const isProduction = (env) =>
  String(env.NODE_ENV || "").trim().toLowerCase() === "production" ||
  String(env.RENDER || "").trim().toLowerCase() === "true";
const isLoopback = (h) => /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(h);

function parseList(raw) {
  return String(raw || "").split(/[,\s;]+/)
    .map((s) => s.trim().replace(/^["']+|["']+$/g, "").trim().toLowerCase())
    .filter((s) => s.indexOf("@") !== -1);
}

/* Returns { mode:"live", base, key, signKey } or { mode:"off", reason, missing }.
   Never returns or logs a value. */
function readEditConfig(env) {
  env = env || {};
  const prod = isProduction(env);
  const url = String(env.WEBSITE_API_URL || "").trim();
  const key = String(env.WEBSITE_SERVICE_KEY_WRITE || "").trim();
  const sign = String(env.WEBSITE_APPROVAL_SIGNING_KEY || "").trim();
  const missing = [];
  if (!url) missing.push("WEBSITE_API_URL");
  if (!key) missing.push("WEBSITE_SERVICE_KEY_WRITE");
  if (!sign) missing.push("WEBSITE_APPROVAL_SIGNING_KEY");
  if (missing.length) return { mode: "off", reason: "missing", missing };
  let u;
  try { u = new URL(url); } catch (e) { return { mode: "off", reason: "bad_url", missing: ["WEBSITE_API_URL"] }; }
  const okProto = u.protocol === "https:" || (u.protocol === "http:" && !prod && isLoopback(u.hostname));
  if (!okProto || u.username || u.password || u.search || u.hash) return { mode: "off", reason: "bad_url", missing: ["WEBSITE_API_URL"] };
  if (key.length < 32 || !/^[\x21-\x7e]+$/.test(key)) return { mode: "off", reason: "weak_key", missing: ["WEBSITE_SERVICE_KEY_WRITE"] };
  let signKey;
  try {
    signKey = crypto.createPrivateKey({ key: Buffer.from(sign, "base64"), format: "der", type: "pkcs8" });
    if (signKey.asymmetricKeyType !== "ed25519") throw new Error("type");
  } catch (e) { return { mode: "off", reason: "bad_signing_key", missing: ["WEBSITE_APPROVAL_SIGNING_KEY"] }; }
  return { mode: "live", base: u.origin + u.pathname.replace(/\/+$/, ""), key, signKey };
}

/* ---- cleaning the website's answer --------------------------------------- */

const CONTROL_RE = new RegExp("[\u0000-\u001f\u007f]", "g");
const cleanMsg = (v) => (typeof v === "string" ? v.replace(CONTROL_RE, " ").trim().slice(0, 200) : "");
const STATES = ["draft", "pending_review", "revision_requested", "rejected", "live", "hidden", "trashed", "locked"];
const KINDS = ["listing", "edit", "show"];

function shapeResult(j) {
  if (!isObj(j) || j.ok !== true) throw new Error("shape");
  const out = { ok: true };
  if (typeof j.id === "string" && ID_RE.test(j.id)) out.id = j.id;
  if (typeof j.state === "string" && STATES.indexOf(j.state) !== -1) out.state = j.state;
  if (typeof j.status === "string") out.status = cleanMsg(j.status).slice(0, 30);
  if (int(j.version)) out.version = j.version;
  if (typeof j.revisionId === "string" && ID_RE.test(j.revisionId)) out.revisionId = j.revisionId;
  if (int(j.revisionVersion)) out.revisionVersion = j.revisionVersion;
  if (typeof j.kind === "string" && KINDS.indexOf(j.kind) !== -1) out.kind = j.kind;
  if (typeof j.selfApproved === "boolean") out.selfApproved = j.selfApproved;
  if (typeof j.changed === "boolean") out.changed = j.changed;
  out.auditLogged = j.auditLogged !== false;
  return out;
}

const MESSAGES = {
  not_configured: "Editing is not set up on the dashboard server.",
  mock_read_only: "Sample mode is read only. Editing needs the real website connection.",
  bad_request: "That request was not understood.",
  no_access: "You do not have access to the Website section.",
  not_approver: "Only an approver can do this.",
  bad_origin: "That request did not come from the dashboard page.",
  too_many: "Too many changes in a minute. Wait a moment and try again.",
  timeout: "The website did not answer in time. Check before trying again: the change may have gone through.",
  unreachable: "The website could not be reached.",
  upstream_refused: "The website refused the dashboard's key or approval note.",
  upstream_busy: "The website asked the dashboard to slow down. Try again in a minute.",
  upstream_off: "Editing is not switched on at the website yet.",
  site_not_approver: "The website does not list you as an approver. Whoever runs the website needs to add your email to its approver list.",
  site_own_change: "You cannot approve your own change when there is more than one approver. Ask another approver to approve it.",
  site_no_approvers: "The website has no approvers set up yet. Whoever runs the website needs to add one.",
  site_not_notifier: "The website does not list you for notifications. Whoever runs the website needs to add your email to its notifications list.",
  site_not_manager: "Only a manager can send to all creators. You can still send to one campaign.",
  upstream_error: "The website returned an error.",
  bad_image: "Upload a JPEG, PNG, WebP or GIF picture.",
  too_large: "That picture is too large. The most is 5 MB.",
  bad_response: "The website sent an answer the dashboard could not read."
};

/* The website's three approval refusals (403), matched word for word. Anything
   else it says is never shown; the person gets the generic message. */
const APPROVAL_REFUSALS = new Map([
  ["Only an approver can do this", "site_not_approver"],
  ["You cannot approve your own change when there is more than one approver", "site_own_change"],
  ["No approvers are set up", "site_no_approvers"],
  ["You are not on the notifications list", "site_not_notifier"],
  ["Only a manager can send to all creators", "site_not_manager"]
]);

/* ---- mounting ------------------------------------------------------------------ */

function mount(app, deps) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now || Date.now;
  const guard = deps.guard;
  const readCfg = deps.readCfg;                 /* read relay's config: mode "mock" means sample */
  const invalidate = deps.invalidate || (() => {});
  const cfg = readEditConfig(env);
  const approvers = parseList(env.ADMIN_EMAILS);
  const buckets = new Map();                     /* email -> [timestamps] */

  if (cfg.mode === "live") console.log("Website section: editing connection configured.");
  else console.error("Website editing is OFF (" + cfg.reason + "; check: " + cfg.missing.join(", ") + ").");

  const sample = () => readCfg && readCfg.mode === "mock";
  const who = (req) => String((req.session && req.session.email) || "").trim().toLowerCase();
  const isApprover = (req) => approvers.indexOf(who(req)) !== -1;

  function limited(email, max = WRITES_PER_MINUTE) {
    const t = now(), list = (buckets.get(email) || []).filter((x) => t - x < 60000);
    if (list.length >= max) { buckets.set(email, list); return true; }
    list.push(t); buckets.set(email, list);
    if (buckets.size > 500) buckets.delete(buckets.keys().next().value);
    return false;
  }

  function sameOrigin(req) {
    const o = req.get("origin");
    if (o) { try { return new URL(o).host === req.get("host"); } catch (e) { return false; } }
    return req.get("sec-fetch-site") === "same-origin";
  }

  const fail = (res, status, code, extra) => res.status(status).json(Object.assign({ ok: false, code, error: MESSAGES[code] || "The change could not be made." }, extra || {}));

  async function send(body, actor, path = WRITE_PATH, shape = shapeResult, timeout = TIMEOUT_MS) {
    let res;
    try {
      res = await fetchImpl(cfg.base + path, {
        method: "POST",
        headers: { [KEY_HEADER]: cfg.key, [NOTE_HEADER]: signNote(body, actor, cfg.signKey, now(), path.slice(1)),
          "content-type": "application/json", accept: "application/json", "user-agent": "vively-dashboard" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeout)
      });
    } catch (e) {
      const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
      return { status: timedOut ? 504 : 502, code: timedOut ? "timeout" : "unreachable" };
    }
    let text = "";
    try {
      const len = Number(res.headers && res.headers.get && res.headers.get("content-length"));
      if (Number.isFinite(len) && len > MAX_BYTES) return { status: 502, code: "bad_response" };
      text = await res.text();
      if (text.length > MAX_BYTES) return { status: 502, code: "bad_response" };
    } catch (e) { return { status: 502, code: "bad_response" }; }
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* handled below */ }
    if (res.status === 403 && isObj(json) && APPROVAL_REFUSALS.has(json.error)) return { status: 403, code: APPROVAL_REFUSALS.get(json.error) };
    if (res.status === 401 || res.status === 403) return { status: 502, code: "upstream_refused" };
    /* a daily limit on notifications is a plain reason the sender must see; for other routes it stays a slow-down */
    if (res.status === 429 && path === notices.PATH && isObj(json) && cleanMsg(json.error)) return { status: 429, code: "rejected", reason: cleanMsg(json.error) };
    if (res.status === 429) return { status: 502, code: "upstream_busy" };
    if (res.status === 503) return { status: 502, code: "upstream_off" };
    if (res.status === 400 || res.status === 404 || res.status === 409) {
      /* the website's plain reason (for example "changed by someone else") is passed on, cut down */
      const reason = isObj(json) ? cleanMsg(json.error) : "";
      const missing = isObj(json) && Array.isArray(json.missing) ? json.missing.filter((m) => typeof m === "string" && /^[a-zA-Z]{1,30}$/.test(m)).slice(0, 8) : undefined;
      return { status: res.status, code: res.status === 409 ? "conflict" : "rejected", reason, missing };
    }
    if (!res.ok) return { status: 502, code: "upstream_error" };
    try { return { status: 200, result: shape(json) }; } catch (e) { return { status: 502, code: "bad_response" }; }
  }

  app.post("/api/website/edit", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!sameOrigin(req) || !req.is("application/json")) return fail(res, 403, "bad_origin");
    const p = parseEdit(req.body);
    if (!p.ok) return fail(res, 400, "bad_request");
    if (sample()) return fail(res, 503, "mock_read_only");
    if (cfg.mode !== "live") return fail(res, 503, "not_configured");
    if (p.approver && !isApprover(req)) return fail(res, 403, "not_approver");
    if (limited(who(req))) return fail(res, 429, "too_many");
    const r = await send(p.body, who(req));
    if (r.result) { invalidate(); return res.json(r.result); }
    if (r.code === "conflict" || r.code === "rejected") {
      return res.status(r.status).json({ ok: false, code: r.code, error: r.reason || "The website did not accept that.", missing: r.missing });
    }
    console.error("Website edit failed: %s (%s)", p.body.action, r.code);
    return fail(res, r.status, r.code);
  }));

  const shapeUpload = (j) => {
    if (!isObj(j) || j.ok !== true || !storedImage(j.imageUrl)) throw new Error("shape");
    return { ok: true, imageUrl: j.imageUrl, auditLogged: j.auditLogged !== false };
  };

  app.post("/api/website/upload", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!sameOrigin(req) || !req.is("application/json")) return fail(res, 403, "bad_origin");
    const p = parseUpload(req.body);
    if (!p.ok) return p.tooLarge ? fail(res, 413, "too_large") : fail(res, 400, "bad_image");
    if (sample()) return fail(res, 503, "mock_read_only");
    if (cfg.mode !== "live") return fail(res, 503, "not_configured");
    if (limited("upload:" + who(req), UPLOADS_PER_MINUTE)) return fail(res, 429, "too_many");
    const r = await send(p.body, who(req), UPLOAD_PATH, shapeUpload, UPLOAD_TIMEOUT_MS);
    if (r.result) return res.json(r.result);
    if (r.code === "conflict" || r.code === "rejected") {
      return res.status(r.status).json({ ok: false, code: r.code, error: r.reason || "The website did not accept that picture." });
    }
    console.error("Website image upload failed (%s)", r.code);
    return fail(res, r.status, r.code);
  }));

  /* Best effort, after the website answered a "creator" read: hand the server-side age-decade sync the answer.
     It stores a decade only (server/creator-age.js); a failure is logged without any value and never fails the read. */
  async function creatorRead(result) {
    if (!deps.onCreatorRead || !result || !result.creator) return;
    try { await deps.onCreatorRead(result.creator); } catch (e) { console.error("Creator age decade not synced."); }
  }

  /* creator personal data and approve / reject: approvers only (website-people.js) */
  app.post("/api/website/person", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!sameOrigin(req) || !req.is("application/json")) return fail(res, 403, "bad_origin");
    if (!isApprover(req)) return fail(res, 403, "not_approver");
    const p = people.parsePerson(req.body);
    if (!p.ok) return fail(res, 400, "bad_request");
    if (sample()) return fail(res, 503, "mock_read_only", { error: "Sample mode has no personal details. They need the real website connection." });
    if (cfg.mode !== "live") return fail(res, 503, "not_configured");
    if (limited("person:" + who(req), PEOPLE_PER_MINUTE)) return fail(res, 429, "too_many");
    const action = p.body.action;
    let outBody = p.body;
    /* An approval carries the visit time the brand or the team set for THIS creator (if any), so the website puts it in the
       approval email and on the application. Looked up here on the server, never taken from the browser (parsePerson allows no
       "visit" key). A failed lookup just means the email has no own time. */
    if (action === "decide" && outBody.decision === "approved" && deps.visitFor) {
      try {
        const v = await deps.visitFor(outBody.applicationId);
        if (v && typeof v.slot === "string" && (v.by === "brand" || v.by === "staff")) outBody = Object.assign({}, outBody, { visit: { slot: v.slot, by: v.by } });
      } catch (e) { console.error("Visit time not looked up for an approval."); }
    }
    /* The creator's personal booking link (research/pm-next/284): their EXISTING invite token (made now if the brand accepted them
       and the campaign has a schedule). Added here on the server, never taken from the browser (parsePerson allows no "bookToken").
       The signature covers it (bodyHash). Nothing is added when the brand has not accepted, there is no schedule, or anything fails:
       the approval then goes out as before. The token is not logged and not kept anywhere by this code. */
    if (action === "decide" && outBody.decision === "approved" && deps.bookTokenFor) {
      try {
        const t = await deps.bookTokenFor(outBody.applicationId);
        if (typeof t === "string" && /^[A-Za-z0-9_-]{32}$/.test(t)) outBody = Object.assign({}, outBody, { bookToken: t });
      } catch (e) { console.error("Booking link not looked up for an approval."); }
    }
    let syncId = "";
    /* "Update the creator": the time and the time the creator should hold now come from the brand selection on this server. */
    if (action === "set-visit") {
      let info = null;
      try { info = deps.syncFor ? await deps.syncFor(outBody.applicationId) : null; } catch (e) { info = null; }
      if (!info) return res.status(409).json({ ok: false, code: "conflict", error: "There is no answered change request waiting to be sent to the creator." });
      outBody = Object.assign({}, outBody, { slot: info.slot, from: info.from });
      syncId = info.changeId;
    }
    const r = await send(outBody, who(req), people.PATH, people.shapePerson(action), PEOPLE_TIMEOUT_MS);
    const decision = people.DECISION_ACTIONS.indexOf(action) !== -1;
    if (r.result) {
      if (action === "creator") await creatorRead(r.result);
      if (decision) invalidate();
      if (action === "set-visit" && syncId && deps.onVisitSynced) {
        try { await deps.onVisitSynced(p.body.applicationId, syncId, who(req)); } catch (e) { console.error("Change request not marked as sent to the creator."); }
      }
      /* best effort: the decision is already made and must be reported either way */
      if (action === "decide" && deps.onDecision) {
        try { await deps.onDecision(p.body.applicationId, r.result.status); } catch (e) { console.error("Brand list not updated after a decision."); }
      }
      return res.json(r.result);
    }
    if (r.code === "conflict" || r.code === "rejected") {
      return res.status(r.status).json({ ok: false, code: r.code, error: r.reason || "The website did not accept that." });
    }
    console.error("Website person request failed: %s (%s)", action, r.code);
    if (!decision && r.code === "timeout") return fail(res, r.status, r.code, { error: "The website did not answer in time. Try again." });
    return fail(res, r.status, r.code);
  }));

  /* Notifications (website-notices.js): any staff member of this section; the website checks its own
     list, and only its managers may send to all creators. Never cached, never logged. */
  const NOTICE_TIMEOUT_MS = 20000;
  app.post("/api/website/notices", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!sameOrigin(req) || !req.is("application/json")) return fail(res, 403, "bad_origin");
    const p = notices.parseNotices(req.body);
    if (!p.ok) return fail(res, 400, "bad_request");
    if (sample()) return fail(res, 503, "mock_read_only", { error: "Sample mode has no notifications. They need the real website connection." });
    if (cfg.mode !== "live") return fail(res, 503, "not_configured");
    if (limited("notices:" + who(req), NOTICES_PER_MINUTE)) return fail(res, 429, "too_many");
    const action = p.body.action;
    const r = await send(p.body, who(req), notices.PATH, notices.shapeNotices(action), NOTICE_TIMEOUT_MS);
    if (r.result) return res.json(r.result);
    if (r.code === "conflict" || r.code === "rejected") {
      return res.status(r.status).json({ ok: false, code: r.code, error: r.reason || "The website did not accept that." });
    }
    console.error("Website notices request failed: %s (%s)", action, r.code);
    if (r.code === "timeout") return fail(res, r.status, r.code, { error: "The website did not answer in time. Check the sent list before trying again: it may have gone through." });
    return fail(res, r.status, r.code);
  }));

  /* The same read-only questions as /api/website/person, asked by other SERVER code (the
     campaign dashboard). Same order of checks: approver, allow-list, sample mode, settings,
     per-person limit, signed note. Decisions are refused outright: this entry point reads only.
     Returns { ok: true, data } or { ok: false, status, code, error }. */
  async function people_(req, raw) {
    const err = (status, code, error) => ({ ok: false, status, code, error: error || MESSAGES[code] || "The website data could not be loaded." });
    if (!isApprover(req)) return err(403, "not_approver");
    const p = people.parsePerson(raw);
    if (!p.ok || people.DECISION_ACTIONS.indexOf(p.body.action) !== -1) return err(400, "bad_request");
    if (sample()) return err(503, "mock_read_only", "Sample mode has no personal details. They need the real website connection.");
    if (cfg.mode !== "live") return err(503, "not_configured");
    if (limited("person:" + who(req), PEOPLE_PER_MINUTE)) return err(429, "too_many");
    const r = await send(p.body, who(req), people.PATH, people.shapePerson(p.body.action), PEOPLE_TIMEOUT_MS);
    if (r.result) { if (p.body.action === "creator") await creatorRead(r.result); return { ok: true, data: r.result }; }
    console.error("Website person request failed: %s (%s)", p.body.action, r.code);
    if (r.code === "conflict" || r.code === "rejected") return err(r.status, r.code, r.reason || "The website did not accept that.");
    return err(r.status, r.code);
  }

  return {
    sameOrigin,
    people: people_,
    on: cfg.mode === "live" && !sample(),
    info: (req) => ({ edit: cfg.mode === "live" && !sample() ? "on" : "off", approver: isApprover(req) })
  };
}

module.exports = { mount, parseEdit, parseUpload, storedImage, UPLOAD_PATH, MAX_IMAGE_BYTES, readEditConfig, canonicalJson, bodyHash, signNote, parseList, ACTIONS, FIELDS, KEY_HEADER, NOTE_HEADER, WRITE_PATH };
