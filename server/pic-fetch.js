/* The one outbound picture fetch (research/pm-next/337 section 2). It runs only inside the staff-side sync, never on a brand request.

   checkPicUrl(text)  the address rules, checked BEFORE any network call
   isPrivateIp(ip)    the second wall: private, loopback, link-local, CGNAT, multicast and mapped addresses
   fetchPicture(text, opts)  -> { ok: true, bytes } or { ok: false, reason }, reason from a fixed list, never the address

   Rules for an address: https only; no login part; port blank or 443; the host is a name, not an IP address; the host ends with
   ".cdninstagram.com" or ".fbcdn.net" as whole labels (so "evilcdninstagram.com" fails); at most 1200 characters; no blanks or control
   characters. Request: GET, redirect handled by us (any 3xx is a failure), 10 s for the whole thing including the body, no cookies,
   no login header, no referer, accept image/jpeg. The body is read as a stream and cut at 150 KB even when the header says less.
   The host is resolved first and refused if any answer is a private address (a cheap second wall; the host list is the main one; a
   DNS answer that changes between this check and the request would need control of Meta's DNS, which is accepted in 337).
   The signed query of these addresses carries tokens: this file never logs, throws or returns an address. */
"use strict";

const crypto = require("crypto");
const dns = require("dns");
const net = require("net");

const HOST_SUFFIXES = [".cdninstagram.com", ".fbcdn.net"];
const LIMITS = { MAX_URL: 1200, MAX_BYTES: 150 * 1024, TIMEOUT_MS: 10000 };

function checkPicUrl(text) {
  if (typeof text !== "string" || !text || text.length > LIMITS.MAX_URL) return { ok: false };
  if (/[\u0000-\u0020\u007f-\u009f\u2028\u2029\u200b-\u200f\ufeff]/.test(text)) return { ok: false };      /* blanks, control and invisible characters */
  let u;
  try { u = new URL(text); } catch (e) { return { ok: false }; }
  if (u.protocol !== "https:") return { ok: false };
  if (u.username || u.password) return { ok: false };
  if (u.port !== "" && u.port !== "443") return { ok: false };
  const host = u.hostname.toLowerCase();
  if (!host || net.isIP(host) || host.charAt(0) === "[" || /^[0-9.x]+$/i.test(host)) return { ok: false };  /* an IP address in any spelling */
  if (!HOST_SUFFIXES.some((s) => host.length > s.length && host.endsWith(s))) return { ok: false };
  const srcId = crypto.createHash("sha256").update(host + u.pathname).digest("hex");                       /* the signed query changes on every read, the path does not */
  return { ok: true, url: u, host, srcId };
}

function isPrivateIp(ip) {
  if (typeof ip !== "string") return true;
  let s = ip.trim().toLowerCase();
  if (s.indexOf("%") >= 0) s = s.slice(0, s.indexOf("%"));
  const kind = net.isIP(s);
  if (!kind) return true;                                                           /* not an address at all: refuse */
  if (kind === 4) return v4Private(s.split(".").map(Number));
  if (s === "::" || s === "::1") return true;
  const mapped = /^(?:0{0,4}:){0,5}(?:ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(s) || /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return v4Private(mapped[1].split(".").map(Number));
  const hexMapped = /^(?:0{0,4}:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (hexMapped) { const a = parseInt(hexMapped[1], 16), b = parseInt(hexMapped[2], 16); return v4Private([a >> 8, a & 255, b >> 8, b & 255]); }
  const first = parseInt(s.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true;                                    /* fc00::/7 unique local */
  if ((first & 0xffc0) === 0xfe80) return true;                                    /* fe80::/10 link-local */
  if ((first & 0xff00) === 0xff00) return true;                                    /* ff00::/8 multicast */
  if (/^(0{0,4}:){1,6}[0-9a-f]{0,4}$/.test(s) && first === 0) return true;          /* ::/96 style (compatible) addresses */
  return false;
}
function v4Private(o) {
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;                   /* this network, private, loopback, multicast and reserved */
  if (a === 100 && b >= 64 && b <= 127) return true;                                /* CGNAT */
  if (a === 169 && b === 254) return true;                                          /* link-local (cloud metadata lives here) */
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;                                 /* IETF protocol assignments */
  if (a === 198 && (b === 18 || b === 19)) return true;                            /* benchmarking */
  return false;
}

const defaultResolve = async (host) => (await dns.promises.lookup(host, { all: true })).map((x) => x.address);
const err = (reason) => ({ ok: false, reason });

async function fetchPicture(text, opts) {
  const o = opts || {};
  const chk = checkPicUrl(text);
  if (!chk.ok) return err("bad-url");
  const resolve = o.resolveHost || defaultResolve;
  let addrs;
  try { addrs = await resolve(chk.host); } catch (e) { return err("dns"); }
  if (!Array.isArray(addrs) || !addrs.length) return err("dns");
  if (addrs.some(isPrivateIp)) return err("private-address");

  const maxBytes = Number.isInteger(o.maxBytes) ? o.maxBytes : LIMITS.MAX_BYTES;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : LIMITS.TIMEOUT_MS;
  const doFetch = o.fetchImpl || fetch;
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  let reader = null;
  try {
    const res = await Promise.race([
      doFetch(chk.url.href, { method: "GET", redirect: "manual", signal: ctl.signal, headers: { accept: "image/jpeg" } }),
      new Promise((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))))
    ]);
    if (!res || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) { cancel(res); return err("redirect"); }
    if (res.status !== 200) { cancel(res); return err("status"); }
    const declared = Number(res.headers && res.headers.get && res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) { cancel(res); return err("too-big"); }
    if (!res.body || typeof res.body.getReader !== "function") return err("network");
    reader = res.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const r = await Promise.race([reader.read(), new Promise((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))))]);
      if (r.done) break;
      total += r.value.length;
      if (total > maxBytes) { try { await reader.cancel(); } catch (e) { /* already closed */ } return err("too-big"); }
      chunks.push(Buffer.from(r.value));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch (e) {
    if (reader) { try { reader.cancel().catch(() => {}); } catch (x) { /* ignore */ } }
    return err(timedOut ? "timeout" : "network");                                  /* a fixed word: the error text could hold the address */
  } finally { clearTimeout(timer); }
}
function cancel(res) { try { if (res && res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) { /* ignore */ } }

module.exports = { checkPicUrl, isPrivateIp, fetchPicture, HOST_SUFFIXES, LIMITS };
