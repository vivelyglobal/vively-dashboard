/* The repo is public: no real-looking Google Sheet link may be written into any file (research/pm-next/277 R6).
   Scans every tracked or not-yet-ignored text file for docs.google.com/spreadsheets/d/<id>. An id must be an obvious
   stand-in (the 1FAKE prefix, or a keyboard-run alphabet like the older tests use). Also: no .env file, tmp/ or data/
   folder is tracked. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from './helpers/client-page.mjs';

const ID_RE = /spreadsheets\/d\/(?:e\/)?([A-Za-z0-9_-]{25,})/g;
const FAKE = (id) => /^(?:1FAKE|2PACX-1vQabcdefghijklmnop)/.test(id) || /AbCdEfGhIjKl|abcdefghijklmnopqrstuvwxyz/.test(id);
const looksReal = (text) => [...String(text).matchAll(ID_RE)].map((m) => m[1]).filter((id) => !FAKE(id));

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const files = () => execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString('utf8').split('\0').filter(Boolean);

test('the scan itself: a real-looking id is caught, a stand-in is not', () => {
  /* the samples are built from pieces so this file does not trip its own scan */
  const at = (id, e) => 'https://docs.google.com/spreadsheets/' + 'd/' + (e ? 'e/' : '') + id + '/edit';
  const real = '1x7Qk9ZpLm3Rt8Vb2Nc5Wd4Yh6Jg0Fa1Se_Uo';
  assert.deepEqual(looksReal(at(real)), [real]);
  assert.equal(looksReal(at('2PACX-1vRealLookingPublishedIdentifier0123456789', true)).length, 1);
  assert.deepEqual(looksReal(at('1FAKEfakeFAKEfakeFAKEfakeFAKEfake0001')), []);
  assert.deepEqual(looksReal(at('${ID}')), []);
});

test('no real-looking Google Sheet id in any file of the repo', () => {
  const hits = [];
  for (const f of files()) {
    if (/^(node_modules|dist)\//.test(f) || /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip)$/i.test(f)) continue;
    const abs = path.join(root, f);
    let st; try { st = fs.statSync(abs); } catch (e) { continue; }
    if (!st.isFile() || st.size > 3 * 1024 * 1024) continue;
    const bad = looksReal(fs.readFileSync(abs, 'utf8'));
    if (bad.length) hits.push(f);      /* file names only: never print the matched text */
  }
  assert.deepEqual(hits, [], 'files with a real-looking sheet id');
});

test('no .env file, tmp/ or data/ folder is tracked', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString('utf8').split('\0').filter(Boolean);
  assert.deepEqual(tracked.filter((f) => /(^|\/)\.env/.test(f) && !/\.env\.(example|sample)$/.test(f)), []);
  assert.deepEqual(tracked.filter((f) => /^(tmp|data)\//.test(f)), []);
});
