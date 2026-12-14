/* FAKE website data for the Website section, so its screens can be built
   and tested with no website behind them.

   Only used when WEBSITE_API_MOCK=1 and the server is NOT in production
   (see readConfig in website-api.js). Everything here is invented: sample
   names, "Sample country X", handles like sample_creator_001. No real
   person, address or email is used or needed. The browser is told the
   source is "sample" and the screens say so.

   It answers in the SAME shape the website's read API sends (file 63:
   admin-service-overview / -creators / -applications / -campaigns), and
   honours the same query rules (includeTest, page, pageSize, sort, status,
   campaignId, username), so the screens behave as they will against the
   real thing. One set of records is generated per call and every figure is
   counted from it, so the overview, the lists and the per-campaign numbers
   agree. website-api.js still runs the output through the same allow-list
   as a real answer. */

"use strict";

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
/* an instant inside that Korean day (noon in Korea = 03:00 UTC), as the website sends it */
const instant = (dayMs) => new Date(dayMs + 3 * 3600000).toISOString();
const hexId = (prefix, n) => prefix + n.toString(16).padStart(22, "0");

const NAT_SAMPLE = ["Sample country X", "Sample country X", "Sample country Y", "Sample country Z", "Sample country W"];

function build(nowDate) {
  const rnd = prng(20261203);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  /* "today" in Korea time (UTC+9), as the real counts use */
  const today = Date.parse(iso(nowDate.getTime() + 9 * 3600000) + "T00:00:00Z");
  const WINDOW = 200;

  const NAT = NAT_SAMPLE;
  const RES = ["Sample country K", "Sample country K", "Sample country L", "Sample country X"];

  const campaigns = [
    ["Sample campaign A", "Sample Brand A", "Skincare", "published", 20],
    ["Sample campaign B", "Sample Brand B", "Beauty", "published", 6],
    ["Sample campaign C", "Sample Brand C", "Cafe & Dining", "published", -3],
    ["Sample campaign D", "Sample Brand A", "Casting", "application_closed", -15],
    ["Sample campaign E", "Sample Brand D", "Skincare", "application_closed", -40],
    ["Sample campaign F", "Sample Brand E", "Beauty", "pending_review", 30],
    ["Sample campaign G", "Sample Brand B", "Cafe & Dining", "draft", null],
    ["Sample campaign H", "Sample Brand C", "Skincare", "revision_requested", 25],
    ["Sample campaign I", "Sample Brand F", "Casting", "rejected", null],
    ["Sample campaign J", "Sample Brand D", "Beauty", "completed", -90],
    ["Sample campaign K (old record)", "Sample Brand A", "Casting", "legacy", -120]
  ].map(([title, brand, category, status, dl], i) => ({
    id: hexId("ca", i + 1), title, brand, category, status,
    isActive: status === "legacy" ? true : null,
    deadline: dl === null ? "" : instant(today + dl * DAY),
    createdMs: today - (60 - i * 5) * DAY, applicationCount: 0
  }));
  const open = campaigns.filter((c) => c.status === "published" || c.status === "application_closed");

  /* creators: joins skew recent so the line has a shape */
  const creators = [];
  const total = 150;
  for (let i = 0; i < total; i++) {
    const isTest = i % 15 === 7;
    const age = Math.floor(Math.pow(rnd(), 1.6) * (WINDOW - 1));
    creators.push({
      id: i,
      username: isTest ? "test_account_" + String(i).padStart(2, "0") : "sample_creator_" + String(i + 1).padStart(3, "0"),
      nationality: pick(NAT), residence: pick(RES),
      joinedMs: today - age * DAY, isTest,
      byStatus: {}, total: 0
    });
  }

  const STATUS = ["pending", "pending", "pending", "under_review", "shortlisted", "approved", "confirmed", "rejected", "rejected", "withdrawn"];
  const applications = [];
  creators.forEach((c) => {
    const n = Math.floor(rnd() * 3.2);                       /* 0 to 3 */
    for (let k = 0; k < n; k++) {
      const camp = pick(open);
      const span = Math.max(0, Math.floor((today - c.joinedMs) / DAY));
      const at = today - Math.floor(rnd() * (span + 1)) * DAY;
      const status = pick(STATUS);
      applications.push({ id: hexId("ab", applications.length + 1), campaign: camp, creator: c, appliedMs: at, status });
      c.total++; c.byStatus[status] = (c.byStatus[status] || 0) + 1;
    }
  });

  /* so the sample has some creators with three or more campaigns (no random draws: the rest of the sample stays as it was) */
  creators.filter((c) => c.id % 17 === 4).forEach((c) => {
    const taken = new Set(applications.filter((a) => a.creator === c).map((a) => a.campaign.id));
    const free = open.filter((camp) => !taken.has(camp.id));
    free.slice(0, 3).forEach((camp, k) => {
      const status = ["approved", "confirmed", "done"][k];
      applications.push({ id: hexId("ab", applications.length + 1), campaign: camp, creator: c, appliedMs: c.joinedMs, status });
      c.total++; c.byStatus[status] = (c.byStatus[status] || 0) + 1;
    });
  });

  return { today, WINDOW, creators, applications, campaigns };
}

/* ---- counting, the way the website does it -------------------------------- */

const mondayOf = (ms) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;
const monthKey = (ms) => iso(ms).slice(0, 7);

function seriesOf(dayMsList, today) {
  const byDay = new Map();
  dayMsList.forEach((d) => byDay.set(d, (byDay.get(d) || 0) + 1));
  const daily = [];
  for (let i = 29; i >= 0; i--) daily.push({ date: iso(today - i * DAY), count: byDay.get(today - i * DAY) || 0 });
  const weekly = [];
  for (let i = 11; i >= 0; i--) {
    const start = mondayOf(today) - i * 7 * DAY;
    let c = 0; byDay.forEach((n, d) => { if (d >= start && d < start + 7 * DAY) c += n; });
    weekly.push({ weekStart: iso(start), count: c });
  }
  const monthly = [];
  const d0 = new Date(today);
  for (let i = 11; i >= 0; i--) {
    const key = iso(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() - i, 1)).slice(0, 7);
    let c = 0; byDay.forEach((n, d) => { if (monthKey(d) === key) c += n; });
    monthly.push({ month: key, count: c });
  }
  return {
    total: dayMsList.length, today: daily[29].count, thisWeek: weekly[11].count, thisMonth: monthly[11].count,
    daily, weekly, monthly, truncated: false
  };
}

function paged(rows, q, map) {
  const pageSize = Number(q.pageSize || 25), pageNo = Number(q.page || 1);
  return {
    page: pageNo, pageSize, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / pageSize)),
    items: rows.slice((pageNo - 1) * pageSize, pageNo * pageSize).map(map)
  };
}

function payload(name, nowDate, query) {
  const q = query || {};
  const m = build(nowDate || new Date());
  const includeTest = q.includeTest === "true";
  const creators = m.creators.filter((c) => includeTest || !c.isTest);
  const apps = m.applications.filter((a) => includeTest || !a.creator.isTest);

  if (name === "overview") {
    return {
      asOf: new Date((nowDate || new Date()).getTime()).toISOString(), timezone: "Asia/Seoul", weekStartsOn: "Monday", includeTest,
      creators: seriesOf(creators.map((c) => c.joinedMs), m.today),
      applications: seriesOf(apps.map((a) => a.appliedMs), m.today),
      /* the website does not record last logins yet, so this is honestly absent */
      activeCreators: { status: "not tracked yet" },
      campaigns: seriesOf(m.campaigns.map((c) => c.createdMs), m.today),
      nationalities: {
        items: [...new Set(NAT_SAMPLE)].map((name) => ({ name, count: creators.filter((c) => c.nationality === name).length })),
        unrecognised: 0
      },
      regions: ["east_asia", "southeast_asia", "south_asia", "europe", "americas", "elsewhere"].map((region, i) => ({
        region, count: creators.filter((c) => c.id % 6 === i).length
      })),
      campaignPlatforms: ["instagram_only", "instagram_tiktok", "tiktok_only", "other", "not_set"].map((group, i) => ({
        group, count: m.campaigns.filter((c, k) => k % 5 === i).length
      }))
    };
  }
  if (name === "creators") {
    let rows = creators.slice();
    if (q.username) rows = rows.filter((c) => c.username.startsWith(q.username));
    const sort = q.sort || "joined_desc";
    rows.sort(sort === "username_asc" ? (a, b) => a.username.localeCompare(b.username)
      : sort === "joined_asc" ? (a, b) => a.joinedMs - b.joinedMs || a.id - b.id : (a, b) => b.joinedMs - a.joinedMs || b.id - a.id);
    return Object.assign({ activeMeaning: "seen in the last 30 days" }, paged(rows, q, (c) => ({
      username: c.username, nationality: c.nationality, residence: c.residence, joinedAt: instant(c.joinedMs), isTest: c.isTest,
      applicationCounts: { total: c.total, byStatus: c.byStatus }, activeStatus: "not tracked yet"
    })));
  }
  if (name === "applications") {
    let rows = apps.slice();
    if (q.status) rows = rows.filter((a) => a.status === q.status);
    if (q.campaignId) rows = rows.filter((a) => a.campaign.id === q.campaignId);
    rows.sort(q.sort === "created_asc" ? (a, b) => a.appliedMs - b.appliedMs : (a, b) => b.appliedMs - a.appliedMs);
    const hidden = includeTest ? 0 : m.applications.filter((a) => a.creator.isTest && (!q.status || a.status === q.status) && (!q.campaignId || a.campaign.id === q.campaignId)).length;
    return Object.assign({ hiddenTest: hidden }, paged(rows, q, (a) => ({
      id: a.id, campaignId: a.campaign.id, campaignTitle: a.campaign.title, status: a.status,
      appliedAt: instant(a.appliedMs), reviewedAt: a.status === "pending" ? "" : instant(a.appliedMs + DAY), creatorUsername: a.creator.username
    })));
  }
  if (name === "campaigns") {
    m.campaigns.forEach((c) => { c.applicationCount = apps.filter((a) => a.campaign.id === c.id).length; });
    let rows = m.campaigns.slice();
    if (q.status) rows = rows.filter((c) => c.status === q.status);
    rows.sort(q.sort === "title_asc" ? (a, b) => a.title.localeCompare(b.title)
      : q.sort === "created_asc" ? (a, b) => a.createdMs - b.createdMs : (a, b) => b.createdMs - a.createdMs);
    return paged(rows, q, (c) => ({
      id: c.id, title: c.title, brand: c.brand, category: c.category, status: c.status === "legacy" ? "legacy" : c.status,
      isActive: c.isActive, deadline: c.deadline, createdAt: instant(c.createdMs), updatedAt: instant(c.createdMs + DAY), applicationCount: c.applicationCount,
      approvedCount: apps.filter((a) => a.campaign.id === c.id && a.status === "approved").length, spots: 10
    }));
  }
  /* R2: editing needs the real website; sample mode answers with an empty queue
     and shows any known sample campaign read-only (invented text). */
  if (name === "approvals") {
    return { view: q.view === "trash" ? "trash" : "queue", page: 1, pageSize: 25, total: 0, totalPages: 1, counts: { listing: 0, edit: 0, show: 0 }, items: [] };
  }
  if (name === "campaign") {
    const c = m.campaigns.find((x) => x.id === q.id);
    if (!c) throw new Error("unknown mock campaign");
    return {
      id: c.id, state: c.status === "published" || c.status === "application_closed" ? "live" : c.status === "pending_review" ? "pending_review" : c.status === "rejected" ? "rejected" : "draft",
      status: c.status, isActive: c.isActive === true, hidden: false, closed: c.status === "application_closed", trashed: false, version: 1,
      fields: { title: c.title, brand: c.brand, category: c.category, description: "Sample description. Invented text.", deadline: typeof c.deadline === "string" ? c.deadline.slice(0, 10) : "" },
      reviewNote: "", approvedBy: "", approvedAt: "", submittedBy: "", createdAt: instant(c.createdMs), updatedAt: instant(c.createdMs + DAY), revision: null
    };
  }
  throw new Error("unknown mock route");
}

/* made-up brand application form responses (see brand-forms.js) */
function brandForms() {
  const headers = ["Timestamp", "브랜드/업체명", "담당자 연락처", "캠페인 유형 (택배형 / 방문형)", "공동 작업자 요청 계정", "2차 활용 계획", "가격", "상세 페이지 URL", "한줄 소개 + USP",
    "희망 플랫폼", "타겟 국가", "필수 콘텐츠 형태", "해시태그", "필수 언급", "자율도", "배송 주체", "방문 주소", "참고 링크", "KPI", "추가 요청"];
  const rows = [
    ["2026. 12. 1 오전 10:00:00", "Sample brand A", "(sample contact, never read)", "택배형", "@sample_brand_a", "계획 있습니다", "Sample reward 30,000 KRW", "https://brand.example/sample-a", "샘플 소개 문장입니다. 탈모 완화 샴푸 (made-up text).",
      "인스타그램, 틱톡", "일본", "릴스", "#sample #ad", "샘플 브랜드명 언급", "자유롭게 촬영\n제품이 보이게", "브랜드 직접 발송", "", "https://brand.example/ref", "Sample views goal", "Sample extra request"],
    ["2026. 12. 3 오후 3:30:00", "Sample shop B", "(sample contact, never read)", "방문형", "", "계획 없습니다", "", "", "샘플 방문 매장 소개 (made-up text).",
      "Instagram, YouTube", "대만", "릴스, 스토리", "#sample", "", "", "", "Sample street 1, Seoul", "", "", ""]
  ];
  return { headers, rows };
}

module.exports = { payload, brandForms };
