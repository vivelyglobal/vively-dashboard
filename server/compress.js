"use strict";
/* Response compression with Node's own zlib: no package.

   Why: index.html is about 1.25 MB and GET /api/workspace about 0.9 MB of text. gzip makes them
   about 30 percent of that, brotli a little less. A hosting edge may already do this; the
   middleware leaves a response alone when it is already encoded, so it is harmless then.

   What it touches: GET responses only, text-like types only (html, css, js, json, svg, plain text),
   200 responses only, and only when the body is at least `threshold` bytes (or of unknown length).
   It never touches: POST and other writes (the answers that carry a brand link's secret token are
   POSTs), HEAD, 206 (ranges), 204/304, an answer with Content-Encoding already set, or one
   marked Cache-Control: no-transform. Content-Length is dropped (the compressed length is not known
   up front), Vary: Accept-Encoding is added, and a strong ETag is made weak, as the standards say.

   Brotli is preferred when the browser offers it, at a low quality (4) so a large answer does not
   cost much CPU; gzip is level 5. */

const zlib = require("zlib");

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|x-javascript|xml)|image\/svg\+xml)/i;

/* "br", "gzip" and "q=0" as the Accept-Encoding header means them */
function pick(header) {
  const offered = new Map();
  String(header || "").split(",").forEach((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) return;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    offered.set(name, q ? Number(q.slice(2)) : 1);
  });
  const ok = (n) => offered.has(n) && offered.get(n) > 0;
  const star = offered.has("*") && offered.get("*") > 0;
  if (ok("br") || (star && !offered.has("br"))) return "br";
  if (ok("gzip") || (star && !offered.has("gzip"))) return "gzip";
  return "";
}

function createCompression(opts) {
  const threshold = opts && Number.isFinite(opts.threshold) ? opts.threshold : 1024;

  return function compress(req, res, next) {
    if (req.method !== "GET") return next();
    const enc = pick(req.headers["accept-encoding"]);
    if (!enc) return next();
    res.vary("Accept-Encoding");

    const write = res.write, end = res.end, writeHead = res.writeHead;
    let decided = false, stream = null;

    function decide() {
      if (decided) return;
      decided = true;
      const type = res.getHeader("Content-Type");
      const len = Number(res.getHeader("Content-Length"));
      const cc = String(res.getHeader("Cache-Control") || "");
      if (res.statusCode !== 200 || res.getHeader("Content-Encoding") || /no-transform/i.test(cc) ||
          !COMPRESSIBLE.test(String(type || "")) || (res.getHeader("Content-Length") !== undefined && Number.isFinite(len) && len < threshold)) return;
      res.setHeader("Content-Encoding", enc);
      res.removeHeader("Content-Length");
      const tag = res.getHeader("ETag");
      if (typeof tag === "string" && !tag.startsWith("W/")) res.setHeader("ETag", "W/" + tag);
      stream = enc === "br"
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.createGzip({ level: 5 });
      stream.on("data", (chunk) => { if (write.call(res, chunk) === false) stream.pause(); });
      stream.on("end", () => end.call(res));
      stream.on("error", () => { stream = null; res.destroy(); });
      res.on("drain", () => { if (stream) stream.resume(); });
      res.on("close", () => { if (stream) stream.destroy(); });
    }

    res.writeHead = function (status, ...args) {
      /* headers given here are merged first, so decide() sees them (node merges them the same way) */
      const h = args.length && typeof args[args.length - 1] === "object" && args[args.length - 1] !== null ? args.pop() : null;
      if (typeof status === "number") res.statusCode = status;
      if (h) {
        if (Array.isArray(h)) for (let i = 0; i + 1 < h.length; i += 2) res.setHeader(h[i], h[i + 1]);
        else for (const k of Object.keys(h)) res.setHeader(k, h[k]);
      }
      decide();
      return writeHead.call(res, status, ...args);
    };
    res.write = function (chunk, encoding, cb) {
      decide();
      if (!stream) return write.call(res, chunk, encoding, cb);
      if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
      const ok = stream.write(chunk, encoding);
      if (cb) process.nextTick(cb);
      /* a writer that piped into res waits for res to say "drain": say it when the compressor has caught up */
      if (!ok) stream.once("drain", () => res.emit("drain"));
      return ok;
    };
    res.end = function (chunk, encoding, cb) {
      if (typeof chunk === "function") { cb = chunk; chunk = null; encoding = null; }
      else if (typeof encoding === "function") { cb = encoding; encoding = null; }
      /* a body given in one piece: its length is known, so a small one is left alone */
      if (!decided && chunk != null && res.getHeader("Content-Length") === undefined && !res.headersSent) {
        const n = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), encoding || "utf8");
        if (n < threshold) decided = true;
      }
      decide();
      if (!stream) return end.call(res, chunk, encoding, cb);
      if (cb) res.once("finish", cb);
      if (chunk != null) stream.write(chunk, encoding);
      stream.end();
      return res;
    };
    next();
  };
}

module.exports = { createCompression, pick, COMPRESSIBLE };
