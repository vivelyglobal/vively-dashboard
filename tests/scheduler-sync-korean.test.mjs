import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { pageScript } from './helpers/client-page.mjs';

/* Founder wording decisions 2026-12-27 (Korean review 295): one word for the break, one for the gap between visits,
   no 해요체 heading over a 합니다 body, and every Korean string has its English key (or the English page shows Korean). */
const src = pageScript();
const i = src.indexOf('  const MON = '), j = src.indexOf('  const HANGUL');
assert.ok(i > 0 && j > i, 'translation block found');
const ctx = vm.createContext({ Object, String, Number, RegExp, Array });
vm.runInContext("const esc = (s) => String(s);\n" + src.slice(i, j) + '\nthis.en = en;', ctx);
const en = (s) => ctx.en(s);

test('wording: retired Korean words are gone from the page', () => {
  for (const w of ['방문 사이 휴식', '답변을 기다리고 있어요', 'Vively가 방문 설정을 바꿨습니다', '휴게시간', '한 번에 방문 가능한 크리에이터 수', '방문 정보를 확정']) assert.equal(src.includes(w), false, w);
  for (const w of ['Rest between visits', 'Break between visits', 'Buffer between visits']) assert.equal(src.includes(w), false, w);
});
test('wording: new Korean is on the page', () => {
  for (const w of ['방문 사이 여유 시간', '답변을 기다리고 있습니다', '변경했습니다', '브레이크타임', '동시에 방문할 수 있는 크리에이터 수', '크리에이터당 동반 인원', '변경한 시각:']) assert.ok(src.includes(w), w);
});
const PAIRS = [
  ['방문 사이 여유 시간', 'Time between visits'],
  ['방문 사이 여유 10분', 'Time between visits: 10 min'],
  ['모든 요일 같은 시간, 방문 사이 여유 15분', 'Same hours every day, Time between visits: 15 min'],
  ['방문 사이 여유 없음', 'Time between visits: none'],
  ['한 방문이 끝난 뒤 다음 방문을 받기 전까지 비워 두는 시간입니다. 브레이크타임과는 별개입니다.', 'Time kept free after each visit. Not the same as the break time above.'],
  ['답변을 기다리고 있습니다', 'Waiting for your answer'],
  ['Vively가 방문 설정을 변경했습니다. 수락하시거나 변경을 요청해 주세요.', 'Vively changed your visit settings. Accept them, or request a change.'],
  ['변경한 시각:', 'Changed at:'],
  ['오프라인 방문 없이 진행하는 캠페인이라면 켜 주세요. Vively 팀 화면에는 방문이 필요 없는 캠페인으로 표시됩니다.', 'Turn this on if the campaign runs without an offline visit. The Vively team will see it marked as not needing a visit.'],
  ['이 캠페인은 Vively 팀 화면에 방문이 필요 없는 캠페인으로 표시되며, 방문 시간은 만들어지지 않습니다. 입력하신 방문 설정은 그대로 남아 있습니다.', 'The Vively team sees this campaign as not needing a visit, and no visit times are set up. Your visit settings are kept.'],
  ['방문 가능한 날짜를 누르면 시작 시간을 볼 수 있습니다.', 'Select an available day to see the start times.'],
  ['시간은 한국 시간(KST) 기준입니다. 휴무로 선택하신 공휴일은 이 달력에 반영되지 않으며, Vively가 확인합니다.', 'Times are Korea time (KST). Public holidays you marked as closed are not shown on this calendar; Vively checks them.'],
  ['동시에 방문할 수 있는 크리에이터 수', 'Creators who can visit at once'],
  ['크리에이터당 동반 인원', 'Companions per creator'],
  ['동시에 방문할 수 있는 크리에이터 수 줄이기', 'Decrease: Creators who can visit at once'],
  ['크리에이터당 동반 인원 늘리기', 'Increase: Companions per creator'],
  ['동시에 방문할 수 있는 크리에이터 수를 선택해 주세요.', 'Choose how many creators can visit at once.'],
  ['방문 시간과 브레이크타임', 'Visit times and break time'],
  ['브레이크타임 설정하기', 'Set a break time'],
  ['Vively가 방문 설정을 확정했습니다', 'Vively has confirmed your visit settings']
];
for (const [ko, e] of PAIRS) test('English key: ' + ko.slice(0, 40), () => assert.equal(en(ko), e));
test('Korean in the render code matches the key (3 spots that must be identical)', () => {
  for (const s of ['방문 사이 여유 시간', '답변을 기다리고 있습니다']) assert.ok(src.split(s).length >= 3, s + ' appears as key and in render');
});
