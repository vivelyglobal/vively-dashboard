import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/* Security review 292, M1: a creator or applicant name that starts with = + - @ (or a tab or CR) must not open as a spreadsheet
   formula in any CSV export. The page's own functions are cut out of each file and run. Fake names only. */
const rd = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const PAGE = rd('index.html'), TEAM = rd('campaign-team.js'), CLIENT = rd('client.html'), REPORT = rd('campaign-report.js');
const cut = (src, head) => { const a = src.indexOf(head); assert.ok(a > -1, head); return src.slice(a, src.indexOf('\n}\n', a) + 3); };

const run = (code, ctx = {}) => { const c = vm.createContext(ctx); vm.runInContext(code, c); return c; };
const pageCsv = run(cut(PAGE, 'function csvCellSafe(') + cut(PAGE, 'function csvEscape(') + cut(PAGE, 'function toCsv('));
const team = run(TEAM.match(/function csvFormulaSafe\(v\) \{[\s\S]*?\n    \}\n/)[0]);
const client = run(cut(CLIENT, 'function csvFormulaSafe('));
const rb = run(PAGE.match(/const rbLine = .*;\n/)[0] + cut(PAGE, 'function rbCsvText('));
/* campaign-report.js: the replace() inside the csv line, run as written */
const reportRe = REPORT.match(/\.replace\((\/\^\(\[\\s[^\n]*?\/),"'\$1"\)/);
const reportCell = (x) => '"' + String(x ?? '').replace(eval(reportRe[1]), "'$1").replace(/"/g, '""') + '"';

const HOSTILE = ['=1+1', '=HYPERLINK("http://x.test","a")', '+1+1', '-2+3', '@SUM(1)', '\t=1+1', '\r=1+1', ' =1+1', '\u202e=1+1', '\ufeff=1+1', '+cmd', '\tplain'];
const quoteFree = (s) => s.replace(/^"|"$/g, '').replace(/""/g, '"');

test('page csvEscape (every toCsv export: creators roster, messages, booking links, payouts, campaigns, content): a hostile cell gets an apostrophe', () => {
  for (const h of HOSTILE) {
    const out = pageCsv.csvEscape(h);
    assert.equal(quoteFree(out).startsWith("'"), true, JSON.stringify(h) + ' -> ' + out);
  }
  /* the row as a whole */
  const csv = pageCsv.toCsv(['handle', 'name', 'followers'], [['@fake_one', '=1+1', 1200], ['@fake_two', 'Plain Name', -5], ['@fake_three', '@SUM(1)', 0]]);
  assert.equal(csv, "handle,name,followers\n@fake_one,'=1+1,1200\n@fake_two,Plain Name,-5\n@fake_three,'@SUM(1),0");
});

test('page csvEscape leaves safe cells alone: plain handles (so the creator CSV import reads them back), numbers, percents, ordinary text, empty', () => {
  for (const s of ['@fake_one', '@a.b_c', '-5', '+3.2', '12', '-4.5%', 'Plain Name', 'a=b', 'Ana-Marie', '', '한국 이름', '2026-12-01']) assert.equal(pageCsv.csvEscape(s), s, s);
  assert.equal(pageCsv.csvEscape(null), ''); assert.equal(pageCsv.csvEscape(undefined), '');
  assert.equal(pageCsv.csvEscape(0), '0'); assert.equal(pageCsv.csvEscape(-3), '-3');
  assert.equal(pageCsv.csvEscape('a,b'), '"a,b"'); assert.equal(pageCsv.csvEscape('say "hi"'), '"say ""hi"""');
  /* a handle that is not plain (could hold a formula) is neutralised */
  assert.equal(pageCsv.csvEscape('@SUM(1)'), "'@SUM(1)");
  assert.equal(pageCsv.csvEscape('=a,b'), '"\'=a,b"', 'quoted after the apostrophe');
});

test('the creator export written by the page reads back through the creator CSV import columns: the handle column is unchanged', () => {
  const row = pageCsv.toCsv(['handle', 'name'], [['@fake_one', '=cmd']]).split('\n')[1].split(',');
  assert.equal(row[0], '@fake_one');
});

test('applicants export (campaign-team.js, "applicants.csv"): the helper is applied to every cell before quoting', () => {
  assert.match(TEAM, /return '"' \+ csvFormulaSafe\(c\)\.replace\(\/"\/g, '""'\) \+ '"';/);
  for (const h of HOSTILE) assert.equal(team.csvFormulaSafe(h).startsWith("'"), true, JSON.stringify(h));
  for (const s of ['@fake_one', '-5', 'Plain Name', '']) assert.equal(team.csvFormulaSafe(s), s);
});

test('creators export on the team/client page (client.html, "creators-DATE.csv"): same rule', () => {
  assert.match(CLIENT, /l\.map\(\(c\) => '"' \+ csvFormulaSafe\(c\)\.replace\(\/"\/g, '""'\) \+ '"'\)/);
  for (const h of HOSTILE) assert.equal(client.csvFormulaSafe(h).startsWith("'"), true, JSON.stringify(h));
  for (const s of ['@fake_one', '-5', '+3.2%', 'Plain Name', '']) assert.equal(client.csvFormulaSafe(s), s);
});

test('report builder export (index.html rbCsvText): leading = + - @ and now tab/CR are neutralised', () => {
  for (const h of ['=1+1', '+1', '-1', '@x(1)']) assert.equal(rb.rbCsvText(h)[0], "'", h);
  assert.equal(rb.rbCsvText('\t=1+1'), "'=1+1");
  assert.equal(rb.rbCsvText('\r\n+cmd'), "'+cmd");
});

test('campaign report export (campaign-report.js "campaign.csv"): leading spaces, bidi marks, tab and CR are covered too', () => {
  assert.ok(reportRe, 'the neutralising replace() is in the file');
  for (const h of HOSTILE) assert.equal(reportCell(h).startsWith('"\''), true, JSON.stringify(h));
  assert.equal(reportCell('Plain Name'), '"Plain Name"');
});

test('every place that builds a CSV in the page and the side pages goes through one of these helpers', () => {
  assert.equal((PAGE.match(/function csvEscape\(/g) || []).length, 1);
  assert.ok(!/csvEscape\(v\) \{\s*const s = String\(v == null/.test(PAGE), 'csvEscape no longer builds its own string without the guard');
  /* the booking-links and payouts exports use toCsv(...) */
  assert.ok((PAGE.match(/downloadFile\([^\n]*toCsv\(/g) || []).length >= 6);
});
