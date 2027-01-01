"use strict";
/* ===================================================================
   Brand view: one private, view-only link per campaign.

   Why this is its own store and not "partner link, narrower":
     - The partner route loads the WHOLE workspace document (every creator's
       email, address and bank details) on every hit and filters it in code.
       One filter bug there leaks everything. The routes in this file never
       read the workspace. They read exactly two collections:

         client_links   one per campaign: sha256 of the token, expiry, revoked
         client_views   one per link: the allow-listed copy a brand may see

     - client_views is WRITTEN on the server after a staff save succeeds
       (afterSave), and when staff press Rebuild. Nothing else writes it.
       A failed write never fails the save; it is counted, kept in a status
       object staff can read, and retried by the next save.

   Fields a brand can ever receive are the lists below. Anything not named
   here is not in the stored copy, so it cannot be in a response.

   The link is a bearer token. It is shown ONCE, when staff create or
   regenerate it; only its sha256 is stored. Unknown, expired, revoked and
   replaced tokens all answer the same 404.

   EXTENSION POINT (passcode, not built in v1): resolveLink() is the one
   place that decides whether a token may read. A passcode or magic-link
   check belongs there, after the token matches and before the view loads.

   ONE LINK, SEVERAL CAMPAIGNS. A brand that runs several campaigns gets one
   link with one TAB per campaign. A link row carries `campaigns`: a list of
   { campaignId, tab, name, open }. The team chooses which campaigns belong to
   a link and OPENS each one. A new campaign is LOCKED until opened. A locked
   campaign has NO stored view (it is deleted on lock and never built while
   locked), and the read route checks `open` on every request, so a locked
   campaign's data is never sent; only its tab name is. A link made before this
   feature has no `campaigns` list; it is read as one open campaign (tab "main").

   COPY LINK AT ANY TIME. The server stores only a sha256 of a token. A token
   made by this version is DERIVED, not stored: HMAC(subkey, linkId | seed),
   where the subkey comes from an existing server secret (the 32-byte key the
   two-step sign-in already needs) and the seed is a random value kept on the
   link row. Copy recomputes it and checks it against the stored hash. If the
   secret is missing or was changed, or the link is older than this feature,
   Copy says so and the team regenerates once. The secret never leaves the server.
   =================================================================== */

const crypto = require("crypto");
const fields = require("./campaign-fields.js");
const reachLib = require("./creator-reach.js");

const TAB_RE = /^[A-Za-z0-9_-]{4,16}$/;
const LEGACY_TAB = "main";
const TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
const LINK_ID_RE = /^lnk_[A-Za-z0-9_-]{6,40}$/;
const DAY = 86400000;

/* ---- what a brand may receive ------------------------------------- */
/* A creator is identified to a brand by an Instagram handle ONLY (founder
   decision, 2026-12-09), plus a rough age range (2026-12-26). Never a name, email, phone, Kakao,
   residence; gender only behind the BRAND_SHOW_GENDER switch (below). Since 2026-12-28 (founder) nationality is also a row field, behind the
   BRAND_SHOW_NATIONALITY switch (default ON, below); it also feeds the region counts. */
const CLIENT_ROW_FIELDS = ["handle", "igUrl", "bucket", "visitDate", "visitTime", "people", "contentUrl",
  "followers", "postedDate", "otherSns", "contentTypes", "metrics", "ageRange",
  /* Public TikTok account/count and a checked YouTube profile link for the active-SNS row. */
  "tiktok", "tiktokFollowers", "youtubeUrl"];
/* Founder decision 2026-12-26: a brand sees a ROUGH AGE (a decade such as "20s", worked out at
   sync time; the birth date and exact age are never stored or sent) and, only while the
   Vively-only switch BRAND_SHOW_GENDER is on, gender. Default OFF: the sign-up form tells creators
   gender is "Not shown to brands", so the switch stays off until that wording is changed. Email is
   never a brand field. The switch is read on every build AND every read, so turning it off removes
   gender from stored copies at once. */
const CLIENT_GENDER_FIELD = "gender";
/* The switch is handed in (deps.showGender, wired in server.js from BRAND_SHOW_GENDER): this file reads no setting itself. */
/* Founder decision 2026-12-28: brands get each creator's nationality (it lifts the 2026-12-09 handle-only rule for nationality only). Visible by default;
   the Vively-only switch BRAND_SHOW_NATIONALITY (0, false, off or no turn it off) is handed in as deps.showNationality and read on every request. */
const CLIENT_NATIONALITY_FIELD = "nationality";
const rowFields = (genderOn, natOn) => CLIENT_ROW_FIELDS.concat(genderOn === true ? [CLIENT_GENDER_FIELD] : [], natOn === true ? [CLIENT_NATIONALITY_FIELD] : []);
const natOnFor = (h) => !!(h && typeof h.showNationality === "function" && h.showNationality() === true);
const genderOnFor = (h) => !!(h && typeof h.showGender === "function" && h.showGender() === true);

/* The age label comes from server/creator-age.js: a decade stored on the creator at sync time ("Under 20", "20s" ...).
   No date of birth or exact age is stored or read here. */
const creatorAge = require("./creator-age.js");
const ageRangeOf = creatorAge.bucketOf;   /* pure helper, kept exported for tests */
const brandAge = (v) => (creatorAge.validLabel(v) ? v : "");   /* anything else is dropped */
const CLIENT_CAMPAIGN_FIELDS = ["name", "start", "end", "status", "headcount", "type"];
const CLIENT_COUNT_FIELDS = ["confirmed", "waiting", "posted", "total"];
const CLIENT_REGION_FIELDS = ["key", "count"];
const CLIENT_TOP_FIELDS = ["ok", "updatedAt", "campaign", "counts", "rows", "regions"];
/* added to every answer: the tabs (name and open/locked only) and which one this is. A locked
   campaign's answer is ONLY ok, these three fields. */
const CLIENT_TAB_FIELDS = ["tab", "tabs", "locked"];
const CLIENT_TAB_ITEM_FIELDS = ["tab", "name", "open"];

/* per-creator bucket, from the partner status label the server already uses.
   Anything else (contacted, waiting approval, rejected, declined) is not
   shown to a brand in v1. */
const BUCKET_BY_STATUS_EN = {
  "Confirmed": "confirmed",
  "Waiting For upload": "waiting",
  "Uploaded": "posted"
};

const CAMPAIGN_BUCKET = {
  planning:   { key: "preparing",   en: "Preparing",   ko: "준비 중" },
  outreach:   { key: "preparing",   en: "Preparing",   ko: "준비 중" },
  confirming: { key: "preparing",   en: "Preparing",   ko: "준비 중" },
  production: { key: "in_progress", en: "In progress", ko: "제작 중" },
  live:       { key: "live",        en: "Live",        ko: "진행 중" },
  wrapped:    { key: "completed",   en: "Completed",   ko: "종료" }
};

const sha256Hex = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function digestEq(aHex, bHex) {
  const a = Buffer.from(String(aHex), "hex"), b = Buffer.from(String(bHex), "hex");
  return a.length === 32 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
const newToken = () => crypto.randomBytes(24).toString("base64url");
const newLinkId = () => "lnk_" + crypto.randomBytes(9).toString("base64url");
const newTab = () => crypto.randomBytes(6).toString("base64url");
const newSeed = () => crypto.randomBytes(12).toString("base64url");

/* ---- same brand? ---------------------------------------------------
   'same'      the two names match (letter case and repeated spaces ignored)
   'unsure'    a name is missing, or they look like two spellings of one name:
               staff must confirm, naming both
   'different' anything else. There is no override; the name is fixed on the
               campaign first. */
const brandExact = (v) => String(v || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const brandLoose = (v) => brandExact(v).replace(/[^\p{L}\p{N}]/gu, "");
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
function brandMatch(a, b) {
  const x = brandLoose(a), y = brandLoose(b);
  if (!x || !y || x === "untitledbrand" || y === "untitledbrand") return "unsure";
  if (brandExact(a) === brandExact(b)) return "same";
  if (x === y) return "unsure";
  const short = Math.min(x.length, y.length);
  if (short >= 3 && (x.includes(y) || y.includes(x))) return "unsure";
  if (short >= 4 && editDistance(x.slice(0, 100), y.slice(0, 100)) <= (short >= 8 ? 2 : 1)) return "unsure";
  return "different";
}
/* one campaign against every campaign already on a link; the worst answer wins.
   `brandOf(campaignId)` returns the stored brand name or "". */
function linkBrandCheck(link, campaignId, brandOf) {
  const mine = brandOf(campaignId);
  let unsure = null;
  for (const m of membersOf(link)) {
    const theirs = brandOf(m.campaignId), r = brandMatch(theirs, mine);
    if (r === "different") return { verdict: r, linkBrand: theirs, campaignBrand: mine };
    if (r === "unsure" && unsure === null) unsure = theirs;
  }
  return unsure === null ? { verdict: "same", linkBrand: brandOf(link.campaignId), campaignBrand: mine }
    : { verdict: "unsure", linkBrand: unsure, campaignBrand: mine };
}

/* The campaigns of a link, primary first. A link made before tabs existed is one open campaign. */
function membersOf(l) {
  if (Array.isArray(l.campaigns) && l.campaigns.length) return l.campaigns;
  return [{ campaignId: l.campaignId, tab: LEGACY_TAB, name: "", open: true, legacy: true }];
}
/* the id of the stored view (and of the applicant list and the selection) of one member; the
   primary keeps the link id, so a view stored before tabs existed is still found */
const viewIdOf = (l, m) => (m.campaignId === l.campaignId ? l._id : l._id + ":" + m.campaignId);
function pickMember(l, tab) {
  const ms = membersOf(l);
  if (tab === undefined) return ms[0];
  if (typeof tab !== "string" || !TAB_RE.test(tab)) return null;
  return ms.find((m) => m.tab === tab) || null;
}

/* A token that can be recomputed. `key` is a 32-byte Buffer. Returns "" when there is no key. */
function deriveToken(key, linkId, seed) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !linkId || !seed) return "";
  const sub = Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "vively/client-link-token/v1", 32));
  return crypto.createHmac("sha256", sub).update(String(linkId) + "|" + String(seed)).digest("base64url").slice(0, 32);
}

const clean = (v, max) => typeof v === "string"
  ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "";
const isoDay = (v) => { const m = String(v || "").match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : ""; };
const pick = (obj, fields) => { const o = {}; fields.forEach((k) => { if (obj[k] !== undefined) o[k] = obj[k]; }); return o; };
/* Free text a brand must not receive unchecked. Invisible and direction
   characters are removed as well as control characters. */
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁤﻿]/g;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
/* A URL carrying credentials (scheme://user:pass@host/...) is removed whole.
   A phone-number-like run is 7 or more digits with optional spaces, dashes,
   dots, parentheses and a leading plus. Numbers under 7 digits ("Gangnam 12")
   stay, and so do plain dates (2026-11-24, 2026 11 24, 24.11.2026). */
const USERINFO_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*@\S*/gi;
const PHONE_OR_DATE_RE = /(\b\d{4}[-./ ]\d{1,2}[-./ ]\d{1,2}\b|\b\d{1,2}[-./]\d{1,2}[-./]\d{4}\b)|([+(]?\d(?:[\s.\-()]*\d){6,})/g;
const EDGE_JUNK_RE = /^[\s\-–—:,;/|·]+|[\s\-–—:,;/|·]+$/g;
function plainText(v, max) {
  if (typeof v !== "string") return "";
  let s = v.slice(0, 2000).replace(INVISIBLE_RE, "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\s+/g, " ");
  s = s.replace(USERINFO_URL_RE, " ").replace(EMAIL_RE, " ").replace(/\s+/g, " ");
  const before = s;
  s = s.replace(PHONE_OR_DATE_RE, (m, date) => (date ? m : ""));
  if (s !== before) s = s.replace(/\s+/g, " ").replace(EDGE_JUNK_RE, "");
  return clean(s.trim(), max).trim();
}

/* Instagram handle: letters, digits, dots, underscores, 1 to 30. A leading @
   is stripped; an instagram.com profile link is reduced to its handle.
   Anything else (a name with a space, Hangul, an email, a post link) returns
   "" and the caller shows a neutral label instead. */
const HANDLE_RE = /^[A-Za-z0-9._]{1,30}$/;
const IG_RESERVED = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about", "web"]);
function igHandle(raw) {
  let s = typeof raw === "string" ? raw.replace(INVISIBLE_RE, "").trim() : "";
  if (!s || s.length > 300) return "";
  const m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([^/?#\s]+)\/?(?:[?#].*)?$/i);
  if (m) s = m[1];
  s = s.replace(/^@/, "");
  if (!HANDLE_RE.test(s) || !/[A-Za-z0-9]/.test(s) || IG_RESERVED.has(s.toLowerCase())) return "";
  return s;
}

/* TikTok handle for a brand row (founder 2026-12-28). Letters, digits, dots, underscores, 1 to 24. A leading @ is stripped; a bare
   tiktok.com/@handle or tiktok.com/handle profile link is reduced to its handle (nothing after it). Anything else returns "": a name with a space, an
   email, any other link, text with a query, a phone number (7 or more digits once dots and underscores are ignored), a handle that
   ends in a dot. */
/* the staff table shows "added by team" beside a team-entered value; the label is a separate mark, but if it ever rides in the stored text it is dropped */
/* the label is looked for only in the last 60 characters of a value cut to 600 first, so a long run of spaces cannot make the match slow */
const TEAM_LABEL_RE = /\(?added by (?:the )?team\)?\s*$/i;
function stripTeamLabel(v) { v = String(v).slice(0, 600).trimEnd(); return v.slice(0, Math.max(0, v.length - 60)) + v.slice(-60).replace(TEAM_LABEL_RE, ""); }
const TT_HANDLE_RE = /^[A-Za-z0-9._]{1,24}$/;
const TT_HOSTS_RE = /^(?:www\.|m\.)?tiktok\.com$/i;
const TT_ROUTE_RE = /^(?:video|photo|tag|music|discover|live|share|foryou|embed|t|v|vt|vm|explore|search|following|friends|upload|login|signup|trending|about|legal|business|creators|privacy|404|effect|place|playlist|topics?)$/i;
function ttHandle(raw) {
  let s = typeof raw === "string" ? stripTeamLabel(raw.slice(0, 600).replace(INVISIBLE_RE, "")).trim() : "";
  if (!s || s.length > 300) return "";
  /* A link is recognised by "tiktok", a dot and "com" (stray spaces allowed between them) or by a scheme. Spaces are then removed from the
     whole link ("https:// www.tiktok.com/@x", "www. tiktok.com / @x"), so only a link ever has its spaces forgiven; a bare "my name" still fails. */
  if (/tiktok\s*\.\s*com|:\s*\/\s*\//i.test(s)) {
    /* scheme, host and the slashes may carry stray spaces; the profile segment itself may not ("@x y" stays refused) */
    const u = s.match(/^(?:([a-z]+)\s*:\s*\/\s*\/\s*)?((?:[a-z0-9]+\s*\.\s*)?tiktok\s*\.\s*com)\s*(?:\/\s*([^\s\/?#]*))?(?:\s*\/[^?#]*)?\s*(?:[?#]\S*)?$/i);
    if (!u || (u[1] && !/^https?$/i.test(u[1])) || !TT_HOSTS_RE.test(u[2].replace(/\s+/g, ""))) return "";
    /* the profile is the first path segment, with or without "@": route names, video ids and short links are not handles (an explicit @ is) */
    const first = u[3] || "", seg = first.replace(/^@/, "");
    if (!seg || (first[0] !== "@" && TT_ROUTE_RE.test(seg))) return "";
    s = seg;
  }
  s = s.replace(/^@/, "");
  if (!TT_HANDLE_RE.test(s) || !/[A-Za-z0-9]/.test(s) || /\.$/.test(s) || /\d{7,}/.test(s.replace(/[._]/g, ""))) return "";
  return s;
}
/* a follower count: a whole number from 1 to 1e9 (anything else is "not known" = 0, never clamped to a made-up figure) */
function ttFollowers(v) {
  let n = NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string") {
    v = stripTeamLabel(v.slice(0, 600).replace(INVISIBLE_RE, ""));
    /* "12345", "1,200", "12.5K", "1.2M" (what a person types); the website itself sends a whole number */
    const m = v.replace(INVISIBLE_RE, "").trim().replace(/\s/g, "").match(/^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?([kKmM]?)$/);
    if (m) {
      const unit = m[3] ? (m[3].toLowerCase() === "k" ? 1e3 : 1e6) : 1;
      if (!(unit === 1 && m[2])) n = Math.round(Number(m[1].replace(/,/g, "") + (m[2] ? "." + m[2] : "")) * unit);
    }
  }
  return Number.isInteger(n) && n > 0 && n <= 1e9 ? n : 0;
}
/* the pair a brand row may carry: the count stands on its own, so a handle that fails never hides a valid follower number */
function ttPair(handle, followers) {
  return { tiktok: ttHandle(handle), tiktokFollowers: ttFollowers(followers) };
}

/* The website pre-fills the application text "Other active SNS" as "TikTok: <what the creator gave at sign-up>, YouTube: ...", and older
   applications carry no separate TikTok field, so the account may exist ONLY in that text. Reads one TikTok account out of it: a
   tiktok.com/@handle link anywhere, or "TikTok" followed by a colon, equals or dash (or by a space and "@") and then a handle. A bare
   platform name ("TikTok, YouTube") gives "". The candidate must still pass ttHandle. */
function ttFromText(text) {
  const s = typeof text === "string" ? text.replace(INVISIBLE_RE, " ").slice(0, 600) : "";
  if (!s) return "";
  let m = s.match(/(?:^|[^A-Za-z0-9.])(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\/(?:@)?([A-Za-z0-9._]{1,24})(?![A-Za-z0-9._])/i);
  if (m) {
    const candidate = ttHandle("https://www.tiktok.com/" + m[1]);
    if (candidate) return candidate;
  }
  m = s.match(/(?:tik\s*tok|틱톡)\s*(?:[:：=\-–]\s*|(?=@))@?([A-Za-z0-9._]{1,24})(?=\s*(?:[,;|\n]|$))/i);
  return m && !/^(none|no|na|n\.a|null|nil|yes|private|unknown)$/i.test(m[1]) ? ttHandle(m[1]) : "";
}
/* the account for a website application: its own TikTok field when that is a valid handle or profile link, else the one in the free text */
function ttPairOf(r) {
  const rr = r || {};
  return ttPair(ttHandle(rr.tiktok) || ttFromText(rr.otherSns), rr.tiktokFollowers);
}

/* A post link: https or http, one of three platforms, no credentials, port,
   fragment or query. The path must match that platform's post shape and is
   REBUILT from the matched id, never passed through, so text cannot ride
   along in the path (instagram.com/Kim%20Minji is dropped). Only YouTube's
   "v" id survives from the query. Anything else returns "". */
const IG_HOSTS = new Set(["instagram.com", "www.instagram.com"]);
const TT_HOSTS = new Set(["tiktok.com", "www.tiktok.com", "m.tiktok.com"]);
const YT_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const IG_PATH_RE = /^\/(p|reel|tv)\/([A-Za-z0-9_-]{5,40})\/?$/;
const TT_PATH_RE = /^\/@([A-Za-z0-9._]{1,40})\/video\/(\d{5,25})\/?$/;
const YT_SHORTS_RE = /^\/shorts\/([A-Za-z0-9_-]{6,20})\/?$/;
const YT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const YTBE_PATH_RE = /^\/([A-Za-z0-9_-]{6,20})\/?$/;
function postUrl(u, safeUrl) {
  const s = safeUrl(u);
  if (!s) return "";
  try {
    const url = new URL(s);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (url.username || url.password || url.port) return "";
    const host = url.hostname.toLowerCase(), path = url.pathname;
    const base = url.protocol + "//" + host;
    let m, out = "";
    if (IG_HOSTS.has(host)) { m = path.match(IG_PATH_RE); if (m) out = base + "/" + m[1] + "/" + m[2] + "/"; }
    else if (TT_HOSTS.has(host)) { m = path.match(TT_PATH_RE); if (m) out = base + "/@" + m[1] + "/video/" + m[2]; }
    else if (YT_HOSTS.has(host)) {
      if (path === "/watch") { const v = url.searchParams.get("v"); if (v && YT_ID_RE.test(v)) out = base + "/watch?v=" + v; }
      else if ((m = path.match(YT_SHORTS_RE))) out = base + "/shorts/" + m[1];
    } else if (host === "youtu.be") { m = path.match(YTBE_PATH_RE); if (m) out = base + "/" + m[1]; }
    return out && out.length <= 300 ? out : "";
  } catch (e) { return ""; }
}

/* ---- the projection (pure) ----------------------------------------
   Builds the brand copy of ONE campaign out of the workspace. Returns null
   when the campaign is missing or its id is claimed twice (fail closed:
   showing nothing is recoverable, showing the wrong campaign is not).
   `h` carries the server's own status / visit / content rules, so there is
   one copy of them. */
/* One pass over the workspace for a campaign: the creators a brand may be
   shown, each with their own participant (p), creator (cr) and post record
   (rec) still attached, already in display order. The brand view and the
   team view are BOTH built from this list, so the two cannot disagree about
   who is shown, in which order, or under which handle. The brand view copies
   a fixed set of fields out of it; the team view adds more. Nothing returned
   here is sent anywhere as it is. */
function collectItems(db, campaignId, h) {
  const all = (db && Array.isArray(db.campaigns)) ? db.campaigns : [];
  const same = all.filter((c) => c && c.id === campaignId);
  if (same.length !== 1) return null;
  const cp = same[0];
  const byCreator = Object.fromEntries(((db && db.creators) || []).filter(Boolean).map((c) => [c.id, c]));
  const social = (db && Array.isArray(db.socialContent)) ? db.socialContent : [];
  /* one pass over the posts instead of one scan per creator (the first record of a participant wins, as the scan did) */
  const recOf = new Map();
  for (const c of social) if (c && !recOf.has(c.participantId)) recOf.set(c.participantId, c);

  const inCampaign = ((db && db.participants) || []).filter((p) => p && p.campaignId === campaignId);
  /* "Creator N": numbered ONLY among the creators this brand is shown, in a
     fixed order (by internal key), so a number never reveals how many rows
     were hidden or where they sit. A hidden row appearing or disappearing
     changes no number. A shown creator joining or leaving can shift others. */
  const keyOf = (p) => String(p.creatorId || p.id || "");
  const shownKeys = [...new Set(inCampaign.filter((p) => BUCKET_BY_STATUS_EN[(h.statusOf(p) || {}).en]).map(keyOf))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const labelOf = new Map(shownKeys.map((k, i) => [k, "Creator " + (i + 1)]));

  const items = inCampaign.map((p) => {
    const bucket = BUCKET_BY_STATUS_EN[(h.statusOf(p) || {}).en];
    if (!bucket) return null;
    const cr = byCreator[p.creatorId] || {};
    const bare = igHandle(cr.handle);
    const handle = bare ? "@" + bare : labelOf.get(keyOf(p)) || "Creator";
    /* A TikTok link carries "@user" in its path. When the handle was refused
       (the brand sees "Creator N") that path could carry the very name we
       hid, so the link goes too. Instagram and YouTube post paths hold no handle. */
    const rec = recOf.get(p.id) || null;
    let contentUrl = postUrl(h.contentUrl(Object.assign({}, db, { socialContent: rec ? [rec] : [] }), p), h.safeUrl);
    if (!bare && contentUrl.indexOf("/@") !== -1) contentUrl = "";
    const m = String(h.visitSlot(p) || "").match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}:\d{2}))?/);
    const people = Math.floor(Number(p.headcount));
    const posted = isoDay(rec && (rec.postedAt || rec.publishedAt)) || isoDay(p.content && (p.content.postedAt || p.content.publishedAt));
    const followers = Math.floor(Number(cr.followers));
    /* Notion and Excel imports keep TikTok on the participant row; creator
       records and older applications may instead carry it on the profile or
       in Other active SNS. Resolve all three shapes before the brand allowlist
       is applied, so a valid handle is not lost just because Instagram is the
       campaign's primary matching field. */
    const tiktok = ttPairOf({
      tiktok: p.tiktok || cr.tiktok,
      tiktokFollowers: p.tiktokFollowers != null ? p.tiktokFollowers : cr.tiktokFollowers,
      otherSns: p.otherSns || cr.otherSns
    });
    const youtubeUrl = fields.youtubeProfile(cr.youtube || p.youtube) || fields.youtubeFromText(p.otherSns || cr.otherSns);
    const otherSns = fields.snsPlatforms(p.otherSns || cr.otherSns);
    if (youtubeUrl && otherSns.indexOf("YouTube") === -1) otherSns.push("YouTube");
    return {
      p, cr, rec, bucket,
      row: {
        handle,
        igUrl: bare ? "https://www.instagram.com/" + bare + "/" : "",
        bucket,
        visitDate: m ? m[1] : "",
        visitTime: m && m[2] ? m[2] : "",
        people: Number.isFinite(people) && people >= 1 && people <= 50 ? people : 0,
        contentUrl,
        followers: Number.isFinite(followers) && followers > 0 && followers < 1e10 ? followers : 0,
        postedDate: posted,
        otherSns,
        contentTypes: fields.contentFormats(rec && rec.format),
        metrics: fields.metricsOf(rec),
        youtubeUrl,
        tiktok: tiktok.tiktok, tiktokFollowers: tiktok.tiktokFollowers
      }
    };
  }).filter(Boolean);

  items.sort((a, b) => (a.row.visitDate || "9999").localeCompare(b.row.visitDate || "9999") ||
    (a.row.visitTime || "").localeCompare(b.row.visitTime || "") || a.row.handle.localeCompare(b.row.handle));
  return { cp, items };
}

/* "offline" (people visit a place) or "delivery" (a product is sent) */
const campaignType = (cp) => (/visit|offline/i.test(String(cp.kind || "")) || !String(cp.kind || "").trim() ? "offline" : "delivery");

/* campaign facts that are safe for both views (a brand receives exactly these) */
function campaignCore(cp) {
  const target = Math.floor(Number(cp.targetCreators));
  const sb = CAMPAIGN_BUCKET[cp.status] || CAMPAIGN_BUCKET.planning;
  return pick({
    name: plainText(cp.name, 100) || "Campaign",
    start: isoDay(cp.start),
    end: isoDay(cp.end),
    status: { key: sb.key, en: sb.en, ko: sb.ko },
    headcount: Number.isFinite(target) && target > 0 && target < 100000 ? target : 0,
    type: campaignType(cp)
  }, CLIENT_CAMPAIGN_FIELDS);
}

/* region counts for the creators shown. `merge` is true for a brand. */
function regionCounts(items, merge) {
  const c = {};
  items.forEach((it) => { const k = fields.regionOf(it.cr.nationality || it.p.nationality); c[k] = (c[k] || 0) + 1; });
  return fields.regionGroups(c, merge).map(([key, count]) => ({ key, count }));
}

/* One small aggregate per link, campaign and day (counts only: creators, followers, posts; no handle, no name), so the brand page can say how the totals moved
   against about a month ago. Written the first time a brand reads that day; nothing is invented: with no snapshot 25 to 45 days old, there is no change figure. */
const DAYMS = 86400000;
const dayNum = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? Date.parse(s + "T00:00:00Z") / DAYMS : NaN);
function statsOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return { n: list.length, fol: list.reduce((a, r) => a + (Number(r && r.followers) > 0 ? Math.floor(Number(r.followers)) : 0), 0), posted: list.filter((r) => r && (r.bucket === "posted" || r.postedDate)).length };
}
function pickBaseline(snaps, today) {
  const t = dayNum(today);
  let best = null;
  (Array.isArray(snaps) ? snaps : []).forEach((s) => {
    const age = t - dayNum(s && s.day);
    if (!Number.isFinite(age) || age < 25 || age > 45) return;
    if (!best || Math.abs(age - 30) < Math.abs(t - dayNum(best.day) - 30)) best = s;
  });
  return best ? { asOf: best.day, n: best.n, fol: best.fol, posted: best.posted } : null;
}

/* a nationality label for a brand row: plain text, short, nothing contact-like (same rule as the website list) */
const natLabel = (v) => {
  const t = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : "";
  return !t || /[@:\/]/.test(t) || /\d{7,}/.test(t.replace(/[\s\-().+]/g, "")) ? "" : t;
};

/* Add website-applicant rows the workspace does not hold. Pure. Same allow-list as every other row; handle compared without "@" and in lower case. */
function mergeConfirmed(rows, extra, fieldList) {
  const key = (v) => String(v || "").replace(/^@/, "").trim().toLowerCase();
  const have = new Set(rows.map((r) => key(r && r.handle)));
  const out = rows.slice();
  const ttOk = Array.isArray(fieldList) && fieldList.indexOf("tiktok") !== -1;
  (Array.isArray(extra) ? extra : []).forEach((a) => {
    if (!a || typeof a.handle !== "string" || !a.handle) return;
    if (have.has(key(a.handle))) {
      /* already a workspace row: it holds no TikTok data, so the applicant's account and count are added to that row (only these two fields) */
      const i = ttOk ? out.findIndex((r) => r && key(r.handle) === key(a.handle)) : -1;
      if (i !== -1) {
        const tp = ttPair(a.tiktok, a.tiktokFollowers), have = ttPair(out[i].tiktok, out[i].tiktokFollowers), add = {};
        if (!have.tiktok && tp.tiktok) add.tiktok = tp.tiktok;
        if (!have.tiktokFollowers && tp.tiktokFollowers) add.tiktokFollowers = tp.tiktokFollowers;
        if (Object.keys(add).length) out[i] = Object.assign({}, out[i], add);
      }
      const youtubeUrl = fields.youtubeProfile(a.youtubeUrl || a.youtube);
      if (i !== -1 && youtubeUrl && !out[i].youtubeUrl) {
        const otherSns = Array.isArray(out[i].otherSns) ? out[i].otherSns.slice() : [];
        if (otherSns.indexOf("YouTube") === -1) otherSns.push("YouTube");
        out[i] = Object.assign({}, out[i], { youtubeUrl, otherSns });
      }
      return;
    }
    have.add(key(a.handle));
    const visit = /^\d{4}-\d{2}-\d{2}$/.test(String(a.visitDate || ""));
    out.push(pick({
      handle: a.handle, igUrl: a.igUrl || "", bucket: "confirmed",
      visitDate: visit ? a.visitDate : "", visitTime: visit && /^\d{1,2}:\d{2}$/.test(String(a.visitTime || "")) ? a.visitTime : "",
      people: visit ? 1 : 0, contentUrl: "", followers: Number(a.followers) > 0 ? Math.floor(Number(a.followers)) : 0, postedDate: "",
      otherSns: Array.isArray(a.otherSns) ? a.otherSns : [], contentTypes: Array.isArray(a.contentTypes) ? a.contentTypes : [], metrics: null, ageRange: "", nationality: natLabel(a.nationality),
      tiktok: ttPair(a.tiktok, a.tiktokFollowers).tiktok, tiktokFollowers: ttPair(a.tiktok, a.tiktokFollowers).tiktokFollowers,
      youtubeUrl: fields.youtubeProfile(a.youtubeUrl || a.youtube)
    }, fieldList));
  });
  return out;
}

/* region groups for the rows a brand is shown; creators with no nationality are not counted */
function regionsOf(rows) {
  const c = {};
  rows.forEach((r) => { if (r && r.nationality) { const k = fields.regionOf(r.nationality); c[k] = (c[k] || 0) + 1; } });
  return fields.regionGroups(c, true).map(([key, count]) => ({ key, count }));
}

function buildClientView(db, campaignId, h) {
  const got = collectItems(db, campaignId, h);
  if (!got) return null;
  const { cp, items } = got;
  const nowMs = typeof h.now === "function" ? h.now() : Date.now();
  const fieldsNow = rowFields(genderOnFor(h), natOnFor(h));
  const rows = items.map((it) => pick(Object.assign({}, it.row, {
    ageRange: creatorAge.storedAgeLabel(it.cr, nowMs),
    gender: clean(it.cr.gender, 30),
    nationality: natLabel(it.cr.nationality || it.p.nationality)
  }), fieldsNow));
  const counts = { confirmed: 0, waiting: 0, posted: 0, total: rows.length };
  rows.forEach((r) => { counts[r.bucket]++; });
  return {
    campaign: campaignCore(cp),
    counts: pick(counts, CLIENT_COUNT_FIELDS),
    regions: regionCounts(items, true),
    rows
  };
}

/* ---- link state ---------------------------------------------------- */
function linkStatus(link, nowMs) {
  if (!link) return "none";
  if (link.revokedAt) return "revoked";
  const t = Date.parse(link.expiresAt);
  if (!Number.isFinite(t) || t <= nowMs) return "expired";    /* unreadable date fails closed */
  return "active";
}

/* ---- factory -------------------------------------------------------
   deps: getMongoClient, MONGODB_DB, MONGODB_URI, loadWorkspaceDoc, loadWorkspaceDocRead (optional, read-only copy) (staff
   routes and Rebuild only), getWorkspaceRevision (revision number only),
   requireStaff, rateLimiter, clientIp, helpers {statusOf, visitSlot,
   contentUrl, safeUrl}, pageFile, ttlDays, now, log. */
function createClientViews(deps) {
  /* a read-only, revision-checked copy for lookups that only build a view (server/workspace-cache.js); falls back to the plain read */
  const readWorkspace = () => (deps.loadWorkspaceDocRead || deps.loadWorkspaceDoc)();
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const ttlDays = Math.min(365, Math.max(1, Math.floor(Number(deps.ttlDays)) || 90));
  /* the age range uses this clock; showGender is the Vively-only switch (default off) */
  const h = Object.assign({}, deps.helpers, { now, showGender: () => (typeof deps.showGender === "function" ? deps.showGender() === true : false),
    showNationality: () => (typeof deps.showNationality === "function" ? deps.showNationality() === true : false) });
  /* Vively-only switch BRAND_SHOW_CREATOR_METRICS (default ON; 0, false, off or no turn it off), handed in like showGender. Read on every request. */
  const metricsOn = () => { try { return typeof deps.showCreatorMetrics === "function" && deps.showCreatorMetrics() === true; } catch (e) { return false; } };
  /* Vively-only switch BRAND_SHOW_CREATOR_PICS (default ON; 0, false, off or no turn it off), same shape. Pictures also need the numbers switch. Read on every request. */
  const picsOn = () => { try { return typeof deps.showCreatorPics === "function" && deps.showCreatorPics() === true && typeof deps.creatorPics === "object" && deps.creatorPics !== null; } catch (e) { return false; } };
  const writeTimeoutMs = deps.writeTimeoutMs || 4000;

  const state = {
    attempts: 0, failures: 0,
    lastAttemptAt: null, lastOkAt: null, lastRevision: null,
    lastError: null, lastCounts: { links: 0, written: 0, removed: 0, failed: 0, deferred: 0, skipped: 0 }
  };

  let indexed = false;
  async function cols() {
    if (!deps.MONGODB_URI) return null;
    const client = await deps.getMongoClient();
    if (!client) return null;
    const d = client.db(deps.MONGODB_DB);
    const links = d.collection("client_links"), views = d.collection("client_views");
    if (!indexed) {
      indexed = true;
      try {
        /* one round trip for all four, not four in a row */
        await Promise.all([
          links.createIndex({ tokenHash: 1 }, { unique: true }),
          links.createIndex({ campaignId: 1 }, { unique: true }),
          d.collection("client_view_history").createIndex({ linkId: 1, campaignId: 1 }),
          d.collection("client_view_history").createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
        ]);
      } catch (e) { indexed = false; log.error("client_links index not ensured:", e && e.message); }
    }
    return { links, views, events: d.collection("client_link_events"), history: d.collection("client_view_history") };
  }

  /* One append-only row per change of who can see what, and per Copy (which reveals a link).
     Returns false when it could not be written; callers that must not proceed without a record stop. */
  async function record(c, req, row) {
    try {
      await c.events.insertOne(Object.assign({ at: new Date(now()).toISOString(), by: String((req && req.session && req.session.email) || "").slice(0, 120) }, row));
      return true;
    } catch (err) { log.error("client link event not written:", err && err.message); return false; }
  }
  const linkKey = () => { try { const k = deps.linkKey ? deps.linkKey() : null; return Buffer.isBuffer(k) && k.length === 32 ? k : null; } catch (e) { return null; } };

  /* One view write. The filter makes a slow older save unable to replace a
     newer view: when the stored builtRevision is higher, nothing matches and
     the upsert's insert hits the duplicate _id, which is ignored. Returns
     true when written, false when skipped because a newer view is there. */
  async function writeView(views, linkId, built, revision, savedAt, force, reset) {
    const doc = { campaignId: built.campaignId, builtRevision: revision, builtAt: new Date(now()).toISOString(),
      sourceSavedAt: savedAt || null, payload: { campaign: built.campaign, counts: built.counts, rows: built.rows, regions: built.regions || [] } };
    try {
      /* force (staff Rebuild): may replace a view of the SAME revision, but
         never a newer one (a save may have landed since Rebuild read the
         workspace). One upsert, so a failure leaves the previous copy. */
      /* reset (staff, explicit): the stored revision is AHEAD of the workspace
         (backup restore), so the revision guard is dropped for this one write. */
      const filter = reset ? { _id: linkId } : { _id: linkId, builtRevision: force ? { $lte: revision } : { $lt: revision } };
      await views.updateOne(filter, { $set: doc }, { upsert: true });
      return true;
    } catch (err) {
      if (err && err.code === 11000) return false;         /* a newer view is already there */
      throw err;
    }
  }

  /* one aggregate per link, campaign and day (counts only), the first rebuild of the day wins. Counted on the same rows the brand is shown: the workspace rows plus the
     website applicants Vively confirmed. A failure is logged and never fails the rebuild. */
  async function keepDaily(c, l, m, built) {
    try {
      let rs = Array.isArray(built.rows) ? built.rows : [];
      if (deps.confirmedApplicants) rs = mergeConfirmed(rs, await deps.confirmedApplicants(m.campaignId), CLIENT_ROW_FIELDS);
      const today = new Date(now()).toISOString().slice(0, 10), cur = statsOf(rs);
      await c.history.insertOne({ _id: String(l._id) + "|" + m.campaignId + "|" + today, linkId: String(l._id), campaignId: m.campaignId, day: today, n: cur.n, fol: cur.fol, posted: cur.posted, expireAt: new Date(now() + 400 * DAYMS) })
        .catch((e) => { if (!(e && e.code === 11000)) throw e; });
    } catch (e) { log.error("client daily aggregate not kept:", e && e.message); }
  }

  /* Rebuild every live link's view from `db` (the workspace as just saved,
     or as just read by Rebuild). Dead links lose their view. */
  async function rebuildFromDb(db, revision, savedAt, opts) {
    const c = await cols();
    if (!c) return { links: 0, written: 0, removed: 0, failed: 0, deferred: 0, skipped: 0, notConfigured: true };
    const reset = !!(opts && opts.reset), force = !!(opts && opts.force) || reset;
    const links = await c.links.find({}).toArray();
    const out = { links: links.length, written: 0, removed: 0, failed: 0, deferred: 0, skipped: 0, reset: 0 };
    const stale = [];
    /* pass 1: upsert every live view, one document at a time. Nothing is
       deleted here, so a failure midway cannot take a brand page down. */
    for (const l of links) {
      try {
        const live = linkStatus(l, now()) === "active";
        /* one view per OPEN campaign of the link; a locked campaign is never built */
        for (const m of membersOf(l)) {
          const vid = viewIdOf(l, m);
          const built = live && m.open ? buildClientView(db, m.campaignId, h) : null;
          if (!built) { stale.push({ _id: vid, dead: !live }); continue; }
          built.campaignId = m.campaignId;
          let ahead = false;
          if (reset) { const old = await c.views.findOne({ _id: vid }); ahead = !!(old && old.builtRevision > revision); }
          if (await writeView(c.views, vid, built, revision, savedAt, force, reset)) { out.written++; if (ahead) out.reset++; await keepDaily(c, l, m, built); }
          else out.skipped++;                               /* a newer view is already stored */
        }
      } catch (err) { out.failed++; }
    }
    /* pass 2: stale views go only after every upsert succeeded. (A revoked
       link is refused by resolveLink whether or not its copy is still here.) */
    /* A skip means this read of the workspace is older than a stored view, so
       "no longer buildable" may only be old news: keep every view then. */
    if (out.failed || out.skipped) { out.deferred = stale.length; return out; }
    for (const l of stale) {
      try { await c.views.deleteOne({ _id: l._id }); out.removed++; } catch (err) { out.failed++; continue; }
      /* a DEAD link's applicant list goes with its view; a merely locked campaign keeps it (hidden, not deleted).
         A failure here is not a failed rebuild. */
      if (l.dead && deps.onLinkGone) { try { await deps.onLinkGone(l._id); } catch (err) { log.error("Client views: applicant list not removed."); } }
    }
    return out;
  }

  const withTimeout = (p, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    if (t.unref) t.unref();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

  /* Called by the save path AFTER the compare-and-set write succeeded.
     Never throws and never rejects: a projection problem must not cost
     anyone their save. */
  async function afterSave(db, revision, savedAt) {
    state.attempts++; state.lastAttemptAt = new Date(now()).toISOString();
    try {
      if (!db || !Array.isArray(db.campaigns)) return;
      const r = await withTimeout(rebuildFromDb(db, revision, savedAt), writeTimeoutMs);
      state.lastCounts = { links: r.links, written: r.written, removed: r.removed, failed: r.failed, deferred: r.deferred || 0, skipped: r.skipped || 0 };
      if (r.failed) {
        state.failures++; state.lastError = r.failed + " view write(s) failed";
        log.error("Client views: %d of %d view write(s) failed; will retry on the next save.", r.failed, r.links);
      } else {
        state.lastOkAt = state.lastAttemptAt; state.lastRevision = revision; state.lastError = null;
      }
    } catch (err) {
      state.failures++;
      state.lastError = "projection failed (" + String((err && (err.code || err.name)) || "error").slice(0, 40) + ")";
      log.error("Client views: projection skipped on this save (%s).", state.lastError);
    }
  }

  /* The single decision point for "may this token read". Same null for
     unknown, revoked, expired and replaced. A passcode check would go here. */
  async function resolveLink(c, token) {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const want = sha256Hex(token);
    const link = await c.links.findOne({ tokenHash: want });
    if (!link || !digestEq(want, link.tokenHash)) return null;
    if (linkStatus(link, now()) !== "active") return null;
    return link;
  }

  /* ---- headers: the token is in the URL, so nothing may cache, frame,
     index or leak it through Referer. Set before the route runs. */
  function clientHeaders(req, res, next) {
    res.set({
      "Cache-Control": "no-store, max-age=0",
      "Pragma": "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; " +
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self'",     /* img-src 'self' and nothing else: no data:, blob:, https: or Instagram host (research/pm-next/337 section 5) */
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow"
    });
    next();
  }

  const readIp = deps.rateLimiter({ windowMs: 60000, max: 60 });
  const readTok = deps.rateLimiter({ windowMs: 60000, max: 30 });
  function limited(req, res) {
    const ok = readIp("c|" + deps.clientIp(req)) &&
      (!TOKEN_RE.test(String(req.params.token || "")) || readTok("c|" + sha256Hex(req.params.token).slice(0, 24)));
    if (ok) return false;
    res.set("Retry-After", "60");
    res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
    return true;
  }
  const NOT_FOUND = { error: "This link is not valid, or has been turned off." };

  function publicLink(l, view, wsRevision) {
    return {
      id: l._id, campaignId: l.campaignId, status: linkStatus(l, now()),
      createdAt: l.createdAt || null, expiresAt: l.expiresAt || null, revokedAt: l.revokedAt || null,
      lastOpenedAt: l.lastOpenedAt || null,
      /* which campaigns the link covers and whether each is open; Copy works only on links made with a recomputable token */
      campaigns: membersOf(l).map((m) => ({ campaignId: m.campaignId, name: m.name || "", open: !!m.open, primary: m.campaignId === l.campaignId,  })),
      copyable: !!l.tokenSeed,
      viewBuiltAt: view ? view.builtAt || null : null,
      viewRevision: view ? view.builtRevision : null,
      stale: linkStatus(l, now()) === "active" && Number.isFinite(wsRevision) &&
        (!view || !(view.builtRevision >= wsRevision))
    };
  }

  function mount(app) {
    /* ---------------- brand side (no staff session, no workspace) ---------------- */
    app.use("/api/client", clientHeaders);
    app.use("/c", clientHeaders);

    app.get("/api/client/:token", async (req, res) => {
      if (limited(req, res)) return;
      if (!deps.MONGODB_URI) return res.status(503).json({ error: "Not configured." });
      /* timing for the server log only: four numbers, never a token, a handle or a value (research/pm-next/395) */
      const tStart = Date.now();
      try {
        const c = await cols();
        const tCols = Date.now();
        const link = c && await resolveLink(c, req.params.token);
        const tLink = Date.now();
        if (!link) return res.status(404).json(NOT_FOUND);
        const ms = membersOf(link), m = pickMember(link, req.query.tab);
        if (!m) return res.status(404).json(NOT_FOUND);
        /* the tabs: a name and open/locked, nothing else (a legacy link names its one tab from its view) */
        const tabsFor = (fallback) => ms.map((x) => pick({ tab: x.tab, name: plainText(x.name, 100) || (x.tab === m.tab ? fallback : "") || "Campaign", open: !!x.open }, CLIENT_TAB_ITEM_FIELDS));
        /* LOCKED: nothing about the campaign is read, let alone sent. The check is on the link row,
           on every request, not on whether a stored copy happens to exist. */
        if (!m.open) return res.json({ ok: true, locked: true, tab: m.tab, tabs: tabsFor("") });
        const view = await c.views.findOne({ _id: viewIdOf(link, m) });
        if (!view || !view.payload) return res.status(404).json(NOT_FOUND);
        const tView = Date.now();
        const t = now();
        if (!link.lastOpenedAt || t - Date.parse(link.lastOpenedAt) > 60000) {
          c.links.updateOne({ _id: link._id }, { $set: { lastOpenedAt: new Date(t).toISOString() } })
            .catch(() => { /* a missed timestamp is not worth a failed page */ });
        }
        const p = view.payload;
        /* The four reads below do not depend on each other, so they start together instead of one after another (a quiet server
           paid one round trip for each). Each one is read fresh on every request, as before, and each failure is logged and skipped
           on its own: a failed read never fails the page, and never shows data the read did not return. */
        const soft = (fn, msg) => Promise.resolve().then(fn).catch((e) => { log.error(msg, e && e.message); return undefined; });
        const reachOn = metricsOn() && typeof deps.creatorReach === "function";
        const readBooked = deps.bookedVisits ? soft(() => deps.bookedVisits(m.campaignId), "booked visits not read:") : null;
        const readConfirmed = deps.confirmedApplicants ? soft(() => deps.confirmedApplicants(m.campaignId), "confirmed applicants not read:") : null;
        const readReach = reachOn ? soft(() => deps.creatorReach(), "creator reach not read:") : null;
        const readHistory = soft(() => c.history.find({ linkId: String(link._id), campaignId: m.campaignId }).toArray(), "client history not read:");
        /* visits creators booked on the website, for the creators on this brand's list only */
        let booked = [];
        if (readBooked) { const b = await readBooked; if (Array.isArray(b)) booked = b; }
        /* a view stored before regions existed has none: an empty list, not an error */
        let outRows = (Array.isArray(p.rows) ? p.rows : []).map((r) => { const o = pick(r || {}, rowFields(genderOnFor(h), natOnFor(h))); if ("ageRange" in o) o.ageRange = brandAge(o.ageRange); if ("tiktok" in o || "tiktokFollowers" in o) Object.assign(o, ttPair(o.tiktok, o.tiktokFollowers)); return o; });
        /* creators Vively confirmed on this brand's list who have no workspace record (website applicants): added as roster rows so
           Overview, Creators and Profiles agree with the choose list. A creator already in the workspace rows is not added twice. */
        if (readConfirmed) {
          try { const extra = await readConfirmed; if (extra !== undefined) outRows = mergeConfirmed(outRows, extra, rowFields(genderOnFor(h), natOnFor(h))); }
          catch (e) { log.error("confirmed applicants not read:", e && e.message); }
        }
        /* creators' own last-3-post numbers: only while the switch is on, from the staff-side store at read time (never from the stored copy),
           numbers only (engagement rate is parked: none is read or sent) */
        let reachAny = 0, picsAny = 0;
        if (readReach) {
          try {
            const list = await readReach;
            if (list === undefined) throw new Error("not read");
            const map = new Map((Array.isArray(list) ? list : []).filter((e) => e && typeof e.handle === "string").map((e) => [e.handle, e]));
            const a = reachLib.attachReach(outRows, map, new Date(now()).toISOString().slice(0, 10));
            outRows = a.rows; reachAny = a.any;
            /* picture KEYS (never addresses), same switch family and same freshness; the page asks for each one on its own request below */
            if (picsOn()) { const b = reachLib.attachPics(outRows, map, new Date(now()).toISOString().slice(0, 10)); outRows = b.rows; picsAny = b.any; }
          } catch (e) { if (!(e && e.message === "not read")) log.error("creator reach not read:", e && e.message); }
        }
        /* change against about a month ago, from our own daily aggregates (counts only, written when the view is rebuilt, never by this read).
           A failure just means no change figure. */
        let history = null;
        try {
          const today = new Date(now()).toISOString().slice(0, 10), snaps = await readHistory;
          if (snaps !== undefined) history = pickBaseline(snaps || [], today);
        } catch (e) { log.error("client history not read:", e && e.message); }
        const tEnd = Date.now();
        if (tEnd - tStart > 3000) log.error("Brand page slow: connect %d ms, link %d ms, view %d ms, other reads %d ms, total %d ms.", tCols - tStart, tLink - tCols, tView - tLink, tEnd - tView, tEnd - tStart);
        return res.json({ ok: true, updatedAt: view.builtAt || null,
          campaign: p.campaign, counts: p.counts,
          /* cut to the CURRENT allow-list on every read: a stored copy built while gender was on loses it the moment the switch is off */
          rows: outRows,
          /* switch on and the rows carry nationality: the groups are counted here from the rows the brand is shown (workspace and website creators together), with the 5-person rule */
          regions: natOnFor(h) && outRows.some((r) => r && r.nationality) ? regionsOf(outRows) : (Array.isArray(p.regions) ? p.regions : []).filter((g) => g && Number(g.count) >= fields.BRAND_MIN_GROUP),
          ...(genderOnFor(h) ? { showGender: true } : {}),
          ...(natOnFor(h) ? { showNationality: true } : {}),
          ...(history ? { history } : {}),
          ...(reachAny ? { showMetrics: true } : {}),
          ...(picsAny ? { showPics: true } : {}),
          ...(booked.length ? { booked } : {}), tab: m.tab, tabs: tabsFor(p.campaign && p.campaign.name) });
      } catch (err) {
        log.error("GET /api/client failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    });

    /* One creator picture, same origin (research/pm-next/337 section 4). EVERY failure answers the same plain 404, in the same words as
       an unknown link, so nobody can tell "no such picture" from "not yours": bad key shape, unknown or revoked or expired link, switch
       off, locked campaign, no such document, a creator who is not on one of THIS link's open campaigns, a key that is no longer the
       creator's current one, a reading that is no longer fresh. The check runs on every request; nothing is cached on the server. */
    const imgIp = deps.rateLimiter({ windowMs: 60000, max: 600 });
    const imgTok = deps.rateLimiter({ windowMs: 60000, max: 300 });     /* a page of 14 creators x 4 pictures is 56 requests; the data limit of 30 would block it */
    function imgLimited(req, res) {
      const ok = imgIp("ci|" + deps.clientIp(req)) &&
        (!TOKEN_RE.test(String(req.params.token || "")) || imgTok("ci|" + sha256Hex(req.params.token).slice(0, 24)));
      if (ok) return false;
      res.set("Retry-After", "60");
      res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
      return true;
    }
    app.get("/api/client/:token/img/:key", async (req, res) => {
      if (imgLimited(req, res)) return;
      const miss = () => res.status(404).json(NOT_FOUND);
      try {
        const key = String(req.params.key || "");
        if (!reachLib.KEY_RE.test(key)) return miss();
        if (!deps.MONGODB_URI || !metricsOn() || !picsOn() || typeof deps.creatorReach !== "function") return miss();
        const c = await cols();
        const link = c && await resolveLink(c, req.params.token);
        if (!link) return miss();
        /* the creators this link may see: real handles in the stored view rows of its OPEN campaigns */
        const mine = new Set();
        for (const m of membersOf(link)) {
          if (!m.open) continue;
          /* only the handles are needed here: ask the database for those, not the whole stored page (about 200 KB per campaign) */
          const view = await c.views.findOne({ _id: viewIdOf(link, m) }, { projection: { "payload.rows.handle": 1 } });
          ((view && view.payload && Array.isArray(view.payload.rows)) ? view.payload.rows : []).forEach((r) => {
            if (r && typeof r.handle === "string" && r.handle.charAt(0) === "@") mine.add(r.handle.slice(1).toLowerCase());
          });
          /* the same website applicants the page adds to its rows (mergeConfirmed): their pictures are this link's too */
          if (deps.confirmedApplicants) {
            try { (await deps.confirmedApplicants(m.campaignId) || []).forEach((a) => { if (a && typeof a.handle === "string" && a.handle.charAt(0) === "@") mine.add(a.handle.slice(1).toLowerCase()); }); }
            catch (e) { /* not readable: only the stored rows count, the request fails closed */ }
          }
        }
        if (!mine.size) return miss();
        const doc = await deps.creatorPics.get(key);
        if (!doc || typeof doc.handle !== "string" || !Buffer.isBuffer(doc.bytes) || !doc.bytes.length || !mine.has(doc.handle)) return miss();
        /* the key must still be the creator's CURRENT one, on a reading that is still fresh */
        /* this creator's reading only, when the store can give just that (the whole document holds every creator, up to 3000, and was read once per picture) */
        const list = typeof deps.creatorReachFor === "function" ? await deps.creatorReachFor(doc.handle) : await deps.creatorReach();
        const e = (Array.isArray(list) ? list : []).find((x) => x && x.handle === doc.handle);
        if (!e || !reachLib.entryFresh(e, new Date(now()).toISOString().slice(0, 10))) return miss();
        if (!(e.avatarKey === key || (Array.isArray(e.thumbKeys) && e.thumbKeys.indexOf(key) >= 0))) return miss();
        res.removeHeader("Pragma");                                     /* the page headers say no-cache; a short private cache is wanted here */
        res.set({ "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "private, max-age=300", "Content-Disposition": "inline", "Content-Length": String(doc.bytes.length) });
        res.status(200);
        return res.end(doc.bytes);
      } catch (err) {
        log.error("GET /api/client img failed.");                       /* no path (it holds the token), no key, no bytes */
        return miss();
      }
    });

    /* One audit row per Copy table / Download CSV on the brand door: kind, row count and time only, never a
       creator value. The page calls this BEFORE it builds the file and stops if it fails, as the team door does. */
    const exportLimit = deps.rateLimiter({ windowMs: 60000, max: 10 });
    app.post("/api/client/:token/selection/export-log", async (req, res) => {
      if (limited(req, res)) return;
      if (!exportLimit("cx|" + sha256Hex(String(req.params.token || "")).slice(0, 24) + "|" + deps.clientIp(req))) {
        res.set("Retry-After", "60");
        return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
      }
      if (!deps.MONGODB_URI) return res.status(503).json({ error: "Not configured." });
      try {
        const c = await cols();
        const link = c && await resolveLink(c, req.params.token);
        if (!link) return res.status(404).json(NOT_FOUND);
        const m = pickMember(link, req.query.tab);
        if (!m || !m.open) return res.status(404).json(NOT_FOUND);
        const b = req.body && typeof req.body === "object" ? req.body : {};
        const kind = b.kind === "csv" ? "csv" : b.kind === "copy" ? "copy" : "";
        const rows = Number.isInteger(b.rows) && b.rows >= 0 && b.rows <= 100000 ? b.rows : -1;
        if (!kind || rows < 0) return res.status(400).json({ error: "Say how the table left and how many rows." });
        const ok = await record(c, req, { action: "brand_export", linkId: link._id, campaignId: m.campaignId, kind, rows });
        return ok ? res.json({ ok: true }) : res.status(502).json({ error: "Could not record the export." });
      } catch (err) {
        log.error("POST /api/client export-log failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    });

    app.get("/c/:token", (req, res) => { res.sendFile(deps.pageFile); });

    /* ---------------- staff side ---------------- */
    /* create and regenerate carry the raw token: nothing may cache them */
    app.use("/api/client-links", (req, res, next) => {
      res.set({ "Cache-Control": "no-store, max-age=0", "Pragma": "no-cache" });
      next();
    });
    const needDb = (res) => {
      if (deps.MONGODB_URI) return false;
      res.status(503).json({ error: "Database not configured on the server yet." });
      return true;
    };

    app.get("/api/client-links", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const c = await cols();
        const links = await c.links.find({}).toArray();
        const wsRev = await deps.getWorkspaceRevision();
        const out = [];
        for (const l of links) out.push(publicLink(l, await c.views.findOne({ _id: l._id }), wsRev));
        return res.json({ ok: true, ttlDays, workspaceRevision: wsRev, projection: { ...state }, links: out });
      } catch (err) {
        log.error("GET /api/client-links failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    }));

    app.get("/api/client-links/status", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const wsRev = await deps.getWorkspaceRevision();
        const c = await cols();
        const links = await c.links.find({}).toArray();
        const rows = [];
        for (const l of links) {
          if (linkStatus(l, now()) !== "active") continue;
          const v = await c.views.findOne({ _id: l._id });
          rows.push({ id: l._id, builtRevision: v ? v.builtRevision : null, builtAt: v ? v.builtAt : null,
            stale: !v || !(v.builtRevision >= wsRev) });
        }
        const ahead = rows.filter((r) => Number.isFinite(r.builtRevision) && Number.isFinite(wsRev) && r.builtRevision > wsRev).length;
        return res.json({ ok: true, workspaceRevision: wsRev, projection: { ...state },
          staleCount: rows.filter((r) => r.stale).length, aheadCount: ahead,
          note: ahead ? ahead + " view(s) are ahead of the workspace revision (usually after a backup restore). Plain Rebuild skips them. API only: POST /api/client-links/rebuild with {\"resetRevision\": true} rewrites them from the current workspace." : null,
          links: rows });
      } catch (err) {
        log.error("GET /api/client-links/status failed:", err && err.message);
        return res.status(502).json({ error: "Could not reach the database." });
      }
    }));

    /* One change at a time for one campaign, so "Create link" cannot slip in while the same campaign
       is being moved and leave it on two links. Held in this process: the dashboard runs as one. */
    const claimed = new Set();
    async function claim(res, cid, run) {
      if (claimed.has(cid)) return res.status(409).json({ error: "That campaign is being changed right now. Try again in a moment." });
      claimed.add(cid);
      try { return await run(); } finally { claimed.delete(cid); }
    }

    /* mint (create, or re-issue for a campaign that already has a row) */
    async function issue(req, res, existing) {
      const c = await cols();
      const doc = await readWorkspace();
      const campaignId = existing ? existing.campaignId : clean(req.body && req.body.campaignId, 120);
      if (!campaignId) return res.status(400).json({ error: "Pick a campaign." });
      const built = buildClientView((doc && doc.db) || {}, campaignId, h);
      if (!built) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
      built.campaignId = campaignId;
      const nowIso = new Date(now()).toISOString();
      const expiresAt = new Date(now() + ttlDays * DAY).toISOString();
      /* a new campaign starts LOCKED: the team opens it when it is ready (or says open:true here) */
      const startOpen = !existing && req.body && req.body.open === true;
      const key = linkKey();
      const id = existing ? existing._id : newLinkId();
      const seed = key ? newSeed() : "";
      const token = (key && deriveToken(key, id, seed)) || newToken();
      const derivable = !!(key && seed && token === deriveToken(key, id, seed));
      let link;
      if (existing) {
        /* the seed is replaced (or cleared when there is no key), so the old token and the old Copy both stop */
        await c.links.updateOne({ _id: existing._id }, { $set: { tokenHash: sha256Hex(token), tokenSeed: derivable ? seed : null, rotatedAt: nowIso,
          expiresAt, revokedAt: null, lastOpenedAt: null } });
        link = Object.assign({}, existing, { tokenHash: sha256Hex(token), tokenSeed: derivable ? seed : null, rotatedAt: nowIso, expiresAt, revokedAt: null, lastOpenedAt: null });
      } else {
        link = { _id: id, tokenHash: sha256Hex(token), tokenSeed: derivable ? seed : null, campaignId, createdAt: nowIso, expiresAt,
          revokedAt: null, lastOpenedAt: null, mv: 0,
          campaigns: [{ campaignId, tab: newTab(), name: plainText(built.campaign.name, 100), open: startOpen, addedAt: nowIso }],
          createdBy: String((req.session && req.session.email) || "").slice(0, 120) };
        try { await c.links.insertOne(link); } catch (err) {
          if (err && err.code === 11000) return res.status(409).json({ error: "That campaign already has a link. Use Regenerate." });
          throw err;
        }
        await record(c, req, { action: "create", linkId: id, campaignId, open: startOpen });
      }
      if (existing) await record(c, req, { action: "regenerate", linkId: id });
      /* the copy is written now (for an OPEN campaign), so the first open is not empty. If this
         write fails the link exists and Rebuild now fills it in. A locked campaign has no copy at all. */
      let viewReady = true;
      const prim = membersOf(link).find((m) => m.campaignId === link.campaignId);
      try {
        /* a view for a re-issued link must replace the old one whatever its revision */
        await c.views.deleteOne({ _id: link._id });
        if (prim && prim.open) await writeView(c.views, link._id, built, Number((doc && doc.revision) || 0), doc && doc.savedAt);
      } catch (err) { viewReady = false; log.error("Client views: first view write failed."); }
      return res.json({ ok: true, token, path: "/c/" + token, viewReady, copyable: derivable,
        link: publicLink(link, null, NaN) });
    }

    app.post("/api/client-links", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const c = await cols();
        const cid = clean(req.body && req.body.campaignId, 120);
        if (!cid) return await issue(req, res, null);
        return await claim(res, cid, async () => {
          if (await c.links.findOne({ campaignId: cid }) || await holderOf(c, cid)) {
            return res.status(409).json({ error: "That campaign already has a link. Use Regenerate." });
          }
          return await issue(req, res, null);
        });
      } catch (err) {
        log.error("POST /api/client-links failed:", err && err.message);
        return res.status(502).json({ error: "Could not create the link." });
      }
    }));

    const byId = async (req, res) => {
      const id = String(req.params.id || "");
      if (!LINK_ID_RE.test(id)) { res.status(404).json({ error: "No such link." }); return null; }
      const c = await cols();
      const l = await c.links.findOne({ _id: id });
      if (!l) { res.status(404).json({ error: "No such link." }); return null; }
      return { c, l };
    };

    app.post("/api/client-links/:id/regenerate", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const f = await byId(req, res);
        if (!f) return;
        return await issue(req, res, f.l);
      } catch (err) {
        log.error("POST /api/client-links regenerate failed:", err && err.message);
        return res.status(502).json({ error: "Could not regenerate the link." });
      }
    }));

    /* revoke: the link row says revoked (checked on every request) AND the
       brand copy is deleted, so neither path can serve it. */
    app.post("/api/client-links/:id/revoke", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const f = await byId(req, res);
        if (!f) return;
        if (!f.l.revokedAt) await f.c.links.updateOne({ _id: f.l._id }, { $set: { revokedAt: new Date(now()).toISOString() } });
        for (const m of membersOf(f.l)) {
          const vid = viewIdOf(f.l, m);
          await f.c.views.deleteOne({ _id: vid });
          if (deps.onLinkGone) { try { await deps.onLinkGone(vid); } catch (err) { log.error("Client views: applicant list not removed."); } }
        }
        await record(f.c, req, { action: "revoke", linkId: f.l._id });
        return res.json({ ok: true });
      } catch (err) {
        log.error("POST /api/client-links revoke failed:", err && err.message);
        return res.status(502).json({ error: "Could not revoke the link." });
      }
    }));

    /* ---- Copy link at any time ----
       Recomputes the token (see the top of this file) and checks it against the stored hash.
       A record is written FIRST: revealing a bearer link leaves a trace, and no trace means no link. */
    app.post("/api/client-links/:id/copy", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const f = await byId(req, res);
        if (!f) return;
        const l = f.l;
        if (linkStatus(l, now()) !== "active") return res.status(409).json({ ok: false, code: "inactive", error: "This link is turned off or has expired. Regenerate it to get a working link." });
        const key = linkKey();
        if (!key) return res.status(409).json({ ok: false, code: "no_key", error: "Copy is not available on this server yet (its sign-in key is not set). Regenerate shows a new link once." });
        const token = l.tokenSeed ? deriveToken(key, l._id, l.tokenSeed) : "";
        if (!token || !digestEq(sha256Hex(token), l.tokenHash)) {
          return res.status(409).json({ ok: false, code: "regenerate", error: "This link was made before Copy existed (or the server key changed). Regenerate it once; after that Copy works any time." });
        }
        if (!await record(f.c, req, { action: "copy", linkId: l._id })) return res.status(502).json({ error: "The copy could not be recorded, so no link was shown. Try again." });
        return res.json({ ok: true, token, path: "/c/" + token });
      } catch (err) {
        log.error("POST /api/client-links copy failed:", err && err.message);
        return res.status(502).json({ error: "Could not copy the link." });
      }
    }));

    /* ---- which campaigns a link covers, and which are open ---- */
    const holderOf = async (c, cid) => {
      const all = await c.links.find({}).toArray();
      return all.find((x) => membersOf(x).some((m) => m.campaignId === cid)) || null;
    };
    /* the members list is replaced as a whole, guarded by a counter, so two staff changing two
       campaigns at once cannot overwrite each other */
    async function saveMembers(c, l, members) {
      const filter = { _id: l._id, mv: l.mv === undefined ? { $exists: false } : l.mv };
      const r = await c.links.updateOne(filter, { $set: { campaigns: members }, $inc: { mv: 1 } });
      return !!(r && r.matchedCount === 1);
    }
    const CID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
    const strictBody = (req, keys) => {
      const b = req.body;
      return b && typeof b === "object" && !Array.isArray(b) && Object.keys(b).every((k) => keys.indexOf(k) !== -1) ? b : null;
    };
    const conflictMsg = { error: "This link was changed by someone else just now. Reload and try again." };

    /* Open or lock one campaign of a link. Audited first. Locking deletes the stored copy at once. */
    app.post("/api/client-links/:id/open", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const f = await byId(req, res); if (!f) return;
        const b = strictBody(req, ["campaignId", "open"]);
        if (!b || typeof b.open !== "boolean" || typeof b.campaignId !== "string" || !CID_RE.test(b.campaignId)) return res.status(400).json({ error: "That request was not understood." });
        const ms = membersOf(f.l), m = ms.find((x) => x.campaignId === b.campaignId);
        if (!m) return res.status(404).json({ error: "That campaign is not on this link." });
        if (m.open === b.open) return res.json({ ok: true, unchanged: true, open: m.open });
        let built = null, doc = null;
        if (b.open) {
          doc = await readWorkspace();
          built = buildClientView((doc && doc.db) || {}, b.campaignId, h);
          if (!built) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
          built.campaignId = b.campaignId;
        }
        if (!await record(f.c, req, { action: b.open ? "open" : "lock", linkId: f.l._id, campaignId: b.campaignId })) {
          return res.status(502).json({ error: "The change could not be recorded, so nothing was changed. Try again." });
        }
        const next = ms.map((x) => (x === m ? Object.assign({}, x, { open: b.open, name: built ? plainText(built.campaign.name, 100) : x.name, tab: x.tab || LEGACY_TAB }) : x));
        if (!await saveMembers(f.c, f.l, next)) return res.status(409).json(conflictMsg);
        const vid = viewIdOf(f.l, m);
        let viewReady = true;
        try {
          if (b.open) { await f.c.views.deleteOne({ _id: vid }); await writeView(f.c.views, vid, built, Number((doc && doc.revision) || 0), doc && doc.savedAt); }
          else await f.c.views.deleteOne({ _id: vid });
        } catch (err) { viewReady = false; log.error("Client views: view write after open/lock failed."); }
        /* when locking, a failed delete changes nothing for the brand: the read route checks `open` on every request */
        return res.json({ ok: true, open: b.open, viewReady });
      } catch (err) {
        log.error("POST /api/client-links open failed:", err && err.message);
        return res.status(502).json({ error: "Could not change the campaign." });
      }
    }));

    /* MOVE: a campaign with its own link becomes a tab of the kept link `t`. Order matters:
         1. the old row is deleted first, so the old link stops and the campaign is never on two;
         2. the brand list and choices are copied to the new id, and the view is written;
         3. the campaign is added to the kept link.
       A failure in 2 or 3 puts the old row back. The kept link is only touched by step 3. */
    async function moveMember(req, res, f, src, built, doc, info) {
      const cid = built.campaignId, sm = membersOf(src)[0];
      const fromRid = viewIdOf(src, sm), toRid = f.l._id + ":" + cid;
      /* a turned-off or expired link showed nothing, so its campaign arrives locked */
      const open = !!sm.open && linkStatus(src, now()) === "active";
      const row = Object.assign({ linkId: f.l._id, fromLinkId: src._id, campaignId: cid, open }, info);
      if (!await record(f.c, req, Object.assign({ action: "move_campaign" }, row))) return res.status(502).json({ error: "The change could not be recorded, so nothing was changed. Try again." });
      const gone = await f.c.links.deleteOne({ _id: src._id, mv: src.mv === undefined ? { $exists: false } : src.mv });
      if (!gone || gone.deletedCount !== 1) return res.status(409).json(conflictMsg);
      let copied = false;
      const onKept = async () => { const l = await f.c.links.findOne({ _id: f.l._id }); return !!l && membersOf(l).some((m) => m.campaignId === cid); };
      try {
        await deps.onMove(fromRid, toRid, { linkId: f.l._id, keySalt: src.keySalt || null });
        copied = true;
        await f.c.views.deleteOne({ _id: toRid });
        if (open) await writeView(f.c.views, toRid, built, Number((doc && doc.revision) || 0), doc && doc.savedAt);
        const added = { campaignId: cid, tab: newTab(), name: plainText(built.campaign.name, 100), open, addedAt: new Date(now()).toISOString() };
        if (!await saveMembers(f.c, f.l, membersOf(f.l).concat([added]))) throw new Error("kept link changed");
      } catch (err) {
        log.error("Client links: move failed:", err && err.message);
        let landed = false;
        try { landed = await onKept(); } catch (e) { /* treated as not moved */ }
        if (!landed) {
          try { await f.c.links.insertOne(src); } catch (e) {
            log.error("Client links: old link row not restored:", e && e.message);
            await record(f.c, req, Object.assign({ action: "move_failed", restored: false, copied }, row));
            const lost = "The move failed and the old link could not be put back. The old link no longer works and this campaign is on no link. ";
            return res.status(502).json({ code: "move_unrestored", copied, error: lost + (copied
              ? "Add it to the kept link again; the creators sent and the brand's choices are kept."
              : "Do not add it again yet: the brand's choices may not have been copied. Ask engineering to restore them (old link id " + src._id + ").") });
          }
          try { await f.c.views.deleteOne({ _id: toRid }); } catch (e) { /* an unused copy */ }
          await record(f.c, req, Object.assign({ action: "move_failed", restored: true }, row));
          return res.status(502).json({ error: "The move did not happen. Both links are as they were. Try again." });
        }
      }
      try { await f.c.views.deleteOne({ _id: fromRid }); if (deps.onLinkGone) await deps.onLinkGone(fromRid); } catch (err) { log.error("Client views: old copy not removed."); }
      return res.json({ ok: true, added: true, moved: true, open });
    }

    /* Add a campaign to a link (locked), move one over from its own link, or take one off.
       The primary campaign cannot be removed: turn the link off instead. A campaign belongs to
       at most one link, and only to a link of its own brand. */
    app.post("/api/client-links/:id/campaigns", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const f = await byId(req, res); if (!f) return;
        const b = strictBody(req, ["campaignId", "remove", "move", "confirmBrands"]);
        const flag = (v) => v === undefined || typeof v === "boolean";
        const cb = b && b.confirmBrands;
        const cbOk = cb === undefined || (!!cb && typeof cb === "object" && !Array.isArray(cb) && Object.keys(cb).length === 2 && typeof cb.linkBrand === "string" && typeof cb.campaignBrand === "string");
        if (!b || typeof b.campaignId !== "string" || !CID_RE.test(b.campaignId) || !flag(b.remove) || !flag(b.move) || !cbOk) return res.status(400).json({ error: "That request was not understood." });
        const ms = membersOf(f.l);
        if (b.remove === true) {
          const m = ms.find((x) => x.campaignId === b.campaignId);
          if (!m) return res.status(404).json({ error: "That campaign is not on this link." });
          if (m.campaignId === f.l.campaignId) return res.status(400).json({ error: "The first campaign of a link cannot be taken off. Turn the link off instead." });
          if (!await record(f.c, req, { action: "remove_campaign", linkId: f.l._id, campaignId: b.campaignId })) return res.status(502).json({ error: "The change could not be recorded, so nothing was changed. Try again." });
          if (!await saveMembers(f.c, f.l, ms.filter((x) => x !== m))) return res.status(409).json(conflictMsg);
          const vid = viewIdOf(f.l, m);
          try { await f.c.views.deleteOne({ _id: vid }); if (deps.onLinkGone) await deps.onLinkGone(vid); } catch (err) { log.error("Client views: copy not removed."); }
          return res.json({ ok: true, removed: true });
        }
        if (ms.some((x) => x.campaignId === b.campaignId)) return res.json({ ok: true, unchanged: true });
        return await claim(res, b.campaignId, async () => {
        const src = await holderOf(f.c, b.campaignId);
        if (src && b.move !== true) return res.status(409).json({ code: "on_other_link", error: "That campaign is already on a brand link. Use Move in Setup, Partners." });
        if (src && membersOf(src).length > 1) return res.status(409).json({ code: "shared_link", error: "That campaign shares its link with other campaigns, so it cannot be moved. Nothing was changed." });
        if (src && linkStatus(f.l, now()) !== "active") return res.status(409).json({ code: "inactive", error: "The link you are moving onto is turned off or has expired. Regenerate it first." });
        if (src && !deps.onMove) return res.status(503).json({ error: "Moving is not available on this server." });
        const doc = await readWorkspace();
        const built = buildClientView((doc && doc.db) || {}, b.campaignId, h);
        if (!built) return res.status(404).json({ error: "That campaign was not found, or its id is not unique." });
        built.campaignId = b.campaignId;
        const brandOf = (id) => { const cp = (((doc && doc.db) || {}).campaigns || []).find((x) => x && x.id === id); return cp ? clean(cp.brand, 100) : ""; };
        const chk = linkBrandCheck(f.l, b.campaignId, brandOf);
        const named = (v) => (v ? '"' + v + '"' : "(no brand name)");
        if (chk.verdict === "different") {
          return res.status(409).json({ code: "other_brand", linkBrand: chk.linkBrand, campaignBrand: chk.campaignBrand,
            error: "Different brands: this link is for " + named(chk.linkBrand) + " and the campaign is for " + named(chk.campaignBrand) + ". Nothing was changed. If they are one brand, make the brand name the same on the campaigns first." });
        }
        const confirmed = chk.verdict === "unsure" && !!cb && cb.linkBrand === chk.linkBrand && cb.campaignBrand === chk.campaignBrand;
        if (chk.verdict === "unsure" && !confirmed) {
          return res.status(409).json({ code: "confirm_brand", linkBrand: chk.linkBrand, campaignBrand: chk.campaignBrand,
            error: "Check the brand: this link is for " + named(chk.linkBrand) + " and the campaign is for " + named(chk.campaignBrand) + ". Continue only if they are the same brand. Whoever holds the link will see this campaign's name at once (as a locked tab), and its creators once you open it." });
        }
        const info = { linkBrand: chk.linkBrand, campaignBrand: chk.campaignBrand, brandConfirmed: confirmed };
        if (src) return await moveMember(req, res, f, src, built, doc, info);
        if (!await record(f.c, req, Object.assign({ action: "add_campaign", linkId: f.l._id, campaignId: b.campaignId }, info))) return res.status(502).json({ error: "The change could not be recorded, so nothing was changed. Try again." });
        const added = { campaignId: b.campaignId, tab: newTab(), name: plainText(built.campaign.name, 100), open: false, addedAt: new Date(now()).toISOString() };
        if (!await saveMembers(f.c, f.l, ms.concat([added]))) return res.status(409).json(conflictMsg);
        return res.json({ ok: true, added: true, open: false });
        });
      } catch (err) {
        log.error("POST /api/client-links campaigns failed:", err && err.message);
        return res.status(502).json({ error: "Could not change the link." });
      }
    }));

    /* staff-only backfill: read the workspace once and rebuild every view */
    app.post("/api/client-links/rebuild", deps.requireStaff(async (req, res) => {
      if (needDb(res)) return;
      try {
        const doc = await deps.loadWorkspaceDoc();
        if (!doc || !doc.db) return res.status(404).json({ error: "No workspace to read yet." });
        const rev = Number(doc.revision || 0);
        const t0 = new Date(now()).toISOString();
        const c = await cols();
        /* force: a rebuild may replace a same-revision view. Each view is one
           upsert and nothing is cleared first, so a failure keeps the old copy. */
        const reset = !!(req.body && req.body.resetRevision === true);   /* strict true; default unchanged */
        const r = await rebuildFromDb(doc.db, rev, doc.savedAt, { force: true, reset });
        state.attempts++; state.lastAttemptAt = t0;
        state.lastCounts = { links: r.links, written: r.written, removed: r.removed, failed: r.failed, deferred: r.deferred || 0, skipped: r.skipped || 0 };
        if (r.failed) { state.failures++; state.lastError = r.failed + " view write(s) failed"; }
        else {
          state.lastOkAt = t0; state.lastError = null;
          if (!r.skipped) state.lastRevision = rev;          /* skipped: newer views exist, keep the higher mark */
        }
        return res.json({ ok: !r.failed, ...state.lastCounts, error: state.lastError,
          ...(reset ? { resetRevision: true, reset: r.reset || 0 } : {}),
          note: r.skipped ? r.skipped + " view(s) left as they were: a newer save is already shown. Press Rebuild now again. If this repeats and the status shows views ahead of the workspace (after a backup restore), ask engineering to run Rebuild with resetRevision." : null });
      } catch (err) {
        log.error("POST /api/client-links/rebuild failed:", err && err.message);
        return res.status(502).json({ error: "Could not rebuild." });
      }
    }));
  }

  /* The lower-case handles of every real creator on an OPEN campaign of a link that is still active. The staff-side sync fetches
     pictures only for these (research/pm-next/337 section 3). Handles only, no tokens and no row data. */
  async function activeHandles() {
    const c = await cols();
    const out = new Set();
    if (!c) return out;
    for (const l of await c.links.find({}).toArray()) {
      if (linkStatus(l, now()) !== "active") continue;
      for (const m of membersOf(l)) {
        if (!m.open) continue;
        const view = await c.views.findOne({ _id: viewIdOf(l, m) });
        ((view && view.payload && Array.isArray(view.payload.rows)) ? view.payload.rows : []).forEach((r) => {
          if (r && typeof r.handle === "string" && r.handle.charAt(0) === "@") out.add(r.handle.slice(1).toLowerCase());
        });
        /* website applicants Vively confirmed on this brand's list: the page lists them (mergeConfirmed), so their pictures are fetched too */
        if (deps.confirmedApplicants) {
          try { (await deps.confirmedApplicants(m.campaignId) || []).forEach((a) => { if (a && typeof a.handle === "string" && a.handle.charAt(0) === "@") out.add(a.handle.slice(1).toLowerCase()); }); }
          catch (e) { /* not readable this run: the next run tries again */ }
        }
      }
    }
    return out;
  }

  return { mount, afterSave, rebuildFromDb, resolveLink, state, clientHeaders, collections: cols, activeHandles };
}

module.exports = {
  createClientViews, buildClientView, mergeConfirmed, statsOf, pickBaseline, regionsOf, natLabel, CLIENT_NATIONALITY_FIELD, linkStatus, sha256Hex,
  brandMatch, linkBrandCheck, collectItems, campaignCore, regionCounts, campaignType, igHandle, ttHandle, ttFollowers, ttPair, ttFromText, ttPairOf, plainText, isoDay, clean,
  membersOf, viewIdOf, pickMember, deriveToken, TAB_RE, LEGACY_TAB, CLIENT_TAB_FIELDS, CLIENT_TAB_ITEM_FIELDS,
  ageRangeOf, rowFields, CLIENT_GENDER_FIELD,
  CLIENT_ROW_FIELDS, CLIENT_CAMPAIGN_FIELDS, CLIENT_COUNT_FIELDS, CLIENT_REGION_FIELDS, CLIENT_TOP_FIELDS,
  BUCKET_BY_STATUS_EN, CAMPAIGN_BUCKET, TOKEN_RE
};
