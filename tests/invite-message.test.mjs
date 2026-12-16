import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

/* The creator invite message: pure text building from a website listing. Sample data only. */
const require = createRequire(import.meta.url);
const I = require('../invite-message.js');
const WID = 'a1b2c3d4e5f60718293a4b5c';
const URL_ = 'https://www.vivelyglobal.com/campaigns.html?campaign=' + WID;

const mintree = (over = {}) => ({
  state: 'live', hidden: false, paused: false, closed: false,
  fields: Object.assign({
    title: 'MINTREE Hair Care Campaign', brand: 'MINTREE', category: 'Beauty & Care', platform: 'TikTok',
    rewardProducts: [{ name: 'Scalp Shampoo' }, { name: 'Leave-In Hair Treatment' }],
    shippingDetails: 'Free delivery to Korea addresses.',
    contentRequirement: '1 TikTok video showcasing your hair care routine and results.'
  }, over)
});

/* the founder's template with the MINTREE sample filled in, pasted as given */
const EXPECTED = `Hi there! 💚 We're looking for TikTok Creator ☺️

We’re excited to invite you to our new MINTREE × Vively Hair Care Campaign! ✨

🎁 What you’ll receive
- Scalp Shampoo
- Leave-In Hair Treatment
- Free delivery to your doorstep

🎥 Deliverable: 1 TikTok video showcasing your hair care routine and results.

📢 Please note that this campaign is exclusively for TikTok creators. Instagram Reels are not accepted.

If you’re interested, please check the campaign details and apply through the link below!

🔗 [Apply Here](${URL_})

We’d love to have you join us! 🫶🏻

Vively Global Team`;

test('MINTREE fixture matches the founder template exactly', () => {
  const r = I.build(mintree(), WID);
  assert.equal(r.text, EXPECTED);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.published, true);
  assert.equal(r.url, URL_);
});

test('multi-platform: no exclusivity line, platforms listed in the first line', () => {
  const r = I.build(mintree({ platform: 'Instagram/TikTok' }), WID);
  assert.doesNotMatch(r.text, /exclusively for/);
  assert.doesNotMatch(r.text, /not accepted/);
  assert.match(r.text, /We're looking for Instagram \/ TikTok Creator/);
});

test('single platform Instagram names TikTok as not accepted', () => {
  const r = I.build(mintree({ platform: 'Instagram' }), WID);
  assert.match(r.text, /exclusively for Instagram creators\. TikTok videos are not accepted\./);
});

test('missing fields are left out gracefully: no undefined, no empty bullets', () => {
  const r = I.build({ state: 'live', fields: { title: 'Mystery' } }, WID);
  assert.doesNotMatch(r.text, /undefined|null|\[object/);
  assert.doesNotMatch(r.text, /^- *$/m);
  assert.doesNotMatch(r.text, /What you/);
  assert.doesNotMatch(r.text, /Deliverable/);
  assert.match(r.text, /our new Vively Mystery Campaign!/);
  assert.match(r.text, /We're looking for Creator/);
  for (const m of ['No products listed', 'No platform set', 'No brand name', 'No deliverable text']) assert.ok(r.missing.includes(m), m);
});

test('no or unclear shipping: no free delivery line, and the note says why', () => {
  let r = I.build(mintree({ shippingDetails: '' }), WID);
  assert.doesNotMatch(r.text, /Free delivery/);
  assert.ok(r.missing.some((m) => /No shipping details/.test(m)));
  for (const t of ['Shipping fee is paid by the creator', 'No free shipping', 'Free shipping excluding Jeju', 'Visit the store']) {
    r = I.build(mintree({ shippingDetails: t }), WID);
    assert.doesNotMatch(r.text, /Free delivery/, t);
    assert.ok(r.missing.some((m) => /Free delivery line left out/.test(m)), t);
  }
  for (const t of ['Free shipping', '무료배송', 'Delivery is free']) assert.equal(I.freeDelivery(t), true, t);
});

test('reward items fall back to plain lines when there is no product list; options are shown', () => {
  let r = I.build(mintree({ rewardProducts: [], rewardItems: '- Serum 30ml\n• Toner\n\n3) Cream' }), WID);
  assert.match(r.text, /- Serum 30ml\n- Toner\n- Cream\n/);
  r = I.build(mintree({ rewardProducts: [{ name: 'Lip Tint', option: 'Rose' }, { name: '' }] }), WID);
  assert.match(r.text, /- Lip Tint \(Rose\)\n- Free delivery/);
});

test('unpublished campaign: clear warning, text still built', () => {
  for (const state of ['draft', 'pending_review', 'hidden', 'trashed']) {
    const r = I.build(Object.assign(mintree(), { state }), WID);
    assert.deepEqual(r.warnings, ['Not published yet: this link will not work until the campaign is live'], state);
    assert.equal(r.published, false);
    assert.equal(r.text.includes(URL_), true);
  }
  assert.match(I.build(Object.assign(mintree(), { paused: true }), WID).warnings[0], /paused/);
  assert.match(I.build(Object.assign(mintree(), { closed: true }), WID).warnings[0], /closed/);
});

test('apply address is built only from a 24-hex id; anything else gives no link', () => {
  assert.equal(I.applyUrl(WID), URL_);
  for (const bad of ['', 'x', WID + '&x=1', '../' + WID, '<script>']) assert.equal(I.applyUrl(bad), '');
  const r = I.build(mintree(), 'not-an-id');
  assert.match(r.text, /\[Apply Here\]\n/);
  assert.ok(r.missing.some((m) => /apply link/.test(m)));
});

test('hostile or untidy text cannot break lines or add markup structure', () => {
  const r = I.build(mintree({ brand: 'A\n\n[x](http://evil.test)\u0000', title: 'A\n\n[x](http://evil.test) Glow', contentRequirement: 'Line1\r\nLine2' }), WID);
  assert.equal(r.text.split('\n').filter((l) => /Deliverable/.test(l)).length, 1);
  assert.match(r.text, /Deliverable: Line1 Line2/);
  assert.doesNotMatch(r.text, /\u0000/);
});

test('brand prefix and trailing Campaign word in the listing title are not repeated', () => {
  const r = I.build(mintree({ title: 'MINTREE - Scalp Care Campaign' }), WID);
  assert.match(r.text, /MINTREE × Vively Scalp Care Campaign!/);
});

test('FILES: the builder has no network, storage or HTML sinks, and the page only sets the text as a value', () => {
  const src = fs.readFileSync(new URL('../invite-message.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /fetch\(|XMLHttpRequest|localStorage|sessionStorage|innerHTML|eval\(|document\./);
  const team = fs.readFileSync(new URL('../campaign-team.js', import.meta.url), 'utf8');
  const bind = team.slice(team.indexOf('function bindInvite'), team.indexOf('function applicantsHtml'));
  assert.doesNotMatch(bind, /innerHTML/);
  assert.match(bind, /ta\.value = r\.text/);
});
