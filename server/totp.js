/* ===================================================================
   Authenticator-app codes (RFC 6238 TOTP over RFC 4226 HOTP) and the
   small amount of crypto around them. Node built-ins only.

   Parameters are fixed on purpose: 30 second step, 6 digits, SHA-1.
   SHA-1 is not a weakness here (HMAC-SHA1 is still sound) and it is
   the one setting every authenticator app, including Google
   Authenticator, is guaranteed to honour.

   Nothing in this file reads the environment, the clock or a database
   by itself: the key and the time are passed in, so it can be tested
   with fixed vectors.
   =================================================================== */

const crypto = require("crypto");

const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW_STEPS = 1;          /* accept the previous, current and next step */
const SECRET_BYTES = 20;         /* 160 bits, the RFC 4226 recommendation */
const RECOVERY_COUNT = 10;

/* ---- base32 (RFC 4648, no padding; what authenticator apps expect) -- */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/* ---- HOTP / TOTP ----------------------------------------------------- */

function hotp(secret, counter, digits) {
  const d = digits || DIGITS;
  const msg = Buffer.alloc(8);
  /* the counter is at most ~2^37 for any real date; split into two
     32-bit halves rather than rely on BigInt support in old runtimes */
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const h = crypto.createHmac("sha1", secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % Math.pow(10, d)).padStart(d, "0");
}

function stepOf(nowMs) {
  return Math.floor(nowMs / 1000 / STEP_SECONDS);
}

function totpAt(secret, nowMs, digits) {
  return hotp(secret, stepOf(nowMs), digits);
}

function safeEqualStr(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/* Returns { ok, step }. lastStep is the newest step already accepted for
   this account: a code is only good if it belongs to a LATER step, so a
   code that was typed once (or watched over a shoulder) cannot be used
   again inside its window. All three candidate steps are always compared,
   with no early exit, so timing says nothing about which one matched. */
function verifyTotp(secret, code, nowMs, lastStep) {
  const c = String(code == null ? "" : code).replace(/\s+/g, "");
  if (!/^\d{6}$/.test(c)) return { ok: false, step: null, replay: false };
  const now = stepOf(nowMs);
  let matched = null;
  for (let s = now - WINDOW_STEPS; s <= now + WINDOW_STEPS; s++) {
    if (s < 0) continue;
    const eq = safeEqualStr(hotp(secret, s), c);
    if (eq && matched === null) matched = s;
  }
  if (matched === null) return { ok: false, step: null, replay: false };
  if (matched <= (lastStep || 0)) return { ok: false, step: matched, replay: true };
  return { ok: true, step: matched, replay: false };
}

function generateSecret() {
  return crypto.randomBytes(SECRET_BYTES);
}

/* The "otpauth" link is what the QR code of other sites encodes. We show
   it as a link and as a typed key, never to an outside service. */
function otpauthUri(o) {
  const issuer = o.issuer || "Vively";
  const label = encodeURIComponent(issuer) + ":" + encodeURIComponent(o.account);
  return "otpauth://totp/" + label +
    "?secret=" + base32Encode(o.secret) +
    "&issuer=" + encodeURIComponent(issuer) +
    "&algorithm=SHA1&digits=" + DIGITS + "&period=" + STEP_SECONDS;
}

function groupKey(b32) {
  return b32.replace(/(.{4})/g, "$1 ").trim();
}

/* ---- the key, and secrets at rest ------------------------------------ */

/* TOTP_ENC_KEY must decode to exactly 32 bytes (64 hex characters, or
   base64 of 32 bytes). Anything else is treated as "not set": the caller
   refuses to work rather than quietly use a weaker key. */
function loadKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, "hex");
  else {
    try { buf = Buffer.from(s, "base64"); } catch (e) { buf = null; }
  }
  if (!buf || buf.length !== 32) return null;
  return buf;
}

/* AES-256-GCM. The account (aad) is bound into the tag, so a ciphertext
   copied from one user's record to another's does not decrypt. */
function encryptSecret(key, plain, aad) {
  if (!key || key.length !== 32) throw new Error("two-factor key missing");
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(String(aad)));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function decryptSecret(key, blob, aad) {
  if (!key || key.length !== 32) throw new Error("two-factor key missing");
  const p = String(blob || "").split(":");
  if (p.length !== 4 || p[0] !== "v1") throw new Error("bad secret record");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(p[1], "base64"));
  d.setAAD(Buffer.from(String(aad)));
  d.setAuthTag(Buffer.from(p[2], "base64"));
  return Buffer.concat([d.update(Buffer.from(p[3], "base64")), d.final()]);
}

/* ---- recovery codes --------------------------------------------------- */

/* 10 characters from base32 = 50 bits each, shown as XXXXX-XXXXX. Only a
   keyed hash is stored, so a copy of the database alone cannot be used
   to guess them offline. */
function generateRecoveryCodes(n) {
  const out = [];
  for (let i = 0; i < (n || RECOVERY_COUNT); i++) {
    let s = "";
    for (let j = 0; j < 10; j++) s += B32[crypto.randomInt(32)];
    out.push(s.slice(0, 5) + "-" + s.slice(5));
  }
  return out;
}

function normalizeRecovery(s) {
  return String(s || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
}

function looksLikeRecovery(s) {
  return normalizeRecovery(s).length === 10 && !/^\d{6}$/.test(String(s).replace(/\s+/g, ""));
}

function hashRecovery(key, code) {
  if (!key || key.length !== 32) throw new Error("two-factor key missing");
  const sub = crypto.createHmac("sha256", key).update("vively-2fa-recovery-v1").digest();
  return crypto.createHmac("sha256", sub).update(normalizeRecovery(code)).digest("hex");
}

module.exports = {
  STEP_SECONDS, DIGITS, WINDOW_STEPS, SECRET_BYTES, RECOVERY_COUNT,
  base32Encode, base32Decode, hotp, stepOf, totpAt, verifyTotp,
  generateSecret, otpauthUri, groupKey,
  loadKey, encryptSecret, decryptSecret,
  generateRecoveryCodes, normalizeRecovery, looksLikeRecovery, hashRecovery
};
