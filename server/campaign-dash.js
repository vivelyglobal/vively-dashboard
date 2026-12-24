"use strict";
/* ===================================================================
   Team side of the campaign dashboard (slice 2).

   The brand page is /c/:token (server/client-views.js, no login, handles
   only). This file is the OTHER half: the same page for the Vively team,
   at /campaign/:id, behind the staff session.

     GET  /campaign/:id                        the page (the same client.html;
                                               it holds no data, the API decides)
     GET  /api/campaign-dash/:id               staff: the campaign, with full creator
                                               details and every region group
     PUT  /api/campaign-dash/:id/details       staff: edit the DASHBOARD campaign
                                               record (not the live website listing)
     POST /api/campaign-dash/:id/export-log    staff: one audit row per Copy / CSV
                                               of a table that holds personal details

   Slice 3 adds, all staff only:
     GET  /api/campaign-dash/:id/website-campaigns  the website campaigns the Edit tab picks from
     GET  /api/campaign-dash/:id/applicants         the full applicants table (approvers; recorded first)
     POST /api/campaign-dash/:id/applicants/refresh check the sent list against the website statuses
     POST /api/campaign-dash/:id/shortlist          "Send to brand" / "Remove" (dashboard only: no
                                                    website write, no email)
     POST /api/campaign-dash/:id/selection/reopen   let the brand change a list it already sent
   Personal details come only through the gated website relay (server/website-api.js), are never
   stored here, and are never written to disk. The brand's own writes live in campaign-select.js.

   Rules this file keeps:
     - Every route is behind requireStaff. A brand token is not a session.
     - The team payload is built from the SAME list of creators as the brand
       payload (collectItems), so the two cannot disagree about who is shown.
     - Edits are an allow-list of six fields, each checked here. A client
       cannot send a field, a rate or a status that is not on the list.
     - An edit goes through the normal guarded workspace save (revision
       check, booking projection, brand view rebuild). A stale page gets 409.
     - Edits and exports each leave one append-only row in campaign_audit:
       who, when, which fields. Never the values typed, never creator details.
   =================================================================== */

const crypto = require("crypto");
const CV = require("./client-views.js");
const F = require("./campaign-fields.js");
const SEL = require("./campaign-select.js");

const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEBSITE_ID_RE = /^[a-f0-9]{24}$/;
/* applicants are read a page at a time (50 each); this many pages at most per request */
const APPLICANT_PAGES = 10;
/* after page 1 says how many pages there are, the rest are asked for this many at a time */
const APPLICANT_CONCURRENCY = 4;

/* the only fields an edit may carry */
const EDIT_FIELDS = ["brief", "deliverables", "start", "end", "venue", "target", "websiteCampaignId"];
const LIMITS = { brief: 4000, deliverables: 1000, venue: 200 };

const ctl = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const text = (v, max) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(ctl, "").trim().slice(0, max) : "");
const oneLine = (v, max) => text(v, max).replace(/\s*\n\s*/g, " ");

function realDay(s) {
  const m = DAY_RE.exec(String(s || ""));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/* Returns { ok:true, patch } or { ok:false, errors:{field:message} }.
   `current` is the campaign as stored, so a one-sided date change is
   checked against the other date. */
function validateDetails(body, current) {
  const errors = {};
  const patch = {};
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const unknown = Object.keys(b).filter((k) => k !== "revision" && EDIT_FIELDS.indexOf(k) === -1);
  if (unknown.length) return { ok: false, errors: { _: "Unknown field: " + unknown.slice(0, 3).join(", ") } };
  for (const k of EDIT_FIELDS) {
    if (b[k] === undefined) continue;
    if (k === "brief") {
      if (typeof b.brief !== "string") errors.brief = "Brief must be text.";
      else if (!text(b.brief, LIMITS.brief)) errors.brief = "Add a short brief.";
      else patch.brief = text(b.brief, LIMITS.brief);
    } else if (k === "deliverables") {
      if (typeof b.deliverables !== "string") errors.deliverables = "Deliverables must be text.";
      else patch.deliverables = oneLine(b.deliverables, LIMITS.deliverables);
    } else if (k === "venue") {
      if (typeof b.venue !== "string") errors.venue = "Venue must be text.";
      else patch.venue = oneLine(b.venue, LIMITS.venue);
    } else if (k === "start" || k === "end") {
      if (!realDay(b[k])) errors[k] = "Choose a real date.";
      else patch[k] = b[k];
    } else if (k === "websiteCampaignId") {
      /* "" unlinks. The route also checks the website knows the id, and that no other campaign uses it. */
      if (typeof b.websiteCampaignId !== "string") errors.websiteCampaignId = "Pick a website campaign from the list.";
      else if (b.websiteCampaignId !== "" && !WEBSITE_ID_RE.test(b.websiteCampaignId)) errors.websiteCampaignId = "Pick a website campaign from the list.";
      else patch.websiteCampaignId = b.websiteCampaignId;
    } else if (k === "target") {
      const n = typeof b.target === "number" ? b.target : (typeof b.target === "string" && /^\d{1,6}$/.test(b.target.trim()) ? Number(b.target.trim()) : NaN);
      if (!Number.isInteger(n) || n < 1 || n > 100000) errors.target = "Enter a whole number, 1 or more.";
      else patch.targetCreators = n;
    }
  }
  const start = patch.start !== undefined ? patch.start : CV.isoDay(current && current.start);
  const end = patch.end !== undefined ? patch.end : CV.isoDay(current && current.end);
  if (!errors.start && !errors.end && start && end && end < start) errors.end = "End date is before the start date.";
  if (Object.keys(errors).length) return { ok: false, errors };
  if (!Object.keys(patch).length) return { ok: false, errors: { _: "Nothing to save." } };
  return { ok: true, patch };
}

/* The team payload for one campaign. Pure. Returns null when the campaign is
   missing or its id is claimed twice (fail closed, same rule as the brand). */
function buildTeamView(db, campaignId, h) {
  const got = CV.collectItems(db, campaignId, h);
  if (!got) return null;
  const { cp, items } = got;
  const rows = items.map((it) => {
    const { p, cr } = it;
    return Object.assign({}, it.row, {
      /* what only the team sees. Plain strings, capped; the page escapes them. */
      rawHandle: CV.clean(cr.handle, 80),
      fullName: CV.clean(p.fullName || cr.name, 120),
      nationality: CV.clean(p.nationality || cr.nationality, 80),
      gender: CV.clean(cr.gender, 30),
      email: CV.clean(cr.email, 160),
      contact: CV.clean(p.contact || cr.contact, 80),
      snsText: CV.clean(p.otherSns || cr.otherSns, 300),
      submitted: CV.clean(p.appliedAt, 40)
    });
  });
  const counts = { confirmed: 0, waiting: 0, posted: 0, total: rows.length };
  rows.forEach((r) => { counts[r.bucket]++; });
  return {
    campaign: Object.assign({ id: campaignId, brand: CV.plainText(cp.brand, 100) }, CV.campaignCore(cp), {
      brief: text(cp.brief, LIMITS.brief), deliverables: oneLine(cp.deliverables, LIMITS.deliverables),
      venue: oneLine(cp.venue, LIMITS.venue), kind: CV.clean(cp.kind, 60),
      websiteCampaignId: WEBSITE_ID_RE.test(String(cp.websiteCampaignId || "")) ? cp.websiteCampaignId : ""
    }),
    counts,
    regions: CV.regionCounts(items, false),
    rows
  };
}

/* One applicant for the TEAM table: every detail the team may see, from the website's own
   application list (already cut to a fixed field list by the relay). The website's id is not
   sent to the browser; the opaque key stands in for it. Pure. */
function teamApplicantRow(r, ring, sent) {
  const bare = CV.igHandle(r.instagram);
  const key = ring.keyOf(r.id);
  const slotInfo = (key && ring.slotOf && ring.slotOf(key)) || {};
  const followers = Math.floor(Number(r.instagramFollowers));
  const types = Array.isArray(r.creatorContentTypes) && r.creatorContentTypes.length ? r.creatorContentTypes.join(", ") : r.contentType;
  return {
    key,
    /* the website's application id: used by Send to brand and to open the approval page */
    id: WEBSITE_ID_RE.test(String(r.id || "")) ? r.id : "",
    sent: !!(sent && sent.has(r.id)),
    canSend: SEL.brandEligible(r),
    submitted: CV.clean(r.appliedAt, 40),
    status: CV.clean(r.status, 30),
    fullName: CV.clean(r.fullName, 120),
    nationality: CV.clean(r.nationality, 100),
    gender: CV.clean(r.gender, 40),
    email: CV.clean(r.email, 200),
    phone: CV.clean(r.phone, 40),
    kakao: CV.clean(r.kakaoId, 100),
    instagram: CV.clean(r.instagram, 200),
    igUrl: bare ? "https://www.instagram.com/" + bare + "/" : "",
    followers: Number.isFinite(followers) && followers > 0 && followers < 1e10 ? followers : 0,
    tiktok: CV.clean(r.tiktok, 100),
    youtube: CV.clean(r.youtube, 100),
    /* null = unknown (the page shows a dash). teamFields: which values the team entered. */
    tiktokFollowers: Number.isInteger(r.tiktokFollowers) && r.tiktokFollowers >= 0 ? r.tiktokFollowers : null,
    youtubeSubscribers: Number.isInteger(r.youtubeSubscribers) && r.youtubeSubscribers >= 0 ? r.youtubeSubscribers : null,
    teamFields: Array.isArray(r.teamFields) ? r.teamFields.slice(0, 5).map((x) => CV.clean(x, 30)) : [],
    otherSns: CV.clean(r.otherSns, 300),
    contentTypes: CV.clean(types, 200),
    preferredDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.preferredVisitDate || "")) ? r.preferredVisitDate : "",
    preferredTime: /^\d{1,2}:\d{2}$/.test(String(r.preferredVisitTime || "")) ? r.preferredVisitTime : "",
    /* the date the creator booked after approval */
    visitDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.visitDate || "")) ? r.visitDate : "",
    visitTime: /^\d{1,2}:\d{2}$/.test(String(r.visitTime || "")) ? r.visitTime : "",
    secondaryUsage: typeof r.secondaryUsage === "boolean" ? r.secondaryUsage : null,
    brandChoice: key ? ring.choiceOf(key) : "none",
    /* the creator's own visit time, who set it and when, and its change requests (research/pm-next/236). Empty when none. */
    handle: bare ? "@" + bare : "",
    slot: slotInfo.slot || "",
    slotBy: slotInfo.by || "",
    slotAt: slotInfo.at || null,
    /* the brand's answer to a team-set time: awaiting_brand | brand_accepted | brand_requested (with its proposed time) | agreed */
    slotState: slotInfo.slot ? slotInfo.state || "" : "",
    slotAnsweredAt: slotInfo.answeredAt || null,
    slotProposed: slotInfo.proposed || "",
    slotProposedAt: slotInfo.proposedAt || null,
    /* a stored time that is not active (list reopened / not accepted): shown greyed, never as the set time */
    heldSlot: slotInfo.held || "",
    heldState: slotInfo.heldState || "",
    changes: slotInfo.changes || [],
    change: slotInfo.changes && slotInfo.changes.length ? slotInfo.changes[slotInfo.changes.length - 1] : null
  };
}

function createCampaignDash(deps) {
  const log = deps.log || console;
  const now = deps.now || (() => Date.now());
  const h = deps.helpers;
  const select = deps.select || null;                    /* campaign-select.js: brand list and choices */
  const website = () => (deps.getWebsite ? deps.getWebsite() : null);   /* the website relay, or null */
  /* READ-ONLY lookups use the revision-checked copy (server/workspace-cache.js) when the server gives one.
     A route that changes the workspace (Set up, Edit) keeps deps.loadWorkspaceDoc: never a shared copy. */
  const readWorkspace = () => (deps.loadWorkspaceDocRead || deps.loadWorkspaceDoc)();

  function teamHeaders(req, res, next) {
    res.set({
      "Cache-Control": "no-store, max-age=0",
      "Pragma": "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow"
    });
    next();
  }
  /* the page may run its own inline script and the one team script from this
     origin, and talk only to this origin. No frames, no forms, no base tag. */
  function pageHeaders(req, res, next) {
    res.set("Content-Security-Policy", "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; " +
      "connect-src 'self'; img-src 'self' https://res.cloudinary.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    next();
  }

  async function audit(entry) {
    try {
      const client = deps.MONGODB_URI && await deps.getMongoClient();
      if (!client) return false;
      await client.db(deps.MONGODB_DB).collection("campaign_audit").insertOne(Object.assign({ at: new Date(now()).toISOString() }, entry));
      return true;
    } catch (err) { log.error("campaign audit write failed:", err && err.message); return false; }
  }
  /* a short stable id for the signed-in account: lets the page tell whether a saved copy is this person's */
  const staffId = (req) => crypto.createHash("sha256").update(String((req.session && req.session.email) || "").trim().toLowerCase()).digest("hex").slice(0, 16);
  const slotLimit = (deps.rateLimiter || require("./booking-routes.js").rateLimiter)({ windowMs: 60000, max: 30 });
  const actorOf = (req) => String((req.session && req.session.email) || "").slice(0, 120);
  const needDb = (res) => {
    if (deps.MONGODB_URI) return false;
    res.status(503).json({ error: "Database not configured on the server yet." });
    return true;
  };
  const okId = (req, res) => {
    const id = String(req.params.id || "");
    if (ID_RE.test(id)) return id;
    res.status(404).json({ error: "No such campaign." });
    return null;
  };

  /* the brand link's state and the brand's recommendation (counts only; a failure shows as "unknown", not an error),
     and the booked visits. The two reads do not depend on each other, so they run together. */
  async function teamSummary(id, doc, wid) {
    if (!select) return { selection: null, booked: [] };
    const names = new Map((doc.db.campaigns || []).filter(Boolean).map((c) => [c.id, CV.plainText(c.name, 100)]));
    const brands = new Map((doc.db.campaigns || []).filter(Boolean).map((c) => [c.id, CV.clean(c.brand, 100)]));
    const [selection, booked] = await Promise.all([
      select.summary(id, (cid) => names.get(cid) || "", (cid) => brands.get(cid) || "").catch((e) => { log.error("selection summary failed:", e && e.message); return null; }),
      wid ? select.bookedVisits(id, wid).catch((e) => { log.error("booked visits not read:", e && e.message); return []; }) : Promise.resolve([])
    ]);
    return { selection, booked };
  }

  function mount(app) {
    app.use("/api/campaign-dash", teamHeaders);
    app.use("/campaign", teamHeaders);

    app.get("/campaign/:id", pageHeaders, (req, res) => { res.sendFile(deps.pageFile); });

    /* ---- the Website section's way in: one website campaign -> its dashboard record ----
       The website is asked first, through the relay, which applies the section's own
       named list. A title can come from a brand, so markup characters are dropped before
       it is ever stored on a dashboard record. */
    const clean = (v, max) => CV.plainText(String(v == null ? "" : v).replace(/[<>"`]/g, " "), max);
    const linkedTo = (db, wid) => (db.campaigns || []).filter((c) => c && c.websiteCampaignId === wid && ID_RE.test(String(c.id)));
    async function websiteListing(req, res) {
      const wid = String(req.params.wid || "");
      if (!WEBSITE_ID_RE.test(wid)) { res.status(400).json({ ok: false, error: "That website campaign address is not valid." }); return null; }
      const w = website();
      if (!w) { res.status(503).json({ ok: false, code: "not_configured", error: "The website connection is not set up on the dashboard server." }); return null; }
      const found = await w.read(req, "campaign", { id: wid });
      if (!found.ok) { res.status(found.status >= 400 && found.status < 600 ? found.status : 502).json({ ok: false, code: found.code, error: found.error || "The website could not confirm that campaign." }); return null; }
      const f = found.data.fields || {};
      return { wid, title: clean(f.title, 100) || "Website campaign", brand: clean(f.brand, 100) || "Untitled brand",
        spots: Number.isInteger(f.spots) && f.spots > 0 ? f.spots : 0, deadline: DAY_RE.test(String(f.deadline || "").slice(0, 10)) ? String(f.deadline).slice(0, 10) : "" };
    }

    app.get("/api/campaign-dash/by-website/:wid", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const listing = await websiteListing(req, res); if (!listing) return;
        const doc = await readWorkspace();
        if (!doc || !doc.db) return res.status(502).json({ error: "Could not reach the database." });
        const linked = linkedTo(doc.db, listing.wid);
        return res.json({ ok: true, campaignId: linked.length ? linked[0].id : null, title: listing.title, brand: listing.brand,
          /* records not linked to any website campaign, so that setting up need not make a second one */
          candidates: linked.length ? [] : (doc.db.campaigns || []).filter((c) => c && !c.websiteCampaignId && ID_RE.test(String(c.id)))
            .map((c) => ({ id: c.id, name: clean(c.name, 100), brand: clean(c.brand, 100) })) });
      } catch (err) {
        log.error("GET /api/campaign-dash by-website failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    }));

    /* "Set up": link an existing record, or make one. Asking twice gives the same record: the save
       is compare-and-set on the workspace revision, and a lost race reads again before trying. */
    app.post("/api/campaign-dash/by-website/:wid", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        if (Object.keys(b).some((k) => k !== "campaignId") || (b.campaignId !== undefined && !ID_RE.test(String(b.campaignId)))) {
          return res.status(400).json({ error: "That request was not understood." });
        }
        const listing = await websiteListing(req, res); if (!listing) return;
        let recorded = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          const doc = await deps.loadWorkspaceDoc();
          const db = doc && doc.db;
          if (!db || !Array.isArray(db.campaigns)) return res.status(502).json({ error: "Could not reach the database." });
          const linked = linkedTo(db, listing.wid);
          if (linked.length) return res.json({ ok: true, campaignId: linked[0].id, created: false });
          const today = new Date(now() + 9 * 3600000).toISOString().slice(0, 10);
          let cp;
          if (b.campaignId !== undefined) {
            const same = db.campaigns.filter((c) => c && c.id === b.campaignId);
            if (same.length !== 1 || same[0].websiteCampaignId) return res.status(409).json({ error: "That dashboard campaign cannot be linked. Reload and choose again." });
            cp = same[0]; cp.websiteCampaignId = listing.wid;
          } else {
            const end = listing.deadline > today ? listing.deadline : new Date(Date.parse(today) + 35 * 86400000).toISOString().slice(0, 10);
            cp = { id: "cpw" + now().toString(36) + crypto.randomUUID().replace(/-/g, "").slice(0, 12), brand: listing.brand, name: listing.title,
              kind: "Paid collab", category: "Lifestyle", market: "Korea", status: "planning", start: today, end, targetCreators: listing.spots,
              minFollowers: 0, platforms: ["Instagram"], deliverables: "", budget: 0, productCostPer: 0, adSpend: 0, hashtags: ["#vively"],
              owner: "", note: "", createdAt: today, fulfilment: "delivery", source: "website", websiteCampaignId: listing.wid };
            db.campaigns.push(cp);
          }
          if (!recorded && !await audit({ action: "campaign.website_setup", campaignId: cp.id, by: actorOf(req), websiteCampaignId: listing.wid })) {
            return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
          }
          recorded = true;
          const out = await deps.saveWorkspaceDoc({ db, settings: doc.settings || {}, revision: Number(doc.revision || 0) });
          if (out.status === 200) return res.json({ ok: true, campaignId: cp.id, created: b.campaignId === undefined });
          if (out.status !== 409) return res.status(out.status).json(out.json);
        }
        return res.status(409).json({ error: "The dashboard was being saved at the same time. Try again." });
      } catch (err) {
        log.error("POST /api/campaign-dash by-website failed:", err && err.message);
        return res.status(502).json({ error: "Could not set this campaign up." });
      }
    }));

    app.get("/api/campaign-dash/:id", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const doc = await readWorkspace();
        const view = doc && doc.db ? buildTeamView(doc.db, id, h) : null;
        if (!view) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
        const { selection, booked } = await teamSummary(id, doc, view.campaign.websiteCampaignId);
        return res.json(Object.assign({ ok: true, team: true, booked, revision: Number(doc.revision || 0), updatedAt: doc.savedAt || null }, view,
          { selection, applicants: { available: !!(website() && view.campaign.websiteCampaignId) } },
          { edit: { fields: EDIT_FIELDS.slice(), scope: "dashboard", note: "Changes the dashboard record only. The live website listing is not changed." } }));
      } catch (err) {
        log.error("GET /api/campaign-dash failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    }));

    /* only what changes after a click on this page: the brand link's state and the booked visits.
       The page asks for this instead of the whole campaign again. Same checks as the full read. */
    // Report links share a fixed, read-only projection, never the staff or selection APIs.
    const reports = async () => (await deps.getMongoClient()).db(deps.MONGODB_DB).collection("campaign_reports");
    app.post("/api/campaign-dash/:id/report", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const { db } = await readWorkspace();
        const view = CV.collectItems(db, id, h);
        if (!view) return res.status(404).json({ error: "Campaign not found." });
        const posts = view.items.filter(it => it.bucket === "posted").map(({ row, rec, p }) => {
          const post = rec || p.content || {};
          const result = { handle: row.handle, url: row.contentUrl, date: row.postedDate };
          for (const key of ["views","likes","comments","saves","reposts","postEr"]) {
            const v = post[key];
            if (Number.isFinite(v) && v >= 0 && (key !== "postEr" || v <= 100)) result[key] = v;
          }
          return result;
        });
        if (!await audit({ action: "campaign.report", campaignId: id, by: actorOf(req), posts: posts.length }))
          return res.status(502).json({ error: "Could not record this report." });
        const token = crypto.randomBytes(32).toString("base64url");
        const collection = await reports();
        if (collection.createIndex) await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
        await collection.insertOne({ _id: CV.sha256Hex(token), expiresAt: new Date(now()+30*86400000),
          title: CV.plainText(view.cp.name || view.cp.brand, 150), posts });
        res.json({ ok: true, path: "/campaign-report.html#" + token, count: posts.length });
      } catch (err) { res.status(502).json({ error: "Could not prepare a report link." }); }
    }));
    app.get("/api/campaign-report/:token", teamHeaders, async (req, res) => {
      const token = req.params.token;
      if (!/^[\w-]{43}$/.test(token) || !deps.MONGODB_URI) return res.sendStatus(404);
      try {
        const doc = await (await reports()).findOne({ _id: CV.sha256Hex(token) });
        if (!doc || !(doc.expiresAt > now())) return res.sendStatus(404);
        return res.json({ title: doc.title, posts: doc.posts });
      } catch (err) { return res.sendStatus(503); }
    });

    app.get("/api/campaign-dash/cards/accepted", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const doc = await readWorkspace();
        const ids = new Set(doc.db.campaigns.map(cp => cp.id));
        const items = select && await select.cardSelections(ids);
        if (!items) return res.status(503).json({ error: "Brand selections unavailable." });
        return res.json({ ok: true, items });
      } catch (err) {
        return res.status(502).json({ error: "Unable to load brand selections." });
      }
    }));

    /* brand-set visit times across campaigns, for the Calendar (read-only, staff only) */
    app.get("/api/campaign-dash/visits/brand-set", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const doc = await readWorkspace();
        const ids = new Set(doc.db.campaigns.map(cp => cp.id));
        const scan = select && await select.visitsScan(ids);
        if (!scan) return res.status(503).json({ error: "Brand visit times unavailable." });
        return res.json({ ok: true, items: scan.items, totals: scan.totals });
      } catch (err) {
        return res.status(502).json({ error: "Unable to load brand visit times." });
      }
    }));

    app.get("/api/campaign-dash/:id/summary", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const doc = await readWorkspace();
        const same = doc && doc.db && Array.isArray(doc.db.campaigns) ? doc.db.campaigns.filter((c) => c && c.id === id) : [];
        if (same.length !== 1) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
        const wid = WEBSITE_ID_RE.test(String(same[0].websiteCampaignId || "")) ? same[0].websiteCampaignId : "";
        const { selection, booked } = await teamSummary(id, doc, wid);
        return res.json({ ok: true, selection, booked, revision: Number(doc.revision || 0) });
      } catch (err) {
        log.error("GET /api/campaign-dash summary failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    }));

    app.post("/api/campaign-dash/:id/visit-schedule", deps.requireStaff(async (req, res) => {
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        if (needDb(res)) return;
        const id = okId(req, res); if (!id) return;
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const handle = String(body.handle || "").trim();
        const slot = body.slot == null ? "" : String(body.slot);
        const reason = String(body.reason || "").slice(0, 300);
        if (!handle || (slot && !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(slot)))
          return res.status(400).json({ error: "A creator and valid visit time are required." });
        /* expect: the time the page believed was stored ("" for none); absent from an older page */
        const out = await select.adminSchedule(id, handle, slot, reason, actorOf(req), body.expect, body.expectProposed);
        return res.status(out.status).json(out.json);
      } catch (err) {
        log.error("POST /api/campaign-dash visit schedule failed:", err && err.message);
        return res.status(502).json({ error: "Could not sync the visit schedule." });
      }
    }));

    /* Staff raise or withdraw a change request on a creator's visit time. The brand answers it on its page; nobody is sent
       anything from here. Body: { handle, type: "raise", source: "creator" | "staff", reason, proposed } or { handle, type: "withdraw", id } */
    app.post("/api/campaign-dash/:id/slot-change", deps.requireStaff(async (req, res) => {
      /* 30 a minute per signed-in person */
      if (!slotLimit("slot|" + actorOf(req))) { res.set("Retry-After", "60"); return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." }); }
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        if (needDb(res)) return;
        const id = okId(req, res); if (!id) return;
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        const handle = String(body.handle || "").trim();
        const type = body.type;
        const allowed = type === "raise" ? ["handle", "type", "source", "reason", "proposed"] : ["handle", "type", "id"];
        if (!handle || handle.length > 80 || (type !== "raise" && type !== "withdraw") || Object.keys(body).some((k) => allowed.indexOf(k) === -1))
          return res.status(400).json({ error: "That request was not understood." });
        const op = type === "raise"
          ? { type, source: body.source, reason: typeof body.reason === "string" ? body.reason.slice(0, 600) : "", proposed: typeof body.proposed === "string" ? body.proposed : "" }
          : { type, id: typeof body.id === "string" ? body.id : "" };
        const out = await select.slotChange(id, handle, op, actorOf(req));
        return res.status(out.status).json(out.json);
      } catch (err) {
        log.error("POST /api/campaign-dash slot change failed:", err && err.message);
        return res.status(502).json({ error: "Could not save the change request." });
      }
    }));

    app.put("/api/campaign-dash/:id/details", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const doc = await deps.loadWorkspaceDoc();
        const db = doc && doc.db;
        const same = db && Array.isArray(db.campaigns) ? db.campaigns.filter((c) => c && c.id === id) : [];
        if (same.length !== 1) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
        const cp = same[0];
        const v = validateDetails(body, cp);
        if (!v.ok) return res.status(400).json({ error: "Some fields need attention.", errors: v.errors });
        const rev = Number(doc.revision || 0);
        if (!Number.isInteger(body.revision) || body.revision !== rev) {
          return res.status(409).json({ error: "This campaign was saved from elsewhere since you opened it. Reload the page and try again.", revision: rev });
        }
        const changed = Object.keys(v.patch).filter((k) => String(cp[k] === undefined ? "" : cp[k]) !== String(v.patch[k]));
        if (!changed.length) return res.json({ ok: true, unchanged: true, revision: rev });
        /* a new website link: the website must know the id, and no other dashboard campaign may use it */
        const link = v.patch.websiteCampaignId;
        if (changed.indexOf("websiteCampaignId") !== -1 && link) {
          if (db.campaigns.some((c) => c && c.id !== id && c.websiteCampaignId === link)) {
            return res.status(400).json({ error: "Some fields need attention.", errors: { websiteCampaignId: "Another dashboard campaign already uses that website campaign." } });
          }
          const w = website();
          if (!w) return res.status(503).json({ error: "The website connection is not set up on the dashboard server, so a website campaign cannot be linked yet." });
          const found = await w.read(req, "campaign", { id: link });
          if (!found.ok) return res.status(found.status === 403 ? 403 : 502).json({ error: found.status === 403 ? found.error : "The website could not confirm that campaign. Nothing was saved. " + (found.error || "") });
        }
        /* The audit row is written BEFORE the save, and a failed audit write stops the
           edit: no record, no change. If the save then fails, a second row says so
           (best effort; the first row alone already shows an attempt was made). */
        const who = actorOf(req);
        if (!await audit({ action: "campaign.details", campaignId: id, by: who, fields: changed, fromRevision: rev })) {
          return res.status(502).json({ error: "The change could not be recorded, so nothing was saved. Try again." });
        }
        const relinked = select && changed.indexOf("websiteCampaignId") !== -1;
        if (relinked && !await select.clearList(id, true)) {
          return res.status(400).json({ error: "Some fields need attention.", errors: { websiteCampaignId: "The brand has already sent its selection for this list. Reopen it for the brand first." } });
        }
        Object.assign(cp, v.patch);
        const out = await deps.saveWorkspaceDoc({ db, settings: doc.settings || {}, revision: rev });
        if (out.status !== 200) {
          await audit({ action: "campaign.details.not_saved", campaignId: id, by: who, fields: changed, fromRevision: rev, status: out.status });
          return res.status(out.status).json(out.json);
        }
        if (relinked) { try { await select.clearList(id); } catch (e) { log.error("sent list not cleared:", e && e.message); } }
        return res.json({ ok: true, revision: out.json.revision, savedAt: out.json.savedAt, changed, audited: true });
      } catch (err) {
        log.error("PUT /api/campaign-dash details failed:", err && err.message);
        return res.status(502).json({ error: "Could not save." });
      }
    }));

    app.post("/api/campaign-dash/:id/export-log", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      const b = req.body && typeof req.body === "object" ? req.body : {};
      const kind = b.kind === "csv" ? "csv" : b.kind === "copy" ? "copy" : "";
      const rows = Number.isInteger(b.rows) && b.rows >= 0 && b.rows <= 100000 ? b.rows : -1;
      if (!kind || rows < 0) return res.status(400).json({ error: "Say how the table left and how many rows." });
      const table = b.table === "applicants" ? "applicants" : "creators";
      const ok = await audit({ action: "campaign.export", campaignId: id, by: actorOf(req), kind, rows, table });
      return ok ? res.json({ ok: true }) : res.status(502).json({ error: "Could not record the export." });
    }));

    /* ---------------- slice 3: website link, applicants, brand list ---------------- */
    const relayFail = (res, r) => res.status(r.status >= 400 && r.status < 600 ? r.status : 502).json({ ok: false, code: r.code, error: r.error || "The website data could not be loaded." });
    const noWebsite = (res) => res.status(503).json({ ok: false, code: "not_configured", error: "The website connection is not set up on the dashboard server." });

    /* the website campaigns the Edit tab may pick from (titles only, no personal data) */
    app.get("/api/campaign-dash/:id/website-campaigns", deps.requireStaff(async (req, res) => {
      const id = okId(req, res); if (!id) return;
      const w = website(); if (!w) return noWebsite(res);
      const items = [];
      let source = "website";
      for (let page = 1; page <= 4; page++) {
        const r = await w.read(req, "campaigns", { page: String(page), sort: "created_desc" });
        if (!r.ok) return relayFail(res, r);
        source = r.source || source;
        r.data.items.forEach((c) => { if (WEBSITE_ID_RE.test(c.id)) items.push({ id: c.id, title: c.title, brand: c.brand, status: c.status, applicants: c.applicants }); });
        if (page >= r.data.totalPages) break;
      }
      return res.json({ ok: true, source, items });
    }));

    /* every page of this campaign's applications, read through the gated people relay.
       Nothing is stored or cached here. Returns { ok, items, truncated } or { ok:false, ...fail }. */
    async function readApplicants(req, wid) {
      const w = website();
      if (!w) return { ok: false, status: 503, code: "not_configured", error: "The website connection is not set up on the dashboard server." };
      const ask = (page) => w.people(req, { action: "applications", forCampaign: wid, includeTest: false, sort: "created_asc", page });
      /* page 1 says how many pages there are; the others are then asked for a few at a time (the same
         requests as before, so the same per-person limit applies), and joined in page order */
      const first = await ask(1);
      if (!first.ok) return first;
      /* the page count must be a whole number. Anything else (missing, text, negative) fails the load: a one-page list
         must never be shown as complete because the count could not be read. A count of 0 with rows on page 1 is
         inconsistent: the list is shown but marked cut short. 0 with no rows is a campaign nobody applied to. */
      const tp = first.data.totalPages;
      if (!Number.isInteger(tp) || tp < 0) return { ok: false, status: 502, code: "bad_response", error: "The website's answer could not be read. Try again in a moment." };
      const last = Math.min(Math.max(1, tp), APPLICANT_PAGES);
      const truncated = tp > APPLICANT_PAGES || (tp === 0 && first.data.items.length > 0);
      const pages = [first.data.items];
      let next = 2, failed = null;
      const worker = async () => {
        while (!failed && next <= last) {
          const page = next++;
          let r;
          try { r = await ask(page); } catch (e) { r = { ok: false, status: 502, code: "unreachable", error: "The website data could not be loaded." }; }
          if (!r.ok) { failed = failed || r; return; }
          pages[page - 1] = r.data.items;
        }
      };
      await Promise.all(Array.from({ length: Math.min(APPLICANT_CONCURRENCY, Math.max(0, last - 1)) }, worker));
      if (failed) return failed;
      return { ok: true, items: [].concat(...pages), truncated, nextPage: tp > last ? last + 1 : null };
    }
    async function applicantCampaign(req, res) {
      if (needDb(res)) return null;
      const id = okId(req, res); if (!id) return null;
      const doc = await readWorkspace();
      const same = doc && doc.db && Array.isArray(doc.db.campaigns) ? doc.db.campaigns.filter((c) => c && c.id === id) : [];
      if (same.length !== 1) { res.status(404).json({ error: "That campaign was not found, or its id is not unique." }); return null; }
      const wid = String(same[0].websiteCampaignId || "");
      if (!WEBSITE_ID_RE.test(wid)) { res.status(409).json({ ok: false, code: "no_link", error: "Choose the website campaign on the Edit tab first." }); return null; }
      return { id, wid, doc };
    }
    const NO_RING = { keyOf: () => "", choiceOf: () => "none", hasLink: false };
    /* the table rows for one load: the sent list follows the website statuses just read, then the rows and the
       brand link's counts are built. `ringP` was started alongside the website read (it does not depend on it). */
    async function applicantRows(ctx, got, ringP) {
      if (select) await select.sync(ctx.id, ctx.wid, got.items, got.truncated);
      const [ring, sent, sum] = await Promise.all([ringP, select ? select.sentIds(ctx.id) : Promise.resolve(null), teamSummary(ctx.id, ctx.doc, ctx.wid)]);
      const rows = got.items.map((r) => teamApplicantRow(r, ring, sent));
      return { rows, selection: sum.selection, booked: sum.booked };
    }

    /* STAFF ONLY, approvers only (the relay checks). The full applicants table. A record is
       written BEFORE any personal detail is read; if it cannot be written, nothing is read. */
    app.get("/api/campaign-dash/:id/applicants", deps.requireStaff(async (req, res) => {
      try {
        const ctx = await applicantCampaign(req, res); if (!ctx) return;
        if (!website()) return noWebsite(res);
        if (!await audit({ action: "campaign.applicants.view", campaignId: ctx.id, by: actorOf(req) })) {
          return res.status(502).json({ error: "The access could not be recorded, so no personal details were read. Try again." });
        }
        /* the website read and the brand link's keys do not depend on each other: asked together (after the record above) */
        const ringP = select ? select.keyring(ctx.id) : Promise.resolve(NO_RING);
        ringP.catch(() => {});
        if (req.query.page !== undefined) {
          const page = Number(req.query.page);
          if (!Number.isSafeInteger(page) || page <= APPLICANT_PAGES) return res.sendStatus(400);
          const batch = await website().people(req, { action: "applications", forCampaign: ctx.wid, includeTest: false, sort: "created_asc", page });
          if (!batch.ok) return relayFail(res, batch);
          const { totalPages, items } = batch.data;
          if (!Number.isInteger(totalPages) || totalPages < page) return res.sendStatus(502);
          const [ring, sent] = await Promise.all([ringP, select ? select.sentIds(ctx.id) : null]);
          return res.json({ ok: true, rows: items.map(r => teamApplicantRow(r, ring, sent)), nextPage: page < totalPages ? page + 1 : null });
        }
        const got = await readApplicants(req, ctx.wid);
        if (!got.ok) return relayFail(res, got);
        const out = await applicantRows(ctx, got, ringP);
        const ring = await ringP;
        return res.json({ ok: true, staff: staffId(req), rows: out.rows, truncated: got.truncated, ...(got.nextPage ? { nextPage: got.nextPage } : {}), brandLink: ring.hasLink, fetchedAt: new Date(now()).toISOString(),
          selection: out.selection, booked: out.booked });
      } catch (err) {
        log.error("GET /api/campaign-dash applicants failed:", err && err.message);
        return res.status(502).json({ error: "Could not load applicants." });
      }
    }));

    /* STAFF ONLY, approvers only. The page shows rows it kept in the browser tab only after this answers ok.
       It records the view BEFORE answering and sends NO personal details; it confirms the session and
       the approver right the same way a fresh load would. */
    app.post("/api/campaign-dash/:id/applicants/view-saved", deps.requireStaff(async (req, res) => {
      try {
        const ctx = await applicantCampaign(req, res); if (!ctx) return;
        const w = website();
        if (!w) return noWebsite(res);
        if (typeof w.approver !== "function" || !w.approver(req)) return res.status(403).json({ ok: false, code: "not_approver", error: "Only an approver can do this." });
        if (!await audit({ action: "campaign.applicants.view-saved", campaignId: ctx.id, by: actorOf(req) })) {
          return res.status(502).json({ error: "The access could not be recorded, so the saved applicants are not shown. Try again." });
        }
        return res.json({ ok: true, staff: staffId(req) });
      } catch (err) {
        log.error("POST /api/campaign-dash applicants view-saved failed:", err && err.message);
        return res.status(502).json({ error: "Could not check the saved applicants." });
      }
    }));

    /* STAFF ONLY, approvers only. Check the sent list against the website's current statuses.
       The personal details are read here, used, and dropped. */
    app.post("/api/campaign-dash/:id/applicants/refresh", deps.requireStaff(async (req, res) => {
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        const ctx = await applicantCampaign(req, res); if (!ctx) return;
        if (!website()) return noWebsite(res);
        if (!await audit({ action: "campaign.applicants.refresh", campaignId: ctx.id, by: actorOf(req), withRows: !!(req.body && req.body.withRows === true) })) {
          return res.status(502).json({ error: "The access could not be recorded, so no personal details were read. Try again." });
        }
        const refused = await select.refreshCheck(ctx.id);
        if (refused) return res.status(refused.status).json(refused.json);
        /* withRows: the page wants the table too, so one read of the website serves both (the record above says so) */
        const withRows = req.body && req.body.withRows === true;
        const ringP = withRows ? select.keyring(ctx.id) : null;
        if (ringP) ringP.catch(() => {});
        const got = await readApplicants(req, ctx.wid);
        if (!got.ok) return relayFail(res, got);
        const out = await select.sync(ctx.id, ctx.wid, got.items, got.truncated);
        if (out.status !== 200) return res.status(out.status).json(out.json);
        if (!withRows) return res.json(Object.assign({}, out.json, { truncated: got.truncated }));
        const [ring, sent, sum] = await Promise.all([ringP, select.sentIds(ctx.id), teamSummary(ctx.id, ctx.doc, ctx.wid)]);
        return res.json(Object.assign({}, out.json, { truncated: got.truncated, staff: staffId(req), rows: got.items.map((r) => teamApplicantRow(r, ring, sent)),
          brandLink: ring.hasLink, fetchedAt: new Date(now()).toISOString(), selection: sum.selection, booked: sum.booked }));
      } catch (err) {
        log.error("POST /api/campaign-dash applicants refresh failed:", err && err.message);
        return res.status(502).json({ error: "Could not refresh the brand list." });
      }
    }));

    /* STAFF: "Send to brand" / "Remove". Stored in the dashboard only; recorded first. */
    // Use the saved staff roster for campaigns without website applications.
    app.post("/api/campaign-dash/:id/send-confirmed", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const { db } = await readWorkspace();
        const campaigns = db.campaigns.filter(c => c.id === id);
        if (!select || campaigns.length !== 1 || campaigns[0].websiteCampaignId || campaigns[0].source === "website")
          return res.status(409).json({ error: "Use website applications for this campaign." });
        const selection = await select.summary(id);
        if (selection && selection.state !== "open") return res.status(409).json({error:"Reopen the brand list before updating it."});
        const creators = new Map(db.creators.map(c => [c.id, c]));
        const rows = db.participants.filter(p => p.campaignId === id && ["confirmed","shipped","production","submitted","review","live"].includes(p.stage))
          .map(p => {
            const cr = creators.get(p.creatorId) || {};
            return { id: crypto.createHash("sha256").update(JSON.stringify([id,p.id,p.creatorId,cr.handle])).digest("hex").slice(0,24),
              instagram: CV.igHandle(cr.handle), instagramFollowers: cr.followers, status: "confirmed", isTest: !!(p.isTest || cr.isTest) };
          }).filter(r => r.instagram && !r.isTest);
        if (!rows.length || rows.length > SEL.MAX_APPLICANTS) return res.status(400).json({ error: "Check the saved confirmed roster and Instagram handles." });
        const wid = "roster-" + id;
        const synced = await select.sync(id, wid, rows, false);
        if (synced.status !== 200) return res.status(synced.status).json(synced.json);
        const out = await select.setSent(id, wid, rows.map(r => r.id), true, actorOf(req));
        return res.status(out.status).json(out.json);
      } catch (e) { return res.status(502).json({ error: "Could not prepare the brand list." }); }
    }));

    app.post("/api/campaign-dash/:id/shortlist", deps.requireStaff(async (req, res) => {
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        const ids = Array.isArray(b.applicationIds) ? b.applicationIds : [];
        if (Object.keys(b).some((k) => k !== "applicationIds" && k !== "sent") || typeof b.sent !== "boolean" ||
            !ids.length || ids.length > SEL.MAX_APPLICANTS || !ids.every((x) => typeof x === "string" && WEBSITE_ID_RE.test(x))) {
          return res.status(400).json({ error: "That request was not understood." });
        }
        const ctx = await applicantCampaign(req, res); if (!ctx) return;
        const out = await select.setSent(ctx.id, ctx.wid, ids, b.sent, actorOf(req));
        return res.status(out.status).json(out.json);
      } catch (err) {
        log.error("POST /api/campaign-dash shortlist failed:", err && err.message);
        return res.status(502).json({ error: "Could not change the brand list." });
      }
    }));

    /* STAFF: let the brand change a list it already sent (after a change request, or on request) */
    app.post("/api/campaign-dash/:id/selection/reopen", deps.requireStaff(async (req, res) => {
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        if (needDb(res)) return;
        const id = okId(req, res); if (!id) return;
        const out = await select.reopen(id, actorOf(req));
        return res.status(out.status).json(out.json);
      } catch (err) {
        log.error("POST /api/campaign-dash selection reopen failed:", err && err.message);
        return res.status(502).json({ error: "Could not reopen the list." });
      }
    }));
  }

  return { mount, buildTeamView, validateDetails, audit };
}

module.exports = { createCampaignDash, buildTeamView, validateDetails, teamApplicantRow, EDIT_FIELDS, ID_RE };
