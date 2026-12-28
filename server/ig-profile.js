/* Instagram public profile picture address (research/pm-next/359). Used only inside the staff-side picture sync, never on a brand request.

   fetchProfileOgImage(handle, opts) -> { ok: true, url } or { ok: false, reason, backoff }
     reason is a fixed word (never an address, never the page): "rate-limit" (HTTP 429), "blocked" (HTTP 403), "login-wall" (redirect to the
     login page), "no-image" (page answered 200 but has no og:image), "redirect", "not-found", "status", "timeout", "network", "bad-image-host",
     "bad-handle". backoff is true for the first four: Instagram is refusing us. The caller (creator-pics.js) decides what a refusal costs.

   What it does: GET https://www.instagram.com/<handle>/ and reads the og:image meta tag from the HTML. Nothing else of the page is kept.
   Rules: fixed host and https only (the address is built here from the handle, never taken from any cell); the handle must be letters,
   digits, dot or underscore, 1 to 30 characters (anything else is refused before any network call); redirect handled by us and NEVER
   followed; 7 s for the whole request including the body; the body is streamed and cut at 512 KB; an honest bot user agent (a browser agent gets a page without og:image); no cookies, no
   login, no referer, no third-party service. The og:image value is HTML-entity decoded (&amp; and friends) and must then be an https
   address on the picture host list of pic-fetch.js; it is returned as TEXT and goes through the unchanged picture pipeline
   (fetchPicture: host list, https, private-address wall, JPEG magic bytes, size cap, EXIF strip, random key, membership check on serve). */
"use strict";

const { checkPicUrl } = require("./pic-fetch.js");

const HOST = "www.instagram.com";
const HANDLE_RE = /^(?=.*[a-z0-9])[a-z0-9._]{1,30}$/i;   /* at least one letter or digit, so "." and ".." never reach the URL */
const LIMITS = { MAX_BODY: 512 * 1024, TIMEOUT_MS: 7000 };
const USER_AGENT = "VivelyDashboard/1.0 (profile picture check; honest bot, no login)";

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
/* decode the few entities an attribute value can hold; a numeric entity outside 1..0x10FFFF or a control character is left out */
function decodeEntities(s) {
  return String(s).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,5}));/gi, (m, dec, hex, name) => {
    if (name) return Object.prototype.hasOwnProperty.call(NAMED, name.toLowerCase()) ? NAMED[name.toLowerCase()] : m;
    const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    if (!Number.isInteger(cp) || cp < 0x21 || cp > 0x10ffff || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) return "";
    return String.fromCodePoint(cp);
  });
}

/* the content of the first <meta property="og:image" content="..."> (either attribute order, either quote), decoded; "" if none */
function parseOgImage(html) {
  const text = String(html || "");
  const tags = text.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const attrs = {};
    const re = /([a-z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let m;
    while ((m = re.exec(tag))) { const k = m[1].toLowerCase(); if (!(k in attrs)) attrs[k] = m[2] != null ? m[2] : m[3]; }
    if (attrs.property && attrs.property.trim().toLowerCase() === "og:image" && typeof attrs.content === "string") return decodeEntities(attrs.content).trim();
  }
  return "";
}

const fail = (reason, backoff) => ({ ok: false, reason, backoff: !!backoff });

async function fetchProfileOgImage(handle, opts) {
  const o = opts || {};
  if (typeof handle !== "string" || !HANDLE_RE.test(handle)) return fail("bad-handle");
  const doFetch = o.fetchImpl || fetch;
  const maxBody = Number.isInteger(o.maxBody) ? o.maxBody : LIMITS.MAX_BODY;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : LIMITS.TIMEOUT_MS;
  const url = "https://" + HOST + "/" + handle + "/";
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  const aborted = () => new Promise((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  let reader = null;
  try {
    const res = await Promise.race([
      doFetch(url, { method: "GET", redirect: "manual", signal: ctl.signal, headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.8" } }),
      aborted()
    ]);
    const drop = () => { try { if (res && res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) { /* ignore */ } };
    if (!res) return fail("network");
    if (res.status === 429) { drop(); return fail("rate-limit", true); }
    if (res.status === 403) { drop(); return fail("blocked", true); }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      const loc = res.headers && res.headers.get ? String(res.headers.get("location") || "") : "";
      drop();
      return /\/accounts\/login/i.test(loc) ? fail("login-wall", true) : fail("redirect");     /* a redirect is never followed */
    }
    if (res.status === 404) { drop(); return fail("not-found"); }
    if (res.status !== 200) { drop(); return fail("status"); }
    if (!res.body || typeof res.body.getReader !== "function") return fail("network");
    reader = res.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const r = await Promise.race([reader.read(), aborted()]);
      if (r.done) break;
      const room = maxBody - total;
      if (r.value.length >= room) { chunks.push(Buffer.from(r.value.subarray(0, Math.max(0, room)))); total = maxBody; try { await reader.cancel(); } catch (e) { /* closed */ } break; }
      chunks.push(Buffer.from(r.value)); total += r.value.length;
    }
    const html = Buffer.concat(chunks).toString("utf8");
    const img = parseOgImage(html);
    if (!img) return fail("no-image", true);                                                /* no og:image: most likely the login page, or a changed page */
    const chk = checkPicUrl(img);
    if (!chk.ok) return fail("bad-image-host");                                             /* not https on the picture host list */
    return { ok: true, url: img };
  } catch (e) {
    if (reader) { try { reader.cancel().catch(() => {}); } catch (x) { /* ignore */ } }
    return fail(timedOut ? "timeout" : "network");                                          /* a fixed word: the error text could hold the address */
  } finally { clearTimeout(timer); }
}

module.exports = { fetchProfileOgImage, parseOgImage, decodeEntities, HANDLE_RE, HOST, LIMITS };
