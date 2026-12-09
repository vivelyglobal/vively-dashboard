/* The website's new application form, as seen from the dashboard: the venue
   address and question switches on the campaign form, and the new answers in
   the approvers' table and detail. Every value here is made up. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const edit = require('../server/website-edit.js');
const people = require('../server/website-people.js');
const ui = require('../website-section/section.js')._t;
const ed = require('../website-section/editor.js')._t;

const AID = 'ab0000000000000000000001';
const ASK = { secondaryUsage: true, contentTypes: false, otherSns: true };

test('the campaign form: venue address is needed for offline visit and hybrid only', () => {
  assert.equal(ed.venueNeeded('Offline Visit Needed', ''), true);
  assert.equal(ed.venueNeeded('Hybrid Model', '   '), true);
  assert.equal(ed.venueNeeded('Hybrid Model', '1 Sample Road'), false);
  assert.equal(ed.venueNeeded('Online Only (No-visit)', ''), false);
  assert.equal(ed.venueNeeded('', ''), false);
});

test('the question switches round-trip, default to no paid reuse question, and only these three are accepted', () => {
  assert.deepEqual(ed.defaultQuestions(), { secondaryUsage: false, contentTypes: true, otherSns: true });
  assert.deepEqual(ed.fromForm('applyQuestions', ed.toForm('applyQuestions', ASK)), ASK);
  assert.deepEqual(ed.fromForm('applyQuestions', ''), { secondaryUsage: false, contentTypes: false, otherSns: false });
  const p = edit.parseEdit({ action: 'create', fields: { title: 'T', venueAddress: '1 Sample Road', applyQuestions: ASK } });
  assert.equal(p.ok, true);
  assert.deepEqual(p.body.fields.applyQuestions, ASK);
  for (const bad of [{ secondaryUsage: true }, { ...ASK, more: true }, { ...ASK, otherSns: 1 }, [], null]) {
    assert.equal(edit.parseEdit({ action: 'create', fields: { title: 'T', applyQuestions: bad } }).ok, false, JSON.stringify(bad));
  }
  assert.equal(edit.parseEdit({ action: 'create', fields: { title: 'T', venueAddress: 'x'.repeat(301) } }).ok, false);
});

const ANSWERS = {
  preferredVisitDate: '2027-01-05', preferredVisitTime: '14:30', kakaoId: 'sample_kakao', otherSns: 'TikTok: sample', creatorContentTypes: ['Travel', 'Food'],
  secondaryUsage: true, secondaryUsageBonusKrw: 50000, termsVersion: 'draft-x', termsAgreedAt: '2026-12-09T01:00:00.000Z'
};
const ROW = { id: AID, appliedAt: '2026-12-09T01:00:00.000Z', status: 'pending', fullName: 'Sample Person', gender: 'Female', instagramFollowers: 10, contentType: 'Reel', ...ANSWERS };

test('the relay passes the new answers to the table and detail, and nothing it does not know', () => {
  const list = people.shapePerson('applications')({ ok: true, page: 1, pageSize: 25, total: 1, totalPages: 1, hiddenTest: 0, items: [{ ...ROW, secret: 'NEVER' }] });
  assert.equal(list.items[0].kakaoId, 'sample_kakao');
  assert.equal(list.items[0].secondaryUsage, true);
  assert.ok(!JSON.stringify(list).includes('NEVER'));
  const one = people.shapePerson('application')({ ok: true, application: { ...ROW, passwordHash: 'NEVER' } });
  assert.equal(one.application.otherSns, 'TikTok: sample');
  assert.equal(one.application.gender, 'Female');
  assert.equal(one.application.termsVersion, 'draft-x');
  assert.ok(!JSON.stringify(one).includes('NEVER'));
  const old = people.shapePerson('applications')({ ok: true, page: 1, pageSize: 25, total: 1, totalPages: 1, hiddenTest: 0, items: [{ id: AID, status: 'pending' }] });
  assert.ok(!('secondaryUsage' in old.items[0]));
});

test('the table fills the new columns; older applications keep the campaign content type', () => {
  const cells = ui.tsv([ROW]).split('\r\n')[1].split('\t');
  assert.equal(cells[5], 'Preferred: Jan 5, 2027, 14:30');
  assert.equal(cells[8], 'TikTok: sample');
  assert.equal(cells[10], 'Yes');
  assert.equal(cells[12], 'sample_kakao');
  assert.equal(cells[14], 'Travel, Food');
  assert.match(ui.tsv([{ ...ROW, visitDate: '2027-02-01' }]).split('\r\n')[1].split('\t')[5], /^Feb 1, 2027/);
  assert.equal(ui.tsv([{ id: AID, contentType: 'Reel' }]).split('\r\n')[1].split('\t')[14], 'Reel');
});

test('the detail shows the new answers and the agreed terms version, escaped', () => {
  const html = ui.applicationHtml({ ...ROW, campaignTitle: 'Sample', otherSns: '<img src=x>' });
  for (const label of ['Preferred visit (not confirmed)', 'Type of content', 'Secondary usage rights', 'Agreements accepted', 'Instagram followers', 'Gender']) {
    assert.ok(html.includes('<dt>' + label + '</dt>'), label);
  }
  assert.match(html, /bonus ₩50,000/);
  assert.match(html, /Terms version draft-x/);
  assert.ok(!html.includes('<img'));
  assert.ok(!ui.applicationHtml({ id: AID, status: 'pending' }).includes('Agreements accepted'));
});
