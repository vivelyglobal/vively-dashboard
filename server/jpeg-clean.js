/* JPEG check and metadata strip, with no image library (research/pm-next/337 section 3).

   cleanJpeg(buf) answers { ok: true, bytes, w, h } or { ok: false, reason }.
   - The type is decided by the first bytes (FF D8 FF) only. A file name or a claimed content type is never looked at.
   - A strict marker walker reads the structure. It keeps only what a decoder needs (quantisation tables, Huffman tables, restart
     interval, the one frame header, the scan headers and the scan data) and drops every APPn segment (EXIF with GPS, ICC, XMP, JFIF,
     Adobe) and every comment. Nothing is re-encoded and no pixel is ever decoded on the server, so a decompression bomb cannot reach it;
     the pixel cap protects the brand's browser.
   - Anything odd refuses the WHOLE file, it is never repaired: truncation, a bad length, a second frame header, no scan, fill bytes,
     a reserved marker, bytes after the end marker (this is what refuses a JPEG with HTML glued on), arithmetic or lossless coding,
     samples that are not 8 bit, a component count other than 1 or 3.
   - Size: 32 to 1080 px on each side and at most one megapixel; at most 150 KB in.
   Residual risk (said plainly): this is strip-and-validate, not re-encode. A crafted file that exploits a bug in a browser's JPEG
   decoder would still reach the browser. The only source is Meta's own image servers (which re-encode what people upload). */
"use strict";

const MAX_BYTES = 150 * 1024;
const MIN_SIDE = 32, MAX_SIDE = 1080, MAX_PIXELS = 1000000;
const fail = (reason) => ({ ok: false, reason });

function cleanJpeg(input, opts) {
  const cap = opts && Number.isInteger(opts.maxBytes) ? opts.maxBytes : MAX_BYTES;
  if (!Buffer.isBuffer(input)) return fail("not-jpeg");
  const buf = input, len = buf.length;
  if (len < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return fail("not-jpeg");
  if (len > cap) return fail("too-big");

  const parts = [Buffer.from([0xff, 0xd8])];
  let pos = 2, frame = null, scans = 0, tables = 0;
  for (;;) {
    if (pos + 2 > len) return fail("truncated");
    if (buf[pos] !== 0xff) return fail("malformed");
    const m = buf[pos + 1];
    if (m === 0xff || m === 0x00) return fail("malformed");                       /* fill bytes and stuffed zeros outside a scan */
    if (m === 0xd9) {                                                              /* end of image */
      if (!frame || scans === 0 || tables === 0) return fail("malformed");
      if (pos + 2 !== len) return fail("trailing");                                /* anything after the end is refused, never trimmed */
      parts.push(Buffer.from([0xff, 0xd9]));
      break;
    }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) return fail("malformed");   /* second start, a restart or TEM outside a scan */
    if (pos + 4 > len) return fail("truncated");
    const segLen = buf.readUInt16BE(pos + 2);
    if (segLen < 2) return fail("malformed");
    const end = pos + 2 + segLen;
    if (end > len) return fail("truncated");
    const keep = () => parts.push(buf.subarray(pos, end));

    if (m === 0xdb) { if (segLen < 3) return fail("malformed"); tables++; keep(); }                  /* quantisation tables */
    else if (m === 0xc4) { if (segLen < 3) return fail("malformed"); keep(); }                       /* Huffman tables */
    else if (m === 0xdd) { if (segLen !== 4) return fail("malformed"); keep(); }                     /* restart interval */
    else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {                                               /* baseline, extended, progressive (Huffman) */
      if (frame || scans > 0) return fail("malformed");
      if (segLen < 11) return fail("malformed");
      const precision = buf[pos + 4], h = buf.readUInt16BE(pos + 5), w = buf.readUInt16BE(pos + 7), n = buf[pos + 9];
      if (precision !== 8) return fail("unsupported");
      if (n !== 1 && n !== 3) return fail("unsupported");
      if (segLen !== 8 + 3 * n) return fail("malformed");
      if (w < MIN_SIDE || h < MIN_SIDE || w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) return fail("dimensions");
      frame = { w, h }; keep();
    }
    else if (m === 0xda) {                                                                           /* start of scan: header, then entropy-coded data */
      if (!frame) return fail("malformed");
      if (segLen < 6) return fail("malformed");
      const n = buf[pos + 4];
      if (n < 1 || n > 3 || segLen !== 6 + 2 * n) return fail("malformed");
      let i = end;
      for (;;) {
        if (i >= len) return fail("truncated");
        if (buf[i] !== 0xff) { i++; continue; }
        if (i + 1 >= len) return fail("truncated");
        const nx = buf[i + 1];
        if (nx === 0x00 || (nx >= 0xd0 && nx <= 0xd7)) { i += 2; continue; }                      /* stuffed byte, restart marker */
        if (nx === 0xff) return fail("malformed");                                                 /* fill bytes inside a scan: refused */
        break;                                                                                      /* a real marker ends the scan */
      }
      scans++;
      parts.push(buf.subarray(pos, i));                                                             /* scan header and scan data, byte for byte */
      pos = i; continue;
    }
    else if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) { /* APPn and comments: dropped */ }
    else return fail("unsupported");                                                                 /* lossless, arithmetic, hierarchical, DNL, reserved, anything else */
    pos = end;
  }
  return { ok: true, bytes: Buffer.concat(parts), w: frame.w, h: frame.h };
}

module.exports = { cleanJpeg, MAX_BYTES, MIN_SIDE, MAX_SIDE, MAX_PIXELS };
