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

const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/* the only fields an edit may carry */
const EDIT_FIELDS = ["brief", "deliverables", "start", "end", "venue", "target"];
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
      venue: oneLine(cp.venue, LIMITS.venue), kind: CV.clean(cp.kind, 60)
    }),
    counts,
    regions: CV.regionCounts(items, false),
    rows
  };
}

function createCampaignDash(deps) {
  const log = deps.log || console;
  const now = deps.now || (() => Date.now());
  const h = deps.helpers;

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
        return res.json(Object.assign({ ok: true, team: true, revision: Number(doc.revision || 0), updatedAt: doc.savedAt || null }, view,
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
      const ok = await audit({ action: "campaign.export", campaignId: id, by: actorOf(req), kind, rows });
      return ok ? res.json({ ok: true }) : res.status(502).json({ error: "Could not record the export." });
    }));
  }

  return { mount, buildTeamView, validateDetails, audit };
}

module.exports = { createCampaignDash, buildTeamView, validateDetails, EDIT_FIELDS, ID_RE };
