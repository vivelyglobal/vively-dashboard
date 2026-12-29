/* Team-only half of the campaign page (client.html at /campaign/<id>).
   This file holds EVERY write the TEAM side of the page can make: the Edit tab, the record of
   an export, the applicants table, Send to brand / Remove, the status check and the reopen button. The brand page
   (/c/<token>) never loads it. (The brand's own three writes, choose / send / ask for a change,
   are in client.html and go to the brand's own link, never to a team route.)
   Loading this file does nothing by itself; the page calls the functions at the bottom, and the
   server refuses every request here that does not carry a signed-in team session. Personal
   details of applicants are held in this file's memory while the page is open. After a load the
   rows are also kept in this tab's sessionStorage (see apSave), so a revisit does not ask again;
   nothing goes to localStorage, cookies or the page address. All text is English: it is team wording. */
(function () {
  'use strict';
  var parts = location.pathname.split('/').filter(Boolean);
  var ID = parts[parts.length - 1] || '';
  var BASE = '/api/campaign-dash/' + encodeURIComponent(ID);
  var FIELDS = ['brief', 'deliverables', 'start', 'end', 'venue', 'target', 'websiteCampaignId'];
  var draft = null, draftRevision = -1, errors = {}, saved = '', conflict = false, busy = false;
  var wc = { state: 'idle', items: [], msg: '' };                 /* the website campaigns the Edit tab picks from */
  var open = {};                                                    /* phone cards: whose full details are shown */
  var ap = { state: 'idle', rows: [], truncated: false, msg: '', busy: false, brandMsg: '', picked: {}, filter: 'all', link: '', linkNote: '', editing: '', draft: {}, slotMode: '', slotId: '', slotDraft: {} };   /* applicants (personal details) */

  /* ---- loaded applicants kept in THIS TAB only (sessionStorage: gone when the tab closes) ----
     One copy per campaign, at most AP_KEEP_MS old. Showing it makes no server call, so it writes no
     personal data read, but the page first asks the server to confirm the session and record the
     view (POST /applicants/view-saved, no rows); only an ok answer from the SAME staff account shows it. Reload applicants reads
     fresh data (and is recorded again). Any failed load, 401 or campaign change removes the copy. */
  var AP_KEEP_MS = 2 * 3600 * 1000, AP_KEY = 'vively.applicants.v2.' + ID, AP_OLD_KEY = 'vively.applicants.' + ID, AP_SHAPE = 2, apReloaded = false, apTried = false;
  function apForget() { try { sessionStorage.removeItem(AP_KEY); sessionStorage.removeItem(AP_OLD_KEY); } catch (e) { /* storage blocked: nothing kept */ } }
  var apStaff = '';   /* who loaded these rows (a short hash from the server); a copy is shown only to the same account */
  function apSave(wid, body) {
    try {
      if (body && typeof body.staff === 'string' && body.staff) apStaff = body.staff;
      if (!apStaff) return apForget();   /* without the account id the copy could not be matched later */
      /* only what the table draws: the server's internal key is not needed here */
      var rows = ap.rows.map(function (r) { var o = Object.assign({}, r); delete o.key; return o; });
      var at = Date.now();
      sessionStorage.setItem(AP_KEY, JSON.stringify({ v: AP_SHAPE, at: at, wid: wid, staff: apStaff, truncated: !!ap.truncated, rows: rows }));
      ap.loadedAt = at;
    } catch (e) { apForget(); }
  }
  /* a copy that looks usable; null (and removed) when old, damaged, or for another website campaign */
  function apPeek(wid) {
    try {
      var raw = sessionStorage.getItem(AP_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || s.v !== AP_SHAPE || s.wid !== wid || !s.staff || typeof s.staff !== 'string' || !Array.isArray(s.rows) || !(Date.now() - s.at < AP_KEEP_MS) || s.at > Date.now() + 60000) { apForget(); return null; }
      return s;
    } catch (e) { apForget(); return null; }
  }
  /* ask the server first: it checks the session and records the view, and sends no rows. Any
     other answer removes the copy and the page shows "Load applicants". */
  function apRestore(ctx, wid) {
    var s = apPeek(wid);
    if (!s) return;
    ap.busy = true; ap.msg = 'Checking your saved applicants.';
    getJson(BASE + '/applicants/view-saved', { method: 'POST', headers: JSON_HEAD, body: '{}' }).then(function (r) {
      ap.busy = false; ap.msg = '';
      if (r.status === 200 && r.json.ok && r.json.staff === s.staff && ap.state === 'idle') {
        ap.rows = s.rows; ap.truncated = !!s.truncated; ap.state = 'ready'; ap.loadedAt = s.at; apStaff = s.staff;
        /* rows without the slot fields were saved before those columns existed: read fresh, once */
        if (!apReloaded && s.rows.some(function (x) { return !x || typeof x.slot !== 'string' || typeof x.heldSlot !== 'string'; })) {
          apReloaded = true; ap.busy = true; ap.msg = 'Updating saved applicants.'; ctx.rerender();
          getJson(BASE + '/applicants').then(function (a) {
            if (a.status === 200 && a.json.ok && Array.isArray(a.json.rows)) { ap.rows = a.json.rows; ap.truncated = !!a.json.truncated; apSave(wid, a.json); } else apForget();
            ap.busy = false; ap.msg = ''; ctx.rerender();
          }).catch(function () { apForget(); ap.busy = false; ap.msg = ''; ctx.rerender(); });
          return;
        }
      } else apForget();
      ctx.rerender();
    }).catch(function () { apForget(); ap.busy = false; ap.msg = ''; ctx.rerender(); });
  }
  function apTime(at) {
    var d = new Date(at), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  var wl = { state: 'idle', wid: '', listing: null, edit: false, approver: false, msg: '' };   /* the website listing and what this account may do */

  /* ---- Edit tab: empty fields start from the website listing ---------------
     Only a field the dashboard record has never had a value for, and the person has not typed in.
     Nothing is saved until "Save changes" is pressed, and the website is never written from here. */
  var typed = {}, filled = {};
  function listingFields(l) {
    var rv = l && l.revision;
    return Object.assign({}, l && l.fields, rv && rv.kind === 'edit' ? rv.fields : {});
  }
  function fromListing(f) {
    var content = String(f.contentType || '').trim(), platform = String(f.platform || '').trim();
    var kind = content && platform ? content + ' (' + platform + ')' : content;
    return { brief: String(f.description || '').trim().slice(0, 4000), deliverables: [kind, String(f.contentRequirement || '').trim()].filter(Boolean).join('\n'),
      /* the old admin page has no venue address box: its address is in Location */
      venue: String(f.venueAddress || f.location || '').trim().slice(0, 200), target: f.spots > 0 ? String(f.spots) : '',
      end: realDay(String(f.deadline || '')) ? String(f.deadline) : '' };
  }
  function prefill(data) {
    filled = {};
    var wid = (data.campaign || {}).websiteCampaignId;
    if (!draft || wl.state !== 'ok' || !wid || wl.wid !== wid || draft.websiteCampaignId !== wid) return;
    var stored = fromData(data), from = fromListing(listingFields(wl.listing));
    Object.keys(from).forEach(function (k) {
      if (stored[k] || typed[k] || !from[k]) return;
      draft[k] = from[k]; filled[k] = true;
    });
  }

  /* everything else the listing holds; it is changed in the listing editor, which opens filled in */
  function listingSummary(esc, data) {
    var wid = (data.campaign || {}).websiteCampaignId;
    if (!wid) return '';
    var head = '<div class="panel2"><h3>On the website listing</h3>';
    var edit = '<div class="row" style="margin-top:8px"><a class="btn" href="/#/website/edit/' + esc(wid) + '">Edit website listing</a></div>';
    if (wl.state !== 'ok' || wl.wid !== wid) return head + '<p class="muted" role="status">' + esc(wl.state === 'err' ? wl.msg : 'Loading the website listing.') + '</p>' + edit + '</div>';
    var f = listingFields(wl.listing);
    var list = function (v) { return Array.isArray(v) ? v.join('\n') : ''; };
    var facts = [['Title', f.title], ['Brand', f.brand], ['Category', f.category], ['Type', f.experienceType], ['Content', f.contentType], ['Platforms', f.platform],
      ['Reward or budget', f.budget], ['Spots', f.spots], ['Minimum followers', f.minFollowers], ['Application deadline', f.deadline], ['Location', f.location], ['Venue address', f.venueAddress],
      ['Visit dates', list(f.visitSlots)], ['Visit time slots', list(f.visitTimeSlots).replace(/T/g, ' ')], ['Guidelines', list(f.guidelines)],
      ['Target audience', Array.isArray(f.targetAudience) ? f.targetAudience.map(function (r) { return r.label + ': ' + r.value; }).join('\n') : ''],
      ['Content requirement', f.contentRequirement], ['Reward items', f.rewardItems],
      ['Reward products', Array.isArray(f.rewardProducts) ? f.rewardProducts.map(function (p) { return [p.name, p.option, p.color, p.imageUrl].filter(Boolean).join(' | '); }).join('\n') : ''],
      ['Shipping details', f.shippingDetails], ['Brand avatar', f.brandAvatar], ['Selection announcement', f.selectionDate], ['Product shipment', f.shipmentDate],
      ['Content upload deadline', f.contentDueDate], ['Reference link', f.referenceUrl], ['What to avoid', f.avoidGuidelines], ['Recommended approaches', f.recommendedGuidelines],
      ['Accounts to tag', f.tagAccounts], ['Required hashtags', f.requiredHashtags], ['Caption requirements', f.captionGuidelines],
      ['Caption prohibitions', f.captionProhibitions], ['Caption recommendations', f.captionRecommendations]]
      .filter(function (x) { return x[1] !== undefined && x[1] !== null && x[1] !== ''; })
      .map(function (x) { return '<li><div style="white-space:pre-wrap"><span class="muted">' + x[0] + '</span> ' + esc(String(x[1])) + '</div></li>'; }).join('');
    /* only pictures on our own image host are shown, the same rule as the listing editor */
    var img = /^https:\/\/res\.cloudinary\.com\//.test(String(f.imageUrl || '')) ? '<img src="' + esc(f.imageUrl) + '" alt="Campaign picture" referrerpolicy="no-referrer" style="max-width:220px;border-radius:8px">'
      : f.imageUrl ? '<p class="muted">Picture: ' + esc(f.imageUrl) + '</p>' : '<p class="muted">No picture.</p>';
    return head + img + '<ul class="list">' + facts + '</ul>' + edit + '</div>';
  }

  function fromData(data) {
    var c = data.campaign || {};
    return { brief: String(c.brief || ''), deliverables: String(c.deliverables || ''), start: String(c.start || ''), end: String(c.end || ''),
      venue: String(c.venue || ''), target: c.headcount ? String(c.headcount) : '', websiteCampaignId: String(c.websiteCampaignId || '') };
  }
  function realDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return false;
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  }
  /* the same rules the server applies; the server is the one that decides */
  function check(d) {
    var e = {};
    if (!String(d.brief).trim()) e.brief = 'Add a short brief.';
    if (!realDay(d.start)) e.start = 'Choose a start date.';
    if (!realDay(d.end)) e.end = 'Choose an end date.';
    else if (realDay(d.start) && d.end < d.start) e.end = 'End date is before the start date.';
    if (!/^\d{1,6}$/.test(String(d.target).trim()) || Number(d.target) < 1) e.target = 'Enter a whole number, 1 or more.';
    if (d.websiteCampaignId && !/^[a-f0-9]{24}$/.test(d.websiteCampaignId)) e.websiteCampaignId = 'Pick a website campaign from the list.';
    return e;
  }

  function field(esc, key, label, type) {
    var bad = errors[key];
    var attrs = 'id="f-' + key + '" name="' + key + '"' + (bad ? ' aria-invalid="true" aria-describedby="e-' + key + '"' : '');
    var control = type === 'area'
      ? '<textarea ' + attrs + '>' + esc(draft[key]) + '</textarea>'
      : '<input ' + attrs + ' type="' + type + '"' + (type === 'number' ? ' min="1" step="1" inputmode="numeric"' : '') + ' value="' + esc(draft[key]) + '">';
    return '<div class="field"><label for="f-' + key + '">' + label + '</label>' + control + (bad ? '<p class="err" id="e-' + key + '">' + esc(bad) + '</p>' : '') + '</div>';
  }

  /* the website campaign this dashboard campaign is linked to: picked from the website's own list */
  function websiteField(esc) {
    var bad = errors.websiteCampaignId, cur = draft.websiteCampaignId, seen = false;
    var opts = '<option value="">Not linked</option>' + wc.items.map(function (it) {
      var on = it.id === cur; if (on) seen = true;
      return '<option value="' + esc(it.id) + '"' + (on ? ' selected' : '') + '>' + esc((it.title || 'Untitled') + (it.brand ? ' (' + it.brand + ')' : '') + ' · ' + (it.status || '')) + '</option>';
    }).join('');
    if (cur && !seen) opts += '<option value="' + esc(cur) + '" selected>Current link (not in the loaded list)</option>';
    var attrs = 'id="f-websiteCampaignId" name="websiteCampaignId"' + (bad ? ' aria-invalid="true" aria-describedby="e-websiteCampaignId"' : '');
    var hint = wc.state === 'loading' ? 'Loading the website campaigns.' : wc.state === 'err' ? esc(wc.msg || 'The website campaigns could not be loaded.')
      : 'Applicants and the brand list are read from this website campaign.';
    return '<div class="field"><label for="f-websiteCampaignId">Website campaign</label><select ' + attrs + (wc.state === 'loading' ? ' disabled' : '') + '>' + opts + '</select>' +
      '<p class="muted" style="margin-top:4px">' + hint + '</p>' + (bad ? '<p class="err" id="e-websiteCampaignId">' + esc(bad) + '</p>' : '') + '</div>';
  }

  function editHtml(ctx) {
    var data = ctx.data, esc = ctx.esc;
    if (!draft || draftRevision !== data.revision) { draft = fromData(data); draftRevision = data.revision; errors = {}; typed = {}; }
    prefill(data);
    var fromSite = Object.keys(filled).length ? '<p class="note" role="status">Empty fields are filled in from the website listing. Edit them, then press Save changes. Nothing is saved or published until you do.</p>' : '';
    var note = (data.edit && data.edit.note) || 'Changes the dashboard record only.';
    return '<div class="card" lang="en"><h2>Campaign details</h2>' +
      '<p class="note">Team only. ' + esc(note) + ' The brand link has no login, so brands cannot see or change this.</p>' + fromSite +
      '<div class="editbox">' + field(esc, 'brief', 'Brief', 'area') + field(esc, 'deliverables', 'Deliverables', 'area') +
      '<div class="pair">' + field(esc, 'start', 'Start date', 'date') + field(esc, 'end', 'End date', 'date') + '</div>' +
      field(esc, 'venue', 'Venue address', 'text') + field(esc, 'target', 'Number of creators', 'number') + websiteField(esc) +
      '<div class="row"><button class="btn primary" type="button" id="editSave"' + (busy ? ' disabled' : '') + '>Save changes</button>' +
      (conflict ? '<button class="btn" type="button" id="editReload">Reload this page</button>' : '') +
      '<span class="muted" id="savedMsg" role="status">' + esc(saved) + '</span></div></div>' + listingSummary(esc, data) + '</div>';
  }

  function getJson(url, init) {
    return fetch(url, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, init || {})).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { return { status: res.status, json: j || {} }; });
    });
  }
  var JSON_HEAD = { 'Content-Type': 'application/json' };

  function loadWebsiteCampaigns(ctx) {
    if (wc.state !== 'idle') return;
    wc.state = 'loading';
    getJson(BASE + '/website-campaigns').then(function (r) {
      if (r.status === 200 && r.json.ok && Array.isArray(r.json.items)) { wc.items = r.json.items; wc.state = 'ok'; }
      else { wc.state = 'err'; wc.msg = r.json && r.json.error ? String(r.json.error) : 'The website campaigns could not be loaded.'; }
      ctx.rerender();
    }).catch(function () { wc.state = 'err'; wc.msg = 'The website campaigns could not be loaded.'; ctx.rerender(); });
  }

  function bindEdit(root, ctx) {
    var save = root.querySelector('#editSave');
    root.querySelectorAll('.field input, .field textarea, .field select').forEach(function (el) {
      var on = function () { draft[el.name] = el.value; typed[el.name] = true; saved = '';
        /* another website campaign picked: values taken from the old listing must not be saved with it */
        if (el.name === 'websiteCampaignId' && Object.keys(filled).length) { var was = fromData(ctx.data); Object.keys(filled).forEach(function (k) { draft[k] = was[k]; }); filled = {}; ctx.rerender(); return; } var m = root.querySelector('#savedMsg'); if (m) m.textContent = ''; };
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', on);
    });
    var reload = root.querySelector('#editReload');
    if (reload) reload.addEventListener('click', function () { location.reload(); });
    if (wc.state === 'idle') loadWebsiteCampaigns(ctx);
    var linked = (ctx.data.campaign || {}).websiteCampaignId || '';
    if (linked && (wl.state === 'idle' || wl.wid !== linked)) loadListing(ctx, linked);
    if (!save) return;
    save.addEventListener('click', function () {
      if (busy) return;
      errors = {}; saved = ''; conflict = false;
      var local = check(draft);
      if (Object.keys(local).length) {
        errors = local; ctx.rerender();
        var first = root.querySelector('#f-' + FIELDS.filter(function (k) { return local[k]; })[0]);
        if (first) first.focus();
        ctx.announce(Object.keys(local).map(function (k) { return local[k]; }).join(' '));
        return;
      }
      busy = true; ctx.rerender();
      var body = { revision: ctx.data.revision };
      FIELDS.forEach(function (k) { body[k] = k === 'target' ? Number(String(draft[k]).trim()) : draft[k]; });
      getJson(BASE + '/details', { method: 'PUT', headers: JSON_HEAD, body: JSON.stringify(body) }).then(function (r) {
        busy = false;
        if (r.status === 200 && r.json.ok) {
          var c = ctx.data.campaign;
          c.brief = draft.brief.trim(); c.deliverables = draft.deliverables.trim(); c.start = draft.start; c.end = draft.end; c.venue = draft.venue.trim();
          c.headcount = Number(draft.target); c.websiteCampaignId = draft.websiteCampaignId;
          ctx.data.revision = r.json.revision === undefined ? ctx.data.revision : r.json.revision;
          draftRevision = ctx.data.revision;
          saved = r.json.unchanged ? 'Nothing changed.' : 'Saved to the dashboard record.';
          if (ap.state !== 'idle') { ap = { state: 'idle', rows: [], truncated: false, msg: '', busy: false, brandMsg: '', picked: {}, filter: 'all', link: '', linkNote: '', editing: '', draft: {}, slotMode: '', slotId: '', slotDraft: {} }; apForget(); }   /* another website campaign: old rows must go */
        } else if (r.status === 400 && r.json.errors) {
          errors = {}; Object.keys(r.json.errors).forEach(function (k) { errors[k] = String(r.json.errors[k]); });
          saved = errors._ || '';
        } else if (r.status === 409) {
          conflict = true; saved = String(r.json.error || 'This campaign was saved from elsewhere. Reload the page.');
        } else if (r.status === 401) {
          saved = 'Your sign-in has ended. Sign in to the dashboard, then try again.';
        } else saved = r.json && r.json.error ? String(r.json.error) : 'Could not save. Try again in a moment.';
        ctx.rerender(); ctx.announce(saved);
      }).catch(function () { busy = false; saved = 'Could not save. Check your connection and try again.'; ctx.rerender(); ctx.announce(saved); });
    });
  }

  /* one record per Copy or CSV of a table that holds personal details. Resolves true
     only when the server wrote the record; the page then exports. */
  function logExport(kind, rows, table) {
    return fetch(BASE + '/export-log', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: JSON_HEAD, body: JSON.stringify({ kind: kind, rows: rows, table: table || 'creators' })
    }).then(function (res) { return res.ok; }).catch(function () { return false; });
  }

  /* ---------------- applicants: full details, team only ---------------- */
  var CHOICE_WORD = { accept: 'Confirmed', optional: 'Optional (backup)', reject: 'Rejected', none: 'Not decided' };
  var CHANGE_WORD = { requested: 'Requested', accepted: 'Confirmed change', declined: 'Declined by brand', countered: 'Brand chose another time', withdrawn: 'Withdrawn' };
  var AP_COLS = [
    ['submitted', 'Submission time'], ['brandChoice', "Brand's choice"], ['status', 'Status'], ['fullName', 'Full name'], ['nationality', 'Nationality'],
    ['gender', 'Gender'], ['email', 'Email address'], ['phone', 'Phone'], ['kakao', 'Kakao ID'], ['instagram', 'Instagram'], ['followers', 'Instagram followers'],
    ['tiktok', 'TikTok'], ['tiktokFollowers', 'TikTok followers'], ['youtube', 'YouTube'], ['youtubeSubscribers', 'YouTube subscribers'], ['otherSns', 'Other SNS'], ['contentTypes', 'Type of content'], ['preferred', 'Preferred visit'],
    ['usage', 'Secondary usage'], ['sent', 'Sent to brand'], ['visitSlot', 'Visit time (set)'], ['slotChange', 'Change request']
  ];
  /* on screen the handle leads (sticky) and the actions sit beside it; Copy and CSV use AP_COLS */
  var AP_FIRST = ['brandChoice', 'status', 'visitSlot', 'slotChange', 'followers'];
  var AP_SHOWN = AP_FIRST.map(function (k) { return AP_COLS.filter(function (c) { return c[0] === k; })[0]; })
    .concat(AP_COLS.filter(function (c) { return c[0] !== 'instagram' && AP_FIRST.indexOf(c[0]) === -1; }));
  /* ---- creator details the team may fill in or correct (approvers only; the server checks) ----
     [table column, server field, label, is a count]. Saved beside the creator's own answers. */
  var TEAM_FIELDS = [
    ['followers', 'instagramFollowers', 'Instagram followers', true], ['tiktok', 'tiktok', 'TikTok handle', false],
    ['tiktokFollowers', 'tiktokFollowers', 'TikTok followers', true], ['youtube', 'youtube', 'YouTube handle', false],
    ['youtubeSubscribers', 'youtubeSubscribers', 'YouTube subscribers', true]
  ];
  function byTeam(r, field) { return (r.teamFields || []).indexOf(field) !== -1; }
  function teamMark(r, column) {
    var f = TEAM_FIELDS.filter(function (x) { return x[0] === column; })[0];
    return f && byTeam(r, f[1]) ? ' <span class="muted">added by team</span>' : '';
  }
  /* what the form starts with: the value on screen */
  function teamStart(r) {
    var out = {};
    TEAM_FIELDS.forEach(function (f) { out[f[1]] = apCell(r, f[0]); });
    return out;
  }
  /* only what was changed is sent; emptying a team value takes it away again */
  function teamChanges(r, draft) {
    var start = teamStart(r), fields = {};
    for (var i = 0; i < TEAM_FIELDS.length; i++) {
      var key = TEAM_FIELDS[i][1], v = String(draft[key] == null ? '' : draft[key]).trim();
      if (v === start[key]) continue;
      if (!v) { if (byTeam(r, key)) fields[key] = null; continue; }
      if (TEAM_FIELDS[i][3]) {
        var n = v.replace(/[,\s]/g, '');
        if (!/^\d{1,10}$/.test(n) || Number(n) > 1e9) return { error: TEAM_FIELDS[i][2] + ': enter a whole number.' };
        fields[key] = Number(n);
      } else fields[key] = v;
    }
    return { fields: fields };
  }
  function editRow() { return ap.editing ? ap.rows.filter(function (r) { return r.id === ap.editing; })[0] : null; }
  function teamForm(esc) {
    var r = editRow();
    if (!r) return '';
    return '<div class="panel2" role="group" aria-labelledby="tdH"><h3 id="tdH">Creator details: ' + esc(r.instagram || r.fullName || 'applicant') + '</h3>' +
      '<p class="muted">Saved as added by the team. The creator\'s own answer is kept. Nobody is emailed. Leave a box unchanged to keep it; empty a team-added value to remove it.</p>' +
      '<div class="row" style="margin-top:8px">' + TEAM_FIELDS.map(function (f) {
        return '<label>' + esc(f[2]) + '<br><input class="input" type="text" data-td="' + f[1] + '" maxlength="200" autocomplete="off"' + (f[3] ? ' inputmode="numeric"' : '') + ' value="' + esc(ap.draft[f[1]]) + '"></label>';
      }).join('') + '</div><div class="row" style="margin-top:8px"><button type="button" class="btn primary" id="tdSave"' + (ap.busy ? ' disabled' : '') + '>Save details</button>' +
      '<button type="button" class="btn" id="tdCancel"' + (ap.busy ? ' disabled' : '') + '>Cancel</button></div></div>';
  }
  function apCell(r, k) {
    if (k === 'submitted') return String(r.submitted || '').slice(0, 16).replace('T', ' ');
    if (k === 'brandChoice') return CHOICE_WORD[r.brandChoice] || CHOICE_WORD.none;
    if (k === 'followers') return r.followers || byTeam(r, 'instagramFollowers') ? String(r.followers) : '';
    if (k === 'tiktokFollowers' || k === 'youtubeSubscribers') return r[k] > 0 || (r[k] === 0 && byTeam(r, k)) ? String(r[k]) : '';
    if (k === 'preferred' && r.visitDate) return r.visitDate + (r.visitTime ? ' ' + r.visitTime : '') + ' (booked)';
    if (k === 'preferred') return r.preferredDate ? r.preferredDate + (r.preferredTime ? ' ' + r.preferredTime : '') : '';
    if (k === 'usage') return r.secondaryUsage === true ? 'Agreed' : r.secondaryUsage === false ? 'Not agreed' : 'Not asked';
    if (k === 'sent') return r.sent ? 'Yes' : 'No';
    if (k === 'visitSlot' && !r.slot && r.heldSlot) return r.heldSlot.replace('T', ' ') + ' KST (' + (r.heldState === 'reopened' ? 'held (list reopened)' : 'held (brand has not accepted yet)') + ')';
    if (k === 'visitSlot') return r.slot ? r.slot.replace('T', ' ') + ' KST (' + (r.slotBy === 'staff' ? 'by staff' : r.slotBy === 'brand' ? 'by brand' : 'source unknown') + answerWord(r) + ')' : '';
    if (k === 'slotChange') return r.change ? (CHANGE_WORD[r.change.status] || r.change.status) + ' (' + (r.change.source === 'creator' ? 'creator' : 'team') + ')' + (r.changes.length > 1 ? ', ' + r.changes.length + ' in all' : '') : '';
    return String(r[k] == null ? '' : r[k]);
  }
  /* where the brand stands on a time the team set (research/pm-next/247) */
  function answerWord(r) {
    return r.slotState === 'brand_accepted' ? ', accepted by brand' : r.slotState === 'awaiting_brand' ? ', waiting for brand' : r.slotState === 'agreed' ? ', confirmed'
      : r.slotState === 'brand_requested' ? ', brand requested change' : '';
  }
  function when(iso, esc) {
    var d = new Date(iso);
    return isNaN(d) ? '' : esc(d.toLocaleString('en-GB', { timeZone: 'Asia/Seoul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  }

  /* the brand's picks, among the creators on its list */
  var APPROVED = ['approved', 'done', 'confirmed'];
  function picks(choice) { return ap.rows.filter(function (r) { return r.sent && r.brandChoice === choice; }); }
  var isPick = function (r) { return r.sent && (r.brandChoice === 'accept' || r.brandChoice === 'optional'); };
  function shownRows() {
    return ap.rows.filter(function (r) { return ap.filter === 'sent' ? r.sent : ap.filter === 'picked' ? isPick(r) : true; });
  }
  /* the brand link, written out, with its own copy button (a fresh click, so the browser allows it) */
  function linkLine(esc) {
    if (!ap.link) return '';
    return '<div class="row" style="margin-top:8px"><input type="text" readonly id="blUrl" aria-label="Brand link" value="' + esc(ap.link) + '" class="input" style="flex:1;min-width:220px">' +
      '<button type="button" class="btn" id="blUrlCopy">Copy</button></div><p class="muted" role="status" id="blUrlNote">' + esc(ap.linkNote) + '</p>';
  }

  /* which brand link this campaign is on, whether the brand can see it, and the buttons that change that */
  function linkBox(ctx, s) {
    var esc = ctx.esc;
    if (!s.hasLink) {
      var opts = (s.joinable || []).map(function (o) {
        return '<option value="' + esc(o.linkId) + '">' + (o.sameBrand === false ? esc(o.brand || 'No brand name') + ' · ' : '') + esc(o.label) + ' (' + (o.campaigns | 0) + (o.campaigns === 1 ? ' campaign' : ' campaigns') + ')</option>';
      }).join('');
      /* when this brand already has a link, adding to it is the main choice */
      var same = (s.joinable || []).some(function (o) { return o.sameBrand === true; }), off = ap.busy ? ' disabled' : '';
      var create = '<button type="button" class="btn" id="blCreate"' + off + '>' + (same ? 'Create a separate link' : 'Create a brand link for this campaign') + '</button>';
      var join = opts ? '<select id="blJoinSel" class="input" aria-label="Brand link to add this campaign to">' + opts + '</select><button type="button" class="btn' + (same ? ' primary' : '') + '" id="blJoin"' + off + '>Add to that link</button>' : '';
      return '<p>This campaign is not on a brand link yet. ' + (same ? 'This brand already has one: add the campaign to it and the brand keeps a single link. ' : '') + 'A campaign is locked for the brand until you open it.</p>' +
        '<div class="row" style="margin-top:8px">' + (same ? join + create : create + join) + '</div>';
    }
    var members = (s.members || []).map(function (m) {
      return '<li><div><strong>' + esc(m.name) + '</strong>' + (m.primary ? ' <span class="muted">(first campaign)</span>' : '') + '</div><div class="side"><span class="pill">' + (m.open ? 'Open' : 'Locked') + '</span></div></li>';
    }).join('');
    return '<p><strong>This campaign is ' + (s.open ? 'OPEN: the brand can see it.' : 'LOCKED: the brand sees only "This page is locked".') + '</strong>' +
      (s.linkActive ? '' : ' The link itself is turned off or has expired; regenerate it in Setup, Partners.') + '</p>' +
      '<ul class="list" aria-label="Campaigns on this brand link">' + members + '</ul>' +
      ((s.members || []).length === 1 ? '<p class="muted">To show this and another campaign of the brand on one link, open <a class="link" href="/#/settings/partners">Setup, Partners, Brand campaign links</a>, then press Move.</p>' : '') +
      '<div class="row" style="margin-top:8px"><button type="button" class="btn" id="blToggle" data-open="' + (s.open ? '0' : '1') + '"' + (ap.busy ? ' disabled' : '') + '>' + (s.open ? 'Lock this campaign' : 'Open this campaign for the brand') + '</button>' +
      '<button type="button" class="btn" id="blCopy"' + (ap.busy || !s.linkActive ? ' disabled' : '') + '>Copy brand link</button>' +
      '<button type="button" class="btn" id="blRegen"' + (ap.busy ? ' disabled' : '') + '>Regenerate link</button>' +
      (s.primary ? '' : '<button type="button" class="btn" id="blLeave"' + (ap.busy ? ' disabled' : '') + '>Take off this link</button>') + '</div>' + linkLine(esc);
  }

  /* the brand sent more Confirmed than the places: a visible badge for the team (numbers come from the server).
     Nobody is emailed because of it. The team can reject from its own end in the applicants table below; Reject there
     emails the creator, the same as everywhere on that table. */
  function overPickHtml(s, esc) {
    var o = s && s.overPick;
    if (!o || !(o.over > 0)) return '';
    return '<p class="note" id="overPick" style="margin-top:8px"><span class="pill" style="font-variant-numeric:tabular-nums">Brand over-picked: ' + (o.accept | 0) + ' of ' + (o.headcount | 0) + ' (+' + (o.over | 0) + ')</span> ' +
      'Nobody has been emailed. To release some, <a class="link" href="#applicants-top" data-go-applicants="1">reject them in the applicants table</a> (Reject emails the creator).</p>';
  }

  function brandPanel(ctx) {
    var esc = ctx.esc, s = ctx.data.selection;
    if (!s) return '<div class="panel2"><p class="muted">The brand link state could not be read.</p></div>';
    var out = linkBox(ctx, s);
    if (!s.hasLink) return '<div class="panel2">' + out + '</div>';
    out += '<div class="divider"></div>';
    if (!s.hasSnapshot) out += '<p>Nothing has been sent to the brand for this campaign. Load applicants, then press "Send to brand" (usually more than the places). No names or contact details are shown to the brand.</p>';
    else {
      out += '<p><strong>' + (s.sentCount | 0) + ' sent to the brand</strong> for ' + (ctx.data.campaign.headcount | 0) + ((ctx.data.campaign.headcount | 0) === 1 ? ' place' : ' places') + '. List updated ' + when(s.snapshotAt, esc) + ' (Korea time). The brand\'s choice is a recommendation. Creators Vively has approved count as Confirmed. Sending and removing email nobody.</p>' +
        '<p style="margin-top:8px"><strong>' + (s.state === 'open' ? 'The brand has not sent its selection yet.' : s.state === 'sent' ? 'The brand sent its selection on ' + when(s.sentAt, esc) + ' (Korea time). It is locked.'
          : 'The brand asked to change its selection' + (s.changeRequestedAt ? ' on ' + when(s.changeRequestedAt, esc) : '') + '. It is locked until you reopen it.') + '</strong></p>' +
        overPickHtml(s, esc) +
        (s.state !== 'open' ? '<div class="row"><button type="button" class="btn" id="apReopen"' + (ap.busy ? ' disabled' : '') + '>Reopen for brand</button></div>' : '');
    }
    if (s.hasSnapshot && s.tiktokData && (s.tiktokData.total | 0) > 0) {
      out += '<p class="muted">TikTok data: ' + (s.tiktokData.withHandle | 0) + ' of ' + (s.tiktokData.total | 0) + ' creators have a handle, ' + (s.tiktokData.withFollowers | 0) + ' have a follower count.</p>';
    }
    if (ap.state === 'ready' && s.hasSnapshot) {
      var names = function (list) { return list.length ? list.map(function (r) { return esc(r.instagram || r.fullName || 'applicant'); }).join(', ') : 'none'; };
      var yes = picks('accept'), maybe = picks('optional');
      out += '<div style="margin-top:12px"><p><strong>' + (s.state === 'open' ? 'Brand draft, not sent yet' : 'Brand picked') + ': Confirmed (' + yes.length + ')</strong> ' + names(yes) + '</p>' +
        '<p><strong>Optional (' + maybe.length + ')</strong> ' + names(maybe) + '</p></div>';
    }
    return '<div class="panel2">' + out + '</div>';
  }

  /* Approve and Reject use the Website section's own route (approvers only, the server checks). An
     account that may not decide sees the status and a link to the application page. */
  function approveCell(r, esc) {
    if (r.status === 'withdrawn' || r.status === 'done' || !/^[a-f0-9]{24}$/.test(r.id || '')) return r.status === 'done' ? 'Done' : '–';
    var was = r.status === 'approved' ? 'Approved' : r.status === 'rejected' ? 'Rejected' : '';
    if (!(wl.edit && wl.approver)) return was || '<a class="link" href="/#/website/application/' + esc(r.id) + '" target="_blank" rel="noopener">Open application</a>';
    var btn = function (d, label) { return '<button type="button" class="btn" data-decide="' + d + '" data-id="' + esc(r.id) + '" data-status="' + esc(r.status) + '"' + (ap.busy ? ' disabled' : '') + '>' + label + '</button>'; };
    return '<div class="row">' + (was ? '<span class="pill">' + was + '</span>' : '') + '' + (r.status === 'approved' ? '' : btn('approved', 'Approve')) + (r.status === 'rejected' ? '' : btn('rejected', 'Reject')) + '</div>';
  }

  /* the website listing: what is public now, and the actions the website already has */
  function listingBox(ctx) {
    var esc = ctx.esc, wid = (ctx.data.campaign || {}).websiteCampaignId;
    var head = '<h3>Website listing</h3>';
    var edit = '<a class="btn" href="/#/website/edit/' + esc(wid) + '">Edit website listing</a>';
    if (wl.state !== 'ok') return '<div class="panel2">' + head + '<p class="muted" role="status">' + esc(wl.state === 'err' ? wl.msg : 'Loading the website listing.') + '</p><div class="row">' + edit + '</div></div>';
    var l = wl.listing, f = l.fields || {};
    var state = String(l.state || '').replace(/_/g, ' ') + (l.hidden ? ', hidden' : '') + (l.paused ? ', applications paused' : l.closed ? ', applications closed' : '');
    var facts = [['Title', f.title], ['Brand', f.brand], ['State', state], ['Deadline', String(f.deadline || '').slice(0, 10)], ['Spots', f.spots], ['Type', f.experienceType], ['Location', f.location], ['Platform', f.platform]]
      .filter(function (x) { return x[1] !== undefined && x[1] !== null && x[1] !== ''; })
      .map(function (x) { return '<li><div><span class="muted">' + x[0] + '</span> ' + esc(String(x[1])) + '</div></li>'; }).join('');
    var buttons = edit;
    if (wl.edit && l.state === 'live' && !l.paused) buttons += '<button type="button" class="btn" data-listing="pause">Pause applications</button>';
    if (wl.edit && wl.approver && l.state === 'live' && l.paused) buttons += '<button type="button" class="btn primary" data-listing="resume">Resume applications</button>';
    if (wl.edit && l.state === 'live' && l.closed && !l.hidden) buttons += '<button type="button" class="btn" data-listing="hide">Hide from website</button>';
    if (wl.edit && (l.state === 'live' || l.state === 'hidden')) buttons += '<button type="button" class="btn" data-listing="unpublish">Take off the website (stops applications)</button>';
    return '<div class="panel2">' + head + '<ul class="list">' + facts + '</ul>' + (f.description ? '<details><summary>Description</summary><p style="white-space:pre-wrap">' + esc(f.description) + '</p></details>' : '') +
      (l.revision ? '<p><strong>A change is waiting:</strong> ' + esc(String(l.revision.kind) + ', ' + String(l.revision.state).replace(/_/g, ' ')) + '.</p>' : '') +
      '<div class="row" style="margin-top:8px">' + buttons + '</div><p class="muted">Edits to a live campaign wait for approval. Pause applications closes sign-ups and keeps the page up.</p>' +
      (wl.msg ? '<p role="status">' + esc(wl.msg) + '</p>' : '') + '</div>';
  }

  function loadListing(ctx, wid) {
    wl = { state: 'loading', wid: wid, listing: null, edit: false, approver: false, msg: wl.wid === wid ? wl.msg : '' };
    var mine = wl;
    Promise.all([getJson('/api/website/status'), getJson('/api/website/campaign?fresh=1&id=' + encodeURIComponent(wid))]).then(function (r) {
      if (wl !== mine) return;
      mine.edit = r[0].json.edit === 'on'; mine.approver = r[0].json.approver === true;
      if (r[1].status === 200 && r[1].json.ok && r[1].json.data) { mine.listing = r[1].json.data; mine.state = 'ok'; }
      else { mine.state = 'err'; mine.msg = failText(r[1], 'The website listing could not be loaded.'); }
      ctx.rerender();
    }).catch(function () { if (wl !== mine) return; mine.state = 'err'; mine.msg = 'The website listing could not be loaded.'; ctx.rerender(); });
  }

  function listBar(ctx) {
    var s = ctx.data.selection || {}, locked = s.state && s.state !== 'open';
    var n = Object.keys(ap.picked).length, off = ap.busy || locked || !n ? ' disabled' : '';
    var tab = function (k, label) { return '<button type="button" class="btn" data-apfilter="' + k + '" aria-pressed="' + (ap.filter === k) + '">' + label + '</button>'; };
    return '<p class="note">Send to brand and Remove only change the brand list: no email, no change on the website. <strong>Approve emails the creator immediately.</strong> After approving, press Reload applicants.' +
      (locked ? ' <strong>The brand has sent its selection: press Reopen for brand before changing the list.</strong>' : '') + '</p>' +
      '<div class="tools"><div class="seg filters" role="group" aria-label="Show">' + tab('all', 'All ' + ap.rows.length) + tab('sent', 'Sent to brand ' + ap.rows.filter(function (r) { return r.sent; }).length) + tab('picked', 'Brand picked ' + ap.rows.filter(isPick).length) + '</div>' +
      '<div class="row"><button type="button" class="btn" id="apAll">Select all shown</button><button type="button" class="btn primary" id="apSend"' + off + '>Send selected to brand (' + n + ')</button>' +
      '<button type="button" class="btn" id="apUnsend"' + off + '>Remove selected</button></div></div>';
  }

  function listCell(ctx, r) {
    var s = ctx.data.selection || {}, locked = s.state && s.state !== 'open', esc = ctx.esc;
    if (!r.sent && !r.canSend) return '–';
    return '<button type="button" class="btn" data-send="' + (r.sent ? '0' : '1') + '" data-id="' + esc(r.id) + '"' + (ap.busy || locked ? ' disabled' : '') + '>' + (r.sent ? 'Remove' : 'Send to brand') + '</button>';
  }

  /* ---- Invite message: the standard text for the creator group chat ----------------
     Built in the browser from the website listing this page already loaded (see invite-message.js).
     Nothing is sent or saved from here: the team copies the text and pastes it themselves.
     The text is put into a read-only box as a value, never as HTML. English only for now. */
  /* the builder is its own small script (pure text, no requests). It is asked for here, on the team door only, and the panel redraws once it is in. */
  var inviteAsked = false, inviteFailed = false;
  function askInvite(ctx) {
    if (inviteAsked || window.VivelyInvite || typeof document === 'undefined' || !document.createElement || !document.head) return;
    inviteAsked = true;
    var s = document.createElement('script'); s.src = '/invite-message.js';
    s.onload = function () { ctx.rerender(); };
    s.onerror = function () { inviteFailed = true; ctx.rerender(); };
    document.head.appendChild(s);
  }
  function inviteBox(ctx) {
    var esc = ctx.esc, wid = (ctx.data.campaign || {}).websiteCampaignId;
    var head = '<div class="panel2" id="invitePanel" aria-labelledby="h-invite"><h3 id="h-invite">Invite message</h3>';
    if (!wid) return head + '<p class="muted">Choose the website campaign on the Edit tab first. The message is built from its listing.</p></div>';
    if (wl.state !== 'ok' || wl.wid !== wid) return head + '<p class="muted" role="status">' + esc(wl.state === 'err' ? wl.msg : 'Loading the website listing.') + '</p></div>';
    if (!window.VivelyInvite && inviteFailed) return head + '<p class="muted" role="status">The invite message script did not load. Reload the page.</p></div>';
    if (!window.VivelyInvite) { askInvite(ctx); return head + '<p class="muted" role="status">Loading the message.</p></div>'; }
    return head + '<p class="muted">Copy this into the creator group chat. Nothing is sent from here. English only for now.</p>' +
      '<div class="note" id="inviteWarn" hidden style="border-left:3px solid var(--danger);padding:4px 0 4px 10px;color:var(--text);font-weight:500"></div>' +
      '<div class="field"><label for="inviteText">Message (read only)</label><textarea id="inviteText" readonly rows="20" style="min-height:380px;resize:vertical"></textarea></div>' +
      '<ul class="muted" id="inviteMissing" aria-label="Left out of the message"></ul>' +
      '<div class="row"><button type="button" class="btn primary" id="inviteCopy" style="min-height:44px;min-width:44px;padding:0 16px">Copy message</button>' +
      '<span class="muted" id="inviteState" role="status" aria-live="polite"></span></div></div>';
  }
  function bindInvite(root, ctx) {
    var ta = root.querySelector('#inviteText');
    if (!ta || !window.VivelyInvite) return;
    var wid = (ctx.data.campaign || {}).websiteCampaignId;
    var r = window.VivelyInvite.build(wl.listing, wid);
    ta.value = r.text;
    var warn = root.querySelector('#inviteWarn');
    if (r.warnings.length) { warn.textContent = r.warnings.join('. ') + '.'; warn.hidden = false; warn.setAttribute('role', 'alert'); }
    var ul = root.querySelector('#inviteMissing');
    r.missing.forEach(function (m) { var li = document.createElement('li'); li.textContent = m; ul.appendChild(li); });
    ul.hidden = !r.missing.length;
    var state = root.querySelector('#inviteState');
    var say = function (m) { state.textContent = m; };
    var btn = root.querySelector('#inviteCopy');
    btn.addEventListener('click', function () {
      var fallback = function () {
        try { ta.focus(); ta.select(); ta.setSelectionRange(0, ta.value.length); if (document.execCommand && document.execCommand('copy')) return say('Copied'); } catch (e) { /* fall through */ }
        say('Could not copy automatically. The text is selected: press Ctrl+C (Cmd+C on Mac).');
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(ta.value).then(function () { say('Copied'); }, fallback);
      else fallback();
    });
  }

  /* ---- the creator's own visit time and its change requests (research/pm-next/236) ----
     Staff set the time (shown as set by staff) or raise / withdraw a change request. The BRAND answers a request on its own
     page; the team cannot decide it. Nothing here emails anyone. */
  function canSlot(r) { return !!(wl.edit && r.handle && r.sent && r.brandChoice === 'accept'); }
  /* why the time buttons are not there: say so, instead of showing nothing */
  function slotWhy(r) {
    if (!wl.edit) return 'You need edit access to change visit times.';
    if (!r.handle) return 'No Instagram handle on this application.';
    if (!r.sent) return 'Send this creator to the brand first. The brand sets the visit time.';
    if (r.brandChoice !== 'accept') return 'The brand has not accepted this creator yet.';
    return '';
  }
  function slotCell(r, esc) {
    var text = apCell(r, 'visitSlot'), when = r.slotAt ? 'Set ' + String(r.slotAt).slice(0, 16).replace('T', ' ') + ' UTC' + (r.slotBy ? ' by ' + r.slotBy : '') : '';
    var btn = function (act, label) { return '<button type="button" class="btn" data-slot-act="' + act + '" data-id="' + esc(r.id) + '"' + (ap.busy ? ' disabled' : '') + '>' + label + '</button>'; };
    var held = !r.slot && r.heldSlot;
    var asked = r.slot && r.slotState === 'brand_requested' && r.slotProposed
      ? '<div class="creator-status-text" data-brand-requested role="status">Brand requested change: ' + esc(r.slotProposed.replace('T', ' ')) + ' KST (pending)</div>' +
        (canSlot(r) ? btn('accept', 'Accept ' + esc(r.slotProposed.slice(5).replace('T', ' '))) + ' <span class="muted">or Change time to propose another</span>' : '') : '';
    return (text ? '<span' + (held ? ' class="muted" data-held-slot="' + esc(r.heldState) + '"' : '') + ' title="' + esc(when || text) + '">' + esc(text) + '</span>' : '<span class="muted">' + (canSlot(r) ? 'No time set' : '–') + '</span>') +
      (!canSlot(r) ? ' <span class="muted" data-slot-why>' + esc(slotWhy(r)) + '</span>' : '') +
      (canSlot(r) ? ' ' + btn('set', r.slot ? 'Change time' : 'Set time') : '') + asked;
  }
  function changeCell(r, esc) {
    var c = r.change;
    var btn = function (act, label) { return '<button type="button" class="btn" data-slot-act="' + act + '" data-id="' + esc(r.id) + '"' + (ap.busy ? ' disabled' : '') + '>' + label + '</button>'; };
    var out = c ? '<span class="creator-status-text" data-change-status="' + esc(c.status) + '">' + esc(apCell(r, 'slotChange')) + '</span>' : '';
    if (c && (c.status === 'accepted' || c.status === 'countered')) {
      /* the brand's answer lives in the dashboard until an approver puts it on the creator's application */
      out += c.syncedAt ? ' <span class="muted" data-synced>Creator updated</span>'
        : ' <span class="pill" data-unsynced>Creator not updated</span>' + (wl.edit && wl.approver && r.id ? ' ' + btn('sync', 'Update creator') : '');
    }
    if (c && c.status === 'requested') out += ' ' + btn('withdraw', 'Withdraw');
    else if (canSlot(r) && r.slot) out += ' ' + btn('raise', 'Creator unavailable / request change');
    else if (!canSlot(r) && r.slot) out += ' <span class="muted" data-slot-why>' + esc(slotWhy(r)) + '</span>';
    return out || '<span class="muted">–</span>';
  }
  function slotRow() { return ap.slotId ? ap.rows.filter(function (r) { return r.id === ap.slotId; })[0] : null; }
  function slotForm(esc) {
    var r = slotRow();
    if (!r || !ap.slotMode) return '';
    var who = esc(r.instagram || r.handle || 'creator'), d = ap.slotDraft;
    var field = function (label, html) { return '<label>' + label + '<br>' + html + '</label>'; };
    var dt = function (key) { return '<input class="input" type="datetime-local" data-sl="' + key + '" value="' + esc(d[key] || '') + '">'; };
    var body;
    if (ap.slotMode === 'set') {
      body = '<p class="muted">Korea time. Saved to the brand\'s schedule for this creator and shown as set by staff. Nobody is emailed. If this creator is approved later, the approval email carries this time.</p>' +
        '<div class="row" style="margin-top:8px">' + field('Visit date and time (KST)', dt('slot')) + field('Note (optional, kept in the log)', '<input class="input" type="text" data-sl="reason" maxlength="300" autocomplete="off" value="' + esc(d.reason || '') + '">') + '</div>';
    } else {
      body = '<p class="muted">The brand sees that a change was requested, who asked and the proposed time, never the reason: the reason stays with the team. The brand answers (accept, decline or propose another time) and its answer is final. The proposed time must be at least one day ahead. Nobody is emailed from here: tell the creator yourself.</p>' +
        '<div class="row" style="margin-top:8px">' + field('Who asked', '<select class="input" data-sl="source"><option value="creator"' + (d.source !== 'staff' ? ' selected' : '') + '>The creator (email or My Page)</option><option value="staff"' + (d.source === 'staff' ? ' selected' : '') + '>The Vively team</option></select>') +
        field('Reason', '<input class="input" type="text" data-sl="reason" maxlength="300" autocomplete="off" value="' + esc(d.reason || '') + '">') + field('Proposed new time (optional, KST)', dt('proposed')) + '</div>';
    }
    return '<div class="panel2" role="group" aria-labelledby="slH"><h3 id="slH">' + (ap.slotMode === 'set' ? 'Visit time' : 'Creator unavailable: ask the brand for a different time') + ': ' + who + '</h3>' + body +
      '<div class="row" style="margin-top:8px"><button type="button" class="btn primary" id="slSave"' + (ap.busy ? ' disabled' : '') + '>' + (ap.slotMode === 'set' ? 'Save time' : 'Send request to brand page') + '</button>' +
      '<button type="button" class="btn" id="slCancel"' + (ap.busy ? ' disabled' : '') + '>Cancel</button></div></div>';
  }

  function applicantsHtml(ctx) {
    var esc = ctx.esc, data = ctx.data, linked = !!(data.campaign && data.campaign.websiteCampaignId);
    if (!apTried) { apTried = true; if (ap.state === 'idle' && linked) apRestore(ctx, data.campaign.websiteCampaignId); }
    var ready = ap.state === 'ready';
    var shownMsg = ap.msg || (ready && ap.loadedAt ? 'Loaded ' + apTime(ap.loadedAt) + ' in this tab. Reload applicants for fresh data.' : '');
    var head = '<div class="ch wrap" id="applicants-top"><div><h2>Applicants</h2><p class="muted" id="apMsg" role="status">' + esc(shownMsg || (ready ? 'Team only.' : 'Team only. Full details, read from the website on request. No names or contact details are shown to the brand.')) + '</p></div>' +
      '<div class="row"><button type="button" class="btn" id="apLoad"' + (!linked || ap.busy ? ' disabled' : '') + '>' + (ready ? 'Reload applicants' : 'Load applicants') + '</button>' +
      '<button type="button" class="btn" id="apRefresh"' + (!linked || ap.busy ? ' disabled' : '') + '>Check brand list statuses</button>' +
      (ready ? '<button type="button" class="btn" id="apCopy">' + ctx.icon('copy') + 'Copy table</button><button type="button" class="btn" id="apCsv">' + ctx.icon('down') + 'Download CSV</button>' : '') + '</div></div>';
    var note = linked ? '' : '<p class="note">Choose the website campaign on the Edit tab first. Applicants are read from it.</p>';
    var table = '', back = linked ? '<p><a class="link" href="/#/website/campaigns">Back to website campaigns</a></p>' : '';
    if (ready) {
      table = ap.rows.length ? listBar(ctx) + teamForm(esc) + slotForm(esc) + '<div class="scroll creator-scroll cards" role="region" tabindex="0" aria-label="Applicants"><table class="creator-db"><thead><tr>' +
        '<th scope="col" class="pin">Instagram</th><th scope="col">Brand list</th><th scope="col">Approve / Reject (emails now)</th>' +
        AP_SHOWN.map(function (c) { return '<th scope="col">' + esc(c[1]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        shownRows().map(function (r) {
          var u = ctx.safeUrl(r.igUrl), who = r.instagram || u;
          var td = function (c, html, cls) { return '<td role="cell" data-label="' + esc(c) + '"' + (cls ? ' class="' + cls + '"' : '') + '>' + html + '</td>'; };
          return '<tr role="row"' + (open[r.id] ? ' class="open"' : '') + '><td role="cell" class="pin first"><span class="who-cell"><label class="check-hit"><input type="checkbox" data-sel="' + esc(r.id) + '" aria-label="' + esc('Select ' + (r.instagram || r.fullName || 'applicant')) + '"' + (ap.picked[r.id] ? ' checked' : '') + '></label>' +
            (u ? '<a class="link" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer" title="' + esc(who) + '"><span class="t">' + esc(who) + '</span>' + ctx.icon('ext') + '</a>'
              : '<span class="t">' + esc(r.instagram || r.fullName || '–') + '</span>') + '<button type="button" class="btn morebtn" data-more="' + esc(r.id) + '" aria-expanded="' + !!open[r.id] + '">Details</button></span></td>' +
            td('Brand list', listCell(ctx, r), 'act') + td('Approve / Reject (emails now)', approveCell(r, esc), 'act') + AP_SHOWN.map(function (c) {
            var k = c[0], v = apCell(r, k), more = AP_FIRST.indexOf(k) === -1 ? 'more' : '';
            if (k === 'otherSns' || k === 'contentTypes') return td(c[1], '<span class="t long" title="' + esc(v) + '">' + esc(v || '–') + '</span>', more);
            if (k === 'visitSlot') return td(c[1], slotCell(r, esc), more);
            if (k === 'slotChange') return td(c[1], changeCell(r, esc), more);
            if (k === 'brandChoice') return td(c[1], '<span class="creator-status-text" data-status="' + esc(r.brandChoice || 'none') + '">' + esc(v) + '</span>', more);
            var html = esc(v || '–') + teamMark(r, k);
            if (k === 'followers' && wl.edit && wl.approver && r.id) html += ' <button type="button" class="btn" data-team="' + esc(r.id) + '" aria-label="' + esc('Edit follower numbers and handles of ' + (r.instagram || r.fullName || 'applicant')) + '">Edit</button>';
            return td(c[1], html, more);
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>' + (ap.truncated ? '<p class="muted" style="margin-top:8px">Only the first 500 applicants are shown.</p>' : '')
        : '<div class="inset"><strong>No applicants yet</strong><span class="muted">Applications appear here once creators apply on the website.</span></div>';
    }
    return '<section class="card" lang="en" aria-labelledby="h-applicants">' + back + head.replace('<h2>', '<h2 id="h-applicants">') + note + table + (linked ? listingBox(ctx) : '') + inviteBox(ctx) + brandPanel(ctx) + '</section>';
  }

  /* the team payload carries the brand link's state; ask again after a change. Only the two things that
     change are asked for (the short /summary route), not the whole campaign. */
  function refreshSummary(ctx) {
    return getJson(BASE + '/summary').then(function (r) {
      if (r.status === 200 && r.json.ok) { ctx.data.selection = r.json.selection || null; ctx.data.booked = r.json.booked || []; }
    }).catch(function () { /* keep what is shown */ });
  }
  /* an applicants answer already carries the same two things: use them and skip the extra request.
     Resolves at once when they came with it; asks for them when they did not. */
  function takeSummary(ctx, json) {
    if (json && json.selection !== undefined && Array.isArray(json.booked)) {
      ctx.data.selection = json.selection || null; ctx.data.booked = json.booked;
      return Promise.resolve();
    }
    return refreshSummary(ctx);
  }

  function failText(r, fallback) {
    if (r.status === 401) { apForget(); ap.rows = []; ap.state = 'idle'; return 'Your sign-in has ended. Sign in to the dashboard, then try again.'; }
    return r.json && r.json.error ? String(r.json.error) : fallback;
  }

  function matrix(ctx) {
    var head = AP_COLS.map(function (c) { return c[1]; });
    return [head].concat(ap.rows.map(function (r) { return AP_COLS.map(function (c) { return c[0] === 'instagram' ? (r.instagram || '') : apCell(r, c[0]); }); }))
      .map(function (line) { return line.map(ctx.safeCell); });
  }

  function bindApplicants(root, ctx) {
    bindInvite(root, ctx);
    var on = function (id, fn) { var el = root.querySelector(id); if (el) el.addEventListener('click', fn); };
    var done = function (msg) { ap.busy = false; ap.msg = msg; ctx.rerender(); ctx.announce(msg); };
    var all = function (sel, type, fn) { root.querySelectorAll(sel).forEach(function (el) { el.addEventListener(type, function (ev) { fn(el, ev); }); }); };
    /* Send to brand / Remove, for one row or for the selected rows */
    var sendList = function (ids, sent) {
      if (ap.busy || !ids.length) return;
      ap.busy = true; ap.msg = sent ? 'Sending to the brand list.' : 'Removing from the brand list.'; ctx.rerender();
      getJson(BASE + '/shortlist', { method: 'POST', headers: JSON_HEAD, body: JSON.stringify({ applicationIds: ids, sent: sent }) }).then(function (r) {
        if (r.status === 200 && r.json.ok) {
          var now = r.json.sentIds || [];
          ap.rows.forEach(function (x) { x.sent = now.indexOf(x.id) !== -1; });
          ap.picked = {}; apSave(wid);
          return refreshSummary(ctx).then(function () {
            done((sent ? 'Sent to the brand list: ' : 'Removed from the brand list: ') + (r.json.changed | 0) + (r.json.skipped ? '. Skipped ' + (r.json.skipped | 0) + ' (rejected, withdrawn or test)' : '') + '. Nobody was emailed.');
          });
        }
        return refreshSummary(ctx).then(function () { done(failText(r, 'The brand list could not be changed. Try again.')); });
      }).catch(function () { done('The brand list could not be changed. Check your connection and try again.'); });
    };
    var wid = (ctx.data.campaign || {}).websiteCampaignId || '';
    if (wid && (wl.state === 'idle' || wl.wid !== wid)) loadListing(ctx, wid);
    var post = function (url, body) { return getJson(url, { method: 'POST', headers: JSON_HEAD, body: JSON.stringify(body) }); };
    all('[data-go-applicants]', 'click', function (el, e) {
      if (e && e.preventDefault) e.preventDefault();
      var top = document.getElementById('applicants-top');
      if (top && top.scrollIntoView) top.scrollIntoView({ block: 'start' });
    });
    all('[data-decide]', 'click', function (el) {
      var decision = el.getAttribute('data-decide'), id = el.getAttribute('data-id'), was = el.getAttribute('data-status');
      if (ap.busy) return;
      if (!confirm(decision === 'approved' ? 'Approve this application? The creator is emailed immediately.'
        : 'Reject this application? The creator is emailed immediately.' + (was === 'approved' ? ' Any confirmed visit or delivery date is removed.' : ''))) return;
      ap.busy = true; ap.msg = 'Working.'; ctx.rerender();
      post('/api/website/person', { action: 'decide', applicationId: id, decision: decision, expectedStatus: was }).then(function (r) {
        if (!(r.status === 200 && r.json.ok)) return done(failText(r, 'Not done. Reload applicants and try again.'));
        var msg = !r.json.changed ? 'Nothing changed. No email was sent.' : (decision === 'approved' ? 'Approved. ' : 'Rejected. ') + (r.json.emailSent ? 'The creator was emailed.' : 'The email could NOT be sent. Contact the creator yourself.');
        return getJson(BASE + '/applicants').then(function (a) {
          var ok = a.status === 200 && a.json.ok && Array.isArray(a.json.rows);
          if (ok) { ap.rows = a.json.rows; ap.truncated = !!a.json.truncated; apSave(wid, a.json); } else apForget();
          return (ok ? takeSummary(ctx, a.json) : refreshSummary(ctx)).then(function () { done(msg); });
        });
      }).catch(function () { done('No answer. Reload applicants to see whether it was done.'); });
    });
    var slotReload = function (msg) {
      return getJson(BASE + '/applicants').then(function (a) {
        var ok = a.status === 200 && a.json.ok && Array.isArray(a.json.rows);
        if (ok) { ap.rows = a.json.rows; ap.truncated = !!a.json.truncated; apSave(wid, a.json); } else apForget();
        return (ok ? takeSummary(ctx, a.json) : refreshSummary(ctx)).then(function () { done(ok ? msg : msg + ' Press Reload applicants to update the table.'); });
      });
    };
    all('[data-slot-act]', 'click', function (el) {
      var act = el.getAttribute('data-slot-act'), id = el.getAttribute('data-id'), r = ap.rows.filter(function (x) { return x.id === id; })[0];
      if (ap.busy || !r) return;
      if (act === 'withdraw') {
        if (!r.change || !confirm('Withdraw this change request? The brand will no longer see it as open.')) return;
        ap.busy = true; ap.msg = 'Withdrawing.'; ctx.rerender();
        post(BASE + '/slot-change', { handle: r.handle, type: 'withdraw', id: r.change.id }).then(function (res) {
          if (!(res.status === 200 && res.json.ok)) return done(failText(res, 'Not withdrawn. Reload applicants and try again.'));
          return slotReload('Request withdrawn. Nobody was emailed.');
        }).catch(function () { done('No answer. Reload applicants to see whether it was done.'); });
        return;
      }
      if (act === 'accept') {
        /* accept the time the brand asked for: it becomes the visit time (state agreed). Names the proposal it saw. */
        if (!r.slot || r.slotState !== 'brand_requested' || !r.slotProposed) return;
        ap.busy = true; ap.msg = 'Accepting.'; ctx.rerender();
        post(BASE + '/visit-schedule', { handle: r.handle, slot: r.slotProposed, reason: 'Accepted the time the brand asked for', expect: r.slot, expectProposed: r.slotProposed }).then(function (res) {
          if (!(res.status === 200 && res.json.ok)) return done(failText(res, 'Not accepted. Reload applicants and try again.'));
          return slotReload('Brand time accepted. Nobody was emailed.');
        }).catch(function () { done('No answer. Reload applicants to see whether it was done.'); });
        return;
      }
      if (act === 'sync') {
        if (!confirm('Put the agreed visit time on the creator\'s My Page and reminders? The creator is NOT emailed: tell them yourself. It is refused if the creator holds a different time.')) return;
        ap.busy = true; ap.msg = 'Updating the creator.'; ctx.rerender();
        post('/api/website/person', { action: 'set-visit', applicationId: r.id }).then(function (res) {
          if (!(res.status === 200 && res.json.ok)) return done(failText(res, 'Not updated. Reload applicants and try again.'));
          return slotReload(res.json.changed ? 'The creator\'s visit time is updated. Nobody was emailed: tell them.' : 'The creator already holds this time.');
        }).catch(function () { done('No answer. Reload applicants to see whether it was done.'); });
        return;
      }
      ap.slotMode = act; ap.slotId = id; ap.msg = '';
      ap.slotDraft = act === 'set' ? { slot: r.slot || '', reason: '' } : { source: 'creator', reason: 'Creator unavailable at the set time', proposed: '' };
      ctx.rerender();
    });
    all('[data-sl]', 'input', function (el) { ap.slotDraft[el.getAttribute('data-sl')] = el.value; });
    all('[data-sl]', 'change', function (el) { ap.slotDraft[el.getAttribute('data-sl')] = el.value; });
    on('#slCancel', function () { ap.slotMode = ''; ap.slotId = ''; ap.slotDraft = {}; ctx.rerender(); });
    on('#slSave', function () {
      var r = slotRow(), d = ap.slotDraft, dtOk = function (v) { return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v || ''); };
      if (ap.busy || !r) return;
      var req;
      if (ap.slotMode === 'set') {
        if (!dtOk(d.slot)) return done('Choose a visit date and time.');
        req = post(BASE + '/visit-schedule', { handle: r.handle, slot: d.slot, reason: String(d.reason || '').slice(0, 300) });
      } else {
        if (!String(d.reason || '').trim() && !dtOk(d.proposed)) return done('Give a reason or a proposed time.');
        if (d.proposed && !dtOk(d.proposed)) return done('The proposed time is not valid.');
        req = post(BASE + '/slot-change', { handle: r.handle, type: 'raise', source: d.source === 'staff' ? 'staff' : 'creator', reason: String(d.reason || '').slice(0, 300), proposed: d.proposed || '' });
      }
      var setting = ap.slotMode === 'set';
      ap.busy = true; ap.msg = 'Saving.'; ctx.rerender();
      req.then(function (res) {
        if (!(res.status === 200 && res.json.ok)) return done(failText(res, 'Not saved. Reload applicants and try again.'));
        ap.slotMode = ''; ap.slotId = ''; ap.slotDraft = {};
        return slotReload(setting ? 'Visit time saved as set by staff. Nobody was emailed.' : 'Change request sent to the brand page. Nobody was emailed.');
      }).catch(function () { done('No answer. Reload applicants to see whether it was saved.'); });
    });
    all('[data-team]', 'click', function (el) {
      ap.editing = el.getAttribute('data-team');
      var r = editRow();
      ap.draft = r ? teamStart(r) : {};
      ap.msg = ''; ctx.rerender();
    });
    all('[data-td]', 'input', function (el) { ap.draft[el.getAttribute('data-td')] = el.value; });
    on('#tdCancel', function () { ap.editing = ''; ap.draft = {}; ctx.rerender(); });
    on('#tdSave', function () {
      var r = editRow();
      if (ap.busy || !r) return;
      var c = teamChanges(r, ap.draft);
      if (c.error) return done(c.error);
      if (!Object.keys(c.fields).length) { ap.editing = ''; return done('Nothing was changed.'); }
      ap.busy = true; ap.msg = 'Saving.'; ctx.rerender();
      post('/api/website/person', { action: 'team-details', applicationId: r.id, fields: c.fields }).then(function (res) {
        if (!(res.status === 200 && res.json.ok)) return done(failText(res, 'Not saved. Reload applicants and try again.'));
        ap.editing = ''; ap.draft = {};
        /* reading the applicants again also brings the brand list up to date */
        return getJson(BASE + '/applicants').then(function (a) {
          var fresh = a.status === 200 && a.json.ok && Array.isArray(a.json.rows);
          if (fresh) { ap.rows = a.json.rows; ap.truncated = !!a.json.truncated; apSave(wid, a.json); } else apForget();
          return (fresh ? takeSummary(ctx, a.json) : refreshSummary(ctx)).then(function () { done(fresh ? 'Saved. Nobody was emailed.' : 'Saved. Press Reload applicants to update the table and the brand list.'); });
        });
      }).catch(function () { done('No answer. Reload applicants to see whether it was saved.'); });
    });
    all('[data-listing]', 'click', function (el) {
      var act = el.getAttribute('data-listing');
      if (!confirm(act === 'pause' ? 'Pause applications? The website stops taking new applications right away. Applicants are kept.' : act === 'resume' ? 'Resume applications? The website takes applications again right away.' : act === 'hide' ? 'Hide this closed campaign from the website?' : 'Take this campaign off the website? It goes back to draft and stops taking applications. Putting it back needs approval.')) return;
      el.disabled = true;
      post('/api/website/edit', { action: act, campaignId: wid }).then(function (r) {
        wl.msg = r.status === 200 && r.json.ok ? 'Done.' : failText(r, 'Not done.');
        loadListing(ctx, wid); ctx.rerender(); ctx.announce(wl.msg);
      }).catch(function () { wl.msg = 'No answer. Reload the page to check.'; ctx.rerender(); });
    });
    all('[data-send]', 'click', function (el) { sendList([el.getAttribute('data-id')], el.getAttribute('data-send') === '1'); });
    all('[data-more]', 'click', function (el) { var id = el.getAttribute('data-more'); open[id] = !open[id]; ctx.rerender(); });
    all('[data-sel]', 'change', function (el) { var id = el.getAttribute('data-sel'); if (el.checked) ap.picked[id] = true; else delete ap.picked[id]; ctx.rerender(); });
    all('[data-apfilter]', 'click', function (el) { ap.filter = el.getAttribute('data-apfilter'); ap.picked = {}; ctx.rerender(); });
    on('#apAll', function () { shownRows().forEach(function (r) { if (r.id && (r.sent || r.canSend)) ap.picked[r.id] = true; }); ctx.rerender(); });
    on('#apSend', function () { sendList(Object.keys(ap.picked), true); });
    on('#apUnsend', function () { sendList(Object.keys(ap.picked), false); });
    on('#blUrlCopy', function () {
      var input = root.querySelector('#blUrl'), note = root.querySelector('#blUrlNote');
      copyLink(function (msg) { if (note) note.textContent = msg; ctx.announce(msg); });
      if (input) { input.focus(); input.select(); }
    });
    var urlBox = root.querySelector('#blUrl');
    if (urlBox) urlBox.addEventListener('focus', function () { urlBox.select(); });
    on('#apLoad', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Loading applicants.'; ctx.rerender();
      getJson(BASE + '/applicants').then(function (r) {
        if (r.status === 200 && r.json.ok && Array.isArray(r.json.rows)) {
          ap.rows = r.json.rows; ap.truncated = !!r.json.truncated; ap.state = 'ready'; apSave(wid, r.json);
          return takeSummary(ctx, r.json).then(function () { done(''); });
        } else { ap.state = 'error'; apForget(); done(failText(r, 'The applicants could not be loaded. Try again in a moment.')); }
      }).catch(function () { ap.state = 'error'; apForget(); done('The applicants could not be loaded. Check your connection and try again.'); });
    });
    on('#apRefresh', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Refreshing the brand list.'; ctx.rerender();
      /* withRows: the same answer carries the table, so the website is read once, not twice */
      getJson(BASE + '/applicants/refresh', { method: 'POST', headers: JSON_HEAD, body: JSON.stringify({ withRows: true }) }).then(function (r) {
        if (r.status === 200 && r.json.ok) {
          var finish = function (a) {
            var ok = a.status === 200 && a.json.ok && Array.isArray(a.json.rows);
            if (ok) { ap.rows = a.json.rows; ap.truncated = !!a.json.truncated; ap.state = 'ready'; apSave(wid, a.json); } else apForget();
            return (ok ? takeSummary(ctx, a.json) : refreshSummary(ctx)).then(function () { done('Statuses checked: ' + (r.json.count | 0) + ' on the brand list. No names or contact details are shown to the brand.'); });
          };
          return Array.isArray(r.json.rows) ? finish(r) : getJson(BASE + '/applicants').then(finish);
        }
        done(failText(r, 'The brand list could not be refreshed. Try again in a moment.'));
      }).catch(function () { done('The brand list could not be refreshed. Check your connection and try again.'); });
    });
    /* the brand link: create, add this campaign to one, open or lock it, copy it, take it off. Each is one
       staff request; the server records it before changing anything. */
    var linkCall = function (url, body, working, okMsg, after) {
      if (ap.busy) return;
      ap.busy = true; ap.msg = working; ctx.rerender();
      getJson(url, { method: 'POST', headers: JSON_HEAD, body: JSON.stringify(body) }).then(function (r) {
        if (r.status === 200 && r.json.ok) {
          var extra = after ? after(r.json) : '';
          return refreshSummary(ctx).then(function () { done(okMsg + (extra ? ' ' + extra : '')); });
        }
        done(failText(r, 'That did not work. Nothing was changed.'));
      }).catch(function () { done('That did not work. Check your connection and try again.'); });
    };
    /* the link is always shown; copying says whether it worked */
    var copyLink = function (say) {
      var fail = function () { ap.linkNote = 'Could not copy. Select the link and press Ctrl+C (Cmd+C on Mac).'; say(ap.linkNote); };
      if (!navigator.clipboard || !navigator.clipboard.writeText) return fail();
      navigator.clipboard.writeText(ap.link).then(function () { ap.linkNote = 'Brand link copied.'; say(ap.linkNote); }, fail);
    };
    var toClipboard = function (path) {
      ap.link = location.origin + path; ap.linkNote = '';
      copyLink(function (msg) { ctx.rerender(); ctx.announce(msg); });
    };
    var sel = ctx.data.selection || {};
    on('#blCreate', function () {
      linkCall('/api/client-links', { campaignId: ID }, 'Creating the brand link.', 'Brand link created. It is LOCKED until you open this campaign.',
        function (j) { if (j.path) toClipboard(j.path); return ''; });
    });
    /* the server refuses another brand; when it is unsure it asks, and the question names both */
    var join = function (linkId, confirmBrands) {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Adding to the link.'; ctx.rerender();
      var body = confirmBrands ? { campaignId: ID, confirmBrands: confirmBrands } : { campaignId: ID };
      getJson('/api/client-links/' + encodeURIComponent(linkId) + '/campaigns', { method: 'POST', headers: JSON_HEAD, body: JSON.stringify(body) }).then(function (r) {
        if (r.status === 200 && r.json.ok) return refreshSummary(ctx).then(function () { done('Added to the brand link as a new tab. It is LOCKED until you open it.'); });
        if (r.status === 409 && r.json.code === 'confirm_brand' && !confirmBrands) {
          ap.busy = false;
          if (confirm(String(r.json.error))) return join(linkId, { linkBrand: r.json.linkBrand, campaignBrand: r.json.campaignBrand });
          return done('Nothing was changed.');
        }
        done(failText(r, 'That did not work. Nothing was changed.'));
      }).catch(function () { done('That did not work. Check your connection and try again.'); });
    };
    on('#blJoin', function () {
      var pick = root.querySelector('#blJoinSel');
      if (pick && pick.value) join(pick.value);
    });
    on('#blToggle', function () {
      var open = root.querySelector('#blToggle').getAttribute('data-open') === '1';
      linkCall('/api/client-links/' + encodeURIComponent(sel.linkId || '') + '/open', { campaignId: ID, open: open }, open ? 'Opening.' : 'Locking.',
        open ? 'Opened. The brand can now see this campaign.' : 'Locked. The brand sees only "This page is locked".');
    });
    on('#blLeave', function () {
      if (!confirm('Take this campaign off the brand link? Its tab disappears for the brand and its list is deleted.')) return;
      linkCall('/api/client-links/' + encodeURIComponent(sel.linkId || '') + '/campaigns', { campaignId: ID, remove: true }, 'Taking off the link.', 'Taken off the brand link.');
    });
    on('#blCopy', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Copying the brand link.'; ctx.rerender();
      getJson('/api/client-links/' + encodeURIComponent(sel.linkId || '') + '/copy', { method: 'POST', headers: JSON_HEAD, body: '{}' }).then(function (r) {
        if (r.status === 200 && r.json.ok && r.json.path) { done(''); return toClipboard(r.json.path); }
        /* Copy never makes a new link: that is the Regenerate button only */
        done(failText(r, 'The brand link could not be copied.') + ' The link you already sent still works.');
      }).catch(function () { done('The brand link could not be copied. Check your connection and try again.'); });
    });
    on('#blRegen', function () {
      if (ap.busy || !confirm('Make a new brand link? The one you sent before stops working immediately.')) return;
      linkCall('/api/client-links/' + encodeURIComponent(sel.linkId || '') + '/regenerate', {}, 'Making a new link.', 'New brand link made. The one sent before no longer works.',
        function (j) { if (j.path) toClipboard(j.path); return ''; });
    });
    on('#apReopen', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Reopening.'; ctx.rerender();
      getJson(BASE + '/selection/reopen', { method: 'POST', headers: JSON_HEAD, body: '{}' }).then(function (r) {
        if (r.status === 200 && r.json.ok) return refreshSummary(ctx).then(function () { done('Reopened. The brand can change its choices again.'); });
        done(failText(r, 'Could not reopen the list. Try again in a moment.'));
      }).catch(function () { done('Could not reopen the list. Check your connection and try again.'); });
    });
    /* Copy and CSV hold personal details: the server records the export first, then the page exports */
    on('#apCopy', function () {
      var text = matrix(ctx).map(function (l) { return l.join('\t'); }).join('\n'), n = ap.rows.length;
      logExport('copy', n, 'applicants').then(function (ok) {
        if (!ok) return ctx.announce('The export could not be recorded, so nothing was exported. Try again.');
        var fin = function () { ctx.announce('Copied ' + n + ' rows. Paste into Excel or Sheets.'); };
        var fail = function () { ctx.announce('Copy did not work. Use Download CSV.'); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(fin, fail); else fail();
      });
    });
    /* a name that starts with = + - @ (or a tab or CR) would be read as a formula by a spreadsheet: prefix an apostrophe
       (security review 292, M1). A plain @handle and a plain number stay as they are. */
    function csvFormulaSafe(v) {
      var s = String(v == null ? '' : v);
      if (!/^[\t\r]/.test(s) && !/^[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]*[=+\-@]/.test(s)) return s;
      if (/^[+-]?\d+(\.\d+)?%?$/.test(s) || /^@[A-Za-z0-9._]{1,30}$/.test(s)) return s;
      return "'" + s;
    }
    on('#apCsv', function () {
      var n = ap.rows.length;
      logExport('csv', n, 'applicants').then(function (ok) {
        if (!ok) return ctx.announce('The export could not be recorded, so nothing was exported. Try again.');
        var text = '﻿' + matrix(ctx).map(function (l) { return l.map(function (c) { return '"' + csvFormulaSafe(c).replace(/"/g, '""') + '"'; }).join(','); }).join('\r\n');
        var url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
        var a = document.createElement('a'); a.href = url; a.download = 'applicants.csv'; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        ctx.announce('CSV downloaded.');
      });
    });
  }

  /* ---- Visit information (방문 정보): the brand's proposal, confirm or send back, and slot generation ----
     Staff only (this file loads on the team door only). Reads and decisions go to /visit-hours; the slot
     preview is READ ONLY. Nothing here writes to the website: staff copy the lines and paste them into the normal editor, whose own Save, revision and
     approval apply. Every value the brand typed is shown as plain text (escaped, never as HTML). */
  var vt = { state: 'idle', data: null, msg: '', busy: false, slots: null, slotMsg: '', from: '', note: '', noteOpen: false };
  var ve = { open: false, draft: null, msg: '', paths: [] };   /* the staff edit form: a copy of the proposal, sent only on Save */
  var DOW_EN = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  var NTH_EN = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 5: 'last' };
  var VT_STATE = { open: 'Brand has not sent anything yet', sent: 'Sent: waiting for you', change_requested: 'The brand asked to change it', returned: 'Sent back to the brand', confirmed: 'Confirmed', staff_changed: 'Changed by Vively: waiting for the brand\'s answer' };

  function vtLoad(ctx) {
    vt.state = 'loading'; vt.msg = '';
    return getJson(BASE + '/visit-hours').then(function (r) {
      if (r.status === 200 && r.json.ok) { vt.data = r.json; vt.state = 'ok'; }
      else { vt.state = 'err'; vt.msg = r.status === 401 || r.status === 403 ? 'Your session ended or you do not have access. Reload the page.' : 'The visit information could not be loaded.'; }
      ctx.rerender();
    }).catch(function () { vt.state = 'err'; vt.msg = 'The visit information could not be loaded.'; ctx.rerender(); });
  }
  function vtGroup(esc, label, g) {
    var br = (g.breaks || []).map(function (b) { return esc(b.start) + '-' + esc(b.end); }).join(', ');
    return '<li><span class="muted">' + esc(label) + '</span> starts ' + esc(g.start) + ' to ' + esc(g.last) + (br ? ', break ' + br : '') + '</li>';
  }
  function vtSummary(esc, p) {
    var pl = p.place || {}, c = p.closed || {}, h = p.hours || {}, hol = c.holidays || {};
    var out = '<ul class="list vt-sum">';
    out += '<li><span class="muted">Place</span> ' + esc(pl.name) + (pl.address ? ' (' + esc(pl.address) + ')' : '') + '</li>';
    out += '<li><span class="muted">Reservation</span> ' + (pl.reserve === 'need' ? 'needed' : 'not needed (walk in)') + '</li>';
    if (pl.directions) out += '<li><span class="muted">Directions</span> <span style="white-space:pre-wrap">' + esc(pl.directions) + '</span></li>';
    var cl = [];
    if (c.has !== 'yes') cl.push('no closed days');
    else {
      (c.rules || []).forEach(function (r) { cl.push((r.freq === 'weekly' ? 'every ' : 'every month, ' + (NTH_EN[r.nth] || '') + ' ') + (DOW_EN[r.dow] || '')); });
      if (hol.all) cl.push('all public holidays' + (hol.onlyDay ? ' (설날 and 추석 on the day only)' : ''));
      else if ((hol.picks || []).length) cl.push('holidays: ' + hol.picks.join(', ') + (hol.onlyDay ? ' (설날 and 추석 on the day only)' : ''));
      if (hol.provisional) cl.push('임시공휴일 (when announced)');
      (c.dates || []).forEach(function (d) { cl.push((d.kind === 'once' ? d.date : d.kind === 'monthly' ? 'every month on day ' + String(d.date).slice(8) : 'every year on ' + String(d.date).slice(5)) + (d.label ? ' (' + d.label + ')' : '')); });
    }
    out += '<li><span class="muted">Closed</span> ' + cl.map(esc).join('; ') + '</li>';
    out += '<li><span class="muted">Hours</span> ' + esc({ all: 'same every day', wk: 'weekdays and weekend differ', day: 'each day differs' }[h.mode] || '') + ', ' + (p.gapMin !== undefined ? esc(p.gapMin) + ' min rest between visits' : esc(h.stepMin) + '-minute steps') + '</li>';
    var G = h.groups || {}, names = { a: 'Every day', wd: 'Weekdays', we: 'Weekend' };
    Object.keys(G).forEach(function (id) { out += vtGroup(esc, names[id] || DOW_EN[+id.slice(1)] || id, G[id]); });
    out += '<li><span class="muted">Creators at a time</span> ' + esc(p.capacity) + ' (recorded only: the website does not enforce it)</li>';
    out += '<li><span class="muted">Visit length</span> ' + esc(p.visitMin) + ' min; companions ' + (p.companions ? 'up to ' + esc(p.companions) : 'not allowed') + '</li>';
    if (p.notes) out += '<li><span class="muted">Notes for creators</span> <span style="white-space:pre-wrap">' + esc(p.notes) + '</span></li>';
    return out + '</ul>';
  }
  /* the two badges staff see next to the state: are both sides on the same settings, and did the brand switch the visit off */
  function vtBadges(esc, d) {
    var out = '';
    if (d.state === 'confirmed') out += ' <span class="pill" data-vt-sync="in-sync">Brand settings confirmed</span>';
    if (d.visitNeeded === false) out += ' <span class="pill" data-vt-novisit="1">Brand: no offline visit needed</span>';
    return out;
  }
  /* what the proposal said before the team's edit (one level, staff only) */
  function vtWas(esc, d) {
    if (d.state !== 'staff_changed' || !d.previousProposal) return '';
    return '<details style="margin-top:8px"><summary>What it was before the change (' + esc(d.previousState === 'confirmed' ? 'confirmed' : d.previousState === 'sent' ? 'sent by the brand' : d.previousState || 'earlier') + ')</summary>' + vtSummary(esc, d.previousProposal) + '</details>';
  }
  var GROUP_NAMES = { a: 'Every day', wd: 'Weekdays', we: 'Weekend' };
  function veField(esc, label, id, path, val, extra) {
    return '<div class="ve-f"><label for="' + id + '">' + esc(label) + '</label><input class="input ve-time" type="text" inputmode="numeric" maxlength="5" id="' + id + '" data-vf="' + esc(path) + '" value="' + esc(val) + '" placeholder="HH:MM"' + (extra || '') + '></div>';
  }
  function veSelect(esc, label, id, path, opts, val) {
    return '<div class="ve-f"><label for="' + id + '">' + esc(label) + '</label><select class="input" id="' + id + '" data-vf="' + esc(path) + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>';
  }
  /* staff edit form: the hours and the visit rules, sent through the same server check as the brand's own. Place and closed days are
     the brand's: they are shown above and are not editable here. */
  function veHtml(esc) {
    var p = ve.draft, h = p.hours || {}, G = h.groups || {}, id = 've';
    var out = '<form id="veForm" class="ve" novalidate><h4>Edit visit hours</h4>' +
      '<p class="muted">The brand must accept this change, or ask for something else. Nothing goes live until they do. The place and closed days stay as the brand wrote them.</p>';
    Object.keys(G).forEach(function (gid) {
      var g = G[gid], label = GROUP_NAMES[gid] || DOW_EN[+gid.slice(1)] || gid;
      out += '<div class="ve-grp" role="group" aria-labelledby="' + id + '-' + gid + '-h"><h5 class="ve-gh" id="' + id + '-' + gid + '-h">' + esc(label) + '</h5><div class="ve-grid">' +
        veField(esc, 'First start', id + '-' + gid + '-s', 'g|' + gid + '|start', g.start) + veField(esc, 'Last start', id + '-' + gid + '-l', 'g|' + gid + '|last', g.last) + '</div>';
      (g.breaks || []).forEach(function (b, k) {
        out += '<div class="ve-grid ve-brk">' + veField(esc, 'Break ' + (k + 1) + ' from', id + '-' + gid + '-b' + k + 's', 'b|' + gid + '|' + k + '|start', b.start) + veField(esc, 'to', id + '-' + gid + '-b' + k + 'e', 'b|' + gid + '|' + k + '|end', b.end) +
          '<button type="button" class="btn" data-ve-delbrk="' + esc(gid + '|' + k) + '">Remove break ' + (k + 1) + '</button></div>';
      });
      if ((g.breaks || []).length < 3) out += '<div class="row"><button type="button" class="btn" data-ve-addbrk="' + esc(gid) + '">Add a break</button></div>';
      out += '</div>';
    });
    var gaps = [['', 'Not set (use the ' + (h.stepMin || 30) + '-minute step)']].concat([0, 5, 10, 15, 20, 25, 30].map(function (n) { return [n, n + ' min']; }));
    out += '<div class="ve-grp"><div class="ve-grid">' + veSelect(esc, 'Start-time step', id + '-step', 'stepMin', [[30, '30 min'], [60, '60 min']], h.stepMin) +
      veSelect(esc, 'Time between visits', id + '-gap', 'gapMin', gaps, p.gapMin === undefined ? '' : p.gapMin) +
      veSelect(esc, 'Visit length', id + '-dur', 'visitMin', [30, 60, 90, 120, 150, 180].map(function (n) { return [n, n + ' min']; }), p.visitMin) +
      veSelect(esc, 'Creators who can visit at once', id + '-cap', 'capacity', [1, 2, 3, 4, 5].concat(p.capacity > 5 ? [p.capacity] : []).map(function (n) { return [n, String(n)]; }), p.capacity) +
      veSelect(esc, 'Companions per creator', id + '-comp', 'companions', [0, 1, 2, 3].map(function (n) { return [n, String(n)]; }), p.companions) + '</div></div>';
    if (ve.msg) out += '<p role="alert">' + esc(ve.msg) + '</p>';
    if (ve.paths.length) out += '<p class="muted">Check: ' + ve.paths.map(esc).join(', ') + '</p>';
    out += '<div class="row"><button type="button" class="btn primary" id="veSave"' + (vt.busy ? ' disabled' : '') + '>Send to the brand</button><button type="button" class="btn" id="veCancel">Cancel</button></div></form>';
    return out;
  }
  function veSet(path, val) {
    var p = ve.draft, a = path.split('|');
    if (a[0] === 'g') p.hours.groups[a[1]][a[2]] = val;
    else if (a[0] === 'b') p.hours.groups[a[1]].breaks[+a[2]][a[3]] = val;
    else if (path === 'stepMin') p.hours.stepMin = +val;
    else if (path === 'gapMin') { if (val === '') delete p.gapMin; else p.gapMin = +val; }
    else p[path] = +val;
  }
  function vtSlotsBox(esc) {
    var s = vt.slots;
    var h = '<div style="margin-top:12px"><h4>Generate slots</h4><p class="muted">Rolling ' + 14 + ' days from the approval day (or the day you pick). Read only: nothing is saved or published from here.</p>' +
      '<div class="ve-grid ve-gen"><div class="ve-f"><label for="vtFrom">Start day</label><input type="date" class="input" id="vtFrom" value="' + esc(vt.from || (s && s.from) || '') + '"></div><button type="button" class="btn" id="vtGen"' + (vt.busy ? ' disabled' : '') + '>Generate slots</button></div>';
    if (vt.slotMsg) h += '<p role="status">' + esc(vt.slotMsg) + '</p>';
    if (s) {
      var perDay = {}; s.slots.forEach(function (x) { var d = x.slice(0, 10); (perDay[d] = perDay[d] || []).push(x.slice(11)); });
      h += '<p><strong>' + s.slots.length + ' slots on ' + (s.openDates || []).length + ' dates</strong>, window ' + esc(s.from) + ' to ' + esc(s.to) + ', complete through ' + esc(s.coveredThrough || 'none') + '.</p>';
      if (s.capReached) h += '<p class="note" role="note"><strong>Stopped before ' + esc(s.stoppedBefore) + ':</strong> the website allows ' + esc(s.maxTimed) + ' time slots. ' + esc(s.droppedCount) + ' more slots did not fit and were left out. Generate again later from the next day.</p>';
      if (s.keptCount) h += '<p class="muted">' + esc(s.keptCount) + ' slot(s) already booked by creators are kept in the list.</p>';
      (s.warnings || []).forEach(function (w) { h += '<p class="note" role="note"><strong>Check:</strong> ' + esc(w) + '</p>'; });
      if (s.holidayUnverified) h += '<p class="note" role="alert"><strong>Do not paste these slots yet</strong> if the owner closes on holidays: the holiday data for this window is not verified.</p>';
      h += '<p class="muted">Holiday table: complete through ' + esc(s.holidayTableEnd || '(not yet)') + '. 대체공휴일 and 임시공휴일 are only applied when staff have added them to the table. ' + esc(s.capacityNote || '') + '</p>';
      h += '<ul class="list">' + Object.keys(perDay).map(function (d) { return '<li><span class="muted">' + esc(d) + '</span> ' + perDay[d].map(esc).join(' ') + '</li>'; }).join('') + '</ul>';
      if (s.slots.length) h += '<div class="row"><button type="button" class="btn" id="vtCopy">Copy the list</button>' + (wid(vtCtx()) ? '<a class="btn primary" id="vtApply" href="/#/website/edit/' + esc(wid(vtCtx())) + '">Open Edit website listing</a>' : '') + '</div>' +
        '<p class="muted">Copy the list, open Edit website listing, paste it into "Visit date and time slots" and press Save. The usual revision and approval apply; nothing is written for you.</p>';
    }
    return h + '</div>';
  }
  /* the page asks once, before it draws the tabs: does the server offer this tab for this campaign? (null = not known: the page falls back to its own rule) */
  function visitProbe(ctx) { return vt.state === 'idle' ? vtLoad(ctx).catch(function () {}) : Promise.resolve(); }
  function visitEligible() { return vt.data && typeof vt.data.eligible === 'boolean' ? vt.data.eligible : null; }
  var vtCtxRef = null;
  function vtCtx() { return vtCtxRef; }
  function wid(ctx) { var w = ctx && ctx.data && ctx.data.campaign ? ctx.data.campaign.websiteCampaignId : ''; return /^[a-f0-9]{24}$/.test(String(w || '')) ? String(w) : ''; }
  function visitHtml(ctx) {
    vtCtxRef = ctx;
    var esc = ctx.esc, d = vt.data;
    if (vt.state === 'idle') { setTimeout(function () { if (vt.state === 'idle') vtLoad(ctx); }, 0); }
    var h = '<section class="card"><h2>Visit information</h2>';
    if (vt.state === 'err') return h + '<p role="alert">' + esc(vt.msg) + '</p><div class="row"><button type="button" class="btn" id="vtReload">Try again</button></div></section>';
    if (vt.state !== 'ok' || !d) return h + '<p class="muted" role="status">Loading.</p></section>';
    if (!d.hasLink) return h + '<p>This campaign has no brand link yet, so the brand cannot fill this in.</p></section>';
    h += '<p><strong>' + esc(VT_STATE[d.state] || d.state) + '</strong>' + (d.sentAt ? ' <span class="muted">sent ' + esc(new Date(d.sentAt).toLocaleString('en-GB', { timeZone: 'Asia/Seoul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) + ' (Korea time)</span>' : '') + vtBadges(esc, d) + '</p>';
    /* the brand switched "no offline visit needed" on: shown as offline-free; nothing is generated for the booking tab. The brand's settings are kept. */
    if (d.visitNeeded === false) h += '<p class="note" role="note"><strong>The brand says no offline visit is needed.</strong> This campaign shows as offline-free here, and no booking rule is generated. The brand\'s visit settings are kept and nothing on the website listing was changed' + (d.visitNeededAt ? ' (set ' + esc(new Date(d.visitNeededAt).toLocaleString('en-GB', { timeZone: 'Asia/Seoul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) + ' Korea time)' : '') + '.</p>';
    if (!d.proposal) return h + '<p class="muted">The brand writes a proposal on its own link and presses send. The draft stays in the brand\'s browser until then.</p></section>';
    if (d.state === 'change_requested' && d.changeMessage) h += '<p class="note" role="note"><strong>The brand wrote:</strong> <span style="white-space:pre-wrap">' + esc(d.changeMessage) + '</span></p>';
    if (d.state === 'returned' && d.staffNote) h += '<p class="note" role="note"><strong>Your note to the brand:</strong> <span style="white-space:pre-wrap">' + esc(d.staffNote) + '</span></p>';
    h += vtSummary(esc, d.proposal) + vtWas(esc, d);
    var off = vt.busy ? ' disabled' : '';
    var editable = d.state === 'sent' || d.state === 'change_requested' || d.state === 'confirmed' || d.state === 'staff_changed';
    if (editable && !ve.open) h += '<div class="row"><button type="button" class="btn" id="veOpen"' + off + '>Edit visit hours</button></div>';
    if (editable && ve.open && ve.draft) h += veHtml(esc);
    (d.holidayWarnings || []).forEach(function (w) { h += '<p class="note" role="note"><strong>Before you confirm:</strong> ' + esc(w) + '</p>'; });
    if (d.state === 'sent') h += '<div class="row"><button type="button" class="btn primary" id="vtConfirm"' + off + '>Confirm (확정)</button><button type="button" class="btn" id="vtBack"' + off + '>Send back with a note</button></div>';
    if (d.state === 'change_requested') h += '<div class="row"><button type="button" class="btn" id="vtBack"' + off + '>Send back with a note</button></div>';
    if (vt.noteOpen && (d.state === 'sent' || d.state === 'change_requested')) h += '<div style="margin-top:8px"><label for="vtNote" class="muted">Note for the brand (shown on its page, plain text, up to 200 characters)</label><textarea id="vtNote" maxlength="200" rows="3" style="width:100%">' + esc(vt.note) + '</textarea><div class="row"><button type="button" class="btn primary" id="vtSendNote"' + off + '>Send note</button><button type="button" class="btn" id="vtCancelNote">Cancel</button></div></div>';
    if (vt.msg) h += '<p role="status">' + esc(vt.msg) + '</p>';
    if (d.visitNeeded !== false && (d.state === 'sent' || d.state === 'confirmed' || d.state === 'change_requested' || d.state === 'staff_changed')) h += vtSlotsBox(esc);
    return h + '</section>';
  }
  function vtPost(ctx, tail, body, done) {
    vt.busy = true; vt.msg = ''; ctx.rerender();
    getJson(BASE + '/visit-hours' + tail, { method: 'POST', headers: JSON_HEAD, body: JSON.stringify(body) }).then(function (r) {
      vt.busy = false;
      if (r.status === 200 && r.json.ok) { vt.state = 'idle'; vt.slots = null; vt.noteOpen = false; vt.note = ''; vt.msg = done; ctx.rerender(); vtLoad(ctx); return; }
      vt.msg = r.status === 409 ? 'It changed in the meantime. Reloaded.' : String(r.json.error || 'That did not work.').slice(0, 200);
      if (r.status === 409) { vt.state = 'idle'; }
      ctx.rerender();
    }).catch(function () { vt.busy = false; vt.msg = 'The dashboard server did not answer.'; ctx.rerender(); });
  }
  function bindVisit(root, ctx) {
    vtCtxRef = ctx;
    var on = function (sel, fn) { var el = root.querySelector(sel); if (el) el.addEventListener('click', fn); };
    var d = vt.data;
    on('#vtReload', function () { vt.state = 'idle'; ctx.rerender(); });
    on('#veOpen', function () { ve.draft = JSON.parse(JSON.stringify(d.proposal)); ve.open = true; ve.msg = ''; ve.paths = []; ctx.rerender(); });
    on('#veCancel', function () { ve.open = false; ve.draft = null; ve.msg = ''; ve.paths = []; ctx.rerender(); });
    (root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll('[data-vf]')) : []).forEach(function (el) {
      var fn = function () { veSet(el.getAttribute('data-vf'), el.value); };
      el.addEventListener('input', fn); el.addEventListener('change', fn);
    });
    (root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll('[data-ve-addbrk]')) : []).forEach(function (el) {
      el.addEventListener('click', function () { var g = ve.draft.hours.groups[el.getAttribute('data-ve-addbrk')]; if (g && g.breaks.length < 3) g.breaks.push({ start: '', end: '' }); ctx.rerender(); });
    });
    (root.querySelectorAll ? Array.prototype.slice.call(root.querySelectorAll('[data-ve-delbrk]')) : []).forEach(function (el) {
      el.addEventListener('click', function () { var a = el.getAttribute('data-ve-delbrk').split('|'), g = ve.draft.hours.groups[a[0]]; if (g) g.breaks.splice(+a[1], 1); ctx.rerender(); });
    });
    on('#veSave', function () {
      if (typeof confirm === 'function' && !confirm('Send these changes to the brand? They see them as "changed by Vively" and must accept before anything is live.')) return;
      vt.busy = true; ve.msg = ''; ve.paths = []; ctx.rerender();
      getJson(BASE + '/visit-hours', { method: 'PUT', headers: JSON_HEAD, body: JSON.stringify({ version: d.version, proposal: ve.draft }) }).then(function (r) {
        vt.busy = false;
        if (r.status === 200 && r.json.ok) { ve.open = false; ve.draft = null; vt.state = 'idle'; vt.slots = null; vt.msg = 'Sent to the brand as "changed by Vively". They need to accept it.'; ctx.rerender(); vtLoad(ctx); return; }
        if (r.status === 409) { ve.open = false; ve.draft = null; vt.state = 'idle'; vt.msg = 'It changed in the meantime. Reloaded: open the form again.'; ctx.rerender(); return; }
        ve.msg = r.status === 400 ? 'Some values are not valid.' : String(r.json.error || 'That did not work.').slice(0, 200);
        ve.paths = (Array.isArray(r.json.errors) ? r.json.errors : []).slice(0, 10).map(function (e) { return String(e.path || '').slice(0, 80); });
        ctx.rerender();
      }).catch(function () { vt.busy = false; ve.msg = 'The dashboard server did not answer.'; ctx.rerender(); });
    });
    on('#vtConfirm', function () { vtPost(ctx, '/confirm', { version: d.version }, 'Confirmed. Generate slots below when you are ready.'); });
    on('#vtBack', function () { vt.noteOpen = true; ctx.rerender(); });
    on('#vtCancelNote', function () { vt.noteOpen = false; ctx.rerender(); });
    var note = root.querySelector('#vtNote'); if (note) { note.addEventListener('input', function () { vt.note = note.value; }); note.focus(); }
    on('#vtSendNote', function () { if (!vt.note.trim()) { vt.msg = 'Write a note for the brand.'; ctx.rerender(); return; } vtPost(ctx, '/return', { version: d.version, note: vt.note }, 'Sent back to the brand.'); });
    var from = root.querySelector('#vtFrom'); if (from) from.addEventListener('input', function () { vt.from = from.value; });
    on('#vtGen', function () {
      vt.busy = true; vt.slotMsg = ''; ctx.rerender();
      getJson(BASE + '/visit-hours/slots' + (vt.from ? '?from=' + encodeURIComponent(vt.from) : '')).then(function (r) {
        vt.busy = false;
        if (r.status === 200 && r.json.ok) { vt.slots = r.json; vt.from = r.json.from; } else { vt.slots = null; vt.slotMsg = String(r.json.error || 'Slots could not be generated.').slice(0, 200); }
        ctx.rerender();
      }).catch(function () { vt.busy = false; vt.slotMsg = 'The dashboard server did not answer.'; ctx.rerender(); });
    });
    /* a copied line that starts with = + - @ would be read as a formula by a sheet: made inert (slot lines never do) */
    var inert = function (s) { return /^[=+\-@\t\r]/.test(s) ? "'" + s : s; };
    var lines = function () { return vt.slots ? vt.slots.slots.map(function (x) { return inert(x.replace('T', ' ')); }) : []; };
    on('#vtCopy', function () {
      var t = lines().join('\n');
      (navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { vt.slotMsg = 'Copied ' + lines().length + ' lines.'; ctx.rerender(); }).catch(function () { vt.slotMsg = 'Copy is blocked in this browser. Select the list and copy it by hand.'; ctx.rerender(); });
    });
  }

  window.VivelyTeam = { editHtml: editHtml, bindEdit: bindEdit, logExport: logExport, applicantsHtml: applicantsHtml, bindApplicants: bindApplicants, visitHtml: visitHtml, bindVisit: bindVisit, visitProbe: visitProbe, visitEligible: visitEligible };
})();
