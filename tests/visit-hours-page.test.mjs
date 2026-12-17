import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { pageScript } from './helpers/client-page.mjs';

/* The brand form's failure messages by status (Korean review 203, S1/S2): only "no connection" mentions the internet. */
test('FAILURE TEXT: only status 0 mentions the internet; 404, 415, 500, 502 and 503 get the server text with a next step', () => {
  const s = pageScript();
  const m = /const FAIL = (\{[^\n]*\});\n\s*const FAIL_SERVER = '([^']*)';\n\s*const failText = ([^\n]*)/.exec(s);
  assert.ok(m, 'the failure map is in the page');
  const FAIL = vm.runInNewContext('(' + m[1] + ')'), SERVER = m[2];
  const failText = vm.runInNewContext('(function(FAIL,FAIL_SERVER){ return ' + m[3].replace(/;$/, '') + '; })')(FAIL, SERVER);
  assert.match(failText(0), /인터넷 연결/);
  for (const st of [404, 415, 500, 502, 503, 504, 418]) { const t = failText(st); assert.equal(t, SERVER); assert.doesNotMatch(t, /인터넷/); assert.match(t, /Vively에 문의/); }
  assert.match(failText(409), /그사이 내용이 바뀌었습니다/);
  assert.match(failText(423), /확인하는 중/);
  assert.match(failText(429), /잠시 후/);
  assert.match(failText(400), /확인이 필요한 부분/);
  for (const st of [0, 400, 409, 423, 429, 502]) assert.doesNotMatch(failText(st), /오류가 났|그리지/);
});
