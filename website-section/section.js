/* Website section, release R1: read only.

   Four screens (Overview, Website campaigns, Applications, Website
   creators) that show what the website holds. The browser asks THIS
   dashboard's server (/api/website/*); the server holds the key and the
   allow-lists (server/website-api.js). Nothing here writes anything, and
   nothing here has a key.

   Rules this file keeps:
     - a failed load shows "Could not load", never a zero or an empty list;
     - a figure the website does not record yet says "Not tracked yet";
     - test accounts are left out unless the box is ticked;
     - sample data (development mock) is labelled "sample" on screen;
     - every piece of data is escaped before it reaches the page;
     - anything that would change data is absent or disabled with "Not yet".

   The lists are paged by the website (25 a page), so every filter here is
   one the website itself supports; nothing is filtered in the browser over
   a partial list.

   Loaded as a plain script before the dashboard's own. index.html calls
   WebsiteSection.panel / title / tabs / render. */

(function (root) {
  'use strict';

  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const CACHE_MS = 60 * 1000;     /* the server caches a few minutes more; this only spares re-clicks */
  const PAGE_SIZE = 25;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));

  /* ---------------------------------------------------------------- dates
     Dates are plain YYYY-MM-DD strings (the website's own Korean calendar
     day), formatted from the string so the browser's time zone cannot move a
     day. "Today" is the website's as-of day, not the browser's. */
  const parts = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? [+m[1], +m[2], +m[3]] : null; };
  function fmtDate(iso) { const p = parts(iso); return p ? MON[p[1] - 1] + ' ' + p[2] + ', ' + p[0] : '—'; }
  function fmtShort(iso) { const p = parts(iso); return p ? MON[p[1] - 1] + ' ' + p[2] : ''; }
  function monthName(ym) { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? MON[+m[2] - 1] : ''; }

  const PERIOD = {
    day:   { noun: 'per day',   span: 'the last 14 days',  now: 'today',      prev: 'yesterday' },
    week:  { noun: 'per week',  span: 'the last 12 weeks', now: 'this week',  prev: 'last week' },
    month: { noun: 'per month', span: 'the last 6 months', now: 'this month', prev: 'last month' }
  };

  /* The website sends the series ready counted (30 days, 12 weeks, 12 months);
     these only choose how many to draw and label them. */
  function chartPoints(s, per) {
    if (per === 'day') return s.daily.slice(-14).map((r) => ({ label: fmtShort(r.date), v: r.count }));
    if (per === 'week') return s.weekly.slice(-12).map((r) => ({ label: 'Wk ' + fmtShort(r.weekStart), v: r.count }));
    return s.monthly.slice(-6).map((r) => ({ label: monthName(r.month), v: r.count }));
  }
  /* This period so far, and the one before. A day is compared with yesterday;
     a week or month is shown next to the previous WHOLE one as a plain figure,
     not as a change (the current one is not finished). */
  function periodFigure(s, per) {
    if (per === 'day') {
      const prev = s.daily.length > 1 ? s.daily[s.daily.length - 2].count : null;
      return { now: s.today, text: deltaText(s.today, prev) };
    }
    const arr = per === 'week' ? s.weekly : s.monthly;
    const prev = arr.length > 1 ? arr[arr.length - 2].count : null;
    return { now: per === 'week' ? s.thisWeek : s.thisMonth, text: prev == null ? 'no earlier data to compare' : PERIOD[per].prev + ' (whole): ' + num(prev) };
  }
  function deltaText(c, p) {
    if (p == null) return 'no earlier data to compare';
    const x = c - p;
    return (x > 0 ? '+' : x < 0 ? '-' : '') + Math.abs(x) + ' vs yesterday';
  }

  /* ---------------------------------------------------------------- state */
  const S = {
    per: 'day', showTest: false, seq: 0, mode: null, totals: {}, access: null, probing: false, lastProbe: 0,
    cache: {}, pending: {},
    q: {
      creators: { username: '', sort: 'joined_desc', page: 1 },
      applications: { campaignId: '', sort: 'created_desc', page: 1, tab: null },
      campaigns: { sort: 'created_desc', page: 1, tab: null }
    }
  };
  const USERNAME_RE = /^[a-z0-9._]{1,30}$/;

  /* ------------------------------------------------------------ the server */
  function buildQuery(params) {
    return Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== '' && params[k] !== null).sort()
      .map((k) => k + '=' + encodeURIComponent(String(params[k]))).join('&');
  }
  async function request(name, qs, fresh) {
    let res;
    try {
      res = await fetch('/api/website/' + name + (qs || fresh ? '?' : '') + qs + (fresh ? (qs ? '&' : '') + 'fresh=1' : ''), { credentials: 'same-origin', headers: { accept: 'application/json' } });
    } catch (e) {
      return { ok: false, code: 'network', error: 'The dashboard server did not answer.' };
    }
    let body = null;
    try { body = await res.json(); } catch (e) { /* not json: handled below */ }
    if (res.ok && body && body.ok === true && body.data && typeof body.data === 'object') return body;
    if (res.status === 401) return { ok: false, code: 'signin', error: 'Your sign-in has ended. Sign in again.' };
    if (res.status === 403) { S.access = false; return { ok: false, code: 'no_access', error: 'You do not have access to the Website section.' }; }
    return { ok: false, code: (body && body.code) || 'error',
      error: body && typeof body.error === 'string' ? body.error.slice(0, 200) : 'The website data could not be loaded.' };
  }
  const keyOf = (name, qs) => name + '?' + qs;
  const fresh = (name, params) => { const c = S.cache[keyOf(name, buildQuery(params || {}))]; return c && Date.now() - c.at < CACHE_MS ? c.res : null; };
  function get(name, params, force) {
    const qs = buildQuery(params || {}), key = keyOf(name, qs);
    if (!force) { const c = fresh(name, params); if (c) return Promise.resolve(c); }
    if (S.pending[key]) return S.pending[key];
    S.pending[key] = request(name, qs, force).then((res) => {
      delete S.pending[key];
      if (res.ok) {
        S.cache[key] = { at: Date.now(), res };
        const keys = Object.keys(S.cache);
        if (keys.length > 60) delete S.cache[keys[0]];
        noteLoaded(name, params || {}, res);
      } else delete S.cache[key];                 /* a failure is never kept as an answer */
      return res;
    });
    return S.pending[key];
  }
  /* the menu shows counts and the "sample" mark once something has loaded */
  function noteLoaded(name, params, res) {
    S.mode = res.source === 'sample' ? 'sample' : 'live';
    if (name === 'overview' && !params.includeTest) S.totals.creators = res.data.creators.total;
    if (name === 'campaigns' && !params.status && !params.includeTest && !params.campaignId) S.totals.campaigns = res.data.total;
    repaintPanel();
  }
  function repaintPanel() {
    try {
      if (typeof parseHash === 'function' && typeof renderPanel === 'function') {
        const h = parseHash();
        if (h.section === 'website') renderPanel(h.section, h.item);
      }
    } catch (e) { /* the menu is cosmetic; never break a screen over it */ }
  }

  /* Whether this account may use the section. The server decides (and enforces it
     on every route); this only lets the menu hide the entry. Unknown counts as
     "hidden" until the server has answered. */
  function allowed() {
    if (S.access === true) return true;
    if (S.access === null && !S.probing && Date.now() - S.lastProbe > 5000) probe();
    return false;
  }
  async function probe() {
    S.probing = true; S.lastProbe = Date.now();
    try {
      const res = await fetch('/api/website/status', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (res.ok) S.access = true;
      else if (res.status === 403) S.access = false;     /* 401 (not signed in yet) or errors: stay unknown, ask again later */
    } catch (e) { /* offline: stay unknown */ }
    S.probing = false;
    if (S.access === true && typeof root.render === 'function') { try { root.render(); } catch (e) { /* the page redraws on the next navigation */ } }
  }

  /* ------------------------------------------------------------ menu, titles */
  const TITLES = { overview: 'Overview', campaigns: 'Website campaigns', applications: 'Applications', creators: 'Website creators',
    approval: 'Needs approval', review: 'Review', edit: 'Edit campaign', trash: 'Trash' };
  const TABS = {
    applications: [['all', 'All'], ['pending', 'Pending'], ['applied', 'Applied'], ['under_review', 'Under review'], ['shortlisted', 'Shortlisted'],
      ['selected', 'Selected'], ['confirmed', 'Confirmed'], ['rejected', 'Rejected'], ['withdrawn', 'Withdrawn']],
    campaigns: [['all', 'All'], ['draft', 'Draft'], ['pending_review', 'Pending review'], ['revision_requested', 'Revision requested'], ['rejected', 'Rejected'],
      ['approved', 'Approved'], ['published', 'Published'], ['application_closed', 'Closed'], ['in_progress', 'In progress'], ['completed', 'Completed'],
      ['archived', 'Archived'], ['legacy', 'Legacy']]
  };
  const CAMPAIGN_STATUS = {
    draft: ['Draft', ''], pending_review: ['Pending review', 'yellow'], revision_requested: ['Revision requested', 'orange'], rejected: ['Rejected', 'red'],
    approved: ['Approved', 'blue'], published: ['Published', 'green'], application_closed: ['Closed', ''], in_progress: ['In progress', 'blue'],
    completed: ['Completed', ''], archived: ['Archived', ''], legacy: ['Legacy', ''], unknown: ['Unknown', '']
  };
  const APPLICATION_STATUS = {
    pending: ['Pending', 'yellow'], applied: ['Applied', 'yellow'], under_review: ['Under review', 'yellow'], shortlisted: ['Shortlisted', 'blue'],
    selected: ['Selected', 'green'], confirmed: ['Confirmed', 'green'], rejected: ['Rejected', 'red'], withdrawn: ['Withdrawn', ''], unknown: ['Unknown', '']
  };
  const ACTIVE_STATUS = { active: ['Active', 'green'], inactive: ['Inactive', ''], 'not tracked yet': ['Not tracked yet', ''] };

  const title = (item) => TITLES[item] || 'Website';
  const tabs = (item) => TABS[item] || [];

  function panel() {
    const later = (t) => ({ title: t, disabled: true, right: 'Not yet' });
    const count = (n) => (n == null ? '' : String(n));
    return { title: S.mode === 'sample' ? 'Website (sample)' : 'Website', groups: [
      { items: [{ id: 'overview', title: 'Overview', plain: true }] },
      { label: 'Campaigns', items: [
        { id: 'campaigns', title: 'Website campaigns', right: count(S.totals.campaigns) },
        { id: 'approval', title: 'Needs approval', right: count(root.WebsiteEditor ? root.WebsiteEditor.count() : null) } ] },
      { label: 'People', items: [
        { id: 'applications', title: 'Applications' },
        { id: 'creators', title: 'Website creators', right: count(S.totals.creators) } ] },
      { label: 'After approval', items: [Object.assign({ id: 'selection' }, later('Selection and content'))] },
      { label: 'Safety', items: [Object.assign({ id: 'history' }, later('History')), { id: 'trash', title: 'Trash' }] }
    ] };
  }

  /* ----------------------------------------------------------- small pieces */
  const sampleTag = (res) => (res && res.source === 'sample' ? '<span class="wb-smp">sample</span>' : '');
  const pill = (map, key) => { const m = map[key] || map.unknown || ['Unknown', '']; return `<span class="wb-pill ${m[1]}">${esc(m[0])}</span>`; };
  const testTag = (isTest) => (isTest ? ' <span class="wb-tag">Test</span>' : '');
  const skeleton = (label) => `<div role="status"><div class="skel" style="width:60%"></div><div class="skel"></div><div class="skel" style="width:80%"></div><p class="small">${esc(label)}</p></div>`;
  const NOT_SHOWN = 'Nothing is shown, because an empty list or a zero would be wrong.';
  function errorHtml(what, res) {
    const hint = res.code === 'not_configured' ? ' Ask whoever runs the dashboard to set it up.' : '';
    return `<div class="wb-note bad" role="alert"><b>Could not load ${esc(what)}.</b> ${esc(res.error || '')}${esc(hint)} ${NOT_SHOWN}
      <button class="wb-btn xs" data-wb="retry">Try again</button></div>`;
  }
  const sampleNote = (res) => (res && res.source === 'sample'
    ? '<p class="wb-note warn" role="note"><b>Sample data.</b> These are made-up numbers for testing. They are not from the website.</p>' : '');
  const checkbox = () => `<label class="wb-check"><input type="checkbox" data-wb="showTest" ${S.showTest ? 'checked' : ''}> Include test accounts</label>`;
  const notYetButton = (label) => `<button class="wb-btn" type="button" aria-disabled="true" title="Not yet: this release only reads data">${esc(label)}</button><span class="wb-notyet">Not yet</span>`;
  const options = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('');

  /* ----------------------------------------------------------------- charts */
  const CW = 640, CH = 220, CL = 32, CR = 8, CT = 12, CB = 24;
  function niceMax(v) { const p = v <= 10 ? 2 : v <= 30 ? 5 : v <= 100 ? 10 : v <= 300 ? 50 : 100; let m = Math.max(4, Math.ceil(v / p) * p); if (m % 2) m += p; return m; }
  function chartBase(mx, labels, xf) {
    const ih = CH - CT - CB;
    let g = '';
    [0, mx / 2, mx].forEach((t, k) => {
      const y = CT + ih - (t / mx) * ih;
      g += `<line class="${k ? 'gridline' : 'baseline'}" x1="${CL}" x2="${CW - CR}" y1="${y}" y2="${y}"/><text class="tick" x="${CL - 8}" y="${y + 4}" text-anchor="end">${t}</text>`;
    });
    const st = Math.ceil(labels.length / 5);
    labels.forEach((l, i) => { if ((labels.length - 1 - i) % st === 0) g += `<text class="tick" x="${xf(i)}" y="${CH - 4}" text-anchor="middle">${esc(l)}</text>`; });
    return g;
  }
  function wireTip(el, n, xf, yf, vals, labels, noun, onShow) {
    const svgEl = el.querySelector('svg'), tip = el.querySelector('.wb-tip');
    let idx = n - 1;
    function show(i) {
      i = Math.max(0, Math.min(n - 1, i)); idx = i;
      const r = svgEl.getBoundingClientRect(), w = r.width / CW;
      tip.textContent = labels[i] + ': ' + vals[i] + ' ' + noun;
      tip.style.display = 'block';
      const half = tip.offsetWidth / 2;
      tip.style.left = Math.max(half, Math.min(r.width - half, xf(i) * w)) + 'px';
      tip.style.top = (yf(vals[i]) * w) + 'px';
      if (onShow) onShow(i, true);
    }
    function hide() { tip.style.display = 'none'; if (onShow) onShow(-1, false); }
    el.onmousemove = (e) => {
      const r = svgEl.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width * CW;
      let best = 0, bd = 1e9;
      for (let i = 0; i < n; i++) { const d = Math.abs(xf(i) - fx); if (d < bd) { bd = d; best = i; } }
      show(best);
    };
    el.onmouseleave = hide; el.onblur = hide;
    el.onkeydown = (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(idx - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); show(idx + 1); }
      else if (e.key === 'Escape') hide();
    };
  }
  function lineChart(el, pts, noun, aria) {
    if (!pts.length) { el.innerHTML = '<div class="wb-empty">No data in this range.</div>'; return; }
    const ih = CH - CT - CB, iw = CW - CL - CR, mx = niceMax(Math.max.apply(null, pts.map((p) => p.v))), last = pts.length - 1;
    const xf = (i) => CL + (pts.length > 1 ? i * iw / last : iw / 2), yf = (v) => CT + ih - (v / mx) * ih;
    const d = pts.map((p, i) => (i ? 'L' : 'M') + xf(i).toFixed(1) + ' ' + yf(p.v).toFixed(1)).join('');
    el.innerHTML = `<svg viewBox="0 0 ${CW} ${CH}" aria-hidden="true">${chartBase(mx, pts.map((p) => p.label), xf)}<line class="xh" y1="${CT}" y2="${CT + ih}" style="display:none"/>
      <path d="${d}" fill="none" stroke="var(--blue)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${xf(last)}" cy="${yf(pts[last].v)}" r="4" fill="var(--blue)"/>
      <circle class="hp" r="4" fill="var(--bg)" stroke="var(--blue)" stroke-width="2" style="display:none"/></svg><div class="wb-tip" style="display:none"></div>`;
    const xh = el.querySelector('.xh'), hp = el.querySelector('.hp'), vals = pts.map((p) => p.v);
    wireTip(el, pts.length, xf, yf, vals, pts.map((p) => p.label), noun, (i, on) => {
      xh.style.display = on ? '' : 'none'; hp.style.display = on ? '' : 'none';
      if (on) { xh.setAttribute('x1', xf(i)); xh.setAttribute('x2', xf(i)); hp.setAttribute('cx', xf(i)); hp.setAttribute('cy', yf(vals[i])); }
    });
    el.setAttribute('aria-label', aria);
  }
  function barChart(el, pts, noun, aria) {
    if (!pts.length) { el.innerHTML = '<div class="wb-empty">No data in this range.</div>'; return; }
    const ih = CH - CT - CB, iw = CW - CL - CR, n = pts.length, mx = niceMax(Math.max.apply(null, pts.map((p) => p.v))), bw = iw / n, w = Math.min(28, bw * 0.62);
    const xc = (i) => CL + i * bw + bw / 2, yf = (v) => CT + ih - (v / mx) * ih, base = CT + ih;
    let g = chartBase(mx, pts.map((p) => p.label), xc);
    pts.forEach((p, i) => {
      const x = xc(i) - w / 2, y = yf(p.v), h = base - y;
      if (h > 0) g += `<path class="bm${i === n - 1 ? ' last' : ''}" d="M${x},${base}V${y}H${x + w}V${base}Z"/>`;
    });
    el.innerHTML = `<svg viewBox="0 0 ${CW} ${CH}" aria-hidden="true">${g}</svg><div class="wb-tip" style="display:none"></div>`;
    wireTip(el, n, xc, yf, pts.map((p) => p.v), pts.map((p) => p.label), noun, null);
    el.setAttribute('aria-label', aria);
  }
  /* the link target is one of a fixed set of internal routes, never data */
  const ROUTE_OK = /^#\/website\/(applications|campaigns|creators|overview)$/;
  const rankList = (rows, mx, href) => rows.map(([name, c]) =>
    `<a class="r rk" href="${ROUTE_OK.test(href) ? esc(href) : '#/website/overview'}"><span class="t">${esc(name)}</span><span class="n">${num(c)}</span><span class="rbar"><i style="width:${Math.max(2, c / mx * 100)}%"></i></span></a>`).join('');
  const tableRows = (pts) => pts.map((x) => `<tr><td>${esc(x.label)}</td><td class="num">${num(x.v)}</td></tr>`).join('');

  /* --------------------------------------------------------------- overview */
  const CAMPS = { pageSize: 50, sort: 'created_desc' };
  function campsParams() { return Object.assign({}, CAMPS, S.showTest ? { includeTest: 'true' } : {}); }

  function overviewHtml(res) {
    const d = res.data, per = S.per, P = PERIOD[per], smp = sampleTag(res);
    const sIn = periodFigure(d.creators, per), aIn = periodFigure(d.applications, per);
    const bs = chartPoints(d.creators, per), ba = chartPoints(d.applications, per);
    const at = new Date(res.fetchedAt || Date.now());
    const act = d.activeCreators;
    return `${sampleNote(res)}
      <div class="wb-head">
        <span class="small" role="status" aria-live="polite">${res.source === 'sample' ? 'Sample data, ' : ''}${esc(P.span)}, as of ${esc(fmtDate(d.asOfDate))}${d.timezone ? ' (' + esc(d.timezone) + ')' : ''}, test accounts ${d.includeTest ? 'included' : 'hidden'}. Updated ${esc(at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}${res.cached ? ' (saved copy)' : ''}.</span>
        <span class="sp"></span>
        <button class="wb-btn ghost" data-wb="refresh">Refresh</button>
        <span class="wb-seg" role="group" aria-label="Group by">${['day', 'week', 'month'].map((k) => `<button data-per="${k}" class="${k === per ? 'active' : ''}" aria-pressed="${k === per}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</span>
        ${checkbox()}
      </div>
      ${d.creators.truncated || d.applications.truncated ? '<p class="wb-note warn">The website counted only part of its records, so some figures may be low.</p>' : ''}
      <div class="wb-figs">
        <div class="wb-fig"><div class="l">Website creators${smp}</div><div class="v">${num(d.creators.total)}</div><div class="d">all time${d.includeTest ? ', test accounts included' : ''}</div></div>
        <div class="wb-fig"><div class="l">New creators, ${esc(P.now)}${smp}</div><div class="v">${num(sIn.now)}</div><div class="d">${esc(sIn.text)}</div></div>
        <div class="wb-fig"><div class="l">Applications, ${esc(P.now)}${smp}</div><div class="v">${num(aIn.now)}</div><div class="d">${esc(aIn.text)}</div></div>
        <div class="wb-fig"><div class="l">Active creators</div>${act
          ? `<div class="v">${num(act.last30d)}</div><div class="d">seen in the last 30 days${act.last7d != null ? ' (' + num(act.last7d) + ' in 7)' : ''}</div>`
          : '<div class="v na">Not tracked yet</div><div class="d">the website does not record sign-ins yet</div>'}</div>
      </div>
      <div class="wb-grid">
        <div>
          <div class="wb-hd"><h3>New creator sign-ups${smp}</h3><span class="wb-tag">${esc(P.noun)}</span></div>
          <div class="wb-viz" id="wbSignups" tabindex="0" role="img"></div>
          <details class="tv"><summary>Table view</summary><div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Period</th><th scope="col" class="num">Sign-ups</th></tr></thead><tbody>${tableRows(bs)}</tbody></table></div></details>
        </div>
        <div>
          <div class="wb-hd"><h3>Applications per campaign${smp}</h3></div>
          <div class="wb-lst" data-wb="rank">${skeleton('Loading campaigns')}</div>
        </div>
      </div>
      <div class="wb-grid2">
        <div>
          <div class="wb-hd"><h3>Website campaigns by status</h3></div>
          <div class="wb-lst" data-wb="status">${skeleton('Loading campaigns')}</div>
          <div class="wb-lst">
            <div class="gl">Not yet (a later release)</div>
            <div class="r quiet" aria-disabled="true"><span>Items waiting for Vively approval</span><span class="wb-notyet">Not yet</span></div>
            <div class="r quiet" aria-disabled="true"><span>Decisions saved, not sent to creators</span><span class="wb-notyet">Not yet</span></div>
          </div>
        </div>
        <div>
          <div class="wb-hd"><h3>Applications over time${smp}</h3><span class="wb-tag">${esc(P.noun)}</span></div>
          <div class="wb-viz" id="wbApps" tabindex="0" role="img"></div>
          <details class="tv"><summary>Table view</summary><div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Period</th><th scope="col" class="num">Applications</th></tr></thead><tbody>${tableRows(ba)}</tbody></table></div></details>
        </div>
      </div>
      <details class="about"><summary>About these numbers</summary><ul>
        <li>Counts come from the website through this dashboard's server. Nothing here changes the website.</li>
        <li>Test accounts are left out unless the box is ticked. Days and weeks follow the website's own calendar (Korea time, weeks start on Monday).</li>
        <li>A day is compared with yesterday. A week or month is shown next to the previous whole one, because it is not finished.</li>
        <li>Campaign figures use the newest 50 campaigns.</li>
        <li>Active creators needs the website to record sign-ins. Until it does, this page says so instead of showing 0.</li>
        <li>Nationality and residence charts, selection steps and approvals are not part of this release.</li>
      </ul></details>`;
  }

  function fillCampaignBlocks(wrap, cres) {
    const rank = wrap.querySelector('[data-wb="rank"]'), stat = wrap.querySelector('[data-wb="status"]');
    if (!rank || !stat) return;
    if (!cres.ok) {
      const msg = `<div class="wb-note bad" role="alert"><b>Could not load campaigns.</b> ${esc(cres.error || '')} ${NOT_SHOWN} <button class="wb-btn xs" data-wb="retrycamps">Try again</button></div>`;
      rank.innerHTML = msg; stat.innerHTML = msg;
      wrap.querySelectorAll('[data-wb="retrycamps"]').forEach((b) => b.addEventListener('click', () => {
        rank.innerHTML = skeleton('Loading campaigns'); stat.innerHTML = skeleton('Loading campaigns');
        get('campaigns', campsParams(), true).then((r) => fillCampaignBlocks(wrap, r));
      }));
      return;
    }
    const c = cres.data, items = c.items;
    const ranked = items.filter((x) => x.applicants).sort((a, b) => b.applicants - a.applicants).slice(0, 8);
    const mx = Math.max.apply(null, ranked.map((x) => x.applicants).concat([1]));
    rank.innerHTML = ranked.length ? rankList(ranked.map((x) => [x.title || x.id, x.applicants]), mx, '#/website/applications') : '<div class="empty-row">No applications yet.</div>';
    const by = {};
    items.forEach((x) => { by[x.status] = (by[x.status] || 0) + 1; });
    const order = ['published', 'application_closed', 'in_progress', 'pending_review', 'revision_requested', 'approved', 'draft', 'rejected', 'completed', 'archived', 'legacy'];
    const rows = order.filter((k) => by[k]).map((k) => `<a class="r" href="#/website/campaigns/${esc(k)}"><span>${esc(CAMPAIGN_STATUS[k][0])}</span><span class="n">${num(by[k])}</span></a>`).join('');
    stat.innerHTML = (rows || '<div class="empty-row">No website campaigns yet.</div>') +
      (c.total > items.length ? `<div class="empty-row small">Counted from the newest ${num(items.length)} of ${num(c.total)} campaigns.</div>` : '');
  }

  function renderOverview(view, mine) {
    const alive = () => mine === S.seq && view.isConnected;
    const op = () => (S.showTest ? { includeTest: 'true' } : {});
    const load = (force) => {
      const hit = force ? null : fresh('overview', op());
      const draw = (res) => {
        if (!alive()) return;
        if (!res.ok) {
          view.innerHTML = `<div class="wb">${errorHtml('the website overview', res)}</div>`;
          view.querySelector('[data-wb="retry"]').addEventListener('click', () => load(true));
          return;
        }
        const d = res.data;
        const wrap = document.createElement('div');
        wrap.className = 'wb';
        if (d.creators.total === 0 && d.applications.total === 0) {
          wrap.innerHTML = `${sampleNote(res)}<div class="wb-empty"><b>No creators have registered yet</b><br>Counts and charts appear after the first sign-up.</div>`;
          view.replaceChildren(wrap); return;
        }
        wrap.innerHTML = overviewHtml(res);
        view.replaceChildren(wrap);
        const P = PERIOD[S.per], aria = (what, kind) => `${kind} chart of ${what} ${P.noun}. ${res.source === 'sample' ? 'Sample data. ' : ''}Use left and right arrow keys to read values. Table view below.`;
        lineChart(wrap.querySelector('#wbSignups'), chartPoints(d.creators, S.per), 'sign-ups', aria('sign-ups', 'Line'));
        barChart(wrap.querySelector('#wbApps'), chartPoints(d.applications, S.per), 'applications', aria('applications', 'Bar'));
        wrap.querySelectorAll('[data-per]').forEach((b) => b.addEventListener('click', () => { S.per = b.dataset.per; draw(res); }));
        wrap.querySelector('[data-wb="refresh"]').addEventListener('click', () => { view.innerHTML = `<div class="wb">${skeleton('Loading website data')}</div>`; load(true); });
        wrap.querySelector('[data-wb="showTest"]').addEventListener('change', (e) => { S.showTest = e.target.checked; view.innerHTML = `<div class="wb">${skeleton('Loading website data')}</div>`; load(false); });
        get('campaigns', campsParams(), false).then((c) => { if (alive()) fillCampaignBlocks(wrap, c); });
      };
      if (hit) { draw(hit); return; }
      view.innerHTML = `<div class="wb">${skeleton('Loading website data')}</div>`;
      get('overview', op(), force).then(draw);
    };
    load(false);
  }

  /* ----------------------------------------------------------- list screens */
  const pagerHtml = (data, noun) => `<div class="wb-pager">
      <button class="wb-btn" data-wb="prev" ${data.page <= 1 ? 'aria-disabled="true"' : ''}>Previous</button>
      <span class="small" role="status">Page ${num(data.page)} of ${num(data.totalPages)} · ${num(data.total)} ${esc(noun)}</span>
      <button class="wb-btn" data-wb="next" ${data.page >= data.totalPages ? 'aria-disabled="true"' : ''}>Next</button></div>`;

  /* One list screen. The controls are drawn once and keep their state; only the
     body (table or rows plus pager) is redrawn when a filter, tab or page changes. */
  function listScreen(view, mine, cfg) {
    const alive = () => mine === S.seq && view.isConnected;
    const wrap = document.createElement('div');
    wrap.className = 'wb';
    wrap.innerHTML = `${cfg.head}<div class="wb-filters" role="search">${cfg.controls()}<span class="small" role="status" data-wb="hint"></span></div><div data-wb="body"></div>`;
    view.replaceChildren(wrap);
    const body = wrap.querySelector('[data-wb="body"]');
    const hint = wrap.querySelector('[data-wb="hint"]');
    let sampleShown = false;
    const run = (force) => {
      const params = cfg.params(hint);
      if (!params) { body.innerHTML = ''; return; }
      const hit = force ? null : fresh(cfg.name, params);
      const draw = (res) => {
        if (!alive()) return;
        if (!res.ok) {
          body.innerHTML = errorHtml(cfg.what, res);
          body.querySelector('[data-wb="retry"]').addEventListener('click', () => run(true));
          return;
        }
        if (!sampleShown && res.source === 'sample') { wrap.insertAdjacentHTML('afterbegin', sampleNote(res)); sampleShown = true; }
        const d = res.data;
        if (d.total === 0) {
          body.innerHTML = cfg.filtered() ? `<div class="wb-empty">${esc(cfg.noMatch)}</div>` : `<div class="wb-empty">${cfg.empty}</div>`;
          return;
        }
        body.innerHTML = cfg.table(d) + pagerHtml(d, cfg.noun);
        const go = (delta) => { cfg.state.page = Math.max(1, Math.min(d.totalPages, d.page + delta)); run(false); };
        body.querySelector('[data-wb="prev"]').addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-disabled') !== 'true') go(-1); });
        body.querySelector('[data-wb="next"]').addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-disabled') !== 'true') go(1); });
      };
      if (hit) { draw(hit); return; }
      body.innerHTML = skeleton(cfg.loading);
      get(cfg.name, params, force).then(draw);
    };
    cfg.wire(wrap, run);
    const cb = wrap.querySelector('[data-wb="showTest"]');
    if (cb) cb.addEventListener('change', () => { S.showTest = cb.checked; cfg.state.page = 1; run(false); });
    run(false);
  }
  const testParam = () => (S.showTest ? { includeTest: 'true' } : {});
  const reset = (st) => { st.page = 1; };

  function renderCreators(view, mine) {
    const st = S.q.creators;
    listScreen(view, mine, {
      name: 'creators', what: 'website creators', loading: 'Loading creators', noun: 'creators', state: st,
      empty: '<b>No creators have registered yet</b><br>They appear here after the first sign-up on the website.',
      noMatch: 'No creators match. Clear the search to see all.',
      filtered: () => !!st.username.trim(),
      head: '<div class="wb-pagehead"><p>People who registered on the website. Names, emails and phone numbers are not shown here. Our own sourced roster is the separate Creators section; the two are never merged.</p></div>',
      controls: () => `<input type="search" data-f="username" placeholder="Username starts with" aria-label="Username starts with" value="${esc(st.username)}">
        <select data-f="sort" aria-label="Sort">${options([['joined_desc', 'Newest first'], ['joined_asc', 'Oldest first'], ['username_asc', 'Username A to Z']], st.sort)}</select>
        ${checkbox()}<button class="wb-btn ghost" data-wb="clear">Clear</button>`,
      params: (hint) => {
        const u = st.username.trim().toLowerCase();
        if (u && !USERNAME_RE.test(u)) { hint.textContent = 'Usernames use lowercase letters, numbers, dots and underscores.'; return null; }
        hint.textContent = S.showTest ? '' : 'Test accounts hidden.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, u ? { username: u } : {}, testParam());
      },
      table: (d) => `<div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Creator</th><th scope="col">Nationality</th><th scope="col">Residence</th><th scope="col">Joined</th><th scope="col">Active</th><th scope="col" class="num">Applications</th><th scope="col" class="num">Pending</th></tr></thead><tbody>${d.items.map((c) => `<tr>
        <td class="t"><b>${esc(c.username || '(no username)')}</b>${testTag(c.isTest)}</td><td>${esc(c.nationality) || '—'}</td><td>${esc(c.residence) || '—'}</td>
        <td>${esc(fmtDate(c.joinedAt))}</td><td>${pill(ACTIVE_STATUS, c.activeStatus)}</td><td class="num">${num(c.applications.total)}</td><td class="num">${c.applications.total == null ? '—' : num(c.applications.byStatus.pending || 0)}</td></tr>`).join('')}</tbody></table></div>`,
      wire: (wrap, run) => {
        let t = null;
        wrap.querySelector('[data-f="username"]').addEventListener('input', (e) => { st.username = e.target.value; reset(st); clearTimeout(t); t = setTimeout(() => run(false), 350); });
        wrap.querySelector('[data-f="sort"]').addEventListener('change', (e) => { st.sort = e.target.value; reset(st); run(false); });
        wrap.querySelector('[data-wb="clear"]').addEventListener('click', () => { st.username = ''; st.sort = 'joined_desc'; reset(st); wrap.querySelector('[data-f="username"]').value = ''; wrap.querySelector('[data-f="sort"]').value = 'joined_desc'; run(false); });
      }
    });
  }

  function renderApplications(view, mine, tab) {
    const st = S.q.applications;
    if (st.tab !== tab) { st.tab = tab; st.page = 1; }
    listScreen(view, mine, {
      name: 'applications', what: 'applications', loading: 'Loading applications', noun: 'applications', state: st,
      empty: '<b>No applications yet</b><br>They appear here when a creator applies to a published website campaign.',
      noMatch: 'No applications match these filters. Choose another tab or campaign.',
      filtered: () => tab !== 'all' || !!st.campaignId,
      head: `<div class="wb-pagehead"><p>Read only. Approving, rejecting and sending updates to creators are not available yet.</p><span class="sp"></span>${notYetButton('Send updates')}</div>`,
      controls: () => `<select data-f="campaignId" aria-label="Campaign"><option value="">All campaigns</option></select>
        <select data-f="sort" aria-label="Sort">${options([['created_desc', 'Newest first'], ['created_asc', 'Oldest first']], st.sort)}</select>
        ${checkbox()}<button class="wb-btn ghost" data-wb="clear">Clear</button>`,
      params: (hint) => {
        hint.textContent = S.showTest ? '' : 'Test accounts hidden.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, tab !== 'all' ? { status: tab } : {}, st.campaignId ? { campaignId: st.campaignId } : {}, testParam());
      },
      table: (d) => `<div class="wb-queue">${d.items.map((a) => `<div class="q">
        <div class="who"><b>${esc(a.username || '(no username)')}</b><span>${esc(a.campaignTitle || 'Unknown campaign')}${a.reviewedAt ? ' · reviewed ' + esc(fmtDate(a.reviewedAt)) : ''}</span></div>
        <div class="side"><span class="small">${esc(fmtDate(a.appliedAt))}</span>${pill(APPLICATION_STATUS, a.status)}</div></div>`).join('')}</div>`,
      wire: (wrap, run) => {
        const sel = wrap.querySelector('[data-f="campaignId"]');
        /* the campaign choices come from the website's own campaign list; if that fails the filter says so */
        get('campaigns', { pageSize: 50, sort: 'title_asc' }, false).then((r) => {
          if (!sel.isConnected) return;
          if (!r.ok) { sel.innerHTML = '<option value="">Campaigns could not load</option>'; sel.disabled = true; return; }
          sel.innerHTML = '<option value="">All campaigns</option>' + r.data.items.map((c) => `<option value="${esc(c.id)}"${c.id === st.campaignId ? ' selected' : ''}>${esc(c.title || c.id)}</option>`).join('');
        });
        sel.addEventListener('change', (e) => { st.campaignId = e.target.value; reset(st); run(false); });
        wrap.querySelector('[data-f="sort"]').addEventListener('change', (e) => { st.sort = e.target.value; reset(st); run(false); });
        wrap.querySelector('[data-wb="clear"]').addEventListener('click', () => { st.campaignId = ''; st.sort = 'created_desc'; reset(st); sel.value = ''; wrap.querySelector('[data-f="sort"]').value = 'created_desc'; run(false); });
      }
    });
  }

  function renderCampaigns(view, mine, tab) {
    const st = S.q.campaigns;
    if (st.tab !== tab) { st.tab = tab; st.page = 1; }
    listScreen(view, mine, {
      name: 'campaigns', what: 'website campaigns', loading: 'Loading website campaigns', noun: 'campaigns', state: st,
      empty: '<b>No website campaigns yet</b><br>They appear here once one is created on the website.',
      noMatch: 'No campaigns in this status.',
      filtered: () => tab !== 'all',
      head: '<div class="wb-pagehead"><p>Nothing goes public until Vively approves it. Click a campaign to edit it.</p><span class="sp"></span><a class="wb-btn primary" href="#/website/edit/new">New website campaign</a></div>',
      controls: () => `<select data-f="sort" aria-label="Sort">${options([['created_desc', 'Newest first'], ['created_asc', 'Oldest first'], ['title_asc', 'Title A to Z']], st.sort)}</select>${checkbox()}`,
      params: (hint) => {
        hint.textContent = S.showTest ? 'Applicant counts include test accounts.' : 'Applicant counts leave out test accounts.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, tab !== 'all' ? { status: tab } : {}, testParam());
      },
      table: (d) => `<div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Title</th><th scope="col">Brand</th><th scope="col">Status</th><th scope="col" class="num">Applicants</th><th scope="col">Deadline</th></tr></thead><tbody>${d.items.map((c) => `<tr>
        <td class="t"><a href="#/website/edit/${esc(c.id)}"><b>${esc(c.title || '(untitled)')}</b></a></td><td class="t">${esc(c.brand) || '—'}</td><td>${pill(CAMPAIGN_STATUS, c.status)}</td>
        <td class="num">${num(c.applicants)}</td><td>${esc(fmtDate(c.deadline))}</td></tr>`).join('')}</tbody></table></div>`,
      wire: (wrap, run) => {
        wrap.querySelector('[data-f="sort"]').addEventListener('change', (e) => { st.sort = e.target.value; reset(st); run(false); });
      }
    });
  }

  /* ------------------------------------------------------------ entry point */
  function notYetScreen(view) {
    const wrap = document.createElement('div');
    wrap.className = 'wb';
    wrap.innerHTML = `<div class="wb-empty"><b>Not yet</b><br>This part of the Website section is planned for a later release. This release only reads data.<br>
      <a href="#/website/overview">Back to Overview</a></div>`;
    view.replaceChildren(wrap);
  }

  function render(view, item, tab) {
    const mine = ++S.seq;
    if (S.access === false) {
      view.innerHTML = '<div class="wb"><div class="wb-note bad" role="alert"><b>You do not have access to the Website section.</b> Ask whoever runs the dashboard to add your email.</div></div>';
      return;
    }
    if (item === 'overview') return renderOverview(view, mine);
    if (item === 'creators') return renderCreators(view, mine);
    if (item === 'applications') return renderApplications(view, mine, tab || 'all');
    if (item === 'campaigns') return renderCampaigns(view, mine, tab || 'all');
    if ((item === 'approval' || item === 'review' || item === 'edit' || item === 'trash') && root.WebsiteEditor) return root.WebsiteEditor.render(view, item, tab);
    return notYetScreen(view);
  }

  /* the editor calls this after a change, so lists do not show an old copy */
  function bust() { S.cache = {}; S.totals = {}; }

  const api = { bust,  render, panel, title, tabs, allowed, _t: { ROUTE_OK,  chartPoints, periodFigure, deltaText, fmtDate, fmtShort, monthName, esc, niceMax, buildQuery, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS, USERNAME_RE } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebsiteSection = api;
})(typeof window !== 'undefined' ? window : globalThis);
