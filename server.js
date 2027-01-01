"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");

/* ------------------------------------------------------------------
   Workspace storage (campaigns / creators / participants).

   This is the durable, cross-browser save the dashboard's Save
   button writes to. Render's filesystem is ephemeral — anything
   written to a local file here is wiped on every deploy/restart —
   so this goes to MongoDB Atlas instead, over MONGODB_URI.

   Until MONGODB_URI is set as an env var on Render, these endpoints
   respond 503 and the dashboard just keeps using its browser-local
   copy, same as it always has.
   ------------------------------------------------------------------ */
const MONGODB_URI = process.env.MONGODB_URI || "";
const MONGODB_DB = process.env.MONGODB_DB || "vively";
const WORKSPACE_ID = "shared"; // one shared workspace for the whole team, same as today's Google Sheet sync

/* ------------------------------------------------------------------
   Instagram webhook.

   META_APP_SECRET signs every delivery; META_WEBHOOK_VERIFY_TOKEN is
   the string Meta echoes back once, when the subscription is first
   set up. The two INSTAGRAM_* values are not needed to RECEIVE an
   event — they are for fetching metrics later — so a missing one must
   not stop a webhook from being accepted.

   None of these are ever logged. read() exists so a stray copy-paste
   with whitespace does not silently produce a signature mismatch that
   looks like an attack.
   ------------------------------------------------------------------ */
const readEnv = (k) => String(process.env[k] || "").trim();
const META_APP_SECRET = readEnv("META_APP_SECRET");
const META_WEBHOOK_VERIFY_TOKEN = readEnv("META_WEBHOOK_VERIFY_TOKEN");
const INSTAGRAM_ACCESS_TOKEN = readEnv("INSTAGRAM_ACCESS_TOKEN");
const INSTAGRAM_ACCOUNT_ID = readEnv("INSTAGRAM_ACCOUNT_ID");

/* Two more secrets, DIAGNOSTIC ONLY.

   Meta shows a Basic app secret under App Settings, and an app using
   Instagram Login has a second, different Instagram app secret. A
   delivery carries nothing that says which app signed it, so when the
   signature fails there is no way to tell "wrong secret" from "wrong
   app" by looking at the request. Holding both candidates lets a
   refused delivery be tested against each, and the answer becomes a
   name instead of a guess.

   META_APP_SECRET remains the ONLY secret that decides accept or
   reject. Setting either of these changes nothing about what is
   accepted — a delivery signed with a candidate is still refused.
   Leaving them unset only means a refusal is reported without that
   extra detail. */
const META_APP_BASIC_SECRET = readEnv("META_APP_BASIC_SECRET");
const META_INSTAGRAM_APP_SECRET = readEnv("META_INSTAGRAM_APP_SECRET");
const SIGNATURE_CANDIDATES = { basic: META_APP_BASIC_SECRET, instagram: META_INSTAGRAM_APP_SECRET };
const HAVE_CANDIDATES = !!(META_APP_BASIC_SECRET || META_INSTAGRAM_APP_SECRET);

/* The collab diagnostic runs server-side so INSTAGRAM_ACCESS_TOKEN
   never has to leave Render. Nothing else on this API is authenticated,
   so this route carries its own key: without DIAGNOSTIC_KEY set it does
   not answer at all, which is the safe default for a route that spends
   our Meta rate limit and returns our media. */
const DIAGNOSTIC_KEY = readEnv("DIAGNOSTIC_KEY");
/* Points the probe at a stub instead of Meta, for the harness.

   Honoured only outside production, and only for a loopback address.
   As written before, this was an environment variable that could send
   the Instagram access token to any host on the internet — anyone who
   could set it on the service could exfiltrate the token without ever
   reading it. That someone with Render access can already read the
   token is not a reason to leave a second, quieter route open. */
const IG_PROBE_BASE = (() => {
  const raw = readEnv("IG_PROBE_BASE");
  if (!raw) return "";
  if (process.env.NODE_ENV === "production") {
    console.error("IG_PROBE_BASE is set but ignored: it is not honoured in production.");
    return "";
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(raw.replace(/\/$/, ""))) {
    console.error("IG_PROBE_BASE is set but ignored: only a loopback address is accepted.");
    return "";
  }
  return raw;
})();

const igWebhook = require("./server/instagram-webhook.js");
const wsGuard = require("./server/workspace-guard.js");
const igCollabProbe = require("./server/instagram-collab-probe.js");
const auth = require("./server/auth.js");
const twoFactorLib = require("./server/two-factor.js");
const bookingStore = require("./server/booking-store.js");
const bookingRoutes = require("./server/booking-routes.js");
const approvalInvite = require("./server/approval-invite.js");
const sheetProxy = require("./server/sheet-proxy.js");
const websiteApi = require("./server/website-api.js");
const notionAutocreate = require("./server/notion-autocreate.js");
const notionCampaignIndex = require("./server/notion-campaign-index.js");
const perfSyncLib = require("./server/perf-sync.js");
const { writeWorkspaceCas: writeWorkspaceCasRaw } = require("./server/workspace-cas.js");
const { createWorkspaceCache } = require("./server/workspace-cache.js");
const { createCompression } = require("./server/compress.js");
/* the only write to the shared workspace. The held read-only copy (workspaceCache, below) is dropped before and
   after it, so no reader is handed a version this write replaced; a read also re-checks the revision (see workspace-cache.js). */
function writeWorkspaceCas(col, id, o) {
  workspaceCache.invalidate();
  return writeWorkspaceCasRaw(col, id, o).finally(() => workspaceCache.invalidate());
}
const dateWritebackLib = require("./server/date-writeback.js");
const sheetsClient = require("./server/sheets-client.js");
const notionApplicants = require("./server/notion-applicants.js");
const notionApplicantsPilot = require("./server/pilot-allowlist.js");
const clientViewsLib = require("./server/client-views.js");
const creatorReachLib = require("./server/creator-reach.js");
const creatorAgeLib = require("./server/creator-age.js");
const campaignDashLib = require("./server/campaign-dash.js");
const campaignSelectLib = require("./server/campaign-select.js");
const campaignVisitLib = require("./server/campaign-visit.js");
const sheetSyncLib = require("./server/sheet-sync.js");

/* ------------------------------------------------------------------
   Who is allowed into the workspace.

   Signup was open to the internet, so the accounts that exist are not
   by themselves a list of who should see the roster — "has an account"
   and "may read bank details" are different questions.
   STAFF_EMAILS answers the second one, and lives in the environment
   precisely so that nothing inside the app can grant it.

   Both of these fail closed. An unset STAFF_EMAILS locks everyone out
   rather than letting everyone in, and an unset SIGNUP_CODE closes
   signup rather than leaving it open; each says so plainly when it
   refuses, because a silent lockout is its own kind of outage.
   ------------------------------------------------------------------ */
const STAFF_EMAILS = auth.parseStaffList(readEnv("STAFF_EMAILS"));
const SIGNUP_CODE = readEnv("SIGNUP_CODE");
if (!STAFF_EMAILS.length) {
  console.error("STAFF_EMAILS is not set — the workspace API will refuse every request. " +
    "Set it to the comma-separated emails of the people who should have access.");
} else {
  /* the count, not the addresses: enough to catch a value that parsed
     into fewer people than intended, without printing a staff list into
     logs that outlive the deploy */
  console.log("STAFF_EMAILS: %d address(es) authorised.", STAFF_EMAILS.length);
  const rejects = auth.staffListRejects(readEnv("STAFF_EMAILS"));
  if (rejects.length) {
    console.error("STAFF_EMAILS: %d entr(ies) were not usable as an email address and were ignored. " +
      "Check for typos or stray characters.", rejects.length);
  }
}

let mongoClientPromise = null;
function getMongoClient() {
  if (!MONGODB_URI) return null;
  if (!mongoClientPromise) {
    const mongoOpts = { serverSelectionTimeoutMS: 8000 };
    /* Off unless MONGO_MAX_IDLE_MS is set (10000 to 600000). Closes pooled connections that sat idle that long, so the first request after a
       quiet spell opens a fresh one instead of writing into one a network device may have silently dropped (research/pm-next/395, INFERRED cause). */
    const idleMs = Number(process.env.MONGO_MAX_IDLE_MS);
    if (Number.isFinite(idleMs) && idleMs >= 10000 && idleMs <= 600000) mongoOpts.maxIdleTimeMS = Math.floor(idleMs);
    const client = new MongoClient(MONGODB_URI, mongoOpts);
    mongoClientPromise = client
      .connect()
      .then(async (c) => {
        /* Both checks start together (one round trip, not twelve in a row), and the client is handed out only after both have
           finished, exactly as before. */
        await Promise.all([
          // enforce one account per email at the DB level too, not just in app code
          c.db(MONGODB_DB).collection("users").createIndex({ email: 1 }, { unique: true })
            .catch((e) => { console.error("Could not ensure users email index:", e.message); }),
          /* the booking indexes, and in particular the two partial unique
             ones that make "one confirmed booking per creator per campaign"
             the database's rule rather than a race this code has to win */
          bookingRoutes.ensureBookingIndexes(c, MONGODB_DB)
        ]);
        return c;
      })
      .catch((err) => {
        mongoClientPromise = null; // let the next request try to reconnect
        throw err;
      });
  }
  return mongoClientPromise;
}

async function getWorkspaceCollection() {
  const client = await getMongoClient();
  if (!client) return null;
  return client.db(MONGODB_DB).collection("workspace");
}

async function getUsersCollection() {
  const client = await getMongoClient();
  if (!client) return null;
  return client.db(MONGODB_DB).collection("users");
}

/* ------------------------------------------------------------------
   Notion integration.

   Each campaign can point at a Notion database (the one behind that
   campaign's duplicated form) — the dashboard's "Sync from Notion"
   button reads it through here. The integration secret stays on the
   server, never sent to the browser, same reasoning as MONGODB_URI.

   Setup on Notion's side (one time): create an internal integration
   at notion.so/my-integrations, copy its secret into NOTION_TOKEN,
   then for each campaign's database, open it in Notion → Share →
   invite that integration. Without that per-database share, Notion's
   API returns a 404 even with a valid token — that's expected, not
   a bug here.
   ------------------------------------------------------------------ */
const NOTION_TOKEN = process.env.NOTION_TOKEN || "";
/* 2025-09-03 is the "data sources" API version — Notion split a database's
   schema/rows out into one-or-more "data source" objects underneath it, and
   the old 2022-06-28 database endpoints refuse to answer for a database that
   has more than one. Everything below talks to /data_sources/... instead of
   /databases/.../query, per Notion's upgrade guide. */
const NOTION_VERSION = "2025-09-03";
/* overridable so the test harness can point at a local stand-in; unset in
   production, which is every deployment that does not say otherwise */
const NOTION_API = process.env.NOTION_API || "https://api.notion.com/v1";

function normalizeNotionId(raw) {
  const s = String(raw || "").trim();
  let m = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (m) return m[0].toLowerCase();
  m = s.match(/[0-9a-f]{32}/i);
  if (!m) return null;
  const h = m[0].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function notionFetch(path, opts) {
  const res = await fetch(NOTION_API + path, Object.assign({
    headers: {
      Authorization: "Bearer " + NOTION_TOKEN,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json"
    }
  }, opts || {}));
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    /* the status rides along so a caller can tell a retryable failure (429, 5xx)
       from a permanent one; the message is unchanged */
    const err = new Error((body && body.message) || `Notion responded ${res.status}`);
    err.status = res.status;
    /* seconds, when Notion sent a Retry-After (a 429); NaN when it did not */
    err.retryAfter = Number(res.headers && res.headers.get ? res.headers.get("retry-after") : NaN);
    throw err;
  }
  return body;
}

const notionRichText = (arr) => (arr || []).map((t) => t.plain_text || "").join("").trim();

/* Pull the readable prose out of a Notion page — the campaign blurb that
   sits above a form ("Enjoy a Complimentary Premium Omakase Experience…")
   lives in blocks, not in a property, so it has to be walked block by
   block. Headings/bullets/quotes are kept, everything else is skipped. */
async function notionPageText(pageId, limit) {
  const KEEP = new Set([
    "paragraph", "heading_1", "heading_2", "heading_3",
    "bulleted_list_item", "numbered_list_item", "quote", "callout", "toggle"
  ]);
  try {
    const body = await notionFetch("/blocks/" + pageId + "/children?page_size=" + (limit || 60));
    const lines = [];
    (body.results || []).forEach((b) => {
      if (!KEEP.has(b.type)) return;
      const text = notionRichText((b[b.type] || {}).rich_text);
      if (!text) return;
      if (b.type.startsWith("heading_")) lines.push("\n" + text);
      else if (b.type.endsWith("list_item")) lines.push("• " + text);
      else lines.push(text);
    });
    return lines.join("\n").trim();
  } catch (err) {
    console.error("notionPageText failed for " + pageId + ":", err.message);
    return "";
  }
}

/* The campaign blurb, hunted down wherever Notion happens to keep it for
   this database: the data source's own description, then the parent
   database's, then the prose on the page the database lives on. */
async function notionDescriptionFor(ds) {
  const direct = notionRichText(ds.description);
  if (direct) return direct;

  const parent = ds.parent || {};
  const dbId = parent.database_id || parent.data_source_id;
  if (!dbId) return "";
  try {
    const db = await notionFetch("/databases/" + dbId);
    const dbDesc = notionRichText(db.description);
    if (dbDesc) return dbDesc;
    const dbParent = db.parent || {};
    if (dbParent.page_id) return await notionPageText(dbParent.page_id);
  } catch (err) {
    console.error("notionDescriptionFor failed:", err.message);
  }
  return "";
}

/* Whatever ID gets pasted in — a database link, a page link, a link to
   one submission, a data source link — resolve it down to the actual
   Notion "data source" ID that /data_sources/... reads from. Handles:
     - a database with exactly one data source (the normal case): use it
     - a database with several data sources: use the first, and log it,
       since there's no way for us to guess which one the form feeds
     - a page that merely contains a database (Notion's "Copy link" hands
       these out constantly — from a containing page, from
       the database's own "view as page"): look inside the page for the
       database it holds, then resolve that
     - an ID that's already a data source: used as-is */
async function resolveDataSourceId(id) {
  try {
    const db = await notionFetch("/databases/" + id);
    const sources = db.data_sources || [];
    if (!sources.length) {
      throw new Error("That database doesn't have a data source Notion will let this integration read.");
    }
    if (sources.length > 1) {
      console.error(`Notion database ${id} has ${sources.length} data sources — using "${sources[0].name}".`);
    }
    return sources[0].id;
  } catch (err) {
    const isPage = /is a page, not a database/i.test(err.message || "");
    if (!isPage && ![400, 404].includes(err.status)) throw err;
    if (!isPage) {
      try {
        await notionFetch("/data_sources/" + id);
        return id;
      } catch (sourceError) {
        if (![400, 404].includes(sourceError.status)) throw sourceError;
        if (err.status !== 404) throw err;
      }
    }

    const databases = [];
    let cursor;
    do {
      let children;
      try {
        children = await notionFetch("/blocks/" + id + "/children?page_size=100" +
          (cursor ? "&start_cursor=" + encodeURIComponent(cursor) : ""));
      } catch (childrenError) {
        if (childrenError.status === 404) {
          throw Object.assign(new Error(
            "In Notion, open the original submissions database, select ••• → Connections, and add Vively Dashboard. Then retry with the database link or its data source ID."
          ), { status: 404 });
        }
        throw childrenError;
      }
      databases.push(...(children.results || []).filter((block) => block.type === "child_database"));
      cursor = children.has_more ? children.next_cursor : null;
    } while (cursor && databases.length < 2);

    if (databases.length === 1 && databases[0].id !== id) return resolveDataSourceId(databases[0].id);
    throw new Error(databases.length > 1
      ? "This Notion page contains multiple databases. Open the exact submissions database and copy its link."
      : "Open the original submissions database in Notion and copy its link. For linked views, open the source database first.");
  }
}

function extractNotionValue(prop) {
  if (!prop) return "";
  switch (prop.type) {
    case "title": return (prop.title || []).map((t) => t.plain_text).join("");
    case "rich_text": return (prop.rich_text || []).map((t) => t.plain_text).join("");
    case "email": return prop.email || "";
    case "phone_number": return prop.phone_number || "";
    case "url": return prop.url || "";
    case "number": return prop.number == null ? "" : prop.number;
    case "select": return prop.select ? prop.select.name : "";
    case "status": return prop.status ? prop.status.name : "";
    case "multi_select": return (prop.multi_select || []).map((o) => o.name).join(", ");
    case "checkbox": return prop.checkbox ? "true" : "false";
    case "date": return prop.date ? (prop.date.start || "") : "";
    case "people": return (prop.people || []).map((p) => p.name || p.id).join(", ");
    case "files": return (prop.files || []).map((f) => f.name || (f.file && f.file.url) || (f.external && f.external.url) || "").join(", ");
    case "created_time": return prop.created_time || "";
    case "last_edited_time": return prop.last_edited_time || "";
    case "relation": return (prop.relation || []).map((r) => r.id).join(", ");
    case "formula": {
      const f = prop.formula || {};
      if (f.type === "string") return f.string || "";
      if (f.type === "number") return f.number == null ? "" : f.number;
      if (f.type === "boolean") return f.boolean ? "true" : "false";
      if (f.type === "date") return f.date ? f.date.start || "" : "";
      return "";
    }
    case "unique_id": {
      const u = prop.unique_id || {};
      return u.number == null ? "" : (u.prefix ? u.prefix + "-" : "") + u.number;
    }
    case "rollup": {
      const r = prop.rollup || {};
      if (r.type === "number") return r.number == null ? "" : r.number;
      if (r.type === "date") return r.date ? r.date.start || "" : "";
      if (r.type === "array") return (r.array || []).map(extractNotionValue).filter(Boolean).join(", ");
      return "";
    }
    /* A property type this was never taught (Notion keeps adding them, and
       form questions can land on any of them) still carries its value under
       a key named after its own type. Read that generically rather than
       dropping the answer on the floor. */
    default: {
      const v = prop[prop.type];
      if (v == null) return "";
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
      if (Array.isArray(v)) return v.map((x) => (x && (x.plain_text || x.name)) || "").filter(Boolean).join(", ");
      if (typeof v === "object") return v.start || v.name || v.url || v.string || "";
      return "";
    }
  }
}

/* ------------------------------------------------------------------
   Google Calendar.

   Setup on Google's side (one time):
     1. Google Cloud console → new project → enable the Calendar API.
     2. Create a service account. Add a key, type JSON, and download it.
     3. Put the whole JSON into GOOGLE_SERVICE_ACCOUNT on Render.
        Base64 is accepted too, for pasting into a one-line field.
     4. In Google Calendar, make a calendar for this (e.g. "VIVELY
        Creator Visits"), open its settings → Share with specific
        people → add the service account's client_email → give it
        "Make changes to events". Put that calendar's ID into
        GOOGLE_CALENDAR_ID.

   Step 4 is the one people miss, and its absence looks exactly like a
   bad key: the API answers 404 for a calendar the service account has
   not been invited to. Same trap as sharing a Notion database with an
   integration.

   A service account is its own account with its own (empty) calendar
   list — it cannot see anything of yours until you share it. That is
   also why events land on a dedicated calendar rather than a personal
   one, and why nobody has to sign in through a consent screen.
   ------------------------------------------------------------------ */
const GOOGLE_SERVICE_ACCOUNT = process.env.GOOGLE_SERVICE_ACCOUNT || "";
const GOOGLE_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID || "";
/* overridable so the test harness can point at a local stand-in; unset in
   production, which is every deployment that does not say otherwise */
const GCAL_API = process.env.GOOGLE_CALENDAR_API || "https://www.googleapis.com/calendar/v3";
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events";

function googleCredentials() {
  if (!GOOGLE_SERVICE_ACCOUNT) return null;
  let raw = GOOGLE_SERVICE_ACCOUNT.trim();
  /* accept the raw JSON or a base64 copy of it — a private key is full of
     newlines, and pasting it into a single-line env field mangles them */
  if (!raw.startsWith("{")) {
    try { raw = Buffer.from(raw, "base64").toString("utf8").trim(); } catch (e) { /* fall through */ }
  }
  let key;
  try { key = JSON.parse(raw); } catch (e) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT is not valid JSON (or base64 of it).");
  }
  if (!key.client_email || !key.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT is missing client_email or private_key.");
  }
  /* some hosting UIs turn real newlines into the two characters \n */
  key.private_key = String(key.private_key).replace(/\\n/g, "\n");
  return key;
}

const b64url = (buf) => Buffer.from(buf).toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const gcalTokens = new Map();   // scope -> { value, expiresAt }

/* Service accounts authenticate by signing a short-lived assertion with
   their private key and trading it for an access token. No library — it
   is a signature and one POST, and this keeps the dependency list at
   express + mongodb. */
async function googleAccessToken(scope) {
  const wantScope = scope || GCAL_SCOPE;
  const cached = gcalTokens.get(wantScope);
  if (cached && cached.expiresAt > Date.now() + 60000) return cached.value;
  const key = googleCredentials();
  if (!key) return null;

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: key.client_email,
    scope: wantScope,
    aud: key.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(header + "." + claim);
  const assertion = header + "." + claim + "." + b64url(signer.sign(key.private_key));

  const res = await fetch(key.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const detail = body.error_description || body.error || `token endpoint responded ${res.status}`;
    throw new Error("Google refused the service account key — " + detail);
  }
  gcalTokens.set(wantScope, { value: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000 });
  return body.access_token;
}

async function gcalFetch(path, opts) {
  const token = await googleAccessToken();
  if (!token) throw new Error("Google Calendar is not configured on the server yet.");
  const o = opts || {};
  const res = await fetch(GCAL_API + path, {
    method: o.method || "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: o.body ? JSON.stringify(o.body) : undefined
  });
  if (res.status === 204) return {};
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body.error && (body.error.message || body.error.status)) || `Google responded ${res.status}`;
    const err = new Error(res.status === 404
      ? msg + " — check the calendar is shared with the service account's client_email."
      : msg);
    err.status = res.status;
    throw err;
  }
  return body;
}

const calendarPath = (id) => "/calendars/" + encodeURIComponent(id || GOOGLE_CALENDAR_ID);

/* Google event ids are base32hex: digits 0-9 and letters a-v ONLY. w, x, y
   and z are not legal, which rules out readable ids — "vively-cp1" is
   rejected twice over, for the y and the hyphen. So the id is a hash of the
   thing it belongs to: deterministic, so the same booking always lands on
   the same event however many times the sync runs, and hex digits are a
   subset of the legal alphabet so it is valid by construction.

   The readable identifiers live in extendedProperties instead, where they
   can be searched on and are not constrained. */
function gcalEventId(kind, key) {
  const digest = crypto.createHash("sha256").update(String(kind) + ":" + String(key)).digest("hex");
  return "v" + digest.slice(0, 30);          /* 31 chars, all within [0-9a-v] */
}

/* ------------------------------------------------------------------
   Accounts (signup/login) live in MongoDB now, same as the workspace
   data — the flat file below is kept ONLY as a fallback for when
   MONGODB_URI isn't set (e.g. running this locally without Atlas).
   On Render, that file lived on the ephemeral disk, so every restart
   or redeploy silently wiped every signed-up account, which is why
   logins stopped "sticking" — this fixes that.
   ------------------------------------------------------------------ */
function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, "[]", "utf8");
}

function readUsers() {
  ensureDataFile();
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  } catch (err) {
    return [];
  }
}

function writeUsers(users) {
  ensureDataFile();
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf8");
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function hashPassword(password, salt) {
  const saltValue = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .pbkdf2Sync(String(password), saltValue, 100000, 64, "sha512")
    .toString("hex");
  return `${saltValue}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, originalHash] = String(stored || "").split(":");
  if (!salt || !originalHash) return false;
  const next = hashPassword(password, salt).split(":")[1];
  return crypto.timingSafeEqual(Buffer.from(originalHash), Buffer.from(next));
}

/* ------------------------------------------------------------------
   Sessions.

   Stored server-side and keyed by an unguessable cookie, so signing
   out actually ends the session and a stolen laptop stops working when
   the record expires. Without a database there is an in-memory map so
   the harness can exercise the same code path; it is not what
   production runs on and the process forgets it on restart.
   ------------------------------------------------------------------ */
const sessionMemory = new Map();

async function sessionsCollection() {
  const client = await getMongoClient();
  if (!client) return null;
  const col = client.db(MONGODB_DB).collection("sessions");
  if (!sessionsCollection._ready) {
    sessionsCollection._ready = true;
    col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      .catch((e) => console.error("sessions TTL index:", e.message));
  }
  return col;
}

async function createSession(user) {
  const session = auth.newSession(user);
  const col = await sessionsCollection();
  if (col) await col.insertOne(session);
  else sessionMemory.set(session._id, session);
  return session;
}

async function readSession(sid) {
  if (!sid) return null;
  const col = await sessionsCollection();
  const session = col ? await col.findOne({ _id: sid }) : sessionMemory.get(sid) || null;
  /* expiry is checked here as well as by the TTL index: the index
     sweeps on a timer, and an expired session has to be refused the
     moment it expires rather than whenever Mongo next gets round to it */
  if (!session || auth.sessionExpired(session)) return null;
  return session;
}

async function destroySession(sid) {
  if (!sid) return;
  const col = await sessionsCollection();
  if (col) await col.deleteOne({ _id: sid });
  else sessionMemory.delete(sid);
}

/* Ends every session an account holds. Used when an administrator (or the
   offline command) resets someone's two-step sign-in. */
async function destroySessionsFor(email) {
  const who = String(email || "").toLowerCase();
  if (!who) return;
  const col = await sessionsCollection();
  if (col) await col.deleteMany({ email: who });
  else for (const [id, s] of sessionMemory) if (s.email === who) sessionMemory.delete(id);
}

/* Attaches req.session and req.user when the caller has a valid one.
   Never refuses anything by itself — the guards below decide. */
async function loadSession(req) {
  if (req.session !== undefined) return req.session;
  const sid = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  let session = null;
  try { session = await readSession(sid); } catch (e) {
    console.error("Session lookup failed:", e.message);
  }
  req.session = session;
  return session;
}

/* The guard. Two questions, refused differently on purpose: a caller
   with no session gets 401 and the dashboard shows the login screen; a
   caller who is signed in but is not staff gets 403, because logging
   in again will not help them and pretending otherwise would send a
   creator round a loop they cannot exit. */
function requireStaff(handler) {
  return async (req, res) => {
    const session = await loadSession(req);
    if (!session) {
      return res.status(401).json({ error: "Sign in to continue.", auth: "required" });
    }
    if (!auth.isStaff(session.email, STAFF_EMAILS)) {
      console.error("Workspace access refused for a signed-in non-staff account.");
      return res.status(403).json({
        error: STAFF_EMAILS.length
          ? "This account does not have access to the workspace."
          : "Access has not been configured on this server yet.",
        auth: "forbidden"
      });
    }
    return handler(req, res);
  };
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt
  };
}

/* gzip / brotli for GET answers that are text and at least 1 KB (index.html, the workspace JSON, the
   applicants JSON). Node's own zlib; writes, ranges and already-encoded answers are left alone. See server/compress.js. */
app.use(createCompression());

/* The signature is an HMAC over the bytes Meta actually sent, so this
   one path keeps its raw Buffer. It has to be registered BEFORE the
   global JSON parser below: once express.json() has run, the original
   bytes are gone and re-serialising req.body yields different ones —
   a check written that way passes hand-made test payloads and fails
   real traffic. body-parser skips a request whose body is already
   set, so nothing downstream double-parses. */
app.use("/api/webhooks/instagram", express.raw({ type: "*/*", limit: "1mb" }));

/* The partner comment route is unauthenticated, so its body is capped at 8 KB
   by its own parser, registered BEFORE the global 10 MB one. body-parser
   enforces the limit while reading, so a chunked body (no content-length) is
   cut off too, and the global parser then skips a request already parsed. */
const partnerCommentParser = express.json({ limit: "8kb" });
app.use("/api/partner/:token/comment", (req, res, next) => {
  partnerCommentParser(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.type === "entity.too.large" || err.status === 413;
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? "That comment is too large." : "That request could not be read." });
  });
});

/* The brand's selection writes are unauthenticated (the link is the key), so their bodies are
   capped at 4 KB by their own parser, registered BEFORE the global 10 MB one (same pattern as
   the partner comment above). */
/* The bulk route carries up to one list of creators (500 keys, about 25 KB), so it gets its own larger cap (28 KB; 500 keys are about 24 KB), still small
   and still before the global parser. Registered first: a body it has read is not read again by the 4 KB parser below. */
const selectionBulkParser = express.json({ limit: "28kb" });
app.use("/api/client/:token/selection/bulk", (req, res, next) => {
  selectionBulkParser(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.type === "entity.too.large" || err.status === 413;
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? "That request is too large." : "That request could not be read." });
  });
});
const selectionParser = express.json({ limit: "4kb" });
app.use("/api/client/:token/selection", (req, res, next) => {
  selectionParser(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.type === "entity.too.large" || err.status === 413;
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? "That request is too large." : "That request could not be read." });
  });
});

/* The brand's visit-information writes are unauthenticated too: 8 KB, own parser, before the global one. */
app.use("/api/client/:token/visit-hours", campaignVisitLib.bodyParser(express));

/* The team's visit-hours edit (staff only) takes the same 8 KB parser. */
app.use("/api/campaign-dash/:id/visit-hours", campaignVisitLib.bodyParser(express));

/* Sheet sync (staff only): a small body cap of its own, before the global one. See server/sheet-sync.js. */
app.use("/api/campaign-dash/:id/sheet-sync", sheetSyncLib.bodyParser(express));

app.use(express.json({ limit: "10mb" }));

/* The React build, served alongside the original single-file dashboard.
   "/" still serves index.html exactly as before, so nothing anyone is
   using today changes; "/next" serves the converted app while the two
   are brought to parity. When they match, "/" points here instead. */
const NEXT_DIR = path.join(__dirname, "dist", "next");
if (fs.existsSync(NEXT_DIR)) {
  app.use("/next", express.static(NEXT_DIR));
  app.get("/next/*", (req, res) => res.sendFile(path.join(NEXT_DIR, "index.html")));
}

/* express.static(__dirname) serves the repo root, which is where the server
   source, tests, tools, docs and render.yaml live. The files stay where they
   are (moving them is a production change), so the request path is checked
   here, first, and anything unusual is refused.

   The raw path is decoded ONCE (what express.static does), then refused if it
   was malformed, held a backslash or NUL, or has a "." / ".." segment, which
   a browser never sends but a script does ("/./server.js", "/x/../server.js").
   EVERY segment, not just the first, is then compared with the deny set,
   lowercased and with trailing dots and spaces stripped (Windows and macOS
   disks ignore them), and any dotfile segment is refused. The name check is
   skipped under /api/, whose segments are ids and tokens that static never
   sees; the malformed and dot-segment checks still apply there.

   This is deny-by-segment, not an allow-list: a new top-level file or folder
   is public until it is added here. An allow-list was not done because the
   served set (index.html, partner.html, book.html, dist/, and whatever else
   a deployed page links) cannot be proven complete without a browser run, and
   a wrong list breaks production. The proper fix is a public/ folder. */
const STATIC_DENY_SEGMENT = new Set(["server.js", "server", "tests", "tools", "docs", "src", "data", "tmp",
  "node_modules", "_to_delete", "architecture.md", "readme.md", "render.yaml", "package.json",
  "package-lock.json", "vite.config.mjs"]);
function staticDenied(rawPath) {
  let p = String(rawPath || "");
  try { p = decodeURIComponent(p); } catch (e) { return true; }
  if (p.indexOf("\\") !== -1 || p.indexOf("\0") !== -1) return true;
  const segs = p.split("/").filter((s) => s !== "");           /* "//" is harmless */
  if (segs.some((s) => s === "." || s === "..")) return true;
  if (segs[0] === "api") return false;
  return segs.some((seg) => {
    const norm = seg.toLowerCase().replace(/[. ]+$/, "");
    /* ":" is refused too: NTFS alternate data streams (/server.js::$DATA) */
    return seg.charAt(0) === "." || seg.indexOf(":") !== -1 || norm === "" || STATIC_DENY_SEGMENT.has(norm);
  });
}
app.use((req, res, next) => {
  if (staticDenied(req.path)) return res.status(404).type("text/plain").send("Not found");
  next();
});

/* Self-hosted fonts for the brand page (research/pm-next/262, 265). Serves ONLY
   the public-fonts/ folder at /fonts/: no directory listing, no redirects, no
   dotfiles. Long immutable cache is safe: a font holds nothing per visitor and
   a new version gets a new file name. This is separate from the brand page's
   own no-store headers, which are set on /c and /api/client only. */
app.use("/fonts", express.static(path.join(__dirname, "public-fonts"), {
  index: false, redirect: false, dotfiles: "ignore", etag: false, lastModified: false,
  setHeaders(res, filePath) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!/\.woff2$/i.test(filePath)) return;
    res.setHeader("Content-Type", "font/woff2");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  }
}));
/* anything under /fonts/ that is not a file there is a plain 404, not the app shell */
app.use("/fonts", (req, res) => res.status(404).type("text/plain").send("Not found"));

app.use(express.static(__dirname));

/* A loopback-only, sanitized sample workspace for local UI previews. This is
   never available on production hosts or to non-loopback clients. */
let localDemoWorkspace = null;
app.get("/api/local-demo-workspace", (req, res) => {
  const host = String(req.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const remote = String((req.socket && req.socket.remoteAddress) || "").toLowerCase();
  const loopback = remote === "::1" || remote === "127.0.0.1" || remote === "::ffff:127.0.0.1";
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "::1"].includes(host) || !loopback) {
    return res.status(404).json({ error: "Not found" });
  }
  try {
    if (!localDemoWorkspace) {
      const raw = execFileSync(process.execPath, [path.join(__dirname, "tools", "seed.mjs")], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
      });
      const sample = JSON.parse(raw);
      const db = sample.db || {};
      db.partnerLinks = []; /* the fixture's test link tokens are not needed in a demo */
      (db.creators || []).forEach(c => { c.email = ""; c.contact = ""; c.address = ""; });
      (db.participants || []).forEach(p => {
        p.email = ""; p.contact = ""; p.address = ""; p.phone = "";
        ["visitAt", "confirmedVisitAt", "contentDueAt", "createdAt"].forEach(field => {
          if (typeof p[field] === "string" && p[field] && !Number.isFinite(Date.parse(p[field]))) p[field] = "";
        });
      });
      localDemoWorkspace = { db, settings: sample.settings || {} };
    }
    res.set("Cache-Control", "no-store").json(localDemoWorkspace);
  } catch (err) {
    console.error("Local demo workspace could not be created:", err.message);
    res.status(500).json({ error: "Could not prepare local sample data." });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "vively-auth-api",
    database: MONGODB_URI ? "configured" : "not-configured",
    notion: NOTION_TOKEN ? "configured" : "not-configured"
  });
});

/* ---------------------------- workspace save/load ---------------------------- */

app.get("/api/workspace", requireStaff(async (req, res) => {
  if (!MONGODB_URI) {
    return res.status(503).json({ error: "Database not configured on the server yet — set MONGODB_URI." });
  }
  try {
    const col = await getWorkspaceCollection();
    const doc = await col.findOne({ _id: WORKSPACE_ID });
    if (!doc) return res.json({ ok: true, data: null });

    /* The same projection the save path applies, applied on the way out
       as well. A booking owns the time it booked, and the stored
       workspace only learns about a move the next time somebody's save
       goes through — so a staff move, or a creator rebooking, was
       invisible on a reload until then: the roster, the visit calendar
       and the day sheet all kept showing the old time. Projecting here
       makes every load tell the truth whoever saved last. Read-only: the
       next save writes it down. */
    let bookingFixes = null;
    if (bookingApi && doc.db) {
      try {
        const applied = bookingStore.applyBookingSlots(doc.db, await bookingApi.liveBookings());
        if (applied.corrected.length || applied.cleared.length || applied.linked) bookingFixes = applied;
      } catch (err) {
        console.error("Booking projection skipped on this load:", err.message);
      }
    }

    return res.json({
      ok: true,
      data: { db: doc.db, settings: doc.settings || {}, savedAt: doc.savedAt, revision: doc.revision || 0 },
      bookings: bookingFixes
    });
  } catch (err) {
    console.error("GET /api/workspace failed:", err.message);
    return res.status(502).json({ error: "Could not reach the database." });
  }
}));

/* Just the revision and the time, for a page that wants to know whether
   somebody else has saved since it loaded. The workspace itself is far
   too big to poll — this reads two fields and nothing else. */
app.get("/api/workspace/meta", requireStaff(async (req, res) => {
  if (!MONGODB_URI) return res.status(503).json({ error: "Database not configured on the server yet." });
  try {
    const col = await getWorkspaceCollection();
    const doc = await col.findOne({ _id: WORKSPACE_ID }, { projection: { revision: 1, savedAt: 1, savedBy: 1 } });
    return res.json({ ok: true, revision: (doc && doc.revision) || 0, savedAt: (doc && doc.savedAt) || null,
                      savedBy: (doc && doc.savedBy) || null });
  } catch (err) {
    console.error("GET /api/workspace/meta failed:", err.message);
    return res.status(502).json({ error: "Could not reach the database." });
  }
}));

/* Set when the booking routes mount. The workspace save reads live
   bookings through it so a stale client cannot un-book anybody. */
let bookingApi = null;
/* set later in this file: the brand selection store, and the website relay (mounted last) */
let campaignSelect = null;
let websiteRelay = null;

/* The brand-view projection (server/client-views.js). Mounted with the partner
   routes below; null until then. */
let clientViews = null;

/* The confirmed-visit-date write-back job (Notion row and campaign Sheet).
   Null unless a flag switches it on; see the wiring block further down. */
let dateWriteback = null;

/* The guarded save, shared by the Save button's route and the server-side
   Notion autocreate job, so both go through the same empty-workspace
   guard, revision check, booking projection and partner-link stamping.
   Returns { status, json } instead of touching res. Behaviour is the
   same as when this lived inside the route. */
async function saveWorkspaceDoc(body) {
  const db = body.db;
  const clientRevision = Number.isFinite(body.revision) ? body.revision : 0;
  const force = !!body.force;

  try {
    const col = await getWorkspaceCollection();
    /* $size rather than the document: this only needs to know whether
       anything is in there, and the document is half a megabyte. */
    const existing = await col.findOne({ _id: WORKSPACE_ID }, { projection: {
      revision: 1, savedAt: 1,
      campaigns: { $size: { $ifNull: ["$db.campaigns", []] } },
      creators: { $size: { $ifNull: ["$db.creators", []] } },
      participants: { $size: { $ifNull: ["$db.participants", []] } }
    } });
    const currentRevision = (existing && existing.revision) || 0;

    /* Checked before the revision lock, and independently of `force`.
       A caller saying "overwrite their version with mine" is not the
       same as a caller saying "discard the whole workspace", and until
       now one flag answered both. */
    const guard = wsGuard.guardEmptyReplace({
      incoming: db,
      existing: existing || {},
      intent: body.intent
    });
    if (!guard.ok) {
      console.error("POST /api/workspace refused: empty payload over %d campaigns, %d creators, %d participants.",
        guard.existing.campaigns, guard.existing.creators, guard.existing.participants);
      return { status: 422, json: { error: guard.message, guard: guard.code, existing: guard.existing } };
    }
    if (guard.reset) {
      console.log("POST /api/workspace: explicit destructive reset requested; the workspace will be emptied.");
    }

    if (existing && !force && clientRevision !== currentRevision) {
      return { status: 409, json: {
        error: "This workspace was saved from elsewhere since you last loaded it.",
        revision: currentRevision,
        savedAt: existing.savedAt
      } };
    }

    /* A booking owns the time it booked. This client's copy may predate
       it — and `force` skips the revision check entirely — so every live
       booking is re-applied onto the payload on the way in rather than
       trusted out of it. Corrections are reported back so the open
       dashboard can stop showing a time that is no longer true. */
    let bookingFixes = null;
    if (bookingApi) {
      try {
        const live = await bookingApi.liveBookings();
        const applied = bookingStore.applyBookingSlots(db, live);
        if (applied.corrected.length || applied.cleared.length || applied.linked) bookingFixes = applied;
      } catch (err) {
        /* a booking lookup that fails must not cost somebody their save */
        console.error("Booking projection skipped on this save:", err.message);
      }
    }

    /* Partner-link housekeeping, decided here and not in whichever browser
       saved: a stable clientId on each link and on the campaigns it covers,
       an expiry, and a revoked link stays revoked even if a stale browser
       sends it back without the flag. */
    const storedLinks = await col.findOne({ _id: WORKSPACE_ID }, { projection: { "db.partnerLinks": 1 } });
    const stamped = stampPartnerClients(db, storedLinks && storedLinks.db && storedLinks.db.partnerLinks,
      { ttlDays: PARTNER_LINK_TTL_DAYS });
    if (stamped.revokedKept) console.warn("POST /api/workspace: kept %d revoked partner link(s) revoked.", stamped.revokedKept);

    const savedAt = new Date().toISOString();
    const nextRevision = currentRevision + 1;
    const wrote = await writeWorkspaceCas(col, WORKSPACE_ID, {
      db, settings: body.settings || {}, savedAt, nextRevision, currentRevision,
      existed: !!existing, force
    });
    if (wrote.conflict) {
      return { status: 409, json: {
        error: "This workspace was saved from elsewhere since you last loaded it.",
        revision: wrote.revision,
        savedAt: wrote.savedAt
      } };
    }
    /* Brand views are rebuilt from the workspace that was JUST written, after
       the compare-and-set succeeded. afterSave never throws or rejects: a
       failed projection is counted, shown on /api/client-links/status and
       retried by the next save. It must not cost anybody their save. */
    if (clientViews) { try { await clientViews.afterSave(db, nextRevision, savedAt); } catch (e) { /* never affects a save */ } }
    return { status: 200, json: { ok: true, savedAt, revision: nextRevision, bookings: bookingFixes } };
  } catch (err) {
    console.error("POST /api/workspace failed:", err.message);
    return { status: 502, json: { error: "Could not reach the database." } };
  }
}

app.post("/api/workspace", requireStaff(async (req, res) => {
  if (!MONGODB_URI) {
    return res.status(503).json({ error: "Database not configured on the server yet — set MONGODB_URI." });
  }

  const db = req.body && req.body.db;
  const dbOk = db && Array.isArray(db.campaigns) && Array.isArray(db.creators) && Array.isArray(db.participants);
  if (!dbOk) {
    return res.status(400).json({ error: "Malformed workspace payload." });
  }

  const out = await saveWorkspaceDoc(req.body);
  /* look at visit dates a few seconds from now; not awaited, cannot fail the save */
  if (out.status === 200 && dateWriteback) { try { dateWriteback.notifySaved(); } catch (e) { /* never affects a save */ } }
  return res.status(out.status).json(out.json);
}));

/* ---------------------------- notion sync ---------------------------- */

app.get("/api/notion/database", requireStaff(async (req, res) => {
  if (!NOTION_TOKEN) {
    return res.status(503).json({ error: "Notion is not configured on the server yet — set NOTION_TOKEN." });
  }
  const rawId = normalizeNotionId(req.query.id);
  if (!rawId) return res.status(400).json({ error: "That doesn't look like a Notion database link or ID." });
  try {
    const dataSourceId = await resolveDataSourceId(rawId);
    const ds = await notionFetch("/data_sources/" + dataSourceId);
    const properties = Object.entries(ds.properties || {}).map(([name, def]) => {
      const prop = { name, type: def.type };
      /* the allowed values of a status or select column. Writing back needs
         them: Notion rejects a value that is not already an option, and the
         options are per-database even when every form looks the same. */
      if (def.type === "status") prop.options = Object.values(def.status?.groups || {})
        .flat().map((o) => o.name).filter(Boolean);
      else if (def.type === "select") prop.options = (def.select?.options || []).map((o) => o.name);
      if (prop.options) prop.options = [...new Set(prop.options)];
      return prop;
    });
    return res.json({
      ok: true,
      id: dataSourceId, // a data-source ID now, not a database ID — store and reuse this as-is
      title: (ds.title || []).map((t) => t.plain_text).join("") || "Untitled database",
      description: await notionDescriptionFor(ds),
      properties
    });
  } catch (err) {
    console.error("GET /api/notion/database failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

app.get("/api/notion/query", requireStaff(async (req, res) => {
  if (!NOTION_TOKEN) {
    return res.status(503).json({ error: "Notion is not configured on the server yet — set NOTION_TOKEN." });
  }
  const rawId = normalizeNotionId(req.query.id);
  if (!rawId) return res.status(400).json({ error: "That doesn't look like a Notion database link or ID." });
  try {
    const dataSourceId = await resolveDataSourceId(rawId);
    const rows = [];
    let cursor = null;
    let guard = 0;
    do {
      const body = await notionFetch("/data_sources/" + dataSourceId + "/query", {
        method: "POST",
        body: JSON.stringify(cursor ? { start_cursor: cursor, page_size: 100 } : { page_size: 100 })
      });
      (body.results || []).forEach((page) => {
        const properties = {};
        Object.entries(page.properties || {}).forEach(([name, prop]) => {
          properties[name] = extractNotionValue(prop);
        });
        rows.push({ pageId: page.id, url: page.url, createdTime: page.created_time, properties });
      });
      cursor = body.has_more ? body.next_cursor : null;
      guard++;
    } while (cursor && guard < 50); // safety cap: 5,000 rows
    return res.json({ ok: true, count: rows.length, rows });
  } catch (err) {
    console.error("GET /api/notion/query failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

/* Campaign structure comes from the two Notion parent pages. Returning page
   IDs as well as each embedded source ID lets the browser reconcile renames
   and moves without using campaign titles as identity. */
app.get("/api/notion/campaign-index", requireStaff(async (req, res) => {
  if (!NOTION_TOKEN) return res.status(503).json({ error: "Notion is not configured on the server yet — set NOTION_TOKEN." });
  try {
    const index = await notionCampaignIndex.readCampaignIndex({
      notionGet: notionFetch,
      resolveDataSourceId
    });
    return res.json(index);
  } catch (err) {
    console.error("GET /api/notion/campaign-index failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

/* ---------------- notion: auto-create campaigns from new pages ----------------
   OFF unless NOTION_AUTOCREATE_PARENT_ID is set. Logic and rules are in
   server/notion-autocreate.js; this is only the wiring. Read-only toward
   Notion (notionFetch is called with no options, i.e. GET), and the
   workspace is written through saveWorkspaceDoc without `force`. */
const autocreateCfg = notionAutocreate.parseConfig(process.env);
let autocreate = null;
let autocreateOff = "";
if (!autocreateCfg.requested) autocreateOff = "NOTION_AUTOCREATE_PARENT_ID is not set";
else if (autocreateCfg.invalid) autocreateOff = "NOTION_AUTOCREATE_PARENT_ID is not a Notion page id";
else if (!NOTION_TOKEN) autocreateOff = "NOTION_TOKEN is not set";
else if (!MONGODB_URI) autocreateOff = "MONGODB_URI is not set";
if (autocreateCfg.requested && autocreateOff) console.error("Notion autocreate stays off: " + autocreateOff + ".");

if (!autocreateOff) {
  autocreate = notionAutocreate.createAutocreate({
    parentId: autocreateCfg.parentId,
    notionGet: (p) => notionFetch(p),
    loadWorkspace: async () => {
      const doc = await loadWorkspaceDoc();
      return doc ? { db: doc.db, settings: doc.settings || {}, revision: doc.revision || 0 } : null;
    },
    /* the wrapper lives in notion-autocreate.js so a test can drive it against
       the real saveWorkspaceDoc; it always passes force:false */
    saveWorkspace: notionAutocreate.makeSaveWorkspace(saveWorkspaceDoc),
    loadState: async () => {
      const client = await getMongoClient();
      const row = client && await client.db(MONGODB_DB).collection("notion_autocreate_log").findOne({ _id: "state" });
      return (row && row.state) || null;
    },
    saveState: async (state) => {
      const client = await getMongoClient();
      if (!client) throw new Error("no database connection");
      await client.db(MONGODB_DB).collection("notion_autocreate_log")
        .updateOne({ _id: "state" }, { $set: { state } }, { upsert: true });
    },
    saveLog: async (entry) => {
      const client = await getMongoClient();
      if (!client) return;
      await client.db(MONGODB_DB).collection("notion_autocreate_log")
        .updateOne({ _id: "last" }, { $set: { entry } }, { upsert: true });
    },
    newId: () => "cp" + Date.now().toString(36) + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    maxCreate: autocreateCfg.maxCreate,
    maxPerDay: autocreateCfg.maxPerDay,
    dryRun: autocreateCfg.dryRun
  });
  /* first run 30 s after boot so the database connection is up; unref so
     the timer never keeps a stopping process alive */
  const tick = () => autocreate.run({ trigger: "poll" }).catch((e) => console.error("Notion autocreate tick failed:", e.message));
  setTimeout(tick, 30000).unref();
  setInterval(tick, autocreateCfg.intervalMs).unref();
  console.log("Notion autocreate: ON, every %d min%s; caps %d per run, %d per day.", autocreateCfg.intervalMin,
    autocreateCfg.dryRun ? " (dry run: reports only, writes nothing)" : "", autocreateCfg.maxCreate, autocreateCfg.maxPerDay);
}

app.post("/api/notion/autocreate/run", requireStaff(async (req, res) => {
  if (!autocreate) return res.status(503).json({ error: "Notion autocreate is not enabled on this server.", reason: autocreateOff });
  const dry = !!(req.body && req.body.dryRun);
  const entry = await autocreate.run({ trigger: "manual", dryRun: dry ? true : undefined });
  return res.json({ ok: true, run: entry });
}));

/* Staff: keep ONE Notion page from ever being auto-created (or undo that).
   Body: { pageId } (the id shown in the run log) or { campaignId } (the
   campaign's stored notionPageId). Deleting an auto-created campaign in the
   dashboard is also noticed by the job itself; this is the explicit way. */
async function autocreatePageIdFromBody(body) {
  const b = body || {};
  if (b.pageId) return String(b.pageId);
  if (b.campaignId) {
    const doc = await loadWorkspaceDoc();
    const cp = doc && doc.db && Array.isArray(doc.db.campaigns) && doc.db.campaigns.find((c) => c && c.id === String(b.campaignId));
    return (cp && cp.notionPageId) || "";
  }
  return "";
}
app.post("/api/notion/autocreate/dismiss", requireStaff(async (req, res) => {
  if (!autocreate) return res.status(503).json({ error: "Notion autocreate is not enabled on this server.", reason: autocreateOff });
  const out = await autocreate.dismiss(await autocreatePageIdFromBody(req.body));
  return res.status(out.ok ? 200 : 400).json(out);
}));
app.post("/api/notion/autocreate/undismiss", requireStaff(async (req, res) => {
  if (!autocreate) return res.status(503).json({ error: "Notion autocreate is not enabled on this server.", reason: autocreateOff });
  const out = await autocreate.undismiss(await autocreatePageIdFromBody(req.body));
  return res.status(out.ok ? 200 : 400).json(out);
}));
/* Staff: deliberately create (or link) one specific page, for example an
   older one the baseline left alone. Body: { pageId, dryRun? }. */
app.post("/api/notion/autocreate/create-page", requireStaff(async (req, res) => {
  if (!autocreate) return res.status(503).json({ error: "Notion autocreate is not enabled on this server.", reason: autocreateOff });
  const b = req.body || {};
  if (!b.pageId) return res.status(400).json({ error: "pageId is required." });
  const entry = await autocreate.createPage(String(b.pageId), { dryRun: !!b.dryRun });
  return res.json({ ok: true, run: entry });
}));

app.get("/api/notion/autocreate/status", requireStaff(async (req, res) => {
  const base = { enabled: !!autocreate, reason: autocreate ? "" : autocreateOff,
    intervalMin: autocreate ? autocreateCfg.intervalMin : null, dryRun: autocreate ? autocreateCfg.dryRun : null };
  if (!autocreate) return res.json({ ok: true, ...base, last: null });
  try { base.state = await autocreate.stateSummary(); } catch (err) { console.error("Notion autocreate state read failed:", err.message); }
  let last = autocreate.lastRun();
  if (!last) {
    try {
      const client = await getMongoClient();
      const row = client && await client.db(MONGODB_DB).collection("notion_autocreate_log").findOne({ _id: "last" });
      last = (row && row.entry) || null;
    } catch (err) { console.error("Notion autocreate status read failed:", err.message); }
  }
  return res.json({ ok: true, ...base, last });
}));

/* ---------------- creator applications: Notion Responses rows -> roster ----------------
   OFF unless NOTION_APPLICANTS_SYNC=1. Logic, rules and caps are in
   server/notion-applicants.js; this is only the wiring. Toward Notion it
   only ever POSTs a data source QUERY (a read). The workspace is written
   through saveWorkspaceDoc without `force`, one save per campaign batch.
   A dry run (NOTION_APPLICANTS_DRY_RUN=1, or { dryRun: true } on a manual
   run) writes nothing at all: no workspace, no job state, no log. */
const applicantsCfg = notionApplicants.parseConfig(process.env);
let applicants = null;
let applicantsOff = "";
if (!applicantsCfg.requested) applicantsOff = "NOTION_APPLICANTS_SYNC is not 1";
else if (!NOTION_TOKEN) applicantsOff = "NOTION_TOKEN is not set";
else if (!MONGODB_URI) applicantsOff = "MONGODB_URI is not set";
let applicantsShared = null;
if (!applicantsOff) {
  try { applicantsShared = notionApplicants.loadShared(); }
  catch (err) { applicantsOff = "the import mapping code could not be loaded (" + (err && err.message ? String(err.message).slice(0, 80) : "error") + ")"; }
}
if (applicantsCfg.requested && applicantsOff) console.error("Notion applicants sync stays off: " + applicantsOff + ".");

let applicantsLog = null;
if (!applicantsOff) {
  const apCol = async () => { const c = await getMongoClient(); return c ? c.db(MONGODB_DB).collection("notion_applicants_log") : null; };
  /* the run history lives in one capped list; every Mongo call goes through the collection above */
  applicantsLog = {
    async save(entry) { const c = await apCol(); if (c) await notionApplicants.makeLogStore(c, applicantsCfg.logKeep).save(entry); },
    async readHistory() { const c = await apCol(); return c ? notionApplicants.makeLogStore(c, applicantsCfg.logKeep).readHistory() : []; },
    async readLast() { const c = await apCol(); return c ? notionApplicants.makeLogStore(c, applicantsCfg.logKeep).readLast() : null; }
  };
  /* every Notion call of this job goes through one guarded caller: only a data source query, a data source read and a page read
     are allowed, each with a timeout, backoff, Retry-After and a gap; repeated 429s stop the run */
  const apNotion = notionApplicants.makeNotionApi((p, o) => notionFetch(p, o), extractNotionValue,
    { timeoutMs: applicantsCfg.timeoutMs, maxRetries: applicantsCfg.maxRetries, minGapMs: applicantsCfg.minGapMs });
  applicants = notionApplicants.createApplicants({
    shared: applicantsShared,
    loadWorkspace: async () => {
      const doc = await loadWorkspaceDoc();
      return doc ? { db: doc.db, settings: doc.settings || {}, revision: doc.revision || 0 } : null;
    },
    /* the same wrapper the autocreate job uses: always force:false */
    saveWorkspace: notionAutocreate.makeSaveWorkspace(saveWorkspaceDoc),
    queryRows: apNotion.queryRows, getPage: apNotion.getPage, getSchema: apNotion.getSchema,
    loadState: async () => { const c = await apCol(); const row = c && await c.findOne({ _id: "state" }); return (row && row.state) || null; },
    saveState: async (state) => {
      const c = await apCol();
      if (!c) throw new Error("no database connection");
      await c.updateOne({ _id: "state" }, { $set: { state } }, { upsert: true });
    },
    saveLog: (entry) => applicantsLog.save(entry),
    newId: (prefix) => prefix + Date.now().toString(36) + crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    maxCreate: applicantsCfg.maxCreate, maxRows: applicantsCfg.maxRows, pageSize: applicantsCfg.pageSize,
    maxCampaigns: applicantsCfg.maxCampaigns, includeWrapped: applicantsCfg.includeWrapped,
    manualMinSec: applicantsCfg.manualMinSec, docLimitFraction: applicantsCfg.docLimitFraction, docLimitBytes: applicantsCfg.docLimitBytes,
    maxHeldRetry: applicantsCfg.maxHeldRetry,
    dryRun: applicantsCfg.dryRun,
    pilot: applicantsCfg.pilot,   // NOTION_APPLICANTS_ONLY: the campaigns this job may touch (all when unset)
    logger: console
  });
  const apTick = () => applicants.run({ trigger: "poll" })
    .catch((e) => console.error("Notion applicants tick failed:", e && e.status ? "http-" + e.status : "error"));
  /* fail closed: on with no NOTION_APPLICANTS_ONLY and not a dry run = the job refuses; no polling is scheduled at all */
  const apRefuse = notionApplicantsPilot.mustRefuse(applicantsCfg.pilot, applicantsCfg.dryRun);
  if (!apRefuse) {
    setTimeout(apTick, 60000).unref();
    setInterval(apTick, applicantsCfg.intervalMs).unref();
  }
  console.log("Notion applicants sync: ON, every %d min%s; caps %d new roster rows per run, %d rows per campaign.", applicantsCfg.intervalMin,
    applicantsCfg.dryRun ? " (dry run: reads Notion, writes nothing)" : "", applicantsCfg.maxCreate, applicantsCfg.maxRows);
  if (apRefuse) console.error("Notion applicants sync: " + notionApplicantsPilot.refusal("NOTION_APPLICANTS_ONLY") + ". No polling, no manual live run (a dry run can still preview).");
  else if (applicantsCfg.pilot.mode === "unset") console.log("Notion applicants sync: dry-run preview of every campaign; a live run would be refused (NOTION_APPLICANTS_ONLY is not set).");
  else if (applicantsCfg.pilot.mode === "all") console.log("Notion applicants sync: WARNING, acting on ALL campaigns (NOTION_APPLICANTS_ONLY=ALL).");
  else console.log("Notion applicants sync: pilot mode (%s), %d allow-list id(s).", applicantsCfg.pilot.mode, applicantsCfg.pilot.ids.length);
}

/* Staff: run now (POST, body { dryRun?: true, campaignId?: "<id>", rescan?: [...] }; at most one every
   NOTION_APPLICANTS_MANUAL_MIN_SEC seconds) and read the status and the last runs (GET). A request can
   only make a run MORE careful (dryRun true); it cannot turn the env dry run off. Both routes are
   registered here so a test can mount them behind the real requireStaff. */
notionApplicants.registerRoutes(app, requireStaff, () => ({ applicants, off: applicantsOff, cfg: applicantsCfg, logStore: applicantsLog }));

/* ---------------- live performance: the KOL Google Sheet -> one snapshot ----------------
   OFF unless PERF_SHEET_ID is set (an environment value only: never committed, never
   logged, never in a response). Logic, whitelist and safety rules are in
   server/perf-sync.js; this is only the wiring. Read-only toward Google (column-limited
   gviz reads of link-shared tabs) and toward the workspace (read to match campaigns).
   It writes only its own collections: perf_snapshot, perf_sync_log, perf_match.
   PERF_SYNC_DRY_RUN=1 reads and reports and stores nothing. */
const perfCfg = perfSyncLib.parseConfig(process.env);
let perfSync = null;
let perfOff = "";
if (!perfCfg.requested) perfOff = "PERF_SHEET_ID is not set";
else if (perfCfg.invalid) perfOff = "PERF_SHEET_ID is not a Google Sheet id";
else if (!MONGODB_URI) perfOff = "MONGODB_URI is not set";
if (perfCfg.requested && perfOff) console.error("Performance sync stays off: " + perfOff + ".");
if (!perfOff) {
  perfSync = perfSyncLib.createPerfSync({
    sheetId: perfCfg.sheetId,
    maxRows: perfCfg.maxRows,
    intervalMin: perfCfg.intervalMin,
    dryRun: perfCfg.dryRun,
    reachTab: perfCfg.reachTab,
    reachSheetId: perfCfg.reachSheetId,
    /* creator pictures (research/pm-next/337): fetched at sync time only, only for creators on an open brand link; ON unless PERF_REACH_PICS is 0, false, off or no */
    reachPics: perfCfg.reachPics,
    /* avatars from the public Instagram profile page (research/pm-next/359); ON unless PERF_IG_PROFILE_PICS is 0, false, off or no; needs reachPics */
    igProfilePics: perfCfg.igProfilePics,
    igProfileMax: perfCfg.igProfileMax,
    igProfileDelayMs: perfCfg.igProfileDelayMs,
    picHandles: () => (clientViews ? clientViews.activeHandles() : Promise.resolve(new Set())),
    loadWorkspace: async () => {
      const doc = await loadWorkspaceDoc();
      return doc ? { db: doc.db } : null;
    },
    store: perfSyncLib.makeMongoStore(() => getMongoClient(), MONGODB_DB)
  });
  /* first read 45 s after boot (the database connection is up by then); unref so the
     timers never keep a stopping process alive */
  const perfTick = () => perfSync.run({ trigger: "poll" }).catch(() => console.error("Performance sync tick failed."));
  setTimeout(perfTick, 45000).unref();
  setInterval(perfTick, perfCfg.intervalMs).unref();
  console.log("Performance sync: ON, every %d min%s.", perfCfg.intervalMin, perfCfg.dryRun ? " (dry run: reads and reports, stores nothing)" : "");
}
perfSyncLib.registerRoutes(app, requireStaff, () => ({ perf: perfSync, off: perfOff, cfg: perfCfg }));

/* ---------------- confirmed visit date: dashboard -> Notion row + Sheet row ----------------
   Both channels are OFF unless NOTION_DATE_WRITEBACK=1 / SHEET_DATE_WRITEBACK=1.
   Logic, formats and safety rules are in server/date-writeback.js and
   server/sheets-client.js; this is only the wiring. The job only READS the
   workspace (it never saves it) and writes one Notion date property and one
   Sheet column. It reuses the existing service account (no second credential)
   for the Sheet and NOTION_TOKEN for Notion. */
const dwCfg = dateWritebackLib.parseConfig(process.env);
const dwOff = { notion: "", sheet: "" };
let dwSheets = null;
if (dwCfg.notion.requested) {
  if (!NOTION_TOKEN) dwOff.notion = "NOTION_TOKEN is not set";
  else if (!MONGODB_URI) dwOff.notion = "MONGODB_URI is not set";
  else if (dwCfg.notion.propertyError) dwOff.notion = dwCfg.notion.propertyError;
} else dwOff.notion = "NOTION_DATE_WRITEBACK is not 1";
if (dwCfg.sheet.requested) {
  if (!GOOGLE_SERVICE_ACCOUNT) dwOff.sheet = "GOOGLE_SERVICE_ACCOUNT is not set";
  else if (!MONGODB_URI) dwOff.sheet = "MONGODB_URI is not set";
  else if (!sheetsClient.parseSpreadsheetId(dwCfg.sheet.spreadsheetRaw)) dwOff.sheet = "SHEET_WRITEBACK_SPREADSHEET_ID is missing or not a spreadsheet id";
  else {
    dwSheets = sheetsClient.makeSheetsClient({
      spreadsheetId: dwCfg.sheet.spreadsheetRaw,
      apiBase: process.env.GOOGLE_SHEETS_API || "https://sheets.googleapis.com/v4",
      getToken: (scope) => googleAccessToken(scope)
    });
  }
} else dwOff.sheet = "SHEET_DATE_WRITEBACK is not 1";
dwCfg.notion.enabled = dwCfg.notion.requested && !dwOff.notion;
dwCfg.sheet.enabled = dwCfg.sheet.requested && !dwOff.sheet;
if (dwCfg.notion.requested && dwOff.notion) console.error("Notion date write-back stays off: " + dwOff.notion + ".");
if (dwCfg.sheet.requested && dwOff.sheet) console.error("Sheet date write-back stays off: " + dwOff.sheet + ".");

if (dwCfg.notion.enabled || dwCfg.sheet.enabled) {
  const dwCol = async () => { const c = await getMongoClient(); return c ? c.db(MONGODB_DB).collection("date_writeback_log") : null; };
  dateWriteback = dateWritebackLib.createDateWriteback({
    config: dwCfg,
    loadWorkspace: async () => {
      const doc = await loadWorkspaceDoc();
      return doc && doc.db ? { db: doc.db } : null;
    },
    loadState: async () => { const c = await dwCol(); const row = c && await c.findOne({ _id: "state" }); return (row && row.state) || null; },
    saveState: async (state) => {
      const c = await dwCol();
      if (!c) throw new Error("no database connection");
      await c.updateOne({ _id: "state" }, { $set: { state } }, { upsert: true });
    },
    saveLog: async (entry) => { const c = await dwCol(); if (c) await c.updateOne({ _id: "last" }, { $set: { entry } }, { upsert: true }); },
    notion: dwCfg.notion.enabled
      ? (method, path, body) => notionFetch(path, method === "GET" ? undefined : { method, body: JSON.stringify(body) })
      : null,
    sheets: dwCfg.sheet.enabled ? dwSheets : null,
    /* the venue name of the participant's booking, else the campaign's only
       schedule; anything else is "not derivable" and the date is written alone */
    venueNames: async (targets) => {
      const out = new Map();
      const client = await getMongoClient();
      if (!client) throw new Error("no database connection");
      const dbh = client.db(MONGODB_DB);
      const cids = [...new Set(targets.map((t) => t.campaignId))];
      const schedules = await dbh.collection("booking_schedules").find({ campaignId: { $in: cids } })
        .project({ _id: 1, campaignId: 1, venueName: 1 }).toArray();
      const nameBySchedule = new Map(schedules.map((x) => [String(x._id), String(x.venueName || "").trim()]));
      const perCampaign = new Map();
      schedules.forEach((x) => {
        const n = String(x.venueName || "").trim();
        if (!perCampaign.has(x.campaignId)) perCampaign.set(x.campaignId, new Set());
        if (n) perCampaign.get(x.campaignId).add(n);
      });
      const bookingIds = targets.map((t) => t.p.bookingId).filter((v) => typeof v === "string" && v);
      const bks = bookingIds.length
        ? await dbh.collection("campaign_bookings").find({ _id: { $in: bookingIds } }).project({ _id: 1, scheduleId: 1 }).toArray()
        : [];
      const scheduleByBooking = new Map(bks.map((b) => [String(b._id), String(b.scheduleId || "")]));
      targets.forEach((t) => {
        const viaBooking = nameBySchedule.get(scheduleByBooking.get(String(t.p.bookingId || "")));
        const only = perCampaign.get(t.campaignId);
        out.set(t.id, viaBooking || (only && only.size === 1 ? [...only][0] : ""));
      });
      return out;
    },
    logger: console
  });
  const dwTick = () => dateWriteback.run({ trigger: "poll" })
    .catch((e) => console.error("Date write-back tick failed:", e && e.status ? "http-" + e.status : "error"));
  /* fail closed: a live channel with no DATE_WRITEBACK_ONLY = the job refuses; no polling is scheduled at all */
  const dwRefuse = notionApplicantsPilot.mustRefuse(dwCfg.pilot, !((dwCfg.notion.enabled && !dwCfg.notion.dryRun) || (dwCfg.sheet.enabled && !dwCfg.sheet.dryRun)));
  if (!dwRefuse) {
    setTimeout(dwTick, 45000).unref();
    setInterval(dwTick, dwCfg.intervalMs).unref();
  }
  console.log("Date write-back: ON (notion %s, sheet %s), every %d min; cap %d writes per channel per run.",
    dwCfg.notion.enabled ? (dwCfg.notion.dryRun ? "dry run" : "live") : "off",
    dwCfg.sheet.enabled ? (dwCfg.sheet.dryRun ? "dry run" : "live") : "off", dwCfg.intervalMin, dwCfg.maxPerRun);
  if (dwRefuse) console.error("Date write-back: " + notionApplicantsPilot.refusal("DATE_WRITEBACK_ONLY") + ". No polling, no live write (a dry run can still preview).");
  else if (dwCfg.pilot.mode === "unset") console.log("Date write-back: dry-run preview of every campaign; a live run would be refused (DATE_WRITEBACK_ONLY is not set).");
  else if (dwCfg.pilot.mode === "all") console.log("Date write-back: WARNING, acting on ALL campaigns (DATE_WRITEBACK_ONLY=ALL).");
  else console.log("Date write-back: pilot mode (%s), %d allow-list id(s).", dwCfg.pilot.mode, dwCfg.pilot.ids.length);
}

/* Staff: run now. Body { dryRun?: true, channel?: "notion"|"sheet" }. A dry run
   reads (the Notion page, the Sheet columns) and writes nothing. A manual live
   run also re-tries things that were waiting or had given up. */
app.post("/api/date-writeback/run", requireStaff(async (req, res) => {
  if (!dateWriteback) return res.status(503).json({ error: "Date write-back is not enabled on this server.", reason: dwOff });
  const b = req.body || {};
  /* force: creator ids whose hand-edited value may be overwritten once (live runs only) */
  const force = Array.isArray(b.force) ? b.force.filter((x) => typeof x === "string" && x.length <= 80).slice(0, 20) : undefined;
  const entry = await dateWriteback.run({ trigger: "manual", dryRun: b.dryRun ? true : undefined, channel: b.channel, force });
  if (entry && entry.refused) return res.status(409).json({ error: entry.reason, refused: true });
  return res.json({ ok: true, run: entry });
}));

app.get("/api/date-writeback/status", requireStaff(async (req, res) => {
  const on = !!dateWriteback;
  const base = {
    enabled: { notion: on && dwCfg.notion.enabled, sheet: on && dwCfg.sheet.enabled },
    reason: dwOff,
    dryRun: { notion: dwCfg.notion.dryRun, sheet: dwCfg.sheet.dryRun },
    notionProperty: dwCfg.notion.property,
    sheetHeaders: dwCfg.sheet.headers,
    sheetColumnLetters: dwCfg.sheet.cols,
    intervalMin: dwCfg.intervalMin,
    /* the allow-list (ids only) and a warning when a channel is on with no list */
    pilot: dateWritebackLib.pilotStatus(dwCfg.pilot, { enabled: on && (dwCfg.notion.enabled || dwCfg.sheet.enabled),
      dryRun: [dwCfg.notion, dwCfg.sheet].filter((c) => c.enabled).every((c) => c.dryRun) })
  };
  if (dwCfg.sheet.requested) {
    /* the address to share the sheet with as Editor; it is not a secret */
    try { const k = googleCredentials(); base.serviceAccountEmail = k ? k.client_email : null; } catch (e) { base.serviceAccountEmail = null; }
  }
  if (!on) return res.json({ ok: true, ...base, last: null });
  try { base.queue = await dateWriteback.stateSummary(); } catch (err) { console.error("Date write-back state read failed."); }
  let last = dateWriteback.lastRun();
  if (!last) {
    try {
      const client = await getMongoClient();
      const row = client && await client.db(MONGODB_DB).collection("date_writeback_log").findOne({ _id: "last" });
      last = (row && row.entry) || null;
    } catch (err) { console.error("Date write-back status read failed."); }
  }
  return res.json({ ok: true, ...base, last });
}));

/* ---------------------------- google calendar ---------------------------- */

/* client_email is deliberately returned: it is not a secret, and it is the
   exact string that has to be pasted into the calendar's sharing settings.
   Showing it in the app saves digging the JSON key back out. */
app.get("/api/calendar/status", requireStaff(async (req, res) => {
  if (!GOOGLE_SERVICE_ACCOUNT || !GOOGLE_CALENDAR_ID) {
    return res.json({
      ok: true, configured: false,
      missing: [!GOOGLE_SERVICE_ACCOUNT && "GOOGLE_SERVICE_ACCOUNT", !GOOGLE_CALENDAR_ID && "GOOGLE_CALENDAR_ID"].filter(Boolean)
    });
  }
  let clientEmail = null;
  try { clientEmail = googleCredentials().client_email; } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  try {
    const cal = await gcalFetch(calendarPath());
    return res.json({
      ok: true, configured: true, clientEmail,
      calendarId: GOOGLE_CALENDAR_ID, summary: cal.summary || "", timeZone: cal.timeZone || ""
    });
  } catch (err) {
    return res.status(err.status === 404 ? 404 : 502).json({ error: err.message, clientEmail });
  }
}));

app.get("/api/calendar/events", requireStaff(async (req, res) => {
  try {
    const q = new URLSearchParams({ maxResults: "2500", singleEvents: "true", showDeleted: "false" });
    if (req.query.timeMin) q.set("timeMin", String(req.query.timeMin));
    if (req.query.timeMax) q.set("timeMax", String(req.query.timeMax));
    /* every event this dashboard writes carries a private tag, so the sync
       can ask Google "what of mine is already here?" instead of trusting
       local state — that is what survives a lost workspace */
    if (req.query.tag) q.append("privateExtendedProperty", "vivelySource=" + String(req.query.tag));

    const rows = [];
    let pageToken = null, guard = 0;
    do {
      if (pageToken) q.set("pageToken", pageToken); else q.delete("pageToken");
      const body = await gcalFetch(calendarPath() + "/events?" + q.toString());
      (body.items || []).forEach((e) => rows.push({
        id: e.id, summary: e.summary || "", description: e.description || "", location: e.location || "",
        start: (e.start || {}).dateTime || (e.start || {}).date || "",
        end: (e.end || {}).dateTime || (e.end || {}).date || "",
        timeZone: (e.start || {}).timeZone || "",
        status: e.status, updated: e.updated, htmlLink: e.htmlLink,
        props: (e.extendedProperties && e.extendedProperties.private) || {}
      }));
      pageToken = body.nextPageToken || null;
      guard++;
    } while (pageToken && guard < 20);
    return res.json({ ok: true, count: rows.length, events: rows });
  } catch (err) {
    console.error("GET /api/calendar/events failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

/* Create-or-update, keyed on an id the dashboard chooses. Creating with a
   known id is what makes a repeated sync land on the same event instead of
   a second copy; if Google says that id is taken, this patches it rather
   than failing, so re-running the sync is always safe. */
app.post("/api/calendar/event", requireStaff(async (req, res) => {
  const e = req.body || {};
  if (!e.key || !e.summary || !e.start || !e.end) {
    return res.status(400).json({ error: "key, summary, start and end are all required." });
  }
  /* derived here, not sent by the browser: one place decides what an event
     is called, so a client that gets it wrong cannot create a duplicate */
  const eventId = gcalEventId(e.kind || "visit", e.key);
  const payload = {
    id: eventId,
    summary: e.summary,
    description: e.description || "",
    location: e.location || "",
    start: { dateTime: e.start, timeZone: e.timeZone || undefined },
    end:   { dateTime: e.end,   timeZone: e.timeZone || undefined },
    extendedProperties: { private: Object.assign(
      { vivelySource: "vively-dashboard", vivelyKind: e.kind || "visit", vivelyKey: String(e.key) },
      e.props || {}) }
  };
  try {
    const created = await gcalFetch(calendarPath() + "/events", { method: "POST", body: payload });
    return res.json({ ok: true, action: "created", event: { id: created.id, htmlLink: created.htmlLink, updated: created.updated } });
  } catch (err) {
    if (err.status !== 409) {
      console.error("POST /api/calendar/event failed:", err.message);
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { id, ...patch } = payload;
    const updated = await gcalFetch(calendarPath() + "/events/" + encodeURIComponent(eventId), { method: "PATCH", body: patch });
    return res.json({ ok: true, action: "updated", event: { id: updated.id, htmlLink: updated.htmlLink, updated: updated.updated } });
  } catch (err) {
    console.error("PATCH /api/calendar/event failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

app.post("/api/calendar/event/delete", requireStaff(async (req, res) => {
  const b = req.body || {};
  const id = b.id ? String(b.id) : (b.key ? gcalEventId(b.kind || "visit", b.key) : "");
  if (!id) return res.status(400).json({ error: "id, or kind and key, are required." });
  try {
    await gcalFetch(calendarPath() + "/events/" + encodeURIComponent(id), { method: "DELETE" });
    return res.json({ ok: true, deleted: id });
  } catch (err) {
    /* already gone is the outcome we wanted anyway */
    if (err.status === 404 || err.status === 410) return res.json({ ok: true, deleted: id, alreadyGone: true });
    console.error("POST /api/calendar/event/delete failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

/* Writes one probe event and removes it again, so "is this wired up
   correctly?" has a real answer instead of a hopeful one. */
app.post("/api/calendar/test", requireStaff(async (req, res) => {
  const id = gcalEventId("test", Date.now());
  const start = new Date(Date.now() + 86400000);
  const iso = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
  try {
    const created = await gcalFetch(calendarPath() + "/events", { method: "POST", body: {
      id,
      summary: "VIVELY connection test — safe to ignore",
      description: "Written by the dashboard to check its Google Calendar connection. It is removed again immediately.",
      start: { dateTime: iso(start) },
      end: { dateTime: iso(new Date(start.getTime() + 900000)) },
      extendedProperties: { private: { vivelySource: "vively-dashboard", vivelyKind: "test" } }
    } });
    await gcalFetch(calendarPath() + "/events/" + encodeURIComponent(created.id), { method: "DELETE" });
    return res.json({ ok: true, wrote: created.id, cleanedUp: true });
  } catch (err) {
    console.error("POST /api/calendar/test failed:", err.message);
    return res.status(502).json({ error: err.message });
  }
}));

/* ---------------------------- partner view ----------------------------
   A partner's point of contact gets one unguessable link and no login.
   The link resolves to a partner name, and the rows are assembled HERE,
   from the same database the dashboard reads — so the page is current
   because it is the same data, not because somebody exported it lately.

   Shaping the rows on the server is the point. Bank details, internal
   notes, fees and every campaign belonging to someone else are removed
   before the response is written, so they are never in a payload that
   reaches the browser, whatever the page does with it.
   ---------------------------------------------------------------------- */

/* Their Notion form has nine statuses; the partner view has seven. Waiting
   Approval keeps its own label because it is the one that sits with THEM. */
const PARTNER_STATUS = {
  "waiting approval": { ko: "승인 대기", en: "Waiting Approval", tone: "amber", theirs: true },
  "brand accepted":   { ko: "확정", en: "Confirmed", tone: "green" },
  "confirmed":        { ko: "확정", en: "Confirmed", tone: "green" },
  /* A rejection is not a roster entry. `hidden` keeps these off the
     partner view entirely — 브랜드 거절 and 거절 alike — so a partner
     browsing their link sees who is coming, not a list of the people who
     were turned down or who said no. Withheld at the source, so the names
     are not in the response for anyone to find in devtools either. */
  "brand rejected":   { ko: "브랜드 거절", en: "Brand Rejected", tone: "red", hidden: true },
  "declined":         { ko: "거절", en: "Refused", tone: "grey", hidden: true },
  "cancelled":        { ko: "거절", en: "Refused", tone: "grey", hidden: true },
  "canceled":         { ko: "거절", en: "Refused", tone: "grey", hidden: true },
  "re-schedule":      { ko: "업로드 대기", en: "Waiting For upload", tone: "blue" },
  "waiting upload":   { ko: "업로드 대기", en: "Waiting For upload", tone: "blue" },
  "uploaded":         { ko: "업로드 완료", en: "Uploaded", tone: "green" }
};
const STAGE_TO_PARTNER = {
  sourced:     { ko: "컨택", en: "Contacted", tone: "grey" },
  contacted:   { ko: "컨택", en: "Contacted", tone: "grey" },
  replied:     { ko: "컨택", en: "Contacted", tone: "grey" },
  shortlisted: { ko: "승인 대기", en: "Waiting Approval", tone: "amber", theirs: true },
  confirmed:   { ko: "확정", en: "Confirmed", tone: "green" },
  shipped:     { ko: "업로드 대기", en: "Waiting For upload", tone: "blue" },
  submitted:   { ko: "업로드 대기", en: "Waiting For upload", tone: "blue" },
  review:      { ko: "업로드 대기", en: "Waiting For upload", tone: "blue" },
  live:        { ko: "업로드 완료", en: "Uploaded", tone: "green" },
  dropped:     { ko: "거절", en: "Refused", tone: "grey", hidden: true }
};

/* Two reasons a row never reaches the partner, and they are different
   things: `theirs` is still waiting on their own decision, `hidden` has
   been decided against. Both are withheld; keeping them apart means the
   withheld count still explains itself. */
function partnerWithholds(st) {
  return !!(st && (st.theirs || st.hidden));
}

function partnerStatusOf(p) {
  if (p && p.attendance === "cancelled") return PARTNER_STATUS.dropped;
  const raw = String(p.importedStatus || "").trim().toLowerCase();
  if (raw && PARTNER_STATUS[raw]) return PARTNER_STATUS[raw];
  if (/brand.*reject/.test(raw)) return PARTNER_STATUS["brand rejected"];
  if (p.stage === "dropped" && /brand/i.test(p.dropReason || "")) return PARTNER_STATUS["brand rejected"];
  return STAGE_TO_PARTNER[p.stage] || STAGE_TO_PARTNER.contacted;
}

async function loadWorkspaceDoc() {
  const col = await getWorkspaceCollection();
  if (!col) return null;
  return col.findOne({ _id: WORKSPACE_ID });
}

/* ---- partner link: lookup, expiry, tenant key ---------------------------

   A link is a bearer credential, so three things are enforced HERE, on the
   server, and never trusted from the browser that stored the link:
     - it must not be revoked, and must not be past `expiresAt`;
     - the token is compared in constant time, over every link (no early exit);
     - the tenant is `clientId`, an opaque id minted by the server, not the
       free-text `partner` label (a typo or rename used to merge tenants).

   A link may carry `tokenHash` (sha256 hex of the token) instead of the
   plaintext `token`; both are accepted. The staff dashboard still stores and
   copies the plaintext token today, so nothing is hashed automatically. */
const PARTNER_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function digestEq(aHex, bHex) {
  const a = Buffer.from(String(aHex), "hex"), b = Buffer.from(String(bHex), "hex");
  return a.length === 32 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* Returns { partner, clientId, legacy } for a live link, else null. The
   caller gets the same null for unknown, revoked and expired, so the page
   cannot be used to ask which of the three it was. `now` is injectable so
   expiry is testable. */
function resolvePartnerToken(doc, token, now) {
  if (typeof token !== "string" || !PARTNER_TOKEN_RE.test(token)) return null;
  const links = (doc && doc.db && doc.db.partnerLinks) || [];
  const want = sha256Hex(token);
  const at = typeof now === "number" ? now : Date.now();
  let hit = null;
  for (const l of links) {           /* every link, every time: no early exit */
    if (!l) continue;
    const have = l.tokenHash || (typeof l.token === "string" ? sha256Hex(l.token) : "");
    if (digestEq(want, have) && !hit) hit = l;
  }
  if (!hit || hit.revokedAt) return null;
  /* a link with no label would otherwise match every campaign that has no
     partner (the internal ones), so it is not a usable link at all */
  if (typeof hit.partner !== "string" || !hit.partner.trim()) return null;
  if (hit.expiresAt) {
    const t = Date.parse(hit.expiresAt);
    if (!Number.isFinite(t) || t <= at) return null;   /* unreadable date fails closed */
  }
  return { partner: hit.partner || "", clientId: hit.clientId || "", legacy: !hit.clientId };
}

/* Run on every staff save, server-side, so the tenant key does not depend on
   which browser saved. It never invents access: it only (a) gives each link
   a stable clientId, (b) stamps that id onto the campaigns whose label
   already equals the link's label and which have no clientId yet, (c) gives a
   link without an expiry one, and (d) refuses to let a stale browser un-revoke
   a link the stored workspace already has revoked. `stored` is the links
   currently in Mongo. */
function stampPartnerClients(db, stored, opts) {
  opts = opts || {};
  const ttlMs = (opts.ttlDays || 90) * 86400000;
  const nowMs = typeof opts.now === "number" ? opts.now : Date.now();
  const mint = opts.mint || (() => "cl_" + crypto.randomBytes(12).toString("base64url"));
  const links = Array.isArray(db.partnerLinks) ? db.partnerLinks : [];
  const prior = Array.isArray(stored) ? stored : [];
  const keyOf = (l) => l.tokenHash || (l.token ? sha256Hex(l.token) : "");
  const priorByKey = new Map(prior.filter(Boolean).map((l) => [keyOf(l), l]));
  const clientByLabel = new Map();
  [...prior, ...links].forEach((l) => {
    if (l && l.partner && l.clientId && !clientByLabel.has(l.partner)) clientByLabel.set(l.partner, l.clientId);
  });
  const out = { clientIds: 0, expiries: 0, revokedKept: 0, campaigns: 0 };
  links.forEach((l) => {
    if (!l || !l.partner) return;
    const was = priorByKey.get(keyOf(l));
    if (was && was.revokedAt && !l.revokedAt) { l.revokedAt = was.revokedAt; out.revokedKept++; }
    /* a browser that loaded before these fields existed sends the link back
       without them; the stored values win, or every save would re-mint the
       id and push the expiry out another 90 days */
    if (was && was.clientId && !l.clientId) l.clientId = was.clientId;
    if (was && was.expiresAt && !l.expiresAt) l.expiresAt = was.expiresAt;
    if (!l.clientId) {
      if (!clientByLabel.has(l.partner)) clientByLabel.set(l.partner, mint());
      l.clientId = clientByLabel.get(l.partner);
      out.clientIds++;
    }
    if (!l.expiresAt && !l.revokedAt) {
      l.expiresAt = new Date(nowMs + ttlMs).toISOString();
      out.expiries++;
    }
  });
  const liveLabels = new Set(links.filter((l) => l && l.partner && !l.revokedAt).map((l) => l.partner));
  (db.campaigns || []).forEach((c) => {
    if (!c || c.clientId || !c.partner || !liveLabels.has(c.partner)) return;
    c.clientId = clientByLabel.get(c.partner);
    out.campaigns++;
  });
  return out;
}

/* The slot the visit actually happens at, server-side.

   This has to agree with visitSlotOf() in the dashboard, and it did
   not: the browser was updated to prefer the confirmed time and this
   was left reading the creator's original request, so a time someone
   confirmed by hand never reached the partner. Two copies of one rule,
   and only one of them changed.

   A partner is booking a table. What they need is the time that was
   agreed, not the time that was asked for. */
function partnerVisitSlot(p) {
  return String((p && (p.confirmedVisitAt || p.visitAt)) || "").trim();
}

/* A published post used to hang off the roster row. It now lives in
   db.socialContent, so this reads there first and falls back to the
   old shape — a workspace saved before that change still has to render. */
function partnerContentUrl(db, p) {
  const lib = (db && db.socialContent) || [];
  const rec = lib.find((c) => c && c.participantId === p.id);
  if (rec && (rec.url || rec.postUrl)) return rec.url || rec.postUrl;
  return (p.content && p.content.url) || "";
}

/* The ONLY fields that may leave on a partner row. The row is built, then
   passed through this list, so a field added to the builder by mistake still
   does not ship. Deliberately NOT here: email, phone / Kakao, address, gender,
   nationality, payout, fee, note, otherSns, formNotes, creatorId and any
   Notion url. To widen what a brand sees, add a name here and in the leak
   test (tests/partner.test.mjs) in the same change. */
const PARTNER_ROW_FIELDS = ["pid", "campaign", "creator", "handle", "igUrl", "visitDate", "visitTime",
  "status", "followers", "remark", "headcount", "contentUrl"];
const PARTNER_CAMPAIGN_FIELDS = ["id", "brand", "name", "start", "end"];
const PARTNER_STATUS_FIELDS = ["key", "ko", "en", "tone"];

function pickFields(obj, fields) {
  const o = {};
  fields.forEach((k) => { if (obj[k] !== undefined) o[k] = obj[k]; });
  return o;
}

/* Only http(s) links leave: a stored "javascript:" value must not become an
   href on a brand's screen. */
function partnerSafeUrl(u) {
  const s = String(u || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

/* clientId is the tenant key. When given, a campaign belongs to this link
   only if its own clientId is the same AND its label still matches, so a
   renamed, retyped or cleared label hides the campaign instead of moving it
   to someone else. When absent (a legacy link not yet stamped by a staff
   save) it falls back to the label alone, which is the old behaviour. */
function buildPartnerRows(db, partner, clientId) {
  const byCreator = Object.fromEntries((db.creators || []).map((c) => [c.id, c]));
  const byCampaign = Object.fromEntries((db.campaigns || []).map((c) => [c.id, c]));
  const all = db.campaigns || [];
  /* Fail safe on a data bug rather than through it. Two campaigns sharing an
     id used to be possible, and if the two belong to different partners then
     an id is no longer enough to say whose a roster row is — so a contested
     id is dropped from BOTH partners' views. Showing nothing is recoverable;
     showing one partner another's creators is not. */
  const owners = {};
  all.forEach((c) => { (owners[c.id] = owners[c.id] || new Set()).add((c.clientId || "") + "|" + (c.partner || "")); });
  const contested = new Set(Object.keys(owners).filter((id) => owners[id].size > 1));

  /* an empty label never matches: "" would equal every unassigned campaign */
  const isMine = (c) => !partner ? false : clientId
    ? c.clientId === clientId && (c.partner || "") === partner
    : (c.partner || "") === partner;
  const mine = all.filter((c) => isMine(c) && !contested.has(c.id));
  const ids = new Set(mine.map((c) => c.id));

  /* A creator still awaiting brand approval is not shown at all. They are a
     proposal, not a booking, and the partner sees the roster once it is
     settled. Filtered HERE rather than in the page, so an unapproved creator
     is never in the response for anyone to find in devtools. */
  const rows = (db.participants || []).filter((p) => ids.has(p.campaignId))
    .filter((p) => !partnerWithholds(partnerStatusOf(p)))
    .map((p) => {
    const cr = byCreator[p.creatorId] || {};
    const cp = byCampaign[p.campaignId] || {};
    const st = partnerStatusOf(p);
    const m = partnerVisitSlot(p).match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}:\d{2}))?/);
    const handle = cr.handle || "";
    const handleBare = String(handle).replace(/^@/, "");
    const fol = Number(cr.followers);
    return pickFields({
      pid: p.id,
      campaign: cp.brand || "",
      creator: p.fullName || cr.name || handle,   /* name is shown today; see report: founder decision */
      handle,
      igUrl: handleBare ? "https://www.instagram.com/" + encodeURIComponent(handleBare) + "/" : "",
      visitDate: m ? m[1] : "",
      visitTime: m && m[2] ? m[2] : "",
      status: pickFields(st, PARTNER_STATUS_FIELDS),
      followers: Number.isFinite(fol) && fol > 0 ? fol : 0,
      remark: p.remark || "",
      headcount: p.headcount || "",
      contentUrl: partnerSafeUrl(partnerContentUrl(db, p))
    }, PARTNER_ROW_FIELDS);
  });

  rows.sort((a, b) => (a.visitDate || "9999").localeCompare(b.visitDate || "9999") ||
                      (a.visitTime || "").localeCompare(b.visitTime || "") ||
                      a.creator.localeCompare(b.creator));
  const withheld = (db.participants || []).filter((p) => ids.has(p.campaignId))
    .filter((p) => partnerWithholds(partnerStatusOf(p))).length;
  return { partner, withheld, contested: [...contested],
    campaigns: mine.map((c) => pickFields(c, PARTNER_CAMPAIGN_FIELDS)), rows };
}

async function partnerCommentsCollection() {
  const client = await getMongoClient();
  if (!client) return null;
  return client.db(MONGODB_DB).collection("partner_comments");
}

/* The partner page and API carry a bearer token in the URL, so none of it may
   be cached, framed, indexed or leaked through a Referer header. Applied to
   the error responses too, because it is set before the route runs.
   "/api/partner" matches "/api/partner/..." only, not the staff
   "/api/partner-comments". */
function partnerHeaders(req, res, next) {
  res.set({
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow"
  });
  next();
}
app.use("/api/partner", partnerHeaders);
app.use("/partner", partnerHeaders);

/* Same limiter the booking routes use (in memory: right for one Render
   instance). Per IP first, then per token, so one link cannot be hammered
   from many addresses and one address cannot hammer many links. The token
   key is a hash, so no token sits in memory or in a log. The IP comes from
   x-forwarded-for exactly as booking-routes.js does, which a caller can
   spoof; the per-token limit is the backstop that does not depend on it. */
const partnerReadIp = bookingRoutes.rateLimiter({ windowMs: 60000, max: 60 });
const partnerReadTok = bookingRoutes.rateLimiter({ windowMs: 60000, max: 30 });
const partnerWriteIp = bookingRoutes.rateLimiter({ windowMs: 60000, max: 20 });
const partnerWriteTok = bookingRoutes.rateLimiter({ windowMs: 60000, max: 10 });
const PARTNER_LINK_TTL_DAYS = Math.min(365, Math.max(1, Number(process.env.PARTNER_LINK_TTL_DAYS) || 90));
const PARTNER_AUTHOR_MAX = 60;
const PARTNER_TEXT_MAX = 1500;

/* The caller's address for the limiter. x-forwarded-for is "client-supplied
   entries..., then one entry appended by each proxy we trust", so the FIRST
   entry is whatever the caller typed and is never used. We count from the
   RIGHT: with N trusted proxy hops (PARTNER_PROXY_HOPS, default 1: Render's
   edge appends the address it saw) the entry N from the end is the first one
   a proxy of ours vouched for. No header, or fewer entries than hops, means
   the request did not come through the proxy, so the socket address is used.
   Not set app-wide with app.set("trust proxy"), because that also changes
   req.secure / req.protocol, which the login cookie code decides on.
   ASSUMED: one hop. render.yaml and docs do not state Render's chain; if
   there is a second hop in front, every caller shares one bucket (over-
   limiting, never under-limiting) until PARTNER_PROXY_HOPS is raised. */
const PARTNER_PROXY_HOPS = Math.min(5, Math.max(1, Math.floor(Number(process.env.PARTNER_PROXY_HOPS)) || 1));
function partnerClientIp(req) {
  const parts = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const sock = (req.socket && req.socket.remoteAddress) || "unknown";
  if (parts.length >= PARTNER_PROXY_HOPS) return parts[parts.length - PARTNER_PROXY_HOPS].slice(0, 64);
  return sock;
}

/* true (and answered) when the caller is over a limit */
function partnerLimited(req, res, ipLimit, tokLimit) {
  const ok = ipLimit("p|" + partnerClientIp(req)) &&
    (!PARTNER_TOKEN_RE.test(String(req.params.token || "")) ||
     tokLimit("p|" + sha256Hex(req.params.token).slice(0, 24)));
  if (ok) return false;
  res.set("Retry-After", "60");
  res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
  return true;
}

/* one clean text field: a string, no control characters, capped */
function partnerClean(v, max) {
  return typeof v === "string" ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "";
}

app.get("/api/partner/:token", async (req, res) => {
  if (partnerLimited(req, res, partnerReadIp, partnerReadTok)) return;
  if (!MONGODB_URI) return res.status(503).json({ error: "Not configured." });
  try {
    const doc = await loadWorkspaceDoc();
    const link = resolvePartnerToken(doc, req.params.token);
    if (!link) return res.status(404).json({ error: "This link is not valid, or has been turned off." });
    if (link.legacy) console.warn("Partner link served on the label only (no clientId yet): save the workspace once from the dashboard.");
    const payload = buildPartnerRows(doc.db || {}, link.partner, link.clientId);
    const col = await partnerCommentsCollection();
    /* comments follow the tenant key too; ones written before clientId existed
       are matched on the label, as they always were */
    const mine = link.clientId
      ? { $or: [{ clientId: link.clientId }, { partner: link.partner, clientId: { $exists: false } }] }
      : { partner: link.partner };
    const comments = col ? await col.find(mine).sort({ at: 1 }).limit(1000).toArray() : [];
    const visible = new Set(payload.rows.map((r) => r.pid));
    payload.comments = comments.filter((c) => visible.has(c.pid))
      .map((c) => ({ pid: c.pid, text: c.text, author: c.author, at: c.at }));
    payload.updatedAt = doc.savedAt || null;
    return res.json({ ok: true, ...payload });
  } catch (err) {
    console.error("GET /api/partner failed:", err.message);
    return res.status(502).json({ error: "Could not reach the database." });
  }
});

/* Comments live in their own collection, not in the workspace document.
   The workspace is saved with an optimistic revision check, so writing a
   partner's comment into it would collide with whoever has the dashboard
   open — and a comment is not worth a save conflict. */
app.post("/api/partner/:token/comment", async (req, res) => {
  if (partnerLimited(req, res, partnerWriteIp, partnerWriteTok)) return;
  if (!MONGODB_URI) return res.status(503).json({ error: "Not configured." });
  if (Number(req.headers["content-length"] || 0) > 8192) {
    return res.status(413).json({ error: "That comment is too large." });
  }
  const b = req.body || {};
  const text = partnerClean(b.text, PARTNER_TEXT_MAX);
  const pid = partnerClean(b.pid, 120);
  const author = partnerClean(b.author, PARTNER_AUTHOR_MAX);
  if (!text || !pid) return res.status(400).json({ error: "A comment and a row are both required." });
  try {
    const doc = await loadWorkspaceDoc();
    const link = resolvePartnerToken(doc, req.params.token);
    if (!link) return res.status(404).json({ error: "This link is not valid, or has been turned off." });
    /* only against a row this partner can actually see */
    const known = buildPartnerRows(doc.db || {}, link.partner, link.clientId).rows.some((r) => r.pid === pid);
    if (!known) return res.status(400).json({ error: "Unknown row." });
    const col = await partnerCommentsCollection();
    const entry = { partner: link.partner, pid, text, author: author || "Partner", at: new Date().toISOString(), read: false };
    if (link.clientId) entry.clientId = link.clientId;
    await col.insertOne(entry);
    return res.json({ ok: true, comment: { pid, text, author: entry.author, at: entry.at } });
  } catch (err) {
    console.error("POST /api/partner comment failed:", err.message);
    return res.status(502).json({ error: "Could not save that comment." });
  }
});

/* what the dashboard reads to show the comments back to you */
app.get("/api/partner-comments", requireStaff(async (req, res) => {
  if (!MONGODB_URI) return res.json({ ok: true, comments: [] });
  try {
    const col = await partnerCommentsCollection();
    const rows = await col.find({}).sort({ at: -1 }).limit(500).toArray();
    return res.json({ ok: true, comments: rows.map((c) => ({
      id: String(c._id), partner: c.partner, pid: c.pid, text: c.text, author: c.author, at: c.at, read: !!c.read })) });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}));

app.post("/api/partner-comments/read", requireStaff(async (req, res) => {
  try {
    const col = await partnerCommentsCollection();
    await col.updateMany({ read: { $ne: true } }, { $set: { read: true } });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}));

app.get("/partner/:token", (req, res) => {
  res.sendFile(path.join(__dirname, "partner.html"));
});

/* ---------------------------- brand view (per campaign) ----------------
   Passive until staff create a link (Setup, Partners). Everything it serves
   comes from its own two collections, never from the workspace document;
   see server/client-views.js. Reuses the partner limiter, proxy-hop IP rule
   and token regex. */
/* A READ-ONLY copy for small lookups (see server/workspace-cache.js). Each read first asks the
   database for only the revision and save time; the held copy is used only when both still match.
   The save path drops it around its write. Callers that change the workspace keep using
   loadWorkspaceDoc, never this. */
const workspaceCache = createWorkspaceCache({
  readMeta: async () => {
    const col = await getWorkspaceCollection();
    return col ? col.findOne({ _id: WORKSPACE_ID }, { projection: { revision: 1, savedAt: 1 } }) : null;
  },
  readFull: loadWorkspaceDoc
});
const loadWorkspaceDocRead = () => workspaceCache.get();

async function getWorkspaceRevision() {
  const col = await getWorkspaceCollection();
  const d = col && await col.findOne({ _id: WORKSPACE_ID }, { projection: { revision: 1 } });
  return (d && d.revision) || 0;
}
/* BRAND_SHOW_NATIONALITY as one function for the roster (client views) and the choose list (campaign select); read on every request. Default ON. */
const brandShowNationality = () => !/^(0|false|off|no)$/i.test(String(process.env.BRAND_SHOW_NATIONALITY == null ? "" : process.env.BRAND_SHOW_NATIONALITY).trim());
clientViews = clientViewsLib.createClientViews({
  getMongoClient, MONGODB_DB, MONGODB_URI, loadWorkspaceDoc, loadWorkspaceDocRead, getWorkspaceRevision, requireStaff,
  rateLimiter: bookingRoutes.rateLimiter, clientIp: partnerClientIp,
  helpers: { statusOf: partnerStatusOf, visitSlot: partnerVisitSlot, contentUrl: partnerContentUrl, safeUrl: partnerSafeUrl },
  pageFile: path.join(__dirname, "client.html"),
  ttlDays: process.env.CLIENT_LINK_TTL_DAYS || PARTNER_LINK_TTL_DAYS,
  /* Vively-only switch, default OFF: show creator gender on the brand board. Read on every build and read. See README. */
  showGender: () => /^(1|true|on|yes)$/i.test(String(process.env.BRAND_SHOW_GENDER || "").trim()),
  /* Vively switch, default ON (founder 2026-12-28; set BRAND_SHOW_NATIONALITY to 0, false, off or no to hide): each creator's nationality, the nationality filter and the region chart groups on the brand page. */
  showNationality: brandShowNationality,
  /* Vively switch, default ON (founder 2026-12-27; set BRAND_SHOW_CREATOR_METRICS to 0, false, off or no to hide): creators' own last-3-post numbers on the brand page.
     Numbers only, cut to an allow-list on every read. Read from the staff-side CreatorReach document. See server/creator-reach.js. */
  showCreatorMetrics: () => creatorReachLib.metricsSwitchOn(process.env.BRAND_SHOW_CREATOR_METRICS),
  /* Vively switch, default ON (set BRAND_SHOW_CREATOR_PICS to 0, false, off or no to hide): the creators' pictures on the brand page. It also needs the numbers
     switch. Read on every request, so turning it off stops the pictures at once. The pictures are our own stored copies, served from our own origin. */
  showCreatorPics: () => creatorReachLib.picsSwitchOn(process.env.BRAND_SHOW_CREATOR_PICS),
  creatorPics: { get: (key) => perfSyncLib.makeMongoStore(() => getMongoClient(), MONGODB_DB).getPic(key) },
  /* read from the store on EVERY brand request, on purpose (security 316 F7): no cache. One single-document read, already behind the
     per-IP and per-token limiters; a cache would keep a withdrawn or expired reading visible for as long as it lives. The age limit is
     judged at read time in server/creator-reach.js. */
  creatorReach: async () => { const d = await perfSyncLib.makeMongoStore(() => getMongoClient(), MONGODB_DB).readReach(); return d && Array.isArray(d.entries) ? d.entries : []; },
  /* the picture route asks for one creator's reading only (read fresh on every picture, still no cache) */
  creatorReachFor: (handle) => perfSyncLib.makeMongoStore(() => getMongoClient(), MONGODB_DB).readReachFor(handle),
  bookedVisits: (campaignId) => (campaignSelect ? campaignSelect.bookedVisits(campaignId) : Promise.resolve([])),
  confirmedApplicants: (campaignId) => (campaignSelect ? campaignSelect.confirmedRows(campaignId) : Promise.resolve([])),
  onLinkGone: (linkId) => (campaignSelect ? campaignSelect.onLinkGone(linkId) : Promise.resolve()),
  onMove: (from, to, info) => (campaignSelect ? campaignSelect.moveData(from, to, info) : Promise.reject(new Error("not ready"))),
  /* "Copy link" re-derives a link's token from this existing 32-byte key (the one two-step sign-in
     already needs). No new setting. When it is absent or invalid, Copy answers "not available" and
     new links are random as before. Read at request time: twoFactorConfig is defined further down. */
  linkKey: () => (twoFactorConfig && twoFactorConfig.key) || null
});
clientViews.mount(app);

/* The brand's creator choices (Accept / Optional / Reject, send, change request) on the same
   link. Its own collections; never the workspace, never the website. See server/campaign-select.js. */
campaignSelect = campaignSelectLib.createCampaignSelect({
  getMongoClient, MONGODB_DB, MONGODB_URI, clientViews, showNationality: brandShowNationality,
  rateLimiter: bookingRoutes.rateLimiter, clientIp: partnerClientIp
});
campaignSelect.mountBrand(app);

/* The brand's visit information (방문 정보): a proposal on the same link, the team's review and the
   slot preview. Dashboard only: it never writes to the website. See server/campaign-visit.js. */
const campaignVisit = campaignVisitLib.createCampaignVisit({
  getMongoClient, MONGODB_DB, MONGODB_URI, clientViews, requireStaff,
  rateLimiter: bookingRoutes.rateLimiter, clientIp: partnerClientIp,
  /* the existing link key (same one the brand links use): the address HMAC key is derived from it */
  linkKey: () => (twoFactorConfig && twoFactorConfig.key) || null,
  bookedVisits: (campaignId, wid) => campaignSelect.bookedVisits(campaignId, wid),
  /* the 방문 정보 tab is offered when the campaign is an offline one (the old rule: its kind) OR its
     website listing says people visit ('Offline Visit Needed' or 'Hybrid Model'). The listing is read
     here on the server; only this yes/no is sent on. No linked listing, or it cannot be read: the old rule. */
  eligible: campaignVisitLib.makeEligible({
    loadCampaign: async (campaignId) => {
      /* read only: the revision-checked copy, not a full 1 MB read of the workspace on every brand page open */
      const doc = await loadWorkspaceDocRead();
      return doc && doc.db && Array.isArray(doc.db.campaigns) ? doc.db.campaigns.find((x) => x && x.id === campaignId) || null : null;
    },
    campaignType: clientViewsLib.campaignType,
    experienceOf: (wid) => (websiteRelay && websiteRelay.experienceOf ? websiteRelay.experienceOf(wid) : null)
  }),
  widOf: async (campaignId) => {
    const doc = await loadWorkspaceDocRead();
    const cp = doc && doc.db && Array.isArray(doc.db.campaigns) ? doc.db.campaigns.find((x) => x && x.id === campaignId) : null;
    return cp && typeof cp.websiteCampaignId === "string" ? cp.websiteCampaignId : "";
  }
});
campaignVisit.mountBrand(app);
campaignVisit.mountTeam(app);

/* The team half of the campaign dashboard: the same page at /campaign/:id, behind
   the staff session, with full creator details and an Edit tab for the dashboard
   record. See server/campaign-dash.js. */
campaignDashLib.createCampaignDash({
  select: campaignSelect, getWebsite: () => websiteRelay,
  getMongoClient, MONGODB_DB, MONGODB_URI, loadWorkspaceDoc, loadWorkspaceDocRead, saveWorkspaceDoc, requireStaff,
  helpers: { statusOf: partnerStatusOf, visitSlot: partnerVisitSlot, contentUrl: partnerContentUrl, safeUrl: partnerSafeUrl },
  pageFile: path.join(__dirname, "client.html")
}).mount(app);

/* Sheet sync for visit times (phase 1, server only): staff link one Google Sheet tab per campaign, preview, then apply
   through the same staff-set visit path as the Schedule tab. Its own collections. The signing key is derived from the
   existing link key (twoFactorConfig.key); with none set, preview and apply answer 503. See server/sheet-sync.js. */
sheetSyncLib.createSheetSync({
  requireStaff, MONGODB_URI,
  collections: async () => {
    const client = await getMongoClient();
    if (!client) return null;
    const d = client.db(MONGODB_DB);
    return { settings: d.collection("sheet_sync_settings"), runs: d.collection("sheet_sync_runs"), events: d.collection("selection_events") };
  },
  secret: () => (twoFactorConfig && twoFactorConfig.key) || null,
  roster: async (campaignId) => {
    const doc = await loadWorkspaceDocRead();
    const names = new Map();
    for (const cr of (doc && doc.db && Array.isArray(doc.db.creators) ? doc.db.creators : [])) {
      const h = clientViewsLib.igHandle(cr && cr.handle);
      if (h && cr.name && !names.has(String(h).toLowerCase())) names.set(String(h).toLowerCase(), String(cr.name));
    }
    return sheetSyncLib.rosterFromSummary(await campaignSelect.summary(campaignId), (h) => names.get(String(h).toLowerCase()) || "");
  },
  schedule: (...a) => campaignSelect.adminSchedule(...a),
  /* the brand's saved visit hours for the soft "outside visit hours" warning: the confirmed proposal first, else a sent one */
  visitDetails: async (campaignId) => {
    const client = await getMongoClient();
    if (!client) return null;
    const docs = await client.db(MONGODB_DB).collection("campaign_visit_details").find({ campaignId, proposal: { $ne: null } }).toArray();
    return campaignVisitLib.pickVisitDetails(docs);
  },
  campaignExists: async (id) => {
    const doc = await loadWorkspaceDocRead();
    return !!(doc && doc.db && Array.isArray(doc.db.campaigns) && doc.db.campaigns.some((c) => c && c.id === id));
  },
  rateLimiter: bookingRoutes.rateLimiter
}).mount(app);

/* The creator's booking page. Three shapes, one file — the page reads
   the token off the last path segment and the API resolves which kind it
   is, so the difference never has to be encoded twice.

     /book/i/<inviteToken>     one named creator, pre-filled
     /book/<publicToken>       anyone with the campaign link
     /book/manage/<token>      an existing booking, to move or cancel

   Declared before the "/book/:token" catch so "i" and "manage" are not
   mistaken for tokens. */
app.get(["/book/i/:token", "/book/manage/:token", "/book/:token"], (req, res) => {
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(__dirname, "book.html"));
});

/* Writing a status back to Notion.

   The dashboard has always read from Notion. This is the one place it
   writes, and it writes exactly one property on one page — never a whole
   row, never a page it was not handed the id for.

   A status column can be Notion's "status" type or an ordinary "select",
   and the two take different shapes. The type is not stored alongside the
   mapping, so this tries the likely one and falls back rather than making
   an extra schema call before every write. */
app.post("/api/notion/status", requireStaff(async (req, res) => {
  if (!NOTION_TOKEN) return res.status(503).json({ error: "Notion is not configured on the server yet." });
  const b = req.body || {};
  const pageId = normalizeNotionId(b.pageId);
  const property = String(b.property || "").trim();
  const value = String(b.value || "").trim();
  if (!pageId || !property || !value) {
    return res.status(400).json({ error: "pageId, property and value are all required." });
  }

  const attempt = (shape) => notionFetch("/pages/" + pageId, {
    method: "PATCH",
    body: JSON.stringify({ properties: { [property]: shape } })
  });

  try {
    await attempt({ status: { name: value } });
    return res.json({ ok: true, wrote: value, as: "status" });
  } catch (err) {
    try {
      await attempt({ select: { name: value } });
      return res.json({ ok: true, wrote: value, as: "select" });
    } catch (err2) {
      console.error("POST /api/notion/status failed:", err.message, "|", err2.message);
      /* the first error is the useful one — the second is only a fallback */
      return res.status(502).json({ error: err.message });
    }
  }
}));

app.post("/api/signup", async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || "");

  /* Signup used to be open to anyone who found the URL. An account no
     longer grants access on its own, but leaving the door open invites
     confusion, so it now needs a code. Unset means closed. */
  if (!SIGNUP_CODE) {
    return res.status(403).json({ error: "Signup is closed on this server." });
  }
  if (String(req.body?.code || "") !== SIGNUP_CODE) {
    return res.status(403).json({ error: "That signup code is not right." });
  }

  if (!name) return res.status(400).json({ error: "Nama wajib diisi" });
  if (!email || !email.includes("@")) return res.status(400).json({ error: "Email tidak valid" });
  if (password.length < 8) return res.status(400).json({ error: "Password minimal 8 karakter" });

  const user = {
    id: crypto.randomUUID(),
    name,
    email,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString()
  };

  try {
    const col = await getUsersCollection();
    if (col) {
      try {
        await col.insertOne(user);
      } catch (err) {
        if (err && err.code === 11000) {
          return res.status(409).json({ error: "Email sudah terdaftar" });
        }
        throw err;
      }
    } else {
      // no MONGODB_URI configured — fall back to the local (ephemeral) file
      const users = readUsers();
      if (users.some((u) => u.email === email)) {
        return res.status(409).json({ error: "Email sudah terdaftar" });
      }
      users.push(user);
      writeUsers(users);
    }
    /* deliberately no session: a new account still has to sign in, and
       still has to be in STAFF_EMAILS to see anything */
    return res.status(201).json({ ok: true, user: publicUser(user) });
  } catch (err) {
    console.error("POST /api/signup failed:", err.message);
    return res.status(502).json({ error: "Could not reach the database." });
  }
});

/* The dashboard asks this on boot instead of trusting what it put in
   localStorage, which is the only way the browser can know whether the
   session is still real. */
app.get("/api/me", async (req, res) => {
  const session = await loadSession(req);
  if (!session) return res.status(401).json({ error: "Not signed in.", auth: "required" });
  const staff = auth.isStaff(session.email, STAFF_EMAILS);
  res.json({
    ok: true,
    user: { id: session.userId, name: session.name, email: session.email },
    staff,
    /* so a non-staff account is told why rather than being bounced
       back to a login screen that will not help it */
    reason: staff ? null : (STAFF_EMAILS.length
      ? "This account does not have access to the workspace."
      : "Access has not been configured on this server yet.")
  });
});

app.post("/api/logout", async (req, res) => {
  const sid = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  try { await destroySession(sid); } catch (e) { console.error("Logout:", e.message); }
  /* the cookie is cleared whatever happened to the record — a logout
     that half works is worse than one that fails loudly */
  res.setHeader("Set-Cookie", auth.clearCookie({ secure: auth.isSecureRequest(req) }));
  res.json({ ok: true });
});

/* Two-step sign-in. State lives in MongoDB when there is a database and in
   memory when there is not (development only; it is forgotten on restart,
   which just means setting it up again). The store is picked per call so
   a late-connecting database is used as soon as it is there. */
const twoFactorConfig = twoFactorLib.readConfig(process.env);
const twoFactorMemory = twoFactorLib.createMemoryStore();
let twoFactorMongo = null;
const twoFactorStore = new Proxy({}, {
  get(_t, name) {
    return async (...args) => {
      const client = await getMongoClient();
      if (client && !twoFactorMongo) twoFactorMongo = twoFactorLib.createMongoStore(client.db(MONGODB_DB));
      const real = client ? twoFactorMongo : twoFactorMemory;
      return real[name](...args);
    };
  }
});
const twoFactor = twoFactorLib.createTwoFactor({
  store: twoFactorStore,
  config: twoFactorConfig,
  authLib: auth,
  isStaff: (email) => auth.isStaff(email, STAFF_EMAILS),
  createSession, destroySession, destroySessionsFor, loadSession,
  clientIp: partnerClientIp
});
if (twoFactorConfig.offIgnored) {
  console.error("TWO_FACTOR_ENFORCE=off is set but IGNORED because this is the live site (NODE_ENV=production or RENDER=true). Two-step sign-in stays required. Remove the setting.");
}
if (!twoFactorConfig.enforce) {
  console.error("TWO_FACTOR_ENFORCE=off: staff sign in with a password only. Use this for local testing, never on the live site.");
} else {
  /* the self-check logs its own plain-words reason when it fails (missing or
     malformed key, key that differs from the one used before) */
  twoFactor.keyReady().then((st) => {
    if (st.ok) console.log("Two-step sign-in: required for staff; key self-check passed (%d administrator(s) can reset it; setup code %s).",
      twoFactorConfig.admins.length, twoFactorConfig.setupCode ? "configured" : "NOT configured, so nobody new can enrol");
  }).catch((e) => console.error("Two-step sign-in key self-check could not run yet:", e.message));
}
/* per-address limits: password guessing, and the per-account lockout */
const twoFactorLimits = twoFactorLib.createIpLimits(bookingRoutes.rateLimiter, partnerClientIp);
app.use("/api/login", twoFactorLimits.login);
app.use("/api/2fa", twoFactorLimits.twoFactor);
app.use("/api/admin/2fa", twoFactorLimits.twoFactor);
twoFactor.registerRoutes(app);

app.post("/api/login", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || "");

  if (!email || !password) {
    return res.status(400).json({ error: "Email dan password wajib diisi" });
  }

  try {
    const col = await getUsersCollection();
    const user = col ? await col.findOne({ email }) : readUsers().find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: "Email atau password salah" });
    }
    /* Staff accounts need a second step before they get a session. The
       password alone now produces only a short-lived pending record that
       grants nothing (see server/two-factor.js). Accounts that are not
       staff reach nothing anyway and keep the old behaviour. */
    if (twoFactor.required() && auth.isStaff(user.email, STAFF_EMAILS)) {
      return await twoFactor.handleLogin(user, req, res);
    }
    /* The password check here was already sound before this change —
       what was missing is that nothing came of it. Now a session does. */
    const session = await createSession(user);
    res.setHeader("Set-Cookie", auth.sessionCookie(session._id, { secure: auth.isSecureRequest(req) }));
    return res.json({
      ok: true,
      user: publicUser(user),
      /* said out loud so the dashboard can tell "wrong password" apart
         from "right password, but this account is not staff" */
      staff: auth.isStaff(user.email, STAFF_EMAILS)
    });
  } catch (err) {
    console.error("POST /api/login failed:", err.message);
    return res.status(502).json({ error: "Could not reach the database." });
  }
});


/* ==================================================================
   INSTAGRAM WEBHOOK

   Registered above the "*" catch-all on purpose. Without that, a GET
   here would fall through and return index.html with a 200, and Meta's
   verification would fail in a way that looks like a success.
   ================================================================== */

/* Raw deliveries live in their own collection, never in the workspace
   document: that document is saved with an optimistic revision check,
   so a webhook writing into it would collide with whoever has the
   dashboard open. Same reason partner comments have their own home. */
async function instagramEventsCollection() {
  const client = await getMongoClient();
  if (!client) return null;
  const col = client.db(MONGODB_DB).collection("instagram_events");
  if (!instagramEventsCollection._ready) {
    instagramEventsCollection._ready = true;
    /* A raw delivery is evidence, not a record we keep forever. Thirty
       days is long enough to debug a bad week and short enough that a
       person's messages are not stored indefinitely. */
    col.createIndex({ receivedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })
      .catch((e) => console.error("instagram_events TTL index:", e.message));
    col.createIndex({ processedAt: 1 })
      .catch((e) => console.error("instagram_events index:", e.message));
  }
  return col;
}

/* Without a database configured the webhook still has to be testable,
   so deliveries are held in memory instead. Dev only, and it says so:
   the process forgets everything on restart, which is exactly why it
   is not what production runs on. */
const igMemoryEvents = new Map();

async function storeInstagramEvent(doc) {
  const col = await instagramEventsCollection();
  if (!col) {
    if (igMemoryEvents.has(doc._id)) return "duplicate";
    igMemoryEvents.set(doc._id, doc);
    /* bounded, so a long dev session cannot grow without limit */
    if (igMemoryEvents.size > 500) igMemoryEvents.delete(igMemoryEvents.keys().next().value);
    return "stored";
  }
  try {
    await col.insertOne(doc);
    return "stored";
  } catch (err) {
    /* the unique _id IS the dedup — a Meta retry lands here and is a
       no-op rather than a second copy of the same message */
    if (err && err.code === 11000) return "duplicate";
    throw err;
  }
}

/* Re-state the diagnosis on a refusal already on record. Only fields we
   worked out ourselves — a verdict and a name — are ever written here;
   nothing out of the unverified body, which is why the caller keeps
   passing the same small object it logged. */
async function noteRejectedDelivery(id, fields) {
  const col = await instagramEventsCollection();
  if (!col) {
    const doc = igMemoryEvents.get(id);
    if (doc) Object.assign(doc, fields);
    return;
  }
  await col.updateOne({ _id: id }, { $set: fields });
}

/* GET — the one-time handshake when the subscription is created. */
app.get("/api/webhooks/instagram", (req, res) => {
  if (!META_WEBHOOK_VERIFY_TOKEN) {
    console.error("Instagram webhook verify attempted, but META_WEBHOOK_VERIFY_TOKEN is not set.");
    return res.status(503).type("text/plain").send("Not configured");
  }
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && igWebhook.tokensMatch(token, META_WEBHOOK_VERIFY_TOKEN)) {
    console.log("Instagram webhook verified.");
    /* echoed back as plain text, exactly as sent — Meta compares the
       body byte for byte, so no JSON wrapper and no trailing newline */
    return res.status(200).type("text/plain").send(String(challenge == null ? "" : challenge));
  }
  console.error("Instagram webhook verification refused (mode=%s).", String(mode || ""));
  return res.status(403).type("text/plain").send("Forbidden");
});

/* POST — deliveries. Verify, persist, answer 200, then do the slow
   part. Nothing slow exists yet; the shape is here so that when it
   does, Meta is never waiting on it. */
app.post("/api/webhooks/instagram", async (req, res) => {
  if (!META_APP_SECRET) {
    console.error("Instagram webhook delivery refused: META_APP_SECRET is not set.");
    return res.status(503).json({ error: "Not configured." });
  }

  const raw = Buffer.isBuffer(req.body) ? req.body : null;
  const signature = req.get("x-hub-signature-256");
  if (!igWebhook.verifySignature(raw, signature, META_APP_SECRET)) {
    /* the header itself is never logged: it is a keyed digest of the
       body and there is no reason to write it down */
    console.error("Instagram webhook: bad or missing signature — rejected.");

    /* Which of the secrets we hold WOULD have verified this. The answer
       is a name — "basic", "instagram" or "none" — and nothing else. No
       secret, no digest, no header. With neither candidate configured
       there is nothing to test with, and saying "none" would read as a
       finding rather than an absence, so it says so instead. */
    const candidateMatch = HAVE_CANDIDATES
      ? igWebhook.whichSecretMatched(raw, signature, SIGNATURE_CANDIDATES)
      : "notChecked";

    /* And what the envelope claims about who the delivery was for. This
       is read out of a body that failed verification, so only the
       verdict survives — the account id itself is compared and dropped. */
    let accountMatch = "unreadable";
    let deliveryObject = "";
    try {
      const peek = JSON.parse((raw || Buffer.alloc(0)).toString("utf8"));
      accountMatch = igWebhook.accountVerdict(peek, INSTAGRAM_ACCOUNT_ID);
      deliveryObject = igWebhook.objectKind(peek);
    } catch (e) { /* not JSON — there is nothing to say about it */ }

    console.error("Instagram webhook: refused delivery — candidate secret: %s, account: %s, object: %s.",
      candidateMatch, accountMatch, deliveryObject || "?");

    /* Leave a trace, but NOT the payload. This body failed the signature
       check, so it is unverified input from an unknown sender and storing
       it would be storing whatever a stranger posted at us. The hash is
       enough to dedup a repeat and to tell one refused caller from many.
       Diagnostics must never be the reason a 403 fails to happen, so a
       problem writing it is swallowed. */
    try {
      const rejectionId = "rej:" +
        crypto.createHash("sha256").update(raw || Buffer.alloc(0)).digest("hex").slice(0, 32);
      const diagnosis = { candidateMatch, accountMatch, deliveryObject };
      const outcome = await storeInstagramEvent(Object.assign({
        _id: rejectionId,
        kind: "rejected",
        reason: signature ? "signature did not match" : "no signature header",
        bytes: raw ? raw.length : 0,
        receivedAt: new Date(),
        processedAt: null
      }, diagnosis));
      /* The dedup key is the body, so a Meta retry — or the same test
         sent again after a secret was changed — lands on the record we
         already have and inserts nothing. Without this the diagnosis
         would only ever be written for a body we had never seen before,
         which after several test deliveries is none of them. */
      if (outcome === "duplicate") await noteRejectedDelivery(rejectionId, diagnosis);
    } catch (e) { /* diagnostics only */ }
    return res.status(403).json({ error: "Invalid signature." });
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    console.error("Instagram webhook: signed body was not JSON.");
    return res.status(400).json({ error: "Malformed payload." });
  }

  const parsed = igWebhook.parseWebhookPayload(payload);
  const receivedAt = new Date();
  let stored = 0, duplicate = 0;

  try {
    for (const ev of parsed.events) {
      const outcome = await storeInstagramEvent({
        _id: ev.dedupKey,
        object: parsed.object,
        kind: ev.kind,
        entryId: ev.entryId,
        senderId: ev.senderId || null,
        recipientId: ev.recipientId || null,
        messageId: ev.messageId || null,
        field: ev.field || null,
        isEcho: !!ev.isEcho,
        text: ev.text || "",
        attachments: ev.attachments || [],
        postUrls: ev.postUrls || [],
        sentAt: ev.timestamp || null,
        receivedAt,
        processedAt: null,
        raw: ev.raw
      });
      if (outcome === "duplicate") duplicate++; else stored++;
      console.log("Instagram webhook: %s [%s]", igWebhook.logLineFor(ev), outcome);
    }
  } catch (err) {
    /* Answering 200 on a failed write would lose the delivery for
       good. A 503 asks Meta to send it again, which is recoverable. */
    console.error("Instagram webhook: could not store delivery:", err.message);
    return res.status(503).json({ error: "Could not store the event." });
  }

  /* A validly signed delivery whose shape we do not parse used to answer
     200 and leave nothing behind — which is exactly what Meta's Test
     button sends, and why "Test successful" sat next to a count of zero
     with no way to tell the two apart. It is signed, so it genuinely
     came from Meta: keep the whole thing, and keep it visibly separate
     from the events we understand. */
  let unrecognised = 0;
  if (!parsed.events.length) {
    console.log("Instagram webhook: signed delivery in a shape we do not parse (object=%s) — stored for inspection.",
      parsed.object || "?");
    try {
      const outcome = await storeInstagramEvent({
        _id: "unk:" + crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32),
        kind: "unrecognised",
        object: parsed.object || "",
        topLevelKeys: Object.keys(payload || {}),
        bytes: raw.length,
        receivedAt: new Date(),
        processedAt: null,
        raw: payload
      });
      if (outcome === "duplicate") duplicate++; else unrecognised++;
    } catch (err) {
      console.error("Instagram webhook: could not store an unrecognised delivery:", err.message);
      return res.status(503).json({ error: "Could not store the event." });
    }
  }
  res.status(200).json({ ok: true, received: parsed.events.length, stored, unrecognised, duplicate });

  /* Phase 2 hangs off here — matching a link to a participant, and
     the reply. Deliberately after the response, and deliberately
     empty for now. */
  setImmediate(() => {});
});

/* A quiet way to see whether the plumbing is configured, without
   revealing any of it. Says whether each secret is present, never
   what it is. */
app.get("/api/webhooks/instagram/status", async (req, res) => {
  /* It reports which secret would verify a delivery and how much
     traffic arrives, which is a map of the integration's soft spots.
     Either credential opens it: a staff session for someone with the
     dashboard open, or the diagnostic key for a curl from a terminal. */
  const session = await loadSession(req);
  const keyed = DIAGNOSTIC_KEY &&
    igWebhook.tokensMatch(req.get("x-diagnostic-key") || req.query.key || "", DIAGNOSTIC_KEY);
  if (!keyed && !(session && auth.isStaff(session.email, STAFF_EMAILS))) {
    return res.status(401).json({ error: "Sign in, or pass the diagnostic key.", auth: "required" });
  }

  /* Four states used to look like one number. A delivery that was
     refused, one that arrived in a shape we do not parse, and one that
     never arrived at all all showed as zero — so "Test successful" next
     to a zero was unreadable. They are counted apart now. */
  const emptyTally = { received: 0, messages: 0, changes: 0, unrecognised: 0, rejected: 0 };
  const tally = Object.assign({}, emptyTally);
  /* Refusals, broken down by the two things that can be established
     about them: which secret would have verified the delivery, and
     whether it was addressed to the Instagram account we configured. */
  const candidates = { basic: 0, instagram: 0, none: 0, notChecked: 0 };
  const accounts = { match: 0, different: 0, absent: 0, unconfigured: 0, unreadable: 0, notChecked: 0 };
  let lastDeliveryAt = null;
  let counted = true;

  /* refusals recorded before the diagnostic existed carry neither field */
  const bump = (bucket, value) => {
    const key = Object.prototype.hasOwnProperty.call(bucket, value) ? value : "notChecked";
    bucket[key] += 1;
  };

  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const col = await instagramEventsCollection();
    if (col) {
      const rows = await col.aggregate([
        { $match: { receivedAt: { $gte: since } } },
        { $group: { _id: "$kind", n: { $sum: 1 }, newest: { $max: "$receivedAt" } } }
      ]).toArray();
      rows.forEach((r) => {
        const key = r._id === "message" ? "messages"
          : r._id === "change" ? "changes"
          : r._id === "unrecognised" ? "unrecognised"
          : r._id === "rejected" ? "rejected" : null;
        if (key) tally[key] += r.n;
        tally.received += r.n;
        if (r.newest && (!lastDeliveryAt || r.newest > lastDeliveryAt)) lastDeliveryAt = r.newest;
      });
      const refusals = await col.aggregate([
        { $match: { kind: "rejected", receivedAt: { $gte: since } } },
        { $group: { _id: { candidate: "$candidateMatch", account: "$accountMatch" }, n: { $sum: 1 } } }
      ]).toArray();
      refusals.forEach((r) => {
        for (let i = 0; i < r.n; i++) {
          bump(candidates, String((r._id && r._id.candidate) || ""));
          bump(accounts, String((r._id && r._id.account) || ""));
        }
      });
    } else {
      [...igMemoryEvents.values()].forEach((d) => {
        if (!d.receivedAt || d.receivedAt < since) return;
        const key = d.kind === "message" ? "messages"
          : d.kind === "change" ? "changes"
          : d.kind === "unrecognised" ? "unrecognised"
          : d.kind === "rejected" ? "rejected" : null;
        if (key) tally[key] += 1;
        tally.received += 1;
        if (d.kind === "rejected") {
          bump(candidates, String(d.candidateMatch || ""));
          bump(accounts, String(d.accountMatch || ""));
        }
        if (!lastDeliveryAt || d.receivedAt > lastDeliveryAt) lastDeliveryAt = d.receivedAt;
      });
    }
  } catch (e) {
    counted = false;
  }

  const stored = tally.messages + tally.changes;

  /* The one sentence worth reading. Refusals are the interesting case
     now that there is something to say about them: the diagnostic turns
     "the signature did not match" into which secret would have. */
  const refusalReading = () => {
    if (candidates.basic)
      return "Deliveries are arriving and being refused, and the Basic app secret verifies them — " +
        "META_APP_SECRET is holding the other one. Set it to the Basic app secret.";
    if (candidates.instagram)
      return "Deliveries are arriving and being refused, and the Instagram app secret verifies them — " +
        "META_APP_SECRET is holding the other one. Set it to the Instagram app secret.";
    if (candidates.none)
      return META_APP_BASIC_SECRET && META_INSTAGRAM_APP_SECRET
        ? "Deliveries are arriving and being refused, and neither the Basic nor the Instagram app secret " +
          "verifies them — whatever signed these is a third secret. Either the secret was regenerated after " +
          "it was copied, or the subscription belongs to a different Meta app."
        : "Deliveries are arriving and being refused, and the one candidate secret configured does not " +
          "verify them either. Set both META_APP_BASIC_SECRET and META_INSTAGRAM_APP_SECRET to test both.";
    return "Deliveries are arriving and being refused — META_APP_SECRET does not match the app secret in " +
      "Meta. Set META_APP_BASIC_SECRET and META_INSTAGRAM_APP_SECRET to find out which one it should be.";
  };

  res.json({
    ok: true,
    verifyToken: META_WEBHOOK_VERIFY_TOKEN ? "set" : "missing",
    appSecret: META_APP_SECRET ? "set" : "missing",
    instagramAccessToken: INSTAGRAM_ACCESS_TOKEN ? "set" : "missing",
    instagramAccountId: INSTAGRAM_ACCOUNT_ID ? "set" : "missing",
    storage: MONGODB_URI ? "database" : "memory (development only)",
    /* kept so anything already reading this field still works — it has
       always meant "events we recognised and stored" */
    deliveriesLast24h: counted ? stored : null,
    last24h: counted ? {
      received: tally.received,
      stored,
      messages: tally.messages,
      changes: tally.changes,
      unrecognised: tally.unrecognised,
      rejected: tally.rejected
    } : null,
    lastDeliveryAt: lastDeliveryAt || null,

    /* ---- the refusal diagnostic ----------------------------------- */
    /* Which secret WOULD have verified each refused delivery. Names
       only — no digests, and nothing that could be worked back into a
       secret. These two secrets are diagnostic: neither of them can
       cause a delivery to be accepted. */
    candidateSecrets: {
      basic: META_APP_BASIC_SECRET ? "set" : "missing",
      instagram: META_INSTAGRAM_APP_SECRET ? "set" : "missing"
    },
    signatureCandidates: counted ? candidates : null,
    rejectedAccountCheck: counted ? accounts : null,
    appIdNote: "A Meta webhook delivery carries no app id, so the signing app cannot be read off the " +
      "request. It can only be inferred from which secret verifies the signature, which is what " +
      "signatureCandidates reports. rejectedAccountCheck answers the narrower question the envelope " +
      "does allow: whether entry[].id is the Instagram account in INSTAGRAM_ACCOUNT_ID.",

    reading: counted
      ? (tally.received === 0
          ? "Nothing has reached this endpoint in 24h — Meta is not sending, or not to this URL."
          : tally.rejected && !stored && !tally.unrecognised
            ? refusalReading()
            : tally.unrecognised && !stored
              ? "Signed deliveries are arriving in a shape we do not parse yet — stored for inspection."
              : "Deliveries are arriving and being stored.")
      : "Could not read the delivery log."
  });
});

/* ==================================================================
   COLLAB DIAGNOSTIC

   Answers one question — does Meta hand us insights for a Reel we were
   invited to collaborate on? — using the token already in Render, so
   it never has to be copied anywhere.

   Read-only in every direction: every Meta call is a GET, and the only
   thing read from the database is the list of post URLs we already
   track, so the report can say how many of them are reachable. Nothing
   is written.

   Registered above the "*" catch-all, or a GET here would return
   index.html with a 200.
   ================================================================== */

/* One at a time, with a cooldown. The route is on the public internet
   and each run spends ~20 calls of a shared hourly Meta budget, so
   hammering it would cost real quota. */
let probeRunning = false;
let probeLastRunAt = 0;
/* A minute between runs in production. The harness turns it down so a
   suite can run twice; it is a rate-limit courtesy, not a security
   control, so an override is safe to expose. */
const PROBE_COOLDOWN_MS = Number(readEnv("PROBE_COOLDOWN_MS")) || 60 * 1000;

app.get("/api/diagnostics/instagram-collab", async (req, res) => {
  /* No key configured means the diagnostic is off. Failing closed
     matters more than usual here: nothing else on this API is
     authenticated, so an ungated route would let anyone read our media
     and drain the rate limit. */
  if (!DIAGNOSTIC_KEY) {
    return res.status(404).json({ error: "Not found." });
  }
  const given = req.get("x-diagnostic-key") || req.query.key || "";
  if (!igWebhook.tokensMatch(given, DIAGNOSTIC_KEY)) {
    console.error("Collab diagnostic: refused, bad or missing key.");
    return res.status(403).json({ error: "Forbidden." });
  }
  if (!INSTAGRAM_ACCESS_TOKEN) {
    return res.status(503).json({ error: "INSTAGRAM_ACCESS_TOKEN is not set on this service." });
  }
  if (probeRunning) {
    return res.status(429).json({ error: "A probe is already running. Try again in a moment." });
  }
  const since = Date.now() - probeLastRunAt;
  if (probeLastRunAt && since < PROBE_COOLDOWN_MS) {
    return res.status(429).json({
      error: "Cooling down so we do not spend the Meta rate limit.",
      retryInSeconds: Math.ceil((PROBE_COOLDOWN_MS - since) / 1000)
    });
  }

  probeRunning = true;
  probeLastRunAt = Date.now();
  try {
    /* the URLs we already track, read straight out of the workspace —
       a read, and the only database access this route makes */
    let knownUrls = [];
    try {
      const doc = await loadWorkspaceDoc();
      knownUrls = (((doc && doc.db) || {}).socialContent || [])
        .filter((c) => c && /^https?:\/\//.test(String(c.url || "")))
        .map((c) => ({ url: c.url, handle: c.username || null }));
    } catch (e) {
      console.error("Collab diagnostic: could not read tracked URLs:", e.message);
    }

    const report = await igCollabProbe.runProbe({
      token: INSTAGRAM_ACCESS_TOKEN,
      base: IG_PROBE_BASE || undefined,
      knownUrls,
      maxPages: Math.min(Number(req.query.pages) || 4, 10),
      allInsights: req.query.all === "1",
      mediaId: req.query.media || null,
      deadlineMs: 45000
    });

    /* the summary line is the only thing that reaches stdout — no
       token, no captions, no permalinks */
    console.log("Collab diagnostic: %s · %d media · %d owned by others · %d calls",
      report.verdict || report.fatal || "no verdict", report.mediaReturned || 0,
      (report.ownership && report.ownership.ownedByOthers) || 0, report.calls || 0);

    res.json(report);
  } catch (err) {
    console.error("Collab diagnostic failed:", err.message);
    res.status(500).json({ error: "The probe did not complete." });
  } finally {
    probeRunning = false;
  }
});

/* ---------------------------- booking -------------------------------

   Mounted last among the API routes and before the catch-all, and handed
   what it needs rather than reaching for it. The handle it returns is
   what POST /api/workspace reads live bookings through. */
bookingApi = bookingRoutes.mountBookingRoutes(app, {
  getMongoClient, MONGODB_DB, MONGODB_URI, loadWorkspaceDoc, requireStaff,
  isBrandAccepted: async (campaignId, participantId) => {
    const doc = await loadWorkspaceDocRead();
    const db = doc && doc.db;
    if (!db || !Array.isArray(db.participants)) return false;
    const campaigns = Array.isArray(db.campaigns) ? db.campaigns : [];
    const campaign = campaigns.find((row) => [row.id, row.slug, row.campaignId, row.notionCampaignId, row.excelCampaignId]
      .some((value) => String(value || '').trim() === String(campaignId || '').trim()));
    const ids = new Set([campaignId, campaign && campaign.id, campaign && campaign.slug, campaign && campaign.campaignId,
      campaign && campaign.notionCampaignId, campaign && campaign.excelCampaignId].map((value) => String(value || '').trim()).filter(Boolean));
    const nameKey = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const names = new Set([campaign && campaign.name, campaign && campaign.campaignName, campaign && campaign.notionName,
      campaign && campaign.title].map(nameKey).filter(Boolean));
    const belongsToCampaign = (row) => {
      const rowId = String(row.campaignId || row.campaign_id || '').trim();
      if (ids.has(rowId) || names.has(nameKey(rowId))) return true;
      if (names.has(nameKey(row.campaignName || row.campaign || row.notionCampaignName || row.campaignTitle))) return true;
      return !!(row.campaignSlug && campaign && nameKey(row.campaignSlug) === nameKey(campaign.slug));
    };
    const p = db.participants.find((row) => row.id === participantId && belongsToCampaign(row));
    const handle = String(p && (p.instagram || p.handle || p.username || p.instagramHandle) || '').replace(/^@/, '').trim().toLowerCase();
    const cr = p && (db.creators || []).find((row) => row.id === p.creatorId ||
      (handle && String(row.handle || '').replace(/^@/, '').trim().toLowerCase() === handle));
    if (!p || !cr) return false;
    const imported = String(p.importedStatus || '').trim().toLowerCase();
    const vivelyOnly = p.adminDecision === 'vively-accepted' || /\bvively\s*(confirmed|accepted)\b/.test(imported);
    const localBrandAccepted = p.adminDecision === 'brand-accepted' || p.stage === 'brand-accepted' ||
      ['accepted', 'brand accepted', 'confirmed', 'uploaded', 'updated', 'posted', 'live'].includes(imported) ||
      (p.stage === 'confirmed' && !vivelyOnly);
    if (localBrandAccepted) return true;
    return !!(campaignSelect && await campaignSelect.isAcceptedHandle(campaignId, cr.handle));
  }
});

/* Setup → Sheet metrics: the two read-only Google Sheet reads the browser
   cannot make itself. See server/sheet-proxy.js. */
sheetProxy.mountSheetProxy(app, { requireStaff });

/* Website section (read-only): the browser calls /api/website/*, this server
   calls the website with its own key. See server/website-api.js. */
websiteRelay = websiteApi.mountWebsiteApi(app, { requireStaff,
  /* Website → Brand forms: the same service account, asked for a read-only token.
     See server/brand-forms.js (BRAND_FORM_SHEET). */
  brandForms: {
    getToken: (scope) => googleAccessToken(scope),
    accountEmail: () => { const k = googleCredentials(); return k ? k.client_email : ""; },
    getCollection: async () => { const c = await getMongoClient(); return c ? c.db(MONGODB_DB).collection("brand_form_used") : null; }
  },
  brandPicks: (wid) => campaignSelect.picks(wid),
  /* an approve or reject made here reaches the brand's list at once */
  onDecision: (applicationId, status) => campaignSelect.onDecision(applicationId, status),
  /* the creator's own visit time, put in the approval email (research/pm-next/236) */
  visitFor: (applicationId) => campaignSelect.visitFor(applicationId),
  /* the creator's personal booking invite (/book/i/<token>), put in the approval email (research/pm-next/284). Empty when the
     brand has not accepted the creator, the campaign has no schedule, or the creator is not on the roster. */
  bookTokenFor: async (applicationId) => {
    if (!bookingApi || !bookingApi.inviteFor) return "";
    const target = await campaignSelect.inviteTarget(applicationId);
    if (!target) return "";
    const doc = await loadWorkspaceDocRead();
    return approvalInvite.resolveBookToken({ target, db: doc && doc.db, inviteFor: bookingApi.inviteFor });
  },
  /* an answered change request, sent to the creator's application by an approver's click */
  syncFor: (applicationId) => campaignSelect.syncFor(applicationId),
  onVisitSynced: (applicationId, changeId, actor) => campaignSelect.markSynced(applicationId, changeId, actor),
  /* Age decade only: when staff open a creator, store "Under 20" / "20s" ... and the Seoul day on the matching workspace creator.
     The date of birth is read here and dropped; it is never stored or logged. See server/creator-age.js. */
  onCreatorRead: async (person) => {
    const doc = await loadWorkspaceDoc();
    if (!doc || !doc.db) return;
    const r = creatorAgeLib.syncCreatorAge(doc.db, person, Date.now(), clientViewsLib.igHandle);
    if (!r.changed) return;
    await saveWorkspaceDoc({ db: doc.db, settings: doc.settings || {}, revision: Number(doc.revision || 0) });
  } });

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`VIVELY app listening on port ${PORT}`);
  warmUp();
});

/* Warm-up, started only AFTER the port is open (research/pm-next/395). The database connection and the index checks used to start on the
   first request, so the first visitor after a restart paid for them. Now they start as soon as the server listens, and a request that
   arrives meanwhile simply waits on the same in-flight connection (getMongoClient hands every caller one shared promise): it gets the
   normal, correct answer, a little later, never a partial or different one. Nothing here writes data, nothing here is needed for the server
   to answer, and every failure is swallowed: the next real request tries again. */
function warmUp() {
  if (!MONGODB_URI) return;
  Promise.resolve()
    .then(() => getMongoClient())
    .then(() => Promise.all([clientViews && clientViews.collections(), workspaceCache.get()]))
    .catch((err) => { console.error("Warm-up step did not finish:", err && err.message ? String(err.message).slice(0, 120) : "error"); });
}
