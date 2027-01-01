"use strict";
/* ===================================================================
   Brand selection (slices 3 and 4 of the campaign dashboard).

   The brand sees the applicants the team has SENT to it ("Send to brand"), by
   Instagram handle only, and marks each one Accept / Optional / Reject. That choice is a
   RECOMMENDATION shown to the Vively team. Nothing here confirms a creator,
   writes to the website or sends an email (the team confirms later).

   Small collections of its own. None is the workspace document and none
   holds a name, email, phone, Kakao, gender or address (nationality is kept
     as typed since 2026-12-28, for the brand roster, region counts and, while BRAND_SHOW_NATIONALITY is on, the choose list):

     campaign_pool         one per campaign: the brand-safe fields of every
                           applicant, kept when staff load the applicants, so
                           "Send to brand" needs no second read of the website.
     campaign_shortlist    one per campaign: the applicants the team sent to the
                           brand. THE BRAND LIST IS EXACTLY THIS (minus rejected
                           and withdrawn). Sending changes nothing on the website
                           and emails nobody.
     campaign_applicants   lists made before "Send to brand" existed. Read only
                           when such a list was already sent by the brand.
     campaign_selections   one per brand link: the brand's choices by key, a
                           version number and the state below.
     selection_events      append-only: one row per attempt to change anything.

   State machine (server-enforced, the page only mirrors it):

       open --send--> sent --request-change--> change_requested
        ^                |                          |
        +----- staff reopen (from sent or change_requested) --+

     - brand choice writes and send need state "open"; anything else is 423
     - the team can send or remove applicants only while the list is "open"; after
       the brand has sent, the team must press Reopen first (409). A rejection or
       withdrawal still drops that creator, in any state.
     - send is allowed when Confirmed is more than the places (the brand may over-pick; the team sees an
       "over-picked" badge and decides on its side, nobody is emailed)
     - brand request-change needs state "sent" (a repeat is a harmless 200)
     - every write names the version the page last saw; a stale page is 409
     - the version check and the state check are ONE atomic update, so a send
       and a choice can never both win

   Brand writes reach this one campaign only, because the link token decides
   which campaign: the body never names a campaign. A key must be in that
   campaign's stored list. Choices are an enum. Bodies are allow-listed and
   small. Writes are rate limited per address and per link.

   An event row is written BEFORE each change and a failed write stops the
   change (no record, no change). If the change itself is then refused, a
   second row says so.
   =================================================================== */

const crypto = require("crypto");
const CV = require("./client-views.js");
const F = require("./campaign-fields.js");

const CHOICES = ["accept", "optional", "reject"];
const KEY_RE = /^[A-Za-z0-9_-]{16}$/;
const MAX_CHANGES = 50;
const MAX_APPLICANTS = 500;
/* Website application statuses a brand may still choose between, and those Vively has already
   approved (marked as confirmed by Vively). Rejected and withdrawn are never on the list.
   ASSUMED: "selected" has not been confirmed yet. */
const OPEN_STATUSES = ["pending", "applied", "under_review", "shortlisted", "selected"];
const CONFIRMED_STATUSES = ["approved", "done", "confirmed"];
const APP_ID_RE = /^[a-f0-9]{24}$/;
/* a list change that is still being written blocks brand writes for at most this long */
const BUSY_MS = 30000;
const STATES = ["open", "sent", "change_requested"];

/* exactly what a brand may receive. Pinned by tests. */
const BRAND_APPLICANT_FIELDS = ["key", "handle", "igUrl", "followers", "preferredDate", "preferredTime", "contentTypes", "secondaryUsage", "otherSns", "tiktok", "tiktokFollowers", "youtubeUrl", "vivelyConfirmed", "choice"];
/* added to each applicant ONLY while the BRAND_SHOW_NATIONALITY switch is on (read per request): the label as typed (cleaned by natText) and its region key, nothing else */
const BRAND_NATIONALITY_FIELDS = ["nationality", "region"];
const BRAND_SELECTION_FIELDS = ["ok", "version", "state", "headcount", "builtAt", "sentAt", "changeRequestedAt", "counts", "applicants"];
const BRAND_COUNT_FIELDS = ["accept", "optional", "reject", "none"];

/* A visit slot is "YYYY-MM-DDTHH:MM" (Korea time), a real calendar date. */
const SLOT_RE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const validSlot = (s) => typeof s === "string" && SLOT_RE.test(s) && Number.isFinite(Date.parse(s + "Z")) && new Date(s + "Z").toISOString().slice(0, 16) === s;
/* Slot change requests (research/pm-next/236). Stored beside the schedule on the selection:
     slotChanges[key] = [ { id, status, source, reason, proposed, raisedAt, raisedBy, decidedAt, decidedBy, counter, withdrawnAt, withdrawnBy } ]
   status: requested -> accepted | declined | countered (BRAND decides, final) | withdrawn (staff takes its request back).
   scheduleMeta[key] = { by: "brand" | "staff", at, actor } says who set the current slot and when. Both are additive. */
const CHANGE_STATUSES = ["requested", "accepted", "declined", "countered", "withdrawn"];
const CHANGE_SOURCES = ["creator", "staff"];
const CHANGE_ID_RE = /^[a-f0-9]{16}$/;
const MAX_CHANGE_HISTORY = 20;
const REASON_MAX = 300;
/* a changed time must be at least this far ahead (ASSUMED product choice, not tested with users) and no more than a year out */
const MIN_LEAD_MS = 24 * 3600 * 1000, MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
const changesOf = (sel, key) => (sel && isObj(sel.slotChanges) && Array.isArray(sel.slotChanges[key]) ? sel.slotChanges[key] : []);
const openChangeOf = (sel, key) => changesOf(sel, key).find((x) => x && x.status === "requested") || null;
const staffChange = (e) => ({
  id: String(e.id || ""), status: CHANGE_STATUSES.indexOf(e.status) !== -1 ? e.status : "requested", source: CHANGE_SOURCES.indexOf(e.source) !== -1 ? e.source : "staff",
  reason: String(e.reason || ""), proposed: validSlot(e.proposed) ? e.proposed : "", counter: validSlot(e.counter) ? e.counter : "",
  raisedAt: e.raisedAt || null, raisedBy: String(e.raisedBy || "").slice(0, 120), decidedAt: e.decidedAt || null, decidedBy: e.decidedBy === "brand" ? "brand" : "",
  withdrawnAt: e.withdrawnAt || null, withdrawnBy: String(e.withdrawnBy || "").slice(0, 120),
  from: validSlot(e.from) ? e.from : "", syncedAt: e.syncedAt || null, syncedBy: String(e.syncedBy || "").slice(0, 120)
});
/* what the BRAND may read of a request: status, who asked (creator or team), the proposed time. NEVER the reason (it can hold a
   creator's private circumstances; staff see it). No staff names. */
const brandChange = (e) => { const x = staffChange(e); return { id: x.id, status: x.status, source: x.source, proposed: x.proposed, counter: x.counter, raisedAt: x.raisedAt, decidedAt: x.decidedAt }; };
/* The brand's answer to a time the TEAM set or changed (research/pm-next/247). One state on the slot, kept in scheduleMeta[key].state:
     (absent)  "set"             nothing to answer: the brand set it, or it is an older staff time from before this state existed
     awaiting_brand              the team set or changed the time; the brand has not answered
     brand_accepted              the brand accepted that time (answeredAt)
     brand_requested             the brand asked for another time (proposed, proposedAt); the current time stays until the team decides
     agreed                      the team accepted the brand's proposed time (it became the slot; agreedAt)
   Moves: team set/change -> awaiting_brand; brand accept -> brand_accepted; brand request -> brand_requested (may be revised);
   team save of the proposed time -> agreed; any other team save -> awaiting_brand (back to the brand); a brand Save visit -> set.
   Every move is one version-checked write with a before/after event. */
const SLOT_STATES = ["awaiting_brand", "brand_accepted", "brand_requested", "agreed"];
/* `nowMs` (optional): a time the TEAM set before this state existed (by staff, no state field) and that is still in the future is read as
   awaiting_brand, so the brand can answer it. Derived at read time, nothing is migrated. A past time, a brand-set time and any recorded state stand. */
const metaOf = (sel, key, nowMs) => {
  if (!(sel && isObj(sel.scheduleMeta) && isObj(sel.scheduleMeta[key]))) return null;
  const m = sel.scheduleMeta[key], staff = m.by === "staff";
  let state = SLOT_STATES.indexOf(m.state) !== -1 ? m.state : "set";
  if (state === "set" && staff && m.state === undefined && nowMs !== undefined && isObj(sel.schedule) && validSlot(sel.schedule[key]) &&
      sel.schedule[key] > new Date(nowMs + 9 * 3600000).toISOString().slice(0, 16)) state = "awaiting_brand";
  return {
    by: staff ? "staff" : "brand", at: m.at || null, actor: staff ? String(m.actor || "").slice(0, 120) : "", state,
    answeredAt: state === "set" || state === "awaiting_brand" ? null : m.answeredAt || null,
    proposed: state === "brand_requested" && validSlot(m.proposed) ? m.proposed : "", proposedAt: state === "brand_requested" ? m.proposedAt || null : null,
    agreedAt: state === "agreed" ? m.agreedAt || null : null
  };
};
/* the answer fields the team pages read, from one meta */
const answerOf = (meta) => (meta ? { state: meta.state, answeredAt: meta.answeredAt, proposed: meta.proposed, proposedAt: meta.proposedAt, agreedAt: meta.agreedAt } : { state: "set", answeredAt: null, proposed: "", proposedAt: null, agreedAt: null });
const rawMeta = (sel, key) => (sel && isObj(sel.scheduleMeta) && isObj(sel.scheduleMeta[key]) ? sel.scheduleMeta[key] : {});

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
const hhmm = (v) => (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v) ? v : "");
const pick = (o, keys) => { const r = {}; keys.forEach((k) => { if (o[k] !== undefined) r[k] = o[k]; }); return r; };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/* ---- opaque keys and the brand-safe list (pure) ---------------------- */

/* A brand never sees a website id. The key is an HMAC of the application id
   under a salt kept only on this link's row, so it is the same on every
   refresh, cannot be turned back into the id, and cannot be matched across
   two campaigns. */
function applicantKey(salt, applicationId) {
  return crypto.createHmac("sha256", String(salt)).update("applicant|" + String(applicationId)).digest("base64url").slice(0, 16);
}

const brandEligible = (r) => !!r && r.isTest !== true && r.campaignRemoved !== true && (OPEN_STATUSES.indexOf(r.status) !== -1 || CONFIRMED_STATUSES.indexOf(r.status) !== -1);

/* free text from the creator: plain letters only, short, nothing that looks like an email, a link or a phone number */
const natText = (v) => {
  const t = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : "";
  return !t || /[@:\/]/.test(t) || /\d{7,}/.test(t.replace(/[\s\-().+]/g, "")) ? "" : t;
};

function platformNames(item) {
  const names = F.snsPlatforms(item.otherSns);
  if (item.tiktok && names.indexOf("TikTok") === -1) names.push("TikTok");
  if (item.youtube && names.indexOf("YouTube") === -1) names.push("YouTube");
  return names.slice(0, 8);
}

/* The brand-safe fields of one application. Everything not named here is dropped, so a name or
   number cannot ride along. */
function brandItem(r) {
  const bare = CV.igHandle(r.instagram);
  const followers = Math.floor(Number(r.instagramFollowers));
  const types = Array.isArray(r.creatorContentTypes) && r.creatorContentTypes.length ? r.creatorContentTypes.join(", ") : r.contentType;
  /* a booked visit (date and time only), kept only for a confirmed creator */
  const booked = CONFIRMED_STATUSES.indexOf(r.status) !== -1 && day(r.visitDate)
    ? { visitDate: day(r.visitDate), visitTime: hhmm(r.visitTime) } : {};
  return Object.assign(booked, {
    handle: bare ? "@" + bare : "",
    igUrl: bare ? "https://www.instagram.com/" + bare + "/" : "",
    followers: Number.isFinite(followers) && followers > 0 && followers < 1e10 ? followers : 0,
    preferredDate: day(r.preferredVisitDate),
    preferredTime: hhmm(r.preferredVisitTime),
    contentTypes: F.contentFormats(types),
    secondaryUsage: typeof r.secondaryUsage === "boolean" ? r.secondaryUsage : null,
    otherSns: platformNames(r),
    vivelyConfirmed: CONFIRMED_STATUSES.indexOf(r.status) !== -1,
    /* nationality as typed by the creator (founder 2026-12-28: brands get nationality). Kept in the stored list for the brand roster and region counts;
       it is NOT in BRAND_APPLICANT_FIELDS; the choose list payload adds it (with its region key) only while BRAND_SHOW_NATIONALITY is on. Contact-like text is dropped. */
    nationality: natText(r.nationality),
    /* TikTok account and follower count, plus an allow-listed YouTube channel link, are public social profile details. */
    tiktok: CV.ttPairOf(r).tiktok,
    tiktokFollowers: CV.ttPairOf(r).tiktokFollowers,
    youtubeUrl: F.youtubeProfile(r.youtube) || F.youtubeFromText(r.otherSns)
  });
}

/* numbered labels for a handle that could not be read, in the stored order */
const labelled = (list) => list.map((a, i) => (a.handle ? a : Object.assign({}, a, { handle: "Applicant " + (i + 1) })));

/* Applications as a brand may receive them. `items` come from the website relay. */
function buildBrandApplicants(items, salt) {
  const list = (Array.isArray(items) ? items : []).filter(brandEligible).slice(0, MAX_APPLICANTS);
  const seen = new Set(), out = [];
  list.forEach((r) => {
    if (!r.id || seen.has(r.id)) return;
    seen.add(r.id);
    out.push(Object.assign({ key: applicantKey(salt, r.id) }, brandItem(r)));
  });
  return labelled(out);
}

const emptyCounts = () => ({ accept: 0, optional: 0, reject: 0, none: 0 });
/* Staff confirmation and brand acceptance are independent. */
const choiceFor = (a, choices) => (choices && CHOICES.indexOf(choices[a.key]) !== -1 ? choices[a.key] : "none");
function countChoices(applicants, choices) {
  const c = emptyCounts();
  (applicants || []).forEach((a) => { c[choiceFor(a, choices)]++; });
  return c;
}

/* Brand over-picked: the brand SENT more Confirmed than the places. Computed from the stored choices and the
   stored places, never from anything the page says. null when it does not apply (not sent, no places, within limit). */
function overPickOf(state, counts, places) {
  if (state === "open" || !Number.isInteger(places) || places <= 0 || !counts || counts.accept <= places) return null;
  return { accept: counts.accept, headcount: places, over: counts.accept - places };
}

/* what the brand page receives (the leak boundary: fixed lists, nothing else) */
function brandSelection(snap, sel, headcount, withNationality) {
  const choices = (sel && isObj(sel.choices)) ? sel.choices : {};
  const state = sel && STATES.indexOf(sel.state) !== -1 ? sel.state : "open";
  const fieldList = withNationality === true ? BRAND_APPLICANT_FIELDS.concat(BRAND_NATIONALITY_FIELDS) : BRAND_APPLICANT_FIELDS;
  const applicants = (snap.items || []).map((a) => {
    const nat = withNationality === true ? natText(a.nationality) : "";
    const extra = withNationality === true ? { nationality: nat, region: nat ? F.regionOf(nat) : "" } : {};
    return pick(Object.assign({}, pick(a, BRAND_APPLICANT_FIELDS), extra, { vivelyConfirmed: !!a.vivelyConfirmed, choice: choiceFor(a, choices) }), fieldList);
  });
  return pick({
    ok: true,
    version: sel && Number.isInteger(sel.version) ? sel.version : 0,
    state,
    headcount: Number.isInteger(headcount) && headcount > 0 && headcount < 100000 ? headcount : 0,
    builtAt: snap.builtAt || null,
    sentAt: state === "open" ? null : (sel && sel.sentAt) || null,
    changeRequestedAt: state === "change_requested" ? (sel && sel.changeRequestedAt) || null : null,
    counts: pick(countChoices(snap.items, choices), BRAND_COUNT_FIELDS),
    applicants
  }, BRAND_SELECTION_FIELDS);
}

/* Parses one brand write body. Returns { ok:true, ... } or { ok:false, error }. */
function parseChange(body, cap) {
  if (!isObj(body)) return { ok: false, error: "That request was not understood." };
  const extra = Object.keys(body).filter((k) => k !== "version" && k !== "changes");
  if (extra.length) return { ok: false, error: "That request was not understood." };
  if (!Number.isInteger(body.version) || body.version < 0 || body.version > 1e9) return { ok: false, error: "That request was not understood." };
  if (!Array.isArray(body.changes) || body.changes.length < 1 || body.changes.length > (cap || MAX_CHANGES)) return { ok: false, error: "That request was not understood." };
  const seen = new Set(), changes = [];
  for (const c of body.changes) {
    if (!isObj(c) || Object.keys(c).some((k) => k !== "key" && k !== "choice")) return { ok: false, error: "That request was not understood." };
    if (typeof c.key !== "string" || !KEY_RE.test(c.key) || seen.has(c.key)) return { ok: false, error: "That request was not understood." };
    if (c.choice !== "none" && CHOICES.indexOf(c.choice) === -1) return { ok: false, error: "That request was not understood." };
    seen.add(c.key); changes.push({ key: c.key, choice: c.choice });
  }
  return { ok: true, version: body.version, changes };
}
function parseVersionOnly(body) {
  if (!isObj(body) || Object.keys(body).some((k) => k !== "version")) return { ok: false };
  if (!Number.isInteger(body.version) || body.version < 0 || body.version > 1e9) return { ok: false };
  return { ok: true, version: body.version };
}

/* ---- factory ---------------------------------------------------------
   deps: getMongoClient, MONGODB_DB, MONGODB_URI, rateLimiter, clientIp,
   clientViews (resolveLink, collections, clientHeaders), now, log */
function createCampaignSelect(deps) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const iso = () => new Date(now()).toISOString();
  const kstAt = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 16);
  /* a time that may be proposed or chosen in a change: a real slot, 24 h or more ahead, within a year (Korea time) */
  const slotInWindow = (slot) => validSlot(slot) && slot >= kstAt(now() + MIN_LEAD_MS) && slot <= kstAt(now() + MAX_AHEAD_MS);
  /* the visit already happened (or is happening): it can no longer be changed */
  const slotPassed = (slot) => !validSlot(slot) || slot <= kstAt(now());
  const NOT_FOUND = { error: "This link is not valid, or has been turned off." };

  let indexed = false;
  async function cols() {
    const base = await deps.clientViews.collections();
    if (!base) return null;
    const client = await deps.getMongoClient();
    const d = client.db(deps.MONGODB_DB);
    /* the approval lookup finds a list by the application id inside its entries: index that field, once per process, best effort
       (same way client-views.js makes its indexes; a failure only means a slower lookup) */
    if (!indexed) {
      indexed = true;
      try { await d.collection("campaign_shortlist").createIndex({ "entries.id": 1 }); } catch (err) { indexed = false; log.error("shortlist index:", err && err.message); }
    }
    return { links: base.links, views: base.views, applicants: d.collection("campaign_applicants"),
      selections: d.collection("campaign_selections"), events: d.collection("selection_events"),
      pool: d.collection("campaign_pool"), shortlist: d.collection("campaign_shortlist") };
  }

  async function event(c, row) {
    try { await c.events.insertOne(Object.assign({ at: iso() }, row)); return true; }
    catch (err) { log.error("selection event write failed:", err && err.message); return false; }
  }

  async function ensureSalt(c, link) {
    if (link.keySalt) return link.keySalt;
    const salt = crypto.randomBytes(32).toString("base64url");
    await c.links.updateOne({ _id: link._id, keySalt: { $exists: false } }, { $set: { keySalt: salt } });
    const again = await c.links.findOne({ _id: link._id });
    return (again && again.keySalt) || null;
  }

  /* `ctx` is { link, member, rid }: every stored choice is keyed by rid (the primary
     campaign keeps the link id; the others are "<link id>:<campaign id>"), so two campaigns of
     one link never share choices. */
  async function loadSelection(c, ctx) {
    let sel = await c.selections.findOne({ _id: ctx.rid });
    if (!sel) {
      try { await c.selections.insertOne({ _id: ctx.rid, linkId: ctx.link._id, campaignId: ctx.member.campaignId, version: 0, state: "open", choices: {}, createdAt: iso() }); }
      catch (err) { if (!(err && err.code === 11000)) throw err; }
      sel = await c.selections.findOne({ _id: ctx.rid });
    }
    return sel;
  }

  const visible = (doc) => (doc && Array.isArray(doc.entries) ? doc.entries.filter((e) => !e.hidden) : []);

  /* the list a brand sees for one campaign of a link, or null when there is none */
  async function listFor(c, ctx, sel) {
    const doc = await c.shortlist.findOne({ _id: ctx.member.campaignId });
    if (doc) {
      /* a campaign moved from another link keeps the salt its choices were made under */
      const salt = (sel && sel.keySalt) || await ensureSalt(c, ctx.link);
      if (!salt) return null;
      /* The team applicant table and a sent brand list are separate snapshots.
         Use the latest safe item from the campaign pool when it is for this
         website listing. That way handles/follower counts added or corrected
         after Send to brand are visible as soon as staff reload applicants,
         even if the stored shortlist entry itself predates those details. */
      const pool = await c.pool.findOne({ _id: ctx.member.campaignId });
      const latest = pool && pool.wid && pool.wid === doc.wid
        ? new Map((Array.isArray(pool.items) ? pool.items : []).filter((p) => p && p.id).map((p) => [p.id, p]))
        : null;
      const items = visible(doc).flatMap((e) => {
        const current = latest && latest.get(e.id);
        if (current && !current.eligible) return [];
        const item = current && current.eligible && isObj(current.item) ? current.item : e.item;
        return [Object.assign({ key: applicantKey(salt, e.id) }, item)];
      });
      return { builtAt: doc.updatedAt || null, items: labelled(items) };
    }
    if (!sel || sel.state === "open") return null;
    const old = await c.applicants.findOne({ _id: ctx.rid });
    return old && Array.isArray(old.items) ? old : null;
  }

  /* ---------------- brand side ---------------- */
  const writeIp = deps.rateLimiter({ windowMs: 60000, max: 40 });
  const writeTok = deps.rateLimiter({ windowMs: 60000, max: 20 });
  const readIp = deps.rateLimiter({ windowMs: 60000, max: 60 });
  const readTok = deps.rateLimiter({ windowMs: 60000, max: 30 });
  function limited(req, res, write) {
    const tok = String(req.params.token || "");
    const okIp = (write ? writeIp : readIp)("s|" + deps.clientIp(req));
    const okTok = !CV.TOKEN_RE.test(tok) || (write ? writeTok : readTok)("s|" + CV.sha256Hex(tok).slice(0, 24));
    if (okIp && okTok) return false;
    res.set("Retry-After", "60");
    res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
    return true;
  }
  const ipHash = (req) => sha(deps.clientIp(req)).slice(0, 16);

  /* link + lists for one brand request, or null after answering */
  async function brandContext(req, res) {
    if (!deps.MONGODB_URI) { res.status(503).json({ error: "Not configured." }); return null; }
    const c = await cols();
    const link = c && await deps.clientViews.resolveLink(c, req.params.token);
    if (!link) { res.status(404).json(NOT_FOUND); return null; }
    /* which campaign of the link: ?tab=<id>, or the first. An unknown tab is the same 404. */
    const member = CV.pickMember(link, req.query.tab);
    if (!member) { res.status(404).json(NOT_FOUND); return null; }
    /* LOCKED: checked here on every request. Nothing about a locked campaign is read or sent. */
    if (!member.open) { res.status(423).json({ locked: true, error: "This page is locked. Contact Vively for more details." }); return null; }
    const rid = CV.viewIdOf(link, member);
    /* choices are read BEFORE the list: if the team changes the list in between, the page holds an
       old version and its next write is refused as stale */
    const sel = await c.selections.findOne({ _id: rid });
    const snap = await listFor(c, { link, member, rid }, sel);
    if (!snap) { res.status(404).json(NOT_FOUND); return null; }
    return { c, link, member, rid, snap, sel };
  }

  async function headcountOf(c, rid) {
    const v = await c.views.findOne({ _id: rid });
    const n = v && v.payload && v.payload.campaign ? v.payload.campaign.headcount : 0;
    return Number.isInteger(n) ? n : 0;
  }

  /* Applies one brand write. `build(sel, counts)` returns the update or an
     { error } to refuse with 400. The event is written first. */
  async function brandWrite(req, res, action, parsed, build) {
    const ctx = await brandContext(req, res);
    if (!ctx) return;
    const { c, link, snap, rid } = ctx;
    const sel = await loadSelection(c, ctx);
    if (action === "request_change") {
      if (sel.state === "change_requested") return res.json({ ok: true, already: true, version: sel.version, state: sel.state });
      if (sel.state === "open") return res.status(409).json({ error: "Nothing has been sent yet.", version: sel.version, state: sel.state });
    } else if (sel.state !== (action === "schedule" || action === "slot_change" || action === "slot_answer" ? "sent" : "open")) {
      return res.status(423).json({ error: "This list is locked. Ask Vively to reopen it if you need to change it.", state: sel.state, version: sel.version });
    }
    const busy = sel.listBusyAt && now() - Date.parse(sel.listBusyAt) < BUSY_MS;
    if (action !== "request_change" && (busy || parsed.version !== sel.version)) {
      return res.status(409).json({ error: "This list changed in another window. Reload the page.", version: sel.version, state: sel.state });
    }
    const built = await build(sel, snap, ctx);
    if (built.noop) return res.json({ ok: true, version: sel.version, state: sel.state, skipped: built.skipped || [], counts: pick(countChoices(snap.items, sel.choices), BRAND_COUNT_FIELDS) });
    if (built.error) return res.status(built.status || 400).json(Object.assign({ error: built.error }, built.extra || {}));
    const base = { linkId: link._id, campaignId: ctx.member.campaignId, by: "brand", action, fromVersion: sel.version, ipHash: ipHash(req) };
    if (!await event(c, Object.assign(base, built.eventExtra || {}, { outcome: "attempt" }))) {
      return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
    }
    const filter = action === "request_change" ? { _id: rid, state: "sent" } : { _id: rid, version: sel.version, state: sel.state };
    const r = await c.selections.updateOne(filter, { $set: Object.assign({ updatedAt: iso() }, built.set), $inc: { version: 1 } });
    if (!r || r.matchedCount !== 1) {
      const now2 = await c.selections.findOne({ _id: rid });
      await event(c, Object.assign({}, base, { outcome: "refused", state: now2 && now2.state }));
      if (now2 && now2.state !== "open" && action !== "request_change") return res.status(423).json({ error: "This list is locked. Ask Vively to reopen it if you need to change it.", state: now2.state, version: now2.version });
      return res.status(409).json({ error: "This list changed in another window. Reload the page.", version: now2 ? now2.version : sel.version, state: now2 ? now2.state : sel.state });
    }
    const after = Object.assign({}, sel, built.set, { version: sel.version + 1 });
    return res.json(Object.assign({ ok: true, version: after.version, state: after.state || sel.state, counts: pick(countChoices(snap.items, after.choices), BRAND_COUNT_FIELDS) }, built.reply || {}));
  }

  function mountBrand(app) {
    const json = (fn) => async (req, res) => {
      if (limited(req, res, req.method !== "GET")) return;
      try { return await fn(req, res); }
      catch (err) { log.error("selection route failed:", err && err.message); return res.status(502).json({ error: "Could not reach the database." }); }
    };
    const needJson = (req, res) => {
      if (req.is("application/json")) return true;
      res.status(415).json({ error: "That request was not understood." });
      return false;
    };

    app.get("/api/client/:token/selection", json(async (req, res) => {
      const ctx = await brandContext(req, res);
      if (!ctx) return;
      /* no stored choices yet means an open, empty list */
      const natOn = typeof deps.showNationality === "function" && deps.showNationality() === true;
      const result = brandSelection(ctx.snap, ctx.sel, await headcountOf(ctx.c, ctx.rid), natOn);
      for (const a of result.applicants) {
        const slot = ctx.sel && ctx.sel.schedule && ctx.sel.schedule[a.key];
        if (result.state !== "open" && a.choice === "accept" && slot) {
          a.slot = slot;
          const meta = metaOf(ctx.sel, a.key, now());
          if (meta) {
            a.slotBy = meta.by; a.slotState = meta.state;
            if (meta.answeredAt) a.slotAnsweredAt = meta.answeredAt;
            if (meta.proposed) a.slotProposed = meta.proposed;
          }
        }
        const list = result.state !== "open" && a.choice === "accept" ? changesOf(ctx.sel, a.key) : [];
        if (list.length) a.change = brandChange(list[list.length - 1]);
      }
      return res.json(result);
    }));

    app.post("/api/client/:token/selection/schedule", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const { version, key, slot } = req.body || {};
      if (Object.keys(req.body || {}).length !== 3 || !Number.isInteger(version) || typeof key !== "string" || !KEY_RE.test(key) ||
          typeof slot !== "string" || !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(slot) ||
          !Number.isFinite(Date.parse(slot + "Z")) || new Date(slot + "Z").toISOString().slice(0,16) !== slot)
        return res.status(400).json({ error: "Invalid visit time." });
      return brandWrite(req, res, "schedule", { version }, async (sel, snap) => {
        if (!snap.items.some(a => a.key === key && choiceFor(a, sel.choices) === "accept")) return { error: "Choose an accepted creator." };
        /* the same rules as answering a change request: a visit that has passed stays as it was, a new time is 24 h to a year ahead */
        const before = isObj(sel.schedule) ? sel.schedule[key] : "";
        if (before && slotPassed(before)) return { error: "This visit time has already passed, so it can no longer be changed.", extra: { code: "passed" } };
        /* saving the time that is already stored changes nothing, so the 24 h window is not applied to it (the "passed" check above still is);
           any different time, including one under 24 h away, still has to be 24 h to a year ahead. `code` lets the page say which rule it was. */
        if (!(before && before === slot) && !slotInWindow(slot)) return { error: "Choose a time at least one day ahead and within a year.", extra: { code: slot < kstAt(now() + MIN_LEAD_MS) ? "too_soon" : "too_far" } };
        /* saving the very time the team set while it waits for an answer is the same as accepting it */
        const old = metaOf(sel, key, now()), at0 = iso();
        /* the same time again leaves an answered or pending state alone (a pending request is not wiped, the slot is not relabelled) */
        const keepState = old && before === slot && (old.state === "brand_accepted" || old.state === "agreed" || old.state === "brand_requested");
        const meta = old && old.state === "awaiting_brand" && before === slot ? Object.assign({}, rawMeta(sel, key), { state: "brand_accepted", answeredAt: at0 })
          : keepState ? rawMeta(sel, key) : { by: "brand", at: at0 };
        const set = { schedule: { ...sel.schedule, [key]: slot }, scheduleMeta: { ...(isObj(sel.scheduleMeta) ? sel.scheduleMeta : {}), [key]: meta } };
        /* saving a time directly while a change request is open answers that request: the brand chose its own time */
        const open = openChangeOf(sel, key);
        if (open) set.slotChanges = Object.assign({}, sel.slotChanges, { [key]: changesOf(sel, key).map((x) => (x.id === open.id ? Object.assign({}, x, { status: "countered", decidedAt: iso(), decidedBy: "brand", counter: slot }) : x)) });
        return { set, eventExtra: { key, slot, from: (isObj(sel.schedule) && sel.schedule[key]) || "", fromState: old ? old.state : "", toState: meta.state || "set" } };
      });
    }));

    /* The BRAND answers a time the TEAM set or changed: accept it, or ask for another time. Same permissions as the other
       schedule writes: this link's campaign only, list state "sent", an accepted creator, the page's version, rate limited,
       an event row first (with the state before and after). Nothing is sent to anyone. Bodies:
         { version, key, decision: "accept", seen }   seen = the time the page showed; it must still be the stored time
         { version, key, decision: "request", slot }  slot = the time the brand asks for (24 h to a year ahead) */
    app.post("/api/client/:token/selection/slot-answer", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const b = isObj(req.body) ? req.body : {};
      const accept = b.decision === "accept";
      const okShape = Object.keys(b).every((k) => ["version", "key", "decision", accept ? "seen" : "slot"].indexOf(k) !== -1) &&
        Number.isInteger(b.version) && b.version >= 0 && b.version <= 1e9 && typeof b.key === "string" && KEY_RE.test(b.key) &&
        (accept || b.decision === "request") && validSlot(accept ? b.seen : b.slot);
      if (!okShape) return res.status(400).json({ error: "That request was not understood." });
      return brandWrite(req, res, "slot_answer", { version: b.version }, async (sel, snap) => {
        if (!snap.items.some((a) => a.key === b.key && choiceFor(a, sel.choices) === "accept")) return { error: "Choose an accepted creator." };
        const current = isObj(sel.schedule) ? sel.schedule[b.key] : "";
        const old = metaOf(sel, b.key, now());
        const stale = (error) => ({ error, status: 409, extra: { version: sel.version, state: sel.state } });
        if (!validSlot(current) || !old) return stale("This creator has no visit time to answer. Reload the page.");
        if (slotPassed(current)) return { error: "This visit time has already passed, so it can no longer be changed." };
        const at = iso(), raw = rawMeta(sel, b.key);
        let meta;
        if (accept) {
          if (old.state !== "awaiting_brand") return stale("There is nothing to accept for this time. Reload the page.");
          if (b.seen !== current) return stale("The visit time has changed. Reload the page.");
          meta = Object.assign({}, raw, { state: "brand_accepted", answeredAt: at });
          delete meta.proposed; delete meta.proposedAt;
        } else {
          if (old.state !== "awaiting_brand" && old.state !== "brand_requested") return stale("There is nothing to change for this time. Reload the page.");
          if (!slotInWindow(b.slot)) return { error: "Choose a time at least one day ahead and within a year." };
          if (b.slot === current) return { error: "Choose a time other than the current one." };
          meta = Object.assign({}, raw, { state: "brand_requested", answeredAt: at, proposed: b.slot, proposedAt: at });
        }
        const set = { scheduleMeta: Object.assign({}, isObj(sel.scheduleMeta) ? sel.scheduleMeta : {}, { [b.key]: meta }) };
        return {
          set, eventExtra: { key: b.key, decision: b.decision, slot: current, from: current, fromState: old.state, toState: meta.state, proposed: meta.proposed || "", fromProposed: old.proposed || "" },
          reply: { slotState: meta.state, slotAnsweredAt: at, slotProposed: meta.proposed || "" }
        };
      });
    }));

    /* The BRAND answers a change request on one creator's slot: accept the proposed time, decline (the slot stays), or
       propose another time. Same permissions as setting a time: this link's campaign only, list state "sent", an accepted creator,
       the page's version, rate limited, an event row first. The brand's answer is final; staff cannot decide it. */
    app.post("/api/client/:token/selection/slot-change", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const b = isObj(req.body) ? req.body : {};
      const okShape = Object.keys(b).every((k) => ["version", "key", "id", "decision", "counter"].indexOf(k) !== -1) &&
        Number.isInteger(b.version) && b.version >= 0 && b.version <= 1e9 && typeof b.key === "string" && KEY_RE.test(b.key) &&
        typeof b.id === "string" && CHANGE_ID_RE.test(b.id) && ["accept", "decline", "counter"].indexOf(b.decision) !== -1 &&
        (b.decision === "counter" ? validSlot(b.counter) : b.counter === undefined);
      if (!okShape) return res.status(400).json({ error: "That request was not understood." });
      return brandWrite(req, res, "slot_change", { version: b.version }, async (sel, snap) => {
        if (!snap.items.some((a) => a.key === b.key && choiceFor(a, sel.choices) === "accept")) return { error: "Choose an accepted creator." };
        const list = changesOf(sel, b.key);
        const open = list.find((x) => x && x.id === b.id && x.status === "requested");
        if (!open) return { error: "That request is no longer open. Reload the page." };
        const current = isObj(sel.schedule) ? sel.schedule[b.key] : "";
        let status, slot = "";
        if (b.decision !== "decline" && slotPassed(current)) return { error: "This visit time has already passed, so it can no longer be changed." };
        if (b.decision === "accept") {
          if (!validSlot(open.proposed)) return { error: "This request has no proposed time. Propose a time or decline." };
          if (!slotInWindow(open.proposed)) return { error: "The proposed time is too soon or too far ahead. Propose another time or decline." };
          status = "accepted"; slot = open.proposed;
        } else if (b.decision === "decline") status = "declined";
        else {
          if (!slotInWindow(b.counter)) return { error: "Choose a time at least one day ahead and within a year." };
          status = "countered"; slot = b.counter;
        }
        const at = iso();
        const next = list.map((x) => (x.id === b.id ? Object.assign({}, x, { status, decidedAt: at, decidedBy: "brand" }, b.decision === "counter" ? { counter: slot } : {}) : x));
        const set = { slotChanges: Object.assign({}, isObj(sel.slotChanges) ? sel.slotChanges : {}, { [b.key]: next }) };
        if (slot) {
          set.schedule = Object.assign({}, isObj(sel.schedule) ? sel.schedule : {}, { [b.key]: slot });
          set.scheduleMeta = Object.assign({}, isObj(sel.scheduleMeta) ? sel.scheduleMeta : {}, { [b.key]: { by: "brand", at, viaChange: b.id } });
        }
        return { set, eventExtra: { key: b.key, changeId: b.id, decision: b.decision, slot, from: current || "" } };
      });
    }));

    app.post("/api/client/:token/selection", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseChange(req.body);
      if (!p.ok) return res.status(400).json({ error: p.error });
      return brandWrite(req, res, "set", p, (sel, snap) => {
        const keys = new Set((snap.items || []).map((a) => a.key));
        if (p.changes.some((x) => !keys.has(x.key))) return { error: "That creator is not on this list." };
        const choices = Object.assign({}, isObj(sel.choices) ? sel.choices : {});
        p.changes.forEach((x) => { if (x.choice === "none") delete choices[x.key]; else choices[x.key] = x.choice; });
        return { set: { choices }, eventExtra: { changes: p.changes } };
      });
    }));

    /* BULK: many creators in one write ("set all shown to ...", Undo, and the page's batched saves). Same rules as the
       single write: this link's campaign only, state "open", the page's version, rate limited, an event row first, one
       atomic version-checked update. Size capped at the number of applicants a list can hold. The page names the new value
       of every key; the server only checks that each key is on THIS list and each choice is a known one. */
    app.post("/api/client/:token/selection/bulk", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseChange(req.body, MAX_APPLICANTS);
      if (!p.ok) return res.status(400).json({ error: p.error });
      return brandWrite(req, res, "bulk", p, (sel, snap) => {
        const keys = new Set((snap.items || []).map((a) => a.key));
        /* a key that is no longer on the list (staff rejected or removed the creator since the page loaded) is SKIPPED,
           not fatal: the rest is applied and the page is told which keys were left out */
        const apply = p.changes.filter((x) => keys.has(x.key)), skipped = p.changes.filter((x) => !keys.has(x.key)).map((x) => x.key);
        const choices = Object.assign({}, isObj(sel.choices) ? sel.choices : {});
        const before = apply.map((x) => ({ key: x.key, choice: choiceFor({ key: x.key }, sel.choices) }));
        apply.forEach((x) => { if (x.choice === "none") delete choices[x.key]; else choices[x.key] = x.choice; });
        if (!apply.length) return { noop: true, skipped };
        return { set: { choices }, reply: { skipped }, eventExtra: { changes: apply, before, n: apply.length, skipped: skipped.length } };
      });
    }));

    app.post("/api/client/:token/selection/send", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseVersionOnly(req.body);
      if (!p.ok) return res.status(400).json({ error: "That request was not understood." });
      return brandWrite(req, res, "send", p, async (sel, snap, ctx) => {
        const counts = countChoices(snap.items, sel.choices);
        if (!counts.accept && (!counts.reject || counts.reject !== snap.items.length)) return { error: "Accept at least one creator before sending." };
        /* more Confirmed than places is allowed: the numbers are recorded for the team, from the stored choices */
        const places = await headcountOf(ctx.c, ctx.rid);
        const overBy = places > 0 && counts.accept > places ? counts.accept - places : 0;
        return { set: { state: "sent", sentAt: iso(), sentCounts: counts, changeRequestedAt: null }, eventExtra: { counts, headcount: places, overBy } };
      });
    }));

    app.post("/api/client/:token/selection/request-change", json(async (req, res) => {
      if (!needJson(req, res)) return;
      if (!isObj(req.body) || Object.keys(req.body).length) return res.status(400).json({ error: "That request was not understood." });
      return brandWrite(req, res, "request_change", {}, () => ({ set: { state: "change_requested", changeRequestedAt: iso() } }));
    }));
  }

  /* ---------------- team side (callers are already behind requireStaff) ---------------- */
  /* the link that holds a campaign (as its first campaign or as a later tab), with that campaign's
     member record and the id its list and choices are stored under */
  async function findFor(c, campaignId) {
    const all = await c.links.find({}).toArray();
    for (const link of all) {
      const member = CV.membersOf(link).find((m) => m.campaignId === campaignId);
      if (member) return { link, member, rid: CV.viewIdOf(link, member) };
    }
    return null;
  }

  /* what the team page shows about the brand link, this campaign's tab, and the brand's choices.
     `nameOf(campaignId)` supplies campaign names for links made before names were stored. */
  // The grid needs accepted handles only. Load links once for all cards.
  async function cardSelections(ids) {
    const c = await cols();
    if (!c) return null;
    const links = await c.links.find({}).toArray();
    const result = [];
    for (const link of links) {
      for (const member of CV.membersOf(link)) {
        if (!ids.has(member.campaignId)) continue;
        const rid = CV.viewIdOf(link, member);
        const sel = await c.selections.findOne({ _id: rid });
        if (!sel || !["sent", "change_requested"].includes(sel.state)) continue;
        const snap = await listFor(c, { link, member, rid }, sel);
        if (!snap) continue;
        const handles = snap.items.filter(a => choiceFor(a, sel.choices) === "accept").map(a => a.handle);
        const places = await headcountOf(c, rid);
        result.push({ id: member.campaignId, handles, overPick: overPickOf(sel.state, countChoices(snap.items, sel.choices), places) });
      }
    }
    return result;
  }

  /* Every visit time a brand has set (or the team has set for it) on a SENT list, across campaigns, for the
     dashboard Calendar. Read-only. Handles and times only: never the change reason, never personal details. */
  /* items: every accepted creator who has a time. totals: per campaign whose list the brand has sent, how many creators the
     brand accepted (each needs a visit time) and how many of them have one. Counts only, no handles. */
  async function visitsScan(ids) {
    const c = await cols();
    if (!c) return null;
    const links = await c.links.find({}).toArray();
    const out = [], totals = [], seen = new Set();
    for (const link of links) {
      for (const member of CV.membersOf(link)) {
        if (!ids.has(member.campaignId) || seen.has(member.campaignId)) continue;
        const rid = CV.viewIdOf(link, member);
        const sel = await c.selections.findOne({ _id: rid });
        if (!sel || !["sent", "change_requested"].includes(sel.state)) continue;
        const snap = await listFor(c, { link, member, rid }, sel);
        if (!snap) continue;
        seen.add(member.campaignId);
        const sched = isObj(sel.schedule) ? sel.schedule : {};
        let accepted = 0, scheduled = 0;
        for (const a of snap.items) {
          if (choiceFor(a, sel.choices) !== "accept") continue;
          accepted++;
          const slot = sched[a.key];
          if (!validSlot(slot)) continue;
          scheduled++;
          const meta = metaOf(sel, a.key, now()), list = changesOf(sel, a.key), last = list.length ? list[list.length - 1] : null;
          out.push({
            id: member.campaignId, handle: a.handle, slot, slotBy: meta ? meta.by : "", slotState: meta ? meta.state : "", slotAnsweredAt: meta ? meta.answeredAt : null, slotProposed: meta ? meta.proposed : "",
            change: last ? { status: last.status, source: last.source, proposed: validSlot(last.proposed) ? last.proposed : "" } : null
          });
        }
        totals.push({ id: member.campaignId, accepted, scheduled });
      }
    }
    return { items: out, totals };
  }
  async function visitsOverview(ids) {
    const r = await visitsScan(ids);
    return r ? r.items : null;
  }

  async function summary(campaignId, nameOf, brandOf) {
    const c = await cols();
    if (!c) return null;
    const nm = (id, stored) => CV.plainText(stored || (nameOf ? nameOf(id) : "") || "", 100) || "Campaign";
    const found = await findFor(c, campaignId);
    const sentCount = visible(await c.shortlist.findOne({ _id: campaignId })).length;
    if (!found) {
      /* not on any link: which active links could it join? */
      const all = await c.links.find({}).toArray();
      const joinable = all.filter((l) => CV.linkStatus(l, now()) === "active").map((l) => {
        const ms = CV.membersOf(l), first = ms[0];
        const o = { linkId: l._id, label: nm(first.campaignId, first.name), campaigns: ms.length };
        if (!brandOf) return o;
        const chk = CV.linkBrandCheck(l, campaignId, brandOf);
        /* a link of another brand is not offered at all; the server would refuse it anyway */
        return chk.verdict === "different" ? null : Object.assign(o, { sameBrand: chk.verdict === "same", brand: CV.plainText(brandOf(first.campaignId), 100) });
      }).filter(Boolean).sort((a, b) => (b.sameBrand ? 1 : 0) - (a.sameBrand ? 1 : 0));
      return { hasLink: false, linkActive: false, hasSnapshot: false, sentCount, state: "open", version: 0, counts: emptyCounts(), joinable };
    }
    const { link, member, rid } = found;
    const sel = await c.selections.findOne({ _id: rid });
    const snap = await listFor(c, found, sel);
    const state = sel && STATES.indexOf(sel.state) !== -1 ? sel.state : "open";
    const counts = snap ? countChoices(snap.items, sel && sel.choices) : emptyCounts();
    const places = await headcountOf(c, rid);
    return {
      hasLink: true, linkId: link._id, linkActive: CV.linkStatus(link, now()) === "active", copyable: !!link.tokenSeed,
      open: !!member.open, primary: member.campaignId === link.campaignId,
      members: CV.membersOf(link).map((m) => ({ campaignId: m.campaignId, name: nm(m.campaignId, m.name), open: !!m.open, primary: m.campaignId === link.campaignId })),
      hasSnapshot: !!snap, snapshotAt: (snap && snap.builtAt) || null, sentCount,
      /* staff only: counts, never values. How many creators on the stored list carry a valid TikTok account, and a follower count. */
      tiktokData: snap ? { total: snap.items.length, withHandle: snap.items.filter((a) => a && CV.ttHandle(a.tiktok)).length, withFollowers: snap.items.filter((a) => a && CV.ttFollowers(a.tiktokFollowers) > 0).length } : null,
      state, version: sel && Number.isInteger(sel.version) ? sel.version : 0,
      sentAt: state === "open" ? null : (sel && sel.sentAt) || null,
      changeRequestedAt: state === "change_requested" ? (sel && sel.changeRequestedAt) || null : null,
      decisions: !snap || state === "open" ? [] : snap.items.map(a => {
        const accepted = choiceFor(a, sel.choices) === "accept";
        const slot = accepted && sel.schedule ? sel.schedule[a.key] || "" : "";
        const meta = slot ? metaOf(sel, a.key, now()) : null;
        const changes = accepted ? changesOf(sel, a.key).map(staffChange) : [];
        return {
          handle: a.handle, choice: choiceFor(a, sel.choices), slot,
          slotBy: meta ? meta.by : "", slotAt: meta ? meta.at : null, slotActor: meta ? meta.actor : "",
          slotState: meta ? meta.state : "", slotAnsweredAt: meta ? meta.answeredAt : null, slotProposed: meta ? meta.proposed : "", slotProposedAt: meta ? meta.proposedAt : null, slotAgreedAt: meta ? meta.agreedAt : null,
          changes, change: changes.length ? changes[changes.length - 1] : null
        };
      }),
      /* stored times that are NOT active (list reopened, or the creator is not accepted): staff view only, handle + time + reason code */
      held: !snap || !sel || !isObj(sel.schedule) ? [] : snap.items.map(a => {
        const slot = validSlot(sel.schedule[a.key]) ? sel.schedule[a.key] : "";
        if (!slot) return null;
        if (state !== "open" && choiceFor(a, sel.choices) === "accept") return null;
        return { handle: a.handle, slot, heldState: state === "open" ? "reopened" : "not_accepted" };
      }).filter(Boolean),
      counts, headcount: places, overPick: overPickOf(state, counts, places)
    };
  }

  async function isAcceptedHandle(campaignId, handle) {
    const key=String(handle||"").replace(/^@/,"").trim().toLowerCase();
    if(!key)return false;
    const view=await summary(campaignId);
    return !!view && ["sent","change_requested"].includes(view.state) &&
      (view.decisions||[]).some((row)=>row.choice==="accept"&&String(row.handle||"").replace(/^@/,"").trim().toLowerCase()===key);
  }

  /* Vively is the schedule authority. Admin edits update the same selection
     record the brand portal reads, so reschedules and cancellations propagate
     back to that page instead of leaving a stale portal appointment behind. */
  /* expectProposed (optional): the brand's proposed time the page believed it was accepting ("" for none). A save that
     names it only lands while that proposal still stands. */
  async function adminSchedule(campaignId, handle, slot, reason, actor, expect, expectProposed) {
    const c = await cols();
    if (!c) return { status: 503, json: { error: "Database not configured on the server yet." } };
    const h = String(handle || "").replace(/^@/, "").trim().toLowerCase();
    if (!h || (slot && (typeof slot !== "string" || !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(slot) ||
        !Number.isFinite(Date.parse(slot + "Z")) || new Date(slot + "Z").toISOString().slice(0, 16) !== slot)))
      return { status: 400, json: { error: "Enter a valid visit date and time." } };
    /* expect: the time this page believed was stored for the creator ("" for none). Absent = an older page: no per-creator check. */
    const hasExpect = expect !== undefined && expect !== null;
    if (hasExpect && (typeof expect !== "string" || (expect && !validSlot(expect)))) return { status: 400, json: { error: "That request was not understood." } };
    const hasProp = expectProposed !== undefined && expectProposed !== null;
    if (hasProp && (typeof expectProposed !== "string" || (expectProposed && !validSlot(expectProposed)))) return { status: 400, json: { error: "That request was not understood." } };
    const found = await findFor(c, campaignId);
    if (!found) return { status: 404, json: { error: "This campaign has no brand selection to sync." } };
    /* Compare-and-set on the creator's own time, retried when only an unrelated write moved the version
       (the list lock, another creator, a brand decision). A write that changed THIS creator's time is a conflict, never retried. */
    for (let attempt = 0; attempt < 4; attempt++) {
      const sel = await c.selections.findOne({ _id: found.rid });
      if (!sel || sel.state === "open") return { status: 409, json: { error: "Send the confirmed creator list before syncing visit dates." } };
      const snap = await listFor(c, found, sel);
      const item = snap && snap.items.find(a => String(a.handle || "").replace(/^@/, "").trim().toLowerCase() === h);
      if (!item || choiceFor(item, sel.choices) !== "accept") return { status: 403, json: { error: "Only brand-accepted creators can have a synced visit date." } };
      const stored = (isObj(sel.schedule) && typeof sel.schedule[item.key] === "string") ? sel.schedule[item.key] : "";
      if (hasExpect && stored !== expect)
        return { status: 409, json: { error: "This visit time was changed by someone else. Reload to see it, or apply yours again.", conflict: true, current: stored, version: sel.version } };
      const old = metaOf(sel, item.key, now()), pending = old && old.state === "brand_requested" ? old.proposed : "";
      if (hasProp && expectProposed !== pending)
        return { status: 409, json: { error: "The brand changed its request. Reload to see it.", conflict: true, current: stored, proposed: pending, version: sel.version } };
      const schedule = Object.assign({}, isObj(sel.schedule) ? sel.schedule : {});
      const scheduleMeta = Object.assign({}, isObj(sel.scheduleMeta) ? sel.scheduleMeta : {});
      const at = iso(), who = String(actor || "vively").slice(0, 120);
      let toState = "";
      if (!slot) { delete schedule[item.key]; delete scheduleMeta[item.key]; }
      else {
        schedule[item.key] = slot;
        if (old && old.state === "brand_requested" && pending === slot) {
          /* the team accepts the time the brand asked for: it becomes the slot, both sides agree */
          toState = "agreed";
          scheduleMeta[item.key] = { by: "staff", at, actor: who, state: "agreed", answeredAt: old.answeredAt, agreedAt: at };
        } else if (slot !== stored || (old && old.state === "brand_requested")) {
          /* a new time (or the old one kept against the brand's request) goes to the brand for an answer */
          toState = "awaiting_brand";
          scheduleMeta[item.key] = { by: "staff", at, actor: who, state: "awaiting_brand" };
        } else if (old) toState = old.state;   /* the same time again: who set it and its answer stand */
        else scheduleMeta[item.key] = { by: "staff", at, actor: who };   /* an older time with no record: only the source is written */
      }
      const eventBase = { linkId: found.link._id, campaignId, by: who, action: "admin_schedule", key: item.key, slot: slot || "", from: stored, fromState: old ? old.state : "", toState: toState || (slot ? "set" : ""), fromProposed: pending, reason: String(reason || "").slice(0, 300) };
      if (!await event(c, Object.assign({}, eventBase, { outcome: "attempt" }))) return { status: 502, json: { error: "The schedule change could not be recorded." } };
      const changed = await c.selections.updateOne({ _id: found.rid, version: sel.version }, { $set: { schedule, scheduleMeta, updatedAt: iso() }, $inc: { version: 1 } });
      if (changed && changed.matchedCount === 1) {
        await event(c, Object.assign({}, eventBase, { outcome: "saved" }));
        return { status: 200, json: { ok: true, slot: slot || "", version: sel.version + 1, slotState: slot ? (toState || "set") : "" } };
      }
      await event(c, Object.assign({}, eventBase, { outcome: "lost_race" }));
      if (!hasExpect) break;
    }
    return { status: 409, json: { error: "The brand list changed at the same time. Refresh and try again.", conflict: true } };
  }

  /* Staff raise a change request on a creator's slot (source "creator" when the creator asked by email or My Page,
     "staff" when Vively wants another time), or take one of them back. Nothing is sent to anyone: the brand sees the
     request on its page and answers it there. Same pattern as adminSchedule: event first, version-checked update. */
  async function slotChange(campaignId, handle, op, actor) {
    const c = await cols();
    if (!c) return { status: 503, json: { error: "Database not configured on the server yet." } };
    const h = String(handle || "").replace(/^@/, "").trim().toLowerCase();
    if (!h || !isObj(op)) return { status: 400, json: { error: "A creator and a request are required." } };
    const found = await findFor(c, campaignId);
    if (!found) return { status: 404, json: { error: "This campaign has no brand selection." } };
    const sel = await c.selections.findOne({ _id: found.rid });
    if (!sel || sel.state === "open") return { status: 409, json: { error: "Send the confirmed creator list before asking for a change." } };
    const snap = await listFor(c, found, sel);
    const item = snap && snap.items.find((a) => String(a.handle || "").replace(/^@/, "").trim().toLowerCase() === h);
    if (!item || choiceFor(item, sel.choices) !== "accept") return { status: 403, json: { error: "Only brand-accepted creators have a visit time." } };
    const list = changesOf(sel, item.key);
    const at = iso(), by = String(actor || "vively").slice(0, 120);
    let next, detail;
    if (op.type === "raise") {
      if (CHANGE_SOURCES.indexOf(op.source) === -1) return { status: 400, json: { error: "Say who asked: the creator or the team." } };
      const reason = CV.plainText(String(op.reason || ""), REASON_MAX);
      const proposed = op.proposed ? String(op.proposed) : "";
      if (!reason && !proposed) return { status: 400, json: { error: "Give a reason or a proposed time." } };
      if (proposed && !validSlot(proposed)) return { status: 400, json: { error: "The proposed time is not valid." } };
      if (proposed && !slotInWindow(proposed)) return { status: 400, json: { error: "The proposed time must be at least one day ahead and within a year." } };
      if (!isObj(sel.schedule) || !validSlot(sel.schedule[item.key])) return { status: 409, json: { error: "This creator has no visit time yet. Set one first." } };
      if (slotPassed(sel.schedule[item.key])) return { status: 409, json: { error: "This visit time has already passed." } };
      if (openChangeOf(sel, item.key)) return { status: 409, json: { error: "A change request is already open for this creator." } };
      const entry = { id: crypto.randomBytes(8).toString("hex"), status: "requested", source: op.source, reason, proposed, from: sel.schedule[item.key], raisedAt: at, raisedBy: by };
      next = list.concat([entry]).slice(-MAX_CHANGE_HISTORY);
      detail = { changeId: entry.id, source: op.source, proposed };
    } else if (op.type === "withdraw") {
      const open = list.find((x) => x && x.id === op.id && x.status === "requested");
      if (!open) return { status: 409, json: { error: "That request is not open any more." } };
      next = list.map((x) => (x.id === op.id ? Object.assign({}, x, { status: "withdrawn", withdrawnAt: at, withdrawnBy: by }) : x));
      detail = { changeId: op.id };
    } else return { status: 400, json: { error: "That request was not understood." } };
    const eventBase = { linkId: found.link._id, campaignId, by, action: "slot_change_" + op.type, key: item.key };
    if (!await event(c, Object.assign({}, eventBase, detail, { outcome: "attempt" }))) return { status: 502, json: { error: "The change could not be recorded, so nothing was saved. Try again." } };
    const slotChanges = Object.assign({}, isObj(sel.slotChanges) ? sel.slotChanges : {}, { [item.key]: next });
    const changed = await c.selections.updateOne({ _id: found.rid, version: sel.version }, { $set: { slotChanges, updatedAt: at }, $inc: { version: 1 } });
    if (!changed || changed.matchedCount !== 1) return { status: 409, json: { error: "The brand list changed at the same time. Refresh and try again." } };
    await event(c, Object.assign({}, eventBase, detail, { outcome: "saved" }));
    return { status: 200, json: { ok: true, version: sel.version + 1, change: staffChange(next[next.length - 1]) } };
  }

  /* Where one application sits: its campaign's list, selection and opaque key, but only while the list is sent and the brand
     accepted the creator. One indexed lookup on the entry id (not a scan of every list). */
  async function locate(c, applicationId) {
    if (!APP_ID_RE.test(String(applicationId))) return null;
    for (const doc of await c.shortlist.find({ "entries.id": applicationId }).toArray()) {
      if (!Array.isArray(doc.entries) || !doc.entries.some((e) => e.id === applicationId)) continue;
      const found = await findFor(c, doc._id);
      const sel = found && await c.selections.findOne({ _id: found.rid });
      if (!sel || sel.state === "open") continue;
      const salt = sel.keySalt || found.link.keySalt;
      if (!salt) continue;
      const key = applicantKey(salt, applicationId);
      if (choiceFor({ key }, sel.choices) !== "accept") continue;
      return { doc, found, sel, key };
    }
    return null;
  }

  /* The visit time to put in the APPROVAL email of one application, or null (the email then has no own time).
     Only a time the brand or the team set for this creator. { slot, by: "brand" | "staff" }. Reads only. */
  async function visitFor(applicationId) {
    const c = await cols();
    const at = c && await locate(c, applicationId);
    if (!at) return null;
    const slot = isObj(at.sel.schedule) ? at.sel.schedule[at.key] : "";
    if (!validSlot(slot)) return null;
    let by = metaOf(at.sel, at.key) ? metaOf(at.sel, at.key).by : "";
    if (!by) {
      /* a time saved before who-set-it was recorded: the newest event for this creator says */
      try {
        const rows = (await c.events.find({ campaignId: at.doc._id, key: at.key }).toArray()).filter((x) => x.action === "schedule" || x.action === "admin_schedule").sort((x, y) => String(y.at).localeCompare(String(x.at)));
        by = rows[0] && rows[0].action === "admin_schedule" ? "staff" : "brand";
      } catch (e) { by = "brand"; }
    }
    return { slot, by };
  }

  /* Which campaign and which Instagram handle an application belongs to, but only while the brand has accepted that creator
     (the list is sent and the choice is accept). Used to look up the creator's personal booking invite for the approval email.
     { campaignId, handle } or null. Reads only; nothing here is shown to a browser. */
  async function inviteTarget(applicationId) {
    const c = await cols();
    const at = c && await locate(c, applicationId);
    if (!at) return null;
    const entry = at.doc.entries.find((e) => e.id === applicationId);
    const handle = entry && entry.item && typeof entry.item.handle === "string" ? entry.item.handle : "";
    return handle ? { campaignId: at.doc._id, handle } : null;
  }

  /* An answered change request (accepted, or the brand chose another time) that has not yet been put on the creator's
     website application. { slot, from, changeId } or null. The website compares "from" with what the creator holds. */
  async function syncFor(applicationId) {
    const c = await cols();
    const at = c && await locate(c, applicationId);
    if (!at) return null;
    const list = changesOf(at.sel, at.key);
    const last = list[list.length - 1];
    const slot = isObj(at.sel.schedule) ? at.sel.schedule[at.key] : "";
    if (!last || (last.status !== "accepted" && last.status !== "countered") || last.syncedAt || !validSlot(slot) || !validSlot(last.from)) return null;
    /* a time the team set or changed after that answer, or one the brand has asked to change, is not agreed yet: never push it to the creator */
    const st = (metaOf(at.sel, at.key, now()) || {}).state;
    if (st === "awaiting_brand" || st === "brand_requested") return null;
    return { slot, from: last.from, changeId: last.id };
  }

  /* the website took the time: remember it on the request (who, when) */
  async function markSynced(applicationId, changeId, actor) {
    const c = await cols();
    const at = c && await locate(c, applicationId);
    if (!at || !CHANGE_ID_RE.test(String(changeId))) return false;
    const list = changesOf(at.sel, at.key);
    if (!list.some((x) => x.id === changeId)) return false;
    const stamp = iso();
    const next = list.map((x) => (x.id === changeId ? Object.assign({}, x, { syncedAt: stamp, syncedBy: String(actor || "").slice(0, 120) }) : x));
    const r = await c.selections.updateOne({ _id: at.found.rid, version: at.sel.version }, { $set: { slotChanges: Object.assign({}, at.sel.slotChanges, { [at.key]: next }), updatedAt: stamp }, $inc: { version: 1 } });
    if (!r || r.matchedCount !== 1) return false;
    await event(c, { linkId: at.found.link._id, campaignId: at.doc._id, by: String(actor || "").slice(0, 120), action: "slot_change_synced", key: at.key, changeId, outcome: "saved" });
    return true;
  }

  /* keys and the brand's choice for the team's applicants table.
     Returns { keyOf(applicationId), choiceOf(key) } */
  async function keyring(campaignId) {
    const c = await cols();
    const found = c && await findFor(c, campaignId);
    if (!c || !found) return { keyOf: () => "", choiceOf: () => "none", slotOf: () => null, hasLink: false };
    const sel = await c.selections.findOne({ _id: found.rid });
    const salt = (sel && sel.keySalt) || await ensureSalt(c, found.link);
    const choices = sel && isObj(sel.choices) ? sel.choices : {};
    /* the slot a creator holds: active only while the list is sent and the brand accepted them.
       Otherwise a stored time is still reported as HELD (staff view only) with the reason, so the
       Team page can show it greyed instead of nothing. Nothing about this reaches creators or brands. */
    const live = !!sel && sel.state !== "open";
    const slotOf = (k) => {
      const stored = sel && isObj(sel.schedule) && validSlot(sel.schedule[k]) ? sel.schedule[k] : "";
      if (!live || choices[k] !== "accept") {
        if (!stored) return null;
        const hm = metaOf(sel, k);
        return { slot: "", held: stored, heldState: !live ? "reopened" : "not_accepted", by: hm ? hm.by : "", at: hm ? hm.at : null, changes: [] };
      }
      const slot = stored;
      const changes = changesOf(sel, k).map(staffChange);
      if (!slot && !changes.length) return null;
      const meta = slot ? metaOf(sel, k, now()) : null;
      return Object.assign({ slot, by: meta ? meta.by : "", at: meta ? meta.at : null, changes }, answerOf(meta));
    };
    return { hasLink: !!salt, keyOf: (id) => (salt ? applicantKey(salt, id) : ""), choiceOf: (k) => (CHOICES.indexOf(choices[k]) !== -1 ? choices[k] : "none"), slotOf };
  }

  /* the brand's picks among one website campaign's sent applicants, for the team's review
     screen. Reads only: it never creates a salt or a selection. */
  async function picks(wid) {
    const c = await cols();
    if (!c) return null;
    const out = { hasList: false, sent: false, picks: {} };
    for (const doc of await c.shortlist.find({ wid }).toArray()) {
      const found = await findFor(c, doc._id);
      if (!found) continue;
      const sel = await c.selections.findOne({ _id: found.rid });
      const salt = (sel && sel.keySalt) || found.link.keySalt;
      if (!salt) continue;
      out.hasList = true;
      if (sel && sel.state !== "open") out.sent = true;
      const choices = sel && isObj(sel.choices) ? sel.choices : {};
      visible(doc).forEach((e) => {
        const choice = choices[applicantKey(salt, e.id)];
        if (choice === "accept" || choice === "optional") out.picks[e.id] = choice;
      });
    }
    return out;
  }

  /* ---------------- the sent list ---------------- */
  const SENT_LOCKED = { status: 409, json: { ok: false, code: "brand_sent", error: "The brand has already sent its selection. Press Reopen for brand first, then change the list." } };
  const NO_DB = { status: 503, json: { error: "Database not configured on the server yet." } };

  /* changes one campaign's sent list; `change` returns the new entries. Retried when two staff
     write at the same moment. */
  async function mutate(c, campaignId, wid, change) {
    for (let i = 0; i < 5; i++) {
      const doc = await c.shortlist.findOne({ _id: campaignId });
      const entries = change(doc && (!wid || doc.wid === wid) ? doc.entries.slice() : []);
      const set = { entries, updatedAt: iso() };
      if (wid) set.wid = wid;
      if (doc) {
        const r = await c.shortlist.updateOne({ _id: campaignId, rev: doc.rev }, { $set: set, $inc: { rev: 1 } });
        if (r && r.matchedCount === 1) return entries;
      } else {
        try { await c.shortlist.insertOne(Object.assign({ _id: campaignId, rev: 1 }, set)); return entries; }
        catch (err) { if (!(err && err.code === 11000)) throw err; }
      }
    }
    throw new Error("sent list busy");
  }

  /* Runs a list change so that a brand send cannot slip in between: the version moves before and
     after, and writes are refused while it runs. With `needOpen`, returns null (nothing done) when
     the brand's list is not open. */
  async function withListLock(c, found, needOpen, run) {
    if (!found) return run();
    await loadSelection(c, found);
    const claim = await c.selections.updateOne({ _id: found.rid, state: "open" }, { $set: { listBusyAt: iso() }, $inc: { version: 1 } });
    if (!claim || claim.matchedCount !== 1) return needOpen ? null : run();
    try { return await run(); }
    finally { await c.selections.updateOne({ _id: found.rid }, { $set: { listBusyAt: null }, $inc: { version: 1 } }); }
  }

  /* keeps the brand-safe fields of every applicant just read, then brings the sent list up to
     date: rejected and withdrawn drop off, approved are marked. `items` come from the relay. */
  async function sync(campaignId, wid, items, truncated) {
    const c = await cols();
    if (!c) return NO_DB;
    const rows = (Array.isArray(items) ? items : []).filter((r) => r && APP_ID_RE.test(r.id));
    const pool = rows.slice(0, MAX_APPLICANTS).map((r) => ({ id: r.id, eligible: brandEligible(r), item: brandItem(r) }));
    await c.pool.updateOne({ _id: campaignId }, { $set: { wid, at: iso(), items: pool } }, { upsert: true });
    const byId = new Map(pool.map((p) => [p.id, p]));
    const apply = (entries) => entries.map((e) => {
      const p = byId.get(e.id);
      if (!p) return truncated || e.hidden ? e : Object.assign({}, e, { hidden: true });
      return Object.assign({}, e, { hidden: !p.eligible, item: p.item });
    });
    const doc = await c.shortlist.findOne({ _id: campaignId });
    let entries = doc && doc.wid === wid ? doc.entries : [];
    if (doc && (doc.wid !== wid || JSON.stringify(apply(doc.entries)) !== JSON.stringify(doc.entries))) {
      entries = await withListLock(c, await findFor(c, campaignId), false, () => mutate(c, campaignId, wid, apply));
    }
    return { status: 200, json: { ok: true, count: entries.filter((e) => !e.hidden).length, builtAt: iso() } };
  }

  /* the "check statuses" button: the same sync, for a campaign that has a working brand link */
  async function refreshCheck(campaignId) {
    const c = await cols();
    if (!c) return NO_DB;
    const found = await findFor(c, campaignId);
    if (!found) return { status: 409, json: { error: "This campaign has no brand link yet. Create one or add it to a link first." } };
    if (CV.linkStatus(found.link, now()) !== "active") return { status: 409, json: { error: "The brand link is turned off or has expired. Regenerate it first." } };
    return null;
  }

  /* STAFF "Send to brand" / "Remove". Dashboard only: no website write, no email. */
  async function setSent(campaignId, wid, ids, on, actor) {
    const c = await cols();
    if (!c) return NO_DB;
    const pool = await c.pool.findOne({ _id: campaignId });
    if (!pool || pool.wid !== wid) return { status: 409, json: { ok: false, code: "not_loaded", error: "Load applicants first." } };
    const byId = new Map(pool.items.map((p) => [p.id, p]));
    const wanted = [...new Set(ids)].filter((id) => !on || (byId.has(id) && byId.get(id).eligible));
    if (!wanted.length) return { status: 400, json: { ok: false, error: "None of those applicants can be sent. Rejected, withdrawn and test applications stay off the brand list." } };
    const found = await findFor(c, campaignId);
    const sel = found && await c.selections.findOne({ _id: found.rid });
    if (sel && sel.state !== "open") return SENT_LOCKED;
    const base = { linkId: found ? found.link._id : null, campaignId, by: String(actor || "").slice(0, 120), action: on ? "send_to_brand" : "remove_from_brand", applicationIds: wanted };
    if (!await event(c, Object.assign({}, base, { outcome: "attempt" }))) return { status: 502, json: { error: "The change could not be recorded, so nothing was saved. Try again." } };
    const entries = await withListLock(c, found, true, () => mutate(c, campaignId, wid, (list) => {
      const rest = list.filter((e) => wanted.indexOf(e.id) === -1);
      if (!on) return rest;
      const had = new Map(list.map((e) => [e.id, e]));
      /* an entry already there keeps its place */
      const kept = list.map((e) => (wanted.indexOf(e.id) === -1 ? e : Object.assign({}, e, { hidden: false, item: byId.get(e.id).item })));
      return kept.concat(wanted.filter((id) => !had.has(id)).map((id) => ({ id, hidden: false, item: byId.get(id).item }))).slice(0, MAX_APPLICANTS);
    }));
    if (!entries) { await event(c, Object.assign({}, base, { outcome: "refused" })); return SENT_LOCKED; }
    const sentIds = entries.filter((e) => !e.hidden).map((e) => e.id);
    return { status: 200, json: { ok: true, changed: wanted.length, skipped: new Set(ids).size - wanted.length, sentIds } };
  }

  async function sentIds(campaignId) {
    const c = await cols();
    return new Set(c ? visible(await c.shortlist.findOne({ _id: campaignId })).map((e) => e.id) : []);
  }

  /* Booked visits for the Visit schedule: handle, date and time, nothing else. The brand gets only
     creators on its sent list; the team (give `wid`) gets every applicant last read for that
     website campaign. As fresh as the last time staff loaded the applicants. */
  async function bookedVisits(campaignId, wid) {
    const c = await cols();
    if (!c) return [];
    let items;
    if (wid) {
      const pool = await c.pool.findOne({ _id: campaignId });
      items = pool && pool.wid === wid ? labelled(pool.items.filter((p) => p.eligible).map((p) => p.item)) : [];
    } else items = labelled(visible(await c.shortlist.findOne({ _id: campaignId })).map((e) => e.item));
    return items.filter((a) => a.vivelyConfirmed && day(a.visitDate))
      .map((a) => ({ handle: a.handle, igUrl: a.igUrl || "", visitDate: a.visitDate, visitTime: hhmm(a.visitTime) }));
  }

  /* The creators Vively has confirmed on THIS brand's sent list, as roster rows for the brand page (Overview, Creators, Profiles).
     A creator who applied on the website has no record in the dashboard workspace, so the workspace rows are empty for them while the
     brand's choose list already shows them as "Confirmed by Vively". Only fields the brand already holds on its choose list:
     handle, Instagram link, followers, platforms, content types and the booked visit. No name, nationality, gender or age. */
  async function confirmedRows(campaignId) {
    const c = await cols();
    if (!c) return [];
    const items = labelled(visible(await c.shortlist.findOne({ _id: campaignId })).map((e) => e.item));
    return items.filter((a) => a.vivelyConfirmed).slice(0, 500).map((a) => ({
      handle: a.handle, igUrl: a.igUrl || "", followers: a.followers > 0 ? a.followers : 0,
      visitDate: day(a.visitDate), visitTime: hhmm(a.visitTime), nationality: natText(a.nationality), tiktok: a.tiktok, tiktokFollowers: a.tiktokFollowers, youtubeUrl: a.youtubeUrl || "",
      otherSns: Array.isArray(a.otherSns) ? a.otherSns.slice(0, 8) : [], contentTypes: Array.isArray(a.contentTypes) ? a.contentTypes.slice(0, 8) : []
    }));
  }

  /* an approve / reject made from this dashboard reaches the brand list at once */
  async function onDecision(applicationId, status) {
    const c = await cols();
    if (!c || !APP_ID_RE.test(String(applicationId))) return;
    const eligible = status !== "rejected" && status !== "withdrawn";
    const confirmed = CONFIRMED_STATUSES.indexOf(status) !== -1;
    /* the website removes a booked visit when an approval is taken back */
    const decided = (item) => {
      const next = Object.assign({}, item, { vivelyConfirmed: confirmed });
      if (!confirmed) { delete next.visitDate; delete next.visitTime; }
      return next;
    };
    const apply = (list) => list.map((e) => (e.id === applicationId
      ? Object.assign({}, e, { hidden: !eligible, item: decided(e.item) }) : e));
    for (const pool of await c.pool.find({}).toArray()) {
      if (!pool.items.some((p) => p.id === applicationId)) continue;
      await c.pool.updateOne({ _id: pool._id }, { $set: { items: pool.items.map((p) => (p.id === applicationId
        ? { id: p.id, eligible, item: decided(p.item) } : p)) } });
    }
    for (const doc of await c.shortlist.find({}).toArray()) {
      if (!doc.entries.some((e) => e.id === applicationId)) continue;
      await withListLock(c, await findFor(c, doc._id), false, () => mutate(c, doc._id, doc.wid, apply));
    }
  }

  /* the campaign was pointed at another website campaign: the old applicants must not stay listed.
     Returns false (and changes nothing) when the brand has already sent that list. */
  async function clearList(campaignId, dryRun) {
    const c = await cols();
    if (!c) return true;
    const doc = await c.shortlist.findOne({ _id: campaignId });
    if (!doc || !doc.entries.length) return true;
    const found = await findFor(c, campaignId);
    const sel = found && await c.selections.findOne({ _id: found.rid });
    if (sel && sel.state !== "open") return false;
    if (dryRun) return true;
    return !!await withListLock(c, found, true, () => mutate(c, campaignId, null, () => []));
  }

  /* staff: let the brand change a sent list again */
  async function reopen(campaignId, actor) {
    const c = await cols();
    if (!c) return { status: 503, json: { error: "Database not configured on the server yet." } };
    const found = await findFor(c, campaignId);
    if (!found) return { status: 404, json: { error: "This campaign has no brand link." } };
    const { link, rid } = found;
    const sel = await c.selections.findOne({ _id: rid });
    if (!sel || sel.state === "open") return { status: 409, json: { error: "The brand's list is already open." } };
    const base = { linkId: link._id, campaignId, by: String(actor || "").slice(0, 120), action: "reopen", fromVersion: sel.version, fromState: sel.state };
    if (!await event(c, Object.assign({}, base, { outcome: "attempt" }))) return { status: 502, json: { error: "The change could not be recorded, so nothing was saved. Try again." } };
    const r = await c.selections.updateOne({ _id: rid, version: sel.version }, { $set: { state: "open", reopenedAt: iso(), reopenedBy: base.by, lastSentAt: sel.sentAt || null, sentAt: null, changeRequestedAt: null, updatedAt: iso() }, $inc: { version: 1 } });
    if (!r || r.matchedCount !== 1) { await event(c, Object.assign({}, base, { outcome: "refused" })); return { status: 409, json: { error: "The brand changed the list at the same moment. Reload and try again." } }; }
    return { status: 200, json: { ok: true, version: sel.version + 1, state: "open" } };
  }

  /* a campaign moved onto another link: its brand list and choices are stored under a new id.
     The source is left in place (the caller removes it once the move has landed). */
  async function moveData(fromRid, toRid, to) {
    const c = await cols();
    if (!c) throw new Error("no database");
    /* a brand write already under way now holds an old version and is refused */
    await c.selections.updateOne({ _id: fromRid }, { $inc: { version: 1 } });
    const sel = await c.selections.findOne({ _id: fromRid });
    await c.selections.deleteOne({ _id: toRid });
    if (sel) {
      const next = Object.assign({}, sel, { _id: toRid, linkId: to.linkId, listBusyAt: null });
      if (!next.keySalt && to.keySalt) next.keySalt = to.keySalt;
      await c.selections.insertOne(next);
    }
    const old = await c.applicants.findOne({ _id: fromRid });
    await c.applicants.deleteOne({ _id: toRid });
    if (old) await c.applicants.insertOne(Object.assign({}, old, { _id: toRid }));
  }

  /* a link was revoked or dropped, or a campaign taken off it: that campaign's brand list goes too
     (`rid` is the id it was stored under; choices and events stay) */
  async function onLinkGone(rid) {
    const c = await cols();
    if (c) await c.applicants.deleteOne({ _id: rid });
  }

  return { mountBrand, picks, bookedVisits, confirmedRows, cardSelections, visitsOverview, visitsScan, summary, isAcceptedHandle, adminSchedule, slotChange, visitFor, inviteTarget, syncFor, markSynced, keyring, sync, refreshCheck, setSent, sentIds, onDecision, clearList, reopen, onLinkGone, moveData, parse: { parseChange, parseVersionOnly } };
}

module.exports = {
  createCampaignSelect, applicantKey, buildBrandApplicants, brandSelection, countChoices, parseChange, parseVersionOnly, brandEligible,
  CHANGE_STATUSES, validSlot, CHOICES, STATES, OPEN_STATUSES, CONFIRMED_STATUSES, KEY_RE, MAX_CHANGES, MAX_APPLICANTS, overPickOf,
  BRAND_APPLICANT_FIELDS, BRAND_NATIONALITY_FIELDS, BRAND_SELECTION_FIELDS, BRAND_COUNT_FIELDS
};
