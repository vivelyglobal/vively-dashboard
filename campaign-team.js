/* Team-only half of the campaign page (client.html at /campaign/<id>).
   This file holds EVERY write the page can make: the Edit tab and the record of an
   export. The brand page (/c/<token>) never loads it, so it has no write code at all.
   Loading this file does nothing by itself; the page calls the three functions below,
   and the server refuses every request here that does not carry a signed-in team
   session. All text is English: it is team wording, like the rest of the team screens. */
(function () {
  'use strict';
  var parts = location.pathname.split('/').filter(Boolean);
  var ID = parts[parts.length - 1] || '';
  var FIELDS = ['brief', 'deliverables', 'start', 'end', 'venue', 'target'];
  var draft = null, draftRevision = -1, errors = {}, saved = '', conflict = false, busy = false;

  function fromData(data) {
    var c = data.campaign || {};
    return { brief: String(c.brief || ''), deliverables: String(c.deliverables || ''), start: String(c.start || ''), end: String(c.end || ''),
      venue: String(c.venue || ''), target: c.headcount ? String(c.headcount) : '' };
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

  function editHtml(ctx) {
    var data = ctx.data, esc = ctx.esc;
    if (!draft || draftRevision !== data.revision) { draft = fromData(data); draftRevision = data.revision; errors = {}; }
    var note = (data.edit && data.edit.note) || 'Changes the dashboard record only.';
    return '<div class="card" lang="en"><h2>Campaign details</h2>' +
      '<p class="note">Team only. ' + esc(note) + ' The brand link has no login, so brands cannot see or change this.</p>' +
      '<div class="editbox">' + field(esc, 'brief', 'Brief', 'area') + field(esc, 'deliverables', 'Deliverables', 'area') +
      '<div class="pair">' + field(esc, 'start', 'Start date', 'date') + field(esc, 'end', 'End date', 'date') + '</div>' +
      field(esc, 'venue', 'Venue address', 'text') + field(esc, 'target', 'Number of creators', 'number') +
      '<div class="row"><button class="btn primary" type="button" id="editSave"' + (busy ? ' disabled' : '') + '>Save changes</button>' +
      (conflict ? '<button class="btn" type="button" id="editReload">Reload this page</button>' : '') +
      '<span class="muted" id="savedMsg" role="status">' + esc(saved) + '</span></div></div></div>';
  }

  function bindEdit(root, ctx) {
    var save = root.querySelector('#editSave');
    root.querySelectorAll('.field input, .field textarea').forEach(function (el) {
      el.addEventListener('input', function () { draft[el.name] = el.value; saved = ''; var m = root.querySelector('#savedMsg'); if (m) m.textContent = ''; });
    });
    var reload = root.querySelector('#editReload');
    if (reload) reload.addEventListener('click', function () { location.reload(); });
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
      fetch('/api/campaign-dash/' + encodeURIComponent(ID) + '/details', {
        method: 'PUT', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (j) { return { status: res.status, json: j || {} }; });
      }).then(function (r) {
        busy = false;
        if (r.status === 200 && r.json.ok) {
          var c = ctx.data.campaign;
          c.brief = draft.brief.trim(); c.deliverables = draft.deliverables.trim(); c.start = draft.start; c.end = draft.end; c.venue = draft.venue.trim();
          c.headcount = Number(draft.target);
          ctx.data.revision = r.json.revision === undefined ? ctx.data.revision : r.json.revision;
          draftRevision = ctx.data.revision;
          saved = r.json.unchanged ? 'Nothing changed.' : 'Saved to the dashboard record.';
        } else if (r.status === 400 && r.json.errors) {
          errors = {}; Object.keys(r.json.errors).forEach(function (k) { errors[k] = String(r.json.errors[k]); });
          saved = errors._ || '';
        } else if (r.status === 409) {
          conflict = true; saved = String(r.json.error || 'This campaign was saved from elsewhere. Reload the page.');
        } else if (r.status === 401 || r.status === 403) {
          saved = 'Your sign-in has ended. Sign in to the dashboard, then try again.';
        } else saved = r.json && r.json.error ? String(r.json.error) : 'Could not save. Try again in a moment.';
        ctx.rerender(); ctx.announce(saved);
      }).catch(function () { busy = false; saved = 'Could not save. Check your connection and try again.'; ctx.rerender(); ctx.announce(saved); });
    });
  }

  /* one record per Copy or CSV of a table that holds personal details. Resolves true
     only when the server wrote the record; the page then exports. */
  function logExport(kind, rows) {
    return fetch('/api/campaign-dash/' + encodeURIComponent(ID) + '/export-log', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: kind, rows: rows })
    }).then(function (res) { return res.ok; }).catch(function () { return false; });
  }

  window.VivelyTeam = { editHtml: editHtml, bindEdit: bindEdit, logExport: logExport };
})();
