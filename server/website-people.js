/* Creator personal data and the approve / reject decision (Website section),
   and brand sign-ups (company contact details, certificate link, decision).

   The route itself is mounted in website-edit.js (POST /api/website/person),
   because it uses the same signed note, write key and checks. This file holds
   what the browser may send and the fixed list of fields it gets back.

   Rules: approvers only (checked before anything else is read), nothing is
   cached here, every answer is "no-store", and nothing from it is ever
   logged. Unlike the list screens these fields are NOT masked: showing the
   contact details to an approver is the point of the screen. */

"use strict";

const PATH = "/admin-service-people";
const ID_RE = /^[a-f0-9]{24}$/;
const STATUSES = ["pending", "approved", "rejected", "done", "applied", "under_review", "shortlisted", "selected", "confirmed", "withdrawn"];

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

const BRAND_STATUSES = ["pending", "approved", "rejected", "suspended"];
/* the actions that change something */
const DECISION_ACTIONS = ["decide", "team-details", "brand-decide", "brand-suspend", "set-visit"];

/* what the team may fill in on an application: follower numbers and two handles, nothing
   used to reach or identify the person. The website checks the handle format again. */
const TEAM_COUNTS = ["instagramFollowers", "tiktokFollowers", "youtubeSubscribers"];
const TEAM_HANDLES = ["tiktok", "youtube"];
const TEAM_FIELDS = TEAM_COUNTS.concat(TEAM_HANDLES);
const teamValueOk = (k, v) => v === null || (TEAM_COUNTS.indexOf(k) !== -1
  ? Number.isInteger(v) && v >= 0 && v <= 1e9
  : typeof v === "string" && v.trim() !== "" && v.length <= 200 && !/[<>"\s]/.test(v.trim()));

/* Returns { ok: true, body } (what is sent on) or { ok: false }. */
function parsePerson(raw) {
  if (!isObj(raw)) return { ok: false };
  const only = (...keys) => Object.keys(raw).every((k) => k === "action" || keys.indexOf(k) !== -1);
  const id = typeof raw.applicationId === "string" && ID_RE.test(raw.applicationId);
  if (raw.action === "applications" && only("page", "status", "forCampaign", "includeTest", "sort")) {
    const page = raw.page === undefined ? 1 : raw.page;
    if (!Number.isInteger(page) || page < 1 || page > 100) return { ok: false };
    if (raw.status !== undefined && STATUSES.indexOf(raw.status) === -1) return { ok: false };
    if (raw.forCampaign !== undefined && !(typeof raw.forCampaign === "string" && ID_RE.test(raw.forCampaign))) return { ok: false };
    if (raw.includeTest !== undefined && typeof raw.includeTest !== "boolean") return { ok: false };
    if (raw.sort !== undefined && raw.sort !== "created_desc" && raw.sort !== "created_asc") return { ok: false };
    const body = { action: raw.action, page };
    for (const k of ["status", "forCampaign", "includeTest", "sort"]) if (raw[k] !== undefined) body[k] = raw[k];
    return { ok: true, body };
  }
  if (raw.action === "application" && only("applicationId") && id) return { ok: true, body: { action: raw.action, applicationId: raw.applicationId } };
  if (raw.action === "creator" && only("username") && typeof raw.username === "string" && raw.username && raw.username.length <= 60) {
    return { ok: true, body: { action: raw.action, username: raw.username } };
  }
  if (raw.action === "decide" && only("applicationId", "decision", "expectedStatus") && id &&
      (raw.decision === "approved" || raw.decision === "rejected") && STATUSES.indexOf(raw.expectedStatus) !== -1) {
    return { ok: true, body: { action: raw.action, applicationId: raw.applicationId, decision: raw.decision, expectedStatus: raw.expectedStatus } };
  }
  /* put the agreed visit time on the creator's application (the browser names only the application; the server fills in the time) */
  if (raw.action === "set-visit" && only("applicationId") && id) return { ok: true, body: { action: raw.action, applicationId: raw.applicationId } };
  if (raw.action === "team-details" && only("applicationId", "fields") && id && isObj(raw.fields)) {
    const keys = Object.keys(raw.fields);
    if (!keys.length || !keys.every((k) => TEAM_FIELDS.indexOf(k) !== -1 && teamValueOk(k, raw.fields[k]))) return { ok: false };
    const fields = {};
    keys.forEach((k) => { fields[k] = typeof raw.fields[k] === "string" ? raw.fields[k].trim() : raw.fields[k]; });
    return { ok: true, body: { action: raw.action, applicationId: raw.applicationId, fields } };
  }
  if (raw.action === "brand-count" && only()) return { ok: true, body: { action: raw.action } };
  if (raw.action === "brands" && only("page", "status")) {
    const page = raw.page === undefined ? 1 : raw.page;
    if (!Number.isInteger(page) || page < 1 || page > 100) return { ok: false };
    if (raw.status !== undefined && BRAND_STATUSES.indexOf(raw.status) === -1) return { ok: false };
    return { ok: true, body: Object.assign({ action: raw.action, page }, raw.status !== undefined ? { status: raw.status } : {}) };
  }
  const brandId = typeof raw.brandId === "string" && ID_RE.test(raw.brandId);
  if ((raw.action === "brand" || raw.action === "brand-certificate" || raw.action === "brand-suspend") && only("brandId") && brandId) {
    return { ok: true, body: { action: raw.action, brandId: raw.brandId } };
  }
  if (raw.action === "brand-decide" && only("brandId", "decision") && brandId && (raw.decision === "approved" || raw.decision === "rejected")) {
    return { ok: true, body: { action: raw.action, brandId: raw.brandId, decision: raw.decision } };
  }
  return { ok: false };
}

/* brand sign-ups: exactly the table's columns, then the rest of the form */
const brandStatus = (v) => (BRAND_STATUSES.indexOf(v) !== -1 ? v : "unknown");
const brandRow = (r) => ({
  id: hex(r.id), submittedAt: when(r.submittedAt), status: brandStatus(r.status), companyName: one(r.companyName, 200), industry: one(r.industry, 100),
  contactName: one(r.contactName, 120), contactTitle: one(r.contactTitle, 120), email: one(r.email, 200), phone: one(r.phone, 40),
  website: one(r.website, 300), businessRegNumber: one(r.businessRegNumber, 60), budgetRange: one(r.budgetRange, 60)
});
const words = (v) => (Array.isArray(v) ? v : []).slice(0, 20).map((x) => one(x, 60)).filter(Boolean);
const brandDetail = (r) => Object.assign(brandRow(r), {
  industryOther: one(r.industryOther, 100), address: one(r.address, 300), contactEmail: one(r.contactEmail, 200),
  influencerTypes: words(r.influencerTypes), targetRegions: words(r.targetRegions), contentCategories: words(r.contentCategories),
  notes: many(r.notes, 4000), policyVersion: one(r.policyVersion, 40), termsAgreedAt: when(r.termsAgreedAt),
  privacyAgreedAt: when(r.privacyAgreedAt), reviewedAt: when(r.reviewedAt),
  certificate: r.certificate === "uploaded" || r.certificate === "unavailable" ? r.certificate : "none"
});
const brandCampaign = (c) => ({
  id: hex(c.id), title: one(c.title, 150), status: /^[a-z_]{1,30}$/.test(c.status) ? c.status : "unknown",
  onWebsite: c.onWebsite === true, trashed: c.trashed === true, createdAt: when(c.createdAt)
});
/* only a signed link to a private file in the website's own file store */
const SIGNED_FILE = /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\/(image|raw|video)\/authenticated\/s--[A-Za-z0-9_-]+--\/[A-Za-z0-9_\-./]+(\?[A-Za-z0-9_=&-]*)?$/;
const signedFile = (u) => typeof u === "string" && u.length <= 600 && SIGNED_FILE.test(u) && u.indexOf("..") === -1;

/* answers from the website's new application form; nothing for older ones */
const formAnswers = (r) => (one(r.termsVersion, 40) ? {
  preferredVisitDate: day(r.preferredVisitDate), preferredVisitTime: one(r.preferredVisitTime, 5), kakaoId: one(r.kakaoId, 100), otherSns: one(r.otherSns, 300),
  creatorContentTypes: (Array.isArray(r.creatorContentTypes) ? r.creatorContentTypes : []).slice(0, 12).map((x) => one(x, 40)).filter(Boolean),
  secondaryUsage: typeof r.secondaryUsage === "boolean" ? r.secondaryUsage : null, secondaryUsageBonusKrw: count(r.secondaryUsageBonusKrw),
  termsVersion: one(r.termsVersion, 40), termsAgreedAt: when(r.termsAgreedAt)
} : {});

/* follower numbers and handles, and which of them the team entered */
const socials = (r) => ({
  instagramFollowers: count(r.instagramFollowers), tiktokFollowers: count(r.tiktokFollowers), youtubeSubscribers: count(r.youtubeSubscribers),
  tiktok: one(r.tiktok, 200), youtube: one(r.youtube, 200), teamFields: teamFields(r.teamFields)
});
const teamFields = (v) => TEAM_FIELDS.filter((f) => Array.isArray(v) && v.indexOf(f) !== -1);
const teamEdits = (v) => TEAM_FIELDS.reduce((out, f) => {
  if (isObj(v) && isObj(v[f])) out[f] = { by: one(v[f].by, 120), at: when(v[f].at) };
  return out;
}, {});

/* one row of the approver's applications table: exactly its columns */
const tableRow = (r) => Object.assign(socials(r), {
  id: hex(r.id), appliedAt: when(r.appliedAt), status: status(r.status), campaignRemoved: r.campaignRemoved === true, campaignTitle: one(r.campaignTitle, 150),
  fullName: one(r.fullName, 120), nationality: one(r.nationality, 100), visitDate: day(r.visitDate), visitTime: one(r.visitTime, 5),
  instagram: one(r.instagram, 200),
  phone: one(r.phone, 40), email: one(r.email, 200), gender: one(r.gender, 40), contentType: one(r.contentType, 100), isTest: r.isTest === true
}, formAnswers(r));

/* control characters out; line breaks stay only where the text has lines */
const ONE_LINE = new RegExp("[" + [[0, 31], [127, 127], [0x200B, 0x200F], [0x2028, 0x202E], [0xFEFF, 0xFEFF]].map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");
const LINES = new RegExp("[" + [[0, 8], [11, 31], [127, 127], [0x200B, 0x200F], [0x2028, 0x202E], [0xFEFF, 0xFEFF]].map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");
const one = (v, max) => (typeof v === "string" ? v.replace(ONE_LINE, " ").trim().slice(0, max) : "");
const many = (v, max) => (typeof v === "string" ? v.replace(LINES, "").trim().slice(0, max) : "");
const when = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : "");
const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e10 ? v : null);
const status = (v) => (STATUSES.indexOf(v) !== -1 ? v : "unknown");
const hex = (v) => (typeof v === "string" && ID_RE.test(v) ? v : "");

const applicationRow = (r) => ({
  id: hex(r.id), campaignId: hex(r.campaignId), campaignRemoved: r.campaignRemoved === true, campaignTitle: one(r.campaignTitle, 150), status: status(r.status),
  appliedAt: when(r.appliedAt), reviewedAt: when(r.reviewedAt), visitDate: day(r.visitDate), visitTime: one(r.visitTime, 5),
  deliveredDate: day(r.deliveredDate), postingDeadline: day(r.postingDeadline)
});
const contact = (r) => ({
  username: one(r.username, 60), fullName: one(r.fullName, 120), email: one(r.email, 200), phone: one(r.phone, 40),
  instagram: one(r.instagram, 200), tiktok: one(r.tiktok, 200), kakaoId: one(r.kakaoId, 100), nationality: one(r.nationality, 100),
  address: many(r.address, 600), deliveryNotes: one(r.deliveryNotes, 240), isTest: r.isTest === true
});

function shapePerson(action) {
  return (j) => {
    if (!isObj(j) || j.ok !== true) throw new Error("shape");
    const out = { ok: true, auditLogged: j.auditLogged !== false };
    if (action === "applications") {
      if (!Array.isArray(j.items) || [j.page, j.total, j.totalPages].some((n) => count(n) === null)) throw new Error("shape");
      Object.assign(out, { page: j.page, pageSize: count(j.pageSize), total: j.total, totalPages: j.totalPages, hiddenTest: count(j.hiddenTest),
        items: j.items.filter(isObj).slice(0, 50).map(tableRow) });
    } else if (action === "application") {
      const a = j.application;
      if (!isObj(a) || !hex(a.id)) throw new Error("shape");
      const answers = formAnswers(a);
      out.application = Object.assign(applicationRow(a), contact(a), { message: many(a.message, 2000), accountDeleted: a.accountDeleted === true },
        answers, answers.termsVersion ? { gender: one(a.gender, 40) } : {}, socials(a), { teamEdits: teamEdits(a.teamEdits) });
    } else if (action === "creator") {
      const c = j.creator;
      if (!isObj(c) || !Array.isArray(c.applications)) throw new Error("shape");
      out.creator = Object.assign(contact(c), {
        youtube: one(c.youtube, 200), instagramFollowers: count(c.instagramFollowers), tiktokFollowers: count(c.tiktokFollowers),
        youtubeSubscribers: count(c.youtubeSubscribers), secondNationality: one(c.secondNationality, 100), residence: one(c.residence, 100),
        gender: one(c.gender, 40), dateOfBirth: day(c.dateOfBirth), bio: many(c.bio, 500), portfolioUrl: one(c.portfolioUrl, 300),
        categories: (Array.isArray(c.categories) ? c.categories : []).slice(0, 20).map((x) => one(x, 60)).filter(Boolean),
        joinedAt: when(c.joinedAt), marketingOptIn: c.marketingOptIn === true, isActive: c.isActive !== false,
        applications: c.applications.filter(isObj).slice(0, 100).map(applicationRow), applicationsTruncated: c.applicationsTruncated === true
      });
    } else if (action === "set-visit") {
      if (!hex(j.id)) throw new Error("shape");
      Object.assign(out, { id: j.id, changed: j.changed === true, visit: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(j.visit || "")) ? j.visit : "" });
    } else if (action === "team-details") {
      if (!hex(j.id)) throw new Error("shape");
      Object.assign(out, { id: j.id, changed: j.changed === true, fields: teamFields(j.fields) });
    } else if (action === "brand-count") {
      if (count(j.pending) === null) throw new Error("shape");
      out.pending = j.pending;
    } else if (action === "brands") {
      if (!Array.isArray(j.items) || [j.page, j.total, j.totalPages, j.pending].some((n) => count(n) === null)) throw new Error("shape");
      Object.assign(out, { page: j.page, pageSize: count(j.pageSize), total: j.total, totalPages: j.totalPages, pending: j.pending,
        items: j.items.filter(isObj).slice(0, 50).map(brandRow) });
    } else if (action === "brand") {
      if (!isObj(j.brand) || !hex(j.brand.id) || !Array.isArray(j.campaigns)) throw new Error("shape");
      Object.assign(out, { brand: brandDetail(j.brand), campaigns: j.campaigns.filter(isObj).slice(0, 50).map(brandCampaign),
        campaignsTruncated: j.campaignsTruncated === true });
    } else if (action === "brand-certificate") {
      if (!signedFile(j.url)) throw new Error("shape");
      out.url = j.url;
    } else {
      const allowed = action === "decide" ? ["approved", "rejected"] : BRAND_STATUSES;
      if (!hex(j.id) || allowed.indexOf(j.status) === -1) throw new Error("shape");
      Object.assign(out, { id: j.id, status: j.status, changed: j.changed === true, emailSent: j.emailSent === true });
      /* an approval may say what its email carried about the visit: "book" (the booking link) or "slot" (the creator's own time) */
      if (action === "decide" && (j.visitMode === "book" || j.visitMode === "slot" || j.visitMode === "link")) Object.assign(out, { visitMode: j.visitMode, visitSaved: j.visitSaved === true });
    }
    return out;
  };
}

module.exports = { PATH, parsePerson, shapePerson, TEAM_FIELDS, STATUSES, BRAND_STATUSES, DECISION_ACTIONS, signedFile };
