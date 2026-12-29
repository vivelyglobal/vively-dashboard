"use strict";
/* ===================================================================
   Small, pure helpers for the campaign dashboard (brand link and team
   view). No database, no request, no secrets. Everything here turns a
   free-text or loosely typed workspace field into something with a FIXED
   vocabulary, so a brand never receives text a person typed:

     regionOf        nationality text  -> one of the region keys (East Asia, Southeast Asia, Europe, Americas, South Asia, Oceania, Middle East, Africa, other)
     brandRegions    region counts     -> groups of 5 or more only
     snsPlatforms    "TikTok: @name"   -> ["TikTok"]  (platform names only)
     contentFormats  "Reel, stories"   -> ["Reel", "Story"]
     metricsOf       a post record     -> four whole numbers, or null
     virality        shares / views

   The country lists are an ASSUMED first mapping, not a reviewed one.
   Anything not on a list becomes "other", which is the safe direction
   (it merges into the larger anonymous group).
   =================================================================== */

const REGION_KEYS = ["ea", "sea", "eu", "am", "sa", "oc", "me", "af", "other"];
/* a brand sees a region group only when it holds at least this many creators (the prototype's minimum, founder 2026-12-28; was 3) */
const BRAND_MIN_GROUP = 5;

/* lower-case, letters and spaces only, so "South-Korea", "korean." and
   "KOREA " all land on the same key */
const norm = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-zÀ-ɏ가-힣 ]+/g, " ").replace(/\s+/g, " ").trim();

const EAST_ASIA = ["korea", "south korea", "republic of korea", "korean", "south korean", "s korea", "rok", "japan", "japanese", "china", "chinese", "taiwan", "taiwanese",
  "hong kong", "hongkong", "macau", "macao", "mongolia", "mongolian", "한국", "대한민국", "일본", "중국", "대만", "홍콩"];
const SOUTHEAST_ASIA = ["philippines", "the philippines", "filipino", "filipina", "indonesia", "indonesian", "thailand", "thai", "vietnam",
  "vietnamese", "malaysia", "malaysian", "singapore", "singaporean", "cambodia", "cambodian", "myanmar", "burmese", "laos", "lao",
  "brunei", "timor leste", "필리핀", "인도네시아", "태국", "베트남", "말레이시아", "싱가포르"];
const EUROPE = ["uk", "united kingdom", "great britain", "britain", "british", "england", "scotland", "wales", "ireland", "irish",
  "france", "french", "germany", "german", "spain", "spanish", "italy", "italian", "portugal", "portuguese", "netherlands", "dutch",
  "belgium", "belgian", "switzerland", "swiss", "austria", "austrian", "sweden", "swedish", "norway", "norwegian", "denmark", "danish",
  "finland", "finnish", "poland", "polish", "czechia", "czech republic", "czech", "hungary", "hungarian", "romania", "romanian",
  "greece", "greek", "ukraine", "ukrainian", "russia", "russian", "serbia", "croatia", "bulgaria", "slovakia", "slovenia",
  "lithuania", "latvia", "estonia", "iceland", "luxembourg", "영국", "프랑스", "독일", "스페인", "이탈리아"];
const AMERICAS = ["usa", "us", "u s", "u s a", "united states", "united states of america", "american", "america", "canada", "canadian", "mexico", "mexican", "brazil", "brazilian",
  "argentina", "argentinian", "chile", "chilean", "colombia", "colombian", "peru", "peruvian"];
const SOUTH_ASIA = ["india", "indian", "pakistan", "pakistani", "bangladesh", "bangladeshi", "nepal", "nepali", "nepalese", "sri lanka", "sri lankan", "bhutan", "maldives"];
/* founder 2026-12-28: Oceania, Middle East and Africa are their own groups; Turkey sits in the Middle East; "other" is only for what matches nothing.
   Standard country names and the way people write their nationality; nothing here comes from creator data. */
const OCEANIA = ["australia", "australian", "aussie", "new zealand", "new zealander", "kiwi", "fiji", "fijian", "papua new guinea", "samoa", "samoan", "tonga", "tongan", "guam", "호주", "뉴질랜드"];
const MIDDLE_EAST = ["uae", "u a e", "united arab emirates", "emirati", "saudi arabia", "saudi", "qatar", "qatari", "kuwait", "kuwaiti", "bahrain", "bahraini", "oman", "omani",
  "israel", "israeli", "jordan", "jordanian", "lebanon", "lebanese", "iran", "iranian", "iraq", "iraqi", "syria", "syrian", "yemen", "yemeni", "palestine", "palestinian",
  "turkey", "turkiye", "türkiye", "turkish", "튀르키예", "터키", "아랍에미리트", "사우디아라비아"];
const AFRICA = ["nigeria", "nigerian", "south africa", "south african", "kenya", "kenyan", "ghana", "ghanaian", "ethiopia", "ethiopian", "egypt", "egyptian", "morocco", "moroccan",
  "algeria", "algerian", "tunisia", "tunisian", "uganda", "ugandan", "tanzania", "tanzanian", "senegal", "senegalese", "cameroon", "cameroonian", "zimbabwe", "zimbabwean",
  "rwanda", "rwandan", "ivory coast", "cote d ivoire", "zambia", "zambian", "angola", "angolan", "congo", "congolese", "남아프리카공화국", "이집트", "나이지리아"];
const LOOKUP = new Map();
EAST_ASIA.forEach((k) => LOOKUP.set(k, "ea"));
SOUTHEAST_ASIA.forEach((k) => LOOKUP.set(k, "sea"));
EUROPE.forEach((k) => LOOKUP.set(k, "eu"));
AMERICAS.forEach((k) => LOOKUP.set(k, "am"));
SOUTH_ASIA.forEach((k) => LOOKUP.set(k, "sa"));
OCEANIA.forEach((k) => LOOKUP.set(k, "oc"));
MIDDLE_EAST.forEach((k) => LOOKUP.set(k, "me"));
AFRICA.forEach((k) => LOOKUP.set(k, "af"));

function regionOf(nationality) {
  return LOOKUP.get(norm(nationality)) || "other";
}

/* counts: { ea: n, sea: n, eu: n, other: n } for the creators shown.
   Returns [[key, n], ...], largest first.
   TEAM view: every group as it is (zeros dropped).
   BRAND view (merge = true): a group under BRAND_MIN_GROUP (5) people is pooled into "other";
   if the pooled group is still under 5, the smallest group left joins it, so
   nobody can work a small group out by subtracting from the total. When
   nothing is large enough, nothing is shown. */
function regionGroups(counts, merge) {
  const groups = REGION_KEYS.map((k) => [k, Math.max(0, Math.floor(Number(counts && counts[k]) || 0))])
    .filter((g) => g[1] > 0)
    .sort((a, b) => b[1] - a[1] || REGION_KEYS.indexOf(a[0]) - REGION_KEYS.indexOf(b[0]));
  if (!merge) return groups;
  const shown = groups.filter((g) => g[1] >= BRAND_MIN_GROUP).map((g) => [g[0], g[1]]);
  let rest = groups.filter((g) => g[1] < BRAND_MIN_GROUP).reduce((s, g) => s + g[1], 0);
  if (rest > 0 && rest < BRAND_MIN_GROUP && shown.length) rest += shown.pop()[1];
  if (!shown.length) return [];
  if (!rest) return shown;
  const at = shown.findIndex((g) => g[0] === "other");
  if (at >= 0) shown[at][1] += rest; else shown.push(["other", rest]);
  return shown;
}

/* Which platforms a creator also uses. The free text (it may hold a
   handle, a link, even a phone number) is read, and only fixed platform
   names come out. Text that names no known platform gives "Other". */
const SNS_RULES = [
  ["TikTok", /tik\s*tok|틱톡/i], ["YouTube", /you\s*tube|youtu\.be|유튜브/i], ["Blog", /blog|naver|tistory|블로그|medium|substack/i],
  ["X", /(^|[^a-z])(x|twitter)([^a-z]|$)|트위터/i], ["Facebook", /facebook|페이스북/i], ["Threads", /threads|스레드/i],
  ["Xiaohongshu", /xiaohongshu|rednote|小红书|샤오홍슈/i], ["Twitch", /twitch/i]
];
function snsPlatforms(text) {
  const s = String(text == null ? "" : text).slice(0, 600);
  if (!s.trim()) return [];
  const out = SNS_RULES.filter(([, re]) => re.test(s)).map(([name]) => name);
  return out.length ? out : ["Other"];
}

/* A brand may open a creator's public YouTube channel from the roster. Keep only
   channel/profile paths on youtube.com; reject video links and all other hosts. */
function youtubeProfile(value) {
  const s = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f<>"\\]/g, "").trim().slice(0, 300);
  if (!s) return "";
  const handle = s.match(/^@?([A-Za-z0-9._-]{3,30})\/?$/);
  if (handle) return "https://www.youtube.com/@" + handle[1];
  let url;
  try { url = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s) ? s : "https://" + s); } catch (e) { return ""; }
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/{2,}/g, "/");
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host) ||
      !/^\/(?:@[A-Za-z0-9._-]{3,30}|channel\/UC[A-Za-z0-9_-]{10,30}|c\/[A-Za-z0-9._-]{1,100}|user\/[A-Za-z0-9._-]{1,100})\/?$/.test(path)) return "";
  return "https://www.youtube.com" + path.replace(/\/$/, "");
}
function youtubeFromText(value) {
  const s = String(value == null ? "" : value).slice(0, 600);
  const url = s.match(/(?:^|[^A-Za-z0-9.-])((?:https?:\/\/)?(?:www\.)?youtube\.com\/(?:@[A-Za-z0-9._-]{3,30}|channel\/UC[A-Za-z0-9_-]{10,30}|c\/[A-Za-z0-9._-]{1,100}|user\/[A-Za-z0-9._-]{1,100})\/?)/i);
  if (url) return youtubeProfile(url[1]);
  const handle = s.match(/(?:you\s*tube|유튜브)\s*[:：=\-–]\s*(@?[A-Za-z0-9._-]{3,30})(?=\s*(?:[,;|\n]|$))/i);
  return handle ? youtubeProfile(handle[1]) : "";
}

/* Content formats, as a fixed list. */
const FORMAT_RULES = [
  ["Reel", /reel|릴스/i], ["Story", /stor(y|ies)|스토리/i], ["Carousel", /carousel|캐러셀/i], ["Photo", /photo|image|사진|feed|피드/i],
  ["TikTok video", /tik\s*tok|틱톡/i], ["Shorts", /shorts|쇼츠/i], ["Video", /video|영상|youtube/i], ["Blog post", /blog|블로그/i]
];
function contentFormats(text) {
  const s = String(text == null ? "" : text).slice(0, 300);
  if (!s.trim()) return [];
  const out = FORMAT_RULES.filter(([, re]) => re.test(s)).map(([name]) => name);
  return out.length ? out : ["Other"];
}

const METRIC_KEYS = ["views", "likes", "comments", "shares"];
const whole = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.floor(n) : null; };
/* A post only counts as measured when someone typed a view count. Likes,
   comments and shares then default to 0 when blank. Values outside 0 to 1e9
   are refused. */
function metricsOf(rec) {
  if (!rec || typeof rec !== "object") return null;
  const views = whole(rec.views);
  if (!views) return null;
  const m = { views };
  for (const k of METRIC_KEYS.slice(1)) { const n = rec[k] === undefined || rec[k] === null || rec[k] === "" ? 0 : whole(rec[k]); if (n === null) return null; m[k] = n; }
  return m;
}
/* shares divided by views, as a percent; null when it cannot be worked out */
function virality(m) {
  return m && Number.isFinite(m.views) && m.views > 0 && Number.isFinite(m.shares) ? m.shares / m.views * 100 : null;
}

module.exports = { REGION_KEYS, BRAND_MIN_GROUP, regionOf, regionGroups, snsPlatforms, youtubeProfile, youtubeFromText, contentFormats, metricsOf, virality, METRIC_KEYS };
