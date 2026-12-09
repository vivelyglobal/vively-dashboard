/* Creator personal data and the approve / reject decision (Website section).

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
  return { ok: false };
}

/* one row of the approver's applications table: exactly its columns */
const tableRow = (r) => ({
  id: hex(r.id), appliedAt: when(r.appliedAt), status: status(r.status), campaignRemoved: r.campaignRemoved === true, campaignTitle: one(r.campaignTitle, 150),
  fullName: one(r.fullName, 120), nationality: one(r.nationality, 100), visitDate: day(r.visitDate), visitTime: one(r.visitTime, 5),
  instagram: one(r.instagram, 200), instagramFollowers: count(r.instagramFollowers), tiktok: one(r.tiktok, 100), youtube: one(r.youtube, 100),
  phone: one(r.phone, 40), email: one(r.email, 200), gender: one(r.gender, 40), contentType: one(r.contentType, 100), isTest: r.isTest === true
});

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
      out.application = Object.assign(applicationRow(a), contact(a), { message: many(a.message, 2000), accountDeleted: a.accountDeleted === true });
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
    } else {
      if (!hex(j.id) || (j.status !== "approved" && j.status !== "rejected")) throw new Error("shape");
      Object.assign(out, { id: j.id, status: j.status, changed: j.changed === true, emailSent: j.emailSent === true });
    }
    return out;
  };
}

module.exports = { PATH, parsePerson, shapePerson, STATUSES };
