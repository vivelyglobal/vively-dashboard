/* Creator invite message: the team's standard text for the creator group chat.
   Pure text building, no network, no storage, no secrets. It is given the website
   listing the campaign page already loaded (state + fields) and the website campaign id,
   and returns the message plus a list of anything that was missing. The page puts the
   text into a read-only box with textContent / value, never as HTML.
   The wording, emoji and order below are the founder's template. Nothing here is sent:
   the team copies the text and pastes it themselves.

   Loaded by client.html for the team door only (beside campaign-team.js). */
(function (root) {
  'use strict';

  /* the public website, where creators apply. The campaign page there is
     campaigns.html?campaign=<24 hex>, which opens the campaign sheet (the current design). */
  var SITE = 'https://www.vivelyglobal.com';
  var WID_RE = /^[a-f0-9]{24}$/;
  var PLATFORMS = ['Instagram', 'TikTok', 'XHS', 'Snapchat'];
  /* what a single-platform campaign does not accept. ASSUMED wording; only TikTok and Instagram have a specific line. */
  var NOT_ACCEPTED = { Instagram: 'TikTok videos', TikTok: 'Instagram Reels' };
  var NOT_ACCEPTED_OTHER = 'Posts on other platforms';

  var one = function (v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 300); };

  /* platforms are stored as one text, "Instagram/TikTok" */
  function splitPlatforms(s) {
    var out = [];
    String(s == null ? '' : s).split(/\s*(?:[\/,&+|]|\band\b)\s*/i).map(function (t) { return one(t, 40); }).filter(Boolean).forEach(function (t) {
      var known = PLATFORMS.filter(function (p) { return p.toLowerCase() === t.toLowerCase(); })[0] || t;
      if (out.indexOf(known) === -1) out.push(known);
    });
    return out;
  }

  function applyUrl(wid) {
    return WID_RE.test(String(wid || '')) ? SITE + '/campaigns.html?campaign=' + wid : '';
  }

  /* one reward line each: the product list when there is one, else the plain reward items */
  function productLines(f) {
    var out = [];
    if (Array.isArray(f.rewardProducts)) {
      f.rewardProducts.forEach(function (p) {
        var name = one(p && p.name, 120), opt = one(p && p.option, 60);
        if (name) out.push(opt ? name + ' (' + opt + ')' : name);
      });
    }
    if (!out.length) {
      String(f.rewardItems == null ? '' : f.rewardItems).split(/\r?\n/).forEach(function (l) {
        var t = one(l.replace(/^\s*(?:[-*•·]|\d+[.)])\s*/, ''), 120);
        if (t) out.push(t);
      });
    }
    return out.slice(0, 20);
  }

  /* "free delivery" is promised only when the shipping text says so plainly and does not also say no / not / extra */
  function freeDelivery(text) {
    var t = String(text == null ? '' : text);
    if (!t) return false;
    var yes = /free\s+(?:delivery|shipping)|(?:delivery|shipping)\s+(?:is\s+|are\s+)?(?:free|included|covered)|(?:delivery|shipping)\s+fees?\s+(?:is\s+|are\s+)?(?:free|included|covered)|무료\s*(?:배송|택배)|배송비\s*무료/i.test(t);
    var no = /\b(?:not|no|except|excluding|extra|additional|paid)\b|제외|유료|별도|추가/i.test(t.replace(/free\s+(?:delivery|shipping)/ig, 'free'));
    return yes && !no;
  }

  /* the middle of "{BRAND} x Vively {TITLE} Campaign": the listing title without the brand in front or "Campaign" behind */
  function campaignName(f, brand) {
    var t = one(f.title, 200) || one(f.category, 100);
    if (!t) return '';
    if (brand && t.toLowerCase().indexOf(brand.toLowerCase()) === 0) t = t.slice(brand.length).replace(/^[\s\-:×x]+/i, '');
    t = t.replace(/\s*campaign\s*$/i, '').trim();
    return t;
  }

  /* listing: { state, hidden, paused, closed, fields } as the website returns it (/api/website/campaign).
     Live fields only: a pending edit is not public, so it is not in the message. */
  function build(listing, wid) {
    var l = listing || {}, f = l.fields || {};
    var missing = [], warnings = [];
    var brand = one(f.brand, 100), name = campaignName(f, brand), plats = splitPlatforms(f.platform);
    var url = applyUrl(wid);
    var P = plats.join(' / ');

    if (!brand) missing.push('No brand name');
    if (!name) missing.push('No campaign title');
    if (!plats.length) missing.push('No platform set');

    var lines = [];
    lines.push('Hi there! 💚 We\'re looking for ' + (P ? P + ' ' : '') + 'Creator ☺️');
    lines.push('');
    lines.push('We’re excited to invite you to our new ' + (brand ? brand + ' × ' : '') + 'Vively ' + (name ? name + ' ' : '') + 'Campaign! ✨');
    lines.push('');

    var items = productLines(f);
    if (!items.length) missing.push('No products listed');
    var shipText = one(f.shippingDetails, 1000), free = freeDelivery(shipText);
    if (!shipText) missing.push('No shipping details, so no free delivery line');
    else if (!free) missing.push('Free delivery line left out: the shipping details do not clearly say delivery is free');
    if (items.length || free) {
      lines.push('🎁 What you’ll receive');
      items.forEach(function (i) { lines.push('- ' + i); });
      if (free) lines.push('- Free delivery to your doorstep');
      lines.push('');
    }

    var deliv = one(f.contentRequirement, 300);
    if (!deliv) {
      var ct = one(f.contentType, 100);
      if (ct) { deliv = ct + (P ? ' on ' + P : ''); missing.push('No content requirement written: used the content type instead'); }
      else missing.push('No deliverable text');
    }
    if (deliv) { lines.push('🎥 Deliverable: ' + deliv); lines.push(''); }

    if (plats.length === 1) {
      var other = NOT_ACCEPTED[plats[0]] || NOT_ACCEPTED_OTHER;
      lines.push('📢 Please note that this campaign is exclusively for ' + plats[0] + ' creators. ' + other + ' are not accepted.');
      lines.push('');
    }

    lines.push('If you’re interested, please check the campaign details and apply through the link below!');
    lines.push('');
    if (url) lines.push('🔗 [Apply Here](' + url + ')');
    else { lines.push('🔗 [Apply Here]'); missing.push('No website campaign address, so the apply link is empty'); }
    lines.push('');
    lines.push('We’d love to have you join us! 🫶🏻');
    lines.push('');
    lines.push('Vively Global Team');

    var state = String(l.state || '');
    var published = state === 'live' && !l.hidden;
    if (!published) warnings.push('Not published yet: this link will not work until the campaign is live');
    else if (l.paused) warnings.push('Applications are paused: creators can open the page but cannot apply until you resume');
    else if (l.closed) warnings.push('Applications are closed: creators cannot apply');

    return { text: lines.join('\n'), missing: missing, warnings: warnings, published: published, url: url };
  }

  var api = { build: build, applyUrl: applyUrl, freeDelivery: freeDelivery, splitPlatforms: splitPlatforms, SITE: SITE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VivelyInvite = api;
})(typeof window !== 'undefined' ? window : globalThis);
