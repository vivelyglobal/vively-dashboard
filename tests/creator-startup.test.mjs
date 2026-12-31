import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('invalid visits do not block dashboard startup or subsequent creator stats', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const fn = html.match(/function recomputeCreatorStats\(\) \{[\s\S]*?\n\}/)[0];
  const run = new Function('DB', 'const POST_DUE_DAYS=7, STAGE_IDX={}, campaignParticipantDelivered=()=>true, campaignParticipantConfirmed=()=>true; ' + fn + '; recomputeCreatorStats()');
  const visits = ['pending', '2026-02-30', '', '2026-12-23 11:00', '2026-12-24 11:00'];
  const creators = visits.map((_, id) => ({ id }));
  const participants = visits.map((visitAt, creatorId) => ({
    creatorId, campaignId: 1, visitAt, content: { postedAt: '2026-12-31', views: 10 }
  }));
  run({ creators, participants });
  assert.deepEqual(creators.map(c => c.reliability), [2.5, 2.5, 2.5, 2.5, 5]);
});
