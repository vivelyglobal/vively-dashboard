/* Read-only: counts how many creator records in an EXPORTED workspace JSON still carry a date-of-birth-like
   field, next to how many carry the age decade. It prints COUNTS ONLY (and the field names it counted), never a
   value, a name, a handle or an id.

   Usage:   node tools/count-dob-fields.mjs <path-to-exported-workspace.json>
   The file may be the saved workspace document ({ db: { creators: [...] } }) or the db itself ({ creators: [...] }).
   Nothing is written, sent or logged. Do not paste the file's contents anywhere. */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DOB_LIKE_KEYS = ['dateOfBirth', 'birthday', 'birthDate', 'dob', 'age'];

export function countDobFields(json) {
  const db = json && typeof json === 'object' ? (json.db && typeof json.db === 'object' ? json.db : json) : null;
  const list = db && Array.isArray(db.creators) ? db.creators : null;
  if (!list) return { ok: false, error: 'no creators list found' };
  const out = { ok: true, creators: 0, withDobLikeField: 0, withDecade: 0, withBoth: 0, withNeither: 0, byField: {} };
  DOB_LIKE_KEYS.forEach((k) => { out.byField[k] = 0; });
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    out.creators++;
    /* a field counts when it is present and not empty; its value is never read further */
    const has = (k) => Object.prototype.hasOwnProperty.call(c, k) && c[k] !== '' && c[k] !== null && c[k] !== undefined;
    const dob = DOB_LIKE_KEYS.filter(has);
    dob.forEach((k) => { out.byField[k]++; });
    const dec = has('ageDecade');
    if (dob.length) out.withDobLikeField++;
    if (dec) out.withDecade++;
    if (dob.length && dec) out.withBoth++;
    if (!dob.length && !dec) out.withNeither++;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) { console.error('Usage: node tools/count-dob-fields.mjs <path-to-exported-workspace.json>'); process.exit(2); }
  let json;
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error('Could not read that file as JSON.'); process.exit(1); }
  const r = countDobFields(json);
  if (!r.ok) { console.error(r.error); process.exit(1); }
  console.log('Creator records:                         ' + r.creators);
  console.log('With a date-of-birth-like field:         ' + r.withDobLikeField);
  Object.keys(r.byField).forEach((k) => console.log('  field ' + k + ': ' + r.byField[k]));
  console.log('With an age decade (ageDecade):          ' + r.withDecade);
  console.log('With both:                               ' + r.withBoth);
  console.log('With neither:                            ' + r.withNeither);
}
