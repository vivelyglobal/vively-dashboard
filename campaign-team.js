/* Team-only half of the campaign page (client.html at /campaign/<id>).
   This file holds EVERY write the TEAM side of the page can make: the Edit tab, the record of
   an export, the applicants table, the brand-list refresh and the reopen button. The brand page
   (/c/<token>) never loads it. (The brand's own three writes, choose / send / ask for a change,
   are in client.html and go to the brand's own link, never to a team route.)
   Loading this file does nothing by itself; the page calls the functions at the bottom, and the
   server refuses every request here that does not carry a signed-in team session. Personal
   details of applicants are held in this file's memory only while the page is open: nothing is
   written to storage or to the page address. All text is English: it is team wording. */
(function () {
  'use strict';
  var parts = location.pathname.split('/').filter(Boolean);
  var ID = parts[parts.length - 1] || '';
  var BASE = '/api/campaign-dash/' + encodeURIComponent(ID);
  var FIELDS = ['brief', 'deliverables', 'start', 'end', 'venue', 'target', 'websiteCampaignId'];
  var draft = null, draftRevision = -1, errors = {}, saved = '', conflict = false, busy = false;
  var wc = { state: 'idle', items: [], msg: '' };                 /* the website campaigns the Edit tab picks from */
  var ap = { state: 'idle', rows: [], truncated: false, msg: '', busy: false, brandMsg: '' };   /* applicants (personal details) */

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
    if (!draft || draftRevision !== data.revision) { draft = fromData(data); draftRevision = data.revision; errors = {}; }
    var note = (data.edit && data.edit.note) || 'Changes the dashboard record only.';
    return '<div class="card" lang="en"><h2>Campaign details</h2>' +
      '<p class="note">Team only. ' + esc(note) + ' The brand link has no login, so brands cannot see or change this.</p>' +
      '<div class="editbox">' + field(esc, 'brief', 'Brief', 'area') + field(esc, 'deliverables', 'Deliverables', 'area') +
      '<div class="pair">' + field(esc, 'start', 'Start date', 'date') + field(esc, 'end', 'End date', 'date') + '</div>' +
      field(esc, 'venue', 'Venue address', 'text') + field(esc, 'target', 'Number of creators', 'number') + websiteField(esc) +
      '<div class="row"><button class="btn primary" type="button" id="editSave"' + (busy ? ' disabled' : '') + '>Save changes</button>' +
      (conflict ? '<button class="btn" type="button" id="editReload">Reload this page</button>' : '') +
      '<span class="muted" id="savedMsg" role="status">' + esc(saved) + '</span></div></div></div>';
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
      var on = function () { draft[el.name] = el.value; saved = ''; var m = root.querySelector('#savedMsg'); if (m) m.textContent = ''; };
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', on);
    });
    var reload = root.querySelector('#editReload');
    if (reload) reload.addEventListener('click', function () { location.reload(); });
    if (wc.state === 'idle') loadWebsiteCampaigns(ctx);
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
          if (ap.state !== 'idle') { ap = { state: 'idle', rows: [], truncated: false, msg: '', busy: false, brandMsg: '' }; }   /* another website campaign: old rows must go */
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
  var AP_COLS = [
    ['submitted', 'Submission time'], ['brandChoice', "Brand's choice"], ['status', 'Status'], ['fullName', 'Full name'], ['nationality', 'Nationality'],
    ['gender', 'Gender'], ['email', 'Email address'], ['phone', 'Phone'], ['kakao', 'Kakao ID'], ['instagram', 'Instagram'], ['followers', 'Instagram followers'],
    ['tiktok', 'TikTok'], ['youtube', 'YouTube'], ['otherSns', 'Other SNS'], ['contentTypes', 'Type of content'], ['preferred', 'Preferred visit'],
    ['usage', 'Secondary usage'], ['onBrandList', 'On brand list']
  ];
  function apCell(r, k) {
    if (k === 'submitted') return String(r.submitted || '').slice(0, 16).replace('T', ' ');
    if (k === 'brandChoice') return CHOICE_WORD[r.brandChoice] || CHOICE_WORD.none;
    if (k === 'followers') return r.followers ? String(r.followers) : '';
    if (k === 'preferred') return r.preferredDate ? r.preferredDate + (r.preferredTime ? ' ' + r.preferredTime : '') : '';
    if (k === 'usage') return r.secondaryUsage === true ? 'Agreed' : r.secondaryUsage === false ? 'Not agreed' : 'Not asked';
    if (k === 'onBrandList') return r.onBrandList ? 'Yes' : 'No';
    return String(r[k] == null ? '' : r[k]);
  }
  function when(iso, esc) {
    var d = new Date(iso);
    return isNaN(d) ? '' : esc(d.toLocaleString('en-GB', { timeZone: 'Asia/Seoul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  }

  /* which brand link this campaign is on, whether the brand can see it, and the buttons that change that */
  function linkBox(ctx, s) {
    var esc = ctx.esc;
    if (!s.hasLink) {
      var opts = (s.joinable || []).map(function (o) {
        return '<option value="' + esc(o.linkId) + '">' + esc(o.label) + ' (' + (o.campaigns | 0) + (o.campaigns === 1 ? ' campaign' : ' campaigns') + ')</option>';
      }).join('');
      return '<p>This campaign is not on a brand link yet. A campaign is locked for the brand until you open it.</p>' +
        '<div class="row" style="margin-top:8px"><button type="button" class="btn" id="blCreate"' + (ap.busy ? ' disabled' : '') + '>Create a brand link for this campaign</button>' +
        (opts ? '<select id="blJoinSel" aria-label="Brand link to add this campaign to" style="min-height:44px">' + opts + '</select><button type="button" class="btn" id="blJoin"' + (ap.busy ? ' disabled' : '') + '>Add to that link</button>' : '') + '</div>';
    }
    var members = (s.members || []).map(function (m) {
      return '<li><div><strong>' + esc(m.name) + '</strong>' + (m.primary ? ' <span class="muted">(first campaign)</span>' : '') + '</div><div class="side"><span class="pill">' + (m.open ? 'Open' : 'Locked') + '</span></div></li>';
    }).join('');
    return '<p><strong>This campaign is ' + (s.open ? 'OPEN: the brand can see it.' : 'LOCKED: the brand sees only "This page is locked".') + '</strong>' +
      (s.linkActive ? '' : ' The link itself is turned off or has expired; regenerate it in Setup, Partners.') + '</p>' +
      '<ul class="list" aria-label="Campaigns on this brand link">' + members + '</ul>' +
      '<div class="row" style="margin-top:8px"><button type="button" class="btn primary" id="blToggle" data-open="' + (s.open ? '0' : '1') + '"' + (ap.busy ? ' disabled' : '') + '>' + (s.open ? 'Lock this campaign' : 'Open this campaign for the brand') + '</button>' +
      '<button type="button" class="btn" id="blCopy"' + (ap.busy || !s.linkActive ? ' disabled' : '') + '>Copy brand link</button>' +
      (s.primary ? '' : '<button type="button" class="btn" id="blLeave"' + (ap.busy ? ' disabled' : '') + '>Take off this link</button>') + '</div>';
  }

  function brandPanel(ctx) {
    var esc = ctx.esc, s = ctx.data.selection;
    if (!s) return '<div class="panel2"><p class="muted">The brand link state could not be read.</p></div>';
    var out = linkBox(ctx, s);
    if (!s.hasLink) return '<div class="panel2">' + out + '</div>';
    out += '<div class="divider"></div>';
    if (!s.hasSnapshot) out += '<p>The brand link has no applicant list for this campaign yet. Press "Refresh brand list" to build it. The brand sees Instagram handles only.</p>';
    else {
      var c = s.counts || {};
      out += '<p>Brand list built ' + when(s.snapshotAt, esc) + ' (Korea time). The brand\'s choice is a recommendation: Confirmed ' + (c.accept | 0) + ' of ' + (ctx.data.campaign.headcount | 0) +
        ' needed, Optional (backup) ' + (c.optional | 0) + ', Rejected ' + (c.reject | 0) + ', Not decided ' + (c.none | 0) + '. Nothing is confirmed and no creator is emailed from here.</p>' +
        '<p style="margin-top:8px"><strong>' + (s.state === 'open' ? 'The brand has not sent its selection yet.' : s.state === 'sent' ? 'The brand sent its selection on ' + when(s.sentAt, esc) + ' (Korea time). It is locked.'
          : 'The brand asked to change its selection' + (s.changeRequestedAt ? ' on ' + when(s.changeRequestedAt, esc) : '') + '. It is locked until you reopen it.') + '</strong></p>' +
        (s.state !== 'open' ? '<div class="row"><button type="button" class="btn" id="apReopen"' + (ap.busy ? ' disabled' : '') + '>Reopen for brand</button></div>' : '');
    }
    return '<div class="panel2">' + out + '</div>';
  }

  function applicantsHtml(ctx) {
    var esc = ctx.esc, data = ctx.data, linked = !!(data.campaign && data.campaign.websiteCampaignId);
    var ready = ap.state === 'ready';
    var head = '<div class="ch wrap"><div><h2>Applicants</h2><p class="muted" id="apMsg" role="status">' + esc(ap.msg || (ready ? ap.rows.length + ' applicants. Scroll sideways inside the table to see every column.' : 'Team only. Full details, read from the website on request. The brand link shows handles only.')) + '</p></div>' +
      '<div class="row"><button type="button" class="btn" id="apLoad"' + (!linked || ap.busy ? ' disabled' : '') + '>' + (ready ? 'Reload applicants' : 'Load applicants') + '</button>' +
      '<button type="button" class="btn" id="apRefresh"' + (!linked || ap.busy ? ' disabled' : '') + '>Refresh brand list</button>' +
      (ready ? '<button type="button" class="btn" id="apCopy">' + ctx.icon('copy') + 'Copy table</button><button type="button" class="btn" id="apCsv">' + ctx.icon('down') + 'Download CSV</button>' : '') + '</div></div>';
    var note = linked ? '' : '<p class="note">Choose the website campaign on the Edit tab first. Applicants are read from it.</p>';
    var table = '';
    if (ready) {
      table = ap.rows.length ? '<div class="scroll creator-scroll" role="region" tabindex="0" aria-label="Applicants"><table class="creator-db"><thead><tr>' +
        AP_COLS.map(function (c) { return '<th scope="col">' + esc(c[1]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        ap.rows.map(function (r) {
          return '<tr>' + AP_COLS.map(function (c) {
            var k = c[0];
            if (k === 'instagram') {
              var u = ctx.safeUrl(r.igUrl);
              return '<td>' + (u ? '<a class="link" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(r.instagram || u) + ctx.icon('ext') + '</a>' : esc(r.instagram || '–')) + '</td>';
            }
            if (k === 'brandChoice') return '<td><span class="creator-status-text" data-status="' + esc(r.brandChoice || 'none') + '">' + esc(apCell(r, k)) + '</span></td>';
            return '<td>' + esc(apCell(r, k) || '–') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>' + (ap.truncated ? '<p class="muted" style="margin-top:8px">Only the first 500 applicants are shown.</p>' : '')
        : '<div class="inset"><strong>No applicants yet</strong><span class="muted">Applications appear here once creators apply on the website.</span></div>';
    }
    return '<section class="card" lang="en" aria-labelledby="h-applicants">' + head.replace('<h2>', '<h2 id="h-applicants">') + note + brandPanel(ctx) + table + '</section>';
  }

  /* the team payload carries the brand link's state; ask again after a change */
  function refreshSummary(ctx) {
    return getJson(BASE).then(function (r) {
      if (r.status === 200 && r.json.ok) ctx.data.selection = r.json.selection || null;
    }).catch(function () { /* keep what is shown */ });
  }

  function failText(r, fallback) {
    if (r.status === 401) return 'Your sign-in has ended. Sign in to the dashboard, then try again.';
    return r.json && r.json.error ? String(r.json.error) : fallback;
  }

  function matrix(ctx) {
    var head = AP_COLS.map(function (c) { return c[1]; });
    return [head].concat(ap.rows.map(function (r) { return AP_COLS.map(function (c) { return c[0] === 'instagram' ? (r.instagram || '') : apCell(r, c[0]); }); }))
      .map(function (line) { return line.map(ctx.safeCell); });
  }

  function bindApplicants(root, ctx) {
    var on = function (id, fn) { var el = root.querySelector(id); if (el) el.addEventListener('click', fn); };
    var done = function (msg) { ap.busy = false; ap.msg = msg; ctx.rerender(); ctx.announce(msg); };
    on('#apLoad', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Loading applicants.'; ctx.rerender();
      getJson(BASE + '/applicants').then(function (r) {
        if (r.status === 200 && r.json.ok && Array.isArray(r.json.rows)) {
          ap.rows = r.json.rows; ap.truncated = !!r.json.truncated; ap.state = 'ready'; done('');
        } else { ap.state = 'error'; done(failText(r, 'The applicants could not be loaded. Try again in a moment.')); }
      }).catch(function () { ap.state = 'error'; done('The applicants could not be loaded. Check your connection and try again.'); });
    });
    on('#apRefresh', function () {
      if (ap.busy) return;
      ap.busy = true; ap.msg = 'Refreshing the brand list.'; ctx.rerender();
      getJson(BASE + '/applicants/refresh', { method: 'POST', headers: JSON_HEAD, body: '{}' }).then(function (r) {
        if (r.status === 200 && r.json.ok) {
          return refreshSummary(ctx).then(function () { done('Brand list refreshed: ' + (r.json.count | 0) + ' applicants. The brand sees handles only.'); });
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
    var toClipboard = function (path) {
      var url = location.origin + path;
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(function () { ctx.announce('Brand link copied.'); }, function () { ctx.announce('Copy did not work. The link is ' + url); });
      else ctx.announce('Copy did not work. The link is ' + url);
    };
    var sel = ctx.data.selection || {};
    on('#blCreate', function () {
      linkCall('/api/client-links', { campaignId: ID }, 'Creating the brand link.', 'Brand link created and copied. It is LOCKED until you open this campaign.',
        function (j) { if (j.path) toClipboard(j.path); return ''; });
    });
    on('#blJoin', function () {
      var pick = root.querySelector('#blJoinSel');
      if (pick && pick.value) linkCall('/api/client-links/' + encodeURIComponent(pick.value) + '/campaigns', { campaignId: ID }, 'Adding to the link.', 'Added to the brand link as a new tab. It is LOCKED until you open it.');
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
        if (r.status === 200 && r.json.ok && r.json.path) { toClipboard(r.json.path); return done('Brand link copied.'); }
        if (r.status === 409 && r.json.code === 'regenerate') {
          /* an older link cannot be shown again: one Regenerate, after a clear question, and Copy works from then on */
          if (!confirm('This replaces the link you sent before. Continue?')) return done('Nothing was changed.');
          return getJson('/api/client-links/' + encodeURIComponent(sel.linkId || '') + '/regenerate', { method: 'POST', headers: JSON_HEAD, body: '{}' }).then(function (g) {
            if (g.status === 200 && g.json.ok && g.json.path) { toClipboard(g.json.path); return refreshSummary(ctx).then(function () { done('New brand link copied. The one sent before no longer works.'); }); }
            done(failText(g, 'Could not make a new link.'));
          });
        }
        done(failText(r, 'The brand link could not be copied.'));
      }).catch(function () { done('The brand link could not be copied. Check your connection and try again.'); });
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
    on('#apCsv', function () {
      var n = ap.rows.length;
      logExport('csv', n, 'applicants').then(function (ok) {
        if (!ok) return ctx.announce('The export could not be recorded, so nothing was exported. Try again.');
        var text = '﻿' + matrix(ctx).map(function (l) { return l.map(function (c) { return '"' + c.replace(/"/g, '""') + '"'; }).join(','); }).join('\r\n');
        var url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
        var a = document.createElement('a'); a.href = url; a.download = 'applicants.csv'; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        ctx.announce('CSV downloaded.');
      });
    });
  }

  window.VivelyTeam = { editHtml: editHtml, bindEdit: bindEdit, logExport: logExport, applicantsHtml: applicantsHtml, bindApplicants: bindApplicants };
})();
