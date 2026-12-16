/* Website section: "Brand forms". Reads the ONE sheet that collects the brand
   application form and turns a response into a PREFILL for the campaign editor.
   It never creates or changes a campaign; the person presses Save draft there.

     GET  /api/website/brand-forms   the responses, newest first
     POST /api/website/brand-forms   { action: claim | release | attach, id }
                                     remembers which responses became a draft

   Rules:
     - mounted by website-api.js behind the same two guards (staff, then
       WEBSITE_SECTION_EMAILS);
     - read only on Google's side (spreadsheets.readonly), one spreadsheet id
       from BRAND_FORM_SHEET, shared with the server's service account;
     - columns are found by how their header text STARTS; only those columns
       are ever requested, so anything else in the sheet (contacts, new
       questions) never reaches this server;
     - nothing is invented: what the form does not give stays blank;
     - sample mode (WEBSITE_API_MOCK, ignored in production) uses made-up rows. */

"use strict";

const crypto = require("crypto");
const { makeSheetsClient, parseSpreadsheetId } = require("./sheets-client.js");
const mock = require("./website-mock.js");

const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 200;            /* newest responses shown */
const MAX_CELL = 5000;
const MAX_TABS = 5;
/* the tab holding the English translation of the same responses (lower case,
   matched ignoring case). Change here if the tab is renamed. */
/* The two tabs are picked by their sheet id (the gid in the tab's address). Not
   secret. BRAND_FORM_ORIGINAL_GID / BRAND_FORM_ENGLISH_GID override them; set one to
   "none" to switch the gid choice off. Header scanning and the tab name are only
   the fallback when a gid tab does not exist. */
const ORIGINAL_TAB_GID = 1102178768;
const ENGLISH_TAB_GID = 807184997;
const ENGLISH_TABS = ["form response english", "form responses english"];
const CACHE_MS = 60 * 1000;
const FRESH_GAP_MS = 5 * 1000;
const TIMEOUT_MS = 8000;

/* key, the header patterns that count (spaces ignored), and the name shown to staff */
const COLUMNS = [
  ["timestamp", [/^timestamp/, /^타임스탬프/], "Timestamp"],
  ["brand", [/^브랜드\/업체명/], "브랜드/업체명"],
  ["type", [/^캠페인유형/], "캠페인 유형"],
  ["collab", [/^공동작업자/], "공동 작업자 계정"],
  ["secondary", [/2차활용/], "2차 활용"],
  ["price", [/^가격/, /대략적인가격/], "가격"],
  ["url", [/상세페이지url/], "상세 페이지 URL"],
  ["intro", [/^한줄소개/, /서비스한줄소개/], "한줄 소개"],
  ["usp", [/셀링포인트/], "핵심 셀링 포인트"],
  ["platform", [/^희망플랫폼/], "희망 플랫폼"],
  ["market", [/^타겟국가\/시장/], "타겟 국가 / 시장"],
  ["country", [/^타겟국가(?!\/)/], "타겟 국가"],
  ["content", [/^필수콘텐츠형태/], "필수 콘텐츠 형태"],
  ["hashtags", [/^(필수)?해시태그/], "해시태그"],
  ["mentions", [/^필수언급/, /필수언급포인트/], "필수 언급"],
  ["freedom", [/^(제작)?자율도/], "자율도"],
  ["shipper", [/배송(담당)?주체/], "배송 주체"],
  ["address", [/^방문주소/, /방문할.{0,12}주소/], "방문 주소"],
  ["links", [/^참고(링크|파일)/], "참고 링크"],
  ["kpi", [/^kpi/, /\(kpi\)/], "KPI"],
  ["request", [/^추가요청/], "추가 요청"]
];
/* extra header patterns, used on the English tab only (headers there may be English or Korean) */
const ENGLISH_PATTERNS = {
  collab: [/collaborator/, /^co-?worker/],
  price: [/^price/, /^(approximate|rough|estimated)price/],
  intro: [/^one-?line/, /^(service|product|brand)?(intro|introduction)/],
  usp: [/sellingpoint/, /\busp\b/],
  country: [/^targetcountr(y|ies)(?!\/)/],
  market: [/^targetcountr(y|ies)\/market/],
  hashtags: [/^(required|mandatory)?hashtag/],
  mentions: [/^(required|mandatory)?(mention|keypoint)/],
  freedom: [/^(creative|production)?(freedom|autonomy)/],
  shipper: [/(shipping|delivery)(party|entity|subject|responsib)/, /whoships/],
  address: [/^(visit(ing)?)?address/, /addresstovisit/],
  links: [/^reference(link|file)/],
  kpi: [/^kpi/, /\(kpi\)/],
  request: [/^(additional|extra)request/],
  brand: [/^brand\/(company|business)/, /^(brand|company|business)name/]
};
/* the free-text answers that may be taken from the English tab. Everything else
   (brand, type, secondary use, platform, content format, url) stays original,
   because the ids and the classifying code depend on the original wording. */
const ENGLISH_KEYS = Object.keys(ENGLISH_PATTERNS).filter((k) => k !== "brand");
const REQUIRED = ["timestamp", "brand", "type", "intro", "platform"];
/* a header naming a person or a contact detail is never read, however it starts.
   Plain 이름 or 대표 inside a question (제품 이름, 대표 제품) is left alone. */
const CONTACT_HEADER = new RegExp([
  "연락처|담당(?!\\s*주체\\s*$)|배송.*이름|전화|휴대|핸드폰|메일|사업자|계좌",
  "성함|성명|대표자|대표님|대표\\s*(이름|번호)|(신청|작성)(자|하신\\s*분)?\\s*(의\\s*)?이름|^[\\s\\d.)*]*이름",
  "카카오\\s*(톡|id|아이디)|카톡|위챗|라인\\s*(id|아이디)|텔레그램|왓츠앱",
  "e-?mail|phone|contact|person\\s*in\\s*charge|manager|recipient|receiver|account\\s*number|business\\s*registration|representative|your\\s*name|full\\s*name|kakao|we\\s?chat|line\\s*id|whats\\s?app|telegram"
].join("|"), "i");

const normHeader = (h) => String(h || "").replace(/^\s*(?:\d+[.)]|Q\d+[.)]?|\*)\s*/i, "").replace(/\s+/g, "").toLowerCase();

/* header row -> { key: [column letters] } */
function mapColumns(headers, english) {
  const found = {};
  (headers || []).forEach((h, i) => {
    if (CONTACT_HEADER.test(String(h))) return;
    const n = normHeader(h);
    if (!n) return;
    const col = COLUMNS.find((c) => c[1].some((re) => re.test(n) || (english && (ENGLISH_PATTERNS[c[0]] || []).some((e) => e.test(n)))));
    if (!col) return;
    const list = found[col[0]] || (found[col[0]] = []);
    if (list.length < 3) list.push(letter(i));       /* a branching form can repeat a question */
  });
  return found;
}
function colIndex(l) { let n = 0; for (const ch of String(l)) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
function letter(i) {
  let n = i + 1, s = "";
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
const missingColumns = (found, keys) => COLUMNS.filter((c) => !found[c[0]] && (!keys || keys.indexOf(c[0]) !== -1)).map((c) => c[2]);

/* ---- one response -> editor prefill -------------------------------------- */

const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const tidy = (v) => String(v == null ? "" : v).replace(/\r\n?/g, "\n").replace(CONTROL_RE, " ").trim().slice(0, MAX_CELL);
const oneLine = (v) => v.replace(/\s+/g, " ").trim();
const lines = (v) => v.split("\n").map((s) => s.trim()).filter(Boolean);

/* "2026. 12. 14 오후 3:02:11", "12/14/2026 15:02:11", "2026-12-14 15:02" */
function parseStamp(raw) {
  const s = String(raw || "");
  let m = /(\d{4})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})/.exec(s), y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
    if (!m) return { day: "", sort: 0 };
    y = +m[3]; mo = +m[1]; d = +m[2];
  }
  const rest = s.slice(m.index + m[0].length);
  const t = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(rest);
  let h = t ? +t[1] : 0;
  if (/오후|PM/i.test(rest) && h < 12) h += 12;
  if (/오전|AM/i.test(rest) && h === 12) h = 0;
  const day = y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  return { day, sort: Date.UTC(y, mo - 1, d, h, t ? +t[2] : 0, t && t[3] ? +t[3] : 0) };
}

function httpsLinks(text) {
  const out = [];
  for (const raw of String(text).match(/https:\/\/[^\s<>"'`,]+/g) || []) {
    try {
      const u = new URL(raw.replace(/[).\]。]+$/, ""));
      if (!u.username && !u.password && u.href.length <= 1000) out.push(u.href);
    } catch (e) { /* not an address */ }
  }
  return out.slice(0, 10);
}

const PLATFORM_WORDS = [["Instagram", /instagram|인스타/i], ["TikTok", /tik\s?tok|틱톡/i], ["XHS", /xhs|xiaohongshu|샤오홍슈|小红书/i], ["Snapchat", /snapchat|스냅챗/i]];
function platforms(text) {
  const known = [], other = [];
  for (const part of String(text).split(/[,\/\n;+&|]| and /i).map((s) => s.trim()).filter(Boolean)) {
    const hits = PLATFORM_WORDS.filter((p) => p[1].test(part));
    if (!hits.length) other.push(part.slice(0, 60));
    for (const h of hits) if (known.indexOf(h[0]) === -1) known.push(h[0]);
  }
  return { known, other };
}

function experienceType(text) {
  const visit = /방문/.test(text), product = /택배|배송/.test(text);
  if (visit === product) return "";                    /* neither, or both: the person chooses */
  return visit ? "Offline Visit Needed" : "Online Only (No-visit)";
}

function contentType(text) {
  const reel = /릴스|릴즈|reel|숏폼/i.test(text), story = /스토리|story/i.test(text), image = /피드|이미지|사진|게시물|image|photo|feed/i.test(text);
  if (image) return reel || story ? "" : "Image/Static";
  if (reel && story) return "Reel & Story";
  return reel ? "Reel" : story ? "Story" : "";
}

/* words that suggest a health or functional claim; over-flagging is intended */
const CLAIM_RE = /탈모|발모|감소|효과|개선|치료|완화|예방|미백|주름|여드름|아토피|다이어트|체중|살\s?빠|부기|붓기|재생|항산화|면역|통증|염증|임상|의료|시술|hair ?loss|cure|treat|reduc|anti-?aging|anti-?wrinkle|whitening/gi;
const CONTACT_RE = /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}|01[016789][ .-]?\d{3,4}[ .-]?\d{4}|\+\d[\d ().-]{8,}\d/;

/* answers: { key: text } holding only allow-listed columns */
function toDraft(a) {
  const get = (k) => tidy(a[k]);
  const fields = {}, notes = {}, staff = [];
  const put = (name, value, max, note) => {
    if (!value || (Array.isArray(value) && !value.length)) return;
    if (typeof value === "string" && value.length > max) { value = value.slice(0, max); note = (note ? note + " " : "") + "Cut at " + max + " characters: check the sheet for the rest."; }
    fields[name] = value;
    if (note) notes[name] = note;
  };
  const tell = (label, text) => { if (text) staff.push({ label, text: String(text).slice(0, 2000) }); };

  const brand = oneLine(get("brand"));
  put("brand", brand, 200);
  put("title", brand, 200, "Only a suggestion: it is the brand name.");

  const typeText = oneLine(get("type")), type = experienceType(typeText);
  put("experienceType", type, 200);
  if (typeText && !type) tell("Campaign type (choose it yourself)", typeText);

  put("tagAccounts", get("collab"), 1000);

  const secondary = oneLine(get("secondary"));
  if (secondary) {
    const yes = /계획(이)?있/.test(secondary.replace(/\s+/g, ""));
    /* never ticked here: the website's question promises creators a bonus nobody has agreed to */
    if (yes) notes.applyQuestions = "The brand plans to reuse content. Secondary usage is left off: it offers creators a ₩50,000 bonus. Switch it on once someone has agreed to pay it.";
    tell("Secondary use (2차 활용)", secondary + (yes ? " (the brand plans to reuse content; the secondary usage question is off, you can switch it on)" : ""));
  }

  const price = oneLine(get("price"));
  if (price.length <= 100) put("budget", price, 100, "This is the form's price answer (가격). Check it is the reward, not the shop price.");
  else tell("Price (가격), too long for the budget field", price);

  const page = get("url"), link = httpsLinks(page)[0];
  put("referenceUrl", link || "", 1000);
  if (page && (!link || page !== link)) tell("Product page answer", page);

  put("description", [get("intro"), get("usp")].filter(Boolean).join("\n\n"), 5000);

  const p = platforms(get("platform"));
  put("platform", p.known.join("/"), 100);
  if (p.other.length) tell("Platforms the editor does not offer", p.other.join(", "));

  const country = oneLine(get("country")) || oneLine(get("market"));
  put("targetAudience", country ? [{ label: "Target country", value: country.slice(0, 300) }] : [], 0);
  if (type === "Online Only (No-visit)") put("location", country, 200);

  const contentText = oneLine(get("content")), content = contentType(contentText);
  put("contentType", content, 200);
  if (contentText && !content) tell("Content format (choose it yourself)", contentText);

  put("requiredHashtags", get("hashtags"), 1000);
  put("captionGuidelines", get("mentions"), 4000);
  put("guidelines", lines(get("freedom")).slice(0, 50).map((l) => l.slice(0, 500)), 0);
  put("shippingDetails", get("shipper"), 1000);
  put("venueAddress", oneLine(get("address")), 300);

  tell("Reference links (참고 링크)", get("links"));
  tell("KPI", get("kpi"));
  tell("Extra requests (추가 요청)", get("request"));

  const flags = {}, contact = [];
  for (const [name, value] of Object.entries(fields)) {
    if (name === "applyQuestions" || name === "referenceUrl") continue;
    const text = typeof value === "string" ? value : value.map((v) => (typeof v === "string" ? v : v.value)).join("\n");
    const words = Array.from(new Set((text.match(CLAIM_RE) || []).map((w) => w.toLowerCase())));
    if (words.length) flags[name] = words.slice(0, 6);
    if (CONTACT_RE.test(text)) contact.push(name);
  }

  /* what a campaign needs that the form does not give; never filled in here */
  const blank = ["category", "spots", "deadline", "imageUrl"];
  if (fields.experienceType !== "Online Only (No-visit)") blank.push("visitSlots");

  return { fields, notes, flags, contact, blank, staff, links: httpsLinks(get("links")) };
}

/* rows: [{ key: text }] in sheet order */
function toItems(rows) {
  return rows.map((a, i) => ({ a, i, stamp: parseStamp(a.timestamp) }))
    .filter((r) => tidy(r.a.brand) || tidy(r.a.timestamp))
    .sort((x, y) => y.stamp.sort - x.stamp.sort || y.i - x.i)
    .slice(0, MAX_ROWS)
    .map(({ a, stamp }) => {
      const draft = toDraft(a);
      if (a.__orig) {                                      /* health and contact checks also run on the original wording */
        const o = toDraft(a.__orig);
        for (const [k, w] of Object.entries(o.flags)) draft.flags[k] = Array.from(new Set((draft.flags[k] || []).concat(w))).slice(0, 12);
        draft.contact = Array.from(new Set(draft.contact.concat(o.contact)));
      }
      return {
        /* from the answer itself, not the row number, so re-sorting the sheet does not move the marks */
        id: crypto.createHash("sha256").update(tidy(a.timestamp) + "\n" + tidy(a.brand), "utf8").digest("hex").slice(0, 24),
        submittedDate: stamp.day || oneLine(tidy(a.timestamp)).slice(0, 40),
        brand: oneLine(tidy(a.brand)).slice(0, 200),
        type: oneLine(tidy(a.type)).slice(0, 100),
        platforms: oneLine(tidy(a.platform)).slice(0, 100),
        english: a.__en ? { fields: a.__en.slice(), of: ENGLISH_KEYS.length, byPosition: !!a.__pos } : undefined,
        draft
      };
    });
}

/* ---- the English tab ----------------------------------------------------- */

/* an empty cell, or a formula that has not finished or failed */
const BAD_CELL = /^\s*(#N\/A|#ERROR!?|#REF!?|#VALUE!?|loading\.\.\.|loading…)\s*$/i;
const usable = (v) => { const t = String(v == null ? "" : v).trim(); return t !== "" && !BAD_CELL.test(t); };

/* Strict timestamp for the join. Only these exact shapes are understood:
     2026. 12. 3 오후 3:30:00      2026-12-03 15:30[:00]      12/25/2026 15:30:00 (one part above 12)
   An ISO stamp with a time zone, an AM/PM mix, an impossible date, or a day/month
   order that cannot be told apart (both parts 12 or less) is not interpreted: it
   only matches an identical text. Anything else only matches an identical text too. */
function stampKey(raw) {
  const t = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
  if (!t) return "";
  const same = "s" + t;
  const make = (y, mo, d, h, mi, se) => {
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return same;
    const ms = Date.UTC(y, mo - 1, d, h, mi, se);
    return new Date(ms).getUTCDate() === d ? "t" + ms : same;
  };
  let m = /^(\d{4})\. ?(\d{1,2})\. ?(\d{1,2})\.? (오전|오후) (\d{1,2}):(\d{2}):(\d{2})$/.exec(t);
  if (m) {
    let h = +m[5];
    if (h < 1 || h > 12) return same;
    if (m[4] === "오후" && h < 12) h += 12;
    if (m[4] === "오전" && h === 12) h = 0;
    return make(+m[1], +m[2], +m[3], h, +m[6], +m[7]);
  }
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (m) return make(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(t);
  if (m) {
    const p = +m[1], q = +m[2];
    if (p <= 12 && q <= 12 && p !== q) return same;      /* day/month order unclear */
    return p > 12 ? make(+m[3], q, p, +m[4], +m[5], +m[6]) : make(+m[3], p, q, +m[4], +m[5], +m[6]);
  }
  return same;
}
const brandKey = (v) => String(v == null ? "" : v).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/* Position matching is the loosest rule, so it has extra guards (review 191):
   - the two brand names must be in different scripts (Hangul on one side, Latin on the other);
   - URLs, long digit runs (phones) and @handles that both rows contain must agree;
   - it is switched off when the English tab seems sorted differently (a unique timestamp
     found at another position), when a timestamp has no time part (rule 3), and when
     fewer than 2 responses would be matched this way. */
const hasHangul = (v) => /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(String(v || ""));
const hasLatin = (v) => /[A-Za-z]/.test(String(v || ""));
const differentScripts = (x, y) => (hasHangul(x) && !hasHangul(y) && hasLatin(y)) || (hasHangul(y) && !hasHangul(x) && hasLatin(x));
const hasTime = (v) => /\d{1,2}:\d{2}/.test(String(v || ""));
const anchors = (text) => {
  const t = String(text || ""), out = new Set();
  for (const u of t.match(/https?:\/\/[^\s<>"'`,)]+/gi) || []) out.add("u:" + u.replace(/[.\/]+$/, "").toLowerCase());
  for (const p of t.match(/\+?\d[\d\s().-]{6,}\d/g) || []) { const d = p.replace(/\D/g, ""); if (d.length >= 8) out.add("d:" + d); }
  for (const h of t.match(/@[A-Za-z0-9_.]{2,}/g) || []) out.add("h:" + h.toLowerCase());
  return out;
};
function anchorsAgree(a, e) {
  const x = anchors(ENGLISH_KEYS.map((k) => a[k]).join("\n")), y = anchors(ENGLISH_KEYS.map((k) => e[k]).join("\n"));
  if (!x.size || !y.size) return true;                  /* nothing to compare on one side */
  return x.size === y.size && [...x].every((v) => y.has(v));
}
const MIN_POSITION = 2;

/* rows: the original rows [{ key: text }]; en: the English rows, both indexed
   like the sheet (index 0 = first response). Join, in order of trust:
     1. one unique timestamp on each tab AND the same brand (after normalising);
     2. the same unique timestamp but another brand (translated): by position only
        (same number of responses, same index, guards above);
     3. a timestamp written differently but meaning the same second, same guards,
        and both timestamps must have a time part.
   Anything else keeps the original wording for the whole response. */
function mergeEnglish(rows, en) {
  const stamped = (list) => list.filter((a) => tidy(a.timestamp)).length;
  const samePos = stamped(rows) > 0 && stamped(rows) === stamped(en);
  const tally = (list, f) => { const m = new Map(); for (const a of list) { const k = f(a); if (k) m.set(k, (m.get(k) || 0) + 1); } return m; };
  const lenient = (a) => { const p = parseStamp(a.timestamp); return p.sort ? "t" + p.sort : ""; };
  const mine = tally(rows, (a) => stampKey(a.timestamp)), theirs = tally(en, (a) => stampKey(a.timestamp));
  const mineL = tally(rows, lenient), theirsL = tally(en, lenient), byKey = new Map(), byKeyL = new Map();
  en.forEach((a, j) => {
    const k = stampKey(a.timestamp); if (k && theirs.get(k) === 1) byKey.set(k, j);
    const l = lenient(a); if (l && theirsL.get(l) === 1) byKeyL.set(l, j);
  });
  /* sorted differently: some unique timestamp sits at another position */
  let sorted = false;
  rows.forEach((a, i) => {
    const k = stampKey(a.timestamp), l = lenient(a);
    if (k && mine.get(k) === 1 && byKey.has(k) && byKey.get(k) !== i) sorted = true;
    if (l && mineL.get(l) === 1 && byKeyL.has(l) && byKeyL.get(l) !== i) sorted = true;
  });
  const loose = samePos && !sorted;
  let ambiguous = 0, none = 0, brandMismatch = 0, crossCheck = 0;
  const plan = rows.map((a, i) => {                      /* { e, pos } or null */
    const k = stampKey(a.timestamp);
    if (!k) return null;
    if (mine.get(k) > 1 || theirs.get(k) > 1) { ambiguous++; return null; }
    if (byKey.has(k)) {
      const j = byKey.get(k), e = en[j], bk = brandKey(a.brand);
      if (bk && bk === brandKey(e.brand)) return { e, pos: false };
      if (loose && j === i && differentScripts(a.brand, e.brand)) {
        if (!anchorsAgree(a, e)) { crossCheck++; return null; }
        return { e, pos: true };
      }
      brandMismatch++; return null;
    }
    const at = en[i], l = lenient(a);
    if (loose && at && l && l === lenient(at) && hasTime(a.timestamp) && hasTime(at.timestamp) && mineL.get(l) === 1 && theirsL.get(l) === 1 && !byKey.has(stampKey(at.timestamp)) && differentScripts(a.brand, at.brand)) {
      if (!anchorsAgree(a, at)) { crossCheck++; return null; }
      return { e: at, pos: true };
    }
    none++; return null;
  });
  let positions = plan.filter((p) => p && p.pos).length;
  let belowFloor = 0;
  if (positions < MIN_POSITION) { belowFloor = positions; plan.forEach((p, i) => { if (p && p.pos) plan[i] = null; }); positions = 0; brandMismatch += belowFloor; }
  let joined = 0, byPosition = 0;
  const merged = rows.map((a, i) => {
    const p = plan[i];
    if (!p) return a;
    const out = Object.assign({}, a), used = [];
    for (const key of ENGLISH_KEYS) if (usable(p.e[key])) { out[key] = p.e[key]; used.push(key); }
    Object.defineProperty(out, "__en", { value: used, enumerable: false });
    Object.defineProperty(out, "__orig", { value: a, enumerable: false });
    Object.defineProperty(out, "__pos", { value: p.pos, enumerable: false });
    if (p.pos) byPosition++; else joined++;
    return out;
  });
  return { rows: merged, joined, byPosition, ambiguous, unmatched: none, brandMismatch, crossCheck, sorted, samePos };
}

/* never throws: any trouble means "use the original tab" and a reason for the screen.
   orig = { found, headerCount } of the original tab, used for the same-position fallback. */
async function readEnglish(client, infos, rows, orig, gids) {
  const byName = (t) => ENGLISH_TABS.indexOf(String(t.title).trim().toLowerCase()) !== -1;
  const gidHit = gids.english != null ? infos.find((t) => t.sheetId === gids.english) : null;
  const info = gidHit || infos.find(byName);
  if (!info) return { used: false, reason: "tab with gid " + (gids.english == null ? "(not set)" : gids.english) + " was not found in the spreadsheet, and no tab is named 'Form Response English'" };
  const tab = info.title;
  try {
    const headers = await client.readHeaderRow(tab, 1);
    if (!headers.some((h) => String(h).trim())) return { used: false, reason: "the English tab is empty (no header row)" };
    const found = mapColumns(headers, true);
    /* same number of columns as the original: columns the headers did not identify are taken from the same place */
    const samePlace = headers.length === orig.headerCount;
    if (samePlace) for (const k of ["timestamp", "brand"].concat(ENGLISH_KEYS)) {
      if (found[k] || !orig.found[k]) continue;
      /* a header that names a person or contact detail is never read, also by position */
      const ok = orig.found[k].filter((c) => !CONTACT_HEADER.test(String(headers[colIndex(c)] || "")));
      if (ok.length) found[k] = ok;
    }
    if (!found.timestamp) return { used: false, reason: "no header row recognised on the English tab: no Timestamp column" };
    if (!found.brand) return { used: false, reason: "no header row recognised on the English tab: no brand column" };
    const keys = ENGLISH_KEYS.filter((k) => found[k]);
    if (!keys.length) return { used: false, reason: "no header row recognised on the English tab: no text columns matched" };
    const cols = [].concat(...[found.timestamp, found.brand].concat(keys.map((k) => found[k])));
    const data = await client.readColumns(tab, cols);
    const count = Math.max(0, ...cols.map((c) => data[c].length));
    const en = [];
    for (let r = 1; r < count; r++) {
      const a = {};
      for (const key of ["timestamp", "brand"].concat(keys)) a[key] = found[key].map((c) => data[c][r] || "").find((v) => key === "timestamp" || key === "brand" ? v.trim() : usable(v)) || "";
      en.push(a);
    }
    if (!en.some((a) => a.timestamp.trim())) return { used: false, reason: "the English tab is empty (no responses under the header)" };
    const m = mergeEnglish(rows, en);
    const stats = { joined: m.joined, byPosition: m.byPosition, ambiguous: m.ambiguous, unmatched: m.unmatched, brandMismatch: m.brandMismatch, crossCheck: m.crossCheck, sorted: m.sorted, total: rows.length, samePos: m.samePos, viaGid: !!gidHit, englishRows: en.length };
    if (!m.joined && !m.byPosition) {
      const bits = [];
      if (m.unmatched) bits.push(m.unmatched + " not matched on timestamp");
      if (m.brandMismatch) bits.push(m.brandMismatch + " not matched on brand" + (m.samePos ? "" : " (row counts differ, so no position match)"));
      if (m.crossCheck) bits.push(m.crossCheck + " rejected because their links or numbers disagree");
      if (m.sorted) bits.push("the English tab seems sorted differently, so position matching is off");
      if (m.ambiguous) bits.push(m.ambiguous + " with a repeated timestamp");
      return Object.assign({ used: false, reason: "none of the " + rows.length + " responses could be matched: " + (bits.join(", ") || "no timestamps") }, stats);
    }
    return Object.assign({ used: true, rows: m.rows, tab }, stats);
  } catch (e) {
    return { used: false, reason: "the English tab could not be read" };
  }
}

/* ---- reading the sheet ------------------------------------------------------ */

class SheetError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail || ""; }
}

/* a timeout, no redirects and a size cap around the sheets client's requests */
const cappedFetch = (fetchImpl) => async (url, init) => {
  const res = await fetchImpl(url, Object.assign({}, init, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) }));
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new SheetError("too_large");
  return { ok: res.ok, status: res.status, json: async () => JSON.parse(text) };
};

const gidOf = (v, dflt) => { const t = String(v == null ? "" : v).trim(); if (t === "") return dflt; return /^\d{1,12}$/.test(t) ? Number(t) : null; };

async function readSheet(client, gids) {
  gids = gids || { original: ORIGINAL_TAB_GID, english: ENGLISH_TAB_GID };
  const infos = client.listTabInfo ? await client.listTabInfo() : (await client.listTabs()).map((title) => ({ title, sheetId: undefined }));
  const isEnglish = (t) => (gids.english != null && t.sheetId === gids.english) || ENGLISH_TABS.indexOf(String(t.title).trim().toLowerCase()) !== -1;
  const gidTab = gids.original != null ? infos.find((t) => t.sheetId === gids.original && !isEnglish(t)) : null;
  /* the translation is never taken for the original; with no gid tab the old header scan runs */
  const tabs = gidTab ? [gidTab.title] : infos.filter((t) => !isEnglish(t)).map((t) => t.title).slice(0, MAX_TABS);
  let best = null;
  for (const tab of tabs) {
    const headers = await client.readHeaderRow(tab, 1);
    const found = mapColumns(headers);
    const score = Object.keys(found).length;
    if (!best || score > best.score) best = { tab, found, score, headerCount: headers.length };
    if (!missingColumns(found, REQUIRED).length) break;
  }
  if (!best) throw new SheetError("columns_changed", COLUMNS.filter((c) => REQUIRED.indexOf(c[0]) !== -1).map((c) => c[2]).join(", "));
  const need = missingColumns(best.found, REQUIRED);
  if (need.length) throw new SheetError("columns_changed", need.join(", "));
  const cols = [].concat(...Object.values(best.found));
  const data = await client.readColumns(best.tab, cols);
  const count = Math.max(0, ...cols.map((c) => data[c].length));
  const rows = [];
  for (let r = 1; r < count; r++) {                    /* row 1 is the header */
    const a = {};
    for (const [key, letters] of Object.entries(best.found)) a[key] = letters.map((c) => data[c][r] || "").find((v) => v.trim()) || "";
    rows.push(a);
  }
  const en = await readEnglish(client, infos, rows, { found: best.found, headerCount: best.headerCount }, gids);
  const { rows: enRows, tab: enTab, ...english } = en;
  return { rows: en.used ? enRows : rows, missing: missingColumns(best.found), english };
}

function sampleSheet() {
  const s = mock.brandForms();
  const found = mapColumns(s.headers);
  const rows = s.rows.map((cells) => {
    const a = {};
    for (const [key, letters] of Object.entries(found)) a[key] = letters.map((c) => cells[s.headers.findIndex((h, i) => letter(i) === c)] || "").find((v) => v.trim()) || "";
    return a;
  });
  return { rows, missing: missingColumns(found) };
}

/* ---- which responses already have a draft ----------------------------------- */

/* getCollection() -> a MongoDB collection, or null. Without a database the marks
   live in this process only, and the screen says so. _id makes a claim atomic. */
function markStore(getCollection) {
  const memory = new Map();
  const col = async () => (getCollection ? await getCollection() : null);
  return {
    async list(ids) {
      const c = await col();
      if (!c) return { kept: false, marks: new Map(ids.filter((id) => memory.has(id)).map((id) => [id, memory.get(id)])) };
      const found = await c.find({ _id: { $in: ids } }).toArray();
      return { kept: true, marks: new Map(found.map((d) => [d._id, d])) };
    },
    async claim(id, by, at) {
      const c = await col(), doc = { _id: id, by, at };
      if (!c) { if (memory.has(id)) return false; memory.set(id, doc); return true; }
      try { await c.insertOne(doc); return true; }
      catch (e) { if (e && e.code === 11000) return false; throw e; }
    },
    async release(id) { const c = await col(); if (c) await c.deleteOne({ _id: id }); else memory.delete(id); },
    async attach(id, campaignId) {
      const c = await col();
      if (c) await c.updateOne({ _id: id }, { $set: { campaignId } });
      else if (memory.has(id)) memory.get(id).campaignId = campaignId;
    }
  };
}

/* ---- routes ------------------------------------------------------------------ */

const ID_RE = /^[a-f0-9]{24}$/;
const MESSAGES = {
  not_set_up: "Brand forms are not set up: the sheet address (BRAND_FORM_SHEET) and the Google service account are needed on the dashboard server.",
  not_shared: "The sheet is not shared with the dashboard. Share it as Viewer with the service account, and check the Google Sheets API is switched on.",
  columns_changed: "The sheet's columns changed. These headers were not found: ",
  too_large: "The sheet is too large to read.",
  sheet_error: "Google could not be read just now. Try again."
};

function mount(app, deps) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now || Date.now;
  const { guard, sameOrigin, sample } = deps;
  const getToken = deps.getToken;
  const accountEmail = () => { try { return (deps.accountEmail && deps.accountEmail()) || ""; } catch (e) { return ""; } };
  const store = markStore(deps.getCollection);
  const sheetId = parseSpreadsheetId(env.BRAND_FORM_SHEET);
  const client = sheetId && getToken
    ? makeSheetsClient({ spreadsheetId: sheetId, fetchImpl: cappedFetch(fetchImpl), getToken: () => getToken(SCOPE) }) : null;
  const gids = { original: gidOf(env.BRAND_FORM_ORIGINAL_GID, ORIGINAL_TAB_GID), english: gidOf(env.BRAND_FORM_ENGLISH_GID, ENGLISH_TAB_GID) };
  let cache = null, inflight = null;

  async function load(fresh) {
    if (sample) { const s = sampleSheet(); return { items: toItems(s.rows), missing: s.missing }; }
    if (!client) throw new SheetError("not_set_up");
    if (cache && now() - cache.at < (fresh ? FRESH_GAP_MS : CACHE_MS)) return cache.value;
    if (!inflight) {
      inflight = readSheet(client, gids).then((s) => {
        const value = { items: toItems(s.rows), missing: s.missing, english: s.english };
        cache = { at: now(), value };
        return value;
      }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  function fail(res, e) {
    let code = e instanceof SheetError ? e.code : "sheet_error";
    if (e && e.notConfigured) code = "not_set_up";
    else if (e && (e.status === 403 || e.status === 404)) code = "not_shared";
    let error = MESSAGES[code] + (code === "columns_changed" ? e.detail : "");
    const email = accountEmail();
    if (email && (code === "not_shared" || code === "not_set_up")) error += " Service account: " + email;
    console.error("Brand forms: %s", code);          /* never the sheet's content or Google's text */
    return res.status(code === "not_set_up" ? 503 : 502).json({ ok: false, code, error });
  }

  app.get("/api/website/brand-forms", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    let loaded;
    try { loaded = await load(req.query.fresh === "1"); }
    catch (e) { return fail(res, e); }
    try {
      const { kept, marks } = await store.list(loaded.items.map((i) => i.id));
      const items = loaded.items.map((i) => {
        const m = marks.get(i.id);
        return Object.assign({}, i, { state: m ? "drafted" : "new", campaignId: m && ID_RE.test(m.campaignId || "") ? m.campaignId : "" });
      });
      res.json({ ok: true, source: sample ? "sample" : "sheet", data: { items, missingColumns: loaded.missing, english: loaded.english || null, marksKept: kept } });
    } catch (e) {
      console.error("Brand forms: the used marks could not be read.");
      res.status(503).json({ ok: false, code: "marks_unavailable", error: "The database could not be read, so it is unknown which forms already have a draft." });
    }
  }));

  app.post("/api/website/brand-forms", guard(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const bad = (status, code, error) => res.status(status).json({ ok: false, code, error });
    if (!sameOrigin(req) || !req.is("application/json")) return bad(403, "bad_origin", "That request did not come from the dashboard page.");
    const b = req.body || {};
    if (Object.keys(b).some((k) => ["action", "id", "campaignId"].indexOf(k) === -1) || typeof b.id !== "string" || !ID_RE.test(b.id) ||
      ["claim", "release", "attach"].indexOf(b.action) === -1 || (b.action === "attach" && (typeof b.campaignId !== "string" || !ID_RE.test(b.campaignId))))
      return bad(400, "bad_request", "That request was not understood.");
    try {
      if (b.action === "claim") return res.json({ ok: true, claimed: await store.claim(b.id, String(req.session.email || "").toLowerCase(), new Date(now()).toISOString()) });
      if (b.action === "release") await store.release(b.id); else await store.attach(b.id, b.campaignId);
      res.json({ ok: true });
    } catch (e) {
      console.error("Brand forms: a used mark could not be saved.");
      bad(503, "marks_unavailable", "The mark could not be saved. Try again.");
    }
  }));
}

module.exports = { mount, ORIGINAL_TAB_GID, ENGLISH_TAB_GID, mergeEnglish, ENGLISH_TABS, mapColumns, toDraft, toItems, parseStamp, sampleSheet, markStore, SCOPE, COLUMNS };
