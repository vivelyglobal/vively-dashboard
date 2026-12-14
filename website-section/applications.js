/* Website → Applications: the by-campaign summary (#/website/applications) and
   the review screen for one campaign (#/website/applications/c-<id>). The flat
   table of all applications stays in section.js.

   The only change made from here is Approve / Reject, through the same route as
   the single-application screen (POST /api/website/person, action "decide"):
   one request per person, one after another, only after a confirm step that
   lists who and how many. It stops at the first problem and never retries.

   Rules: every piece of data is escaped; a count that could not be loaded is a
   dash, never a zero; nothing is preselected; marks and personal details live in
   memory only and are dropped on leaving the screen.

   Loaded as a plain script after section.js. */

(function (root) {
  'use strict';

  const inNode = typeof module !== 'undefined' && !!module.exports;
  const WS = inNode ? require('./section.js') : root.WebsiteSection;
  const K = WS.kit;
  const { esc, num, fmtShort, S } = K;

  const BATCH_MAX = 25;          /* a design limit, not a measured one */
  const TALLY_PAGES = 20;        /* 50 a page: up to 1,000 waiting applications */
  const CAMPAIGN_PAGES = 20;
  const ID_RE = /^[a-f0-9]{24}$/;
  const CLOSED = ['application_closed', 'in_progress', 'completed', 'archived'];
  const plural = (n, w) => num(n) + ' ' + w + (n === 1 ? '' : 's');

  /* ---------------------------------------------------------------- rules */
  const daysTo = (day, today) => Math.round((Date.parse(day.slice(0, 10)) - Date.parse(today)) / 86400000);
  /* the deadline day itself is still open (the website's rule, Korea time) */
  function groupOf(c, today) {
    if (CLOSED.indexOf(c.status) !== -1) return 'closed';
    if (c.live) return c.deadline && daysTo(c.deadline, today) < 0 ? 'closed' : 'live';
    return 'draft';
  }
  /* people waiting first; then the closest deadline (live) or longest closed. An
     unknown count sorts with the waiting ones, so it is never buried. */
  function sortGroup(list, group, waiting, today) {
    return list.slice().sort((a, b) => {
      const wa = waiting(a), wb = waiting(b);
      const ha = wa === null || wa > 0 ? 0 : 1, hb = wb === null || wb > 0 ? 0 : 1;
      if (ha !== hb) return ha - hb;
      const da = a.deadline ? daysTo(a.deadline, today) : 99999, db = b.deadline ? daysTo(b.deadline, today) : 99999;
      if (group === 'closed' && ha) return db - da;
      return da - db || (wb || 0) - (wa || 0);
    });
  }
  function statsOf(campaigns, waiting, today) {
    const sum = (list, f) => list.reduce((n, c) => n + (f(c) || 0), 0);
    const known = campaigns.every((c) => waiting(c) !== null);
    const live = campaigns.filter((c) => groupOf(c, today) === 'live');
    const withWaiting = campaigns.filter((c) => waiting(c) > 0);
    const soon = live.filter((c) => c.deadline && daysTo(c.deadline, today) <= 7 && waiting(c) !== 0);
    const late = campaigns.filter((c) => groupOf(c, today) === 'closed' && waiting(c) > 0);
    const limited = live.filter((c) => c.spots);
    return {
      waiting: known ? sum(campaigns, waiting) : null, waitingIn: known ? withWaiting.length : null,
      soon: known ? soon.length : null, soonWaiting: known ? sum(soon, waiting) : null,
      late: known ? sum(late, waiting) : null, lateIn: known ? late.length : null,
      approved: sum(limited, (c) => c.approved), spots: sum(limited, (c) => c.spots)
    };
  }

  /* every page of the campaign list; a failed page fails the lot */
  async function loadAllCampaigns(fetchPage) {
    const items = [];
    let source = '';
    for (let page = 1; page <= CAMPAIGN_PAGES; page++) {
      const r = await fetchPage(page);
      if (!r.ok) return r;
      source = r.source;
      items.push(...r.data.items);
      if (page >= r.data.totalPages) return { ok: true, items, source, truncated: false };
    }
    return { ok: true, items, source, truncated: true };
  }
  /* the waiting count of each campaign, from every page of the pending list.
     Anything short of the whole list is a failure: a partial count looks true. */
  async function tallyPending(fetchPage) {
    const seen = new Set(), by = {}, removed = [];
    let first = null, last = null;
    for (let page = 1; page <= TALLY_PAGES; page++) {
      const r = await fetchPage(page);
      if (!r.ok) return { ok: false, error: r.error || 'The waiting list could not be loaded.' };
      const d = r.data;
      if (first === null) first = d;
      last = d;
      for (const a of d.items) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        if (a.campaignRemoved) removed.push(a);
        else by[a.campaignId] = (by[a.campaignId] || 0) + 1;
      }
      if (page >= d.totalPages) {
        if (seen.size < Math.min(first.total, last.total)) return { ok: false, error: 'The waiting list changed while it was being counted.' };
        return { ok: true, by, removed, total: seen.size, hiddenTest: first.hiddenTest };
      }
    }
    return { ok: false, error: 'There are too many waiting applications to count per campaign.' };
  }

  /* ------------------------------------------------------------- deciding */
  const decisionsFor = (a) => {
    if (a.status === 'withdrawn' || a.status === 'done') return [];
    return ['approved', 'rejected'].filter((d) => d !== a.status && !(d === 'approved' && a.campaignRemoved));
  };
  function confirmSummary(items, campaign) {
    const approve = items.filter((x) => x.d === 'approved'), reject = items.filter((x) => x.d === 'rejected');
    const warnings = [];
    if (campaign && campaign.spots && approve.length && (campaign.approved || 0) + approve.length > campaign.spots) {
      warnings.push('This makes ' + num((campaign.approved || 0) + approve.length) + ' approved for ' + num(campaign.spots) + ' spots');
    }
    if (reject.some((x) => x.status === 'approved')) warnings.push('Rejecting an approved creator removes any confirmed visit or delivery date');
    const label = approve.length && reject.length ? 'Approve ' + approve.length + ' and reject ' + reject.length
      : approve.length ? (approve.length === 1 ? 'Approve and email' : 'Approve ' + approve.length + ' and email')
        : (reject.length === 1 ? 'Reject and email' : 'Reject ' + reject.length + ' and email');
    return { title: 'Email ' + plural(items.length, 'creator') + ' now?', approve, reject, warnings, label };
  }

  /* answers that certainly changed nothing; any other failure may have gone through */
  const REFUSED = ['conflict', 'rejected', 'bad_request', 'bad_origin', 'not_approver', 'no_access', 'signin', 'not_configured', 'too_many',
    'mock_read_only', 'upstream_refused', 'upstream_busy', 'upstream_off', 'site_not_approver', 'site_own_change', 'site_no_approvers'];
  let sending = false;
  /* one at a time; the first problem ends the run. Returns
     { done: [{item, r}], failed: null | {item, error, unsure}, warning, notSent: [], stopped } */
  async function sendDecisions(items, io) {
    const out = { done: [], failed: null, warning: null, notSent: [], stopped: false };
    if (sending) { out.notSent = items.slice(); out.stopped = true; return out; }
    sending = true;
    let i = 0;
    try {
      for (; i < items.length; i++) {
        if (io.shouldStop && io.shouldStop()) { out.stopped = true; break; }
        const x = items[i];
        let r;
        try { r = await io.post({ action: 'decide', applicationId: x.id, decision: x.d, expectedStatus: x.status }); }
        catch (e) { r = { ok: false, code: 'network', error: 'The dashboard server did not answer.' }; }
        if (!r || !r.ok) {
          out.failed = { item: x, error: (r && r.error) || 'That did not work.', unsure: !r || REFUSED.indexOf(r.code) === -1 };
          i++;
          break;
        }
        out.done.push({ item: x, r });
        if (io.progress) io.progress(out.done.length, items.length);
        if (r.changed && !r.emailSent) out.warning = { item: x, text: 'The decision was saved, but the email could NOT be sent. Contact this creator yourself.' };
        else if (r.auditLogged === false) out.warning = { item: x, text: 'The log entry could not be saved. Tell whoever runs the website.' };
        if (out.warning) { i++; break; }
      }
    } finally { sending = false; }
    out.notSent = items.slice(i);
    return out;
  }

  /* ---------------------------------------------------------- shared html */
  function nav(tab) {
    const summary = !tab || tab === 'summary';
    const link = (href, label, on) => `<a href="${href}"${on ? ' class="on" aria-current="page"' : ''}>${esc(label)}</a>`;
    const main = `<nav class="wa-seg" aria-label="View">${link('#/website/applications', 'By campaign', summary)}${link('#/website/applications/all', 'All applications', !summary)}</nav>`;
    if (summary) return `<div class="wa-nav">${main}</div>`;
    return `<div class="wa-nav">${main}<nav class="wa-seg" aria-label="Status">${K.TABS.applications.map(([k, l]) => link('#/website/applications/' + k, l, k === tab)).join('')}</nav></div>`;
  }
  const testParam = () => (S.showTest ? { includeTest: 'true' } : {});
  const testBox = () => `<label class="wb-check"><input type="checkbox" data-wa="test" data-key="test" ${S.showTest ? 'checked' : ''}> Include test accounts</label>`;
  const campaignsNow = (force) => loadAllCampaigns((page) => K.get('campaigns', Object.assign({ page, pageSize: 50, sort: 'created_desc' }, testParam()), force));
  const loadError = (what, res) => `<div class="wb-note bad" role="alert"><b>Could not load ${esc(what)}.</b> ${esc(res.error || '')} Nothing is shown, because an empty list or a zero would be wrong. <button type="button" class="wb-btn xs" data-wa="retry">Try again</button></div>`;

  /* -------------------------------------------------------------- summary */
  const U = { q: '', only: false, open: {} };

  function closesHtml(c, today) {
    if (!c.deadline) return 'No date';
    const d = daysTo(c.deadline, today);
    if (d < 0) return 'Ended ' + esc(fmtShort(c.deadline));
    const t = d === 0 ? 'Ends today' : d === 1 ? 'Ends tomorrow' : 'In ' + d + ' days';
    return `${d <= 3 ? `<span class="wa-urgent">${t}</span>` : t}<span class="wa-sub">${esc(fmtShort(c.deadline))}</span>`;
  }
  function campRow(c, group, m, showWaiting) {
    const w = m.waiting(c);
    const wait = w === null ? '<span class="wa-sub">—</span>' : w ? `<span class="wa-wait">${num(w)}</span>` : '<span class="wa-sub">None</span>';
    const filled = c.approved == null ? '—' : c.spots
      ? `${num(c.approved)} of ${num(c.spots)}<span class="wa-fill" aria-hidden="true"><i class="${c.approved >= c.spots ? 'full' : ''}" style="width:${Math.min(100, c.approved / c.spots * 100)}%"></i></span>`
      : `${num(c.approved)}<span class="wa-sub">No limit</span>`;
    const review = w !== 0 && m.approver;
    const btn = group === 'draft' && w === 0 ? '' : `<a class="wb-btn${w && m.approver ? ' primary' : ''}" href="#/website/applications/c-${esc(c.id)}" aria-label="${esc((review && w ? 'Review ' + w + ' waiting applications for ' : 'View applications for ') + (c.title || '(untitled)'))}">${review && w ? 'Review' : 'View'}</a>`;
    const statusPill = K.pill(K.CAMPAIGN_STATUS, c.status) + (c.paused ? ' <span class="wb-pill orange">Paused</span>' : '') + (group === 'closed' && c.status === 'published' ? ' <span class="wb-pill">Deadline passed</span>' : '');
    return `<tr role="row"><td role="cell" class="wide"><span class="wa-title">${esc(c.title || '(untitled)')}</span><span class="wa-sub">${esc(c.brand || '—')}</span></td>
      <td role="cell" class="wide">${statusPill}</td>
      ${showWaiting ? `<td role="cell" class="num" data-label="Waiting">${wait}</td>` : ''}
      ${group === 'draft' ? `<td role="cell" data-label="Deadline">${c.deadline ? esc(fmtShort(c.deadline)) : 'No date'}</td>`
        : `<td role="cell" class="num" data-label="Applied">${num(c.applicants)}</td><td role="cell" class="num" data-label="Approved / spots">${filled}</td><td role="cell" class="wide" data-label="${group === 'live' ? 'Closes' : 'Deadline'}">${closesHtml(c, m.today)}</td>`}
      <td role="cell" class="wide"><div class="wa-rowbtns">${btn}</div></td></tr>`;
  }
  const th = (t, isNum) => `<th role="columnheader" scope="col"${isNum ? ' class="num"' : ''}>${t}</th>`;
  function campTable(list, group, caption, m) {
    const showWaiting = group !== 'draft' || list.some((c) => m.waiting(c) !== 0);
    const head = th('Campaign') + th('Status') + (showWaiting ? th('Waiting', 1) : '')
      + (group === 'draft' ? th('Deadline') : th('Applied', 1) + th('Approved / spots', 1) + th(group === 'live' ? 'Closes' : 'Deadline'))
      + th('<span class="sr-only">Actions</span>');
    return `<div class="wa-box"><table class="wa-tbl" role="table"><caption class="sr-only">${esc(caption)}</caption><thead role="rowgroup"><tr role="row">${head}</tr></thead><tbody role="rowgroup">${list.map((c) => campRow(c, group, m, showWaiting)).join('')}</tbody></table></div>`;
  }
  const fold = (key, head, body) => `<details class="wa-group" data-fold="${key}"${U.open[key] ? ' open' : ''}><summary>${head}</summary>${body}</details>`;
  function groupsHtml(m) {
    const q = U.q.trim().toLowerCase();
    const match = (c) => (!q || (c.title + ' ' + c.brand).toLowerCase().indexOf(q) !== -1) && (!U.only || m.waiting(c) !== 0);
    const of = (g) => sortGroup(m.campaigns.filter((c) => groupOf(c, m.today) === g && match(c)), g, m.waiting, m.today);
    const live = of('live'), closed = of('closed'), draft = of('draft');
    let out = '';
    if (!live.length && !closed.length && !draft.length) out = '<div class="wb-empty"><b>No campaign matches</b><br>Clear the search or the filter<br><br><button type="button" class="wb-btn" data-wa="clearq">Clear</button></div>';
    else {
      const busy = closed.filter((c) => m.waiting(c) !== 0), done = closed.filter((c) => m.waiting(c) === 0);
      out += `<section class="wa-group"><h2>Live (${live.length}) <span class="small">On the website, deadline not passed. People waiting first, then the closest deadline</span></h2>${live.length ? campTable(live, 'live', 'Live campaigns', m) : '<div class="wb-empty">No live campaigns here</div>'}</section>`;
      out += `<section class="wa-group"><h2>Closed (${closed.length}) <span class="small">Deadline passed or marked closed, in progress, completed or archived</span></h2>${busy.length ? campTable(busy, 'closed', 'Closed campaigns with people waiting', m) : '<div class="wb-empty">No closed campaign has people waiting</div>'}${done.length ? fold('done', `<h3>Finished, nobody waiting (${done.length})</h3>`, campTable(done, 'closed', 'Finished campaigns', m)) : ''}</section>`;
      if (draft.length) out += fold('draft', `<h2>Drafts and review (${draft.length}) <span class="small">Not on the website</span></h2>`, campTable(draft, 'draft', 'Draft campaigns', m));
    }
    if (m.removed.length && !q) {
      out += fold('removed', `<h3>Waiting applications for removed campaigns (${m.removed.length})</h3>`,
        `<p class="wb-note">These cannot be approved. Open one to reject it.</p><div class="wa-box"><table class="wa-tbl" role="table"><thead role="rowgroup"><tr role="row">${th('Applicant')}${th('Campaign')}${th('Applied')}</tr></thead><tbody role="rowgroup">${m.removed.map((a) =>
          `<tr role="row"><td role="cell" class="wide"><a href="#/website/application/${esc(a.id)}">${esc(a.username || '(no username)')}</a></td><td role="cell">${esc(a.campaignTitle || 'Unknown campaign')}</td><td role="cell">${esc(fmtShort(a.appliedAt))}</td></tr>`).join('')}</tbody></table></div>`);
    }
    return out;
  }
  function statsHtml(m) {
    const s = statsOf(m.campaigns, m.waiting, m.today);
    const card = (label, v, foot) => `<section class="wa-stat"><h2>${esc(label)}</h2><p class="v">${v == null ? '—' : num(v)}</p><p>${esc(foot)}</p></section>`;
    const unknown = 'The waiting count did not load';
    return `<div class="wa-stats">
      ${card('Waiting for a decision', s.waiting, s.waiting == null ? unknown : 'In ' + plural(s.waitingIn, 'campaign'))}
      ${card('Live, closing within 7 days', s.soon, s.soon == null ? unknown : num(s.soonWaiting) + ' waiting there')}
      ${card('Closed, still waiting', s.late, s.late == null ? unknown : s.late ? 'In ' + plural(s.lateIn, 'campaign') + '. Decide these first' : 'Nobody is waiting on a closed campaign')}
      ${card('Approved in live campaigns', s.approved, 'For ' + num(s.spots) + ' spots. Campaigns with no limit left out')}
    </div>`;
  }

  function renderSummary(view, mine) {
    const alive = () => mine === S.seq && view.isConnected;
    const wrap = document.createElement('div');
    wrap.className = 'wb wa';
    view.replaceChildren(wrap);
    let m = null;
    const head = () => `${nav('summary')}<div class="wb-filters">${testBox()}<button type="button" class="wb-btn" data-wa="refresh" data-key="refresh">Refresh</button></div>`;
    const draw = () => {
      wrap.innerHTML = `${head()}${m.sample ? '<p class="wb-note warn" role="note"><b>Sample data.</b> These are made-up numbers for testing. They are not from the website.</p>' : ''}
        <p class="small" role="status">${S.showTest ? 'Counts include test accounts' : 'Test accounts left out' + (m.hiddenTest ? ' (' + plural(m.hiddenTest, 'waiting application') + ' hidden)' : '')}. As of ${esc(fmtShort(m.today))} (Korea time)</p>
        ${m.error ? `<div class="wb-note bad" role="alert"><b>Could not load the waiting counts.</b> ${esc(m.error)} A dash is shown, not zero. <button type="button" class="wb-btn xs" data-wa="retry">Retry</button></div>` : ''}
        ${m.truncated ? '<p class="wb-note warn">There are more campaigns than this screen loads. Some are not listed.</p>' : ''}
        ${m.campaigns.length || m.removed.length ? `${statsHtml(m)}<div class="wb-filters" role="search"><input type="search" data-wa="q" data-key="q" aria-label="Search campaigns by title or brand" placeholder="Search campaign or brand" value="${esc(U.q)}"><label class="wb-check"><input type="checkbox" data-wa="only" data-key="only" ${U.only ? 'checked' : ''}> Only with people waiting</label></div><div data-wa="groups">${groupsHtml(m)}</div>`
          : '<div class="wb-empty"><b>No website campaigns yet</b><br>Applications appear here when creators apply to a published campaign<br><br><a class="wb-btn" href="#/website/campaigns">Open website campaigns</a></div>'}`;
    };
    const load = async (force) => {
      wrap.innerHTML = head() + K.skeleton('Loading campaigns');
      if (force) K.bust();
      if (S.edit === null) await K.loadEdit();
      const camps = await campaignsNow(force);
      if (!alive()) return;
      if (!camps.ok) { wrap.innerHTML = head() + loadError('applications', camps); return; }
      const key = String(S.showTest);
      let t = S.tally && S.tally.key === key && Date.now() - S.tally.at < 30000 ? S.tally.res : null;
      if (!t) {
        t = await tallyPending((page) => K.get('applications', Object.assign({ status: 'pending', page, pageSize: 50, sort: 'created_asc' }, testParam()), force));
        if (!alive()) return;
        if (t.ok) S.tally = { key, at: Date.now(), res: t };
      }
      m = {
        campaigns: camps.items, truncated: camps.truncated, sample: camps.source === 'sample', today: K.koreaToday(), approver: S.approver && S.edit === true,
        waiting: (c) => (t.ok ? t.by[c.id] || 0 : null), removed: t.ok ? t.removed : [], hiddenTest: t.ok ? t.hiddenTest : null, error: t.ok ? '' : t.error
      };
      draw();
    };
    const redrawGroups = () => { const box = wrap.querySelector('[data-wa="groups"]'); if (box) box.innerHTML = groupsHtml(m); };
    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-wa]');
      if (!b) return;
      if (b.dataset.wa === 'retry' || b.dataset.wa === 'refresh') load(true);
      else if (b.dataset.wa === 'clearq') { U.q = ''; U.only = false; draw(); }
    });
    wrap.addEventListener('change', (e) => {
      const k = e.target.dataset.wa;
      if (k === 'test') { S.showTest = e.target.checked; load(false); }
      else if (k === 'only') { U.only = e.target.checked; redrawGroups(); }
    });
    wrap.addEventListener('input', (e) => { if (e.target.dataset.wa === 'q') { U.q = e.target.value; redrawGroups(); } });
    wrap.addEventListener('toggle', (e) => { if (e.target.dataset && e.target.dataset.fold) U.open[e.target.dataset.fold] = e.target.open; }, true);
    return load(false);
  }

  /* --------------------------------------------------- review one campaign */
  const fresh = (cid) => ({ cid, status: 'pending', sort: 'created_asc', page: 1, q: '', how: 'list', idx: 0, sel: {}, marks: {}, note: '' });
  let R = fresh('');
  let current = null;            /* reload() of the review screen on the page now */
  let opening = false;           /* brand picks are being read again before the confirm box */
  const reviewHash = (cid) => '#/website/applications/c-' + cid;
  const markCount = () => Object.keys(R.marks).length;

  /* leaving with unsent marks asks first; while sending, the screen stays. This
     listener is added before the dashboard's own, so it can hold the screen. */
  function guard(e) {
    if (!R.cid || root.location.hash === reviewHash(R.cid)) return;
    const n = markCount();
    if (!sending && (!n || root.confirm('Drop ' + plural(n, 'mark') + ' and leave? They have not been sent, and no one was emailed.'))) {
      /* a confirm or result box must not stay over the next screen */
      document.querySelectorAll('dialog.wa-dlg').forEach((d) => d.close());
      R = fresh('');
      return;
    }
    e.stopImmediatePropagation();
    root.history.replaceState(null, '', reviewHash(R.cid));
  }
  if (!inNode) {
    root.addEventListener('hashchange', guard);
    root.addEventListener('beforeunload', (e) => { if (markCount() || sending) { e.preventDefault(); e.returnValue = ''; } });
  }

  /* sign-out, a lock or refused access: forget the marks and names and take the
     box down. Removing the box also ends a send before its next request. */
  function reset() {
    document.querySelectorAll('dialog.wa-dlg').forEach((d) => d.remove());
    R = fresh('');
    current = null;
    opening = false;
    S.tally = null;
  }

  const addMark = (a, d) => {
    if (decisionsFor(a).indexOf(d) === -1) return false;
    if (!R.marks[a.id] && markCount() >= BATCH_MAX) { R.note = 'You have ' + BATCH_MAX + ' marked. Send these first.'; return false; }
    R.note = '';
    R.marks[a.id] = { id: a.id, d, status: a.status, name: a.fullName || '', handle: K.instagramHandle(a.instagram) || a.username || '', test: !!a.isTest, picked: false };
    return true;
  };

  /* ------------------------------------------------------------ the dialog */
  function dialog() {
    const dlg = document.createElement('dialog');
    dlg.className = 'wb wa-dlg';
    dlg.setAttribute('aria-labelledby', 'waDlgTitle');
    /* Escape means the safe choice; while sending it does nothing */
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (sending) return; const safe = dlg.querySelector('[data-first]'); if (safe) safe.click(); });
    dlg.addEventListener('close', () => { if (sending) dlg.showModal(); else dlg.remove(); });
    document.body.appendChild(dlg);
    return dlg;
  }
  const who = (x) => `${esc(x.name || x.handle || '(no name)')}${x.handle ? ` <span class="small">@${esc(x.handle)}</span>` : ''}`;
  /* nothing is sent from here until the confirm button in this dialog is pressed */
  function confirmSend(items, campaign, picks, after) {
    if (sending || !items.length || items.length > BATCH_MAX) return;
    const c = confirmSummary(items, campaign);
    if (!picks) c.warnings.unshift('Brand picks could not be read, so this list does not show who the brand picked. Check the campaign page before sending.');
    const readAt = picks ? `<p class="small">Brand picks read ${esc(K.fmtWhen(picks.readAt))}${!picks.hasList ? '. No brand list for this campaign' : picks.sent ? '' : '. The brand has not sent its selection yet'}.</p>` : '';
    if (picks && picks.sent) {
      const not = c.approve.filter((x) => !x.picked).length;
      if (not) c.warnings.push(plural(not, 'creator') + ' to be approved ' + (not === 1 ? 'was' : 'were') + ' not picked by the brand');
    }
    const list = (title, l) => (l.length ? `<h3>${title} (${l.length})</h3><ul tabindex="0">${l.map((x) => `<li><span>${who(x)}${K.testTag(x.test)}</span>${x.picked ? '<span class="wa-pick">Brand picked</span>' : ''}</li>`).join('')}</ul>` : '');
    const dlg = dialog();
    dlg.innerHTML = `<div class="wa-dlg-in"><h2 id="waDlgTitle">${esc(c.title)}</h2>
      <p>Each creator is emailed as soon as you send. An email cannot be taken back. Changing a decision later sends a second email.</p>
      ${c.warnings.map((w) => `<p class="wb-note warn">${esc(w)}</p>`).join('')}${readAt}${list('Approve', c.approve)}${list('Reject', c.reject)}
      ${items.length > 1 ? '<label class="wb-check"><input type="checkbox" data-d="ok"> I checked these names</label>' : ''}
      <div class="wb-actions"><button type="button" class="wb-btn" data-first data-d="no">Back to list</button>
      <button type="button" class="wb-btn ${c.approve.length ? 'primary' : 'danger'}" data-d="yes" ${items.length > 1 ? 'disabled' : ''}>${esc(c.label)}</button></div></div>`;
    const q = (k) => dlg.querySelector('[data-d="' + k + '"]');
    q('no').addEventListener('click', () => dlg.close());
    if (q('ok')) q('ok').addEventListener('change', (e) => { q('yes').disabled = !e.target.checked; });
    q('yes').addEventListener('click', () => { q('yes').disabled = true; run(dlg, items, after); }, { once: true });
    dlg.showModal();
    q('no').focus();
  }
  async function run(dlg, items, after) {
    let stop = false;
    dlg.innerHTML = `<div class="wa-dlg-in"><h2 id="waDlgTitle">Sending decisions</h2><p>Keep this tab open.</p>
      <progress max="${items.length}" value="0" aria-label="Decisions sent"></progress><p data-d="n" role="status">0 of ${items.length}</p>
      <div class="wb-actions"><button type="button" class="wb-btn" data-d="stop">Stop after this one</button></div></div>`;
    const stopBtn = dlg.querySelector('[data-d="stop"]');
    stopBtn.addEventListener('click', () => { stop = true; stopBtn.disabled = true; stopBtn.textContent = 'Stopping'; });
    stopBtn.focus();
    const out = await sendDecisions(items, {
      post: (body) => K.post('person', body), shouldStop: () => stop || !dlg.isConnected,
      progress: (i, n) => { dlg.querySelector('progress').value = i; dlg.querySelector('[data-d="n"]').textContent = i + ' of ' + n; }
    });
    /* sent ones are done with; a failed one needs a fresh look before it can be marked again */
    out.done.forEach((x) => { delete R.marks[x.item.id]; delete R.sel[x.item.id]; });
    if (out.failed) { delete R.marks[out.failed.item.id]; delete R.sel[out.failed.item.id]; }
    K.bust();
    const emailed = out.done.filter((x) => x.r.changed && x.r.emailSent).length;
    const unchanged = out.done.filter((x) => !x.r.changed);
    const bad = out.failed || out.warning;
    const left = out.notSent.length;
    dlg.innerHTML = `<div class="wa-dlg-in"><h2 id="waDlgTitle">${bad ? 'Stopped: there was a problem' : left ? 'Stopped' : 'Finished'}</h2>
      <p role="status">${plural(emailed, 'creator')} decided and emailed.${left ? ' ' + num(left) + ' not sent, still marked.' : ''}</p>
      ${out.failed ? `<div class="wb-note bad" role="alert"><b>${who(out.failed.item)}</b><br>${esc(out.failed.error)} ${out.failed.unsure ? 'It may have gone through. Open this application and check before sending again. If the status already changed, the email may not have been sent: contact the creator.' : 'Nothing changed for this person. Check the application before marking again.'}</div>` : ''}
      ${out.warning ? `<div class="wb-note bad" role="alert"><b>${who(out.warning.item)}</b><br>${esc(out.warning.text)}</div>` : ''}
      ${unchanged.length ? `<p class="wb-note">${unchanged.map((x) => who(x.item) + ': already ' + esc(x.r.status) + ', no email sent').join('<br>')}</p>` : ''}
      <div class="wb-actions"><button type="button" class="wb-btn primary" data-first data-d="done">Done</button></div></div>`;
    const done = dlg.querySelector('[data-d="done"]');
    done.addEventListener('click', () => { dlg.close(); if (after) after(); });
    done.focus();
  }

  /* ------------------------------------------------------------ the screen */
  const pickTag = (a, picks) => {
    const p = picks && picks.picks[a.id];
    return p ? `<span class="wa-pick">${p === 'accept' ? 'Brand picked' : 'Brand: optional'}${picks.sent ? '' : ' (not sent yet)'}</span>` : '';
  };
  async function fetchPicks(cid) {
    try {
      const res = await fetch('/api/website/brand-picks?campaignId=' + encodeURIComponent(cid), { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10000) });
      const j = await res.json();
      return res.ok && j.ok === true && j.data && j.data.picks ? Object.assign({ readAt: new Date().toISOString() }, j.data) : null;
    } catch (e) { return null; }
  }
  const DECIDE_WORD = { approved: ['ap', 'Approve'], rejected: ['rj', 'Reject'] };
  function markButtons(a, attr) {
    const m = R.marks[a.id];
    return decisionsFor(a).map((d) => {
      const [cls, label] = DECIDE_WORD[d], on = !!m && m.d === d;
      return `<button type="button" class="wb-btn wa-${cls}" data-wa="${attr}" data-d="${d}" data-id="${esc(a.id)}" data-key="${attr}-${cls}-${esc(a.id)}" aria-pressed="${on}" aria-label="${esc(label + ' ' + (a.fullName || a.username || 'this application'))}"${sending ? ' disabled' : ''}>${label}${attr === 'one' ? ` <kbd aria-hidden="true">${label[0]}</kbd>` : ''}</button>`;
    }).join('');
  }
  const shownRows = (rows) => {
    const q = R.q.trim().toLowerCase();
    return q ? rows.filter((a) => [a.fullName, a.instagram, a.nationality, a.username].join(' ').toLowerCase().indexOf(q) !== -1) : rows;
  };
  function listHtml(list, picks) {
    const n = Object.keys(R.sel).length;
    const all = list.length && list.every((a) => R.sel[a.id]);
    return `<div class="wb-filters"><label class="wb-check"><input type="checkbox" data-wa="selall" data-key="selall" ${all ? 'checked' : ''}> Select the ${list.length} on this page</label>
      ${n ? `<span>${n} selected</span><button type="button" class="wb-btn" data-wa="bulk" data-d="approved" data-key="bulk-ap">Mark approve</button><button type="button" class="wb-btn danger" data-wa="bulk" data-d="rejected" data-key="bulk-rj">Mark reject</button><button type="button" class="wb-btn ghost" data-wa="selnone">Clear selection</button>` : ''}</div>
      <div class="wa-box"><table class="wa-tbl" role="table"><caption class="sr-only">Applicants</caption><thead role="rowgroup"><tr role="row">${th('Applicant')}${th('Followers', 1)}${th('Nationality')}${th('Content type')}${th('Applied')}${th('Status')}${th('<span class="sr-only">Decision</span>')}</tr></thead><tbody role="rowgroup">${list.map((a) => {
    const m = R.marks[a.id], name = a.fullName || '(no name)';
    return `<tr role="row" class="${m ? 'marked-' + m.d : ''}"><td role="cell" class="wide"><div class="wa-who"><label class="wa-hit"><input type="checkbox" data-wa="sel" data-id="${esc(a.id)}" data-key="s-${esc(a.id)}" aria-label="${esc('Select ' + name)}" ${R.sel[a.id] ? 'checked' : ''}></label>
        <span><span class="wa-title">${esc(name)}${K.testTag(a.isTest)}</span><span class="wa-sub">${K.instagramLink(a.instagram)}</span>${pickTag(a, picks)}</span><span class="sp"></span><button type="button" class="wb-btn ghost" data-wa="open" data-id="${esc(a.id)}" data-key="o-${esc(a.id)}" aria-label="${esc('Details of ' + name)}">Details</button></div></td>
        <td role="cell" class="num" data-label="Followers">${num(a.instagramFollowers)}</td><td role="cell" data-label="Nationality">${esc(a.nationality || '—')}</td><td role="cell" data-label="Content type">${esc(K.contentTypeText(a) || '—')}</td>
        <td role="cell" data-label="Applied">${esc(fmtShort(K.fmtWhenDay(a.appliedAt)))}</td>
        <td role="cell" data-label="Status">${K.pill(K.APPLICATION_STATUS, a.status)}${a.campaignRemoved ? ' <span class="wb-pill orange">Campaign removed</span>' : ''}${m ? `<span class="wa-sub">Marked ${m.d === 'approved' ? 'approve' : 'reject'}, not sent</span>` : ''}</td>
        <td role="cell" class="wide"><div class="wa-rowbtns">${markButtons(a, 'mark')}</div></td></tr>`;
  }).join('')}</tbody></table></div>`;
  }
  function oneHtml(list, picks, messages) {
    R.idx = Math.max(0, Math.min(R.idx, list.length - 1));
    const a = list[R.idx], m = R.marks[a.id], msg = messages[a.id];
    const row = (k, html) => `<div><dt>${k}</dt><dd>${html || '<span class="wb-none">Not provided</span>'}</dd></div>`;
    const message = !msg || msg === 'loading' ? '<span class="small" role="status">Loading</span>' : msg.error ? `<span class="small">Could not load the message.</span> <button type="button" class="wb-btn xs" data-wa="msgretry">Retry</button>`
      : msg.text ? `<span class="wb-lines">${esc(msg.text)}</span>` : '';
    return `<section class="wa-one" data-wa="card"><p class="small">${R.idx + 1} of ${list.length} on this page</p>
      <h2 tabindex="-1" data-key="oneName">${esc(a.fullName || '(no name)')}${K.testTag(a.isTest)}</h2><p>${K.instagramLink(a.instagram)} ${pickTag(a, picks)}</p>
      <p>${K.pill(K.APPLICATION_STATUS, a.status)}${m ? ` <b>Marked ${m.d === 'approved' ? 'approve' : 'reject'}, not sent</b>` : ''}</p>
      <dl class="wb-sheet">${row('Followers', a.instagramFollowers == null ? '' : num(a.instagramFollowers))}${row('Nationality', esc(a.nationality))}${row('Applied', esc(K.fmtWhen(a.appliedAt)))}${row('Type of content', esc(K.contentTypeText(a)))}${row('Preferred visit (not confirmed)', esc(K.preferredText(a)))}${row('Secondary usage rights', esc(K.usageText(a)))}${row('Message', message)}</dl>
      <div class="wb-actions">${markButtons(a, 'one')}<span class="sp"></span><button type="button" class="wb-btn" data-wa="prev" data-key="prev" ${R.idx === 0 ? 'disabled' : ''}>Previous <kbd aria-hidden="true">K</kbd></button><button type="button" class="wb-btn" data-wa="next" data-key="next" ${R.idx >= list.length - 1 ? 'disabled' : ''}>Skip <kbd aria-hidden="true">J</kbd></button></div>
      <p class="small"><a href="#/website/application/${esc(a.id)}">Open the full application</a>. Keys A, R, J, K work while this card has focus. Nothing is emailed until you press Review and send.</p></section>`;
  }

  function renderReview(view, mine, cid) {
    if (R.cid !== cid) R = fresh(cid);
    const alive = () => mine === S.seq && view.isConnected;
    const wrap = document.createElement('div');
    wrap.className = 'wb wa';
    view.replaceChildren(wrap);
    let camp = null, data = null, waiting = null, picks = null, full = false, asked = 0;
    const messages = {};
    const back = '<div class="wb-pagehead"><a class="wb-btn ghost" href="#/website/applications">Back to all campaigns</a></div>';

    const paint = (focusKey) => {
      const active = document.activeElement, key = focusKey || (active && wrap.contains(active) ? active.dataset.key : '');
      const caret = active && active.type === 'search' ? active.selectionStart : null;
      const g = groupOf(camp, K.koreaToday()), list = shownRows(data.items);
      const tab = (k, label) => `<button type="button" data-wa="status" data-d="${k}" data-key="t-${k}" class="${R.status === k ? 'on' : ''}" aria-pressed="${R.status === k}">${label}</button>`;
      const how = (k, label) => `<button type="button" data-wa="how" data-d="${k}" data-key="h-${k}" class="${R.how === k ? 'on' : ''}" aria-pressed="${R.how === k}">${label}</button>`;
      const ap = Object.keys(R.marks).filter((i) => R.marks[i].d === 'approved').length;
      const empty = R.q ? '<div class="wb-empty"><b>No match on this page</b><br>Other pages are not searched<br><br><button type="button" class="wb-btn" data-wa="clearq">Clear search</button></div>'
        : `<div class="wb-empty">${R.status === 'pending' ? '<b>Nobody is waiting</b><br>Every application for this campaign has an answer' : 'No applications in this tab'}</div>`;
      wrap.innerHTML = `${back}
        <div class="wb-pagehead"><div><h2>${esc(camp.title || '(untitled)')}</h2><p>${esc(camp.brand || '')} · ${esc((K.CAMPAIGN_STATUS[camp.status] || K.CAMPAIGN_STATUS.unknown)[0])}${camp.paused ? ', paused' : ''} · ${camp.deadline ? (daysTo(camp.deadline, K.koreaToday()) < 0 ? 'deadline passed ' : 'closes ') + esc(fmtShort(camp.deadline)) : 'no deadline'}</p></div><span class="sp"></span>${testBox()}<button type="button" class="wb-btn" data-wa="reload" data-key="reload">Refresh</button><a class="wb-btn" href="#/website/campaign/${esc(camp.id)}">Campaign page (brand list and picks)</a></div>
        <p><b>${waiting == null ? '—' : num(waiting)}</b> waiting · <b>${num(camp.approved)}</b> approved${camp.spots ? ` of <b>${num(camp.spots)}</b> spots` : ', no spot limit'} · <b>${num(camp.applicants)}</b> applied</p>
        ${camp.spots && camp.approved >= camp.spots ? '<p class="wb-note warn">All spots are taken. Approving more is still possible.</p>' : ''}
        ${g === 'closed' && waiting ? `<p class="wb-note warn">This campaign is closed and ${plural(waiting, 'application')} still ${waiting === 1 ? 'has' : 'have'} no answer.</p>` : ''}
        ${full ? (picks ? `<p class="small">${picks.hasList ? 'Brand picks are marked' + (picks.sent ? '' : '. The brand has not sent its selection yet') : 'No brand list in the dashboard for this campaign, so no brand picks show'}.</p>`
          : '<p class="wb-note warn">Brand picks could not be read. Check the campaign page before approving.</p>')
          : '<p class="wb-note info">Only approvers, with editing switched on, can see personal details and approve or reject. You see usernames and status.</p>'}
        <div class="wb-filters"><div class="wa-seg" role="group" aria-label="Status">${tab('pending', 'Waiting')}${tab('approved', 'Approved')}${tab('rejected', 'Rejected')}${tab('all', 'All')}</div>
          ${full ? `<div class="wa-seg" role="group" aria-label="Review mode">${how('list', 'List')}${how('one', 'One at a time')}</div>` : ''}
          <select data-wa="sort" data-key="sort" aria-label="Sort"><option value="created_asc"${R.sort === 'created_asc' ? ' selected' : ''}>Waiting longest first</option><option value="created_desc"${R.sort === 'created_desc' ? ' selected' : ''}>Newest first</option></select>
          ${full ? `<input type="search" data-wa="q" data-key="q" aria-label="Search name, handle or nationality on this page" placeholder="Search this page" value="${esc(R.q)}">` : ''}</div>
        ${R.note ? `<p class="wb-note info" role="status">${esc(R.note)}</p>` : ''}
        ${!full ? (data.items.length ? `<div class="wa-box"><table class="wa-tbl" role="table"><thead role="rowgroup"><tr role="row">${th('Username')}${th('Applied')}${th('Status')}</tr></thead><tbody role="rowgroup">${data.items.map((a) => `<tr role="row"><td role="cell" class="wide">${esc(a.username || '(no username)')}</td><td role="cell">${esc(fmtShort(a.appliedAt))}</td><td role="cell">${K.pill(K.APPLICATION_STATUS, a.status)}</td></tr>`).join('')}</tbody></table></div>` : empty)
          : !list.length ? empty : R.how === 'one' ? oneHtml(list, picks, messages) : listHtml(list, picks)}
        ${data.totalPages > 1 ? `<div class="wb-pager"><button type="button" class="wb-btn" data-wa="page" data-d="-1" data-key="pg-p" ${data.page <= 1 ? 'disabled' : ''}>Previous page</button><span class="small">Page ${num(data.page)} of ${num(data.totalPages)} · ${num(data.total)} applications</span><button type="button" class="wb-btn" data-wa="page" data-d="1" data-key="pg-n" ${data.page >= data.totalPages ? 'disabled' : ''}>Next page</button></div>` : ''}
        ${full && markCount() ? `<div class="wa-tray" role="region" aria-label="Marked decisions"><span><b>${ap} to approve, ${markCount() - ap} to reject</b> <span class="small">Nothing sent yet. Up to ${BATCH_MAX} at a time</span></span><span class="sp"></span><button type="button" class="wb-btn ghost" data-wa="clearmarks" data-key="clearmarks">Clear marks</button><button type="button" class="wb-btn primary" data-wa="send" data-key="send">Review and send</button></div>` : ''}
        <span class="sr-only" role="status" aria-live="polite">${markCount() ? plural(markCount(), 'decision') + ' marked, not sent' : ''}</span>`;
      if (key) {
        let el = wrap.querySelector('[data-key="' + key + '"]');
        if (!el || el.disabled) el = wrap.querySelector('[data-key="oneName"]') || wrap.querySelector('h2');
        if (el) { el.focus(); if (caret !== null && el.setSelectionRange) el.setSelectionRange(caret, caret); }
      }
      if (full && R.how === 'one' && list.length) message(list[R.idx].id);
    };

    /* one read per person shown (recorded by the website, like opening the application) */
    async function message(id) {
      if (messages[id]) return;
      messages[id] = 'loading';
      const r = await K.post('person', { action: 'application', applicationId: id });
      messages[id] = r.ok ? { text: r.application.message || '' } : { error: true };
      const list = shownRows(data.items);
      if (alive() && R.how === 'one' && list[R.idx] && list[R.idx].id === id) paint();
    }

    const load = async () => {
      const turn = ++asked;
      wrap.innerHTML = back + K.skeleton('Loading applications');
      if (S.edit === null) await K.loadEdit();
      const camps = await campaignsNow(false);
      if (!alive() || turn !== asked) return;
      if (!camps.ok) { wrap.innerHTML = back + loadError('the campaign', camps); return; }
      camp = camps.items.find((c) => c.id === cid);
      if (!camp) { wrap.innerHTML = back + '<div class="wb-empty"><b>That campaign is not in the list.</b><br>It may have been removed. <a href="#/website/applications/all">See all applications</a></div>'; return; }
      full = S.approver && S.edit === true && camps.source !== 'sample';
      const status = R.status === 'all' ? {} : { status: R.status };
      const rows = full
        ? K.post('person', Object.assign({ action: 'applications', forCampaign: cid, page: R.page, sort: R.sort, includeTest: S.showTest }, status)).then((r) => (r.ok ? { ok: true, data: r } : r))
        : K.get('applications', Object.assign({ campaignId: cid, page: R.page, pageSize: 25, sort: R.sort }, status, testParam()), true);
      const [res, count, p] = await Promise.all([rows,
        K.get('applications', Object.assign({ campaignId: cid, status: 'pending', page: 1, pageSize: 1 }, testParam()), true),
        full ? fetchPicks(cid) : null]);
      if (!alive() || turn !== asked) return;
      if (!res.ok) { wrap.innerHTML = back + loadError('applications', res); return; }
      data = res.data; waiting = count.ok ? count.data.total : null; picks = p;
      if (!data.items.length && data.totalPages && R.page > data.totalPages) { R.page = data.totalPages; return load(); }
      Object.values(R.marks).forEach((m) => { m.picked = !!(picks && picks.picks[m.id]); });
      paint();
    };
    current = load;
    const reload = () => { R.page = 1; R.idx = 0; R.sel = {}; load(); };
    const byId = (id) => data.items.find((a) => a.id === id);
    const mark = (a, d) => {
      if (R.marks[a.id] && R.marks[a.id].d === d) { delete R.marks[a.id]; R.note = ''; return false; }
      const ok = addMark(a, d);
      if (ok) R.marks[a.id].picked = !!(picks && picks.picks[a.id]);
      return ok;
    };
    const markOne = (d) => {
      const list = shownRows(data.items), a = list[R.idx];
      if (!a) return;
      if (mark(a, d) && R.idx < list.length - 1) R.idx++;
      paint('oneName');
    };

    /* the picks on screen may be old: they are read again before the box lists who gets an email */
    const openConfirm = async (button) => {
      if (opening || sending) return;
      opening = true;
      button.disabled = true;
      const marks = R, latest = await fetchPicks(cid);
      opening = false;
      /* left, signed out or redrawn while reading: open nothing */
      if (R !== marks || !alive()) return;
      picks = latest;
      Object.values(R.marks).forEach((m) => { m.picked = !!(picks && picks.picks[m.id]); });
      paint('send');
      confirmSend(Object.values(R.marks), camp, picks, () => { if (current) current(); });
    };

    wrap.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-wa]');
      if (!b) return;
      const act = b.dataset.wa, d = b.dataset.d, id = b.dataset.id;
      if (act === 'retry' || act === 'reload') { K.bust(); load(); }
      else if (act === 'status') { R.status = d; reload(); }
      else if (act === 'page') { R.page += +d; R.idx = 0; R.sel = {}; R.q = ''; load(); }
      else if (sending || !data) return;
      else if (act === 'how') { R.how = d; R.idx = 0; paint(); }
      else if (act === 'mark') { mark(byId(id), d); paint(); }
      else if (act === 'one') markOne(d);
      else if (act === 'bulk') { Object.keys(R.sel).forEach((i) => { const a = byId(i); if (a) addMark(a, d) && (R.marks[i].picked = !!(picks && picks.picks[i])); }); R.sel = {}; paint('send'); }
      else if (act === 'selnone') { R.sel = {}; paint('selall'); }
      else if (act === 'clearmarks') { R.marks = {}; R.note = ''; paint('selall'); }
      else if (act === 'open') { R.how = 'one'; R.idx = shownRows(data.items).findIndex((a) => a.id === id); paint('oneName'); }
      else if (act === 'prev' || act === 'next') { R.idx += act === 'next' ? 1 : -1; paint('oneName'); }
      else if (act === 'msgretry') { delete messages[shownRows(data.items)[R.idx].id]; paint(); }
      else if (act === 'clearq') { R.q = ''; paint(); }
      else if (act === 'send') openConfirm(b);
    });
    wrap.addEventListener('change', (e) => {
      const act = e.target.dataset.wa, id = e.target.dataset.id;
      if (act === 'test') { S.showTest = e.target.checked; R.marks = {}; reload(); }
      else if (act === 'sort') { R.sort = e.target.value; reload(); }
      else if (act === 'sel') { if (e.target.checked) R.sel[id] = true; else delete R.sel[id]; paint(); }
      else if (act === 'selall') { R.sel = {}; if (e.target.checked) shownRows(data.items).forEach((a) => { R.sel[a.id] = true; }); paint(); }
    });
    wrap.addEventListener('input', (e) => { if (e.target.dataset.wa === 'q') { R.q = e.target.value; R.idx = 0; R.sel = {}; paint(); } });
    wrap.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || !e.target.closest('[data-wa="card"]')) return;
      const k = e.key.toLowerCase();
      if (k !== 'a' && k !== 'r' && k !== 'j' && k !== 'k') return;
      e.preventDefault(); e.stopPropagation();
      if (sending) return;
      if (k === 'a') markOne('approved');
      else if (k === 'r') markOne('rejected');
      else { R.idx += k === 'j' ? 1 : -1; paint('oneName'); }
    });
    return load();
  }

  function render(view, mine, tab) {
    const m = /^c-([a-f0-9]{24})$/.exec(tab || '');
    if (m && ID_RE.test(m[1])) return renderReview(view, mine, m[1]);
    return renderSummary(view, mine);
  }

  const api = { render, nav, reset, _t: { BATCH_MAX, groupOf, sortGroup, statsOf, loadAllCampaigns, tallyPending, decisionsFor, confirmSummary, sendDecisions, groupsHtml, listHtml } };
  if (inNode) module.exports = api;
  else root.WebsiteApplications = api;
})(typeof window !== 'undefined' ? window : globalThis);
