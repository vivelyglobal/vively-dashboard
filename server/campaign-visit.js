"use strict";
/* ===================================================================
   Brand visit information ("방문 정보"): the proposal, its states, and the team's review.

   The brand writes a PROPOSAL on its own link (no login). Nothing here writes to the website: after
   the team confirms, the team page can generate slot lines and the team copies them into
   "Edit website listing" itself (which keeps the normal revision and approval).

   One document per brand link campaign, in `campaign_visit_details` (_id = the same id the brand's
   selection uses). The draft the brand is still typing lives ONLY in its browser; the server first
   sees the proposal when the brand presses send.

   State machine (server-enforced; the page mirrors it):

       open --send--> sent --confirm (team)--> confirmed
                       |  \                       |
                       |   +--request-change(brand)--> change_requested <--+
                       |                              |
       returned <--return(team, note)-----------------+  (from sent or change_requested)
          |
          +--send--> sent

     - brand send needs "open" or "returned"; anything else is 423
     - brand request-change needs "sent", "confirmed" or "staff_changed" (a repeat while change_requested is a harmless 200)
     - team EDIT (new) needs "sent", "change_requested", "confirmed" or "staff_changed": it replaces the proposal with the
       team's values (same validator as the brand's) and moves to "staff_changed" = "changed by Vively, waiting for the brand".
       The brand answers with accept (new, staff_changed only: becomes confirmed) or request-change. Brand send stays locked (423)
       while staff_changed. Nothing the team edits is live until the brand accepts (or the team confirms a later proposal).
     - "no offline visit needed" (new) is a flag on the document, NOT part of the proposal: visitNeeded (absent = true). The brand
       sets it in any state; it needs no confirm cycle; it only changes what the team sees and stops the booking rule being derived.
     - team confirm needs "sent"; team return needs "sent" or "change_requested"
     - every write names the version the page last saw; the version and state check are ONE atomic update
     - the event row is written BEFORE each change; a failed write stops the change. Event rows hold
       no note, message or proposal text: only who, what, versions, the state and a size.

   Brand writes reach one campaign only (the link token decides which); bodies are allow-listed and
   capped at 8 KB by their own parser in server.js; writes are rate limited per address and per link.
   =================================================================== */

const crypto = require("crypto");
const CV = require("./client-views.js");
const V = require("./visit-hours.js");
const S = require("./visit-slots.js");
const BR = require("./visit-booking-rule.js");

const STATES = ["open", "sent", "change_requested", "returned", "confirmed", "staff_changed"];
const BRAND_FIELDS = ["ok", "version", "state", "proposal", "staffNote", "changeMessage", "sentAt", "changeRequestedAt", "confirmedAt", "visitNeeded", "staffChangedAt"];
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
/* The request address is kept only as an HMAC under a key derived (HKDF) from the existing link key
   (the same two-step key that signs brand links: nothing new to set, nothing printed). Without that key
   no address data is stored at all (ipHash null) and one line is logged. The raw address never leaves the request. */
const RETENTION_DAYS = 90;
function ipKeyFrom(linkKey) {
  return Buffer.isBuffer(linkKey) && linkKey.length === 32 ? Buffer.from(crypto.hkdfSync("sha256", linkKey, Buffer.alloc(0), "vively/visit-events-ip/v1", 32)) : null;
}
/* The body parser the brand routes use (8 KB). server.js mounts exactly this, before the 10 MB one. */
function bodyParser(express) {
  const p = express.json({ limit: V.BODY_LIMIT });
  return (req, res, next) => p(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.type === "entity.too.large" || err.status === 413;
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? "That request is too large." : "That request could not be read." });
  });
}
/* a short fingerprint of a proposal for the audit row (never the text itself) */
const hashOf = (p) => crypto.createHash("sha256").update(JSON.stringify(p === undefined ? null : p)).digest("hex").slice(0, 16);
/* The one reader for the sheet-sync soft warning: the confirmed proposal first, else one the brand sent or asked to change.
   Documents where the brand said no offline visit is needed (visitNeeded === false) are skipped, and so are unaccepted team
   edits (staff_changed): only what the brand itself stands behind is read. Open and returned documents carry no proposal. */
function pickVisitDetails(docs) {
  const list = Array.isArray(docs) ? docs.filter((d) => d && d.proposal && d.visitNeeded !== false) : [];
  return list.find((d) => d.state === "confirmed") || list.find((d) => d.state === "sent" || d.state === "change_requested") || null;
}
const pick = (o, keys) => { const r = {}; keys.forEach((k) => { if (o[k] !== undefined) r[k] = o[k]; }); return r; };
const ver = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;

function parseSend(body) {
  if (!isObj(body) || Object.keys(body).some((k) => k !== "version" && k !== "proposal") || !ver(body.version) || !isObj(body.proposal)) return { ok: false };
  return { ok: true, version: body.version, proposal: body.proposal };
}
function parseChange(body) {
  if (!isObj(body) || Object.keys(body).some((k) => k !== "version" && k !== "message") || !ver(body.version) || typeof body.message !== "string") return { ok: false };
  if (body.message.length > 600) return { ok: false };
  const message = V.clean(body.message, 200, true);
  return message ? { ok: true, version: body.version, message } : { ok: false, empty: true };
}
function parseFlag(body) {
  if (!isObj(body) || Object.keys(body).some((k) => k !== "version" && k !== "noVisit") || !ver(body.version) || typeof body.noVisit !== "boolean") return { ok: false };
  return { ok: true, version: body.version, noVisit: body.noVisit };
}
function parseVersionNote(body, needNote) {
  if (!isObj(body) || Object.keys(body).some((k) => k !== "version" && k !== "note") || !ver(body.version)) return { ok: false };
  if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 600)) return { ok: false };
  const note = V.clean(body.note || "", 200, true);
  if (needNote && !note) return { ok: false, empty: true };
  return { ok: true, version: body.version, note };
}

/* what the brand page receives (fixed list of fields) */
function brandView(doc) {
  const state = doc && STATES.indexOf(doc.state) !== -1 ? doc.state : "open";
  const showProposal = doc && doc.proposal && state !== "open";
  return pick({
    ok: true,
    version: doc && Number.isInteger(doc.version) ? doc.version : 0,
    state,
    /* absent on every document written before this field: a visit is needed */
    visitNeeded: !(doc && doc.visitNeeded === false),
    staffChangedAt: state === "staff_changed" ? doc.staffChangedAt || null : null,
    proposal: showProposal ? doc.proposal : null,
    staffNote: state === "returned" ? doc.staffNote || "" : null,
    changeMessage: state === "change_requested" ? doc.changeMessage || "" : null,
    sentAt: showProposal ? doc.sentAt || null : null,
    changeRequestedAt: state === "change_requested" ? doc.changeRequestedAt || null : null,
    confirmedAt: state === "confirmed" ? doc.confirmedAt || null : null
  }, BRAND_FIELDS);
}

function createCampaignVisit(deps) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const iso = () => new Date(now()).toISOString();
  const NOT_FOUND = { error: "This link is not valid, or has been turned off." };

  let indexed = false, warnedKey = false;
  async function cols() {
    const base = await deps.clientViews.collections();
    if (!base) return null;
    const client = await deps.getMongoClient();
    const d = client.db(deps.MONGODB_DB);
    const events = d.collection("visit_events");
    if (!indexed) {
      indexed = true;
      /* retention: every event row carries expireAt (90 days); this TTL index lets MongoDB delete it then.
         Same pattern as the other TTL indexes in server.js. Created once per start; a failure is logged and retried. */
      try { await events.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }); }
      catch (e) { indexed = false; log.error("visit_events TTL index not ensured:", e && e.message); }
    }
    return { links: base.links, details: d.collection("campaign_visit_details"), events };
  }
  async function event(c, row) {
    try { await c.events.insertOne(Object.assign({ at: iso(), expireAt: new Date(now() + RETENTION_DAYS * 86400e3) }, row)); return true; }
    catch (err) { log.error("visit event write failed:", err && err.message); return false; }
  }
  async function load(c, rid, link, member) {
    let doc = await c.details.findOne({ _id: rid });
    if (!doc) {
      try { await c.details.insertOne({ _id: rid, linkId: link._id, campaignId: member.campaignId, version: 0, state: "open", proposal: null, createdAt: iso() }); }
      catch (err) { if (!(err && err.code === 11000)) throw err; }
      doc = await c.details.findOne({ _id: rid });
    }
    return doc;
  }
  /* one atomic step: the version and the state must still be what the caller read */
  async function step(c, doc, set) {
    const r = await c.details.updateOne({ _id: doc._id, version: doc.version, state: doc.state }, { $set: Object.assign({ updatedAt: iso() }, set), $inc: { version: 1 } });
    return !!r && r.matchedCount === 1;
  }

  /* ---------------- brand side ---------------- */
  const writeIp = deps.rateLimiter({ windowMs: 60000, max: 20 });
  const writeTok = deps.rateLimiter({ windowMs: 60000, max: 10 });
  const readIp = deps.rateLimiter({ windowMs: 60000, max: 60 });
  const readTok = deps.rateLimiter({ windowMs: 60000, max: 30 });
  function limited(req, res, write) {
    const tok = String(req.params.token || "");
    const okIp = (write ? writeIp : readIp)("v|" + deps.clientIp(req));
    const okTok = !CV.TOKEN_RE.test(tok) || (write ? writeTok : readTok)("v|" + CV.sha256Hex(tok).slice(0, 24));
    if (okIp && okTok) return false;
    res.set("Retry-After", "60");
    res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
    return true;
  }
  const ipKey = () => { try { return ipKeyFrom(deps.linkKey ? deps.linkKey() : null); } catch (e) { return null; } };
  const ipHash = (req) => {
    const k = ipKey();
    if (!k) { if (!warnedKey) { warnedKey = true; log.error("visit events: no link key, so no address hash is stored"); } return null; }
    return crypto.createHmac("sha256", k).update(String(deps.clientIp(req))).digest("hex").slice(0, 16);
  };

  async function brandContext(req, res) {
    if (!deps.MONGODB_URI) { res.status(503).json({ error: "Not configured." }); return null; }
    const c = await cols();
    const link = c && await deps.clientViews.resolveLink(c, req.params.token);
    if (!link) { res.status(404).json(NOT_FOUND); return null; }
    const member = CV.pickMember(link, req.query.tab);
    if (!member) { res.status(404).json(NOT_FOUND); return null; }
    if (!member.open) { res.status(423).json({ locked: true, error: "This page is locked. Contact Vively for more details." }); return null; }
    const rid = CV.viewIdOf(link, member);
    return { c, link, member, rid, doc: await load(c, rid, link, member) };
  }

  /* send / request-change share this: state check, version check, event first, atomic step */
  async function brandWrite(req, res, action, parsed, allowed, build) {
    const ctx = await brandContext(req, res);
    if (!ctx) return;
    const { c, link, member, doc } = ctx;
    if (action === "request_change" && doc.state === "change_requested") return res.json({ ok: true, already: true, version: doc.version, state: doc.state });
    if (allowed.indexOf(doc.state) === -1) {
      const is409 = action === "request_change" || action === "accept";
      return res.status(is409 ? 409 : 423).json({ error: action === "accept" ? "Nothing is waiting for your answer." : action === "request_change" ? "Nothing has been sent yet." : "This is locked. Ask Vively if you need to change it.", state: doc.state, version: doc.version });
    }
    if (parsed.version !== doc.version) return res.status(409).json({ error: "This changed in another window. Reload the page.", version: doc.version, state: doc.state });
    const built = build(doc);
    if (built.error) return res.status(400).json(built.error);
    const base = { linkId: link._id, campaignId: member.campaignId, by: "brand", action, fromVersion: doc.version, fromState: doc.state, ipHash: ipHash(req), size: built.size || 0 };
    if (!await event(c, Object.assign({ outcome: "attempt" }, base))) return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
    if (!await step(c, doc, built.set)) {
      const again = await c.details.findOne({ _id: doc._id });
      await event(c, Object.assign({ outcome: "refused" }, base, { nowState: again && again.state }));
      return res.status(again && again.state !== doc.state ? 423 : 409).json({ error: "This changed in another window. Reload the page.", version: again ? again.version : doc.version, state: again ? again.state : doc.state });
    }
    return res.json({ ok: true, version: doc.version + 1, state: built.set.state });
  }

  /* Is the 방문 정보 tab offered for this campaign? The server decides (deps.eligible); a failure means "not offered". */
  const eligibleFor = async (campaignId) => {
    if (!deps.eligible) return true;
    try { return (await deps.eligible(campaignId)) === true; } catch (e) { log.error("visit eligibility not read:", e && e.message); return false; }
  };

  function mountBrand(app) {
    const json = (fn, write) => async (req, res) => {
      if (limited(req, res, write)) return;
      try { return await fn(req, res); }
      catch (err) { log.error("visit route failed:", err && err.message); return res.status(502).json({ error: "Could not reach the database." }); }
    };
    const needJson = (req, res) => {
      if (req.is("application/json")) return true;
      res.status(415).json({ error: "That request was not understood." });
      return false;
    };
    app.get("/api/client/:token/visit-hours", json(async (req, res) => {
      const ctx = await brandContext(req, res);
      if (!ctx) return;
      return res.json(Object.assign(brandView(ctx.doc), { eligible: await eligibleFor(ctx.member.campaignId) }));
    }, false));
    app.post("/api/client/:token/visit-hours/send", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseSend(req.body);
      if (!p.ok) return res.status(400).json({ error: "That request was not understood." });
      const v = V.validate(p.proposal, now());
      if (!v.ok) return res.status(400).json({ error: "Some values are not valid.", errors: v.errors.map((e) => ({ path: String(e.path).slice(0, 80) })) });
      return brandWrite(req, res, "send", p, ["open", "returned"], () => ({
        size: JSON.stringify(v.value).length,
        set: { state: "sent", proposal: v.value, sentAt: iso(), staffNote: null, changeMessage: null, changeRequestedAt: null, confirmedAt: null }
      }));
    }, true));
    app.post("/api/client/:token/visit-hours/request-change", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseChange(req.body);
      if (!p.ok) return res.status(400).json({ error: p.empty ? "Write what you want to change." : "That request was not understood." });
      return brandWrite(req, res, "request_change", p, ["sent", "confirmed", "staff_changed"], () => ({ set: { state: "change_requested", changeMessage: p.message, changeRequestedAt: iso() } }));
    }, true));
    /* the brand accepts what Vively changed: the proposal (already the team's values) becomes confirmed */
    app.post("/api/client/:token/visit-hours/accept", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseVersionNote(req.body, false);
      if (!p.ok || p.note) return res.status(400).json({ error: "That request was not understood." });
      return brandWrite(req, res, "accept", p, ["staff_changed"], () => ({ set: { state: "confirmed", confirmedAt: iso(), confirmedBy: "brand (accepted the change)", approvedDay: V.kstDay(now()), changeMessage: null, changeRequestedAt: null, previousProposal: null, previousState: null, previousAt: null } }));
    }, true));
    /* "no offline visit needed" on or off. Own route, own version check, event first, same limits as every brand write. */
    app.post("/api/client/:token/visit-hours/no-visit", json(async (req, res) => {
      if (!needJson(req, res)) return;
      const p = parseFlag(req.body);
      if (!p.ok) return res.status(400).json({ error: "That request was not understood." });
      const ctx = await brandContext(req, res);
      if (!ctx) return;
      const { c, link, member, doc } = ctx;
      if (p.version !== doc.version) return res.status(409).json({ error: "This changed in another window. Reload the page.", version: doc.version, state: doc.state });
      const base = { linkId: link._id, campaignId: member.campaignId, by: "brand", action: p.noVisit ? "no_visit_on" : "no_visit_off", fromVersion: doc.version, fromState: doc.state, ipHash: ipHash(req), size: 0 };
      if (!await event(c, Object.assign({ outcome: "attempt" }, base))) return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
      if (!await step(c, doc, { state: doc.state, visitNeeded: !p.noVisit, visitNeededAt: iso() })) {
        const again = await c.details.findOne({ _id: doc._id });
        await event(c, Object.assign({ outcome: "refused" }, base, { nowState: again && again.state }));
        return res.status(409).json({ error: "This changed in another window. Reload the page.", version: again ? again.version : doc.version, state: again ? again.state : doc.state });
      }
      return res.json({ ok: true, version: doc.version + 1, state: doc.state, visitNeeded: !p.noVisit });
    }, true));
  }

  /* ---------------- team side (behind requireStaff) ---------------- */
  const actorOf = (req) => String((req.session && req.session.email) || "").slice(0, 120);
  const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
  async function findFor(c, campaignId) {
    const all = await c.links.find({}).toArray();
    for (const link of all) {
      const member = CV.membersOf(link).find((m) => m.campaignId === campaignId);
      if (member) return { link, member, rid: CV.viewIdOf(link, member) };
    }
    return null;
  }
  function teamView(doc, active) {
    return Object.assign(brandView(doc), { hasLink: true, linkActive: active, staffNote: doc.staffNote || "", changeMessage: doc.changeMessage || "", changeRequestedAt: doc.changeRequestedAt || null,
      confirmedAt: doc.confirmedAt || null, confirmedBy: doc.confirmedBy || "", approvedDay: doc.approvedDay || "", proposal: doc.proposal || null, sentAt: doc.sentAt || null,
      staffChangedAt: doc.staffChangedAt || null, staffChangedBy: doc.staffChangedBy || "", visitNeededAt: doc.visitNeededAt || null,
      previousProposal: doc.previousProposal || null, previousState: doc.previousState || null, previousAt: doc.previousAt || null });
  }

  function mountTeam(app) {
    const guard = deps.requireStaff;
    const wrap = (fn) => guard(async (req, res) => {
      const id = String(req.params.id || "");
      if (!ID_RE.test(id)) return res.status(404).json({ error: "No such campaign." });
      if (!deps.MONGODB_URI) return res.status(503).json({ error: "Database not configured on the server yet." });
      try {
        const c = await cols();
        const found = c && await findFor(c, id);
        if (!found) return res.json({ ok: true, hasLink: false, eligible: await eligibleFor(id) });
        return await fn(req, res, c, found, id);
      } catch (err) { log.error("visit team route failed:", err && err.message); return res.status(502).json({ error: "Could not reach the database." }); }
    });
    app.use("/api/campaign-dash/:id/visit-hours", (req, res, next) => { res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" }); next(); });

    app.get("/api/campaign-dash/:id/visit-hours", wrap(async (req, res, c, found, id) => {
      const doc = await c.details.findOne({ _id: found.rid });
      const eligible = await eligibleFor(id);
      if (!doc) return res.json({ ok: true, hasLink: true, linkActive: CV.linkStatus(found.link, now()) === "active", state: "open", version: 0, proposal: null, visitNeeded: true, eligible });
      const view = teamView(doc, CV.linkStatus(found.link, now()) === "active"); view.eligible = eligible;
      /* the same holiday warning the preview gives, shown before Confirm */
      if (doc.proposal && (doc.state === "sent" || doc.state === "change_requested" || doc.state === "staff_changed")) {
        try { const g = S.generate(doc.proposal, { from: V.kstDay(now()), now: now() }); view.holidayWarnings = g.warnings.filter((w) => /^UNVERIFIED HOLIDAY/.test(w)); } catch (e) { view.holidayWarnings = []; }
      }
      return res.json(view);
    }));

    /* the slot preview: read only, nothing is written anywhere */
    app.get("/api/campaign-dash/:id/visit-hours/slots", wrap(async (req, res, c, found, id) => {
      const doc = await c.details.findOne({ _id: found.rid });
      if (!doc || !doc.proposal || doc.state === "open" || doc.state === "returned") return res.status(409).json({ error: "There is no proposal to generate slots from." });
      const today = V.kstDay(now());
      let from = typeof req.query.from === "string" ? req.query.from : "";
      if (from && (!V.realDay(from) || from < today || from > V.addDays(today, 60))) return res.status(400).json({ error: "Pick a start day from today up to 60 days ahead." });
      if (!from) from = doc.state === "confirmed" && doc.approvedDay ? (doc.approvedDay > today ? doc.approvedDay : today) : today;
      let keep = [];
      try {
        const wid = deps.widOf ? await deps.widOf(id) : "";
        const booked = deps.bookedVisits && wid ? await deps.bookedVisits(id, wid) : [];
        keep = booked.filter((b) => b.visitDate && b.visitTime).map((b) => b.visitDate + "T" + String(b.visitTime).padStart(5, "0"));
      } catch (err) { log.error("booked visits not read:", err && err.message); }
      const out = S.generate(doc.proposal, { from, now: now(), keep });
      out.from = from;
      return res.json(Object.assign({ ok: true, state: doc.state, proposalConfirmed: doc.state === "confirmed", windowDays: S.WINDOW_DAYS, maxTimed: S.MAX_TIMED }, out));
    }));

    async function teamWrite(req, res, c, found, action, allowed, parsed, build, extraOf) {
      const doc = await c.details.findOne({ _id: found.rid });
      if (!doc || allowed.indexOf(doc.state) === -1) return res.status(409).json({ error: "That is not possible in the current state.", state: doc ? doc.state : "open", version: doc ? doc.version : 0 });
      if (parsed.version !== doc.version) return res.status(409).json({ error: "This changed in another window. Reload the page.", version: doc.version, state: doc.state });
      const base = Object.assign({ linkId: found.link._id, campaignId: found.member.campaignId, by: actorOf(req), action, fromVersion: doc.version, fromState: doc.state }, extraOf ? extraOf(doc) : {});
      if (!await event(c, Object.assign({ outcome: "attempt" }, base))) return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
      const set = build(doc);
      if (!await step(c, doc, set)) { await event(c, Object.assign({ outcome: "refused" }, base)); return res.status(409).json({ error: "The brand changed this at the same moment. Reload and try again." }); }
      return res.json({ ok: true, version: doc.version + 1, state: set.state });
    }
    /* The team edits the brand's settings. Same validator as the brand's send (allow-list, ranges, clean()); the version and the
       state are one atomic check; the event row is written first and holds no proposal text. The brand then sees
       "changed by Vively" and answers it (accept or request change). Nothing is published by this. */
    app.put("/api/campaign-dash/:id/visit-hours", wrap(async (req, res, c, found) => {
      const p = parseSend(req.body);
      if (!p.ok) return res.status(400).json({ error: "That request was not understood." });
      const v = V.validate(p.proposal, now());
      if (!v.ok) return res.status(400).json({ error: "Some values are not valid.", errors: v.errors.map((e) => ({ path: String(e.path).slice(0, 80) })) });
      /* "was": the proposal this edit replaces is kept (one level) on the document, staff only. A second edit while the brand
         has not answered keeps the brand's own values, not the first edit. The event row holds only short hashes (no text). */
      const wasOf = (doc) => (doc.state === "staff_changed" ? { proposal: doc.previousProposal || null, state: doc.previousState || null, at: doc.previousAt || null } : { proposal: doc.proposal || null, state: doc.state, at: iso() });
      return teamWrite(req, res, c, found, "staff_edit", ["sent", "change_requested", "confirmed", "staff_changed"], p, (doc) => {
        const was = wasOf(doc);
        return {
          state: "staff_changed", proposal: v.value, staffChangedAt: iso(), staffChangedBy: actorOf(req),
          previousProposal: was.proposal, previousState: was.state, previousAt: was.at,
          staffNote: null, changeMessage: null, changeRequestedAt: null, confirmedAt: null, confirmedBy: null
        };
      }, (doc) => ({ wasHash: hashOf(wasOf(doc).proposal), newHash: hashOf(v.value) }));
    }));
    /* The booking schedule's rule and slots, DERIVED from the confirmed settings (server/visit-booking-rule.js). Read only: it
       writes nothing; the staff page fills its draft from this and the Generate press stays manual. When the brand says no offline
       visit is needed, nothing is derived. */
    app.get("/api/campaign-dash/:id/visit-hours/booking-rule", wrap(async (req, res, c, found) => {
      const doc = await c.details.findOne({ _id: found.rid });
      if (doc && doc.visitNeeded === false) return res.status(409).json({ error: "The brand says no offline visit is needed, so there is no booking rule to generate.", offlineFree: true, version: doc.version, state: doc.state });
      if (!doc || !doc.proposal || doc.state !== "confirmed") return res.status(409).json({ error: "Only confirmed visit settings can produce a booking rule.", state: doc ? doc.state : "open", version: doc ? doc.version : 0 });
      const today = V.kstDay(now());
      let from = typeof req.query.from === "string" ? req.query.from : "";
      if (from && (!V.realDay(from) || from < today || from > V.addDays(today, 60))) return res.status(400).json({ error: "Pick a start day from today up to 60 days ahead." });
      if (!from) from = today;
      const n = req.query.days === undefined ? BR.DEFAULT_DAYS : Number(req.query.days);
      if (!Number.isInteger(n) || n < 1 || n > BR.MAX_DAYS) return res.status(400).json({ error: "days must be 1 to " + BR.MAX_DAYS + "." });
      const out = BR.derive(doc.proposal, { from, now: now(), days: n });
      return res.json(Object.assign({ ok: true, sourceVersion: doc.version, from, days: n }, out));
    }));
    app.post("/api/campaign-dash/:id/visit-hours/confirm", wrap(async (req, res, c, found) => {
      const p = parseVersionNote(req.body, false);
      if (!p.ok || p.note) return res.status(400).json({ error: "That request was not understood." });
      return teamWrite(req, res, c, found, "confirm", ["sent"], p, () => ({ state: "confirmed", confirmedAt: iso(), confirmedBy: actorOf(req), approvedDay: V.kstDay(now()), staffNote: null }));
    }));
    app.post("/api/campaign-dash/:id/visit-hours/return", wrap(async (req, res, c, found) => {
      const p = parseVersionNote(req.body, true);
      if (!p.ok) return res.status(400).json({ error: p.empty ? "Write a note for the brand." : "That request was not understood." });
      return teamWrite(req, res, c, found, "return", ["sent", "change_requested"], p, () => ({ state: "returned", staffNote: p.note, returnedAt: iso(), changeMessage: null, changeRequestedAt: null }));
    }));
  }

  return { mountBrand, mountTeam, brandView };
}

/* The rule for "is the 방문 정보 tab offered", in one place (server.js passes the real readers; the tests pass fakes).
   Offered when the campaign is an offline one by its kind (the old rule) OR its website listing says people visit.
   loadCampaign(id) -> the dashboard campaign record or null; experienceOf(wid) -> the listing's experienceType or null.
   No linked listing, or it cannot be read: only the old rule. A campaign that cannot be found is not offered. */
const VISIT_LISTING_TYPES = ["Offline Visit Needed", "Hybrid Model"];
function makeEligible({ loadCampaign, campaignType, experienceOf }) {
  return async (campaignId) => {
    const cp = await loadCampaign(campaignId);
    if (!cp) return false;
    if (campaignType(cp) === "offline") return true;
    const wid = typeof cp.websiteCampaignId === "string" && /^[a-f0-9]{24}$/.test(cp.websiteCampaignId) ? cp.websiteCampaignId : "";
    if (!wid) return false;
    let kind = null;
    try { kind = await experienceOf(wid); } catch (e) { kind = null; }
    return typeof kind === "string" && VISIT_LISTING_TYPES.indexOf(kind) !== -1;
  };
}

module.exports = { pickVisitDetails, createCampaignVisit, makeEligible, VISIT_LISTING_TYPES, bodyParser, ipKeyFrom, RETENTION_DAYS, brandView, parseSend, parseChange, parseVersionNote, STATES, BRAND_FIELDS };
