/* Notifications (Website section): what the browser may send to the website's
   notifications route, and the fixed list of fields it gets back.

   The route itself is mounted in website-edit.js (POST /api/website/notices),
   because it uses the same signed note, write key and checks. The website is
   the authority (who may send to everybody, the type of each notice, limits,
   the confirm count); this file is the first gate and the answer filter.

   Rules: nothing is cached, nothing is logged, creators are only ever counted
   (the website does not name them), and the type (service / promo) is never
   sent from here: the website derives it from the kind. */

"use strict";

const PATH = "/admin-service-notifications";
const ID_RE = /^[a-f0-9]{24}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const AUDIENCES = ["all_creators", "campaign", "staff"];
const CAMPAIGN_STATUSES = ["pending", "applied", "under_review", "shortlisted", "selected", "approved", "confirmed", "done", "rejected", "withdrawn"];
const STATES = ["scheduled", "sending", "sent", "partial", "cancelled", "failed"];
const KINDS = ["launch", "announcement", "update", "application_result"];
const RESULTS = ["selected", "not_selected"];   // application results: staff-triggered, the text is built by the website
const REASON_MAX = 80;
const TITLE_MAX = 60, BODY_MAX = 240;
/* the website's own list of pages a notice may link to (it checks again) */
const LINK_RE = /^(campaigns\.html|campaigns\.html\?campaign=[a-f0-9]{24}|my-page\.html|my-page\.html#(notifications|email-preferences|applications))$/;
const ISO_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const keysOk = (o, allowed) => Object.keys(o).every((k) => allowed.indexOf(k) !== -1);
const text = (v, max) => typeof v === "string" && v.length <= max;

function parseAudience(a) {
  if (!isObj(a) || !keysOk(a, ["type", "campaignId", "statuses"]) || AUDIENCES.indexOf(a.type) === -1) return null;
  if (a.type !== "campaign") return a.campaignId === undefined && a.statuses === undefined ? { type: a.type } : null;
  if (typeof a.campaignId !== "string" || !ID_RE.test(a.campaignId)) return null;
  const out = { type: "campaign", campaignId: a.campaignId };
  if (a.statuses !== undefined) {
    if (!Array.isArray(a.statuses) || !a.statuses.length || a.statuses.length > CAMPAIGN_STATUSES.length || !a.statuses.every((s) => CAMPAIGN_STATUSES.indexOf(s) !== -1)) return null;
    out.statuses = a.statuses.slice();
  }
  return out;
}

function parseMessageFields(raw, into) {
  for (const k of ["title", "titleKo"]) if (raw[k] !== undefined) { if (!text(raw[k], TITLE_MAX * 3)) return false; into[k] = raw[k]; }
  for (const k of ["message", "messageKo"]) if (raw[k] !== undefined) { if (!text(raw[k], BODY_MAX * 3)) return false; into[k] = raw[k]; }
  if (raw.link !== undefined) { if (typeof raw.link !== "string" || (raw.link !== "" && !LINK_RE.test(raw.link))) return false; into.link = raw.link; }
  return true;
}

/* Returns { ok: true, body } (what is sent on) or { ok: false }. */
function parseNotices(raw) {
  if (!isObj(raw) || typeof raw.action !== "string") return { ok: false };
  const act = raw.action;
  const only = (...keys) => keysOk(raw, ["action"].concat(keys));
  const body = { action: act };
  const id = (v) => typeof v === "string" && ID_RE.test(v);
  if (act === "preview" || act === "send") {
    const isResult = raw.kind === "application_result";
    if (!only("audience", "channels", "kind", "title", "message", "titleKo", "messageKo", "link", "scheduleAt", "requestId", "confirmCount", ...(isResult ? ["result", "reason"] : []))) return { ok: false };
    const aud = parseAudience(raw.audience);
    if (!aud) return { ok: false };
    if (isResult) {
      /* an application result: one campaign, the creators and the text are decided by the website from the result; staff type at most a short reason */
      if (aud.type !== "campaign" || aud.statuses !== undefined || RESULTS.indexOf(raw.result) === -1) return { ok: false };
      if (["title", "message", "titleKo", "messageKo", "link", "scheduleAt"].some((k) => raw[k] !== undefined)) return { ok: false };
      if (raw.reason !== undefined && !text(raw.reason, REASON_MAX)) return { ok: false };
      body.result = raw.result; if (raw.reason) body.reason = raw.reason;
    }
    body.audience = aud;
    if (raw.channels !== undefined) {
      if (!isObj(raw.channels) || !keysOk(raw.channels, ["bell", "email"]) || Object.keys(raw.channels).some((k) => typeof raw.channels[k] !== "boolean")) return { ok: false };
      body.channels = { bell: raw.channels.bell, email: raw.channels.email };
    }
    if (raw.kind !== undefined) { if (KINDS.indexOf(raw.kind) === -1) return { ok: false }; body.kind = raw.kind; }
    if (!isResult && !parseMessageFields(raw, body)) return { ok: false };
    if (raw.scheduleAt !== undefined && raw.scheduleAt !== null && raw.scheduleAt !== "") {
      if (typeof raw.scheduleAt !== "string" || !ISO_ZONE_RE.test(raw.scheduleAt)) return { ok: false };
      body.scheduleAt = raw.scheduleAt;
    }
    if (act === "send") {
      if (typeof raw.requestId !== "string" || !REQUEST_ID_RE.test(raw.requestId)) return { ok: false };
      if (!Number.isInteger(raw.confirmCount) || raw.confirmCount < 0 || raw.confirmCount > 1e6) return { ok: false };
      body.requestId = raw.requestId; body.confirmCount = raw.confirmCount;
    } else if (raw.requestId !== undefined || raw.confirmCount !== undefined) return { ok: false };
    return { ok: true, body };
  }
  if (act === "send-test") {
    if (!only("title", "message", "titleKo", "messageKo", "link", "kind") || !parseMessageFields(raw, body)) return { ok: false };
    if (raw.kind !== undefined) { if (KINDS.indexOf(raw.kind) === -1) return { ok: false }; body.kind = raw.kind; }   // the type is derived from the kind by the website; a client "category" is refused above
    return { ok: true, body };
  }
  if (act === "list") {
    if (!only("page", "campaignId", "audience", "state")) return { ok: false };
    const page = raw.page === undefined ? 1 : raw.page;
    if (!Number.isInteger(page) || page < 1 || page > 1000) return { ok: false };
    body.page = page;
    if (raw.campaignId !== undefined) { if (!id(raw.campaignId)) return { ok: false }; body.campaignId = raw.campaignId; }
    if (raw.audience !== undefined) { if (AUDIENCES.indexOf(raw.audience) === -1) return { ok: false }; body.audience = raw.audience; }
    if (raw.state !== undefined) { if (STATES.indexOf(raw.state) === -1) return { ok: false }; body.state = raw.state; }
    return { ok: true, body };
  }
  if ((act === "detail" || act === "cancel") && only("noticeId") && id(raw.noticeId)) return { ok: true, body: { action: act, noticeId: raw.noticeId } };
  if (act === "staff-create") {
    if (!only("title", "message", "campaignId", "link", "dueDate")) return { ok: false };
    if (!text(raw.title, TITLE_MAX * 3) || !raw.title.trim()) return { ok: false };
    body.title = raw.title;
    if (raw.message !== undefined) { if (!text(raw.message, BODY_MAX * 3)) return { ok: false }; body.message = raw.message; }
    if (raw.campaignId !== undefined && raw.campaignId !== "") { if (!id(raw.campaignId)) return { ok: false }; body.campaignId = raw.campaignId; }
    if (raw.link !== undefined && raw.link !== "") { if (typeof raw.link !== "string" || !LINK_RE.test(raw.link)) return { ok: false }; body.link = raw.link; }
    if (raw.dueDate !== undefined && raw.dueDate !== "") { if (typeof raw.dueDate !== "string" || !DAY_RE.test(raw.dueDate)) return { ok: false }; body.dueDate = raw.dueDate; }
    return { ok: true, body };
  }
  if (act === "staff-list") {
    if (!only("state", "campaignId")) return { ok: false };
    if (raw.state !== undefined) { if (["open", "done", "all"].indexOf(raw.state) === -1) return { ok: false }; body.state = raw.state; }
    if (raw.campaignId !== undefined) { if (!id(raw.campaignId)) return { ok: false }; body.campaignId = raw.campaignId; }
    return { ok: true, body };
  }
  if (act === "staff-done" && only("id", "done") && id(raw.id) && typeof raw.done === "boolean") return { ok: true, body: { action: act, id: raw.id, done: raw.done } };
  if (act === "staff-readers" && only("id") && id(raw.id)) return { ok: true, body: { action: act, id: raw.id } };
  if (act === "staff-read" && only("id") && (raw.id === undefined || id(raw.id))) return { ok: true, body: raw.id === undefined ? { action: act } : { action: act, id: raw.id } };
  return { ok: false };
}

/* ---- what comes back: fixed fields only, text cleaned ---- */
const ONE_LINE = new RegExp("[" + [[0, 31], [127, 159], [0x200B, 0x200F], [0x2028, 0x202E], [0x2060, 0x2069], [0xFEFF, 0xFEFF]].map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");
const LINES = new RegExp("[" + [[0, 8], [11, 31], [127, 159], [0x200B, 0x200F], [0x2028, 0x202E], [0x2060, 0x2069], [0xFEFF, 0xFEFF]].map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");
const one = (v, max) => (typeof v === "string" ? v.replace(ONE_LINE, " ").trim().slice(0, max) : "");
const many = (v, max) => (typeof v === "string" ? v.replace(LINES, "").trim().slice(0, max) : "");
const when = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : "");
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : 0);
const hex = (v) => (typeof v === "string" && ID_RE.test(v) ? v : "");
const pick = (v, list, dflt) => (list.indexOf(v) !== -1 ? v : dflt);

const counts = (c) => {
  const o = isObj(c) ? c : {};
  return { delivered: count(o.delivered), read: count(o.read), emailQueued: count(o.emailQueued), emailSent: count(o.emailSent), emailFailed: count(o.emailFailed),
    emailSkipped: count(o.emailSkipped), emailDryRun: count(o.emailDryRun), skippedNoOptIn: count(o.skippedNoOptIn), skippedNoEmail: count(o.skippedNoEmail) };
};
const noticeRow = (n) => ({
  id: hex(n.id), kind: pick(n.kind, KINDS, "announcement"), category: pick(n.category, ["promo", "service"], "promo"), audience: pick(n.audience, AUDIENCES, "all_creators"),
  campaignId: hex(n.campaignId) || null, channels: { bell: !!(n.channels && n.channels.bell), email: !!(n.channels && n.channels.email) },
  title: one(n.title, TITLE_MAX), state: pick(n.state, STATES, "sent"), createdBy: one(n.createdBy, 200), createdAt: when(n.createdAt), scheduledFor: when(n.scheduledFor),
  sentAt: when(n.sentAt), confirmedCount: count(n.confirmedCount), emailMode: pick(n.emailMode, ["live", "dry-run"], "dry-run"), counts: counts(n.counts)
});
const noticeFull = (n) => Object.assign(noticeRow(n), { message: many(n.message, BODY_MAX), titleKo: one(n.titleKo, TITLE_MAX), messageKo: many(n.messageKo, BODY_MAX), link: LINK_RE.test(n.link || "") ? n.link : "" });
const staffRow = (n) => ({
  id: hex(n.id), title: one(n.title, TITLE_MAX), message: many(n.message, BODY_MAX), campaignId: hex(n.campaignId) || null,
  dueDate: DAY_RE.test(n.dueDate || "") ? n.dueDate : "", link: LINK_RE.test(n.link || "") ? n.link : "", createdBy: one(n.createdBy, 200), createdAt: when(n.createdAt),
  done: n.done === true, doneBy: n.doneBy ? one(n.doneBy, 200) : null, doneAt: when(n.doneAt), read: n.read === true, readCount: count(n.readCount)
});

function shapeNotices(action) {
  return (j) => {
    if (!isObj(j) || j.ok !== true) throw new Error("shape");
    const out = { ok: true, auditLogged: j.auditLogged !== false };
    if (action === "preview") {
      const e = isObj(j.email) ? j.email : {}, c = isObj(j.caps) ? j.caps : {};
      Object.assign(out, { audience: pick(j.audience, AUDIENCES, "all_creators"), category: pick(j.category, ["promo", "service"], "promo"), count: count(j.count), staffCount: count(j.staffCount),
        ...(RESULTS.indexOf(j.result) !== -1 && isObj(j.text) ? { result: j.result, statuses: (Array.isArray(j.statuses) ? j.statuses : []).filter((s) => CAMPAIGN_STATUSES.indexOf(s) !== -1).slice(0, 10), text: { title: one(j.text.title, TITLE_MAX), message: many(j.text.message, BODY_MAX), titleKo: one(j.text.titleKo, TITLE_MAX), messageKo: many(j.text.messageKo, BODY_MAX), link: LINK_RE.test(j.text.link || "") ? j.text.link : "" } } : {}),
        channels: { bell: !!(j.channels && j.channels.bell), email: !!(j.channels && j.channels.email) },
        email: { eligible: count(e.eligible), skippedNoOptIn: count(e.skippedNoOptIn), skippedNoEmail: count(e.skippedNoEmail), mode: pick(e.mode, ["live", "dry-run"], "dry-run"),
          promoAudience: pick(e.promoAudience, ["optin", "all"], "optin"), sendHours: one(e.sendHours, 40) },
        caps: { recipients: count(c.recipients), creatorWideToday: count(c.creatorWideToday), creatorWidePerDay: count(c.creatorWidePerDay), emailPerCreatorPerDay: count(c.emailPerCreatorPerDay), wouldExceed: c.wouldExceed === true } });
    } else if (action === "send") {
      Object.assign(out, { duplicate: j.duplicate === true, noticeId: hex(j.noticeId) || null, state: pick(j.state, STATES, ""), count: count(j.count), bell: count(j.bell),
        emailQueued: count(j.emailQueued), scheduledFor: when(j.scheduledFor) });
    } else if (action === "send-test") {
      Object.assign(out, { sent: j.sent === true, reason: one(j.reason, 40) || null });
    } else if (action === "list") {
      if (!Array.isArray(j.items)) throw new Error("shape");
      Object.assign(out, { items: j.items.filter(isObj).slice(0, 50).map(noticeRow), hasMore: j.hasMore === true, page: count(j.page) });
    } else if (action === "detail") {
      Object.assign(out, { notice: noticeFull(j) });
    } else if (action === "cancel") {
      Object.assign(out, { state: pick(j.state, STATES, "cancelled") });
    } else if (action === "staff-create") {
      if (!hex(j.id)) throw new Error("shape");
      out.id = j.id;
    } else if (action === "staff-list") {
      if (!Array.isArray(j.items)) throw new Error("shape");
      Object.assign(out, { items: j.items.filter(isObj).slice(0, 200).map(staffRow), openCount: count(j.openCount), unreadForYou: count(j.unreadForYou), staff: count(j.staff) });
    } else if (action === "staff-done") {
      Object.assign(out, { done: j.done === true, unchanged: j.unchanged === true, doneBy: j.doneBy ? one(j.doneBy, 200) : null, doneAt: when(j.doneAt) });
    } else if (action === "staff-read") {
      out.marked = count(j.marked);
    } else if (action === "staff-readers") {
      Object.assign(out, { read: count(j.read), unread: (Array.isArray(j.unread) ? j.unread : []).slice(0, 100).map((e) => one(e, 200)).filter(Boolean) });
    }
    return out;
  };
}

module.exports = { PATH, parseNotices, shapeNotices, LINK_RE, KINDS, STATES, AUDIENCES };
