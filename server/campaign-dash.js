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
     POST /api/campaign-dash/:id/applicants/refresh rebuild the brand-safe list the brand link shows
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

const CV = require("./client-views.js");
const F = require("./campaign-fields.js");
const SEL = require("./campaign-select.js");

const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEBSITE_ID_RE = /^[a-f0-9]{24}$/;
/* applicants are read a page at a time (50 each); this many pages at most per request */
const APPLICANT_PAGES = 10;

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
function teamApplicantRow(r, ring) {
  const bare = CV.igHandle(r.instagram);
  const key = ring.keyOf(r.id);
  const followers = Math.floor(Number(r.instagramFollowers));
  const types = Array.isArray(r.creatorContentTypes) && r.creatorContentTypes.length ? r.creatorContentTypes.join(", ") : r.contentType;
  return {
    key,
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
    otherSns: CV.clean(r.otherSns, 300),
    contentTypes: CV.clean(types, 200),
    preferredDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.preferredVisitDate || "")) ? r.preferredVisitDate : "",
    preferredTime: /^\d{1,2}:\d{2}$/.test(String(r.preferredVisitTime || "")) ? r.preferredVisitTime : "",
    secondaryUsage: typeof r.secondaryUsage === "boolean" ? r.secondaryUsage : null,
    onBrandList: SEL.brandEligible(r),
    brandChoice: key ? ring.choiceOf(key) : "none"
  };
}

function createCampaignDash(deps) {
  const log = deps.log || console;
  const now = deps.now || (() => Date.now());
  const h = deps.helpers;
  const select = deps.select || null;                    /* campaign-select.js: brand list and choices */
  const website = () => (deps.getWebsite ? deps.getWebsite() : null);   /* the website relay, or null */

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
      "connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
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

  function mount(app) {
    app.use("/api/campaign-dash", teamHeaders);
    app.use("/campaign", teamHeaders);

    app.get("/campaign/:id", pageHeaders, (req, res) => { res.sendFile(deps.pageFile); });

    app.get("/api/campaign-dash/:id", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      const id = okId(req, res); if (!id) return;
      try {
        const doc = await deps.loadWorkspaceDoc();
        const view = doc && doc.db ? buildTeamView(doc.db, id, h) : null;
        if (!view) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
        /* the brand link's state and the brand's recommendation (counts only; a failure shows as "unknown", not an error) */
        let selection = null;
        if (select) {
          const names = new Map((doc.db.campaigns || []).filter(Boolean).map((c) => [c.id, CV.plainText(c.name, 100)]));
          try { selection = await select.summary(id, (cid) => names.get(cid) || ""); } catch (e) { log.error("selection summary failed:", e && e.message); }
        }
        return res.json(Object.assign({ ok: true, team: true, revision: Number(doc.revision || 0), updatedAt: doc.savedAt || null }, view,
          { selection, applicants: { available: !!(website() && view.campaign.websiteCampaignId) } },
          { edit: { fields: EDIT_FIELDS.slice(), scope: "dashboard", note: "Changes the dashboard record only. The live website listing is not changed." } }));
      } catch (err) {
        log.error("GET /api/campaign-dash failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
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
        Object.assign(cp, v.patch);
        const out = await deps.saveWorkspaceDoc({ db, settings: doc.settings || {}, revision: rev });
        if (out.status !== 200) {
          await audit({ action: "campaign.details.not_saved", campaignId: id, by: who, fields: changed, fromRevision: rev, status: out.status });
          return res.status(out.status).json(out.json);
        }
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
      const items = [];
      let truncated = false;
      for (let page = 1; page <= APPLICANT_PAGES; page++) {
        const r = await w.people(req, { action: "applications", forCampaign: wid, includeTest: false, sort: "created_asc", page });
        if (!r.ok) return r;
        items.push(...r.data.items);
        if (page >= r.data.totalPages) break;
        if (page === APPLICANT_PAGES) truncated = true;
      }
      return { ok: true, items, truncated };
    }
    async function applicantCampaign(req, res) {
      if (needDb(res)) return null;
      const id = okId(req, res); if (!id) return null;
      const doc = await deps.loadWorkspaceDoc();
      const same = doc && doc.db && Array.isArray(doc.db.campaigns) ? doc.db.campaigns.filter((c) => c && c.id === id) : [];
      if (same.length !== 1) { res.status(404).json({ error: "That campaign was not found, or its id is not unique." }); return null; }
      const wid = String(same[0].websiteCampaignId || "");
      if (!WEBSITE_ID_RE.test(wid)) { res.status(409).json({ ok: false, code: "no_link", error: "Choose the website campaign on the Edit tab first." }); return null; }
      return { id, wid };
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
        const got = await readApplicants(req, ctx.wid);
        if (!got.ok) return relayFail(res, got);
        const ring = select ? await select.keyring(ctx.id) : { keyOf: () => "", choiceOf: () => "none", hasLink: false };
        const rows = got.items.map((r) => teamApplicantRow(r, ring));
        return res.json({ ok: true, rows, truncated: got.truncated, brandLink: ring.hasLink, fetchedAt: new Date(now()).toISOString() });
      } catch (err) {
        log.error("GET /api/campaign-dash applicants failed:", err && err.message);
        return res.status(502).json({ error: "Could not load applicants." });
      }
    }));

    /* STAFF ONLY, approvers only. Rebuild the brand-safe list (handles and public numbers) the
       brand link shows. The personal details are read here, used, and dropped. */
    app.post("/api/campaign-dash/:id/applicants/refresh", deps.requireStaff(async (req, res) => {
      try {
        if (!select) return res.status(503).json({ error: "Brand selection is not set up." });
        const ctx = await applicantCampaign(req, res); if (!ctx) return;
        if (!website()) return noWebsite(res);
        if (!await audit({ action: "campaign.applicants.refresh", campaignId: ctx.id, by: actorOf(req) })) {
          return res.status(502).json({ error: "The access could not be recorded, so no personal details were read. Try again." });
        }
        const got = await readApplicants(req, ctx.wid);
        if (!got.ok) return relayFail(res, got);
        const out = await select.writeSnapshot(ctx.id, got.items, actorOf(req));
        return res.status(out.status).json(Object.assign({}, out.json, out.status === 200 ? { truncated: got.truncated } : {}));
      } catch (err) {
        log.error("POST /api/campaign-dash applicants refresh failed:", err && err.message);
        return res.status(502).json({ error: "Could not refresh the brand list." });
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
