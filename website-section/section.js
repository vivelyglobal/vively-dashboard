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

   The lists are paged by the website (25 a page), so every filter on them is
   one the website itself supports. Website creators is the exception: it
   loads every page (50 a page, at most 20 pages), then searches, filters and
   sorts in the browser, and says on screen when it covers only part of the
   list. There it also matches each creator to our own database (DB.creators)
   by Instagram handle. That view writes nothing.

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
    day:   { noun: 'per day',   span: 'the last 14 days' },
    week:  { noun: 'per week',  span: 'the last 12 weeks' },
    month: { noun: 'per month', span: 'the last 6 months' }
  };

  /* The website sends the series ready counted (30 days, 12 weeks, 12 months);
     these only choose how many to draw and label them. */
  function chartPoints(s, per) {
    if (per === 'day') return s.daily.slice(-14).map((r) => ({ label: fmtShort(r.date), v: r.count }));
    if (per === 'week') return s.weekly.slice(-12).map((r) => ({ label: 'Wk ' + fmtShort(r.weekStart), v: r.count }));
    return s.monthly.slice(-6).map((r) => ({ label: monthName(r.month), v: r.count }));
  }
  /* The last WHOLE month against the one before it. The current month is not
     finished, so it is never compared. */
  function monthChange(s) {
    const m = s && s.monthly;
    if (!m || m.length < 3) return null;
    const last = m[m.length - 2], before = m[m.length - 3];
    const diff = last.count - before.count;
    return {
      month: monthName(last.month), value: last.count, prevMonth: monthName(before.month), prev: before.count,
      dir: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat',
      pct: before.count ? Math.round(Math.abs(diff) / before.count * 100) : null
    };
  }
  /* whole percent of a total; a small share never reads as 0% */
  function share(v, total) {
    if (!total) return '0%';
    const p = v / total * 100;
    return v > 0 && p < 1 ? 'under 1%' : Math.round(p) + '%';
  }

  /* ---------------------------------------------------------------- state */
  const S = {
    per: 'month', showTest: false, seq: 0, mode: null, totals: {}, access: null, probing: false, lastProbe: 0,
    cache: {}, pending: {}, refs: [], edit: null, approver: false, sample: false,
    q: {
      creators: { q: '', db: '', tier: '', cat: '', nat: '', apps: '', flag: '', key: 'joined', dir: -1 },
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
  const TITLES = { campaign: 'Campaign', overview: 'Overview', campaigns: 'Website campaigns', applications: 'Applications', creators: 'Website creators',
    approval: 'Needs approval', review: 'Review', edit: 'Edit campaign', trash: 'Trash', application: 'Application', creator: 'Creator profile',
    brands: 'Brands', brand: 'Brand sign-up', brandforms: 'Brand forms', notifications: 'Notifications' };
  const TABS = {
    creators: [['directory', 'List'], ['insights', 'Insights']],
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
  /* Applications draws its own view and status switches (applications.js) */
  const tabs = (item) => (item === 'applications' ? [] : TABS[item] || []);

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

  /* new brand form responses, for the menu. A failed ask shows no number, never 0. */
  async function countForms() {
    if (S.access !== true || Date.now() - (S.formsAsked || 0) < BRAND_COUNT_MS) return;
    S.formsAsked = Date.now();
    const r = await request('brand-forms', '', false);
    if (r.ok) { S.totals.brandforms = newForms(r.data.items); repaintPanel(); }
  }
  const newForms = (items) => items.filter((i) => i.state === 'new').length;

  function panel() {
    countBrands();
    countForms();
    const later = (t) => ({ title: t, disabled: true, right: 'Not yet' });
    const count = (n) => (n == null ? '' : String(n));
    return { title: S.mode === 'sample' ? 'Website (sample)' : 'Website', groups: [
      { items: [{ id: 'overview', title: 'Overview', plain: true }] },
      { label: 'Campaigns', items: [
        { id: 'campaigns', title: 'Website campaigns', right: count(S.totals.campaigns) },
        { id: 'approval', title: 'Needs approval', right: count(root.WebsiteEditor ? root.WebsiteEditor.count() : null) },
        { id: 'brandforms', title: 'Brand forms', right: S.totals.brandforms ? S.totals.brandforms + ' new' : '' } ] },
      { label: 'People', items: [
        { id: 'applications', title: 'Applications' },
        { id: 'creators', title: 'Website creators', right: count(S.totals.creators) },
        { id: 'brands', title: 'Brands', right: count(S.totals.brands) } ] },
      { label: 'Messages', items: [{ id: 'notifications', title: 'Notifications' }] },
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
  function niceMax(v) { const p = v <= 10 ? 2 : v <= 30 ? 5 : v <= 100 ? 10 : v <= 300 ? 50 : 100; let m = Math.max(4, Math.ceil(v / p) * p); if (m % 2) m += p; return m; }
  /* the link target is one of a fixed set of internal routes, never data */
  const ROUTE_OK = /^#\/website\/(applications|campaigns|creators|overview)$/;
  const rankList = (rows, mx, href) => rows.map(([name, c]) =>
    `<a class="r rk" href="${ROUTE_OK.test(href) ? esc(href) : '#/website/overview'}"><span class="t">${esc(name)}</span><span class="n">${num(c)}</span><span class="rbar"><i style="width:${Math.max(2, c / mx * 100)}%"></i></span></a>`).join('');

  const dataTable = (head, rows) => `<div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr>${head.map((h, i) => `<th scope="col"${i ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) =>
    `<tr>${r.map((c, i) => `<td${i ? ' class="num"' : ''}>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

  /* The two series over one axis. They differ by line style (solid, dashed) and
     marker (round, square) as well as by shade, and are named in the legend and
     the tooltip. Drawn at the box's own width so the text stays 12px. */
  function trendPoints(d, per) {
    const a = chartPoints(d.applications, per), s = chartPoints(d.creators, per);
    return a.map((p, i) => ({ label: p.label, title: p.label + (i === a.length - 1 ? ' (so far)' : ''), a: p.v, s: s[i] ? s[i].v : 0 }));
  }
  function trendChart(el, pts, aria) {
    el.setAttribute('aria-label', aria);
    if (!pts.length) { el.innerHTML = '<div class="wb-ov-none"><b>No data in this range</b></div>'; return; }
    const W = Math.max(240, Math.round(el.clientWidth || 640)), H = W < 420 ? 208 : 256, L = 32, R = 8, T = 8, B = 24;
    const iw = W - L - R, ih = H - T - B, n = pts.length, last = n - 1;
    const mx = niceMax(Math.max.apply(null, pts.map((p) => Math.max(p.a, p.s))));
    const xf = (i) => L + 4 + (n > 1 ? i * (iw - 8) / last : (iw - 8) / 2), yf = (v) => T + ih - (v / mx) * ih;
    const path = (k) => pts.map((p, i) => (i ? 'L' : 'M') + xf(i).toFixed(1) + ' ' + yf(p[k]).toFixed(1)).join('');
    let g = '';
    [0, mx / 2, mx].forEach((t, k) => {
      g += `<line class="${k ? 'wb-ov-gl' : 'wb-ov-base'}" x1="${L}" x2="${W - R}" y1="${yf(t)}" y2="${yf(t)}"/><text x="${L - 8}" y="${yf(t) + 4}" text-anchor="end">${t}</text>`;
    });
    const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 48))));
    pts.forEach((p, i) => {
      if ((last - i) % step === 0) g += `<text x="${xf(i)}" y="${H - 4}" text-anchor="${i === last ? 'end' : i === 0 ? 'start' : 'middle'}">${esc(p.label)}</text>`;
    });
    const round = (i, cls) => `<circle class="${cls}" cx="${xf(i)}" cy="${yf(pts[i].a)}" r="4"/>`;
    const square = (i, cls) => `<rect class="${cls}" x="${xf(i) - 3.5}" y="${yf(pts[i].s) - 3.5}" width="7" height="7"/>`;
    el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">${g}
      <path class="wb-ov-area" d="${path('a')}L${xf(last).toFixed(1)} ${yf(0)}L${xf(0).toFixed(1)} ${yf(0)}Z"/>
      <line class="wb-ov-xh" y1="${T}" y2="${T + ih}" style="display:none"/>
      <path class="wb-ov-ls" d="${path('s')}"/><path class="wb-ov-la" d="${path('a')}"/>
      ${pts.map((p, i) => square(i, 'wb-ov-ms') + round(i, 'wb-ov-ma')).join('')}</svg>
      <div class="wb-ov-tip" style="display:none"></div><span class="sr-only" aria-live="polite"></span>`;
    const tip = el.querySelector('.wb-ov-tip'), xh = el.querySelector('.wb-ov-xh'), say = el.querySelector('[aria-live]');
    let idx = last;
    function show(i, spoken) {
      idx = Math.max(0, Math.min(last, i));
      const p = pts[idx];
      tip.innerHTML = `<b>${esc(p.title)}</b><span><i class="wb-ov-key"></i>Applications<em>${num(p.a)}</em></span><span><i class="wb-ov-key s"></i>Sign-ups<em>${num(p.s)}</em></span>`;
      tip.style.display = 'block';
      const x = xf(idx), w = tip.offsetWidth;
      tip.style.left = Math.max(0, x + 12 + w > W ? x - 12 - w : x + 12) + 'px';
      xh.style.display = ''; xh.setAttribute('x1', x); xh.setAttribute('x2', x);
      if (spoken) say.textContent = p.title + ': ' + p.a + ' applications, ' + p.s + ' sign-ups';
    }
    const hide = () => { tip.style.display = 'none'; xh.style.display = 'none'; };
    el.onmousemove = (e) => {
      const fx = e.clientX - el.getBoundingClientRect().left;
      show(Math.round((fx - L - 4) / ((iw - 8) / Math.max(1, last))));
    };
    el.onmouseleave = hide; el.onblur = hide;
    el.onclick = el.onmousemove;
    el.onkeydown = (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(idx - 1, true); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); show(idx + 1, true); }
      else if (e.key === 'Escape') hide();
    };
  }

  /* ------------------------------------------------------- overview widgets */
  const REGIONS = { east_asia: 'East Asia', southeast_asia: 'Southeast Asia', south_asia: 'South Asia', europe: 'Europe', americas: 'Americas', elsewhere: 'Elsewhere' };
  const AXES = ['east_asia', 'europe', 'americas', 'southeast_asia', 'south_asia', 'elsewhere'];   /* clockwise from the top; the longest name sits at the bottom */
  const PLATFORM_GROUPS = { instagram_only: 'Instagram only', instagram_tiktok: 'Instagram and TikTok', tiktok_only: 'TikTok only', other: 'Other platforms or mixes', not_set: 'No platform set' };

  const TABLE_ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 3h11v10h-11zM2.5 6.5h11M2.5 9.75h11M6.5 6.5V13"/></svg>';
  const tableButton = (id, what) => `<button type="button" class="wb-ov-icon" data-tv="${id}" aria-pressed="false" aria-label="Table view of ${esc(what)}" title="Table view">${TABLE_ICON}</button>`;
  const card = (cls, title, sub, body, tools) => `<section class="wb-ov-card ${cls}"><div class="wb-ov-hd"><div><h3>${title}</h3>${sub ? `<p>${sub}</p>` : ''}</div>${tools ? `<div class="wb-ov-tools">${tools}</div>` : ''}</div>${body}</section>`;
  const emptyBox = (title, why) => `<div class="wb-ov-none"><b>${esc(title)}</b><span>${esc(why)}</span></div>`;
  const NEEDS_UPDATE = 'The website does not send this count yet. It appears after the website is updated.';

  const statCard = (label, value, foot, smp) => `<section class="wb-ov-card wb-ov-stat"><h3>${esc(label)}${smp}</h3>${value == null ? '' : `<p class="wb-ov-val">${value}</p>`}<p class="wb-ov-foot">${foot}</p></section>`;
  function monthCard(what, series, smp) {
    const c = monthChange(series);
    if (!c) return statCard(what, null, '<b>Not available yet</b><br>' + esc(series ? 'There is no earlier month to compare.' : NEEDS_UPDATE), smp);
    const word = c.dir === 'up' ? 'Up' : c.dir === 'down' ? 'Down' : 'No change';
    const amount = c.dir === 'flat' ? '' : ' ' + (c.pct == null ? num(Math.abs(c.value - c.prev)) : c.pct + '%');
    return statCard(what + ' in ' + c.month, num(c.value), `<span class="wb-ov-chg ${c.dir}">${word}${amount}</span> vs ${esc(c.prevMonth)} (${num(c.prev)})`, smp);
  }
  function activeCard(act, smp) {
    if (!act) return statCard('Active creators', null, '<b>Not tracked yet</b><br>The website does not record sign-ins yet.', smp);
    return statCard('Active creators', num(act.last30d), 'seen in the last 30 days. No earlier figure to compare.', smp);
  }

  function nationalityBody(nat, total) {
    if (!nat) return emptyBox('Nationality counts not available yet', NEEDS_UPDATE);
    if (!nat.items.length) return emptyBox('No recognised nationalities yet', 'Counts appear when creators give a country.');
    const top = nat.items.slice(0, 5);
    const rest = nat.items.slice(5).reduce((a, r) => a + r.count, 0);
    const rows = top.map((r) => [r.name, r.count, '']);
    if (rest) rows.push(['All other countries', rest, ' class="rest"']);
    if (nat.unrecognised) rows.push(['Not given or not recognised', nat.unrecognised, ' class="rest"']);
    const mx = Math.max.apply(null, rows.map((r) => r[1]).concat([1]));
    return `<ul class="wb-ov-bars">${rows.map(([name, c, cls]) => `<li${cls}><span class="wb-ov-name">${esc(name)}</span><span class="wb-ov-n"><b>${num(c)}</b> ${share(c, total)}</span><span class="wb-ov-track"><i style="width:${Math.max(1, c / mx * 100)}%"></i></span></li>`).join('')}</ul>`;
  }

  function radarBody(regions) {
    if (!regions) return { body: emptyBox('Region counts not available yet', NEEDS_UPDATE), tools: '' };
    const items = AXES.map((k) => [REGIONS[k], (regions.find((r) => r.region === k) || { count: 0 }).count]);
    const mx = Math.max.apply(null, items.map((i) => i[1]));
    if (!mx) return { body: emptyBox('No recognised nationalities yet', 'Regions are grouped from nationality.'), tools: '' };
    const cx = 160, cy = 118, R = 74;
    const pt = (i, r) => { const t = -Math.PI / 2 + i * Math.PI / 3; return [cx + r * Math.cos(t), cy + r * Math.sin(t)]; };
    const poly = (f) => items.map((it, i) => pt(i, f(it)).map((v) => v.toFixed(1)).join(',')).join(' ');
    const labels = items.map(([name, v], i) => {
      let [x, y] = pt(i, R + 16);
      const anchor = Math.abs(x - cx) < 8 ? 'middle' : x > cx ? 'start' : 'end';
      y += i === 0 ? -14 : i === 3 ? 8 : -2;
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}">${esc(name)}</text><text class="wb-ov-strong" x="${x.toFixed(1)}" y="${(y + 15).toFixed(1)}" text-anchor="${anchor}">${num(v)}</text>`;
    }).join('');
    const chart = `<svg class="wb-ov-radar" viewBox="10 0 300 236" role="img" aria-label="Creators by region: ${esc(items.map((i) => i[0] + ' ' + i[1]).join(', '))}">
      ${[1, 0.5].map((f) => `<polygon class="wb-ov-web" points="${poly(() => R * f)}"/>`).join('')}
      ${items.map((it, i) => { const [x, y] = pt(i, R); return `<line class="wb-ov-gl" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`; }).join('')}
      <polygon class="wb-ov-shape" points="${poly((it) => it[1] / mx * R)}"/>
      ${items.map((it, i) => { const [x, y] = pt(i, it[1] / mx * R); return `<circle class="wb-ov-ma" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3"/>`; }).join('')}
      ${labels}</svg>`;
    return {
      body: `<div class="wb-ov-fit" data-chart="region">${chart}</div><div data-table="region" hidden>${dataTable(['Region', 'Creators'], items.map(([n, v]) => [n, num(v)]))}</div>`,
      tools: tableButton('region', 'creators by region')
    };
  }

  function donutBody(groups) {
    if (!groups) return emptyBox('Platform counts not available yet', NEEDS_UPDATE);
    const items = groups.filter((g) => g.count).map((g) => [PLATFORM_GROUPS[g.group], g.count]);
    const total = items.reduce((a, i) => a + i[1], 0);
    if (!total) return emptyBox('No website campaigns yet', 'Counts appear after the first campaign.');
    const r = 62, C = 2 * Math.PI * r;
    let at = 0;
    const arcs = items.map(([name, v], i) => {
      const len = v / total * C, gap = items.length > 1 ? 2 : 0;
      const arc = `<circle class="wb-ov-seg wb-ov-c${i}" cx="80" cy="80" r="${r}" stroke-dasharray="${Math.max(1, len - gap).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}" transform="rotate(-90 80 80)"><title>${esc(name)}: ${v}</title></circle>`;
      at += len; return arc;
    }).join('');
    return `<svg class="wb-ov-donut" viewBox="0 0 160 160" aria-hidden="true">${arcs}<text class="wb-ov-mid" x="80" y="82" text-anchor="middle">${num(total)}</text><text x="80" y="101" text-anchor="middle">${total === 1 ? 'campaign' : 'campaigns'}</text></svg>
      <ul class="wb-ov-keys">${items.map(([name, v], i) => `<li><i class="wb-ov-sw wb-ov-c${i}" aria-hidden="true"></i><span>${esc(name)}</span><span class="wb-ov-n"><b>${num(v)}</b> ${share(v, total)}</span></li>`).join('')}</ul>`;
  }

  function halfBody(creators) {
    const total = creators.total, days = creators.daily.slice(-30);
    const recent = Math.min(total, days.reduce((a, r) => a + r.count, 0));
    const len = Math.PI * 100, arc = 'M20 116 A100 100 0 0 1 220 116';
    return `<svg class="wb-ov-half" viewBox="0 0 240 128" aria-hidden="true"><path class="wb-ov-rail" d="${arc}"/>
      ${recent ? `<path class="wb-ov-fill" d="${arc}" stroke-dasharray="${(recent / total * len).toFixed(2)} ${len.toFixed(2)}"/>` : ''}
      <text class="wb-ov-mid big" x="120" y="94" text-anchor="middle">${num(total)}</text><text x="120" y="116" text-anchor="middle">registered creators</text></svg>
      <ul class="wb-ov-keys"><li><i class="wb-ov-sw wb-ov-c0" aria-hidden="true"></i><span>Joined in the last ${days.length} days</span><span class="wb-ov-n"><b>${num(recent)}</b> ${share(recent, total)}</span></li>
      <li><i class="wb-ov-sw wb-ov-rail-sw" aria-hidden="true"></i><span>Joined earlier</span><span class="wb-ov-n"><b>${num(total - recent)}</b> ${share(total - recent, total)}</span></li></ul>`;
  }

  /* --------------------------------------------------------------- overview */
  const CAMPS = { pageSize: 50, sort: 'created_desc' };
  function campsParams() { return Object.assign({}, CAMPS, S.showTest ? { includeTest: 'true' } : {}); }

  const trendSub = (per) => `Counts ${PERIOD[per].noun}, ${PERIOD[per].span}. The last one is not finished.`;
  function overviewHtml(res) {
    const d = res.data, per = S.per, smp = sampleTag(res);
    const at = new Date(res.fetchedAt || Date.now());
    const region = radarBody(d.regions);
    const seg = `<span class="wb-seg" role="group" aria-label="Group by">${['day', 'week', 'month'].map((k) => `<button type="button" data-per="${k}" class="${k === per ? 'active' : ''}" aria-pressed="${k === per}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</span>`;
    const trend = `<div class="wb-ov-legend"><span><svg viewBox="0 0 24 8" width="24" height="8" aria-hidden="true"><path class="wb-ov-la" d="M0 4h24"/><circle class="wb-ov-ma" cx="12" cy="4" r="4"/></svg>Applications</span><span><svg viewBox="0 0 24 8" width="24" height="8" aria-hidden="true"><path class="wb-ov-ls" d="M0 4h24"/><rect class="wb-ov-ms" x="8.5" y="0.5" width="7" height="7"/></svg>Sign-ups</span></div>
      <div data-chart="trend"><div class="wb-ov-viz" tabindex="0" role="img"></div></div><div data-table="trend" hidden></div>`;
    return `${sampleNote(res)}
      <div class="wb-head">
        <span class="small" role="status" aria-live="polite">${res.source === 'sample' ? 'Sample data, ' : ''}As of ${esc(fmtDate(d.asOfDate))}${d.timezone ? ' (' + esc(d.timezone) + ')' : ''}, test accounts ${d.includeTest ? 'included' : 'hidden'}. Updated ${esc(at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}${res.cached ? ' (saved copy)' : ''}.</span>
        <span class="sp"></span>
        ${checkbox()}
        <button class="wb-btn" data-wb="refresh">Refresh</button>
      </div>
      ${d.creators.truncated || d.applications.truncated ? '<p class="wb-note warn">The website counted only part of its records, so some figures may be low.</p>' : ''}
      <div class="wb-ov-grid">
        ${monthCard('New creators', d.creators, smp)}
        ${monthCard('Applications', d.applications, smp)}
        ${monthCard('New campaigns', d.campaigns, smp)}
        ${activeCard(d.activeCreators, smp)}
        ${card('wb-ov-main', 'Applications and sign-ups' + smp, `<span data-wb="trendsub">${esc(trendSub(per))}</span>`, trend, seg + tableButton('trend', 'applications and sign-ups'))}
        ${card('wb-ov-side', 'Creators by nationality' + smp, 'Registered creators', nationalityBody(d.nationalities, d.creators.total))}
        ${card('wb-ov-third', 'Creators by region' + smp, 'Grouped from nationality', region.body, region.tools)}
        ${card('wb-ov-third', 'Campaigns by platform' + smp, 'Each campaign counted once', donutBody(d.campaignPlatforms))}
        ${card('wb-ov-third', 'Registered creators' + smp, 'All time', halfBody(d.creators))}
        ${card('wb-ov-wide', 'Overall engagement', 'Views and reactions on campaign posts', emptyBox('Engagement numbers are not collected yet', 'The website does not record views or reactions. This stays empty until numbers are entered or connected.'))}
        ${card('wb-ov-half-w', 'Website campaigns by status', '', `<div class="wb-lst" data-wb="status">${skeleton('Loading campaigns')}</div>`)}
        ${card('wb-ov-half-w', 'Applications per campaign', '', `<div class="wb-lst" data-wb="rank">${skeleton('Loading campaigns')}</div>`)}
      </div>
      <details class="about"><summary>About these numbers</summary><ul>
        <li>Counts come from the website through this dashboard's server. Nothing here changes the website.</li>
        <li>Test accounts are left out unless the box is ticked. Campaigns have no test mark, so campaign counts include every campaign that is not in Trash.</li>
        <li>The four top cards compare the last whole month with the month before. Days, weeks and months follow Korea time; weeks start on Monday.</li>
        <li>Nationality is what creators typed or chose. Only known country names are counted by country; the rest are grouped as not given or not recognised. "Elsewhere" is Oceania, Central Asia, the Middle East and Africa.</li>
        <li>Status and per-campaign lists use the newest 50 campaigns.</li>
        <li>Active creators needs the website to record sign-ins, and engagement is not recorded at all. This page says so instead of showing 0.</li>
      </ul></details>`;
  }

  function paintTrend(wrap, res) {
    const d = res.data, pts = trendPoints(d, S.per);
    wrap.querySelector('[data-wb="trendsub"]').textContent = trendSub(S.per);
    wrap.querySelectorAll('[data-per]').forEach((b) => { const on = b.dataset.per === S.per; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); });
    wrap.querySelector('[data-table="trend"]').innerHTML = dataTable(['Period', 'Applications', 'Sign-ups'], pts.map((p) => [p.title, num(p.a), num(p.s)]));
    trendChart(wrap.querySelector('.wb-ov-viz'), pts, `Line chart of applications and sign-ups ${PERIOD[S.per].noun}. ${res.source === 'sample' ? 'Sample data. ' : ''}Use left and right arrow keys to read values.`);
  }

  function wireOverview(wrap, res) {
    paintTrend(wrap, res);
    wrap.querySelectorAll('[data-per]').forEach((b) => b.addEventListener('click', () => { S.per = b.dataset.per; paintTrend(wrap, res); }));
    wrap.querySelectorAll('[data-tv]').forEach((b) => b.addEventListener('click', () => {
      const name = b.dataset.tv, on = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', String(on));
      wrap.querySelector(`[data-table="${name}"]`).hidden = !on;
      wrap.querySelector(`[data-chart="${name}"]`).hidden = on;
      if (!on && name === 'trend') paintTrend(wrap, res);
    }));
    const box = wrap.querySelector('.wb-ov-viz');
    if (typeof ResizeObserver === 'function') {
      let width = box.clientWidth;
      new ResizeObserver(() => { if (box.clientWidth && box.clientWidth !== width) { width = box.clientWidth; paintTrend(wrap, res); } }).observe(box);
    }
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
        wrap.className = 'wb wb-ov';
        if (d.creators.total === 0 && d.applications.total === 0) {
          wrap.innerHTML = `${sampleNote(res)}<div class="wb-empty"><b>No creators have registered yet</b><br>Counts and charts appear after the first sign-up.</div>`;
          view.replaceChildren(wrap); return;
        }
        wrap.innerHTML = overviewHtml(res);
        view.replaceChildren(wrap);
        wireOverview(wrap, res);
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
    body.querySelectorAll('[data-pause]').forEach((b) => b.addEventListener('click', () => {
      const act = b.dataset.pause, word = act === 'pause' ? 'Pause' : 'Resume';
      box.innerHTML = `<div class="wb-note warn" role="alertdialog" aria-label="${word} campaign"><b>${word} "${esc(b.dataset.title)}"?</b> ${act === 'pause' ? 'The website stops taking new applications right away and shows the campaign as closed. Applicants and their details are kept and nobody is emailed. An approver can resume it.' : 'The website takes applications again right away, unless the deadline has passed or the spots are full.'}
        <div class="wb-actions"><button type="button" class="wb-btn primary" data-ok="1">${word}</button><button type="button" class="wb-btn" data-cancel="1">Cancel</button></div></div>`;
      box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = ''; });
      box.querySelector('[data-ok]').addEventListener('click', async (e) => {
        e.currentTarget.disabled = true;
        const r = await post('edit', { action: act, campaignId: b.dataset.id });
        if (r.ok) bust();
        if (!box.isConnected) return;
        box.innerHTML = r.ok ? `<p class="wb-note info" role="status"><b>${act === 'pause' ? 'Paused.' : 'Resumed.'}</b></p>`
          : `<div class="wb-note bad" role="alert"><b>Not done.</b> ${esc(r.error || '')}</div>`;
        if (r.ok) run(true);
      });
      box.querySelector('[data-ok]').focus();
      box.scrollIntoView({ block: 'nearest' });
    }));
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

  /* ------------------------------------------------------ website creators
     The website pages this list (50 at most), so every page is loaded before
     anything is searched or counted. Followers, tier, category, ER, average
     views, campaigns, rating and flag come from our own database, matched by
     Instagram handle here in the browser. No name, email or phone is read
     from it, and nothing is written. */
  const ROSTER_PAGE = 50;
  const ROSTER_MAX_PAGES = 20;          /* 1,000 creators */
  const ROSTER_MS = 3 * 60 * 1000;
  const ROWS_SHOWN = 400;
  const APPROVED_STATUSES = ['approved', 'selected', 'confirmed', 'done'];
  const PENDING_STATUSES = ['pending', 'applied', 'under_review', 'shortlisted'];
  const JOB_STATUSES = ['approved', 'confirmed', 'done'];   /* what counts as a campaign in "Campaigns per creator" */
  const FLAG_RANK = { blocked: 3, caution: 2, preferred: 1 };
  const FLAG_NAMES = [['preferred', 'Preferred'], ['caution', 'Caution'], ['blocked', 'Blacklisted']];
  const TIER_NAMES = [['nano', 'Nano'], ['micro', 'Micro'], ['mid', 'Mid'], ['macro', 'Macro']];
  const NOT_GIVEN = '(not given)';
  const realName = (u) => !!u && u !== '[hidden]' && u !== '(no username)';

  /* all pages of 50, one after another. null: the screen was left. A failed
     first page is a failure; a later one keeps what already loaded and says so. */
  async function loadRoster(fetchPage, alive, progress) {
    const rows = [], seen = new Set();
    let total = 0, totalPages = 1, failedPage = null, source = '';
    for (let page = 1; page <= Math.min(totalPages, ROSTER_MAX_PAGES); page++) {
      if (page > 1 && progress) progress(page, Math.min(totalPages, ROSTER_MAX_PAGES));
      const res = await fetchPage(page);
      if (alive && !alive()) return null;
      if (!res.ok) {
        if (page === 1) return { ok: false, res };
        failedPage = page;
        break;
      }
      total = res.data.total; totalPages = res.data.totalPages; source = res.source;
      /* a sign-up between two pages shifts rows down: the same name is kept once.
         Blank or hidden names are different people and are never merged. */
      res.data.items.forEach((r) => {
        if (realName(r.username)) { if (seen.has(r.username)) return; seen.add(r.username); }
        rows.push(r);
      });
    }
    return { ok: true, rows, total, source, failedPage, complete: failedPage === null && totalPages <= ROSTER_MAX_PAGES };
  }

  const dbCreators = () => (typeof DB !== 'undefined' && DB && Array.isArray(DB.creators) ? DB.creators : []);

  /* handle -> our record, Instagram (or no platform) only. Where a handle is in
     the database twice, the flagged record wins, so a blacklist is never hidden. */
  function dbIndex(creators, norm) {
    const map = new Map();
    const weight = (c) => (FLAG_RANK[c.flag] || 0) * 1e6 + (c.campaignsDone || 0);
    creators.forEach((c) => {
      if (c.platform && c.platform !== 'Instagram') return;
      const k = norm(c.handle);
      if (k && (!map.has(k) || weight(c) > weight(map.get(k)))) map.set(k, c);
    });
    return map;
  }

  /* some imports filled "average views" from followers (x 0.6, or x 0.8 from
     CSV). That is a guess, and it is not shown as a measurement. */
  function estimatedViews(c) {
    if (!c.avgViews) return false;
    const f = c.followers || 0;
    if (c.avgViews === Math.round(f * 0.6)) return true;
    if (c.source === 'Imported CSV' && c.avgViews === Math.round(f * 0.8)) return true;
    /* followers may have changed since the guess was made, so no ER and one of those imports is enough */
    return !c.er && (c.source === 'Notion form' || c.source === 'Excel import');
  }

  /* one record per website row; null means "not known" and is never drawn as 0.
     h: the dashboard's normHandle and tierOf */
  function rosterRecords(rows, creators, h) {
    const map = creators.length ? dbIndex(creators, h.norm) : null;
    return rows.map((row) => {
      const handle = realName(row.username) ? instagramHandle(row.username) : '';
      const c = (map && handle && map.get(h.norm(handle))) || null;
      const a = row.applications || {}, by = a.byStatus || {};
      const total = a.total == null ? null : a.total;
      const sum = (list) => (total === null ? null : list.reduce((n, k) => n + (by[k] || 0), 0));
      const followers = c && c.followers > 0 ? c.followers : null;
      return {
        username: row.username || '', handle, isTest: !!row.isTest, activeStatus: row.activeStatus,
        nationality: row.nationality || '', residence: row.residence || '', joined: row.joinedAt || '',
        checked: !!map, matched: !!c, id: c ? c.id : '',
        followers, tier: followers ? (c.tier || h.tierOf(followers).id) : '',
        categories: c ? (c.categories || []) : [],
        er: c && +c.er > 0 ? +c.er : null,
        avgViews: c && c.avgViews > 0 && !estimatedViews(c) ? c.avgViews : null,
        campaigns: c ? (c.campaignsDone || 0) : null,
        rating: c && c.reliability ? c.reliability : null,
        flag: c && FLAG_RANK[c.flag] ? c.flag : '', flagReason: c ? (c.flagReason || '') : '',
        total, approved: sum(APPROVED_STATUSES), pending: sum(PENDING_STATUSES), jobs: sum(JOB_STATUSES)
      };
    });
  }

  function filterRecords(list, f) {
    const terms = String(f.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    return list.filter((r) => {
      /* the database filters mean nothing when the database is not loaded */
      if (r.checked) {
        if (f.db === 'in' && !r.matched) return false;
        if (f.db === 'out' && r.matched) return false;
        if (f.tier && r.tier !== f.tier) return false;
        if (f.cat && r.categories.indexOf(f.cat) === -1) return false;
        if (f.flag && r.flag !== f.flag) return false;
      }
      if (f.nat && (f.nat === NOT_GIVEN ? r.nationality : r.nationality.toLowerCase() !== f.nat)) return false;
      if (f.apps === 'applied' && !(r.total > 0)) return false;
      if (f.apps === 'pending' && !(r.pending > 0)) return false;
      if (f.apps === 'approved' && !(r.approved > 0)) return false;
      if (f.apps === 'never' && r.total !== 0) return false;
      if (!terms.length) return true;
      const hay = (r.username + ' ' + r.nationality + ' ' + r.residence + ' ' + r.categories.join(' ')).toLowerCase();
      return terms.every((t) => hay.indexOf(t) !== -1);
    });
  }

  const SORT_VALUE = {
    handle: (r) => r.username, nationality: (r) => r.nationality, residence: (r) => r.residence, joined: (r) => r.joined,
    followers: (r) => r.followers, er: (r) => r.er, avgViews: (r) => r.avgViews, campaigns: (r) => r.campaigns,
    rating: (r) => r.rating, total: (r) => r.total, approved: (r) => r.approved, pending: (r) => r.pending
  };
  /* sorter is the dashboard's sortTable; unknown values stay at the bottom either way round */
  function sortRecords(list, key, dir, sorter) {
    const value = SORT_VALUE[key] || SORT_VALUE.joined;
    const known = [], unknown = [];
    list.forEach((r) => { const v = value(r); (v === null || v === '' ? unknown : known).push(r); });
    return sorter(known, value, dir).concat(unknown);
  }

  /* the last six months of sign-ups. Rows arrive newest first, so when only part
     of the list is loaded, the oldest month reached (and earlier) is left out. */
  function signupMonths(shown, loaded, complete, today) {
    const y = +today.slice(0, 4), m = +today.slice(5, 7);
    let keys = [];
    for (let i = 5; i >= 0; i--) keys.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
    if (!complete) {
      const oldest = loaded.map((r) => r.joined.slice(0, 7)).filter(Boolean).sort()[0];
      keys = oldest ? keys.filter((k) => k > oldest) : [];
    }
    return keys.map((k) => ({ month: k, count: shown.filter((r) => r.joined.slice(0, 7) === k).length }));
  }

  /* nationality and residence are typed text: group without regard to case */
  function nationalityGroups(list, field) {
    const map = new Map();
    let none = 0;
    list.forEach((r) => {
      const v = r[field];
      if (!v) { none++; return; }
      const k = v.toLowerCase();
      if (!map.has(k)) map.set(k, { key: k, label: v, value: 0 });
      map.get(k).value++;
    });
    return { groups: [...map.values()].sort((a, b) => b.value - a.value || a.label.localeCompare(b.label)), none };
  }

  /* -- drawing: the dashboard's own cells and pills -- */
  const DASHED = '<span class="wcr-none">—</span>';
  const orDash = (v, fmt) => (v === null || v === '' ? DASHED : fmt(v));
  const shortNum = (n) => (typeof kmb === 'function' ? kmb(n) : String(n));
  const percent = (n) => (typeof erPct === 'function' ? erPct(n) : n + '%');
  const tierTag = (t) => (typeof tierPill === 'function' ? tierPill(t) : esc(t));
  const flagTag = (f) => (typeof flagPill === 'function' ? flagPill(f) : esc(f));
  const plural = (n, word) => num(n) + ' ' + word + (n === 1 ? '' : 's');
  const stars = (v) => '★ ' + esc(v);

  /* the dashboard's "who" cell, with the handle as a link to the website profile.
     The database name is deliberately not used. */
  function whoCell(r) {
    const href = realName(r.username) ? creatorHref(r.username) : '';
    const name = esc(r.username || '(no username)');
    const av = typeof avatarHtml === 'function' ? avatarHtml(r.handle || '?') : '';
    const mark = typeof flagMark === 'function' ? flagMark({ flag: r.flag, flagReason: r.flagReason }) : '';
    const sub = !r.checked ? 'Database not loaded' : !r.matched ? 'Not in database'
      : (r.followers ? shortNum(r.followers) + ' · ' : '') + 'handle match';
    return `<div class="who">${av}<div style="min-width:0"><div class="h">${href ? `<a href="${href}" title="${name}">${name}</a>` : name}${mark}${r.isTest ? ' <span class="tag">Test</span>' : ''}</div><div class="s">${esc(sub)}</div>${r.total === null ? '' : `<div class="s wcr-phone">${plural(r.total, 'application')}${r.approved ? ', ' + num(r.approved) + ' approved' : ''}${r.pending ? ', ' + num(r.pending) + ' pending' : ''}</div>`}</div></div>`;
  }

  /* [header, sort key, numeric, cell] */
  const ROSTER_COLUMNS = [
    ['Creator', 'handle', 0, whoCell],
    ['Flag', '', 0, (r) => (r.flag && flagTag(r.flag)) || DASHED],
    ['Applications', 'total', 1, (r) => orDash(r.total, num)],
    ['Approved', 'approved', 1, (r) => orDash(r.approved, num)],
    ['Pending', 'pending', 1, (r) => orDash(r.pending, num)],
    ['Joined', 'joined', 0, (r) => esc(fmtDate(r.joined))],
    ['Tier', '', 0, (r) => (r.tier ? tierTag(r.tier) : DASHED)],
    ['Category', '', 0, (r) => r.categories.slice(0, 2).map((x) => `<span class="tag">${esc(x)}</span>`).join(' ') || DASHED],
    ['Nationality', 'nationality', 0, (r) => esc(r.nationality) || DASHED],
    ['Residence', 'residence', 0, (r) => esc(r.residence) || DASHED],
    ['Followers', 'followers', 1, (r) => orDash(r.followers, num)],
    ['ER', 'er', 1, (r) => orDash(r.er, percent)],
    ['Avg views', 'avgViews', 1, (r) => orDash(r.avgViews, shortNum)],
    ['Campaigns', 'campaigns', 1, (r) => orDash(r.campaigns, num)],
    ['Rating', 'rating', 1, (r) => orDash(r.rating, stars)]
  ];
  const linksCell = (r) => (r.matched ? `<button type="button" class="btn xs" data-db="${esc(r.id)}" aria-label="Open database profile of ${esc(r.username)}">Database</button> ` : '') +
    (r.handle ? `<a class="btn xs" href="${IG_BASE}${esc(r.handle)}/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Open @${esc(r.handle)} on Instagram, new tab">Instagram</a>` : '');

  function rosterTable(list, sortKey, dir) {
    /* "Active" comes back only if the website ever records it */
    const tracked = list.some((r) => r.activeStatus && r.activeStatus !== 'not tracked yet');
    const cols = tracked ? ROSTER_COLUMNS.concat([['Active', '', 0, (r) => esc((ACTIVE_STATUS[r.activeStatus] || ['—'])[0])]]) : ROSTER_COLUMNS;
    const head = cols.map(([label, key, isNum]) => {
      const cls = isNum ? ' class="num"' : '';
      if (!key) return `<th scope="col"${cls}>${label}</th>`;
      const on = key === sortKey;
      return `<th scope="col"${cls}${on ? ` aria-sort="${dir > 0 ? 'ascending' : 'descending'}"` : ''}><button type="button" data-sort="${key}">${label}${on ? ` <span class="sort-ind" aria-hidden="true">${dir > 0 ? '▲' : '▼'}</span>` : ''}</button></th>`;
    }).join('') + '<th scope="col"><span class="sr-only">Links</span></th>';
    const body = list.slice(0, ROWS_SHOWN).map((r) => {
      const href = realName(r.username) ? creatorHref(r.username) : '';
      const cls = [href ? 'clickable' : '', r.flag === 'blocked' ? 'blocked-row' : r.flag === 'preferred' ? 'preferred-row' : ''].filter(Boolean).join(' ');
      return `<tr class="${cls}"${href ? ` data-open="${href}"` : ''}>${cols.map((c) => `<td${c[2] ? ' class="num"' : ''}>${c[3](r)}</td>`).join('')}<td class="wcr-links">${linksCell(r)}</td></tr>`;
    }).join('') || `<tr><td colspan="${cols.length + 1}"><div class="empty">No creators match those filters.<br><button type="button" class="btn sm" data-wcr="reset">Reset</button></div></td></tr>`;
    return `<div class="card" style="padding:0"><div class="tbl-wrap" style="max-height:62vh;overflow-y:auto" tabindex="0" role="region" aria-label="Website creators table, scrolls sideways"><table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></div>` +
      (list.length > ROWS_SHOWN ? `<p class="card-sub">Showing the first ${num(ROWS_SHOWN)} of ${num(list.length)}. Use the filters to narrow the list.</p>` : '');
  }

  /* a ring with the total in the middle, its key, and the same numbers as a
     table. Labels can be typed by creators, so everything is escaped here. */
  function donutHtml(parts, total, unit, what) {
    if (!total) return '<div class="empty">Nothing to show for these filters.</div>';
    const live = parts.filter((p) => p.value > 0);
    const r = 60, round = 2 * Math.PI * r;
    let at = 0;
    const arcs = live.map((p) => {
      const len = p.value / total * round;
      const arc = `<circle class="wcr-seg ${p.cls}" cx="80" cy="80" r="${r}" stroke-dasharray="${Math.max(1, len - (live.length > 1 ? 2 : 0)).toFixed(2)} ${round.toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}" transform="rotate(-90 80 80)"><title>${esc(p.label)}: ${num(p.value)}, ${share(p.value, total)}</title></circle>`;
      at += len;
      return arc;
    }).join('');
    return `<div class="wcr-donut"><svg viewBox="0 0 160 160" role="img" aria-label="${esc(what + ': ' + parts.map((p) => p.label + ' ' + p.value).join(', '))}">${arcs}<text class="wcr-total" x="80" y="82" text-anchor="middle">${num(total)}</text><text class="wcr-unit" x="80" y="100" text-anchor="middle">${esc(total === 1 ? unit.replace(/s$/, '') : unit)}</text></svg>
      <ul class="wcr-key">${parts.map((p) => `<li><i class="${p.cls}" aria-hidden="true"></i><span>${esc(p.label)}</span><span class="n"><b>${num(p.value)}</b> ${share(p.value, total)}</span></li>`).join('')}</ul></div>
      <details class="wcr-astable"><summary>View as table</summary><div class="tbl-wrap"><table class="tbl" aria-label="${esc(what)}"><thead><tr><th scope="col">Group</th><th scope="col" class="num">Creators</th><th scope="col" class="num">Share</th></tr></thead><tbody>${parts.map((p) => `<tr><td>${esc(p.label)}</td><td class="num">${num(p.value)}</td><td class="num">${share(p.value, total)}</td></tr>`).join('')}</tbody></table></div></details>`;
  }

  /* top five places, the rest together, and "Not given" on its own */
  function placeParts(g) {
    const parts = g.groups.slice(0, 5).map((x, i) => ({ label: x.label, value: x.value, cls: 'wcr-c' + i }));
    const other = g.groups.slice(5).reduce((n, x) => n + x.value, 0);
    if (other) parts.push({ label: 'Other', value: other, cls: 'wcr-other' });
    if (g.none) parts.push({ label: 'Not given', value: g.none, cls: 'wcr-nil' });
    return parts;
  }

  /* website campaigns per creator: applications that got through, never ones only sent */
  function jobBuckets(list) {
    const known = list.filter((r) => r.jobs !== null);
    const count = (test) => known.filter((r) => test(r.jobs)).length;
    return {
      known: known.length, unknown: list.length - known.length, some: count((n) => n > 0),
      parts: [['0', (n) => n === 0, 'wcr-nil'], ['1', (n) => n === 1, 'wcr-c0'], ['2', (n) => n === 2, 'wcr-c1'], ['3+', (n) => n >= 3, 'wcr-c2']]
        .map(([label, test, cls]) => ({ label: label === '1' ? '1 campaign' : label + ' campaigns', value: count(test), cls }))
    };
  }

  /* DAU and MAU come from the website's overview (activeCreators). Not tracked
     is said in words and is never a 0; a failed load is not "not tracked". */
  function activeFigures(res) {
    const sample = res && res.source === 'sample' ? ' (sample)' : '';
    const card = (label, value, foot, words) => ({ label: label + sample, value, foot, words: !!words });
    const labels = ['DAU (last 24 hours)', 'MAU (last 30 days)', 'DAU / MAU'];
    if (!res) return labels.map((l) => card(l, '—', 'Loading'));
    if (!res.ok) return labels.map((l) => card(l, '—', 'Could not load. Press Refresh to try again.'));
    const a = res.data.activeCreators || {};
    const day = a.last24h == null ? null : a.last24h, month = a.last30d == null ? null : a.last30d;
    const untracked = (l) => card(l, 'Not tracked yet', 'The website does not record sign-ins yet', true);
    return [
      day === null ? untracked(labels[0]) : card(labels[0], num(day), 'Creators seen'),
      month === null ? untracked(labels[1]) : card(labels[1], num(month), 'Creators seen'),
      day === null || month === null ? untracked(labels[2])
        : month === 0 ? card(labels[2], '—', 'No creators seen in 30 days')
          : card(labels[2], share(day, month), 'Share of monthly creators seen in the last day')
    ];
  }

  function drawInsights(box, list, roster, records) {
    const checked = records.some((r) => r.checked);
    const matched = list.filter((r) => r.matched);
    const applied = list.filter((r) => r.total > 0);
    const waiting = list.filter((r) => r.pending > 0);
    const sum = (k) => list.reduce((n, r) => n + (r[k] || 0), 0);
    const months = signupMonths(list, records, roster.complete, koreaToday());
    /* the month in progress is never compared */
    let change = 'Monthly change not available';
    if (months.length >= 3) {
      const last = months[months.length - 2], before = months[months.length - 3];
      const word = last.count > before.count ? 'up from ' + num(before.count) + ' in ' : last.count < before.count ? 'down from ' + num(before.count) + ' in ' : 'the same as ';
      change = monthName(last.month) + ': ' + num(last.count) + ' joined, ' + word + monthName(before.month);
    }
    const stat = (label, value, foot) => root.statCard(label, value, { foot: esc(foot) });
    const panel = (title, sub, id) => `<div class="card"><div class="card-head"><h3>${title}</h3></div>${sub ? `<p class="card-sub">${esc(sub)}</p>` : ''}<div data-chart="${id}" style="margin-top:12px"></div></div>`;
    const nat = nationalityGroups(list, 'nationality'), res = nationalityGroups(list, 'residence');
    const typed = (g) => 'As typed by creators' + (g.groups.length > 5 ? '. Top 5, the rest under Other' : '');
    const jobs = jobBuckets(list);
    const tiered = matched.filter((r) => r.tier);
    box.innerHTML = `<p class="card-sub">Based on ${plural(list.length, 'creator')} matching your filters.${roster.complete ? '' : ` Loaded ${num(records.length)} of ${num(roster.total)}.`}</p>
      <div class="grid g4" style="margin-bottom:16px">
        ${stat('Website creators', num(list.length), change)}
        ${stat('Handle matches', checked ? num(matched.length) : '—', checked ? (list.length ? share(matched.length, list.length) + ' of these creators, not verified' : 'No creators match') : 'Database not loaded')}
        ${stat('Applied at least once', num(applied.length), plural(sum('total'), 'application') + ', ' + num(sum('approved')) + ' approved')}
        ${stat('Waiting for a decision', num(waiting.length), plural(sum('pending'), 'application') + ' pending')}
      </div>
      <div class="grid g3" data-chart="active" style="margin-bottom:8px"></div>
      <p class="card-sub">Activity covers all website creators. The filters above do not change it.</p>
      <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>New sign-ups by month</h3></div><p class="card-sub">This month is not finished.</p><div data-chart="months"></div></div>
      <div class="grid g2">${panel('By nationality', typed(nat), 'nat')}${panel('By residence', typed(res), 'res')}</div>
      <div class="grid g2" style="margin-top:16px">${panel('Campaigns per creator', 'Counts applications that were approved, confirmed or done. Applying alone does not count.', 'jobs')}<div class="wcr-stack">${panel('Database match', '', 'match')}${panel('Tier', 'Matched creators with a follower count (' + num(tiered.length) + ')', 'tier')}</div></div>
      <div style="margin-top:16px">${panel('Top categories', 'Matched creators only. A creator can sit in several.', 'cat')}</div>
      <div class="card" style="margin-top:16px"><div class="card-head"><h3>Most applications</h3></div><div data-chart="top" class="tbl-wrap"></div></div>`;
    const at = (id) => box.querySelector(`[data-chart="${id}"]`);
    const empty = (id, text) => { at(id).innerHTML = `<div class="empty">${esc(text)}</div>`; };
    if (!months.length) empty('months', 'Not enough of the list is loaded to count a whole month.');
    else root.lineChart(at('months'), { title: 'New website sign-ups by month', labels: months.map((x) => x.month), labelFormat: monthName, fit: true,
      format: (v) => (Number.isInteger(v) ? num(v) : ''), series: [{ name: 'Sign-ups', values: months.map((x) => x.count), area: true }] });
    const active = (res) => {
      const el = at('active');
      if (el && el.isConnected) el.innerHTML = activeFigures(res).map((f) => root.statCard(f.label, f.words ? `<span class="wcr-words">${esc(f.value)}</span>` : esc(f.value), { foot: esc(f.foot) })).join('');
    };
    const kept = fresh('overview', testParam());
    active(kept);
    if (!kept) {
      const el = at('active');
      get('overview', testParam()).then((res) => { if (at('active') === el) active(res); });
    }
    at('nat').innerHTML = donutHtml(placeParts(nat), list.length, 'creators', 'Creators by nationality');
    at('res').innerHTML = donutHtml(placeParts(res), list.length, 'creators', 'Creators by residence');
    at('jobs').innerHTML = (jobs.known ? `<p class="wcr-some"><b>${share(jobs.some, jobs.known)}</b> have at least one (${num(jobs.some)} of ${num(jobs.known)})</p>` : '') +
      donutHtml(jobs.parts, jobs.known, 'creators', 'Campaigns per creator') +
      (jobs.unknown ? `<p class="card-sub">${plural(jobs.unknown, 'creator')} left out: application counts not available.</p>` : '');
    const bars = (id, rows, head) => {
      if (!rows.length) return empty(id, 'Nothing to show for these filters.');
      root.barsH(at(id), rows.map((r) => ({ label: r.label, value: r.value, color: 'var(--s1)' })), { labelHead: head, valueHead: 'Creators', format: num, barH: 16, labelWidth: '110px' });
    };
    const split = (id, parts, head) => root.splitBar(at(id), parts.map(([label, value, color], i) => ({ label, value, color: color || SERIES_HEX[[0, 2, 4, 3][i]] })), { labelHead: head });
    if (checked) split('match', [['Handle match', matched.length], ['No match', list.length - matched.length, 'var(--wcr-nil)']], 'Match');
    else empty('match', 'Our creator database is not loaded.');
    const none = checked ? 'None of these creators is in our database yet.' : 'Our creator database is not loaded.';
    if (!matched.length) { empty('tier', none); empty('cat', none); }
    else {
      if (tiered.length) split('tier', TIER_NAMES.map(([id, label]) => [label, tiered.filter((r) => r.tier === id).length]), 'Tier');
      else empty('tier', 'No matched creator has a follower count.');
      const cats = new Map();
      matched.forEach((r) => r.categories.forEach((k) => cats.set(k, (cats.get(k) || 0) + 1)));
      if (cats.size) bars('cat', [...cats].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([label, value]) => ({ label, value })), 'Category');
      else empty('cat', 'No matched creator has a category.');
    }
    const top = applied.slice().sort((a, b) => b.total - a.total).slice(0, 8);
    if (!top.length) empty('top', 'Nobody in this selection has applied yet.');
    else at('top').innerHTML = `<table class="tbl wcr-top"><thead><tr><th>Creator</th><th class="num">Applications</th><th class="num">Approved</th><th>Tier</th><th class="num">Rating</th></tr></thead><tbody>${top.map((r) =>
      `<tr><td>${whoCell(r)}</td><td class="num">${num(r.total)}</td><td class="num">${orDash(r.approved, num)}</td><td>${r.tier ? tierTag(r.tier) : DASHED}</td><td class="num">${orDash(r.rating, stars)}</td></tr>`).join('')}</tbody></table>`;
  }

  const ABOUT_CREATORS = `<div class="wb"><details class="about"><summary>About these numbers</summary><ul>
    <li>Followers, tier, category, ER, average views, campaigns and rating are what our database last saved. They are not live from Instagram.</li>
    <li>Matching uses the Instagram handle the creator typed, and nothing checks that the account is theirs. A match can show another person's flag, rating and followers. A flagged creator can avoid the flag by typing a different handle.</li>
    <li>"Not in database" means no Instagram creator in our database has that handle.</li>
    <li>Approved includes approved, selected, confirmed and done. Pending includes pending, applied, under review and shortlisted.</li>
    <li>Average views that were only estimated from followers are shown as "—".</li>
    <li>Campaigns per creator counts website applications that were approved, confirmed or done. It is not the "Campaigns" column, which counts our database's published work.</li>
    <li>DAU is creators the website saw in the last 24 hours, MAU in the last 30 days. Until the website records sign-ins they say "Not tracked yet".</li></ul></details></div>`;

  function renderCreators(view, mine, tab) {
    const st = S.q.creators;
    const insights = tab === 'insights';
    const dbOn = dbCreators().length > 0;
    const select = (key, id, label, list, needsDb) => `<div class="field"><label for="${id}">${label}</label><select id="${id}" data-f="${key}"${needsDb && !dbOn ? ' disabled' : ''}>${options(list, st[key])}</select></div>`;
    const categories = typeof CATEGORIES !== 'undefined' ? CATEGORIES : [];
    view.innerHTML = `<div class="wcr">
      <p class="card-sub">People who registered on the website. Followers, tier, ER, rating and flag come from our creator database, matched by Instagram handle.</p>
      <div class="wb"><p class="wb-note warn" role="note"><b>Matches are not verified.</b> They use the handle the creator typed, so the flag, rating and followers may not belong to this person. Check before you approve someone.</p></div>
      <div class="card" style="margin-bottom:14px"><div class="inline-fields">
        <div class="field wcr-q"><label for="wcQ">Search</label><input type="text" id="wcQ" value="${esc(st.q)}" placeholder="handle, nationality, category…"></div>
        ${select('db', 'wcDb', 'Database', [['', 'All creators'], ['in', 'Handle match'], ['out', 'No handle match']], true)}
        ${select('tier', 'wcTier', 'Tier', [['', 'Any tier']].concat(TIER_NAMES), true)}
        ${select('cat', 'wcCat', 'Category', [['', 'Any category']].concat(categories.map((c) => [c, c])), true)}
        ${select('nat', 'wcNat', 'Nationality', [['', 'Any nationality']], false)}
        ${select('apps', 'wcApps', 'Applications', [['', 'Any'], ['applied', 'Has applied'], ['pending', 'Has pending'], ['approved', 'Has approved'], ['never', 'Never applied']], false)}
        ${select('flag', 'wcFlag', 'Flag', [['', 'Any flag']].concat(FLAG_NAMES), true)}
        <button type="button" class="btn sm" id="wcReset">Reset</button>
        <button type="button" class="btn sm" id="wcRefresh">Refresh</button>
        <label class="wcr-check"><input type="checkbox" data-wb="showTest" ${S.showTest ? 'checked' : ''}> Include test accounts</label>
      </div></div>
      <div class="wb" data-wcr="notes"></div>
      <p class="card-sub" role="status" data-wcr="count"></p>
      <div data-wcr="body"></div>
      ${ABOUT_CREATORS}</div>`;

    const q = (sel) => view.querySelector(sel);
    const body = q('[data-wcr="body"]'), notes = q('[data-wcr="notes"]'), count = q('[data-wcr="count"]');
    const wrapped = (html) => '<div class="wb">' + html + '</div>';
    let roster = null, records = [], turn = 0, timer = null;

    /* the table or the charts only: the filter card stays, so typing is not interrupted */
    function paint() {
      if (!roster || !body.isConnected) return;
      const list = filterRecords(records, st);
      const checked = records.some((r) => r.checked);
      count.textContent = !records.length ? '' : num(list.length) + ' of ' + num(records.length) + (roster.complete ? '' : ' loaded') + ' website creators' +
        (checked ? ' · ' + num(list.filter((r) => r.matched).length) + (list.filter((r) => r.matched).length === 1 ? ' handle match' : ' handle matches') : '') + (S.showTest ? '' : ' · Test accounts hidden');
      if (!records.length) {
        body.innerHTML = wrapped('<div class="wb-empty"><b>No creators have registered yet</b><br>They appear here after the first sign-up on the website.</div>');
        return;
      }
      if (insights) { body.innerHTML = ''; return drawInsights(body, list, roster, records); }
      body.innerHTML = rosterTable(sortRecords(list, st.key, st.dir, sortTable), st.key, st.dir);
      body.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => {
        const k = b.dataset.sort;
        const text = k === 'handle' || k === 'nationality' || k === 'residence';
        st.dir = st.key === k ? -st.dir : (text ? 1 : -1);
        st.key = k;
        paint();
        const again = body.querySelector(`[data-sort="${k}"]`);
        if (again) again.focus();
      }));
      body.querySelectorAll('[data-db]').forEach((b) => b.addEventListener('click', () => root.showCreator(b.dataset.db)));
      body.querySelectorAll('[data-open]').forEach((tr) => tr.addEventListener('click', (e) => {
        if (e.target.closest('a, button') || String(root.getSelection ? root.getSelection() : '')) return;
        location.hash = tr.dataset.open;
      }));
      const r = body.querySelector('[data-wcr="reset"]');
      if (r) r.addEventListener('click', clearFilters);
    }

    function draw(got) {
      roster = got;
      records = rosterRecords(got.rows, dbCreators(), { norm: typeof normHandle === 'function' ? normHandle : null, tierOf: typeof tierOf === 'function' ? tierOf : null });
      const nat = nationalityGroups(records, 'nationality');
      const list = [['', 'Any nationality']].concat(nat.groups.slice().sort((a, b) => a.label.localeCompare(b.label)).map((g) => [g.key, g.label]), nat.none ? [[NOT_GIVEN, 'Not given']] : []);
      if (!list.some((o) => o[0] === st.nat)) st.nat = '';
      q('#wcNat').innerHTML = options(list, st.nat);
      let html = sampleNote(got);
      if (!dbOn) html += '<p class="wb-note info" role="note">Our creator database is not loaded, so nothing can be matched. This does not mean these creators are new.</p>';
      if (got.failedPage) html += `<div class="wb-note warn" role="alert">Showing ${num(got.rows.length)} of ${num(got.total)} creators. The rest could not load, so search, filters and Insights cover only these. <button type="button" class="wb-btn xs" data-wb="retry">Try again</button></div>`;
      else if (!got.complete) html += `<p class="wb-note warn" role="note">Showing the newest ${num(got.rows.length)} of ${num(got.total)} creators. Search, filters, sorting and Insights cover only these.</p>`;
      notes.innerHTML = html;
      const again = notes.querySelector('[data-wb="retry"]');
      if (again) again.addEventListener('click', () => load(true));
      paint();
    }

    function load(force) {
      const me = ++turn, includeTest = S.showTest;
      const kept = S.roster;
      if (!force && kept && kept.includeTest === includeTest && Date.now() - kept.at < ROSTER_MS) return draw(kept);
      roster = null; S.roster = null; count.textContent = ''; notes.innerHTML = '';
      if (force) delete S.cache[keyOf('overview', buildQuery(testParam()))];
      body.innerHTML = wrapped(skeleton('Loading creators'));
      return loadRoster(
        (page) => get('creators', Object.assign({ page, pageSize: ROSTER_PAGE, sort: 'joined_desc' }, testParam()), force),
        () => me === turn && mine === S.seq && view.isConnected,
        (page, pages) => { body.innerHTML = wrapped(skeleton('Loading creators, page ' + page + ' of ' + pages)); }
      ).then((got) => {
        if (!got) return;
        if (!got.ok) {
          body.innerHTML = wrapped(errorHtml('website creators', got.res));
          body.querySelector('[data-wb="retry"]').addEventListener('click', () => load(true));
          return;
        }
        got.includeTest = includeTest; got.at = Date.now();
        S.roster = got;
        draw(got);
      });
    }

    function clearFilters() {
      clearTimeout(timer);
      ['q', 'db', 'tier', 'cat', 'nat', 'apps', 'flag'].forEach((k) => { st[k] = ''; });
      q('#wcQ').value = '';
      view.querySelectorAll('select[data-f]').forEach((x) => { x.value = ''; });
      paint();
    }
    view.querySelectorAll('select[data-f]').forEach((x) => x.addEventListener('change', () => { st[x.dataset.f] = x.value; paint(); }));
    q('#wcQ').addEventListener('input', (e) => { st.q = e.target.value; clearTimeout(timer); timer = setTimeout(paint, 140); });
    q('#wcReset').addEventListener('click', clearFilters);
    q('#wcRefresh').addEventListener('click', () => load(true));
    q('[data-wb="showTest"]').addEventListener('change', (e) => { S.showTest = e.target.checked; load(false); });
    return load(false);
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
    const cfg = Object.assign({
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
    }, full ? tableConfig(st, tab) : {});
    if (root.WebsiteApplications) cfg.head = root.WebsiteApplications.nav(tab) + cfg.head;
    S.appBack = '#/website/applications/' + tab;
    listScreen(view, mine, cfg);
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
  const preferredText = (a) => (a.preferredVisitDate ? fmtDate(a.preferredVisitDate) + (a.preferredVisitTime ? ', ' + a.preferredVisitTime : '') : '');
  const visitText = (a) => (a.visitDate ? fmtDate(a.visitDate) + (a.visitTime ? ', ' + a.visitTime : '') : preferredText(a) ? 'Preferred: ' + preferredText(a) : '');
  const otherSns = (a) => a.otherSns || [['TikTok', a.tiktok], ['YouTube', a.youtube]].filter((x) => x[1]).map((x) => x[0] + ': ' + x[1]).join(', ');
  const usageText = (a) => (a.secondaryUsage === true ? 'Yes' : a.secondaryUsage === false ? 'No' : '');
  /* the creator's own choices for new-form applications, else the campaign's content type */
  const contentTypeText = (a) => (a.termsVersion ? (a.creatorContentTypes || []).join(', ') : a.contentType);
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
    ['Instagram followers', 'number', (a) => teamText(a, 'instagramFollowers'), (a) => followersCell(a)],
    ['Other active SNS', 'text', otherSns, (a) => [esc(a.otherSns || '')].concat([['tiktok', 'TikTok'], ['youtube', 'YouTube']]
      .filter((x) => a[x[0]] && (byTeam(a, x[0]) || !a.otherSns)).map((x) => esc(x[1] + ': ' + a[x[0]]) + teamTag(a, x[0]))).filter(Boolean).join(', ')],
    ['Phone number', 'phone', (a) => a.phone],
    ['Secondary usage rights', 'check', usageText],
    ['Email address', 'email', (a) => a.email],
    ['Kakao ID', 'text', (a) => a.kakaoId],
    ['Gender', 'select', (a) => a.gender],
    ['Type of content', 'select', contentTypeText]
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
      head: '<div class="wb-pagehead"><p>Click a row to see the application and approve or reject it. The website does not collect a content link yet. A dash elsewhere means it was not asked or not answered. A preferred visit time is not a confirmed visit. Times are Korea time. This table holds personal data: handle copies with care.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button></div>',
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
      head: '<div class="wb-pagehead"><p>Nothing goes public until Vively approves it. Click a campaign to open its control page. Spots left counts approved creators; the website stops taking applications once Applied reaches the number of spots. Removed campaigns are in Trash.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button><a class="wb-btn primary" href="#/website/edit/new">New website campaign</a></div><div data-wb="removebox"></div>',
      controls: () => `<select data-f="sort" aria-label="Sort">${options([['created_desc', 'Newest first'], ['created_asc', 'Oldest first'], ['title_asc', 'Title A to Z']], st.sort)}</select>${checkbox()}`,
      params: (hint) => {
        hint.textContent = S.showTest ? 'Applicant counts include test accounts.' : 'Applicant counts leave out test accounts.';
        return Object.assign({ page: st.page, pageSize: PAGE_SIZE, sort: st.sort }, tab !== 'all' ? { status: tab } : {}, testParam());
      },
      table: (d) => `<div class="wb-tbl-wrap"><table class="wb-tbl"><thead><tr><th scope="col">Title</th><th scope="col">Brand</th><th scope="col">Status</th><th scope="col" class="num">Applied</th><th scope="col" class="num">Approved</th><th scope="col" class="num">Spots left</th><th scope="col">Time left</th><th scope="col">Deadline</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${d.items.map((c) => `<tr>
        <td class="t"><a href="#/website/campaign/${esc(c.id)}"><b>${esc(c.title || '(untitled)')}</b></a></td><td class="t">${esc(c.brand) || '—'}</td><td>${pill(CAMPAIGN_STATUS, c.status)}${c.live && c.paused ? ' <span class="wb-pill orange">Paused</span>' : ''}</td>
        <td class="num">${num(c.applicants)}</td><td class="num">${num(c.approved)}</td><td class="num">${esc(spotsLeft(c.spots, c.approved))}</td><td>${esc(timeLeft(c.deadline, c.status, koreaToday()))}</td><td>${esc(fmtDate(c.deadline))}</td>
        <td>${S.edit ? `<a class="wb-btn xs" href="#/website/edit/${esc(c.id)}">Edit campaign</a> ` : ''}${S.edit && c.live && !c.paused ? `<button type="button" class="wb-btn xs" data-pause="pause" data-id="${esc(c.id)}" data-title="${esc(c.title || '(untitled)')}">Pause</button> ` : ''}${S.edit && S.approver && c.live && c.paused ? `<button type="button" class="wb-btn xs" data-pause="resume" data-id="${esc(c.id)}" data-title="${esc(c.title || '(untitled)')}">Resume</button> ` : ''}${S.edit && REMOVABLE.indexOf(c.status) !== -1 ? `<button type="button" class="wb-btn xs danger" data-remove="${esc(c.id)}" data-title="${esc(c.title || '(untitled)')}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`,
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
  /* ---- follower numbers and handles the team may fill in or correct ---------
     [field, label, is a count]. Approvers only; the server checks. */
  const TEAM_FIELDS = [
    ['instagramFollowers', 'Instagram followers', true], ['tiktok', 'TikTok handle', false], ['tiktokFollowers', 'TikTok followers', true],
    ['youtube', 'YouTube handle', false], ['youtubeSubscribers', 'YouTube subscribers', true]
  ];
  const byTeam = (a, field) => Array.isArray(a.teamFields) && a.teamFields.indexOf(field) !== -1;
  const teamTag = (a, field) => (byTeam(a, field) ? ' <span class="small">added by team</span>' : '');
  /* plain value: "" when unknown. A 0 counts as unknown unless the team entered it. */
  function teamText(a, field) {
    const v = a[field];
    if (typeof v === 'number') return v > 0 || byTeam(a, field) ? String(v) : '';
    return v == null ? '' : String(v);
  }
  const countCell = (a, field) => (teamText(a, field) ? num(a[field]) : '–') + teamTag(a, field);
  const followersCell = (a) => countCell(a, 'instagramFollowers');
  const handleCell = (a, field) => (a[field] ? esc(a[field]) + teamTag(a, field) : '–');
  /* only what was changed is sent; emptying a team value takes it away again */
  function teamChanges(a, draft) {
    const fields = {};
    for (const [key, label, isCount] of TEAM_FIELDS) {
      const v = String(draft[key] == null ? '' : draft[key]).trim();
      if (v === teamText(a, key)) continue;
      if (!v) { if (byTeam(a, key)) fields[key] = null; continue; }
      if (!isCount) { fields[key] = v; continue; }
      const n = v.replace(/[,\s]/g, '');
      if (!/^\d{1,10}$/.test(n) || Number(n) > 1e9) return { error: label + ': enter a whole number.' };
      fields[key] = Number(n);
    }
    return { fields };
  }
  const teamForm = (a) => `<form class="wb-note info" data-wb="teamform"><b>Followers and handles</b>
      <p class="small">Saved as added by the team. The creator's own answer is kept. Nobody is emailed. Empty a team-added value to remove it.</p>
      ${TEAM_FIELDS.map(([k, label, isCount]) => `<p><label>${esc(label)}<br><input type="text" name="${k}" maxlength="200" autocomplete="off"${isCount ? ' inputmode="numeric"' : ''} value="${esc(teamText(a, k))}"></label></p>`).join('')}
      <div class="wb-actions"><button type="submit" class="wb-btn primary">Save details</button><button type="button" class="wb-btn" data-cancel="1">Cancel</button></div>
      <p class="small" role="status" data-wb="teammsg"></p></form>`;
  const teamEditedLine = (a) => {
    const last = Object.keys(a.teamEdits || {}).map((k) => a.teamEdits[k]).sort((x, y) => String(y.at).localeCompare(String(x.at)))[0];
    return last ? '<p class="small">Team details last saved by ' + esc(last.by) + (last.at ? ', ' + esc(fmtWhen(last.at)) : '') + '.</p>' : '';
  };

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
      ['Instagram followers', followersCell(a)],
      ['Kakao ID', esc(a.kakaoId)],
      ['Nationality', esc(a.nationality)],
      ['Email', esc(a.email)],
      ['TikTok', handleCell(a, 'tiktok')],
      ['TikTok followers', countCell(a, 'tiktokFollowers')],
      ['YouTube', handleCell(a, 'youtube')],
      ['YouTube subscribers', countCell(a, 'youtubeSubscribers')],
      ['Message', a.message ? `<span class="wb-lines">${esc(a.message)}</span>` : ''],
      ['Campaign', (a.campaignId ? `<a href="#/website/edit/${esc(a.campaignId)}">${esc(a.campaignTitle || '(untitled)')}</a>` : esc(a.campaignTitle)) + (a.campaignRemoved ? ' ' + removedTag(a) : '')]
    ];
    if (a.termsVersion) {
      rows.push(
        ['Gender', esc(a.gender)],
        ['Other active SNS', esc(a.otherSns)],
        ['Preferred visit (not confirmed)', esc(preferredText(a))],
        ['Type of content', esc((a.creatorContentTypes || []).join(', '))],
        ['Secondary usage rights', a.secondaryUsage === true ? esc('Yes' + (a.secondaryUsageBonusKrw ? ' (bonus ₩' + num(a.secondaryUsageBonusKrw) + ')' : '')) : usageText(a)],
        ['Agreements accepted', esc('Terms version ' + a.termsVersion + (a.termsAgreedAt ? ', ' + fmtWhen(a.termsAgreedAt) : ''))]
      );
    }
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
      ${closed || a.campaignRemoved || a.status === 'approved' ? '' : '<p class="small">Approve emails the creator immediately (after one confirmation).</p>'}
      <div data-wb="confirm"></div>
      ${a.accountDeleted ? '' : '<p><button type="button" class="wb-btn" data-wb="teamedit">Edit followers and handles</button></p><div data-wb="team"></div>'}
      ${teamEditedLine(a)}
      <p class="small">Name, email, phone and social handles are what was sent with the application, unless marked added by team. Address is from the creator's profile today. ${a.termsVersion ? 'Nationality and the answers below were sent with the application.' : 'Nationality is from the profile too. This application did not ask for a Kakao ID.'}</p>`;
  }

  function renderApplication(view, mine, id) {
    const back = backBar(/^#\/website\/applications(\/[a-z0-9_-]+)?$/.test(S.appBack || '') ? S.appBack : '#/website/applications', 'Back to applications');
    const alive = () => mine === S.seq && view.isConnected;
    if (!/^[a-f0-9]{24}$/.test(id || '')) { view.innerHTML = `<div class="wb">${back}<div class="wb-empty"><b>That application address is not valid.</b></div></div>`; return; }
    let a = null, note = '';
    const draw = () => {
      view.innerHTML = `<div class="wb wb-form">${back}${note ? `<div class="wb-note info" role="status">${esc(note)}</div>` : ''}${applicationHtml(a)}</div>`;
      view.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => ask(b.dataset.decide)));
      const edit = view.querySelector('[data-wb="teamedit"]');
      if (edit) edit.addEventListener('click', editTeam);
    };
    const editTeam = () => {
      const box = view.querySelector('[data-wb="team"]');
      box.innerHTML = teamForm(a);
      const form = box.querySelector('[data-wb="teamform"]'), msg = box.querySelector('[data-wb="teammsg"]');
      box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = ''; });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const draft = {};
        TEAM_FIELDS.forEach(([k]) => { draft[k] = form.elements[k].value; });
        const c = teamChanges(a, draft);
        if (c.error) { msg.textContent = c.error; return; }
        if (!Object.keys(c.fields).length) { box.innerHTML = ''; return; }
        const save = form.querySelector('[type="submit"]');
        save.disabled = true; msg.textContent = 'Saving…';
        const r = await post('person', { action: 'team-details', applicationId: id, fields: c.fields });
        if (r.ok) bust();
        if (!alive()) return;
        if (!r.ok) { save.disabled = false; msg.textContent = 'Not saved. ' + (r.error || ''); return; }
        await load('Saved. Nobody was emailed. To update a brand list, press Reload applicants on the campaign page.');
      });
      box.querySelector('input').focus();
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
          box.querySelector('[data-wb="reload"]').addEventListener('click', () => load());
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
    const load = async (after) => {
      view.innerHTML = `<div class="wb">${back}${skeleton('Loading the application')}</div>`;
      const r = await post('person', { action: 'application', applicationId: id });
      if (!alive()) return;
      if (!r.ok) return personError(view, back, 'the application', r, () => load());
      a = r.application; note = typeof after === 'string' ? after : '';
      draw();
    };
    return load();
  }

  /* ------------------------------------------- one website campaign's control page
     The control page itself is the team campaign page (/campaign/<id>). This screen only
     finds the dashboard record behind a website campaign, or offers to set one up. */
  const controlUrl = (id) => '/campaign/' + encodeURIComponent(id) + '#creators';
  function renderControl(view, mine, wid) {
    const back = backBar('#/website/campaigns', 'Back to campaigns');
    const alive = () => mine === S.seq && view.isConnected;
    if (!/^[a-f0-9]{24}$/.test(wid || '')) { view.innerHTML = `<div class="wb">${back}<div class="wb-empty"><b>That campaign address is not valid.</b></div></div>`; return; }
    /* replace, so Back from the control page returns to the list and not to this hand-over */
    const go = (id) => root.location.replace(controlUrl(id));
    const call = async (body) => {
      try {
        const res = await fetch('/api/campaign-dash/by-website/' + wid, body ? { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : { credentials: 'same-origin', cache: 'no-store' });
        const j = await res.json().catch(() => ({}));
        return res.ok && j.ok === true ? j : { ok: false, error: typeof j.error === 'string' ? j.error.slice(0, 200) : 'That did not work.' };
      } catch (e) { return { ok: false, error: 'The dashboard server did not answer.' }; }
    };
    const load = async () => {
      view.innerHTML = `<div class="wb">${back}${skeleton('Opening the campaign')}</div>`;
      const r = await call();
      if (!alive()) return;
      if (!r.ok) return personError(view, back, 'the campaign', r, load);
      if (r.campaignId) return go(r.campaignId);
      const opts = (r.candidates || []).map((c) => `<option value="${esc(c.id)}">${esc(c.brand + ' - ' + c.name)}</option>`).join('');
      view.innerHTML = `<div class="wb wb-form">${back}<h2>${esc(r.title)}</h2>
        <div class="wb-note info" role="note"><b>Not set up in the dashboard yet.</b> Setting it up makes one dashboard campaign linked to this website campaign. Nothing changes on the website and nobody is emailed.</div>
        <div class="wb-actions"><button type="button" class="wb-btn primary" data-setup="new">Set up and open</button>
          <a class="wb-btn ghost" href="#/website/edit/${esc(wid)}">Edit website listing</a></div>
        ${opts ? `<p class="small">Already on the dashboard under another record? Link that one, so there is no second copy.</p>
        <div class="wb-actions"><select data-wb="pick" aria-label="Dashboard campaign to link">${opts}</select><button type="button" class="wb-btn" data-setup="link">Link and open</button></div>` : ''}
        <p class="small" data-wb="msg" role="status"></p></div>`;
      view.querySelectorAll('[data-setup]').forEach((b) => b.addEventListener('click', async () => {
        const pick = view.querySelector('[data-wb="pick"]');
        view.querySelectorAll('[data-setup]').forEach((x) => { x.disabled = true; });
        const out = await call(b.dataset.setup === 'link' && pick ? { campaignId: pick.value } : {});
        if (!alive()) return;
        if (out.ok) return go(out.campaignId);
        view.querySelector('[data-wb="msg"]').textContent = out.error;
        view.querySelectorAll('[data-setup]').forEach((x) => { x.disabled = false; });
      }));
    };
    return load();
  }

  function creatorHtml(c) {
    const lines = (v) => (v ? `<span class="wb-lines">${esc(v)}</span>` : '');
    const followers = (n) => (n > 0 ? num(n) : '–');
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
  /* ------------------------------------------------------------ brand forms */
  function formsHtml(res) {
    const d = res.data;
    const rows = d.items.map((i) => `<div class="q"><div class="who"><b>${esc(i.brand || '(no name)')}</b><span>${esc([fmtDate(i.submittedDate) === '—' ? i.submittedDate : fmtDate(i.submittedDate), i.type, i.platforms].filter(Boolean).join(' · '))}${i.english && i.english.byPosition ? ' · <span class="wb-pill yellow">matched by position, check</span>' : ''}${i.english && i.english.fields.length ? ` · <abbr title="Text taken from the English tab: ${esc(i.english.fields.length)} fields">EN ${esc(i.english.fields.length)}</abbr>` : ''}</span></div>
      <div class="side">${i.state === 'new' ? '<span class="wb-pill blue">New</span>' : '<span class="wb-pill green">Draft created</span>'}
        ${i.campaignId ? `<a class="wb-btn xs" href="#/website/edit/${esc(i.campaignId)}">Open draft</a>` : ''}
        <a class="wb-btn xs${i.state === 'new' ? ' primary' : ''}" href="#/website/edit/form-${esc(i.id)}">${i.state === 'new' ? 'Create draft campaign' : 'Create another draft'}</a>
        <button type="button" class="wb-btn xs ghost" data-mark="${i.state === 'new' ? 'claim' : 'release'}" data-id="${esc(i.id)}">${i.state === 'new' ? 'Mark as used' : 'Mark as new'}</button></div></div>`).join('');
    return `${res.source === 'sample' ? '<p class="wb-note warn" role="note"><b>Sample data.</b> These are made-up form responses.</p>' : ''}
      ${d.english && d.english.used ? `<p class="wb-note info" role="note"><b>English tab used</b> for ${esc(d.english.joined + (d.english.byPosition || 0))} of ${esc(d.english.total)} responses (${esc(d.english.joined)} matched on timestamp and brand, ${esc(d.english.byPosition || 0)} matched by position). English not matched: ${esc(d.english.unmatched)} on timestamp, ${esc(d.english.brandMismatch)} on brand${d.english.crossCheck ? ', ' + esc(d.english.crossCheck) + ' with links or numbers that disagree' : ''}, ${esc(d.english.ambiguous)} with a repeated timestamp; those keep the original wording.</p>` : ''}
      ${d.english && !d.english.used ? `<p class="wb-note warn" role="note"><b>English tab not used:</b> ${esc(d.english.reason)}. The original tab is used instead.</p>` : ''}
      ${d.missingColumns.length ? `<p class="wb-note warn" role="note"><b>Some columns were not found</b>, so they are left out: ${esc(d.missingColumns.join(', '))}.</p>` : ''}
      ${d.marksKept ? '' : '<p class="wb-note warn" role="note">No database is connected, so "used" marks are lost when the server restarts.</p>'}
      ${d.items.length ? `<div class="wb-queue wb-forms">${rows}</div>` : '<div class="wb-empty"><b>No form responses yet</b><br>They appear here after a brand sends the form.</div>'}`;
  }
  function renderBrandForms(view, mine, force) {
    view.innerHTML = `<div class="wb"><div class="wb-pagehead"><p>Responses to the brand application form, newest first. A draft is only created when you press Save draft in the editor, and publishing still needs approval.</p><span class="sp"></span><button type="button" class="wb-btn" data-wb="reload">Refresh</button></div><div data-wb="forms">${skeleton('Loading brand forms')}</div><div class="small" data-wb="msg" role="status" aria-live="polite"></div></div>`;
    const box = view.querySelector('[data-wb="forms"]'), msg = view.querySelector('[data-wb="msg"]');
    view.querySelector('[data-wb="reload"]').addEventListener('click', () => renderBrandForms(view, mine, true));
    return request('brand-forms', '', !!force).then((res) => {
      if (mine !== S.seq || !view.isConnected) return;
      if (!res.ok) {
        box.innerHTML = errorHtml('brand forms', Object.assign({}, res, { code: '' }));
        box.querySelector('[data-wb="retry"]').addEventListener('click', () => renderBrandForms(view, mine, true));
        return;
      }
      S.totals.brandforms = newForms(res.data.items); S.formsAsked = Date.now(); repaintPanel();
      box.innerHTML = formsHtml(res);
      box.querySelectorAll('[data-mark]').forEach((b) => b.addEventListener('click', async () => {
        b.disabled = true;
        const r = await post('brand-forms', { action: b.dataset.mark, id: b.dataset.id });
        if (r.ok) return renderBrandForms(view, mine);
        b.disabled = false; msg.textContent = 'Not changed: ' + r.error;
      }));
    });
  }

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
    if (item === 'creators') return renderCreators(view, mine, tab || 'directory');
    if (item === 'applications') {
      /* by campaign and one campaign's review are in applications.js; a status tab is the flat table */
      if (root.WebsiteApplications && (!tab || tab === 'summary' || /^c-/.test(tab))) {
        S.appBack = '#/website/applications' + (tab ? '/' + tab : '');
        return root.WebsiteApplications.render(view, mine, tab);
      }
      return renderApplications(view, mine, tab || 'all');
    }
    if (item === 'campaigns') return renderCampaigns(view, mine, tab || 'all');
    if (item === 'campaign') return renderControl(view, mine, tab);
    if (item === 'application') return renderApplication(view, mine, tab);
    if (item === 'creator') return renderCreator(view, mine, tab);
    if (item === 'brands') return renderBrands(view, mine, tab || 'pending');
    if (item === 'brand') return renderBrand(view, mine, tab);
    if (item === 'brandforms') return renderBrandForms(view, mine);
    if (item === 'notifications' && root.WebsiteNotifications) return root.WebsiteNotifications.render(view, tab);
    if ((item === 'approval' || item === 'review' || item === 'edit' || item === 'trash') && root.WebsiteEditor) return root.WebsiteEditor.render(view, item, tab);
    return notYetScreen(view);
  }

  /* the editor calls this after a change, so lists do not show an old copy */
  function bust() { S.cache = {}; S.tally = null; S.totals = {}; S.roster = null; S.brandAsked = 0; S.formsAsked = 0; }

  const api = { bust,  render, panel, title, tabs, allowed, _t: { formsHtml, ROUTE_OK, teamChanges, teamText, followersCell, chartPoints, monthChange, share, trendPoints, monthCard, activeCard, nationalityBody, radarBody, donutBody, halfBody, overviewHtml, fmtDate, fmtShort, monthName, esc, niceMax, buildQuery, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS, USERNAME_RE, timeLeft, spotsLeft, hiddenNote, instagramHandle, instagramLink, applicationHtml, creatorHtml, fmtWhen, decidedText, keepFor, REMOVABLE, COLUMNS, tableHtml, tsv, tsvCell, safeHttps, BRAND_COLUMNS, brandTableHtml, brandHtml, brandDecidedText, panel, ROSTER_PAGE, ROSTER_MAX_PAGES, loadRoster, dbIndex, rosterRecords, filterRecords, sortRecords, estimatedViews, signupMonths, nationalityGroups, rosterTable, donutHtml, placeParts, jobBuckets, activeFigures } };
  /* what applications.js shares with this file */
  const fmtWhenDay = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10) : ''; };
  api.kit = { S, followersCell, esc, num, fmtShort, fmtWhen, fmtWhenDay, koreaToday, get, post, bust, loadEdit, pill, testTag, skeleton, instagramHandle, instagramLink,
    contentTypeText, preferredText, usageText, TABS, CAMPAIGN_STATUS, APPLICATION_STATUS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebsiteSection = api;
})(typeof window !== 'undefined' ? window : globalThis);
