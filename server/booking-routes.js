/* ===================================================================
   The booking API.

   Mounted from server.js with the handful of things it needs, rather
   than reaching for them: this file never reads an environment
   variable, and every decision it makes about capacity, deadlines or
   time zones comes from server/booking-store.js, which is pure and
   tested.

   Four collections, all created lazily:

     booking_schedules   one per campaign — timezone, status, tokens
     booking_slots       one per date x time — capacity and booked
     booking_invites     _id IS the token; one per creator
     campaign_bookings   the booking itself

   booking_invites is its own collection for one reason: the partner
   page resolves its token by loading the whole workspace document,
   which is 862 KB. That is tolerable for a staff-adjacent page opened
   on a laptop. It is not tolerable for a creator opening a link on
   mobile data, so an invite resolves with one indexed _id lookup.

   The public routes here are the first unauthenticated writes this
   server has besides partner comments, so they are rate limited and
   their bodies are capped well below the global 10 MB.
   =================================================================== */

const crypto = require("crypto");
const B = require("./booking-store.js");

const token = (bytes) => crypto.randomBytes(bytes || 24).toString("base64url");
const newId = (p) => p + "_" + crypto.randomBytes(9).toString("base64url");

/* ---- rate limiting -------------------------------------------------

   In memory, which is right for a single Render instance and wrong the
   moment there are two — at which point this wants a Mongo-backed
   counter. Written so that swap is one function. A fixed window rather
   than a sliding one: cheaper, and the imprecision at the boundary does
   not matter for what this is defending against. */
function rateLimiter(opts) {
  const windowMs = opts.windowMs, max = opts.max;
  const maxKeys = opts.maxKeys || 20000;
  const hits = new Map();
  let sweptSlot = -1;
  const check = function check(key) {
    const now = Date.now();
    const slot = Math.floor(now / windowMs);
    const k = slot + "|" + String(key).slice(0, 128);
    /* the previous window's keys are dead weight; drop them lazily (once per
       window) so there is no timer to leak on a process that never restarts */
    if (sweptSlot !== slot) {
      sweptSlot = slot;
      hits.forEach((_, old) => { if (+String(old).split("|")[0] < slot) hits.delete(old); });
    }
    /* hard cap: inside one window a flood of distinct keys cannot grow the
       map without bound. Oldest-inserted keys go first (Map keeps insertion
       order); losing a counter only ever lets that one key start again. */
    while (hits.size >= maxKeys && !hits.has(k)) hits.delete(hits.keys().next().value);
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    return n <= max;
  };
  check.size = () => hits.size;
  return check;
}

/* The caller's address for the limiters. x-forwarded-for is "whatever the
   caller typed, then one entry added by each proxy we trust", so the FIRST
   entry is never used: we count from the right (same rule as partnerClientIp
   in server.js). BOOKING_PROXY_HOPS, default 1 (ASSUMED: Render's edge adds
   one entry). Fewer entries than hops means no proxy vouched for it, so the
   socket address is used. */
const PROXY_HOPS = Math.min(5, Math.max(1, Math.floor(Number(process.env.BOOKING_PROXY_HOPS)) || 1));
const ipOf = (req) => {
  const parts = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length >= PROXY_HOPS) return parts[parts.length - PROXY_HOPS].slice(0, 64);
  return (req.socket && req.socket.remoteAddress) || req.ip || "unknown";
};

/* Staff write routes: same rule as website-edit.js (Origin host equals Host, else sec-fetch-site same-origin) plus JSON. */
function sameOrigin(req) {
  const o = req.get("origin");
  if (o) { try { return new URL(o).host === req.get("host"); } catch (e) { return false; } }
  return req.get("sec-fetch-site") === "same-origin";
}
const badOrigin = (req, res) => {
  if (sameOrigin(req) && req.is("application/json")) return false;
  res.status(403).json({ error: "That request did not come from the dashboard page." });
  return true;
};

/* ---- mount ---------------------------------------------------------- */

function mountBookingRoutes(app, deps) {
  const {
    getMongoClient, MONGODB_DB, MONGODB_URI,
    loadWorkspaceDoc, requireStaff, isBrandAccepted
  } = deps;

  const col = async (name) => {
    const client = await getMongoClient();
    if (!client) return null;
    return client.db(MONGODB_DB).collection(name);
  };
  const schedules = () => col("booking_schedules");
  const slots = () => col("booking_slots");
  const invites = () => col("booking_invites");
  const bookings = () => col("campaign_bookings");

  /* Staff see the setup detail; creator routes (/api/book/...) get a
     generic message and the detail goes to the server log only. */
  const GENERIC_ERROR = "Something went wrong on our side. Please try again in a moment.";
  const needsDb = (res, creator) => {
    if (MONGODB_URI) return false;
    if (creator) {
      console.error("Booking route called but the database is not configured (MONGODB_URI unset).");
      res.status(503).json({ error: GENERIC_ERROR });
      return true;
    }
    res.status(503).json({ error: "Database not configured on the server yet — set MONGODB_URI." });
    return true;
  };

  /* A staff cancel: the same guarded status transition as the creator's,
     so a booking is cancelled — and its seats returned — exactly once.
     The row is kept, marked cancelled, with who did it and why. Returns
     whether this call was the one that cancelled it. */
  async function staffCancel(bk, reason) {
    const bkCol = await bookings();
    const done = await bkCol.updateOne(
      { _id: bk._id, status: "confirmed" },
      { $set: { status: "cancelled", cancelledAt: new Date(), cancelReason: String(reason || "").slice(0, 500),
                updatedAt: new Date() },
        $push: { history: { at: new Date(), action: "cancelled", by: "staff", reason: String(reason || "").slice(0, 200) } } }
    );
    if (!done.modifiedCount) return false;
    const release = B.releasePlan(bk.slotId, bk.partySize);
    await (await slots()).updateOne(release.filter, release.update);
    return true;
  }

  /* Generous on purpose. Mobile carriers in Korea put a great many
     people behind one address, and a campaign link is handed to thirty
     or forty creators at once — so a limit tight enough to be a real
     defence against scripted abuse would also lock out a roomful of
     creators booking in the same minute. Correctness does not rest here
     in any case: the atomic claim is what makes double booking
     impossible, and this only keeps the volume sane. */
  const readLimit = rateLimiter({ windowMs: 60000, max: 120 });
  const writeLimit = rateLimiter({ windowMs: 60000, max: 40 });

  /* Bodies here carry a name, a handle and a slot id. A kilobyte is
     generous; the global 10 MB limit is for workspace saves. */
  function tooBig(req, res) {
    const len = Number(req.headers["content-length"] || 0);
    if (len > 4096) { res.status(413).json({ error: "That request is too large." }); return true; }
    return false;
  }

  function limited(req, res, limiter, keyExtra) {
    const key = ipOf(req) + "|" + (keyExtra || "");
    if (limiter(key)) return false;
    res.status(429).json({ error: "Too many requests. Please try again in a moment." });
    return true;
  }

  /* ---- shared reads ------------------------------------------------- */

  async function scheduleByToken(tok) {
    const s = await schedules();
    return s ? s.findOne({ publicToken: tok, status: { $ne: "closed" } }) : null;
  }

  /* ---- invite lifetime ------------------------------------------------
     An invite is a bearer link that now travels by email, so it expires.
     Default: the end of the campaign's bookable window (its last slot) plus
     7 days, because the link has no use after the visit dates are over and
     the 7 days let a creator still read or change the booking. With no slots
     yet there is no window to follow, so a fixed 45 days. An invite made
     before this change has no expiresAt; it gets the same rule worked out
     when it is read (last slot + 7 days, else made-at + 45 days), so old
     links stop on their own and nothing needs a data migration. */
  const DAY_MS = 86400000;
  const INVITE_GRACE_DAYS = 7;
  const INVITE_FALLBACK_DAYS = 45;
  /* The one place the Vively contact path is written (founder-given facts). */
  const CONTACT_EMAIL = "brands@vivelyglobal.com";
  const CONTACT_KAKAO = "https://pf.kakao.com/_YnDxfX?from=qr";
  const EXPIRED_EN = "This link is no longer active. Please contact Vively to get a new one. Email " + CONTACT_EMAIL + " or KakaoTalk " + CONTACT_KAKAO;
  const EXPIRED_KO = "예약 링크 기간이 지나 열리지 않아요. 담당자에게 새 링크를 요청해 주세요. 이메일 " + CONTACT_EMAIL + " 또는 카카오톡 " + CONTACT_KAKAO;
  const expiredBody = () => ({ error: EXPIRED_EN, errorKo: EXPIRED_KO, code: "expired" });
  const INVALID_EN = "This link is not valid.";
  const INVALID_KO = "이 링크는 사용할 수 없어요. 담당자에게 확인해 주세요.";
  const invalidBody = () => ({ error: INVALID_EN, errorKo: INVALID_KO, code: "invalid" });

  async function windowEnd(scheduleId) {
    try {
      const last = await (await slots()).findOne({ scheduleId }, { sort: { startsAt: -1 }, projection: { startsAt: 1 } });
      const t = last && last.startsAt ? new Date(last.startsAt).getTime() : NaN;
      return Number.isFinite(t) ? t : null;
    } catch (e) { return null; }
  }

  /* for a NEW invite: never already in the past */
  async function newInviteExpiry(scheduleId, nowMs) {
    const end = await windowEnd(scheduleId);
    if (end !== null && end + INVITE_GRACE_DAYS * DAY_MS > nowMs) return new Date(end + INVITE_GRACE_DAYS * DAY_MS);
    return new Date(nowMs + INVITE_FALLBACK_DAYS * DAY_MS);
  }

  async function inviteExpiresAt(inv) {
    if (inv.expiresAt) return new Date(inv.expiresAt);
    const end = await windowEnd(inv.scheduleId);
    if (end !== null) return new Date(end + INVITE_GRACE_DAYS * DAY_MS);
    const made = inv.createdAt ? new Date(inv.createdAt).getTime() : 0;
    return new Date(made + INVITE_FALLBACK_DAYS * DAY_MS);
  }

  async function isExpired(inv, nowMs) {
    const t = (await inviteExpiresAt(inv)).getTime();
    return !(t > (nowMs || Date.now()));
  }

  /* { inv, expired }. A revoked or unknown token gives { inv: null }, which
     callers treat as "not an invite" exactly as before. */
  async function resolveInvite(tok) {
    const i = await invites();
    if (!i) return { inv: null, expired: false };
    const inv = await i.findOne({ _id: tok });
    if (!inv || inv.revokedAt) return { inv: null, expired: false };
    if (await isExpired(inv)) return { inv: null, expired: true };
    return { inv, expired: false };
  }

  /* What a creator's page is allowed to know. Never capacity, never
     booked — a number computed here, or nothing. */
  /* How many bookings a day already holds, and how many more it may take.
     A venue that offers five arrival times but will only have one team
     that evening is the normal case, not an edge one. */
  async function dayCounts(schedule) {
    const cap = Math.max(0, Math.floor(Number(schedule.maxPerDay) || 0));
    const used = new Map();
    if (!cap) return { cap: 0, used };
    const rows = await (await bookings())
      .find({ scheduleId: schedule._id, status: "confirmed" }).toArray();
    rows.forEach((r) => used.set(r.date, (used.get(r.date) || 0) + 1));
    return { cap, used };
  }

  /* Is this booking one too many for its day?

     Counting before the insert would let two people racing on two
     different times of the same day both pass. So the booking goes in
     first and the day is then arbitrated: the rows are put in the order
     they were made, and anything past the cap is the one that loses.
     Every racer reads the same list and reaches the same verdict, so
     exactly `cap` bookings survive without a counter to drift. */
  async function dayOverflow(schedule, date, selfId) {
    const cap = Math.max(0, Math.floor(Number(schedule.maxPerDay) || 0));
    if (!cap) return false;
    const rows = await (await bookings())
      .find({ scheduleId: schedule._id, date, status: "confirmed" }).toArray();
    if (rows.length <= cap) return false;
    rows.sort((a, b) =>
      (new Date(a.bookedAt || 0) - new Date(b.bookedAt || 0)) || String(a._id).localeCompare(String(b._id)));
    return rows.slice(cap).some((r) => String(r._id) === String(selfId));
  }

  async function publicView(schedule, now) {
    const s = await slots();
    const rows = await s.find({ scheduleId: schedule._id }).sort({ date: 1, time: 1 }).toArray();
    const closed = new Set(schedule.closedDates || []);
    const { cap, used } = await dayCounts(schedule);
    const byDate = new Map();

    rows.forEach((r) => {
      const past = B.deadlinePassed(r.startsAt, schedule.deadlineHours, now);
      const dayFull = cap > 0 && (used.get(r.date) || 0) >= cap;
      const left = closed.has(r.date) || past || dayFull ? 0 : B.spotsLeft(r);
      const day = byDate.get(r.date) || { date: r.date, blocked: closed.has(r.date), spotsLeft: 0, slots: [] };
      day.spotsLeft += left;
      day.slots.push({ id: r._id, time: r.time, spotsLeft: left, note: r.note || "" });
      if (dayFull) day.dayFull = true;
      byDate.set(r.date, day);
    });

    return {
      maxPerDay: cap,
      venueName: schedule.venueName || "",
      timezone: schedule.timezone,
      noteForCreator: schedule.noteForCreator || "",
      maxPartySize: schedule.maxPartySize || 1,
      status: schedule.status,
      dates: [...byDate.values()]
    };
  }

  /* ---- staff: the schedule ------------------------------------------ */

  app.post("/api/booking/schedule", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const campaignId = String(body.campaignId || "").trim();
    if (!campaignId) return res.status(400).json({ error: "Which campaign?" });

    const tz = String(body.timezone || "Asia/Seoul").trim();
    if (B.wallClockToInstant("2026-01-01", "12:00", tz) == null) {
      return res.status(400).json({ error: "That time zone is not one this server recognises." });
    }

    try {
      const s = await schedules();
      const existing = await s.findOne({ campaignId });
      const patch = {
        timezone: tz,
        slotMinutes: Math.max(5, Math.floor(Number(body.slotMinutes) || 90)),
        status: ["open", "paused", "closed"].includes(body.status) ? body.status : (existing ? existing.status : "open"),
        deadlineHours: Math.max(0, Math.floor(Number(body.deadlineHours) || 0)),
        maxPartySize: Math.max(1, Math.floor(Number(body.maxPartySize) || 1)),
        /* how many bookings the venue will take in one day, whatever times
           are on offer. 0 is "as many as the times allow", which is what
           every schedule written before this did. */
        maxPerDay: Math.max(0, Math.min(500, Math.floor(Number(body.maxPerDay) || 0))),
        venueName: String(body.venueName || "").slice(0, 200),
        noteForCreator: String(body.noteForCreator || "").slice(0, 2000),
        updatedAt: new Date()
      };
      /* The weekly rule the dates were generated from. Stored so the setup
         screen can show it back and regenerate, never read to decide what is
         bookable — the slots are the truth, as they always were. */
      if (body.rule && typeof body.rule === "object") patch.rule = body.rule;
      if (body.mode === "request" || body.mode === "instant") patch.mode = body.mode;
      if (body.language === "en" || body.language === "ko") patch.language = body.language;
      if (body.requestExpiryHours != null) {
        patch.requestExpiryHours = Math.max(0, Math.min(336, Math.floor(Number(body.requestExpiryHours) || 0)));
      }
      if (Array.isArray(body.closedDates)) {
        patch.closedDates = body.closedDates.map(B.normDate).filter(Boolean);
      }

      if (existing) {
        await s.updateOne({ _id: existing._id }, { $set: patch });
        return res.json({ ok: true, schedule: { ...existing, ...patch } });
      }
      const doc = {
        _id: newId("sch"), campaignId, publicToken: token(24),
        closedDates: patch.closedDates || [], createdAt: new Date(), ...patch
      };
      await s.insertOne(doc);
      return res.json({ ok: true, schedule: doc });
    } catch (err) {
      console.error("POST /api/booking/schedule failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Everything staff needs for one campaign, in one request: the
     schedule, its slots with real numbers, and the bookings. */
  app.get("/api/booking/campaign/:campaignId", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    try {
      const s = await schedules();
      const schedule = await s.findOne({ campaignId: req.params.campaignId });
      if (!schedule) return res.json({ ok: true, schedule: null, slots: [], bookings: [], invites: [] });

      const [slotRows, bookingRows, inviteRows] = await Promise.all([
        (await slots()).find({ scheduleId: schedule._id }).sort({ date: 1, time: 1 }).toArray(),
        (await bookings()).find({ campaignId: req.params.campaignId, status: "confirmed" })
          .sort({ startsAt: 1 }).toArray(),
        (await invites()).find({ campaignId: req.params.campaignId, revokedAt: null }).toArray()
      ]);
      return res.json({ ok: true, schedule, slots: slotRows, bookings: bookingRows, invites: inviteRows });
    } catch (err) {
      console.error("GET /api/booking/campaign failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- the desk: every campaign's bookings in one window -------------

     The booking tab answers "what is happening on this campaign". With
     three restaurants running at once nobody can answer "what is
     happening today" without opening three tabs and holding the clashes
     in their head. This is that question, asked once.

     Deliberately per schedule rather than one sweep of every collection:
     the number of schedules is the number of campaigns, the window is
     capped, and nothing here loads the workspace document — the partner
     route's habit of pulling 862KB per hit is the thing not to copy.

     Times are Korea time throughout. A slot is already wall-clock at the
     venue, and every venue is in Seoul, so the desk reads the dates and
     times as written and does no conversion at all. */
  const DESK_MAX_DAYS = 31;
  const KST_OFFSET_MIN = 9 * 60;

  function kstToday() {
    return new Date(Date.now() + KST_OFFSET_MIN * 60000).toISOString().slice(0, 10);
  }
  const addDaysIso = (d, n) =>
    new Date(new Date(d + "T00:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);

  function deskWindow(q) {
    const from = B.normDate((q || {}).from) || kstToday();
    const to = B.normDate((q || {}).to) || addDaysIso(from, 6);
    if (to < from) return { error: "The window ends before it starts." };
    const days = Math.round((new Date(to + "T00:00:00Z") - new Date(from + "T00:00:00Z")) / 86400000) + 1;
    if (days > DESK_MAX_DAYS) {
      return { error: `That is ${days} days. The desk shows at most ${DESK_MAX_DAYS} at a time.` };
    }
    return { from, to, days };
  }

  /* Everything the desk draws, for one window. */
  async function deskData(win) {
    const scheds = await (await schedules()).find({}).toArray();
    const sl = await slots(), bk = await bookings(), inv = await invites();
    const out = { schedules: [], slots: [], bookings: [], invites: [] };
    const inWin = (d) => d >= win.from && d <= win.to;

    for (const sc of scheds) {
      out.schedules.push({
        _id: sc._id, campaignId: sc.campaignId, venueName: sc.venueName || "",
        status: sc.status || "open", mode: sc.mode || "request",
        maxPerDay: sc.maxPerDay || 0, maxPartySize: sc.maxPartySize || 1,
        slotMinutes: sc.slotMinutes || 90, deadlineHours: sc.deadlineHours || 0,
        closedDates: sc.closedDates || [], rule: sc.rule || null, publicToken: sc.publicToken
      });
      (await sl.find({ scheduleId: sc._id }).toArray())
        .filter((x) => inWin(x.date))
        .forEach((x) => out.slots.push({
          _id: x._id, scheduleId: x.scheduleId, date: x.date, time: x.time,
          capacity: x.capacity || 0, booked: x.booked || 0, status: x.status || "open", note: x.note || ""
        }));
      (await bk.find({ scheduleId: sc._id, status: "confirmed" }).toArray())
        .filter((x) => inWin(x.date))
        .forEach((x) => out.bookings.push({
          _id: x._id, scheduleId: x.scheduleId, campaignId: x.campaignId, slotId: x.slotId,
          participantId: x.participantId || null, creatorId: x.creatorId || null,
          date: x.date, time: x.time, partySize: x.partySize || 1,
          guest: { name: (x.guest || {}).name || "", handle: (x.guest || {}).handle || "" },
          source: x.source || "", overCapacity: !!x.overCapacity, overDailyLimit: !!x.overDailyLimit,
          updatedAt: x.updatedAt || x.bookedAt || null
        }));
      /* a link that was sent and never used is the chase list that fills
         the grid, so the desk needs the invites as well as the bookings */
      (await inv.find({ scheduleId: sc._id, revokedAt: null }).toArray())
        .forEach((x) => out.invites.push({
          _id: x._id, scheduleId: x.scheduleId, campaignId: x.campaignId,
          participantId: x.participantId || null, creatorId: x.creatorId || null,
          handle: x.handle || "", name: x.name || "", createdAt: x.createdAt || null, expiresAt: x.expiresAt || null
        }));
    }
    return out;
  }

  app.get("/api/booking/desk", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const win = deskWindow(req.query);
    if (win.error) return res.status(400).json({ error: win.error });
    try {
      const data = await deskData(win);
      return res.json({ ok: true, from: win.from, to: win.to, today: kstToday(), ...data });
    } catch (err) {
      console.error("GET /api/booking/desk failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* The cheap half of the same question, for the poll. Three people and
     a creator booking from their phone all change this page, so it has
     to notice — but noticing must not cost what drawing costs. */
  app.get("/api/booking/desk/meta", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const win = deskWindow(req.query);
    if (win.error) return res.status(400).json({ error: win.error });
    try {
      const data = await deskData(win);
      let last = "";
      data.bookings.forEach((b) => {
        const at = b.updatedAt ? new Date(b.updatedAt).toISOString() : "";
        if (at > last) last = at;
      });
      /* counts and the newest change together: a move that keeps the
         count the same still moves lastChange, and a cancel that moves
         nothing still moves the count */
      return res.json({ ok: true, from: win.from, to: win.to,
        slots: data.slots.length, bookings: data.bookings.length, lastChange: last });
    } catch (err) {
      console.error("GET /api/booking/desk/meta failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- staff: slots -------------------------------------------------- */

  app.post("/api/booking/slot", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const check = B.validateSlot(body);
    if (!check.ok) return res.status(400).json({ error: check.message, code: check.code });

    try {
      const s = await schedules();
      const schedule = await s.findOne({ _id: String(body.scheduleId || "") });
      if (!schedule) return res.status(404).json({ error: "No booking schedule for that campaign yet." });

      const startsAt = B.wallClockToInstant(check.date, check.time, schedule.timezone);
      if (!startsAt) return res.status(400).json({ error: "That date and time could not be resolved in " + schedule.timezone + "." });
      const endsAt = new Date(startsAt.getTime() + (schedule.slotMinutes || 90) * 60000);

      const doc = {
        _id: newId("slt"), scheduleId: schedule._id, campaignId: schedule.campaignId,
        date: check.date, time: check.time, startsAt, endsAt, timezone: schedule.timezone,
        capacity: check.capacity, booked: 0, status: "open",
        note: String(body.note || "").slice(0, 200),
        createdAt: new Date(), updatedAt: new Date()
      };
      await (await slots()).insertOne(doc);
      return res.json({ ok: true, slot: doc });
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(409).json({ error: "That time already exists on that date." });
      }
      console.error("POST /api/booking/slot failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Fifteen days of availability in one request.

     The weekly rule is expanded in the browser — the preview the person
     approved and what gets written have to be the same list, and one
     expander means they cannot drift. This end validates every row the
     same way the single-slot route does, and a time that already exists
     on that date is skipped rather than refused: generating twice is a
     normal thing to do after editing a rule, and it must never duplicate
     a day or disturb a booked one. */
  app.post("/api/booking/slots/bulk", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const rows = Array.isArray(body.slots) ? body.slots : [];
    if (!rows.length) return res.status(400).json({ error: "No dates to add." });
    if (rows.length > 400) return res.status(400).json({ error: "That is more than 400 times — narrow the date range." });

    try {
      const s = await schedules();
      const schedule = await s.findOne({ _id: String(body.scheduleId || "") });
      if (!schedule) return res.status(404).json({ error: "No booking schedule for that campaign yet." });

      const sl = await slots();
      const already = new Set((await sl.find({ scheduleId: schedule._id }).toArray()).map((x) => x.date + " " + x.time));
      const created = [];
      const skipped = [];
      const refused = [];

      for (const row of rows) {
        const check = B.validateSlot(row);
        if (!check.ok) { refused.push({ row, why: check.message }); continue; }
        const stamp = check.date + " " + check.time;
        if (already.has(stamp)) { skipped.push(stamp); continue; }
        const startsAt = B.wallClockToInstant(check.date, check.time, schedule.timezone);
        if (!startsAt) { refused.push({ row, why: "unreadable in " + schedule.timezone }); continue; }
        const minutes = Math.max(5, Math.floor(Number(row.minutes) || schedule.slotMinutes || 90));
        already.add(stamp);
        created.push({
          _id: newId("slt"), scheduleId: schedule._id, campaignId: schedule.campaignId,
          date: check.date, time: check.time, startsAt,
          endsAt: new Date(startsAt.getTime() + minutes * 60000),
          timezone: schedule.timezone, capacity: check.capacity, booked: 0, status: "open",
          note: String(row.note || "").slice(0, 200),
          generated: true, createdAt: new Date(), updatedAt: new Date()
        });
      }

      if (created.length) {
        try { await sl.insertMany(created, { ordered: false }); }
        catch (err) { if (!err || err.code !== 11000) throw err; }
      }
      return res.json({ ok: true, created: created.length, skipped: skipped.length, refused });
    } catch (err) {
      console.error("POST /api/booking/slots/bulk failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Clearing a range before regenerating. Only ever removes slots nobody
     has booked; a booked day survives a rule change and is reported back
     so the person can move it themselves. */
  app.post("/api/booking/slots/clear", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const from = B.normDate(body.from), to = B.normDate(body.to);
    if (!from || !to) return res.status(400).json({ error: "A date range, as YYYY-MM-DD." });
    try {
      const s = await schedules();
      const schedule = await s.findOne({ _id: String(body.scheduleId || "") });
      if (!schedule) return res.status(404).json({ error: "No booking schedule for that campaign yet." });

      const sl = await slots();
      const bkCol = await bookings();
      const inRange = (await sl.find({ scheduleId: schedule._id }).toArray())
        .filter((x) => x.date >= from && x.date <= to);
      let removed = 0;
      const kept = [];
      for (const slot of inRange) {
        const live = await bkCol.find({ slotId: slot._id, status: { $ne: "cancelled" } }).toArray();
        if (live.length) { kept.push(slot.date + " " + slot.time); continue; }
        await sl.deleteOne({ _id: slot._id });
        removed++;
      }
      return res.json({ ok: true, removed, kept });
    } catch (err) {
      console.error("POST /api/booking/slots/clear failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  app.patch("/api/booking/slot/:id", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    try {
      const sl = await slots();
      const slot = await sl.findOne({ _id: req.params.id });
      if (!slot) return res.status(404).json({ error: "No such slot." });

      const patch = { updatedAt: new Date() };
      if (body.capacity != null) {
        const c = B.capacityChange(slot, body.capacity);
        if (!c.ok) return res.status(409).json({ error: c.message, code: c.code, booked: c.booked });
        patch.capacity = c.capacity;
      }
      if (body.status === "open" || body.status === "closed") patch.status = body.status;
      if (body.note != null) patch.note = String(body.note).slice(0, 200);

      /* A new date or time. The bookings on the slot go with it — the
         seat is the same seat, just at a different hour — and each one
         records the change, since the creator is not told automatically. */
      let retimed = null;
      if (body.date != null || body.time != null) {
        const check = B.validateSlot({
          date: body.date != null ? body.date : slot.date,
          time: body.time != null ? body.time : slot.time,
          capacity: patch.capacity || slot.capacity
        });
        if (!check.ok) return res.status(400).json({ error: check.message, code: check.code });
        if (check.date !== slot.date || check.time !== slot.time) {
          const schedule = await (await schedules()).findOne({ _id: slot.scheduleId });
          const tz = (schedule && schedule.timezone) || slot.timezone;
          const startsAt = B.wallClockToInstant(check.date, check.time, tz);
          if (!startsAt) return res.status(400).json({ error: "That date and time could not be resolved in " + tz + "." });
          const clash = await sl.findOne({ scheduleId: slot.scheduleId, date: check.date, time: check.time });
          if (clash && clash._id !== slot._id) {
            return res.status(409).json({ error: "There is already a slot at " + check.date + " " + check.time + ".", code: "slot-exists" });
          }
          /* keep the slot's own length; fall back to the schedule's */
          const own = slot.endsAt && slot.startsAt ? (new Date(slot.endsAt) - new Date(slot.startsAt)) / 60000 : 0;
          const minutes = own > 0 ? own : ((schedule && schedule.slotMinutes) || 90);
          patch.date = check.date; patch.time = check.time; patch.startsAt = startsAt;
          patch.endsAt = new Date(startsAt.getTime() + minutes * 60000);
          retimed = { from: slot.date + " " + slot.time, to: check.date + " " + check.time };
        }
      }

      try {
        await sl.updateOne({ _id: slot._id }, { $set: patch });
      } catch (err) {
        if (err && err.code === 11000) return res.status(409).json({ error: "There is already a slot at that time.", code: "slot-exists" });
        throw err;
      }
      let moved = 0;
      if (retimed) {
        const bkCol = await bookings();
        const onSlot = await bkCol.find({ slotId: slot._id, status: "confirmed" }).toArray();
        for (const bk of onSlot) {
          await bkCol.updateOne({ _id: bk._id, status: "confirmed" }, {
            $set: { date: patch.date, time: patch.time, startsAt: patch.startsAt, updatedAt: new Date() },
            $push: { history: { at: new Date(), action: "retimed", by: "staff", from: retimed.from, to: retimed.to } }
          });
          moved++;
        }
      }
      return res.json({ ok: true, slot: { ...slot, ...patch }, bookingsMoved: moved });
    } catch (err) {
      console.error("PATCH /api/booking/slot failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* A slot with bookings on it is not deleted out from under them by
     accident: without ?cancelBookings=1 it is refused. With it — which the
     dashboard sends only after the person has confirmed — each booking is
     cancelled (kept on record, seats returned) and then the slot goes. */
  async function deleteSlot(slot, cancelBookings) {
    const bkCol = await bookings();
    const onSlot = await bkCol.find({ slotId: slot._id, status: "confirmed" }).toArray();
    if (onSlot.length && !cancelBookings) return { refused: onSlot.length };
    let cancelled = 0;
    for (const bk of onSlot) if (await staffCancel(bk, "slot deleted by staff")) cancelled++;
    await (await slots()).deleteOne({ _id: slot._id });
    return { cancelled };
  }
  const wantsCancel = (req) => /^(1|true|yes)$/i.test(String(req.query.cancelBookings || (req.body || {}).cancelBookings || ""));

  app.delete("/api/booking/slot/:id", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    try {
      const sl = await slots();
      const slot = await sl.findOne({ _id: req.params.id });
      if (!slot) return res.status(404).json({ error: "No such slot." });
      const r = await deleteSlot(slot, wantsCancel(req));
      if (r.refused) {
        return res.status(409).json({
          error: r.refused + " booking" + (r.refused === 1 ? " is" : "s are") + " on that slot — delete it with its bookings cancelled, or close the slot instead.",
          code: "slot-has-bookings", bookings: r.refused
        });
      }
      return res.json({ ok: true, cancelled: r.cancelled });
    } catch (err) {
      console.error("DELETE /api/booking/slot failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Blocking a whole day leaves each slot's own status alone, so
     un-blocking restores what was there rather than reopening slots
     somebody had closed one at a time. */
  app.post("/api/booking/date", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const date = B.normDate(body.date);
    if (!date) return res.status(400).json({ error: "A date as YYYY-MM-DD, please." });
    try {
      const s = await schedules();
      const schedule = await s.findOne({ _id: String(body.scheduleId || "") });
      if (!schedule) return res.status(404).json({ error: "No booking schedule for that campaign yet." });
      const op = body.closed ? { $addToSet: { closedDates: date } } : { $pull: { closedDates: date } };
      await s.updateOne({ _id: schedule._id }, { ...op, $set: { updatedAt: new Date() } });
      const after = await s.findOne({ _id: schedule._id });
      return res.json({ ok: true, closedDates: after.closedDates || [] });
    } catch (err) {
      console.error("POST /api/booking/date failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Every slot on one date, and the date's block if it had one. Refused
     while any of them has bookings unless cancelBookings is set, so one
     click cannot quietly cancel a day of visits. */
  app.post("/api/booking/date/delete", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const date = B.normDate(body.date);
    if (!date) return res.status(400).json({ error: "A date as YYYY-MM-DD, please." });
    try {
      const s = await schedules();
      const schedule = await s.findOne({ _id: String(body.scheduleId || "") });
      if (!schedule) return res.status(404).json({ error: "No booking schedule for that campaign yet." });
      const daySlots = await (await slots()).find({ scheduleId: schedule._id, date }).toArray();
      const cancel = wantsCancel(req);
      if (!cancel) {
        const bkCol = await bookings();
        let n = 0;
        for (const sl of daySlots) n += (await bkCol.find({ slotId: sl._id, status: "confirmed" }).toArray()).length;
        if (n) {
          return res.status(409).json({ error: n + " booking" + (n === 1 ? " is" : "s are") + " on " + date + ".",
            code: "date-has-bookings", bookings: n });
        }
      }
      let cancelled = 0;
      for (const sl of daySlots) cancelled += (await deleteSlot(sl, true)).cancelled || 0;
      await s.updateOne({ _id: schedule._id }, { $pull: { closedDates: date }, $set: { updatedAt: new Date() } });
      return res.json({ ok: true, slots: daySlots.length, cancelled });
    } catch (err) {
      console.error("POST /api/booking/date/delete failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- staff: one booking ------------------------------------------- */

  /* Unlock one creator change. Sets the flag the creator move/cancel
     routes require; a creator move clears it again in the same write.
     Idempotent: unlocking an unlocked booking writes nothing. */
  app.post("/api/booking/booking/:id/unlock", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ _id: req.params.id });
      if (!bk || bk.status !== "confirmed") return res.status(404).json({ error: "No such booking." });
      if (isUnlocked(bk)) return res.json({ ok: true, unlocked: true, unchanged: true });
      const done = await bkCol.updateOne(
        { _id: bk._id, status: "confirmed", creatorUnlocked: { $ne: true } },
        { $set: { creatorUnlocked: true, updatedAt: new Date() },
          $push: { history: { at: new Date(), action: "unlocked", by: "staff" } } }
      );
      return res.json({ ok: true, unlocked: true, unchanged: !done.modifiedCount });
    } catch (err) {
      console.error("POST /api/booking/booking/unlock failed:", err.message);
      return res.status(502).json({ error: "Could not unlock that booking." });
    }
  }));

  /* Cancel from the dashboard. Recorded as staff, not as the creator. */
  app.post("/api/booking/booking/:id/cancel", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    const reason = String(body.reason || "").trim().slice(0, 500);
    if (body.adminAction && !reason) return res.status(400).json({ error: "Add a reason before cancelling this visit." });
    try {
      const bk = await (await bookings()).findOne({ _id: req.params.id });
      if (!bk) return res.status(404).json({ error: "No such booking." });
      if (bk.status !== "confirmed") return res.json({ ok: true, alreadyCancelled: true });
      const did = await staffCancel(bk, reason || "cancelled by staff");
      return res.json({ ok: true, alreadyCancelled: !did });
    } catch (err) {
      console.error("POST /api/booking/booking/cancel failed:", err.message);
      return res.status(502).json({ error: "Could not cancel that booking." });
    }
  }));

  /* Edit a booking's party size and staff note. More people claim the
     extra seats atomically, like any booking; fewer give seats back. A
     person may overfill the slot on purpose (overCapacity), as with a
     staff move. The time is changed with Move, not here. */
  app.patch("/api/booking/booking/:id", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const body = req.body || {};
    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ _id: req.params.id });
      if (!bk || bk.status !== "confirmed") return res.status(404).json({ error: "No such booking." });
      const set = { updatedAt: new Date() };
      const hist = { at: new Date(), action: "edited", by: "staff" };

      if (body.partySize != null) {
        const next = Math.floor(Number(body.partySize));
        if (!Number.isFinite(next) || next < 1 || next > 50) {
          return res.status(400).json({ error: "People has to be a whole number from 1 to 50." });
        }
        const prev = bk.partySize || 1;
        if (next !== prev) {
          const sl = await slots();
          if (next > prev) {
            const plan = B.claimPlan(bk.slotId, next - prev);
            const got = await sl.findOneAndUpdate(plan.filter, plan.update, { returnDocument: "after" });
            if (!got) {
              if (!body.overCapacity) {
                const slot = await sl.findOne({ _id: bk.slotId });
                return res.status(409).json({ error: "Not enough seats left on that slot.", code: "slot_full",
                  free: slot ? Math.max(0, (slot.capacity || 0) - (slot.booked || 0)) : 0 });
              }
              await sl.updateOne({ _id: bk.slotId }, { $inc: { booked: next - prev }, $set: { updatedAt: new Date() } });
              set.overCapacity = true;
            }
          } else {
            const back = B.releasePlan(bk.slotId, prev - next);
            await sl.updateOne(back.filter, back.update);
          }
          set.partySize = next;
          hist.partySize = { from: prev, to: next };
        }
      }
      if (body.staffNote != null) { set.staffNote = String(body.staffNote).slice(0, 500); hist.note = true; }

      const done = await bkCol.updateOne({ _id: bk._id, status: "confirmed" }, { $set: set, $push: { history: hist } });
      if (!done.modifiedCount && set.partySize != null && set.partySize !== bk.partySize) {
        /* cancelled underneath the edit: give the seat change back */
        const d = set.partySize - (bk.partySize || 1);
        const sl = await slots();
        if (d > 0) { const b2 = B.releasePlan(bk.slotId, d); await sl.updateOne(b2.filter, b2.update); }
        else if (d < 0) await sl.updateOne({ _id: bk.slotId }, { $inc: { booked: -d } });
        return res.status(409).json({ error: "That booking was cancelled while you were editing it." });
      }
      return res.json({ ok: true, booking: { ...bk, ...set } });
    } catch (err) {
      console.error("PATCH /api/booking/booking failed:", err.message);
      return res.status(502).json({ error: "Could not edit that booking." });
    }
  }));

  /* The clean slate.

     Everything this campaign's booking owns: the schedule, its dates,
     the invite links and every booking, confirmed or not. There is no
     undo, so the campaign id has to be repeated in ?confirm= — a
     mis-routed DELETE cannot wipe a live campaign by accident. The
     visit times already projected onto the roster live in the workspace
     document, not here; the dashboard clears those itself, because only
     it knows which of them a person typed by hand. */
  app.delete("/api/booking/campaign/:campaignId", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const campaignId = String(req.params.campaignId || "").trim();
    if (!campaignId) return res.status(400).json({ error: "Which campaign?" });
    if (String(req.query.confirm || "") !== campaignId) {
      return res.status(400).json({ error: "Deleting a campaign's booking needs ?confirm=<campaignId>." });
    }
    try {
      const s = await schedules();
      const schedule = await s.findOne({ campaignId });
      if (!schedule) return res.json({ ok: true, alreadyGone: true, slots: 0, bookings: 0, invites: 0 });

      const sl = await slots(), bk = await bookings(), inv = await invites();
      const slotRows = await sl.find({ scheduleId: schedule._id }).toArray();
      const bookingRows = await bk.find({ campaignId }).toArray();
      const inviteRows = await inv.find({ campaignId }).toArray();

      for (const row of slotRows) await sl.deleteOne({ _id: row._id });
      for (const row of bookingRows) await bk.deleteOne({ _id: row._id });
      for (const row of inviteRows) await inv.deleteOne({ _id: row._id });
      await s.deleteOne({ _id: schedule._id });

      console.log("Booking deleted for %s: %d slots, %d bookings, %d invites",
        campaignId, slotRows.length, bookingRows.length, inviteRows.length);
      return res.json({ ok: true, slots: slotRows.length, bookings: bookingRows.length, invites: inviteRows.length });
    } catch (err) {
      console.error("DELETE /api/booking/campaign failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- staff: invites ------------------------------------------------ */

  /* The one place an invite is made: the staff route below and the approval email (inviteFor, returned from this mount)
     both come through here, so the same rules apply: the campaign has a schedule, the brand accepted the creator, and an
     existing live invite is reused. Returns { ok, invite, reused } or { ok: false, status, error }. */
  async function ensureInvite(input, opts) {
    const campaignId = String(input.campaignId || "").trim();
    const participantId = String(input.participantId || "").trim();
    if (!campaignId || !participantId) return { ok: false, status: 400, error: "A campaign and a roster row are both required." };
    const s = await schedules();
    const schedule = await s.findOne({ campaignId });
    if (!schedule) return { ok: false, status: 404, error: "Set up booking for this campaign first." };
    /* fail closed: with no brand-accept check wired, no link is made */
    if (typeof isBrandAccepted !== "function") return { ok: false, status: 503, error: "Booking links are not available right now." };
    if (!await isBrandAccepted(campaignId, participantId)) {
      return { ok: false, status: 403, error: "Only creators accepted by the brand can receive a booking link." };
    }

    const i = await invites();
    /* opts.fresh (reissue): always make a new link and leave the old ones for the caller to retire AFTER this succeeds */
    const existing = (opts && opts.fresh) ? null : await i.findOne({ campaignId, participantId, revokedAt: null });
    if (existing) {
      if (!await isExpired(existing)) return { ok: true, invite: existing, reused: true };
      /* an expired link is never handed out again: retire it and make a fresh one */
      await i.updateOne({ _id: existing._id }, { $set: { revokedAt: new Date(), revokedBy: "expired" } });
    }

    const doc = {
      _id: token(24), campaignId, scheduleId: schedule._id, participantId,
      creatorId: String(input.creatorId || "") || null,
      name: String(input.name || "").slice(0, 120),
      handle: String(input.handle || "").slice(0, 120),
      createdAt: new Date(), expiresAt: await newInviteExpiry(schedule._id, Date.now()), usedAt: null, revokedAt: null
    };
    await i.insertOne(doc);
    return { ok: true, invite: doc };
  }

  app.post("/api/booking/invite", requireStaff(async (req, res) => {
    if (badOrigin(req, res)) return;
    if (needsDb(res)) return;
    const body = req.body || {};

    try {
      const r = await ensureInvite(body);
      if (!r.ok) return res.status(r.status).json({ error: r.error });
      return res.json(r.reused ? { ok: true, invite: r.invite, reused: true } : { ok: true, invite: r.invite });
    } catch (err) {
      console.error("POST /api/booking/invite failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* Revoke: the live link for this creator stops working at once.
     Reissue: revoke, then make a new one with a fresh expiry, same rules as
     any invite (schedule exists, brand accepted). The creator's booking and
     its manage link are left alone. */
  async function revokeLive(campaignId, participantId, by, exceptId) {
    const i = await invites();
    const live = (await i.find({ campaignId, participantId, revokedAt: null }).toArray()).filter((row) => row._id !== exceptId);
    for (const row of live) {
      await i.updateOne({ _id: row._id }, { $set: { revokedAt: new Date(), revokedBy: by } });
    }
    return live;
  }

  app.post("/api/booking/invite/revoke", requireStaff(async (req, res) => {
    if (badOrigin(req, res)) return;
    if (needsDb(res)) return;
    const campaignId = String((req.body || {}).campaignId || "").trim();
    const participantId = String((req.body || {}).participantId || "").trim();
    if (!campaignId || !participantId) return res.status(400).json({ error: "A campaign and a roster row are both required." });
    try {
      const live = await revokeLive(campaignId, participantId, String((req.session || {}).email || "staff"));
      return res.json({ ok: true, revoked: live.length });
    } catch (err) {
      console.error("POST /api/booking/invite/revoke failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  app.post("/api/booking/invite/reissue", requireStaff(async (req, res) => {
    if (badOrigin(req, res)) return;
    if (needsDb(res)) return;
    const body = req.body || {};
    const campaignId = String(body.campaignId || "").trim();
    const participantId = String(body.participantId || "").trim();
    if (!campaignId || !participantId) return res.status(400).json({ error: "A campaign and a roster row are both required." });
    try {
      /* refuse first, so a failed reissue never leaves the creator without a link */
      const s = await schedules();
      if (!await s.findOne({ campaignId })) return res.status(404).json({ error: "Set up booking for this campaign first." });
      if (typeof isBrandAccepted !== "function") return res.status(503).json({ error: "Booking links are not available right now." });
      if (!await isBrandAccepted(campaignId, participantId)) {
        return res.status(403).json({ error: "Only creators accepted by the brand can receive a booking link." });
      }
      /* new link first, then retire the old ones: a failure in between leaves the creator with a working link, never with none */
      const i = await invites();
      const live = await i.find({ campaignId, participantId, revokedAt: null }).toArray();
      const prev = live[live.length - 1] || {};
      const r = await ensureInvite(Object.assign({}, body, {
        creatorId: body.creatorId || prev.creatorId, name: body.name || prev.name, handle: body.handle || prev.handle
      }), { fresh: true });
      if (!r.ok) return res.status(r.status).json({ error: r.error });
      const old = await revokeLive(campaignId, participantId, String((req.session || {}).email || "staff"), r.invite._id);
      /* opt-in (rotateManage: true): after a suspected leak, also replace the manage link of the creator's confirmed booking.
         The old manage link stops working; the creator gets the new one through the new invite (manage-link on request). */
      let rotated = 0;
      if (body.rotateManage === true) {
        const rot = await (await bookings()).updateOne({ campaignId, participantId, status: "confirmed" }, { $set: { manageToken: token(24) } });
        rotated = (rot && (rot.modifiedCount || rot.matchedCount)) ? 1 : 0;
      }
      return res.json({ ok: true, invite: r.invite, revoked: old.length, manageRotated: rotated });
    } catch (err) {
      console.error("POST /api/booking/invite/reissue failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- staff: moving and matching a booking --------------------------

     Staff can do two things a creator cannot: move somebody into a slot
     that is already full, and attach an unmatched public booking to a
     roster row. Both are real decisions a person is entitled to make, so
     they are recorded rather than prevented. */

  app.post("/api/booking/booking/:id/move", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const nextSlotId = String((req.body || {}).slotId || "").trim();
    const adminReason = String((req.body || {}).reason || "").trim().slice(0, 500);
    const over = !!(req.body || {}).overCapacity;
    if (!nextSlotId) return res.status(400).json({ error: "Which slot?" });
    if ((req.body || {}).adminAction && !adminReason) return res.status(400).json({ error: "Add an admin note explaining this date change." });

    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ _id: req.params.id });
      if (!bk || bk.status !== "confirmed") return res.status(404).json({ error: "No such booking." });
      if (bk.slotId === nextSlotId) return res.json({ ok: true, unchanged: true });

      const sl = await slots();
      const next = await sl.findOne({ _id: nextSlotId, scheduleId: bk.scheduleId });
      if (!next) return res.status(404).json({ error: "No such slot." });

      const previousSlotId = bk.slotId;
      const seats = bk.partySize;

      /* The day cap is a separate limit from the slot's seats, and until
         now the staff move only saw the seats: moving somebody into an
         empty time on a day already at its cap went through in silence.
         A person may still do it — this is the override the dashboard is
         for — but they have to be told, and it is written down. Moving
         within the same day never trips it: the day's count is unchanged. */
      const schedule = await (await schedules()).findOne({ _id: bk.scheduleId });
      const dayCap = Math.max(0, Math.floor(Number((schedule || {}).maxPerDay) || 0));
      const overDaily = !!(req.body || {}).overDaily;
      let dayCount = 0;
      if (dayCap && next.date !== bk.date) {
        dayCount = (await bkCol.find({ scheduleId: bk.scheduleId, date: next.date, status: "confirmed" })
          .toArray()).length;
        if (dayCount >= dayCap && !overDaily) {
          return res.status(409).json({
            error: `${next.date} already has ${dayCount} booking${dayCount === 1 ? "" : "s"}, and the limit is `
              + `${dayCap} a day. Moving this one there goes over the daily limit.`,
            code: "day_full", dayCount, maxPerDay: dayCap
          });
        }
      }
      const breaksDayCap = !!(dayCap && next.date !== bk.date && dayCount >= dayCap);

      /* the same claim the creator's move makes; only the fallback differs */
      const plan = B.claimPlan(next._id, seats);
      let claimed = await sl.findOneAndUpdate(plan.filter, plan.update, { returnDocument: "after" });
      if (!claimed) {
        if (!over) {
          return res.status(409).json({
            error: "That slot is full.", code: "slot_full",
            free: Math.max(0, (next.capacity || 0) - (next.booked || 0))
          });
        }
        /* deliberately past capacity, because a person said so. The seat
           count still moves, so the slot reads over-booked rather than
           quietly hiding an extra visitor. */
        await sl.updateOne({ _id: next._id }, { $inc: { booked: seats }, $set: { updatedAt: new Date() } });
      }

      try {
        const done = await bkCol.updateOne(
          { _id: bk._id, status: "confirmed", slotId: previousSlotId },
          { $set: { slotId: next._id, date: next.date, time: next.time, startsAt: next.startsAt,
                    source: "staff", overCapacity: over && !claimed,
                    overDailyLimit: breaksDayCap, updatedAt: new Date() },
            $push: { history: { at: new Date(), action: "moved", by: "staff",
                     /* with three people on one desk, "who moved this?" is
                        the question that gets asked; the session knows */
                     byEmail: (req.session || {}).email || "",
                     from: bk.date + " " + bk.time, to: next.date + " " + next.time,
                     overCapacity: over && !claimed,
                     overDailyLimit: breaksDayCap,
                     reason: adminReason || undefined,
                     dayLimit: breaksDayCap ? dayCap : undefined,
                     dayCountBefore: breaksDayCap ? dayCount : undefined } } }
        );
        if (!done.modifiedCount) throw new Error("booking changed underneath the move");
      } catch (err) {
        const back = B.releasePlan(next._id, seats);
        await sl.updateOne(back.filter, back.update);
        throw err;
      }

      const release = B.releasePlan(previousSlotId, seats);
      await sl.updateOne(release.filter, release.update);
      return res.json({ ok: true, overCapacity: over && !claimed,
        overDailyLimit: breaksDayCap, maxPerDay: dayCap || 0, dayCount: breaksDayCap ? dayCount + 1 : undefined });
    } catch (err) {
      console.error("POST /api/booking/booking/move failed:", err.message);
      return res.status(502).json({ error: "Could not move that booking." });
    }
  }));

  /* Points an unmatched booking at a roster row. Creates nothing: if the
     person is not on the roster, adding them is a separate decision made
     in the roster itself. The partial unique index still applies, so a row
     that already has a confirmed booking cannot take a second. */
  app.post("/api/booking/booking/:id/match", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const participantId = String((req.body || {}).participantId || "").trim();
    if (!participantId) return res.status(400).json({ error: "Which roster row?" });
    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ _id: req.params.id });
      if (!bk || bk.status !== "confirmed") return res.status(404).json({ error: "No such booking." });
      if (bk.participantId) return res.status(409).json({ error: "That booking is already matched." });

      try {
        await bkCol.updateOne({ _id: bk._id }, {
          $set: { participantId, updatedAt: new Date() },
          $push: { history: { at: new Date(), action: "matched", by: "staff", to: participantId } }
        });
      } catch (err) {
        if (err && err.code === 11000) {
          return res.status(409).json({ error: "That roster row already has a booking on this campaign." });
        }
        throw err;
      }
      return res.json({ ok: true });
    } catch (err) {
      console.error("POST /api/booking/booking/match failed:", err.message);
      return res.status(502).json({ error: "Could not match that booking." });
    }
  }));

  /* ---- the public page ----------------------------------------------- */

  /* Both link shapes land here. An invite carries the creator's name and
     handle, so the page fills them in and the booking matches itself; a
     public link asks, and an unmatched answer waits for staff. */
  /* once the team has confirmed with the brand, the creator cannot
     change the booking; the staff routes stay open */
  const UNLOCKED_NOTE = "Vively has allowed a change. You can change your time one time only.";
  const LOCKED_NOTE = "Your booking is confirmed. If you need a change, please contact Vively.";
  /* absent flag = locked. Only a staff unlock sets it, and a creator
     move relocks it in the same write. */
  const isUnlocked = (bk) => !!bk && bk.creatorUnlocked === true;
  const lockFlags = (bk) => isUnlocked(bk)
    ? { locked: false, unlocked: true, contactNote: UNLOCKED_NOTE }
    : { locked: true, unlocked: false, contactNote: LOCKED_NOTE };
  const lockedBody = () => ({ error: LOCKED_NOTE, code: "locked", locked: true, contactNote: LOCKED_NOTE });

  const alreadyBookedBody = () => ({
    error: "You already have a confirmed booking. If you need a change, please contact Vively.",
    code: "already-booked", locked: true
  });

  /* What the booking page may know about an invite: the first name to greet, and which details the invite lacks so the
     page can ask for exactly those. Never the handle, never the full name, never a token. */
  function inviteNeeds(inv) {
    return {
      needName: !String(inv.name || "").trim(),
      needHandle: !B.normHandle(String(inv.handle || "").trim().slice(0, 120))
    };
  }
  function invitePrefill(inv) {
    return Object.assign(
      { name: String(inv.name || "").trim().split(/\s+/)[0] || "", locked: true },
      inviteNeeds(inv)
    );
  }
  /* A typed name or handle is untrusted: control and bidi characters go, a leading = + - @ (a spreadsheet formula) is
     stripped from a name, lengths are capped, and a handle must be Instagram-shaped and not a word every object has
     (constructor, __proto__, toString ...). Anything else comes back empty and the route answers with a friendly 400. */
  const RESERVED_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()).concat("prototype"));
  const HANDLE_SHAPE = /^(?=.*[a-z0-9_])[a-z0-9._]{1,30}$/;
  const CTRL = /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g;
  function cleanTypedName(v) {
    if (typeof v !== "string") return "";
    return v.slice(0, 400).replace(CTRL, "").trim().replace(/^[=+\-@\s]+/, "").slice(0, 120).trim();
  }
  function cleanTypedHandle(v) {
    if (typeof v !== "string") return "";
    const norm = B.normHandle(v.slice(0, 300).replace(CTRL, ""));
    if (!HANDLE_SHAPE.test(norm) || RESERVED_KEYS.has(norm)) return "";
    return "@" + norm;
  }

  app.get("/api/book/:token", async (req, res) => {
    if (needsDb(res, true)) return;
    if (limited(req, res, readLimit, req.params.token)) return;
    res.set("X-Robots-Tag", "noindex, nofollow");
    try {
      const { inv, expired } = await resolveInvite(req.params.token);
      if (expired) return res.status(410).json(expiredBody());
      let schedule = null, prefill = null;

      if (inv) {
        schedule = await (await schedules()).findOne({ _id: inv.scheduleId });
        /* first name only: the page needs to greet the creator, not to
           hand a full name and Instagram handle to whoever holds the link.
           The booking itself still takes both from the invite on the server. */
        prefill = invitePrefill(inv);
      } else {
        schedule = await scheduleByToken(req.params.token);
      }
      if (!schedule) return res.status(404).json(invalidBody());
      if (schedule.status === "paused") {
        return res.json({ ok: true, paused: true, venueName: schedule.venueName || "" });
      }

      const view = await publicView(schedule, Date.now());
      view.prefill = prefill;

      /* an invite that has already been used shows the booking rather
         than an empty picker, so the link doubles as the manage link */
      if (inv) {
        const mine = await (await bookings()).findOne({
          campaignId: inv.campaignId, participantId: inv.participantId, status: "confirmed"
        });
        if (mine) {
          /* no manageToken here: it is given out in the answer to the
             booking itself, or on request through POST .../manage-link */
          view.booking = {
            date: mine.date, time: mine.time, partySize: mine.partySize
          };
          Object.assign(view, lockFlags(mine));
        }
      }
      return res.json({ ok: true, ...view });
    } catch (err) {
      console.error("GET /api/book failed:", err.message);
      return res.status(502).json({ error: GENERIC_ERROR });
    }
  });

  /* The claim. Order matters and is the whole design:

       1. claim the seat atomically — the database decides
       2. insert the booking; the partial unique index decides whether
          this creator already has one
       3. if step 2 fails for any reason, give the seat back

     A leaked seat is invisible and permanent, so step 3 has no early
     return and no condition on why step 2 failed. */
  app.post("/api/book/:token/confirm", async (req, res) => {
    if (needsDb(res, true)) return;
    if (tooBig(req, res)) return;
    if (limited(req, res, writeLimit, req.params.token)) return;
    res.set("X-Robots-Tag", "noindex, nofollow");

    const body = req.body || {};
    const slotId = String(body.slotId || "").trim();
    if (!slotId) return res.status(400).json({ error: "Please choose a time first." });

    try {
      const { inv, expired } = await resolveInvite(req.params.token);
      if (expired) return res.status(410).json(expiredBody());
      const schedule = inv
        ? await (await schedules()).findOne({ _id: inv.scheduleId })
        : await scheduleByToken(req.params.token);
      if (!schedule) return res.status(404).json(invalidBody());
      if (schedule.status !== "open") return res.status(409).json({ error: "Bookings are not open right now." });

      /* An invite's own name and handle always win. A typed value is taken ONLY for the field the invite record
         lacks (a roster row without a full name, a creator without a handle), and only after it is cleaned: a
         creator the invite cannot name must still be able to book (research/pm-next/293). */
      const need = inv ? inviteNeeds(inv) : { needName: true, needHandle: true };
      let name = inv ? String(inv.name || "").trim().slice(0, 120) : "";
      let handleRaw = inv ? String(inv.handle || "").trim().slice(0, 120) : "";
      if (need.needName) name = cleanTypedName(body.name);
      if (need.needHandle) handleRaw = cleanTypedHandle(body.handle);
      const handle = B.normHandle(handleRaw);
      if (!name && !handle) return res.status(400).json({ error: "Please enter your name and Instagram handle.", code: "need-details" });
      if (!name) return res.status(400).json({ error: "Please enter your name.", code: "need-name" });
      if (!handle) {
        const typed = need.needHandle && String(body.handle || "").trim();
        return res.status(400).json({
          error: typed ? "That Instagram handle does not look right. Use letters, numbers, dots and underscores, for example @yourname." : "Please enter your Instagram handle.",
          code: "need-handle"
        });
      }

      const partySize = Math.min(
        Math.max(1, Math.floor(Number(body.partySize) || 1)),
        schedule.maxPartySize || 1
      );

      const sl = await slots();
      const slot = await sl.findOne({ _id: slotId, scheduleId: schedule._id });
      if (!slot) return res.status(404).json({ error: "That time is no longer available." });
      if ((schedule.closedDates || []).includes(slot.date)) {
        return res.status(409).json({ error: "That date is closed.", code: "date-blocked" });
      }
      if (B.deadlinePassed(slot.startsAt, schedule.deadlineHours, Date.now())) {
        return res.status(409).json({ error: "That time can no longer be booked. Please choose a later time.", code: "deadline-passed" });
      }

      /* 0 — an existing confirmed booking for this creator refuses the
         request BEFORE any seat is claimed. The unique indexes below stay
         as the backstop, but their creation failures are only logged, so
         the rule is also checked here. Invites match on participantId,
         public links on the typed handle. */
      const who = [{ "guest.handleNorm": handle }];
      if (inv && typeof inv.participantId === "string") who.push({ participantId: inv.participantId });
      const already = await (await bookings()).findOne({
        campaignId: schedule.campaignId, status: "confirmed", $or: who
      });
      if (already) return res.status(409).json(alreadyBookedBody());

      /* 1 — the claim */
      const plan = B.claimPlan(slot._id, partySize);
      const claimed = await sl.findOneAndUpdate(plan.filter, plan.update, { returnDocument: "after" });
      if (!claimed) {
        const view = await publicView(schedule, Date.now());
        return res.status(409).json({
          error: "Someone else just booked that time. Please choose another.",
          code: "slot_taken", ...view
        });
      }

      /* 2 — the booking */
      const doc = {
        _id: newId("bk"), campaignId: schedule.campaignId, scheduleId: schedule._id, slotId: slot._id,
        participantId: inv ? inv.participantId : null,
        creatorId: inv ? inv.creatorId : null,
        date: slot.date, time: slot.time, startsAt: slot.startsAt, timezone: schedule.timezone,
        partySize, status: "confirmed",
        guest: { name, handle: handleRaw, handleNorm: handle },
        manageToken: token(24), source: inv ? "creator" : "public",
        bookedAt: new Date(), updatedAt: new Date(), movedFrom: null,
        history: [{ at: new Date(), action: "confirmed", by: inv ? "creator" : "public" }]
      };

      try {
        await (await bookings()).insertOne(doc);
      } catch (err) {
        /* 3 — give the seat back, whatever went wrong */
        const back = B.releasePlan(slot._id, partySize);
        await sl.updateOne(back.filter, back.update);
        if (err && err.code === 11000) {
          return res.status(409).json(alreadyBookedBody());
        }
        throw err;
      }

      /* 4 — one booking too many for that day gives everything back */
      if (await dayOverflow(schedule, doc.date, doc._id)) {
        await (await bookings()).deleteOne({ _id: doc._id });
        const back = B.releasePlan(slot._id, partySize);
        await sl.updateOne(back.filter, back.update);
        const view = await publicView(schedule, Date.now());
        return res.status(409).json({
          error: "That day is fully booked. Please choose another date.",
          code: "day_full", ...view
        });
      }

      return res.json({
        ok: true,
        booking: {
          date: doc.date, time: doc.time, partySize, manageToken: doc.manageToken,
          timezone: schedule.timezone, venueName: schedule.venueName || ""
        }
      });
    } catch (err) {
      console.error("POST /api/book confirm failed:", err.message);
      return res.status(502).json({ error: "We could not complete your booking." });
    }
  });

  /* The creator who comes back through the invite link and wants to change,
     cancel or send a post link needs the manage link. It is handed over on
     request (a POST, which a mail scanner or link preview never makes),
     only for a valid, unexpired invite with a confirmed booking of its own. */
  app.post("/api/book/:token/manage-link", async (req, res) => {
    if (needsDb(res, true)) return;
    if (limited(req, res, writeLimit, req.params.token)) return;
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.set("Cache-Control", "no-store");
    try {
      const { inv, expired } = await resolveInvite(req.params.token);
      if (expired) return res.status(410).json(expiredBody());
      if (!inv) return res.status(404).json(invalidBody());
      const mine = await (await bookings()).findOne({
        campaignId: inv.campaignId, participantId: inv.participantId, status: "confirmed"
      });
      if (!mine) return res.status(404).json({ error: "You have no booking yet." });
      return res.json({ ok: true, manageToken: mine.manageToken });
    } catch (err) {
      console.error("POST /api/book manage-link failed:", err.message);
      return res.status(502).json({ error: GENERIC_ERROR });
    }
  });

  /* ---- manage: move and cancel ---------------------------------------- */

  app.get("/api/book/manage/:manageToken", async (req, res) => {
    if (needsDb(res, true)) return;
    if (limited(req, res, readLimit, req.params.manageToken)) return;
    res.set("X-Robots-Tag", "noindex, nofollow");
    try {
      const bk = await (await bookings()).findOne({ manageToken: req.params.manageToken });
      if (!bk || bk.status !== "confirmed") {
        return res.status(404).json(invalidBody());
      }
      const schedule = await (await schedules()).findOne({ _id: bk.scheduleId });
      if (!schedule) return res.status(404).json(invalidBody());

      const view = await publicView(schedule, Date.now());
      view.booking = { date: bk.date, time: bk.time, partySize: bk.partySize };
      Object.assign(view, lockFlags(bk));
      /* the links they have already sent, so the page can say "received" */
      const sent = await (await submissions()).find({ bookingId: bk._id }).toArray();
      view.posts = sent.map((x) => ({ url: x.url, at: x.submittedAt, outcome: x.outcome || null }));
      return res.json({ ok: true, ...view });
    } catch (err) {
      console.error("GET /api/book/manage failed:", err.message);
      return res.status(502).json({ error: GENERIC_ERROR });
    }
  });

  /* Claim the new seat BEFORE releasing the old one.

     The other order loses the creator their seat in the gap if the new
     claim fails — they would end up with nothing, having asked only to
     move. This way a failure leaves them exactly where they were.

     A creator may move only while staff have unlocked the booking, and
     the move relocks it: the update filter requires creatorUnlocked and
     the same write clears it, so two taps cannot move twice. A refused
     or failed move leaves the flag, and the seat counts, as they were. */
  app.post("/api/book/manage/:manageToken/move", async (req, res) => {
    if (needsDb(res, true)) return;
    if (tooBig(req, res)) return;
    if (limited(req, res, writeLimit, req.params.manageToken)) return;

    const nextSlotId = String((req.body || {}).slotId || "").trim();
    if (!nextSlotId) return res.status(400).json({ error: "Please choose a new time first." });

    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ manageToken: req.params.manageToken });
      if (!bk || bk.status !== "confirmed") return res.status(404).json(invalidBody());
      /* locked: refuse before any seat is claimed or released */
      if (!isUnlocked(bk)) return res.status(409).json(lockedBody());
      /* the same slot is not a change: nothing written, flag kept */
      if (bk.slotId === nextSlotId) {
        return res.json({
          ok: true, unchanged: true,
          booking: { date: bk.date, time: bk.time, partySize: bk.partySize, manageToken: bk.manageToken }
        });
      }

      const schedule = await (await schedules()).findOne({ _id: bk.scheduleId });
      if (!schedule || schedule.status !== "open") return res.status(409).json({ error: "Bookings are not open right now." });

      const sl = await slots();
      const next = await sl.findOne({ _id: nextSlotId, scheduleId: bk.scheduleId });
      if (!next) return res.status(404).json({ error: "That time is no longer available." });
      if ((schedule.closedDates || []).includes(next.date)) {
        return res.status(409).json({ error: "That date is closed.", code: "date-blocked" });
      }
      if (B.deadlinePassed(next.startsAt, schedule.deadlineHours, Date.now())) {
        return res.status(409).json({ error: "That time can no longer be booked. Please choose a later time.", code: "deadline-passed" });
      }

      /* 1 — claim the new seat */
      const plan = B.claimPlan(next._id, bk.partySize);
      const claimed = await sl.findOneAndUpdate(plan.filter, plan.update, { returnDocument: "after" });
      if (!claimed) {
        const view = await publicView(schedule, Date.now());
        return res.status(409).json({
          error: "Someone else just booked that time. Your existing booking is unchanged.",
          code: "slot_taken", ...view, ...lockFlags(bk)
        });
      }

      /* 2 — the move itself, in place, relocking in the same write.
         history[] carries the audit trail; the manage token stays. */
      const previousSlotId = bk.slotId;
      const seats = bk.partySize;
      const from = bk.date + " " + bk.time;
      const patch = {
        slotId: next._id, date: next.date, time: next.time,
        startsAt: next.startsAt, updatedAt: new Date(), creatorUnlocked: false
      };

      let done;
      try {
        done = await bkCol.updateOne(
          { _id: bk._id, status: "confirmed", slotId: bk.slotId, creatorUnlocked: true },
          { $set: patch,
            $push: { history: {
              at: new Date(), action: "moved", by: "creator",
              from, to: next.date + " " + next.time
            } } }
        );
      } catch (err) {
        const back = B.releasePlan(next._id, seats);
        await sl.updateOne(back.filter, back.update);
        throw err;
      }
      /* somebody moved, cancelled or relocked it underneath us (a second
         tap lands here) — the seat just claimed is not ours to keep */
      if (!done.modifiedCount) {
        const back = B.releasePlan(next._id, seats);
        await sl.updateOne(back.filter, back.update);
        return res.status(409).json(lockedBody());
      }

      /* Everything below runs AFTER the row has moved and relocked, so
         every failure here must leave exactly one seat held. undoMove puts
         the row back, gives the NEW seat back and restores the unlock. */
      const undoMove = async (action, reason) => {
        await bkCol.updateOne({ _id: bk._id }, {
          $set: { slotId: previousSlotId, date: bk.date, time: bk.time, startsAt: bk.startsAt,
                  updatedAt: new Date(), creatorUnlocked: true },
          $push: { history: { at: new Date(), action, by: "creator",
            to: next.date + " " + next.time, reason } }
        });
        const back = B.releasePlan(next._id, seats);
        await sl.updateOne(back.filter, back.update);
      };

      /* 3 — a move into a day that is already full is undone whole,
         and the unlock is given back with it. If the check itself fails
         we cannot tell, so the move is undone the same way. */
      let overflow;
      try {
        overflow = next.date !== bk.date && await dayOverflow(schedule, next.date, bk._id);
      } catch (err) {
        console.error("move %s: day check failed (%s); undoing the move", String(bk._id), err.message);
        try {
          await undoMove("move-refused", "day check failed");
        } catch (undoErr) {
          console.error("SEAT LEAK RISK move %s: undo failed (%s). Booking may sit in slot %s while seats are held in %s and %s (%d seat(s))",
            String(bk._id), undoErr.message, String(next._id), String(previousSlotId), String(next._id), seats);
        }
        return res.status(502).json({ error: "We could not change your booking." });
      }
      if (overflow) {
        await undoMove("move-refused", "day full");
        const view = await publicView(schedule, Date.now());
        return res.status(409).json({
          error: "That day is fully booked. Your existing booking is unchanged.",
          code: "day_full", ...view, ...lockFlags({ creatorUnlocked: true })
        });
      }

      /* 4 — only now is the old seat given up. The move is already done,
         so a failed release is retried once and then logged loudly with
         what is needed to fix it by hand; the creator still gets success. */
      const release = B.releasePlan(previousSlotId, seats);
      let released = false, lastErr = null;
      for (let attempt = 0; attempt < 2 && !released; attempt++) {
        try { await sl.updateOne(release.filter, release.update); released = true; }
        catch (err) { lastErr = err; }
      }
      if (!released) {
        console.error("SEAT LEAK move %s: old seat NOT released after retry (%s). Slot %s still holds %d seat(s) for a booking now in slot %s; release by hand",
          String(bk._id), lastErr && lastErr.message, String(previousSlotId), seats, String(next._id));
      }

      return res.json({
        ok: true,
        booking: { date: next.date, time: next.time, partySize: seats, manageToken: bk.manageToken },
        ...lockFlags({ creatorUnlocked: false })
      });
    } catch (err) {
      console.error("POST /api/book move failed:", err.message);
      return res.status(502).json({ error: "We could not change your booking." });
    }
  });

  /* Creator cancel: only while staff have unlocked the booking. Guarded on
     the status transition and the flag, so a double tap returns the seat
     once. A locked booking answers 409 locked; a cancelled one still
     answers alreadyCancelled. */
  app.post("/api/book/manage/:manageToken/cancel", async (req, res) => {
    if (needsDb(res, true)) return;
    if (tooBig(req, res)) return;
    if (limited(req, res, writeLimit, req.params.manageToken)) return;

    try {
      const bkCol = await bookings();
      const bk = await bkCol.findOne({ manageToken: req.params.manageToken });
      if (!bk) return res.status(404).json(invalidBody());
      if (bk.status !== "confirmed") return res.json({ ok: true, alreadyCancelled: true });
      if (!isUnlocked(bk)) return res.status(409).json(lockedBody());

      const reason = String((req.body || {}).reason || "").slice(0, 500);
      const done = await bkCol.updateOne(
        { _id: bk._id, status: "confirmed", creatorUnlocked: true },
        { $set: { status: "cancelled", cancelledAt: new Date(), cancelReason: reason, updatedAt: new Date() },
          $push: { history: { at: new Date(), action: "cancelled", by: "creator" } } }
      );
      if (!done.modifiedCount) {
        const now = await bkCol.findOne({ _id: bk._id });
        return now && now.status === "confirmed"
          ? res.status(409).json(lockedBody())
          : res.json({ ok: true, alreadyCancelled: true });
      }

      const release = B.releasePlan(bk.slotId, bk.partySize);
      await (await slots()).updateOne(release.filter, release.update);
      return res.json({ ok: true });
    } catch (err) {
      console.error("POST /api/book cancel failed:", err.message);
      return res.status(502).json({ error: "We could not cancel your booking." });
    }
  });

  /* ---- manage: the creator hands over their post -----------------------

     The creator already holds this page from booking, so it is where they
     paste the link once the post is up — the longest chase in a campaign,
     removed. It lands in its own collection and never in the workspace
     document: that one is revision-locked and open in somebody's browser,
     the same reason partner comments live apart. A person accepts it onto
     the roster from Today. */
  const submissions = () => col("post_submissions");
  const POST_URL = /^https:\/\/((www|m|vt|vm)\.)?(instagram\.com|tiktok\.com|youtube\.com|youtu\.be)\/\S+$/i;

  app.post("/api/book/manage/:manageToken/post", async (req, res) => {
    if (needsDb(res, true)) return;
    if (tooBig(req, res)) return;
    if (limited(req, res, writeLimit, req.params.manageToken)) return;
    const url = String((req.body || {}).url || "").trim().slice(0, 500);
    if (!POST_URL.test(url)) {
      return res.status(400).json({ error: "Please paste a link to an Instagram, TikTok or YouTube post." });
    }
    try {
      const bk = await (await bookings()).findOne({ manageToken: req.params.manageToken });
      if (!bk || bk.status !== "confirmed") return res.status(404).json(invalidBody());
      const s = await submissions();
      /* pasting the same link twice is a normal thing to do on a phone */
      if (await s.findOne({ bookingId: bk._id, url })) return res.json({ ok: true, reused: true });
      const mine = await s.find({ bookingId: bk._id }).toArray();
      if (mine.length >= 10) return res.status(429).json({ error: "This booking has reached its link limit. Please contact Vively." });
      await s.insertOne({
        _id: token(16), bookingId: bk._id, campaignId: bk.campaignId,
        participantId: typeof bk.participantId === "string" ? bk.participantId : null,
        handle: String((bk.guest && bk.guest.handle) || "").slice(0, 120),
        url, submittedAt: new Date(), handledAt: null
      });
      return res.json({ ok: true });
    } catch (err) {
      console.error("POST /api/book manage post failed:", err.message);
      return res.status(502).json({ error: "We could not save your link." });
    }
  });

  /* staff: what has come in and not been dealt with yet */
  app.get("/api/booking/submissions", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    try {
      const list = await (await submissions()).find({ handledAt: null }).toArray();
      list.sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt));
      return res.json({ ok: true, submissions: list });
    } catch (err) {
      console.error("GET /api/booking/submissions failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  app.post("/api/booking/submissions/:id/handled", requireStaff(async (req, res) => {
    if (needsDb(res)) return;
    const outcome = (req.body || {}).outcome === "rejected" ? "rejected" : "accepted";
    try {
      const r = await (await submissions()).updateOne(
        { _id: req.params.id, handledAt: null },
        { $set: { handledAt: new Date(), outcome, handledBy: (req.session || {}).email || "" } });
      return res.json({ ok: true, changed: !!r.modifiedCount });
    } catch (err) {
      console.error("POST /api/booking/submissions handled failed:", err.message);
      return res.status(502).json({ error: "Could not reach the database." });
    }
  }));

  /* ---- what the workspace save needs ---------------------------------- */

  /* Every booking that should currently be projecting onto a participant.
     Small by construction — one row per confirmed booking per campaign —
     and read on every workspace save, so it is indexed on
     { campaignId, status, startsAt }. */
  async function liveBookings() {
    const b = await bookings();
    if (!b) return [];
    return b.find({ status: "confirmed", participantId: { $type: "string" } })
      .project({ _id: 1, participantId: 1, date: 1, time: 1, status: 1 })
      .toArray();
  }

  return { liveBookings, inviteFor: ensureInvite };
}

/* ---- indexes --------------------------------------------------------

   Called once on boot. The two partial unique indexes are the ones that
   matter: they are what make "one confirmed booking per creator per
   campaign" a fact the database enforces rather than a race this code
   hopes to win. A partial index that silently failed to build would let
   a double booking through months later, so a failure here is logged
   loudly rather than swallowed. */
async function ensureBookingIndexes(client, dbName) {
  if (!client) return;
  const db = client.db(dbName);
  const plans = [
    ["booking_schedules", { campaignId: 1 }, { unique: true }],
    ["booking_schedules", { publicToken: 1 }, { unique: true }],
    ["booking_slots", { scheduleId: 1, date: 1, time: 1 }, { unique: true }],
    ["booking_slots", { campaignId: 1, startsAt: 1 }, {}],
    ["booking_invites", { campaignId: 1, participantId: 1 }, {}],
    ["campaign_bookings", { manageToken: 1 }, { unique: true }],
    ["post_submissions", { bookingId: 1 }, {}],
    ["post_submissions", { handledAt: 1 }, {}],
    ["campaign_bookings", { campaignId: 1, status: 1, startsAt: 1 }, {}],
    ["campaign_bookings", { campaignId: 1, participantId: 1 },
      { unique: true, partialFilterExpression: { status: "confirmed", participantId: { $type: "string" } } }],
    ["campaign_bookings", { campaignId: 1, "guest.handleNorm": 1 },
      { unique: true, partialFilterExpression: { status: "confirmed", "guest.handleNorm": { $type: "string" } } }]
  ];
  /* all at once: each one is a round trip to the database, and the first request after a quiet period
     used to wait for eleven of them in a row. A failure of one is logged and does not stop the others. */
  await Promise.all(plans.map(async ([name, keys, opts]) => {
    try {
      await db.collection(name).createIndex(keys, opts);
    } catch (err) {
      console.error("Booking index on %s %j failed: %s", name, keys, err.message);
    }
  }));
}

module.exports = { mountBookingRoutes, ensureBookingIndexes, rateLimiter };
