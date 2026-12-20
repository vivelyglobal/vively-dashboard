/* website-section/editor.js: the pieces that can be checked without a browser.
   (The screens themselves were exercised in Chrome against a stand-in page;
   see the R2 build report.) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const editor = require('../website-section/editor.js');
const edit = require('../server/website-edit.js');
const { toForm, fromForm, NAMES, esc } = editor._t;

test('the editor offers exactly the fields the server relay accepts, and no others (no status, no isActive, no who-can-apply)', () => {
  /* campaignKind has no box of its own: the editor sets it from the experience type */
  assert.deepEqual([...NAMES, 'campaignKind'].sort(), Object.keys(edit.FIELDS).sort());
  for (const banned of ['status', 'isActive', 'approvedBy', 'applyRules', 'createdBy', 'hidden']) assert.ok(!NAMES.includes(banned), banned);
});
test('form text round-trips: lines for guidelines, "Label | Value" for audience, whole numbers or empty for spots', () => {
  assert.equal(toForm('guidelines', ['a', 'b']), 'a\nb');
  assert.deepEqual(fromForm('guidelines', ' a \n\n b '), ['a', 'b']);
  assert.equal(toForm('targetAudience', [{ label: 'Age', value: '20s' }]), 'Age | 20s');
  assert.deepEqual(fromForm('targetAudience', 'Age | 20s\nOnly label'), [{ label: 'Age', value: '20s' }, { label: 'Only label', value: '' }]);
  assert.equal(fromForm('spots', ''), null); assert.equal(fromForm('spots', '5'), 5);
  assert.equal(fromForm('spots', '5.5'), undefined); assert.equal(fromForm('spots', '-1'), undefined); assert.equal(fromForm('spots', 'x'), undefined);
  assert.equal(toForm('spots', null), ''); assert.equal(toForm('title', undefined), '');
  /* everything the form can produce passes the relay's own checks */
  const body = { action: 'save', campaignId: 'a'.repeat(24), expectedVersion: 1, fields: { guidelines: fromForm('guidelines', 'x\ny'), targetAudience: fromForm('targetAudience', 'A | B'), spots: fromForm('spots', '3') } };
  assert.equal(edit.parseEdit(body).ok, true);
});
test('escape handles all five characters', () => {
  assert.equal(esc(`<img src="x" onerror='1'>&`), '&lt;img src=&quot;x&quot; onerror=&#39;1&#39;&gt;&amp;');
});
test('the browser file holds no key, signing material or website address, and uses no storage, eval or document.write', () => {
  const t = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url), 'utf8');
  assert.doesNotMatch(t, /SERVICE_KEY|SIGNING_KEY|x-vively|approval-note|localStorage|sessionStorage|eval\(|new Function|document\.write/);
  assert.doesNotMatch(t, /https?:\/\//);
});

test('the review screen sends the revision version it showed with every decision', () => {
  const t = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url), 'utf8');
  assert.equal((t.match(/expectedRevisionVersion: rev\.version/g) || []).length, 2);
});

test('the review screen warns that the note can be seen by the brand', () => {
  const t = fs.readFileSync(new URL('../website-section/editor.js', import.meta.url), 'utf8');
  assert.match(t, /The brand can see this note\./);
  assert.ok(t.indexOf('The brand can see this note.') < t.indexOf('id="ed_note"'), 'the warning sits above the note box');
});

test('campaign cards omit retired inputs and show each remaining field once', () => {
  const names = editor._t.SECTIONS.flatMap(([, fields]) => fields.split(' '));
  assert.deepEqual(names.sort(), NAMES.filter(n => !['rewardItems', 'contentRequirement'].includes(n)).sort());
});

test('legacy formats, multiple selections and follower counts', () => {
  assert.deepEqual(editor._t.splitFormats('Reel & Story'), ['Short-form video', 'Story']);
  assert.deepEqual(editor._t.splitFormats('Image/Static, Long-form video'), ['Photo', 'Long-form video']);
  assert.deepEqual(editor._t.splitPlatforms('XHS/YouTube'), ['XiaoHongShu', 'YouTube']);
  assert.equal(toForm('minFollowers', 1000000), '1,000,000');
  assert.equal(fromForm('minFollowers', '1,000'), '1000');
});
