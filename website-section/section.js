/* Website section: the list screens, and one application / creator / brand.

   Four list screens (Overview, Website campaigns, Applications, Website
   creators) that show what the website holds. The browser asks THIS
   dashboard's server (/api/website/*); the server holds the key and the
   allow-lists (server/website-api.js). The only changes made from this file
   are Approve / Reject on an application or a brand sign-up and Remove on a
   campaign, each after a confirm step. Nothing here has a key.

   Rules this file keeps:
     - a failed load shows "Could not load", never a zero or an empty list;
     - a figure the website does not record yet says "Not tracked yet";
     - test accounts are left out unless the box is ticked;
     - sample data (development mock) is labelled "sample" on screen;
     - every piece of data is escaped before it reaches the page;
     - anything that is not built yet is absent or disabled with "Not yet";
     - the open lists hold no personal data; the detail screens, the approver's
       applications table and the Brands screens do, are for approvers only,
       and are never cached or stored in the browser.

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
    cache: {}, pending: {}, refs: [], edit: null, approver: false, sample: false,
    q: {
      creators: { username: '', sort: 'joined_desc', page: 1 },
      applications: { campaignId: '', sort: 'created_desc', page: 1, tab: null },
      campaigns: { sort: 'created_desc', page: 1, tab: null },
      brands: { page: 1, tab: null }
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
  /* applications are never reused: a new one must show when the screen opens */
  const keepFor = (name) => (name === 'applications' ? 0 : CACHE_MS);
  const fresh = (name, params) => { const c = S.cache[keyOf(name, buildQuery(params || {}))]; return c && Date.now() - c.at < keepFor(name) ? c.res : null; };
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
    approval: 'Needs approval', review: 'Review', edit: 'Edit campaign', trash: 'Trash', application: 'Application', creator: 'Creator profile',
    brands: 'Brands', brand: 'Brand sign-up' };
  const TABS = {
    brands: [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['suspended', 'Suspended'], ['all', 'All']],
    applications: [['all', 'All'], ['pending', 'Pending'], ['approved', 'Approved'], ['done', 'Done'], ['applied', 'Applied'], ['under_review', 'Under review'], ['shortlisted', 'Shortlisted'],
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
    pending: ['Pending', 'yellow'], approved: ['Approved', 'green'], done: ['Done', ''], applied: ['Applied', 'yellow'], under_review: ['Under review', 'yellow'], shortlisted: ['Shortlisted', 'blue'],
    selected: ['Selected', 'green'], confirmed: ['Confirmed', 'green'], rejected: ['Rejected', 'red'], withdrawn: ['Withdrawn', ''], unknown: ['Unknown', '']
  };
  const ACTIVE_STATUS = { active: ['Active', 'green'], inactive: ['Inactive', ''], 'not tracked yet': ['Not tracked yet', ''] };

  const title = (item) => TITLES[item] || 'Website';
  const tabs = (item) => TABS[item] || [];

  const BRAND_COUNT_MS = 5 * 60 * 1000;     /* each ask is a line in the website's audit log */
  /* how many brand sign-ups are waiting. Approvers only (the server refuses
     anyone else). A failed ask shows no number, never 0. */
  async function countBrands() {
    if (S.access !== true || Date.now() - (S.brandAsked || 0) < BRAND_COUNT_MS) return;
    S.brandAsked = Date.now();
    if (S.edit === null) await loadEdit();
    if (!canSeeBrands()) { if (S.edit === null) S.brandAsked = 0; return; }
    const r = await post('person', { action: 'brand-count' });
    if (r.ok) { S.totals.brands = r.pending; repaintPanel(); }
  }
  const canSeeBrands = () => S.approver && S.edit === true && !S.sample;

  function panel() {
    countBrands();
    const later = (t) => ({ title: t, disabled: true, right: 'Not yet' });
    const count = (n) => (n == null ? '' : String(n));
    return { title: S.mode === 'sample' ? 'Website (sample)' : 'Website', groups: [
      { items: [{ id: 'overview', title: 'Overview', plain: true }] },
      { label: 'Campaigns', items: [
        { id: 'campaigns', title: 'Website campaigns', right: count(S.totals.campaigns) },
        { id: 'approval', title: 'Needs approval', right: count(root.WebsiteEditor ? root.WebsiteEditor.count() : null) } ] },
      { label: 'People', items: [
        { id: 'applications', title: 'Applications' },
        { id: 'creators', title: 'Website creators', right: count(S.totals.creators) },
        { id: 'brands', title: 'Brands', right: count(S.totals.brands) } ] },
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
    let sampleShown = false, asked = 0;
    const run = (force) => {
      const turn = ++asked;
      const params = cfg.params(hint);
      if (!params) { body.innerHTML = ''; return; }
      const hit = force || cfg.load ? null : fresh(cfg.name, params);
      const draw = (res) => {
        if (!alive() || turn !== asked) return;     /* an older answer never replaces a newer one */
        if (!res.ok) {
          body.innerHTML = errorHtml(cfg.what, res);
          body.querySelector('[data-wb="retry"]').addEventListener('click', () => run(true));
          return;
        }
        if (!sampleShown && res.source === 'sample') { wrap.insertAdjacentHTML('afterbegin', sampleNote(res)); sampleShown = true; }
        const d = res.data;
        const note = cfg.note ? cfg.note(d) : '';
        if (d.total === 0) {
          body.innerHTML = note + (cfg.filtered() ? `<div class="wb-empty">${esc(cfg.noMatch)}</div>` : `<div class="wb-empty">${note ? '<b>Nothing to show</b>' : cfg.empty}</div>`);
          return;
        }
        body.innerHTML = note + cfg.table(d) + pagerHtml(d, cfg.noun);
        const go = (delta) => { cfg.state.page = Math.max(1, Math.min(d.totalPages, d.page + delta)); run(false); };
        body.querySelector('[data-wb="prev"]').addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-disabled') !== 'true') go(-1); });
        body.querySelector('[data-wb="next"]').addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-disabled') !== 'true') go(1); });
        if (cfg.after) cfg.after(body, d, res, run);
      };
      if (hit) { draw(hit); return; }
      body.innerHTML = skeleton(cfg.loading);
      (cfg.load ? cfg.load(params) : get(cfg.name, params, force)).then(draw);
    };
    cfg.wire(wrap, run);
    const cb = wrap.querySelector('[data-wb="showTest"]');
    if (cb) cb.addEventListener('change', () => { S.showTest = cb.checked; cfg.state.page = 1; run(false); });
    const again = wrap.querySelector('[data-wb="reload"]');
    if (again) again.addEventListener('click', () => run(true));
    run(false);
  }
  const testParam = () => (S.showTest ? { includeTest: 'true' } : {});
  const reset = (st) => { st.page = 1; };

  /* test accounts are left out by default; say how many that hid, never silently */
  function hiddenNote(d) {
    if (S.showTest) return '';
    if (d.hiddenTest == null) return '';
    return d.hiddenTest > 0 ? `<p class="wb-note warn" role="note"><b>${num(d.hiddenTest)} application${d.hiddenTest === 1 ? ' is' : 's are'} hidden</b> because the account is marked as a test account. Tick "Include test accounts" to see ${d.hiddenTest === 1 ? 'it' : 'them'}.</p>` : '';
  }

  /* ---- campaign columns ---- */
  const koreaToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  /* the deadline day itself is still open (the website's rule, Korea time) */
  function timeLeft(deadline, status, today) {
    if (status === 'application_closed') return 'Closed';
    if (!parts(deadline)) return '—';
    const days = Math.round((Date.parse(deadline.slice(0, 10) + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
    return days < 0 ? 'Closed' : days === 0 ? 'Ends today' : days === 1 ? '1 day' : days + ' days';
  }
  function spotsLeft(spots, approved) {
    if (approved == null) return '—';
    return spots ? String(Math.max(0, spots - approved)) : 'No limit';
  }
  /* archived, in progress and completed campaigns are not handled by Remove */
  const REMOVABLE = ['draft', 'pending_review', 'revision_requested', 'rejected', 'approved', 'published', 'application_closed', 'legacy'];
  async function loadEdit() {
    try {
      const res = await fetch('/api/website/status', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      const j = res.ok ? await res.json() : null;
      if (j) { S.edit = j.edit === 'on'; S.approver = j.approver === true; S.sample = j.mode === 'sample'; }
    } catch (e) { /* unknown: no Remove buttons, ask again next time */ }
  }
  function wireRemove(view, body, res, run) {
    const box = view.querySelector('[data-wb="removebox"]');
    if (!box) return;
    body.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.remove;
      box.innerHTML = `<div class="wb-note warn" role="alertdialog" aria-label="Remove campaign"><b>Remove "${esc(b.dataset.title)}"?</b> If it is on the website it disappears right away. It moves to Trash and any waiting edit is withdrawn. Applications are kept and creators get no email. You can restore it from Trash as a draft; putting it back on the website needs approval.
        <div class="wb-actions"><button type="button" class="wb-btn danger" data-ok="1">Remove</button><button type="button" class="wb-btn" data-cancel="1">Cancel</button></div></div>`;
      box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = ''; });
      box.querySelector('[data-ok]').addEventListener('click', async (e) => {
        e.currentTarget.disabled = true;
        const r = await post('edit', { action: 'remove', campaignId: id });
        if (r.ok) bust();
        if (!box.isConnected) return;
        box.innerHTML = r.ok ? '<p class="wb-note info" role="status"><b>Removed.</b> It is in <a href="#/website/trash">Trash</a>.</p>'
          : `<div class="wb-note bad" role="alert"><b>Not removed.</b> ${esc(r.error || '')}</div>`;
        if (r.ok) run(true);
      });
      box.querySelector('[data-ok]').focus();
      box.scrollIntoView({ block: 'nearest' });
    }));
  }

  function renderCreators(view, mine) {
    const st = S.q.creators;
    listScreen(view, mine, {
      name: 'creators', what: 'website creators', loading: 'Loading creators', noun: 'creators', state: st,
      empty: '<b>No creators have registered yet</b><br>They appear here after the first sign-up on the website.',
      noMatch: 'No creators match. Clear the search to see all.',
      filtered: () => !!st.username.trim(),
      head: '<div class="wb-pagehead"><p>People who registered on the website. The list holds no names, emails or phone numbers; open a creator to see the profile (approvers only). Our own sourced roster is the separate Creators section; the two are never merged.</p></div>',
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
        <td class="t">${creatorHref(c.username) ? `<a href="${creatorHref(c.username)}"><b>${esc(c.username)}</b></a>` : `<b>${esc(c.username || '(no username)')}</b>`}${testTag(c.isTest)}</td><td>${esc(c.nationality) || '—'}</td><td>${esc(c.residence) || '—'}</td>
        <td>${esc(fmtDate(c.joinedAt))}</td><td>${pill(ACTIVE_STATUS, c.activeStatus)}</td><td class="num">${num(c.applications.total)}</td><td class="num">${c.applications.total == null ? '—' : num(c.applications.byStatus.pending || 0)}</td></tr>`).join('')}</tbody></table></div>`,
      wire: (wrap, run) => {
        let t = null;
        wrap.querySelector('[data-f="username"]').addEventListener('input', (e) => { st.username = e.target.value; reset(st); clearTimeout(t); t = setTimeout(() => run(false), 350); });
        wrap.querySelector('[data-f="sort"]').addEventListener('change', (e) => { st.sort = e.target.value; reset(st); run(false); });
        wrap.querySelector('[data-wb="clear"]').addEventListener('click', () => { st.username = ''; st.sort = 'joined_desc'; reset(st); wrap.querySelector('[data-f="username"]').value = ''; wrap.querySelector('[data-f="sort"]').value = 'joined_desc'; run(false); });
      }
    });
  }

  /* approvers get the full table (personal data, gated route); everyone else
     the username list. Which one is the server's answer, asked first. */
  function renderApplications(view, mine, tab) {
    const st = S.q.applications;
    if (st.tab !== tab) { st.tab = tab; st.page = 1; }
    if (S.edit === null && !S.asked) {
      S.asked = true;
      view.innerHTML = `<div class="wb">${skeleton('Loading applications')}</div>`;
      return loadEdit().then(() => { if (mine === S.seq && view.isConnected) renderApplications(view, mine, tab); S.asked = false; });
    }
    const full = S.approver && S.edit === true && !S.sample;
    listScreen(view, mine, Object.assign({
      name: 'applications', what: 'applications', loading: 'Loading applications', noun: 'applications', state: st,
      empty: '<b>No applications yet</b><br>They appear here when a creator applies to a published website campaign.',
      noMatch: 'No applications match these filters. Choose another tab or campaign.',
      filtered: () => tab !== 'all' || !!st.campaignId,
      head: '<div class="wb-pagehead"><p>Click an application to see it in full, then approve or reject it (approvers only). The creator is emailed after you confirm.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button></div>',
      note: hiddenNote,
      controls: () => `<select data-f="campaignId" aria-label="Campaign"><option value="">All campaigns</option></select>
        <select data-f="sort" aria-label="Sort">${options([['created_desc', 'Newest first'], ['created_asc', 'Oldest first']], st.sort)}</select>
        ${checkbox()}<button class="wb-btn ghost" data-wb="clear">Clear</button>`,
      params: (hint) => {
        hint.textContent = S.showTest ? '' : 'Test accounts hidden.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, tab !== 'all' ? { status: tab } : {}, st.campaignId ? { campaignId: st.campaignId } : {}, testParam());
      },
      table: (d) => `<div class="wb-queue">${d.items.map((a) => `<a class="q wb-qrow" href="#/website/application/${esc(a.id)}">
        <div class="who"><b>${esc(a.username || '(no username)')}</b><span>${esc(a.campaignTitle || 'Unknown campaign')}${a.reviewedAt ? ' · reviewed ' + esc(fmtDate(a.reviewedAt)) : ''}</span></div>
        <div class="side"><span class="small">${esc(fmtDate(a.appliedAt))}</span>${removedTag(a)}${pill(APPLICATION_STATUS, a.status)}</div></a>`).join('')}</div>`,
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
    }, full ? tableConfig(st, tab) : {}));
  }

  /* ---- the approver's table ---------------------------------------------- */
  const removedTag = (a) => (a.campaignRemoved ? '<span class="wb-pill orange">Campaign removed</span>' : '');
  const ICONS = {
    date: '<path d="M2 3.5h10v8.5H2zM2 6h10M4.5 2v3M9.5 2v3"/>',
    link: '<path d="M6 8l2-2M5.5 4.5l1-1a2.1 2.1 0 013 3l-1 1M8.5 9.5l-1 1a2.1 2.1 0 01-3-3l1-1"/>',
    status: '<circle cx="7" cy="7" r="5"/><circle cx="7" cy="7" r="1.5"/>',
    text: '<path d="M2 4h10M2 7h10M2 10h7"/>',
    number: '<path d="M5 2L4 12M10 2L9 12M2.5 5h10M1.5 9h10"/>',
    phone: '<path d="M4 2h2l1 3-1.5 1a7 7 0 003.5 3.5L10 8l3 1v2c0 1-1 1.5-2 1.3C6 11.5 2.5 8 1.7 3 1.5 2.5 3 2 4 2z"/>',
    email: '<path d="M2 3.5h10v7.5H2zM2 4.5l5 4 5-4"/>',
    check: '<path d="M2.5 2.5h9v9h-9zM4.5 7l2 2 3-4"/>',
    select: '<circle cx="7" cy="7" r="5"/><path d="M5 6l2 2 2-2"/>'
  };
  const icon = (k) => `<svg class="wb-ico" viewBox="0 0 14 14" aria-hidden="true">${ICONS[k]}</svg>`;
  const whenShort = (iso) => fmtWhen(iso).replace(' (Korea time)', '');
  const visitText = (a) => (a.visitDate ? fmtDate(a.visitDate) + (a.visitTime ? ', ' + a.visitTime : '') : '');
  const otherSns = (a) => [['TikTok', a.tiktok], ['YouTube', a.youtube]].filter((x) => x[1]).map((x) => x[0] + ': ' + x[1]).join(', ');
  const igUrl = (raw) => { const h = instagramHandle(raw); return h ? IG_BASE + h + '/' : String(raw || ''); };
  /* [header, icon, plain value (copied), html (shown; escaped here)]. A column
     with no value function is one the website does not collect yet. */
  const COLUMNS = [
    ['Submission time', 'date', (a) => whenShort(a.appliedAt), (a) => `<a href="#/website/application/${esc(a.id)}">${esc(whenShort(a.appliedAt) || 'Open')}</a>`],
    ['Content link', 'link'],
    ['Status', 'status', (a) => ((APPLICATION_STATUS[a.status] || APPLICATION_STATUS.unknown)[0]) + (a.campaignRemoved ? ' (campaign removed)' : ''), (a) => pill(APPLICATION_STATUS, a.status) + (a.campaignRemoved ? ' ' + removedTag(a) : '')],
    ['Full name', 'text', (a) => a.fullName, (a) => esc(a.fullName) + testTag(a.isTest)],
    ['Nationality', 'select', (a) => a.nationality],
    ['Visit date', 'date', visitText],
    ['Instagram link', 'link', (a) => igUrl(a.instagram), (a) => instagramLink(a.instagram)],
    ['Instagram followers', 'number', (a) => (a.instagramFollowers == null ? '' : String(a.instagramFollowers)), (a) => (a.instagramFollowers == null ? '' : num(a.instagramFollowers))],
    ['Other active SNS', 'text', otherSns],
    ['Phone number', 'phone', (a) => a.phone],
    ['Secondary usage rights', 'check'],
    ['Email address', 'email', (a) => a.email],
    ['Kakao ID', 'text'],
    ['Gender', 'select', (a) => a.gender],
    ['Type of content', 'select', (a) => a.contentType]
  ];
  const DASH = '<span class="wb-none">—</span>';
  const tableHtml = (items) => `<div class="wb-tbl-wrap wb-notion" tabindex="0" role="region" aria-label="Applications table, scrolls sideways"><table class="wb-tbl"><thead><tr>${COLUMNS.map((c) => `<th scope="col">${icon(c[1])}${esc(c[0])}</th>`).join('')}</tr></thead><tbody>${items.map((a) =>
    `<tr data-open="${esc(a.id)}">${COLUMNS.map((c) => `<td>${(c[3] ? c[3](a) : c[2] ? esc(c[2](a)) : '') || DASH}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  /* tab-separated, so it lands in columns in Excel or Sheets. Tabs and line
     breaks inside a value become spaces, and a value that a spreadsheet would
     read as a formula (= + - @) or as a quoted block (") gets a leading ' */
  function tsvCell(v) {
    const s = String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ').trim();
    return /^[=+\-@"\uFF1D\uFF0B\uFF0D\uFF20]/.test(s) ? "'" + s : s;
  }
  const tsv = (items) => [COLUMNS.map((c) => c[0])].concat(items.map((a) => COLUMNS.map((c) => (c[2] ? c[2](a) : ''))))
    .map((row) => row.map(tsvCell).join('\t')).join('\r\n');

  function tableConfig(st, tab) {
    return {
      head: '<div class="wb-pagehead"><p>Click a row to see the application and approve or reject it. A dash in Content link, Secondary usage rights or Kakao ID means the website does not collect it yet. Times are Korea time. This table holds personal data: handle copies with care.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button></div>',
      load: (params) => post('person', Object.assign({ action: 'applications', page: params.page, sort: params.sort, includeTest: S.showTest },
        params.status ? { status: params.status } : {}, params.campaignId ? { forCampaign: params.campaignId } : {})).then((r) => (r.ok ? { ok: true, data: r } : r)),
      table: (d) => `<div class="wb-actions"><button type="button" class="wb-btn xs" data-wb="copy">Copy table (this page)</button><span class="small" role="status" data-wb="copystate"></span></div>${tableHtml(d.items)}<div data-wb="copybox"></div>`,
      after: (body, d) => {
        body.querySelectorAll('[data-open]').forEach((tr) => tr.addEventListener('click', (e) => {
          if (e.target.closest('a, button') || String(root.getSelection ? root.getSelection() : '')) return;
          location.hash = '#/website/application/' + tr.dataset.open;
        }));
        body.querySelector('[data-wb="copy"]').addEventListener('click', async () => {
          const text = tsv(d.items), state = body.querySelector('[data-wb="copystate"]');
          try { await root.navigator.clipboard.writeText(text); state.textContent = 'Copied ' + d.items.length + ' row' + (d.items.length === 1 ? '' : 's') + '. Paste into Excel or Sheets.'; }
          catch (e) {
            const box = body.querySelector('[data-wb="copybox"]');
            box.innerHTML = '<textarea class="wb-copybox" rows="6" readonly aria-label="Table to copy"></textarea>';
            box.firstChild.value = text; box.firstChild.select();
            state.textContent = 'Could not copy automatically. Press Ctrl+C to copy the selected text.';
          }
        });
      }
    };
  }

  function renderCampaigns(view, mine, tab) {
    const st = S.q.campaigns;
    if (st.tab !== tab) { st.tab = tab; st.page = 1; }
    listScreen(view, mine, {
      name: 'campaigns', what: 'website campaigns', loading: 'Loading website campaigns', noun: 'campaigns', state: st,
      empty: '<b>No website campaigns yet</b><br>They appear here once one is created on the website.',
      noMatch: 'No campaigns in this status.',
      filtered: () => tab !== 'all',
      head: '<div class="wb-pagehead"><p>Nothing goes public until Vively approves it. Click a campaign to edit it. Spots left counts approved creators; the website stops taking applications once Applied reaches the number of spots. Removed campaigns are in Trash.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button><a class="wb-btn primary" href="#/website/edit/new">New website campaign</a></div><div data-wb="removebox"></div>',
      controls: () => `<select data-f="sort" aria-label="Sort">${options([['created_desc', 'Newest first'], ['created_asc', 'Oldest first'], ['title_asc', 'Title A to Z']], st.sort)}</select>${checkbox()}`,
      params: (hint) => {
        hint.textContent = S.showTest ? 'Applicant counts include test accounts.' : 'Applicant counts leave out test accounts.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, tab !== 'all' ? { status: tab } : {}, testParam());
      },
      table: (d) => `<div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Title</th><th scope="col">Brand</th><th scope="col">Status</th><th scope="col" class="num">Applied</th><th scope="col" class="num">Approved</th><th scope="col" class="num">Spots left</th><th scope="col">Time left</th><th scope="col">Deadline</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${d.items.map((c) => `<tr>
        <td class="t"><a href="#/website/edit/${esc(c.id)}"><b>${esc(c.title || '(untitled)')}</b></a></td><td class="t">${esc(c.brand) || '—'}</td><td>${pill(CAMPAIGN_STATUS, c.status)}</td>
        <td class="num">${num(c.applicants)}</td><td class="num">${num(c.approved)}</td><td class="num">${esc(spotsLeft(c.spots, c.approved))}</td><td>${esc(timeLeft(c.deadline, c.status, koreaToday()))}</td><td>${esc(fmtDate(c.deadline))}</td>
        <td>${S.edit && REMOVABLE.indexOf(c.status) !== -1 ? `<button type="button" class="wb-btn xs danger" data-remove="${esc(c.id)}" data-title="${esc(c.title || '(untitled)')}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`,
      after: (body, d, res, run) => wireRemove(view, body, res, run),
      wire: (wrap, run) => {
        wrap.querySelector('[data-f="sort"]').addEventListener('change', (e) => { st.sort = e.target.value; reset(st); run(false); });
        /* Remove shows only when editing is switched on; the server decides either way */
        if (S.edit === null) loadEdit().then(() => { if (S.edit && wrap.isConnected) run(false); });
      }
    });
  }

  /* ------------------------------------------- one application, one creator
     Personal data (approvers only). It comes from POST /api/website/person,
     is drawn straight into the page and is never put in the page's cache or
     any browser storage; leaving the screen drops it. */

  /* a handle from what the creator typed ("@name", "name" or a profile
     address); "" when it is not a plain Instagram handle. The link is always
     built here from the handle, never taken from the data. */
  function instagramHandle(raw) {
    let s = String(raw || '').trim();
    const m = /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(s);
    if (m) s = m[1];
    s = s.replace(/^@+/, '');
    return /^[A-Za-z0-9._]{1,30}$/.test(s) && !/^\.+$/.test(s) ? s : '';
  }
  /* the one outside address in this file */
  const IG_BASE = 'https://www.instagram.com/';
  const instagramLink = (raw) => {
    const h = instagramHandle(raw);
    if (h) return `<a href="${IG_BASE}${esc(h)}/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">@${esc(h)}</a>`;
    return raw ? esc(raw) : '';
  };
  /* an instant, shown on the Korean clock */
  function fmtWhen(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '';
    const k = new Date(t + 9 * 3600 * 1000).toISOString();
    return fmtDate(k.slice(0, 10)) + ', ' + k.slice(11, 16) + ' (Korea time)';
  }
  const NONE = '<span class="wb-none">Not provided</span>';
  /* rows are [label, already-escaped html] */
  const sheet = (rows) => `<dl class="wb-sheet">${rows.map(([l, html]) => `<div><dt>${esc(l)}</dt><dd>${html || NONE}</dd></div>`).join('')}</dl>`;
  const creatorHref = (username) => {
    if (!username || username === '[hidden]' || username === '(no username)') return '';
    let n = S.refs.indexOf(username);
    if (n < 0) n = S.refs.push(username) - 1;
    return '#/website/creator/' + n;
  };

  async function post(path, body) {
    let res;
    try {
      res = await fetch('/api/website/' + path, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { return { ok: false, code: 'network', error: 'The dashboard server did not answer.' }; }
    let j = null;
    try { j = await res.json(); } catch (e) { /* handled below */ }
    if (res.ok && j && j.ok === true) return j;
    if (res.status === 401) return { ok: false, code: 'signin', error: 'Your sign-in has ended. Sign in again.' };
    return { ok: false, code: (j && j.code) || 'error', error: j && typeof j.error === 'string' ? j.error.slice(0, 200) : 'That did not work.' };
  }

  const backBar = (href, label, extra) => `<div class="wb-pagehead"><a class="wb-btn ghost" href="${href}">${esc(label)}</a><span class="sp"></span>${extra || ''}</div>`;
  function personError(view, back, what, res, again) {
    view.innerHTML = `<div class="wb">${back}<div class="wb-note bad" role="alert"><b>Could not load ${esc(what)}.</b> ${esc(res.error || '')} <button class="wb-btn xs" data-wb="retry">Try again</button></div></div>`;
    view.querySelector('[data-wb="retry"]').addEventListener('click', again);
  }

  const DECIDE = {
    approved: ['Approve this application?', 'The creator gets an email saying the application was approved.', 'Approve and email'],
    rejected: ['Reject this application?', 'The creator gets an email saying the application was not approved.', 'Reject and email']
  };
  const decidedText = (r) => (!r.changed ? 'Nothing changed: it was already ' + r.status + '. No email was sent.'
    : (r.status === 'approved' ? 'Approved. ' : 'Rejected. ') + (r.emailSent ? 'The creator was emailed.' : 'The email could NOT be sent. Contact the creator yourself.')) +
    (r.auditLogged === false ? ' The log entry could not be saved. Tell whoever runs the website.' : '');

  function applicationHtml(a) {
    const link = creatorHref(a.username);
    const rows = [
      ['Submission time', esc(fmtWhen(a.appliedAt))],
      ['Status', pill(APPLICATION_STATUS, a.status)],
      ['Full name', esc(a.fullName)],
      ['Address', a.address ? `<span class="wb-lines">${esc(a.address)}</span>` : ''],
      ['Phone', esc(a.phone)],
      ['Instagram link', instagramLink(a.instagram)],
      ['Kakao ID', esc(a.kakaoId)],
      ['Nationality', esc(a.nationality)],
      ['Email', esc(a.email)],
      ['TikTok', esc(a.tiktok)],
      ['Message', a.message ? `<span class="wb-lines">${esc(a.message)}</span>` : ''],
      ['Campaign', (a.campaignId ? `<a href="#/website/edit/${esc(a.campaignId)}">${esc(a.campaignTitle || '(untitled)')}</a>` : esc(a.campaignTitle)) + (a.campaignRemoved ? ' ' + removedTag(a) : '')]
    ];
    if (a.deliveryNotes) rows.splice(4, 0, ['Delivery notes', esc(a.deliveryNotes)]);
    if (a.reviewedAt) rows.push(['Reviewed', esc(fmtWhen(a.reviewedAt))]);
    if (a.visitDate) rows.push(['Visit', esc(fmtDate(a.visitDate) + (a.visitTime ? ', ' + a.visitTime : ''))]);
    if (a.deliveredDate) rows.push(['Product delivered', esc(fmtDate(a.deliveredDate))]);
    if (a.postingDeadline) rows.push(['Posting deadline', esc(fmtDate(a.postingDeadline))]);
    const closed = a.accountDeleted || a.status === 'withdrawn' || a.status === 'done';
    const why = a.accountDeleted ? 'This creator deleted their account, so there is nothing to decide.' : a.status === 'withdrawn' ? 'The creator withdrew this application.' : a.status === 'done' ? 'This application is marked done.' : '';
    return `<h2>${esc(a.fullName || a.username || '(no name)')}${testTag(a.isTest)}</h2>
      ${sheet(rows)}
      <div class="wb-actions">${closed ? `<span class="small">${esc(why)}</span>` : `${a.campaignRemoved ? '<span class="small">The campaign was removed from the website, so it cannot be approved. The creator sees "Campaign closed".</span>' : `<button type="button" class="wb-btn primary" data-decide="approved" ${a.status === 'approved' ? 'disabled' : ''}>Approve</button>`}<button type="button" class="wb-btn danger" data-decide="rejected" ${a.status === 'rejected' ? 'disabled' : ''}>Reject</button>`}
        ${link ? `<a class="wb-btn ghost" href="${link}">View creator profile</a>` : ''}</div>
      <div data-wb="confirm"></div>
      <p class="small">Name, email, phone and social handles are what was sent with the application. Address and nationality are from the creator's profile today. The website does not collect a Kakao ID.</p>`;
  }

  function renderApplication(view, mine, id) {
    const back = backBar('#/website/applications', 'Back to applications');
    const alive = () => mine === S.seq && view.isConnected;
    if (!/^[a-f0-9]{24}$/.test(id || '')) { view.innerHTML = `<div class="wb">${back}<div class="wb-empty"><b>That application address is not valid.</b></div></div>`; return; }
    let a = null, note = '';
    const draw = () => {
      view.innerHTML = `<div class="wb wb-form">${back}${note ? `<div class="wb-note info" role="status">${esc(note)}</div>` : ''}${applicationHtml(a)}</div>`;
      view.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => ask(b.dataset.decide)));
    };
    const ask = (decision) => {
      const box = view.querySelector('[data-wb="confirm"]'), c = DECIDE[decision];
      const extra = decision === 'rejected' && a.status === 'approved' ? ' Any confirmed visit or delivery date is removed.' : '';
      box.innerHTML = `<div class="wb-note warn" role="alertdialog" aria-label="${esc(c[0])}"><b>${esc(c[0])}</b> ${esc(c[1] + extra)}
        <div class="wb-actions"><button type="button" class="wb-btn ${decision === 'rejected' ? 'danger' : 'primary'}" data-ok="1">${esc(c[2])}</button><button type="button" class="wb-btn" data-cancel="1">Cancel</button></div></div>`;
      box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = ''; });
      box.querySelector('[data-ok]').addEventListener('click', async () => {
        box.innerHTML = '<p class="small" role="status">Working…</p>';
        view.querySelectorAll('[data-decide]').forEach((b) => { b.disabled = true; });
        const r = await post('person', { action: 'decide', applicationId: id, decision, expectedStatus: a.status });
        if (r.ok) bust();
        if (!alive()) return;
        if (!r.ok) {
          box.innerHTML = `<div class="wb-note bad" role="alert"><b>Not done.</b> ${esc(r.error || '')} <button type="button" class="wb-btn xs" data-wb="reload">Reload this application</button></div>`;
          box.querySelector('[data-wb="reload"]').addEventListener('click', load);
          return;
        }
        if (r.changed) {
          a.status = r.status; a.reviewedAt = new Date().toISOString();
          if (r.status === 'rejected') { a.visitDate = ''; a.visitTime = ''; a.deliveredDate = ''; a.postingDeadline = ''; }
        }
        note = decidedText(r);
        draw();
      });
      box.querySelector('[data-ok]').focus();
    };
    const load = async () => {
      view.innerHTML = `<div class="wb">${back}${skeleton('Loading the application')}</div>`;
      const r = await post('person', { action: 'application', applicationId: id });
      if (!alive()) return;
      if (!r.ok) return personError(view, back, 'the application', r, load);
      a = r.application; note = '';
      draw();
    };
    return load();
  }

  function creatorHtml(c) {
    const lines = (v) => (v ? `<span class="wb-lines">${esc(v)}</span>` : '');
    const followers = (n) => (n == null ? '' : num(n));
    const rows = [
      ['Username', esc(c.username)], ['Full name', esc(c.fullName)], ['Email', esc(c.email)], ['Phone', esc(c.phone)], ['Kakao ID', esc(c.kakaoId)],
      ['Instagram link', instagramLink(c.instagram)], ['Instagram followers', followers(c.instagramFollowers)],
      ['TikTok', esc(c.tiktok)], ['TikTok followers', followers(c.tiktokFollowers)],
      ['YouTube', esc(c.youtube)], ['YouTube subscribers', followers(c.youtubeSubscribers)],
      ['Nationality', esc([c.nationality, c.secondNationality].filter(Boolean).join(', '))], ['Residence', esc(c.residence)],
      ['Address', lines(c.address)], ['Delivery notes', esc(c.deliveryNotes)], ['Gender', esc(c.gender)], ['Date of birth', c.dateOfBirth ? esc(fmtDate(c.dateOfBirth)) : ''],
      ['Content categories', esc(c.categories.join(', '))], ['Bio', lines(c.bio)], ['Portfolio', esc(c.portfolioUrl)],
      ['Joined', esc(fmtWhen(c.joinedAt))], ['Marketing email', c.marketingOptIn ? 'Opted in' : 'Not opted in'], ['Account', c.isActive ? 'Active' : 'Switched off']
    ];
    const apps = c.applications.length ? `<div class="wb-queue">${c.applications.map((x) => `<a class="q wb-qrow" href="#/website/application/${esc(x.id)}">
        <div class="who"><b>${esc(x.campaignTitle || 'Unknown campaign')}</b><span>Applied ${esc(fmtWhen(x.appliedAt))}${x.visitDate ? ' · visit ' + esc(fmtDate(x.visitDate)) : ''}${x.postingDeadline ? ' · post by ' + esc(fmtDate(x.postingDeadline)) : ''}</span></div>
        <div class="side">${removedTag(x)}${pill(APPLICATION_STATUS, x.status)}</div></a>`).join('')}</div>${c.applicationsTruncated ? '<p class="small">Only the newest 100 are shown.</p>' : ''}`
      : '<p class="small">No applications yet.</p>';
    return `<h2>${esc(c.fullName || c.username)}${testTag(c.isTest)}</h2>${sheet(rows)}<div class="wb-hd"><h3>Applications</h3></div>${apps}`;
  }

  function renderCreator(view, mine, ref) {
    const back = backBar('#/website/creators', 'Back to creators');
    const username = /^\d{1,6}$/.test(ref || '') ? S.refs[+ref] : undefined;
    if (!username) { view.innerHTML = `<div class="wb">${back}<div class="wb-empty"><b>Open the creator from the list again.</b></div></div>`; return; }
    const load = async () => {
      view.innerHTML = `<div class="wb">${back}${skeleton('Loading the profile')}</div>`;
      const r = await post('person', { action: 'creator', username });
      if (mine !== S.seq || !view.isConnected) return;
      if (!r.ok) return personError(view, back, 'the profile', r, load);
      view.innerHTML = `<div class="wb wb-form">${back}${creatorHtml(r.creator)}</div>`;
    };
    return load();
  }

  /* ------------------------------------------------------- brand sign-ups
     Company and contact details (approvers only), same gated route as the
     creator screens; drawn straight into the page, never cached or stored. */
  const BRAND_STATUS = { pending: ['Pending', 'yellow'], approved: ['Approved', 'green'], rejected: ['Rejected', 'red'], suspended: ['Suspended', 'orange'], unknown: ['Unknown', ''] };
  /* the website address was typed by whoever signed up: a link only when it is
     a plain https address with no sign-in part; otherwise it stays text */
  function safeHttps(raw) {
    const s = String(raw || '').trim();
    if (!/^https:\/\//i.test(s) || /[\s\\"'<>`]/.test(s)) return '';
    try {
      const u = new URL(s);
      return u.protocol === 'https:' && !u.username && !u.password && u.hostname.indexOf('.') > 0 ? u.href : '';
    } catch (e) { return ''; }
  }
  /* shows the address that will really be opened (look-alike letters appear as xn--) */
  const outLink = (raw, label) => {
    const href = safeHttps(raw);
    if (!href) return esc(raw);
    return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${esc(label || href)}</a>`;
  };
  const BRAND_COLUMNS = [
    ['Submitted', 'date', (b) => `<a href="#/website/brand/${esc(b.id)}">${esc(whenShort(b.submittedAt) || 'Open')}</a>`],
    ['Status', 'status', (b) => pill(BRAND_STATUS, b.status)],
    ['Company', 'text', (b) => esc(b.companyName)],
    ['Industry', 'select', (b) => esc(b.industry)],
    ['Contact person', 'text', (b) => esc(b.contactName)],
    ['Title', 'text', (b) => esc(b.contactTitle)],
    ['Email', 'email', (b) => esc(b.email)],
    ['Phone', 'phone', (b) => esc(b.phone)],
    ['Website', 'link', (b) => outLink(b.website)],
    ['Business registration number', 'number', (b) => esc(b.businessRegNumber)],
    ['Budget range', 'select', (b) => esc(b.budgetRange)]
  ];
  const brandTableHtml = (items) => `<div class="wb-tbl-wrap wb-notion" tabindex="0" role="region" aria-label="Brand sign-ups table, scrolls sideways"><table class="wb-tbl"><thead><tr>${BRAND_COLUMNS.map((c) => `<th scope="col">${icon(c[1])}${esc(c[0])}</th>`).join('')}</tr></thead><tbody>${items.map((b) =>
    `<tr data-open="${esc(b.id)}">${BRAND_COLUMNS.map((c) => `<td>${c[2](b) || DASH}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

  function brandsUnavailable(view) {
    const why = S.sample ? 'Sample mode has no brand sign-ups. They need the real website connection.'
      : S.edit !== true ? 'This needs the website connection with editing switched on.'
      : 'Brand sign-ups hold company and contact details, so only approvers can open them.';
    view.innerHTML = `<div class="wb"><div class="wb-empty"><b>Brands are not available here</b><br>${esc(why)}</div></div>`;
  }

  function renderBrands(view, mine, tab) {
    const st = S.q.brands;
    if (st.tab !== tab) { st.tab = tab; st.page = 1; }
    const draw = () => {
      if (!canSeeBrands()) return brandsUnavailable(view);
      listScreen(view, mine, {
        name: 'brands', what: 'brand sign-ups', loading: 'Loading brand sign-ups', noun: 'brands', state: st,
        head: '<div class="wb-pagehead"><p>Companies that applied on the website. Click a row to check the details and approve or reject. Nobody is told about a new sign-up by email, so check this page. Times are Korea time.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button></div>',
        controls: () => '',
        empty: '<b>No brand sign-ups yet</b>',
        noMatch: 'No brands in this tab.',
        filtered: () => tab !== 'all',
        params: () => Object.assign({ page: st.page }, tab !== 'all' ? { status: tab } : {}),
        load: (params) => post('person', Object.assign({ action: 'brands' }, params)).then((r) => {
          if (!r.ok) return r;
          S.totals.brands = r.pending; S.brandAsked = Date.now(); repaintPanel();
          return { ok: true, data: r };
        }),
        table: (d) => brandTableHtml(d.items),
        after: (body) => body.querySelectorAll('[data-open]').forEach((tr) => tr.addEventListener('click', (e) => {
          if (e.target.closest('a, button') || String(root.getSelection ? root.getSelection() : '')) return;
          location.hash = '#/website/brand/' + tr.dataset.open;
        })),
        wire: () => {}
      });
    };
    if (S.edit !== null) return draw();
    view.innerHTML = `<div class="wb">${skeleton('Loading brand sign-ups')}</div>`;
    return loadEdit().then(() => { if (mine === S.seq && view.isConnected) draw(); });
  }

  const BRAND_DECIDE = {
    approved: ['Approve this brand?', 'The company is emailed. It can then log in, submit campaigns (each still needs Vively approval before it is public), search creator profiles (name, photo, bio, age, gender, nationality, residence, social handles, followers; no email or phone), invite creators to its published campaigns (fixed email, daily limit), and see the name, email, phone and handles of people who apply to its campaigns and approve or reject them once.', 'Approve and email'],
    rejected: ['Reject this brand?', 'The company is emailed that the account was not approved. This cannot be changed from the dashboard.', 'Reject and email'],
    suspended: ['Suspend this brand?', 'It loses access to its account at once: no sign-in, applicants, creator search or invitations. No email is sent. Its campaigns that are already on the website stay there; remove them separately if needed. The dashboard cannot undo this.', 'Suspend']
  };
  const brandDecidedText = (r) => (r.status === 'suspended' && r.changed ? 'Suspended. The brand can no longer use its account. No email was sent.' : !r.changed ? 'Nothing changed: it was already ' + r.status + '. No email was sent.'
    : (r.status === 'approved' ? 'Approved. ' : 'Rejected. ') + (r.emailSent ? 'The company was emailed.' : 'The email could NOT be sent. Contact the company yourself.')) +
    (r.auditLogged === false ? ' The log entry could not be saved. Tell whoever runs the website.' : '');

  function brandHtml(b, campaigns, truncated) {
    const list = (v) => esc(v.join(', '));
    const certificate = b.certificate === 'uploaded' ? '<button type="button" class="wb-btn xs" data-wb="cert">Get certificate link</button><div data-wb="certbox"></div>'
      : b.certificate === 'unavailable' ? 'A file was uploaded, but it is not in the private file store, so it cannot be opened here.' : '';
    const rows = [
      ['Submitted', esc(fmtWhen(b.submittedAt))], ['Status', pill(BRAND_STATUS, b.status)], ['Company', esc(b.companyName)],
      ['Industry', esc(b.industry)], ['Industry (other)', esc(b.industryOther)], ['Business address', esc(b.address)], ['Website', outLink(b.website)],
      ['Login email', esc(b.email)], ['Phone', esc(b.phone)], ['Contact person', esc(b.contactName)], ['Title', esc(b.contactTitle)], ['Contact email', esc(b.contactEmail)],
      ['Business registration number', esc(b.businessRegNumber)], ['Registration certificate', certificate],
      ['Creator tiers wanted', list(b.influencerTypes)], ['Target regions', list(b.targetRegions)], ['Content categories', list(b.contentCategories)],
      ['Budget range', esc(b.budgetRange)], ['Campaign goals / notes', b.notes ? `<span class="wb-lines">${esc(b.notes)}</span>` : ''],
      ['Agreed to terms', esc(fmtWhen(b.termsAgreedAt))],
      ['Agreed to privacy policy', b.privacyAgreedAt ? esc(fmtWhen(b.privacyAgreedAt) + (b.policyVersion ? ', version ' + b.policyVersion : '')) : '']
    ];
    if (b.reviewedAt) rows.push(['Reviewed', esc(fmtWhen(b.reviewedAt))]);
    const own = campaigns.length ? `<div class="wb-queue">${campaigns.map((c) => `<a class="q wb-qrow" href="#/website/edit/${esc(c.id)}">
        <div class="who"><b>${esc(c.title || '(untitled)')}</b><span>Created ${esc(fmtWhen(c.createdAt) || 'unknown')}</span></div>
        <div class="side">${c.trashed ? '<span class="wb-pill orange">In Trash</span>' : c.onWebsite ? '<span class="wb-pill green">On the website</span>' : pill(CAMPAIGN_STATUS, c.status)}</div></a>`).join('')}</div>${truncated ? '<p class="small">Only the newest 50 are shown.</p>' : ''}`
      : '<p class="small">No campaigns yet.</p>';
    return `<h2>${esc(b.companyName || '(no company name)')}</h2>${sheet(rows)}
      <div class="wb-actions">${b.status === 'pending'
        ? '<button type="button" class="wb-btn primary" data-decide="approved">Approve</button><button type="button" class="wb-btn danger" data-decide="rejected">Reject</button>'
        : b.status === 'approved' ? '<button type="button" class="wb-btn danger" data-decide="suspended">Suspend</button>'
        : '<span class="small">This sign-up is already decided.</span>'}</div>
      <div data-wb="confirm"></div>
      <div class="wb-hd"><h3>Campaigns</h3></div>${own}`;
  }

  function renderBrand(view, mine, id) {
    const back = backBar('#/website/brands', 'Back to brands');
    const alive = () => mine === S.seq && view.isConnected;
    if (!/^[a-f0-9]{24}$/.test(id || '')) { view.innerHTML = `<div class="wb">${back}<div class="wb-empty"><b>That brand address is not valid.</b></div></div>`; return; }
    let data = null, note = '';
    const draw = () => {
      view.innerHTML = `<div class="wb wb-form">${back}${note ? `<div class="wb-note info" role="status">${esc(note)}</div>` : ''}${brandHtml(data.brand, data.campaigns, data.campaignsTruncated)}</div>`;
      view.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => ask(b.dataset.decide)));
      const cert = view.querySelector('[data-wb="cert"]');
      if (cert) cert.addEventListener('click', () => certificate(cert));
    };
    /* a fresh link each time; it lives only on this screen */
    const certificate = async (button) => {
      const box = view.querySelector('[data-wb="certbox"]');
      button.disabled = true;
      const r = await post('person', { action: 'brand-certificate', brandId: id });
      if (!alive() || !box.isConnected) return;
      button.disabled = false;
      box.innerHTML = r.ok && safeHttps(r.url)
        ? `<p>${outLink(r.url, 'Open certificate')}</p><p class="small">Private document. Do not copy or share this link: it does not expire, and anyone who has it can open the file.</p>`
        : `<p class="wb-note bad" role="alert">${esc(r.error || 'The link could not be made.')}</p>`;
    };
    const ask = (decision) => {
      const box = view.querySelector('[data-wb="confirm"]'), c = BRAND_DECIDE[decision];
      box.innerHTML = `<div class="wb-note warn" role="alertdialog" aria-label="${esc(c[0])}"><b>${esc(c[0])}</b> ${esc(c[1])}
        <div class="wb-actions"><button type="button" class="wb-btn ${decision === 'approved' ? 'primary' : 'danger'}" data-ok="1">${esc(c[2])}</button><button type="button" class="wb-btn" data-cancel="1">Cancel</button></div></div>`;
      box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = ''; });
      box.querySelector('[data-ok]').addEventListener('click', async () => {
        box.innerHTML = '<p class="small" role="status">Working…</p>';
        view.querySelectorAll('[data-decide]').forEach((b) => { b.disabled = true; });
        const r = await post('person', decision === 'suspended' ? { action: 'brand-suspend', brandId: id } : { action: 'brand-decide', brandId: id, decision });
        if (r.ok) { bust(); countBrands(); }
        if (!alive()) return;
        if (!r.ok) {
          box.innerHTML = `<div class="wb-note bad" role="alert"><b>Not done.</b> ${esc(r.error || '')} <button type="button" class="wb-btn xs" data-wb="reload">Reload this brand</button></div>`;
          box.querySelector('[data-wb="reload"]').addEventListener('click', load);
          return;
        }
        data.brand.status = r.status;
        if (r.changed && decision !== 'suspended') data.brand.reviewedAt = new Date().toISOString();
        note = brandDecidedText(r);
        draw();
      });
      box.querySelector('[data-ok]').focus();
    };
    const load = async () => {
      view.innerHTML = `<div class="wb">${back}${skeleton('Loading the brand')}</div>`;
      const r = await post('person', { action: 'brand', brandId: id });
      if (!alive()) return;
      if (!r.ok) return personError(view, back, 'the brand', r, load);
      data = r; note = '';
      draw();
    };
    return load();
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
    if (item === 'application') return renderApplication(view, mine, tab);
    if (item === 'creator') return renderCreator(view, mine, tab);
    if (item === 'brands') return renderBrands(view, mine, tab || 'pending');
    if (item === 'brand') return renderBrand(view, mine, tab);
    if ((item === 'approval' || item === 'review' || item === 'edit' || item === 'trash') && root.WebsiteEditor) return root.WebsiteEditor.render(view, item, tab);
    return notYetScreen(view);
  }

  /* the editor calls this after a change, so lists do not show an old copy */
  function bust() { S.cache = {}; S.totals = {}; S.brandAsked = 0; }

  const api = { bust,  render, panel, title, tabs, allowed, _t: { ROUTE_OK,  chartPoints, periodFigure, deltaText, fmtDate, fmtShort, monthName, esc, niceMax, buildQuery, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS, USERNAME_RE, timeLeft, spotsLeft, hiddenNote, instagramHandle, instagramLink, applicationHtml, creatorHtml, fmtWhen, decidedText, keepFor, REMOVABLE, COLUMNS, tableHtml, tsv, tsvCell, safeHttps, BRAND_COLUMNS, brandTableHtml, brandHtml, brandDecidedText, panel } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebsiteSection = api;
})(typeof window !== 'undefined' ? window : globalThis);
