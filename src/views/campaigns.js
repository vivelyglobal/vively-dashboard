import { SERIES_HEX, barsH, fitHeight, lineChart, sparkSvg, splitBar } from '../charts/index.js';
import { CONTRACT_DOCS } from '../docs/contracts.js';
import { openMetricsImport } from '../import/metrics.js';
import { campaignsSharingNotionDb, joinSlot, notionLinkedCampaigns, openNotionMappingDrawer, splitSlot, syncAllNotionCampaigns, visitMismatchMark, visitMismatchesIn, visitSlotMoved, visitSlotOf } from '../import/notion.js';
import { DAY, TODAY, addDays, dLabel, iso } from '../lib/dates.js';
import { engagementsOf, erPct, kmb, money2, num, pct, won, wonK } from '../lib/format.js';
import { downloadXlsx } from '../lib/xlsx.js';
import { brandSheetStoreName, buildBrandSheet, loadBrandSheetOptions, saveBrandSheetOptions } from '../model/brandSheet.js';
import { recomputeCreatorStats } from '../model/creators.js';
import { DB, byCampaign, byCreator, detachContent, notify, persist, serverSave, setContentUrl, stripPayout, toastAfterSave } from '../model/db.js';
import { duplicateIdBanner, wireDuplicateIdBanner } from '../model/duplicates.js';
import { SETTINGS, isBlocked, selectable } from '../model/settings.js';
import { campaignStats, dailySeries, liveOf, partsOf, viralScore } from '../model/stats.js';
import { suggestScore } from '../model/suggest.js';
import { CAMPAIGN_STATUS, CATEGORIES, COUNTRIES, STAGES, STAGE_IDX, newId, stageOf, viewCurve } from '../model/vocab.js';
import { GCAL_PREFS } from '../sync/gcal.js';
import { syncStageToNotion } from '../sync/notionWriteback.js';
import { $, $$, esc } from '../ui/dom.js';
import { FLAGS, avatarHtml, copyText, daysAgo, downloadFile, emptyState, flagMark, flagPill, flagRowClass, flaggedOnRoster, stagePill, statCard, statusPill, tierPill, toCsv, whoHtml } from '../ui/html.js';
import { closeDrawer, openDrawer, toast } from '../ui/overlay.js';
import { nacCall } from './autocreatePanel.js';
import { BOOKING, bookingTab, inviteParticipantToBook, loadBooking, openStaffMove } from './booking.js';
import { campaignCalendarTab, renderCampaignCalendar, upcomingVisitsStrip } from './calendarView.js';
import { openImportWizard } from './excelImport.js';
import { briefTab, messagesTab } from './messages.js';
import { openNotionDiagnostic, openNotionSync } from './notionDiag.js';
import { openNotionImportWizard } from './notionImport.js';
import { state } from './overview.js';
import { CLK, clkDetail, clkLinkFor, clkStatusPill } from './partners.js';
import { plannerTab } from './planner.js';
import { reportTab } from './report.js';

/* ============================================================
   VIEW — CAMPAIGNS
   layer 2 = the campaign list · layer 3 = tabs on one campaign
   ============================================================ */
export const CAMPAIGN_TABS = [
  ['overview', 'Overview'], ['planner', 'Planner'], ['roster', 'Roster & pipeline'], ['booking', 'Booking'], ['calendar', 'Visit calendar'], ['content', 'Content review'],
  ['performance', 'Performance'], ['creators', 'Creator results'], ['messages', 'Messages'],
  ['brief', 'Brief'], ['report', 'Report']
];
/* The tab bar shows six groups; a group with more than one page gets a
   small switch above the page. The URL still names the page itself, so
   #/campaigns/x/booking and every bookmark like it lands where it did. */
export const CAMPAIGN_GROUPS = [
  ['overview', 'Overview', ['overview']],
  ['planner', 'Planner', ['planner']],
  ['roster', 'Creators', ['roster']],
  ['booking', 'Schedule', ['booking', 'calendar']],
  ['content', 'Content', ['content', 'performance', 'creators']],
  ['messages', 'Messages', ['messages']],
  ['brief', 'Brand', ['brief', 'report']]
];
export function campaignGroupOf(tab) {
  return CAMPAIGN_GROUPS.find((g) => g[2].includes(tab)) || CAMPAIGN_GROUPS[0];
}
export function campaignSubNav(cp, tab) {
  const g = campaignGroupOf(tab);
  if (g[2].length < 2) return '';
  const label = (id) => (CAMPAIGN_TABS.find((t) => t[0] === id) || [id, id])[1];
  return `<div class="subnav no-print">${g[2].map((id) => `<a href="#/campaigns/${esc(cp.id)}/${id}"
    class="${id === tab ? 'active' : ''}">${esc(label(id))}</a>`).join('')}</div>`;
}

export function renderCampaignSection(view, item, tab) {
  if (!item || item === 'all') return renderCampaignGrid(view, tab || 'active');
  return renderCampaign(view, item, tab || 'overview');
}

/* ------------------------------ all campaigns ------------------------------ */
export function renderCampaignGrid(view, tab) {
  if (tab === 'calendar') return renderCampaignCalendar(view);
  const list = DB.campaigns.filter((c) =>
    tab === 'all' ? true : tab === 'wrapped' ? c.status === 'wrapped' : c.status !== 'wrapped');

  if (!DB.campaigns.length) {
    view.innerHTML = emptyState('No campaigns yet',
      'Upload a delivery or 방문 sheet to build a campaign from your existing creator list, or set one up by hand and add creators from the database.',
      { icon: '▤' });
    return;
  }

  view.innerHTML = `
    ${duplicateIdBanner()}
    <div class="card-head" style="margin-bottom:14px;">
      <span style="font-size:13px;color:var(--text-3)">${list.length} campaigns</span>
      <div class="sp"></div>
      <button class="btn sm" id="cpExport">Export list (CSV)</button>
      <button class="btn sm" id="cpImport">Import from Excel</button>
      <button class="btn sm" id="cpImportNotion">Import from Notion</button>
      ${notionLinkedCampaigns().length ? `<button class="btn sm" id="cpSyncAll" title="Pull new submissions for every campaign linked to a Notion form">Sync all from Notion (${notionLinkedCampaigns().length})</button>` : ''}
      <button class="btn primary sm" id="cpNew">New campaign</button>
    </div>
    <div class="grid g3" id="cpGrid"></div>`;

  $('#cpGrid').innerHTML = list.map((cp) => {
    const s = campaignStats(cp);
    const spark = s.views ? sparkSvg(dailySeries([cp], 21).views, SERIES_HEX[0]) : '';
    return `<div class="card card-linked">
      <div class="card-head" style="align-items:flex-start">
        <div style="min-width:0">
          <div style="font-size:15px;font-weight:500;"><a class="card-link" href="#/campaigns/${esc(cp.id)}/overview">${esc(cp.brand)}<span class="sr-only"> — ${esc(cp.name)}</span></a></div>
          <div style="font-size:12px;color:var(--text-3);margin-top:2px;">${esc(cp.kind)} · ${esc(cp.market)}</div>
        </div>
        <div class="sp"></div>${statusPill(cp.status)}
      </div>
      <div style="font-size:11.5px;color:var(--text-3);margin:10px 0 12px;">${dLabel(cp.start)} – ${dLabel(cp.end)} · owner ${esc(cp.owner)}${
        cp.notionDatabaseId ? ` · <span title="${cp.notionSyncedAt ? 'Last Notion sync ' + new Date(cp.notionSyncedAt).toLocaleString() : 'Linked to Notion but never synced'}">Notion ${cp.notionSyncedAt ? dLabel(cp.notionSyncedAt.slice(0, 10)) : 'not synced'}</span>` : ''}</div>
      <div class="bar"><i style="width:${(s.progress * 100).toFixed(0)}%"></i></div>
      <div class="tnum" style="display:flex;gap:14px;font-size:11.5px;color:var(--text-3);margin-top:6px;">
        <span>${s.confirmed}/${cp.targetCreators} confirmed</span><span>${s.delivered} live</span>
      </div>
      ${spark ? `<div style="margin-top:12px">${spark}</div>` : '<div style="height:34px;margin-top:12px"></div>'}
      <div class="tnum" style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);">
        <div><div style="font-size:10.5px;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em">Views</div><div style="font-size:16px;">${kmb(s.views)}</div></div>
        <div><div style="font-size:10.5px;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em">ER</div><div style="font-size:16px;">${s.views ? pct(s.er) : '—'}</div></div>
        <div><div style="font-size:10.5px;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em">CPM</div><div style="font-size:16px;">${s.reach ? money2(s.cpm) : '—'}</div></div>
      </div>
    </div>`;
  }).join('') || `<div class="empty">No campaigns in this view.</div>`;

  wireDuplicateIdBanner();
  $('#cpNew').addEventListener('click', () => openNewCampaign());
  $('#cpImport').addEventListener('click', () => openImportWizard());
  $('#cpImportNotion').addEventListener('click', () => openNotionImportWizard());
  const syncAll = $('#cpSyncAll');
  if (syncAll) syncAll.addEventListener('click', () => {
    syncAll.disabled = true; syncAll.textContent = 'Syncing…';
    syncAllNotionCampaigns().finally(() => notify());
  });
  $('#cpExport').addEventListener('click', () => {
    const rows = list.map((cp) => {
      const s = campaignStats(cp);
      return [cp.id, cp.brand, cp.name, cp.kind, cp.status, cp.market, cp.start, cp.end, cp.targetCreators,
              s.confirmed, s.delivered, s.views, s.eng, (s.er * 100).toFixed(2) + '%', Math.round(s.spend), Math.round(s.cpm), s.cpv.toFixed(2)];
    });
    downloadFile(toCsv(['id','brand','campaign','type','status','market','start','end','target','confirmed','delivered','views','engagements','er','spend_krw','cpm','cpv'], rows),
      'vively-campaigns.csv', 'text/csv;charset=utf-8');
  });
}

export function openNewCampaign() {
  openDrawer('New campaign', `
    <div class="field"><label>Brand</label><input type="text" id="ncBrand" placeholder="e.g. TONYMOLY"/></div>
    <div class="field"><label>Campaign name</label><input type="text" id="ncName" placeholder="e.g. Autumn Seeding"/></div>
    <div class="grid g2">
      <div class="field"><label>Type</label><select id="ncKind">${['Seeding','Store visit','Paid collab','Product launch','Market validation'].map((k) => `<option>${k}</option>`).join('')}</select></div>
      <div class="field"><label>Category</label><select id="ncCat">${CATEGORIES.map((k) => `<option>${k}</option>`).join('')}</select></div>
      <div class="field"><label>Market</label><select id="ncMarket">${COUNTRIES.map((k) => `<option>${k}</option>`).join('')}</select></div>
      <div class="field"><label>Target creators</label><input type="number" id="ncTarget" value="30"/></div>
      <div class="field"><label>Start</label><input type="date" id="ncStart" value="${iso(TODAY)}"/></div>
      <div class="field"><label>End</label><input type="date" id="ncEnd" value="${iso(addDays(TODAY, 35))}"/></div>
      <div class="field"><label>Min followers</label><input type="number" id="ncMin" value="10000"/></div>
      <div class="field"><label>Product cost / creator (₩)</label><input type="number" id="ncCost" value="45000"/></div>
    </div>
    <div class="field"><label>Deliverables</label><input type="text" id="ncDeliv" value="1 Reel + 2 Stories"/></div>
    <div class="field"><label>Campaign note — this is what the message generator writes from</label>
      <textarea id="ncNote" style="min-height:180px" placeholder="Product, what the creator gets, what we need back, posting window, tags, do's and don'ts…"></textarea></div>
    <button class="btn primary" id="ncSave">Create campaign</button>
  `);
  $('#ncSave').addEventListener('click', () => {
    const id = newId('cp');
    const cp = {
      id,
      brand: $('#ncBrand').value.trim() || 'Untitled brand',
      name: $('#ncName').value.trim() || 'Untitled campaign',
      kind: $('#ncKind').value, category: $('#ncCat').value, market: $('#ncMarket').value,
      status: 'planning', start: $('#ncStart').value, end: $('#ncEnd').value,
      targetCreators: +$('#ncTarget').value || 30,
      minFollowers: +$('#ncMin').value || 0,
      platforms: ['Instagram'], deliverables: $('#ncDeliv').value,
      budget: (+$('#ncCost').value || 0) * (+$('#ncTarget').value || 30),
      productCostPer: +$('#ncCost').value || 0, adSpend: 0,
      hashtags: ['#vively'], owner: 'Kunzang', note: $('#ncNote').value, createdAt: iso(TODAY)
    };
    DB.campaigns.push(cp); byCampaign[id] = cp;
    /* Write the browser's own copy immediately. Creating a campaign used
       to go straight to the server and nowhere else, so if that save was
       dropped the campaign existed only in this tab's memory and a
       refresh lost it with nothing to recover from. */
    persist(true);
    closeDrawer(); location.hash = '#/campaigns/' + id + '/brief';
    serverSave({ force: true, silent: true }).then((r) =>
      toastAfterSave('Campaign created', r));
  });
}

/* ------------------------------ one campaign ------------------------------ */
export function renderCampaign(view, id, tab) {
  const cp = byCampaign[id];
  if (!cp) { view.innerHTML = `<div class="empty">Campaign not found.</div>`; return; }
  const s = campaignStats(cp);

  view.innerHTML = `
    <div class="card-head" style="margin-bottom:14px;">
      <div style="font-size:12.5px;color:var(--text-3);">
        ${esc(cp.name)} · ${dLabel(cp.start)}–${dLabel(cp.end)} · ${esc(cp.market)} · ${esc(cp.deliverables)} · owner ${esc(cp.owner)}
      </div>
      <div class="sp"></div>
      ${s.viralCount ? `<span class="pill green">${s.viralCount} viral</span>` : ''}
      <select id="cpStatus" style="width:145px" aria-label="Campaign stage">${Object.entries(CAMPAIGN_STATUS).map(([k, v]) => `<option value="${k}" ${cp.status === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
      <button class="btn sm no-print" id="cpEdit">Edit</button>
      <button class="icon-btn no-print" id="cpDelete" title="Delete this campaign" aria-label="Delete this campaign">&#128465;</button>
    </div>

    ${campaignSubNav(cp, tab)}
    ${!['roster', 'performance', 'creators'].includes(tab) ? '' : `<div class="grid g6" style="margin-bottom:16px;">
      ${statCard('Confirmed', `${s.confirmed}<span style="font-size:15px;color:var(--text-3)"> / ${cp.targetCreators}</span>`, { foot: `${num(s.contacted)} contacted` })}
      ${statCard('Delivered', s.delivered, { foot: `${pct(s.deliveryRate, 0)} of confirmed` })}
      ${statCard('Views', kmb(s.views), { foot: `${pct(s.paidViews / (s.views || 1), 0)} paid` })}
      ${statCard('Engagement rate', s.views ? pct(s.er) : '—', { foot: `${kmb(s.eng)} total` })}
      ${statCard('Spend', wonK(s.spend), { foot: `${wonK(cp.budget)} budget` })}
      ${statCard('CPM', s.reach ? money2(s.cpm) : '—', { hint: 'Spend ÷ reach × 1,000', foot: s.views ? `CPV ${money2(s.cpv)}` : '' })}
    </div>`}

    <div id="cpTab"></div>`;

  $('#cpStatus').addEventListener('change', (e) => { cp.status = e.target.value; toast('Status updated'); notify(); });
  $('#cpEdit').addEventListener('click', () => openEditCampaign(cp));
  $('#cpDelete').addEventListener('click', () => confirmDeleteCampaign(cp));

  const mount = $('#cpTab');
  ({ overview: overviewTab, planner: plannerTab, roster: rosterTab, booking: bookingTab, calendar: campaignCalendarTab, content: contentTab,
     performance: campaignPerformanceTab, creators: campaignCreatorsTab, messages: messagesTab,
     brief: briefTab, report: reportTab }[tab] || plannerTab)(mount, cp);
}

/* ------------------------------ campaign hub (Overview tab) ------------------------------
   One page that says where this campaign stands and where its documents are.
   Links only: nothing here creates, copies or reads a Drive or Notion file,
   and no new Google or Notion permission is involved. The two link fields
   (sheetUrl, guidelineUrl) are staff-only: they are never part of the
   partner payload or the brand view, and the Report hand-off file leaves
   them out (see handoffCampaign). The Notion strip reads the two existing
   staff-only status endpoints once and shows counts and plain reasons,
   never a name, handle or e-mail. */

/* what each link field may point at. https only, no user:password@, no port. */
export const HUB_LINKS = {
  sheet: {
    field: 'sheetUrl', label: 'Brand sheet link', hosts: ['docs.google.com', 'drive.google.com'], suffixes: [],
    error: 'That link is not allowed here. Paste a Google Drive or Docs link: it must start with https:// and be on docs.google.com or drive.google.com.'
  },
  guideline: {
    field: 'guidelineUrl', label: 'Notion guideline link', hosts: ['notion.so', 'www.notion.so', 'notion.site', 'app.notion.com'], suffixes: ['.notion.site'],
    error: 'That link is not allowed here. Paste a Notion link: it must start with https:// and be on notion.so, notion.site or app.notion.com.'
  }
};
export const HUB_LINK_MAX = 600;

/* -> { ok, value, error }. An empty box is fine and means "clear it". */
export function hubCheckLink(raw, kind) {
  const cfg = HUB_LINKS[kind];
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { ok: true, value: '', error: '' };
  const bad = { ok: false, value: '', error: cfg.error };
  if (text.length > HUB_LINK_MAX || /[\s\u0000-\u001f\u007f]/.test(text)) return bad;
  let u;
  try { u = new URL(text); } catch (e) { return bad; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return bad;
  const host = u.hostname.toLowerCase();
  if (!(cfg.hosts.includes(host) || cfg.suffixes.some((x) => host.endsWith(x) && host.length > x.length))) return bad;
  return { ok: true, value: u.href, error: '' };
}

/* the value to put on screen: re-checked every time, because a value can also
   arrive from a Sheet pull or a hand-edited workspace. Anything that fails is
   treated as empty and never becomes an href. */
export function hubSafeLink(cp, kind) {
  const r = hubCheckLink(cp && cp[HUB_LINKS[kind].field], kind);
  return r.ok ? r.value : '';
}

/* the page behind campaign.notionPageId, or '' when the id is not a Notion id */
export function hubNotionPageUrl(cp) {
  const id = String((cp && cp.notionPageId) || '').replace(/-/g, '');
  return /^[0-9a-f]{32}$/i.test(id) ? 'https://www.notion.so/' + id.toLowerCase() : '';
}

/* how this campaign got its Notion link. Auto-create stamps source: 'notion-auto'
   on campaigns it makes and notionAutoLinked on ones it matched; a form linked
   by hand carries neither. */
export function hubNotionOrigin(cp) {
  if (cp.source === 'notion-auto') return { key: 'auto', text: 'Created automatically from a Notion page' };
  if (cp.notionAutoLinked) return { key: 'auto-linked', text: 'Linked automatically to a Notion page' };
  if (cp.notionDatabaseId) return { key: 'manual', text: 'Linked or imported by hand from a Notion form' };
  if (cp.notionPageId) return { key: 'page', text: 'Linked to a Notion page (how it was linked is not recorded)' };
  return { key: 'none', text: 'Not linked to Notion' };
}

export const HUB_HELD_WHY = { 'no-handle': 'no Instagram link yet', 'unknown-status': 'status not recognised' };
export const hubHeldWhy = (code) => HUB_HELD_WHY[String(code || '')] || 'waiting for the next check';
export const HUB_SKIP_WHY = {
  'shared-source': 'another campaign uses the same Notion form',
  'wrapped': 'the campaign is wrapped',
  'no-mapping': 'the form fields are not matched to the roster yet'
};

export const HUB_NOTION_TTL_MS = 30000;
export const HUB = { at: 0, data: null, promise: null, gen: 0 };

/* both answers are staff-only and global; the campaign is picked out in the
   browser. One fetch is shared for 30 seconds, so reopening tabs does not
   ask again. */
export function hubCachedNotion(nowMs) {
  return HUB.data && (nowMs == null ? Date.now() : nowMs) - HUB.at < HUB_NOTION_TTL_MS ? HUB.data : null;
}
export function hubLoadNotion(force) {
  const hit = force ? null : hubCachedNotion();
  if (hit) return Promise.resolve(hit);
  if (HUB.promise) return HUB.promise;
  const gen = HUB.gen;       /* a sign-in or sign-out in the meantime (resetStaffCaches) drops this answer */
  const job = Promise.all([nacCall('/api/notion-applicants/status', 'GET'), nacCall('/api/notion/autocreate/status', 'GET')])
    .then(([applicants, autocreate]) => {
      const data = { applicants, autocreate };
      if (gen === HUB.gen) { HUB.data = data; HUB.at = Date.now(); }
      return data;
    })
    .finally(() => { if (gen === HUB.gen) HUB.promise = null; });
  HUB.promise = job;
  return job;
}

export const hubNum = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
export const hubValidTime = (v) => (typeof v === 'string' && v && !isNaN(new Date(v)) ? v : '');

/* Pure: what the Notion strip should say. `data` is null while loading, else
   { applicants: {status, body}, autocreate: {status, body} } as nacCall returns them. */
export function hubNotionModel(cp, data) {
  const origin = hubNotionOrigin(cp);
  const m = { origin, pageUrl: hubNotionPageUrl(cp), state: 'ok', message: '', counts: null, held: [], last: null, dryRun: false,
    autocreate: '', intervalMin: 0, next: '' };
  const manual = hubValidTime(cp.notionSyncedAt);
  const setLast = (autoAt) => {
    const a = hubValidTime(autoAt);
    if (a && (!manual || new Date(a) > new Date(manual))) m.last = { at: a, kind: 'automatic check' };
    else if (manual) m.last = { at: manual, kind: 'manual sync' };
  };
  if (!cp.notionDatabaseId && !cp.notionPageId) {
    m.state = 'unlinked'; m.message = 'Not linked to Notion yet.';
    m.next = 'Use Import from Notion on the Campaigns list to link a form, or wait for auto-create to link a page.';
    return m;
  }
  setLast('');
  if (!data) { m.state = 'loading'; m.message = 'Checking Notion sync...'; return m; }

  const a = data.applicants || { status: 0, body: {} };
  const problem = (res) => {
    if (res.status === 401) return ['signin', 'You need to be signed in as staff to see Notion sync.'];
    if (res.status === 403) return ['forbidden', 'This account is not allowed to see Notion sync. Staff only.'];
    if (res.status === 0) return ['unreachable', 'Could not reach the server, so Notion sync could not be checked.'];
    if (res.status !== 200 || !res.body || res.body.ok !== true) return ['unavailable', 'Notion sync status is not available right now.'];
    return null;
  };
  const p = problem(a);
  if (p) {
    m.state = p[0]; m.message = p[1];
    m.next = p[0] === 'signin' ? 'Sign in, then open this page again.' : 'You can still use Sync from Notion on the Creators tab.';
    return m;
  }
  const b = a.body;
  if (!b.enabled) {
    m.state = 'off'; m.message = 'Notion sync is switched off.';
    m.next = 'New applicants are not pulled automatically. Use Sync from Notion on the Creators tab to pull them by hand.';
    return m;
  }
  m.intervalMin = hubNum(b.intervalMin);
  m.dryRun = !!b.dryRun;
  const last = b.last && typeof b.last === 'object' ? b.last : null;
  const entry = last && Array.isArray(last.campaigns) ? last.campaigns.find((c) => c && c.campaignId === cp.id) : null;
  const pilot = b.pilot && typeof b.pilot === 'object' ? b.pilot : {};
  const heldAll = b.state && Array.isArray(b.state.held) ? b.state.held : null;
  const heldHere = heldAll ? heldAll.filter((h) => h && h.campaignId === cp.id) : [];
  const dashed = String(cp.notionPageId || '').replace(/-/g, '').toLowerCase();
  const ids = Array.isArray(pilot.ids) ? pilot.ids.map((x) => String(x).replace(/-/g, '').toLowerCase()) : [];
  const outOfPilot = !entry && (pilot.mode === 'none' || pilot.mode === 'unset' ||
    (pilot.mode === 'list' && !pilot.idsTruncated && !ids.includes(String(cp.id).toLowerCase()) && !(dashed && ids.includes(dashed))));

  if (entry) setLast(last.at);
  if (!entry && heldHere.length) m.held = hubHeldSummary(heldHere);

  if (!last && !heldHere.length) {
    m.state = 'norun'; m.message = 'Notion sync is on, but no check has run yet.';
  } else if (outOfPilot) {
    m.state = 'nopilot'; m.message = 'This campaign is not part of the Notion sync pilot yet.';
    m.next = 'Until it is added to the pilot list, use Sync from Notion on the Creators tab.';
  } else if (!entry) {
    m.state = 'notread'; m.message = 'This campaign was not read in the latest check.';
  } else if (entry.status === 'skipped') {
    m.state = 'skipped'; m.message = 'Skipped in the latest check: ' + (HUB_SKIP_WHY[entry.why] || 'it was not ready to be read') + '.';
  } else if (entry.status === 'error') {
    m.state = 'error'; m.message = 'The latest check hit a problem with this campaign. Nothing was changed.';
  } else {
    const c = entry.counts && typeof entry.counts === 'object' ? entry.counts : {};
    m.counts = { added: hubNum(c.created), waiting: heldAll ? heldHere.length : hubNum(c.held), needsLook: hubNum(c.ambiguous), differs: hubNum(c.differs) };
    if (heldHere.length) m.held = hubHeldSummary(heldHere);
    m.message = entry.status === 'dry-run' || m.dryRun ? 'Preview only: the latest check did not change anything.' : 'Notion sync is on for this campaign.';
  }
  if (m.state === 'ok' || m.state === 'skipped' || m.state === 'notread' || m.state === 'error') {
    const waiting = m.counts ? m.counts.waiting : m.held.reduce((n, h) => n + h.n, 0);
    if (m.dryRun) m.next = 'Sync is in preview mode, so nothing is added to the roster automatically yet.';
    else if (waiting) m.next = waiting + ' waiting row' + (waiting === 1 ? '' : 's') + ' join the roster once the Instagram link or status is fixed in Notion'
      + (m.intervalMin ? '; the dashboard looks again about every ' + m.intervalMin + ' minutes.' : '.');
    else m.next = m.intervalMin ? 'The dashboard looks at Notion about every ' + m.intervalMin + ' minutes and adds new applicants to the roster.'
      : 'The dashboard looks at Notion regularly and adds new applicants to the roster.';
  }
  /* auto-create is global; say so only for a campaign that came through it */
  if (cp.source === 'notion-auto' || cp.notionAutoLinked) {
    const n = data.autocreate || { status: 0, body: {} };
    if (n.status === 200 && n.body && n.body.ok) m.autocreate = !n.body.enabled ? 'Auto-create is switched off.' : n.body.dryRun ? 'Auto-create is in preview mode.' : 'Auto-create is on.';
    else m.autocreate = 'Auto-create status is not available.';
  }
  return m;
}

export function hubHeldSummary(rows) {
  const by = {};
  rows.forEach((h) => { const t = hubHeldWhy(h.why); by[t] = (by[t] || 0) + 1; });
  return Object.entries(by).map(([why, n]) => ({ why, n })).sort((x, y) => y.n - x.n || x.why.localeCompare(y.why));
}

export function hubTime(value) {
  const d = new Date(value);
  return isNaN(d) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function hubNotionBodyHtml(m) {
  const parts = [];
  parts.push(`<div class="hub-row"><span class="pill ${m.origin.key === 'none' ? 'grey' : 'blue'}">${esc(m.origin.text)}</span>${
    m.pageUrl ? `<a class="btn sm" id="hubOpenNotion" href="${esc(m.pageUrl)}" target="_blank" rel="noopener noreferrer">Open in Notion (new tab)</a>` : ''}</div>`);
  parts.push(`<p class="hub-msg">${esc(m.message)}</p>`);
  if (m.counts) {
    const c = m.counts;
    parts.push(`<div class="hub-counts tnum"><span><strong>${c.added}</strong> added last check</span><span><strong>${c.waiting}</strong> waiting</span>` +
      `<span><strong>${c.needsLook}</strong> need a look</span><span><strong>${c.differs}</strong> different in Notion</span></div>`);
  }
  if (m.held.length) {
    parts.push(`<ul class="hub-held">${m.held.map((h) => `<li><span class="tnum">${h.n}</span> waiting: ${esc(h.why)}</li>`).join('')}</ul>`);
  }
  if (m.last) parts.push(`<p class="hub-sub">Last ${esc(m.last.kind)}: ${esc(hubTime(m.last.at))}</p>`);
  else if (m.state !== 'unlinked') parts.push(`<p class="hub-sub">Last sync: not yet</p>`);
  if (m.autocreate) parts.push(`<p class="hub-sub">${esc(m.autocreate)}</p>`);
  if (m.next) parts.push(`<p class="hub-next"><strong>What happens next.</strong> ${esc(m.next)}</p>`);
  return parts.join('');
}

/* one link field in the Documents area: paste, save, open, clear */
export function hubLinkCardHtml(cp, kind, idBase, title, emptyText) {
  const cfg = HUB_LINKS[kind];
  const href = hubSafeLink(cp, kind);
  return `<div class="card tight hub-doc" id="${idBase}Card">
    <h4>${esc(title)}</h4>
    ${href ? `<p class="hub-sub">Saved. Opens in a new tab.</p>` : `<p class="hub-sub">${esc(emptyText)}</p>`}
    <label for="${idBase}Url" class="hub-lbl">${esc(cfg.label)}</label>
    <input type="url" id="${idBase}Url" value="${esc(href)}" placeholder="https://" autocomplete="off" maxlength="${HUB_LINK_MAX}" aria-describedby="${idBase}Err"/>
    <div class="hub-err" id="${idBase}Err" role="alert"></div>
    <div class="hub-row">
      <button class="btn sm primary" id="${idBase}Save">Save</button>
      ${href ? `<a class="btn sm" id="${idBase}Open" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open</a>
      <button class="btn sm" id="${idBase}Clear">Clear</button>` : ''}
    </div>
  </div>`;
}

export function hubBrandLinkHtml(cp) {
  let body;
  if (CLK.loaded) {
    const l = clkLinkFor(cp.id), pill = clkStatusPill(l);
    body = `<p><span class="pill ${esc(pill.tone)}">${esc(pill.label)}</span></p><p class="hub-sub">${esc(clkDetail(l, cp.id))}</p>`;
  } else body = `<p class="hub-sub">Status is loaded when you open the Partners page in Setup.</p>`;
  return `<div class="card tight hub-doc"><h4>Brand view link</h4>${body}
    <p class="hub-sub">The private link itself is shown once, when it is created, and is not shown here.</p>
    <a class="btn sm" id="hubBrandLinks" href="#/settings/partners">Open Setup &gt; Partners</a></div>`;
}

export function hubDocsHtml(cp) {
  const s = campaignStats(cp);
  const page = hubNotionPageUrl(cp);
  return `<div class="hub-grid">
    ${hubLinkCardHtml(cp, 'sheet', 'hubSheet', 'Brand sheet (Google Drive)', 'No Drive sheet yet. Paste the link so the whole team opens the same file.')}
    ${hubLinkCardHtml(cp, 'guideline', 'hubGuide', 'Campaign guideline (Notion)', 'No guideline yet. Paste the link to this campaign\'s Notion guideline page.')}
    <div class="card tight hub-doc"><h4>Notion campaign page</h4>
      ${page ? `<p class="hub-sub">The page this campaign is linked to.</p><a class="btn sm" id="hubPageLink" href="${esc(page)}" target="_blank" rel="noopener noreferrer">Open in Notion (new tab)</a>`
        : `<p class="hub-sub">No Notion page linked yet. Auto-create adds it when it makes or matches this campaign.</p>`}</div>
    <div class="card tight hub-doc"><h4>Brand sheet (.xlsx)</h4>
      <p class="hub-sub">The creator list in the brand template layout: <span class="tnum">${s.confirmed}</span> confirmed so far. Brand-safe by default.</p>
      <button class="btn sm" id="hubBrandSheet">Make brand sheet (.xlsx)</button></div>
    <div class="card tight hub-doc"><h4>Contract documents</h4>
      <p class="hub-sub">Written in the browser from the Contracts page. The dashboard does not yet keep a list of which ones were made for this campaign.</p>
      <div class="hub-row">${Object.values(CONTRACT_DOCS).map((d) => `<a class="btn sm" href="#/contracts/${esc(d.id)}">${esc(d.label)}</a>`).join('')}</div></div>
    ${hubBrandLinkHtml(cp)}
  </div>`;
}

export function overviewTab(mount, cp) {
  const s = campaignStats(cp);
  const cached = hubCachedNotion();
  const linked = !!(cp.notionDatabaseId || cp.notionPageId);
  mount.innerHTML = `
    <section class="card hub-summary" aria-labelledby="hubTitle">
      <div class="hub-row">
        <div>
          <div class="hub-brand" id="hubTitle">${esc(cp.brand)}</div>
          <div class="hub-sub">${esc(cp.name)}</div>
        </div>
        <div class="sp"></div>
        ${statusPill(cp.status)}
      </div>
      <p class="hub-sub tnum">${dLabel(cp.start)} &ndash; ${dLabel(cp.end)} &middot; ${esc(cp.market)} &middot; ${esc(cp.deliverables)} &middot; owner ${esc(cp.owner)}</p>
      <div class="hub-counts tnum"><span><strong>${s.confirmed}</strong> / ${hubNum(cp.targetCreators)} confirmed</span><span><strong>${s.delivered}</strong> posts live</span>
        <a href="#/campaigns/${esc(cp.id)}/roster">Open the creators</a></div>
    </section>
    <section class="card hub-notion" aria-labelledby="hubNotionTitle">
      <div class="card-head"><h3 id="hubNotionTitle">Notion</h3><div class="sp"></div>
        ${linked ? '<button class="btn xs" id="hubNotionRefresh">Check again</button>' : ''}</div>
      <div id="hubNotionBody" role="status" aria-live="polite" data-cid="${esc(cp.id)}">${hubNotionBodyHtml(hubNotionModel(cp, linked ? cached : null))}</div>
    </section>
    <section aria-labelledby="hubDocsTitle">
      <h3 class="hub-h" id="hubDocsTitle">Documents</h3>
      ${hubDocsHtml(cp)}
    </section>`;

  const paint = (data) => {
    const el = $('#hubNotionBody');
    if (el && el.dataset.cid === cp.id) el.innerHTML = hubNotionBodyHtml(hubNotionModel(cp, data));
  };
  if (linked) {
    if (!cached) hubLoadNotion().then(paint);
    $('#hubNotionRefresh').addEventListener('click', () => { paint(null); hubLoadNotion(true).then(paint); });
  }
  [['sheet', 'hubSheet'], ['guideline', 'hubGuide']].forEach(([kind, id]) => {
    $('#' + id + 'Save').addEventListener('click', () => {
      const r = hubCheckLink($('#' + id + 'Url').value, kind);
      if (!r.ok) { $('#' + id + 'Err').textContent = r.error; $('#' + id + 'Url').focus(); return; }
      if (r.value) cp[HUB_LINKS[kind].field] = r.value; else delete cp[HUB_LINKS[kind].field];
      toast(r.value ? 'Link saved' : 'Link cleared'); notify();
    });
    const clr = $('#' + id + 'Clear');
    if (clr) clr.addEventListener('click', () => { delete cp[HUB_LINKS[kind].field]; toast('Link cleared'); notify(); });
  });
  $('#hubBrandSheet').addEventListener('click', () => openBrandSheetExport(cp));
}

/* ------------------------------ edit & delete ------------------------------ */
export function campaignFormHtml(cp) {
  return `
    <div class="grid g2" style="gap:10px">
      <div class="field"><label>Partner (who the work is for)</label>
        <input type="text" id="ecPartner" list="partnerList" placeholder="e.g. SPLABAB — leave empty for your own work" value="${esc(cp.partner || '')}"/>
        <datalist id="partnerList">${[...new Set(DB.campaigns.map((c) => c.partner).filter(Boolean))].map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>
      <div class="field"><label>Brand / client</label><input type="text" id="ecBrand" value="${esc(cp.brand)}"/></div>
      <div class="field"><label>Project name</label><input type="text" id="ecName" value="${esc(cp.name)}"/></div>
      <div class="field"><label>Type</label><select id="ecKind">${
        ['Seeding','Store visit','Paid collab','Product launch','Market validation']
          .map((k) => `<option ${cp.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
      <div class="field"><label>Category</label><select id="ecCat">${
        CATEGORIES.map((k) => `<option ${cp.category === k ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
      <div class="field"><label>Market</label><select id="ecMarket">${
        [...new Set([cp.market, ...COUNTRIES])].filter(Boolean).map((k) => `<option ${cp.market === k ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
      <div class="field"><label>Status</label><select id="ecStatus">${
        Object.entries(CAMPAIGN_STATUS).map(([k, v]) => `<option value="${k}" ${cp.status === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></div>
      <div class="field"><label>Start</label><input type="date" id="ecStart" value="${esc(cp.start)}"/></div>
      <div class="field"><label>End</label><input type="date" id="ecEnd" value="${esc(cp.end)}"/></div>
      <div class="field"><label>Target creators</label><input type="number" id="ecTarget" value="${cp.targetCreators}"/></div>
      <div class="field"><label>Min followers</label><input type="number" id="ecMin" value="${cp.minFollowers || 0}"/></div>
      <div class="field"><label>Product / visit cost each (₩)</label><input type="number" id="ecCost" value="${cp.productCostPer || 0}"/></div>
      <div class="field"><label>Ad spend (₩)</label><input type="number" id="ecAd" value="${cp.adSpend || 0}"/></div>
      <div class="field"><label>Budget (₩)</label><input type="number" id="ecBudget" value="${cp.budget || 0}"/></div>
      <div class="field"><label>Owner</label><input type="text" id="ecOwner" value="${esc(cp.owner || '')}"/></div>
      <div class="field"><label>Store name (shown in the Visiting Date)</label>
        <input type="text" id="ecStoreName" maxlength="60" placeholder="${esc(cp.name || '')}" value="${esc(cp.storeName || '')}"/>
        <div style="font-size:11px;color:var(--text-3);margin-top:3px">Leave empty to use the project name. Written as "Store name: Oct 17 17.30"; the word "store" is not added for you.</div></div>
      <div class="field"><label>Venue address</label><input type="text" id="ecVenue" placeholder="서울 종로구 …" value="${esc(cp.venue || '')}"/></div>
      <div class="field"><label>Timezone</label><input type="text" id="ecTz" placeholder="${esc(GCAL_PREFS.defaultTz)}" value="${esc(cp.timezone || '')}"/></div>
    </div>
    <div class="field"><label for="ecSheetUrl">Brand sheet link (Google Drive or Docs)</label>
      <input type="url" id="ecSheetUrl" placeholder="https://docs.google.com/..." maxlength="600" autocomplete="off" value="${esc(hubSafeLink(cp, 'sheet'))}"/></div>
    <div class="field"><label for="ecGuideUrl">Notion guideline link</label>
      <input type="url" id="ecGuideUrl" placeholder="https://www.notion.so/..." maxlength="600" autocomplete="off" value="${esc(hubSafeLink(cp, 'guideline'))}"/>
      <div class="hub-err" id="ecLinkErr" role="alert"></div>
      <div style="font-size:11px;color:var(--text-3);margin-top:3px">Staff only. These two links are never shown to partners or brands.</div></div>
    <div class="field"><label>Deliverables</label><input type="text" id="ecDeliv" value="${esc(cp.deliverables || '')}"/></div>
    <div class="field"><label>Platforms (comma separated)</label><input type="text" id="ecPlatforms" value="${esc((cp.platforms || []).join(', '))}"/></div>
    <div class="field"><label>Hashtags (comma separated)</label><input type="text" id="ecHashtags" value="${esc((cp.hashtags || []).join(', '))}"/></div>
    <div class="field"><label>Campaign note — the message generator writes from this</label>
      <textarea id="ecNote" style="min-height:170px">${esc(cp.note || '')}</textarea></div>`;
}

export function readCampaignForm(cp) {
  const list = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
  /* who the work is for, above the brand it is for: SPLABAB -> Sushikoji ->
     this campaign. Blank means it is your own, which is every campaign that
     existed before this field did. */
  cp.partner = $('#ecPartner').value.trim();
  cp.brand = $('#ecBrand').value.trim() || cp.brand;
  cp.name = $('#ecName').value.trim() || cp.name;
  cp.kind = $('#ecKind').value;
  cp.category = $('#ecCat').value;
  cp.market = $('#ecMarket').value;
  cp.status = $('#ecStatus').value;
  cp.start = $('#ecStart').value;
  cp.end = $('#ecEnd').value;
  cp.targetCreators = +$('#ecTarget').value || 0;
  cp.minFollowers = +$('#ecMin').value || 0;
  cp.productCostPer = +$('#ecCost').value || 0;
  cp.adSpend = +$('#ecAd').value || 0;
  cp.budget = +$('#ecBudget').value || 0;
  cp.owner = $('#ecOwner').value.trim();
  /* the address a creator is actually going to, and the clock that address
     runs on — both go straight onto the calendar event */
  cp.venue = $('#ecVenue').value.trim();
  /* empty = "use the project name": the default is read at use, never copied here */
  cp.storeName = $('#ecStoreName').value.trim();
  cp.timezone = $('#ecTz').value.trim();
  cp.deliverables = $('#ecDeliv').value.trim();
  cp.platforms = list($('#ecPlatforms').value);
  cp.hashtags = list($('#ecHashtags').value);
  cp.note = $('#ecNote').value;
  /* checked by the caller before this runs; re-checked here so no other caller can store a bad link */
  [['sheet', '#ecSheetUrl'], ['guideline', '#ecGuideUrl']].forEach(([kind, sel]) => {
    const r = hubCheckLink($(sel).value, kind);
    if (r.ok && r.value) cp[HUB_LINKS[kind].field] = r.value; else delete cp[HUB_LINKS[kind].field];
  });
}

export function openEditCampaign(cp) {
  openDrawer(`Edit — ${esc(cp.brand)}`, campaignFormHtml(cp) + `
    <div style="display:flex;gap:8px;margin-top:6px">
      <button class="btn primary" id="ecSave">Save changes</button>
      <button class="btn" onclick="closeDrawer()">Cancel</button>
      <div style="flex:1"></div>
      <button class="btn" id="ecDelete" style="color:var(--danger);border-color:rgba(208,59,59,.4)">Delete campaign</button>
    </div>`, true);
  $('#ecSave').addEventListener('click', () => {
    const bad = [['sheet', '#ecSheetUrl'], ['guideline', '#ecGuideUrl']].map(([k, sel]) => [hubCheckLink($(sel).value, k), sel]).find(([r]) => !r.ok);
    if (bad) { $('#ecLinkErr').textContent = bad[0].error; $(bad[1]).focus(); return; }
    readCampaignForm(cp);
    closeDrawer(); notify(); toast('Campaign updated');
  });
  $('#ecDelete').addEventListener('click', () => { closeDrawer(); confirmDeleteCampaign(cp); });
}

export function confirmDeleteCampaign(cp) {
  const rows = partsOf(cp.id);
  const creatorIds = new Set(rows.map((r) => r.creatorId));
  const orphaned = [...creatorIds].filter((id) =>
    !DB.participants.some((p) => p.creatorId === id && p.campaignId !== cp.id)).length;

  openDrawer('Delete campaign', `
    <div class="note warn" style="margin-bottom:16px">
      <strong>${esc(cp.brand)} — ${esc(cp.name)}</strong> and its ${rows.length} roster row${rows.length === 1 ? '' : 's'}
      will be removed. This cannot be undone.
    </div>
    <dl class="kv" style="margin-bottom:18px">
      <dt>Roster rows removed</dt><dd>${rows.length}</dd>
      <dt>Creators involved</dt><dd>${creatorIds.size}</dd>
      <dt>Creators kept in the database</dt><dd style="color:#6fce6f">all ${creatorIds.size} — including the ${orphaned} who appear on no other campaign</dd>
      <dt>Content records removed</dt><dd>${rows.filter((r) => r.content).length}</dd>
    </dl>
    <p class="card-sub">The creator database is never touched by a campaign deletion. Handles, follower counts, contact
    details, blacklist flags and notes all stay exactly as they are — only this campaign's participation rows go.</p>
    <div style="display:flex;gap:8px;margin-top:16px">
      <button class="btn" id="dcBackup">Download backup first</button>
      <div style="flex:1"></div>
      <button class="btn" onclick="closeDrawer()">Cancel</button>
      <button class="btn primary" id="dcGo" style="background:var(--critical);border-color:var(--critical);color:#fff">Delete campaign</button>
    </div>`);
  /* a file in someone's Downloads folder is the widest exposure there is,
     so payout details are left out of it — the server copy keeps them */
  $('#dcBackup').addEventListener('click', () => downloadFile(
    JSON.stringify({ savedAt: new Date().toISOString(), db: stripPayout(DB), settings: SETTINGS }, null, 2),
    `vively-workspace-${iso(new Date())}.json`, 'application/json'));
  $('#dcGo').addEventListener('click', () => {
    deleteCampaign(cp.id);
    closeDrawer();
    location.hash = '#/campaigns/all/active';
    toast(`Deleted ${cp.brand} — ${creatorIds.size} creators kept`);
    notify();
  });
}

/* removes the campaign and its roster rows. Creators are deliberately left alone. */
/* ---- two campaigns, one Notion form -------------------------------
   The guard in the sync stops the roster ping-ponging between them, but
   a pair already in the workspace stays a pair: two projects with the
   same name on a partner link, and the people split across both. This
   says so where it is noticed — on the roster — and offers the two ways
   out. Merging is the one people want; unlinking is the safe one, and
   it stops the sync from touching the campaign at all.
   ------------------------------------------------------------------- */
/* Said once in words above the board, because a row of small amber dots
   tells you something is wrong but not what to do about it. */
/* Flagged creators on this campaign, said once at the top of the roster.
   A blacklisted creator on a live campaign is the thing nobody should
   have to notice for themselves, so it is stated before the board. */
export function flaggedRosterBanner(cp) {
  const rows = flaggedOnRoster(cp.id);
  if (!rows.length) return '';
  const blocked = rows.filter((x) => x.cr.flag === 'blocked');
  const caution = rows.filter((x) => x.cr.flag === 'caution');
  const list = (arr) => arr.map((x) => `<a href="#" data-flagpid="${esc(x.p.id)}">${esc(x.cr.handle)}</a>`).join(', ');
  const reasons = rows.filter((x) => x.cr.flagReason).slice(0, 2)
    .map((x) => esc(x.cr.handle) + ': ' + esc(x.cr.flagReason));
  return `<div class="flag-note${blocked.length ? '' : ' caution-only'}">
    <span class="flag-mark ${blocked.length ? 'blocked' : 'caution'}" style="margin-left:0">${blocked.length ? '⊘' : '!'}</span>
    <span>
      ${blocked.length ? `<strong>${blocked.length} blacklisted creator${blocked.length === 1 ? '' : 's'} on this campaign:</strong> ${list(blocked)}.` : ''}
      ${caution.length ? `${blocked.length ? '<br>' : '<strong>Flagged:</strong> '}${caution.length} marked caution: ${list(caution)}.` : ''}
      ${reasons.length ? `<div style="margin-top:4px;color:var(--text-3)">${reasons.join(' · ')}</div>` : ''}
      <div style="margin-top:4px;color:var(--text-3)">Open the card to see why, or clear the flag in the creator's profile.</div>
    </span></div>`;
}

export function visitMismatchBanner(cp) {
  const off = visitMismatchesIn(cp.id);
  if (!off.length) return '';
  const names = off.slice(0, 4).map((p) => {
    const cr = byCreator[p.creatorId] || {};
    return esc(cr.handle || p.fullName || 'a creator');
  }).join(', ');
  return `<div class="vmis-note">
    <span class="vmis" style="margin-left:0">!</span>
    <span><strong>${off.length} visit ${off.length === 1 ? 'date differs' : 'dates differ'} from Notion.</strong>
    ${names}${off.length > 4 ? ` and ${off.length - 4} more` : ''} — the time confirmed here is what the calendar
    and the partner link use, so Notion is the one that is out of date. Open a card to see both.</span></div>`;
}

export function sharedNotionFormBanner(cp) {
  const twins = campaignsSharingNotionDb(cp);
  if (!twins.length) return '';
  const counts = (c) => DB.participants.filter((p) => p.campaignId === c.id).length;
  return `<div class="note warn" style="margin-bottom:12px">
    <strong>This campaign shares its Notion form with ${twins.map((c) => '“' + esc(c.name) + '”').join(' and ')}.</strong>
    Both were built from the same form, so both claim every submission in it — which is why one roster empties
    when the other is synced, and why a partner link shows the same project twice.
    <div style="font-size:12px;color:var(--text-3);margin-top:6px">
      ${esc(cp.name)}: ${counts(cp)} on the roster${twins.map((c) => ` · ${esc(c.name)}: ${counts(c)}`).join('')}
    </div>
    <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
      ${twins.map((c) => `<button class="btn sm" data-mergeinto="${esc(c.id)}">Merge into “${esc(c.name)}”</button>`).join('')}
      <button class="btn sm" id="unlinkNotion">Unlink this one from Notion</button>
    </div></div>`;
}

export function wireSharedNotionFormBanner(cp) {
  $$('[data-mergeinto]').forEach((b) => b.addEventListener('click', () => mergeCampaignInto(cp, byCampaign[b.dataset.mergeinto])));
  const un = $('#unlinkNotion');
  if (un) un.addEventListener('click', () => {
    if (!confirm(`Stop syncing “${cp.name}” from Notion? Its roster stays exactly as it is; it simply will not be pulled or moved again.`)) return;
    delete cp.notionDatabaseId; delete cp.notionMapping; delete cp.notionSyncedAt;
    persist(true); notify();
    serverSave({ force: true, silent: true }).then((r) => toastAfterSave('Unlinked from Notion', r));
  });
}

/* Fold `from` into `into`: every roster row moves across, and the empty
   shell is removed. Row ids are left exactly as they are — a Google
   Calendar event id is derived from one and a partner's comments are
   filed against one, so rewriting them would duplicate the event and
   orphan the comments. A row for someone already on the destination
   roster is dropped rather than duplicated, keeping whichever copy has
   got further through the pipeline. */
export function mergeCampaignInto(from, into) {
  if (!from || !into || from === into) return;
  const mine = DB.participants.filter((p) => p.campaignId === from.id);
  const theirs = DB.participants.filter((p) => p.campaignId === into.id);
  const byCr = {};
  theirs.forEach((p) => { byCr[p.creatorId] = p; });
  const clash = mine.filter((p) => byCr[p.creatorId]).length;

  if (!confirm(
    `Move all ${mine.length} roster rows from “${from.name}” into “${into.name}” and delete “${from.name}”?\n\n` +
    (clash ? `${clash} of them are already on “${into.name}” — whichever copy has got further through the pipeline is kept.\n\n` : '') +
    `No creator is deleted. This cannot be undone from here, so download a backup first if you want one.`)) return;

  let moved = 0, dropped = 0;
  mine.forEach((p) => {
    const other = byCr[p.creatorId];
    if (!other) { p.campaignId = into.id; byCr[p.creatorId] = p; moved++; return; }
    /* keep the further-along row; a booked visit beats an unbooked one */
    const better = (STAGE_IDX[p.stage] || 0) > (STAGE_IDX[other.stage] || 0) ||
                   (!!p.visitAt && !other.visitAt);
    if (better) {
      DB.participants.splice(DB.participants.indexOf(other), 1);
      p.campaignId = into.id; byCr[p.creatorId] = p; moved++;
    } else {
      DB.participants.splice(DB.participants.indexOf(p), 1);
    }
    dropped++;
  });
  /* content records follow their row */
  (DB.socialContent || []).forEach((c) => { if (c.campaignId === from.id) c.campaignId = into.id; });
  deleteCampaign(from.id);

  const summary = `Merged “${from.name}” into “${into.name}” — ${moved} rows moved` +
    (dropped ? `, ${dropped} duplicate row${dropped === 1 ? '' : 's'} resolved` : '');
  persist(true);
  location.hash = '#/campaigns/' + into.id + '/roster';
  notify();
  serverSave({ force: true, silent: true }).then((r) => toastAfterSave(summary, r));
}

export function deleteCampaign(id) {
  const goneRows = new Set(DB.participants.filter((p) => p.campaignId === id).map((p) => p.id));
  DB.socialContent = DB.socialContent.filter((c) => !goneRows.has(c.participantId));
  DB.participants = DB.participants.filter((p) => p.campaignId !== id);
  DB.campaigns = DB.campaigns.filter((c) => c.id !== id);
  delete byCampaign[id];
  recomputeCreatorStats();
  persist(true);
}

/* --------------------------- roster / pipeline --------------------------- */
/* ---- getting the product to the creator ----

   A seeding campaign's equivalent of a booking: the parcel. The stage
   already says "Shipped", and shippedAt already records the day, but a
   stage cannot answer "which courier, what number, did it arrive" — so
   the brand asks and nobody can say. This keeps the answer on the row
   that the question is about, and leaves the stage as the one source of
   where somebody is in the campaign.

   A store-visit campaign ships nothing; booking covers that one. */
export function campaignShips(cp) { return !!cp && !/visit/i.test(String(cp.kind || '')); }

/* Rows that are far enough along to be waiting for a parcel. Anyone
   before confirmed is not owed one, and a dropped row never is. */
export function shippableParts(cpId) {
  return partsOf(cpId).filter((p) => p.stage !== 'dropped' && STAGE_IDX[p.stage] >= STAGE_IDX.confirmed);
}

export function shipmentState(p) {
  const sh = (p && p.shipment) || {};
  if (sh.deliveredAt) return { id: 'delivered', label: 'Delivered', at: sh.deliveredAt, pill: 'green' };
  if (p && p.shippedAt) return { id: 'sent', label: 'Sent', at: p.shippedAt, pill: 'yellow' };
  return { id: 'waiting', label: 'Not sent', at: '', pill: 'grey' };
}

/* How long a parcel has been in the air with nothing back. Ten days is
   the same patience the roster already applies to a shipped row with no
   draft, so the two numbers do not disagree. */
export function shipmentLate(p) {
  const st = shipmentState(p);
  return st.id === 'sent' && (TODAY - new Date(st.at)) / DAY > 10;
}

export function shipmentSummary(cpId) {
  const rows = shippableParts(cpId);
  const out = { total: rows.length, waiting: 0, sent: 0, delivered: 0, late: 0 };
  rows.forEach((p) => {
    out[shipmentState(p).id === 'waiting' ? 'waiting' : shipmentState(p).id]++;
    if (shipmentLate(p)) out.late++;
  });
  return out;
}

export function shipmentLine(p) {
  const st = shipmentState(p);
  const sh = p.shipment || {};
  const who = [sh.carrier, sh.tracking].filter(Boolean).join(' ');
  return st.id === 'waiting' ? 'Not sent'
    : `${st.label} ${st.at}${who ? ' · ' + who : ''}`;
}

export function rosterTab(mount, cp) {
  const ps = partsOf(cp.id);
  mount.innerHTML = `
    <div class="card-head" style="margin-bottom:12px;">
      <div class="seg no-print" id="boardSeg">
        <button data-m="board" class="${state.boardMode === 'board' ? 'active' : ''}">Board</button>
        <button data-m="table" class="${state.boardMode === 'table' ? 'active' : ''}">Table</button>
      </div>
      <div class="sp"></div>
      <span style="font-size:12px;color:var(--text-3)">${ps.length} sourced · drag cards between columns</span>
      ${campaignShips(cp) ? (() => {
        const sh = shipmentSummary(cp.id);
        return sh.total ? `<span style="font-size:12px;color:var(--text-3)">· product:
          <strong style="color:var(--text-2)">${sh.sent + sh.delivered}/${sh.total}</strong> sent${
          sh.delivered ? `, ${sh.delivered} delivered` : ''}${
          sh.late ? ` · <span style="color:var(--amber)">${sh.late} out over 10 days</span>` : ''}</span>` : '';
      })() : ''}
      <button class="btn sm" id="rosterCsv">Export roster</button>
      <button class="btn sm" id="rosterBrandSheet" title="The creator list in the brand-sheet template layout (.xlsx)">Brand sheet (.xlsx)</button>
      <button class="btn sm" id="rosterMetrics" title="Update views / likes / comments / shares from a spreadsheet">Update metrics</button>
      <button class="btn sm" id="notionSync" title="${cp.notionSyncedAt ? 'Last synced ' + new Date(cp.notionSyncedAt).toLocaleString() : "Pull submissions from this campaign's Notion form"}">Sync from Notion</button>
      ${cp.notionDatabaseId ? `<button class="icon-btn sm" id="notionConfig" title="Change Notion database or field mapping" aria-label="Notion field mapping">&#9881;</button>
      <button class="icon-btn sm" id="notionDiag" title="Show exactly what Notion returns and what the sync makes of it" aria-label="Check what Notion returns">&#128269;</button>` : ''}
      <button class="btn primary sm" id="addCreators">+ Add creators</button>
    </div>
    ${sharedNotionFormBanner(cp)}
    ${flaggedRosterBanner(cp)}
    ${visitMismatchBanner(cp)}
    ${upcomingVisitsStrip(cp)}
    <div id="rosterBody"></div>`;

  const body = $('#rosterBody');
  if (state.boardMode === 'board') renderBoard(body, cp); else renderRosterTable(body, cp);
  $$('[data-flagpid]', mount).forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); showParticipant(a.dataset.flagpid);
  }));
  $$('.cal-item', mount).forEach((el) => el.addEventListener('click', () => showParticipant(el.dataset.pid)));

  $('#boardSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.boardMode = b.dataset.m; notify();
  });
  $('#addCreators').addEventListener('click', () => openAddCreators(cp));
  $('#rosterCsv').addEventListener('click', () => exportRoster(cp));
  $('#rosterBrandSheet').addEventListener('click', () => openBrandSheetExport(cp));
  $('#rosterMetrics').addEventListener('click', () => openMetricsImport(cp));
  $('#notionSync').addEventListener('click', () => openNotionSync(cp));
  wireSharedNotionFormBanner(cp);
  const notionCfg = $('#notionConfig');
  /* straight to the field mapping — that's what needs fixing 9 times in 10;
     the mapping drawer itself offers "use a different link" */
  if (notionCfg) notionCfg.addEventListener('click', () => openNotionMappingDrawer(cp));
  const notionDiag = $('#notionDiag');
  if (notionDiag) notionDiag.addEventListener('click', () => openNotionDiagnostic(cp));
}

export function renderBoard(mount, cp) {
  const ps = partsOf(cp.id);
  mount.innerHTML = `<div class="kb">${STAGES.map((st) => {
    const items = ps.filter((p) => p.stage === st.id);
    return `<div class="kb-col" data-stage="${st.id}">
      <header><span style="width:8px;height:8px;border-radius:50%;background:${st.color};display:inline-block"></span>
        <span class="kh">${st.label}</span><span class="kc">${items.length}</span></header>
      <div class="kb-list" data-stage="${st.id}">${items.map((p) => {
        const cr = byCreator[p.creatorId];
        return `<div class="kb-card ${flagRowClass(cr)}" draggable="true" data-pid="${p.id}">
          ${whoHtml(cr)}
          <div class="kb-meta"><span>ER ${erPct(cr.er)}</span><span>${esc(cr.country)}</span>${p.fee ? `<span>${wonK(p.fee)}</span>` : ''}</div>
          ${visitSlotOf(p) ? `<div style="font-size:11px;color:var(--text-2);margin-top:5px">🗓 ${esc(visitSlotOf(p))}${p.confirmedVisitAt ? ' <span style="color:var(--text-3)">confirmed</span>' : ''}${visitMismatchMark(p)}</div>`
            : p.bookingLinkSentAt && p.stage !== 'dropped' ? `<div style="font-size:11px;color:var(--text-3);margin-top:5px">🔗 booking link sent ${
              esc(String(p.bookingLinkSentAt).slice(0, 10))} · not booked</div>` : ''}
          ${campaignShips(cp) && STAGE_IDX[p.stage] >= STAGE_IDX.confirmed && p.stage !== 'dropped'
            ? `<div style="font-size:11px;margin-top:5px;color:${shipmentState(p).id === 'waiting' ? 'var(--text-3)' : 'var(--text-2)'}">
                📦 ${esc(shipmentLine(p))}${shipmentLate(p) ? ' <span class="pill amber">no word</span>' : ''}</div>` : ''}
          ${p.dropReason ? `<div style="font-size:11px;color:var(--text-3);margin-top:5px">${esc(p.dropReason)}</div>` : ''}
          ${p.content && p.content.views ? `<div style="font-size:11px;color:var(--text-2);margin-top:5px">${kmb(p.content.views)} views${p.content.metricsAt ? ` <span style="color:var(--text-3)">as of ${esc(String(p.content.metricsAt).slice(0, 10))}</span>` : ''}</div>` : ''}
        </div>`;
      }).join('') || '<div style="font-size:12px;color:var(--text-3);padding:8px 2px">—</div>'}</div>
    </div>`;
  }).join('')}</div>`;

  let dragged = null;
  $$('.kb-card', mount).forEach((c) => {
    c.addEventListener('dragstart', () => { dragged = c.dataset.pid; c.classList.add('dragging'); });
    c.addEventListener('dragend', () => c.classList.remove('dragging'));
    c.addEventListener('click', () => showParticipant(c.dataset.pid));
  });
  $$('.kb-list', mount).forEach((l) => {
    l.addEventListener('dragover', (e) => { e.preventDefault(); l.classList.add('over'); });
    l.addEventListener('dragleave', () => l.classList.remove('over'));
    l.addEventListener('drop', (e) => {
      e.preventDefault(); l.classList.remove('over');
      const p = DB.participants.find((x) => x.id === dragged);
      if (!p) return;
      moveStage(p, l.dataset.stage); notify();
    });
  });
}

export function moveStage(p, stage) {
  p.stage = stage;
  const t = iso(TODAY);
  if (stage === 'contacted' && !p.contactedAt) p.contactedAt = t;
  if (STAGE_IDX[stage] >= 2 && !p.repliedAt && stage !== 'dropped') p.repliedAt = t;
  if (STAGE_IDX[stage] >= 4 && !p.confirmedAt && stage !== 'dropped') p.confirmedAt = t;
  if (STAGE_IDX[stage] >= 5 && !p.shippedAt && stage !== 'dropped') p.shippedAt = t;
  toast(byCreator[p.creatorId].handle + ' → ' + stageOf(stage).label);
  /* the only place a stage changes, so the only place that has to tell
     Notion. Deliberately not awaited: a dragged card should land at once,
     and the result arrives as its own message a moment later. */
  syncStageToNotion(p, stage);
}

export function renderRosterTable(mount, cp) {
  const ps = partsOf(cp.id);
  mount.innerHTML = `<div class="card" style="padding:0"><div class="tbl-wrap" style="max-height:56vh;overflow-y:auto"><table class="tbl">
    <thead><tr><th>Creator</th><th>Source</th><th class="num">Followers</th><th class="num">ER</th><th>Stage</th>
      <th>Visit</th>${campaignShips(cp) ? '<th>Product</th>' : ''}<th>Contacted</th><th>Confirmed</th>
      <th class="num">Fee</th><th class="num">Views</th><th></th></tr></thead>
    <tbody>${ps.map((p) => {
      const cr = byCreator[p.creatorId];
      return `<tr class="${flagRowClass(cr)}">
        <td>${whoHtml(cr)}</td>
        <td><span class="tag">${esc(p.source)}</span></td>
        <td class="num">${num(cr.followers)}</td><td class="num">${erPct(cr.er)}</td>
        <td><select data-pid="${p.id}" class="stageSel" style="width:150px;padding:5px 8px;font-size:12px">
          ${STAGES.map((st) => `<option value="${st.id}" ${p.stage === st.id ? 'selected' : ''}>${st.label}</option>`).join('')}
        </select></td>
        <td style="white-space:nowrap">${visitSlotOf(p) ? esc(visitSlotOf(p)) + visitMismatchMark(p) : '<span style="color:var(--text-3)">—</span>'}</td>
        ${campaignShips(cp) ? `<td style="white-space:nowrap">${
          STAGE_IDX[p.stage] >= STAGE_IDX.confirmed && p.stage !== 'dropped'
            ? `<span class="pill ${shipmentState(p).pill}">${esc(shipmentState(p).label)}</span>${
                shipmentLate(p) ? ' <span class="pill amber">no word</span>' : ''}`
            : '<span style="color:var(--text-3)">—</span>'}</td>` : ''}
        <td>${daysAgo(p.contactedAt)}</td><td>${daysAgo(p.confirmedAt)}</td>
        <td class="num">${p.fee ? wonK(p.fee) : '—'}</td>
        <td class="num">${p.content && p.content.views ? num(p.content.views) : '—'}</td>
        <td><button class="btn xs" onclick="showParticipant('${p.id}')">Open</button></td>
      </tr>`;
    }).join('')}</tbody></table></div></div>`;

  $$('.stageSel', mount).forEach((sel) => sel.addEventListener('change', () => {
    moveStage(DB.participants.find((x) => x.id === sel.dataset.pid), sel.value); notify();
  }));
}

export function exportRoster(cp) {
  const rows = partsOf(cp.id).map((p) => {
    const cr = byCreator[p.creatorId], c = p.content;
    return [cr.handle, cr.name, cr.platform, cr.followers, cr.er, cr.country, p.source, p.stage,
            p.contactedAt || '', p.confirmedAt || '', p.shippedAt || '', p.fee,
            c ? c.url : '', c ? c.views : '', c ? c.likes : '', c ? c.comments : '', c ? c.shares : '', c ? c.saves : '', c ? c.reach : ''];
  });
  downloadFile(toCsv(['handle','name','platform','followers','er','country','source','stage','contacted','confirmed','shipped','fee_krw','url','views','likes','comments','shares','saves','reach'], rows),
    `vively-${cp.brand.toLowerCase().replace(/\W+/g, '-')}-roster.csv`, 'text/csv;charset=utf-8');
}

/* --------------------------- brand sheet (.xlsx) ---------------------------
   Built here in the browser from the workspace the signed-in staff member has
   already loaded, so no new endpoint and no new secret. The brand-safe file is
   the default; the internal file needs a second, separate click. */
export function openBrandSheetExport(cp) {
  /* option state: this browser only, never the workspace */
  const store = (() => { try { return window.localStorage; } catch (e) { return null; } })();
  const opts = store ? loadBrandSheetOptions(store) : { showNames: false, showNationality: false, includeRejected: false };
  const make = (mode, confirmInternal) => buildBrandSheet({
    cp, participants: partsOf(cp.id), creators: byCreator, mode, confirmInternal,
    showNames: opts.showNames, showNationality: opts.showNationality, includeRejected: opts.includeRejected,
    date: new Date().toISOString().slice(0, 10)
  });
  const preview = make('brand', false);
  const missing = preview.counts.missingStore;
  openDrawer(`Brand sheet — ${esc(cp.brand)}`, `
    <div class="note" style="margin-bottom:14px">
      One row per creator in the template's columns: <strong>${preview.counts.confirmed}</strong> confirmed,
      then a STANDBY row and <strong>${preview.counts.standby}</strong> waiting for the brand's approval.
      Brand-rejected creators are left out unless you tick the box below (${preview.counts.rejectedHidden} at the moment).
      Visiting Date is the confirmed visit only, written as <strong>${esc(brandSheetStoreName(null, cp) || 'date only')}</strong>: <em>date</em>.
      ${missing ? `<br><span style="color:var(--amber)">Store name missing for ${missing} creator${missing === 1 ? '' : 's'}: their Visiting Date shows date and time only.</span>` : ''}
    </div>
    <div class="lbl">Brand-safe file (default)</div>
    <p class="card-sub" style="margin-top:4px">No address, phone number, DM text, gender, email, fee, notes or Notion links.
      The Instagram profile link is always shown.</p>
    <label style="display:block;margin:6px 0"><input type="checkbox" id="bsNames" ${opts.showNames ? 'checked' : ''}/>
      Show creator names to brands <span style="color:var(--text-3)">(off = Instagram link only)</span></label>
    <label style="display:block;margin:6px 0"><input type="checkbox" id="bsNat" ${opts.showNationality ? 'checked' : ''}/>
      Show nationality <span style="color:var(--text-3)">(off by default)</span></label>
    <label style="display:block;margin:6px 0"><input type="checkbox" id="bsRej" ${opts.includeRejected ? 'checked' : ''}/>
      Include rejected <span style="color:var(--text-3)">(brand-rejected creators; off by default)</span></label>
    <button class="btn primary sm" id="bsDownload" style="margin-top:8px">Download brand-safe .xlsx</button>
    <div class="divider"></div>
    <div class="lbl">Internal full file (staff only)</div>
    <p class="card-sub" style="margin-top:4px">Everything the template has, including address and phone number. Never send this to a brand.</p>
    <button class="btn sm" id="bsInternalAsk">Internal full file&hellip;</button>
    <div id="bsInternalBox" style="display:none;margin-top:10px">
      <div class="note warn">This file contains creators' home addresses and phone numbers. Keep it inside the team.</div>
      <button class="btn sm" id="bsInternalGo" style="margin-top:8px">Yes, download the INTERNAL file</button>
    </div>`);
  /* remembered in this browser only: no persist(), no workspace save, no Sheet push */
  const remember = () => {
    opts.showNames = $('#bsNames').checked;
    opts.showNationality = $('#bsNat').checked;
    opts.includeRejected = $('#bsRej').checked;
    if (store) saveBrandSheetOptions(store, opts);
  };
  $('#bsNames').addEventListener('change', remember);
  $('#bsNat').addEventListener('change', remember);
  $('#bsRej').addEventListener('change', remember);
  $('#bsDownload').addEventListener('click', () => {
    remember();
    const s = make('brand', false);
    downloadXlsx(s.sheetName, s.rows, s.filename);
  });
  $('#bsInternalAsk').addEventListener('click', () => { $('#bsInternalBox').style.display = 'block'; });
  $('#bsInternalGo').addEventListener('click', () => {
    const s = make('internal', true);
    downloadXlsx(s.sheetName, s.rows, s.filename);
  });
}

/* --------------------------- add creators (autosuggest) --------------------------- */
export function openAddCreators(cp) {
  const already = new Set(partsOf(cp.id).map((p) => p.creatorId));
  /* Read BEFORE the drawer is built, because the drawer's own markup uses
     it. It used to be declared twenty lines below this point, so the
     template literal hit it inside its temporal dead zone and threw
     "Cannot access 'hiddenBlocked' before initialization". The throw died
     inside the click handler with nothing to catch it, so the button
     looked simply dead — no drawer, no error, nothing. */
  const hiddenBlocked = DB.creators.filter((c) => !already.has(c.id) && isBlocked(c)).length;
  openDrawer(`Add creators — ${esc(cp.brand)}`, `
    <div class="note" style="margin-bottom:16px;">
      Type a handle, name, category or country. Suggestions are scored against this campaign:
      <strong>${esc(cp.category)}</strong> · <strong>${esc(cp.market)}</strong> · min ${kmb(cp.minFollowers)} followers · ${cp.platforms.join(', ')}.
      ${hiddenBlocked ? `<div style="margin-top:6px">${hiddenBlocked} blacklisted creators are hidden. <a href="#/settings/blacklist" onclick="closeDrawer()">Manage the blacklist</a>.</div>` : ''}
    </div>
    <div class="ac-wrap field">
      <label>Search the creator database (${DB.creators.length} creators)</label>
      <input type="text" id="acInput" placeholder="e.g. beauty vietnam, or @seoul.diary" autocomplete="off"/>
      <div class="ac-list" id="acList"></div>
    </div>
    <div class="lbl" style="margin-top:18px">Best matches not yet on this campaign</div>
    <div id="acSuggest"></div>
    <div class="divider"></div>
    <div class="lbl">Selected <span id="acCount">0</span></div>
    <div id="acPicked" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px;"></div>
    <button class="btn primary" id="acAdd">Add to campaign as “Sourced”</button>
  `);

  const picked = new Map();
  const scored = selectable(DB.creators.filter((c) => !already.has(c.id)))
    .map((c) => ({ c, ...suggestScore(c, cp) }))
    .filter((s) => !s.blocked)
    .sort((a, b) => b.score - a.score);

  function renderPicked() {
    $('#acCount').textContent = picked.size;
    $('#acPicked').innerHTML = [...picked.values()].map((c) =>
      `<span class="pill blue" style="cursor:pointer" data-un="${c.id}">${esc(c.handle)} ×</span>`).join('') || '<span style="font-size:12px;color:var(--text-3)">none yet</span>';
    $$('#acPicked .pill').forEach((p) => p.addEventListener('click', () => { picked.delete(p.dataset.un); renderPicked(); }));
  }
  function rowHtml(s, q) {
    const c = s.c;
    const hl = (t) => q ? esc(t).replace(new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>') : esc(t);
    return `<div class="ac-item" data-id="${c.id}">
      ${avatarHtml(c.handle)}
      <div style="min-width:0;flex:1">
        <div style="font-size:13px;font-weight:500">${hl(c.handle)} <span style="color:var(--text-3);font-weight:400">${hl(c.name)}</span> ${c.flag === 'caution' || c.flag === 'blocked' ? flagMark(c) : flagPill(c.flag)}</div>
        <div style="font-size:11.5px;color:var(--text-3)">${kmb(c.followers)} · ER ${erPct(c.er)} · ${esc(c.country)} · ${esc(c.categories.join(', '))}${c.campaignsDone ? ` · ${c.campaignsDone} past` : ' · new'}</div>
        ${s.reasons.length ? `<div style="font-size:11px;color:var(--text-3);margin-top:3px">${s.reasons.map((r) => `<span class="tag">${esc(r)}</span>`).join(' ')}</div>` : ''}
      </div>
      <div class="score">${s.score}</div>
    </div>`;
  }
  function bind(container) {
    $$('.ac-item', container).forEach((it) => it.addEventListener('click', () => {
      const c = byCreator[it.dataset.id];
      picked.set(c.id, c); renderPicked();
      $('#acList').classList.remove('open'); $('#acInput').value = '';
    }));
  }

  $('#acSuggest').innerHTML = `<div class="ac-list open" style="position:static;max-height:280px">${scored.slice(0, 10).map((s) => rowHtml(s, '')).join('')}</div>`;
  bind($('#acSuggest'));

  const input = $('#acInput'), list = $('#acList');
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { list.classList.remove('open'); return; }
    const terms = q.split(/\s+/);
    const hits = scored.filter((s) => {
      const hay = (s.c.handle + ' ' + s.c.name + ' ' + s.c.categories.join(' ') + ' ' + s.c.country + ' ' + s.c.platform + ' ' + s.c.tier + ' ' + s.c.tags.join(' ')).toLowerCase();
      return terms.every((t) => hay.includes(t));
    }).slice(0, 25);
    list.innerHTML = hits.length ? hits.map((s) => rowHtml(s, terms[0])).join('') : '<div class="ac-empty">No creator matches. They may already be on this campaign.</div>';
    list.classList.add('open'); bind(list);
  });
  input.addEventListener('blur', () => setTimeout(() => list.classList.remove('open'), 180));

  renderPicked();
  $('#acAdd').addEventListener('click', () => {
    if (!picked.size) { toast('Pick at least one creator'); return; }
    picked.forEach((c) => {
      if (DB.participants.some((p) => p.campaignId === cp.id && p.creatorId === c.id)) return;
      DB.participants.push({
        id: cp.id + '-' + c.id, campaignId: cp.id, creatorId: c.id, stage: 'sourced', appliedAt: new Date().toISOString(),
        source: c.source, fee: 0, contactedAt: null, repliedAt: null, confirmedAt: null,
        shippedAt: null, dropReason: null, revisions: 0, content: null, note: ''
      });
    });
    toast(picked.size + ' creators added');
    closeDrawer(); notify();
  });
}

/* --------------------------- participant drawer --------------------------- */
/* ------------------------------------------------------------------
   Payout details.

   A creator's bank account is the most sensitive thing this dashboard
   will ever hold, and the workspace object it would otherwise live in
   travels a long way: MongoDB, this browser's local storage, the
   Google Sheet if that sync is on, and every backup export. So it is
   kept off all of those and masked on screen — see stripPayout, which
   every outbound copy of the workspace goes through.
   ------------------------------------------------------------------ */
export function maskAccount(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const tail = s.replace(/\s/g, '').slice(-4);
  return '•••• •••• ' + tail;
}

/* the workspace with every payout removed — what leaves this browser
   for the Sheet, for an export, or for the partner page */
/* one place that writes a content URL, whether it came from Notion, a
   spreadsheet, or someone typing it into the drawer */
export function showParticipant(pid) {
  const p = DB.participants.find((x) => x.id === pid);
  if (!p) return;
  const cr = byCreator[p.creatorId], cp = byCampaign[p.campaignId], c = p.content;
  openDrawer(`${avatarHtml(cr.handle)} <span style="margin-left:8px">${esc(cr.handle)}</span>${flagMark(cr)}`, `
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;">
      ${stagePill(p.stage)} ${tierPill(cr.tier)} <span class="pill grey">${esc(cr.platform)}</span> <span class="pill grey">${esc(cr.country)}</span> ${flagPill(cr.flag)}
    </div>
    ${(cr.flag === 'blocked' || cr.flag === 'caution') ? `<div class="flag-note${cr.flag === 'caution' ? ' caution-only' : ''}">
      <span class="flag-mark ${cr.flag}" style="margin-left:0">${FLAGS[cr.flag].icon}</span>
      <span><strong>${FLAGS[cr.flag].label}${cr.flagAt ? ' · ' + esc(cr.flagAt) : ''}${cr.flagReason ? ':' : ''}</strong>
        ${cr.flagReason ? esc(cr.flagReason) : 'No reason was recorded.'}
        ${cr.flag === 'blocked' ? '<div style="margin-top:3px;color:var(--text-3)">This creator is blacklisted — they should not be contacted or sent product for this campaign.</div>' : ''}</span></div>`
      : (cr.flag && cr.flagReason ? `<div class="note" style="margin-bottom:14px"><strong>${FLAGS[cr.flag].label}:</strong> ${esc(cr.flagReason)}</div>` : '')}
    <dl class="kv" style="margin-bottom:18px">
      <dt>Campaign</dt><dd><a href="#/campaigns/${cp.id}/roster">${esc(cp.brand)} — ${esc(cp.name)}</a></dd>
      <dt>Found via</dt><dd>${esc(p.source)}</dd>
      <dt>Followers</dt><dd>${num(cr.followers)} · ER ${erPct(cr.er)} · avg ${kmb(cr.avgViews)} views</dd>
      <dt>Fee</dt><dd>${p.fee ? won(p.fee) : 'Gifted only'}</dd>
      <dt>Contacted</dt><dd>${p.contactedAt || '—'} <span style="color:var(--text-3)">${daysAgo(p.contactedAt)}</span></dd>
      <dt>Confirmed</dt><dd>${p.confirmedAt || '—'}</dd>
      <dt>Shipped / booked</dt><dd>${p.shippedAt || '—'}</dd>
      ${p.dropReason ? `<dt>Drop reason</dt><dd>${esc(p.dropReason)}</dd>` : ''}
      ${p.importedStatus ? `<dt>Sheet status</dt><dd><span class="tag">${esc(p.importedStatus)}</span></dd>` : ''}
      ${p.visitAt ? `<dt>Requested</dt><dd>${esc(p.visitAt)} <span style="color:var(--text-3)">— what they put on the form</span></dd>` : ''}
      ${p.confirmedVisitAt ? `<dt>Confirmed visit</dt><dd><strong>${esc(p.confirmedVisitAt)}</strong>${visitSlotMoved(p) ? ` <span class="pill yellow">moved</span>` : ''}</dd>` : ''}
      ${p.arrivingDate ? `<dt>Arrived</dt><dd>${esc(p.arrivingDate)}</dd>` : ''}
      ${p.address ? `<dt>Address</dt><dd style="white-space:pre-wrap">${esc(p.address)}</dd>` : ''}
      ${p.contact ? `<dt>Kakao / phone</dt><dd>${esc(p.contact)}</dd>` : ''}
      ${p.nationality ? `<dt>Nationality</dt><dd>${esc(p.nationality)}</dd>` : ''}
      ${p.otherSns ? `<dt>Other SNS</dt><dd><a href="${esc(p.otherSns)}" target="_blank" rel="noopener">${esc(String(p.otherSns).slice(0, 40))}…</a></dd>` : ''}
    </dl>
    <div class="field"><label>Move to stage</label>
      <select id="pdStage">${STAGES.map((s) => `<option value="${s.id}" ${p.stage === s.id ? 'selected' : ''}>${s.label}</option>`).join('')}</select></div>
    <div class="grid g2" style="gap:10px">
      <div class="field"><label>성별 · Gender</label>
        <select id="pdGender">${['', 'F', 'M', 'Other'].map((g) => `<option value="${g}" ${(cr.gender || '') === g ? 'selected' : ''}>${g === '' ? '—' : g === 'F' ? '여성 · Female' : g === 'M' ? '남성 · Male' : '기타 · Other'}</option>`).join('')}</select></div>
      <div class="field"><label>Content link</label>
        <input type="url" id="pdContentUrl" placeholder="https://www.instagram.com/reel/…" value="${esc((c && c.url) || '')}"/></div>
    </div>
    ${p.bookingId
      /* The creator booked this themselves. Two date inputs here would
         invite a hand-edit that the next workspace save puts straight
         back — the booking owns the time, and it is changed where it
         lives, on the Booking tab. */
      ? `<div class="note" style="margin:-4px 0 14px;font-size:12px">
          <strong>${esc(p.confirmedVisitAt || '—')}</strong> — booked by the creator.
          ${p.visitAt && p.visitAt !== p.confirmedVisitAt ? `They originally asked for ${esc(p.visitAt)}.` : ''}
          <br>The booking owns this time, so an edit typed here would be undone by it. Moving it is the way to
          change it, and a move is an override: it holds even if the new time is full.
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:7px">
            <button class="btn xs primary" id="pdMoveBooking" type="button">Move this booking</button>
            <button class="btn xs" id="pdToBooking" type="button">Open the Booking tab</button>
          </div>
        </div>`
      : `<div class="grid g2" style="gap:10px">
      <div class="field"><label>Confirmed visit — date</label>
        <input type="date" id="pdVisitDate" value="${esc(splitSlot(p.confirmedVisitAt).date)}"/></div>
      <div class="field"><label>Confirmed visit — time</label>
        <input type="time" id="pdVisitTime" value="${esc(splitSlot(p.confirmedVisitAt).time)}"/></div>
    </div>
    <div class="note" style="margin:-4px 0 14px;font-size:12px">
      ${p.visitAt
        ? `They asked for <strong>${esc(p.visitAt)}</strong>. Setting a confirmed time here overrides it everywhere — calendar, partner page, messages — and a Notion sync will not undo it.`
        : `Nothing came from the form for this row, so whatever you set here is the booking.`}
      ${p.confirmedVisitAt ? `<br><button class="btn xs" id="pdVisitClear" type="button" style="margin-top:6px">Clear the confirmed time</button>` : ''}
      <br><button class="btn xs" id="pdInvite" type="button" style="margin-top:6px">Invite to book</button>
    </div>`}
    <div class="field"><label>Store name for this creator (optional)</label>
      <input type="text" id="pdStoreName" maxlength="60" placeholder="${esc(brandSheetStoreName(null, cp))}" value="${esc(p.storeName || '')}"/>
      <div style="font-size:11px;color:var(--text-3);margin-top:3px">Leave empty to use the campaign's store name.</div></div>
    ${campaignShips(cp) && STAGE_IDX[p.stage] >= STAGE_IDX.confirmed && p.stage !== 'dropped' ? (() => {
      const sh = p.shipment || {};
      const st = shipmentState(p);
      return `<div class="lbl">Product</div>
      <div class="note ${shipmentLate(p) ? 'warn' : ''}" style="margin:6px 0 10px;font-size:12px">
        <strong>${esc(st.label)}${st.at ? ' · ' + esc(st.at) : ''}</strong>
        ${shipmentLate(p) ? ' — out more than 10 days with nothing back.' : ''}
        ${cp.shipBy ? `<br>Sent by ${esc(cp.shipBy)}.` : ''}
      </div>
      <div class="grid g2" style="gap:10px">
        <div class="field"><label>Courier</label>
          <input type="text" id="pdCarrier" value="${esc(sh.carrier || '')}" placeholder="CJ대한통운, DHL…"/></div>
        <div class="field"><label>Tracking number</label>
          <input type="text" id="pdTracking" value="${esc(sh.tracking || '')}"/></div>
        <div class="field"><label>Sent on</label>
          <input type="date" id="pdShippedAt" value="${esc(p.shippedAt || '')}"/></div>
        <div class="field"><label>Arrived on</label>
          <input type="date" id="pdDeliveredAt" value="${esc(sh.deliveredAt || '')}"/></div>
      </div>
      <p class="card-sub" style="margin:-4px 0 14px">A sent date moves the row to Shipped on its own. An arrival
        date with no sent date takes the same day as both.</p>`;
    })() : ''}
    <div class="field"><label>Campaign</label>
      <select id="pdCampaign">${DB.campaigns.map((c) =>
        `<option value="${esc(c.id)}" ${c.id === p.campaignId ? 'selected' : ''}>${esc(c.brand)} — ${esc(c.name)}</option>`).join('')}</select>
      ${p.pinnedCampaign ? `<div style="font-size:12px;color:var(--text-3);margin-top:5px">Pinned here by hand — a Notion sync will not move it back. <button class="btn xs" id="pdUnpin" type="button">Unpin</button></div>` : ''}
    </div>
    <div class="field"><label>인원수 · People visiting <span style="color:var(--text-3);font-weight:400">— shown to the partner</span></label>
      <input type="text" id="pdHeadcount" placeholder="2" value="${esc(p.headcount || '')}"/></div>
    <div class="field"><label>참고 · Remark <span style="color:var(--text-3);font-weight:400">— shown to the partner</span></label>
      <input type="text" id="pdRemark" placeholder="arriving with 2 guests · asked to move to evening" value="${esc(p.remark || '')}"/></div>
    <div class="field"><label>Internal note <span style="color:var(--text-3);font-weight:400">— not shown to the partner</span></label>
      <textarea id="pdNote" style="min-height:70px">${esc(p.note)}</textarea></div>

    <div class="divider"></div>
    <div class="lbl">Payment</div>
    <div class="grid g2" style="gap:10px">
      <div class="field"><label>Arrangement</label>
        <select id="pdPayMode">${[['none', 'Gifted only'], ['paid', 'Paid'], ['reimburse', 'Reimbursement']]
          .map(([v, l]) => `<option value="${v}" ${(p.payment && p.payment.mode || 'none') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>Settled?</label>
        <select id="pdPayStatus">${[['unpaid', 'Not yet'], ['paid', 'Paid']]
          .map(([v, l]) => `<option value="${v}" ${(p.payment && p.payment.status || 'unpaid') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>Amount (₩)</label>
        <input type="number" id="pdPayAmount" min="0" step="1000" value="${(p.payment && p.payment.amount) || ''}"/></div>
      <div class="field"><label>Paid on</label>
        <input type="date" id="pdPaidAt" value="${esc((p.payment && p.payment.paidAt) || '')}"/></div>
    </div>
    <div id="pdBankWrap" style="display:${(p.payment && p.payment.mode && p.payment.mode !== 'none') ? '' : 'none'}">
      <div class="note" style="margin:10px 0">
        <strong>Bank details stay here.</strong> They are never sent to the partner page, never written to the Google Sheet,
        and never included in a CSV export. Shown masked below — click Reveal to read them.
      </div>
      <div class="grid g2" style="gap:10px">
        <div class="field"><label>Bank</label><input type="text" id="pdBank" value="${esc((cr.payout && cr.payout.bank) || '')}"/></div>
        <div class="field"><label>Account holder</label><input type="text" id="pdAccName" value="${esc((cr.payout && cr.payout.name) || '')}"/></div>
        <div class="field" style="grid-column:1/-1"><label>Account number</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="pdAccNo" value="${esc(maskAccount((cr.payout && cr.payout.number) || ''))}" data-masked="1" style="flex:1;font-family:var(--mono)"/>
            <button class="btn sm" id="pdReveal" type="button">Reveal</button>
          </div></div>
      </div>
    </div>

    <div style="display:flex;gap:8px;margin:16px 0 20px;">
      <button class="btn primary sm" id="pdSave">Save</button>
      <button class="btn sm" id="pdMsg">Generate message</button>
      <button class="btn sm" onclick="showCreator('${cr.id}')">Creator profile</button>
    </div>
    ${c ? `<div class="divider"></div>
      <div class="lbl">Content</div>
      <dl class="kv">
        <dt>Format</dt><dd>${esc(c.format)} on ${esc(c.platform)} ${c.boosted ? '<span class="pill yellow">Boosted</span>' : ''}</dd>
        <dt>Posted</dt><dd>${c.postedAt || 'not live yet'}</dd>
        <dt>URL</dt><dd><a href="${c.url}" target="_blank" rel="noopener">${esc(c.url.slice(0, 42))}…</a></dd>
        <dt>Views</dt><dd>${num(c.views)} <span style="color:var(--text-3)">(${num(c.organicViews)} organic / ${num(c.paidViews)} paid)</span></dd>
        <dt>Reach</dt><dd>${num(c.reach)}</dd>
        <dt>Engagements</dt><dd>${num(engagementsOf(c))} — ${num(c.likes)} likes · ${num(c.comments)} comments · ${num(c.shares)} shares · ${num(c.saves)} saves</dd>
        <dt>Profile visits</dt><dd>${num(c.profileVisits)} · ${num(c.followsGained)} follows · ${num(c.linkClicks)} link clicks</dd>
        <dt>Viral score</dt><dd>${viralScore(p).toFixed(1)}× baseline</dd>
        <dt>Top countries</dt><dd>${c.topCountries.map((x) => `<span class="tag">${x}</span>`).join(' ')}</dd>
      </dl>` : ''}
  `);
  const bankWrap = $('#pdBankWrap');
  $('#pdPayMode').addEventListener('change', () => {
    bankWrap.style.display = $('#pdPayMode').value === 'none' ? 'none' : '';
  });
  /* the field holds a mask until someone asks for the real thing, so an
     account number is not sitting on screen behind whoever walks past */
  $('#pdReveal').addEventListener('click', () => {
    const f = $('#pdAccNo');
    if (f.dataset.masked === '1') {
      f.value = (cr.payout && cr.payout.number) || '';
      f.dataset.masked = '0';
      $('#pdReveal').textContent = 'Hide';
    } else {
      f.value = maskAccount((cr.payout && cr.payout.number) || '');
      f.dataset.masked = '1';
      $('#pdReveal').textContent = 'Reveal';
    }
  });

  /* clearing hands the row back to whatever the form says, rather than
     leaving it stranded on a date nobody chose */
  const visitClear = $('#pdVisitClear');
  if (visitClear) visitClear.addEventListener('click', () => {
    $('#pdVisitDate').value = ''; $('#pdVisitTime').value = '';
  });
  const unpin = $('#pdUnpin');
  if (unpin) unpin.addEventListener('click', () => {
    delete p.pinnedCampaign;
    closeDrawer(); notify();
    toast('Unpinned — the next Notion sync decides where this row lives');
  });

  const toBooking = $('#pdToBooking');
  if (toBooking) toBooking.addEventListener('click', () => {
    closeDrawer();
    location.hash = '#/campaigns/' + p.campaignId + '/booking';
  });
  /* the override, from the row somebody is actually looking at */
  const moveBooking = $('#pdMoveBooking');
  if (moveBooking) moveBooking.addEventListener('click', async () => {
    const cp = byCampaign[p.campaignId];
    if (!cp) return;
    moveBooking.disabled = true; moveBooking.textContent = 'Loading…';
    try {
      await loadBooking(p.campaignId, true);
      if (BOOKING.error) throw new Error(BOOKING.error);
      const bk = (BOOKING.bookings || []).find((b) => b._id === p.bookingId)
        || (BOOKING.bookings || []).find((b) => String(b.participantId) === String(p.id));
      if (!bk) throw new Error('That booking is no longer there — reload the Booking tab.');
      openStaffMove(cp, bk._id);
    } catch (err) {
      toast(err.message);
      moveBooking.disabled = false; moveBooking.textContent = 'Move this booking';
    }
  });
  const inviteBtn = $('#pdInvite');
  if (inviteBtn) inviteBtn.addEventListener('click', () => {
    const cp = byCampaign[p.campaignId];
    if (cp) inviteParticipantToBook(cp, p);
  });

  $('#pdSave').addEventListener('click', () => {
    p.note = $('#pdNote').value;
    p.remark = $('#pdRemark').value.trim();
    p.headcount = $('#pdHeadcount').value.trim();
    cr.gender = $('#pdGender').value;

    /* The parcel. Kept on the row the question is about, and allowed to
       move the stage forward the same way the stage already sets
       shippedAt — so the board and the tracking number cannot disagree
       about whether the product went out. */
    if ($('#pdCarrier')) {
      const carrier = $('#pdCarrier').value.trim();
      const tracking = $('#pdTracking').value.trim();
      let sent = $('#pdShippedAt').value;
      const arrived = $('#pdDeliveredAt').value;
      if (arrived && !sent) sent = arrived;      /* it cannot arrive without leaving */
      const ship = Object.assign({}, p.shipment);
      if (carrier) ship.carrier = carrier; else delete ship.carrier;
      if (tracking) ship.tracking = tracking; else delete ship.tracking;
      if (arrived) ship.deliveredAt = arrived; else delete ship.deliveredAt;
      if (Object.keys(ship).length) p.shipment = ship; else delete p.shipment;
      if (sent) p.shippedAt = sent; else delete p.shippedAt;
      if (sent && STAGE_IDX[p.stage] < STAGE_IDX.shipped && p.stage !== 'dropped') moveStage(p, 'shipped');
    }

    /* The confirmed slot is only ever set here, and the sync never writes
       it, so it survives every later import. Storing '' rather than
       deleting keeps the row's shape stable for the Sheet export. */
    /* A booked row has no date inputs — its time belongs to the booking,
       and applyBookingSlots() on the server would put back anything set
       here anyway. Leaving it alone is the honest version of that. */
    {
      const sn = $('#pdStoreName').value.trim();
      if (sn) p.storeName = sn; else delete p.storeName;
    }
    if (!p.bookingId) {
      const slot = joinSlot($('#pdVisitDate').value, $('#pdVisitTime').value);
      if (slot !== (p.confirmedVisitAt || '')) {
        if (slot) p.confirmedVisitAt = slot; else delete p.confirmedVisitAt;
      }
    }

    /* Moving pins the row. Without the pin the next sync of the campaign
       whose Notion form this row came from would pull it straight back,
       and the move would look like it silently failed. */
    const toCampaign = $('#pdCampaign').value;
    if (toCampaign && toCampaign !== p.campaignId && byCampaign[toCampaign]) {
      p.campaignId = toCampaign;
      if (p.notionPageId) p.pinnedCampaign = true;
      recomputeCreatorStats();
    }

    const mode = $('#pdPayMode').value;
    p.payment = {
      mode,
      status: $('#pdPayStatus').value,
      amount: +$('#pdPayAmount').value || 0,
      paidAt: $('#pdPaidAt').value || ''
    };
    if (mode !== 'none') {
      const acc = $('#pdAccNo');
      cr.payout = Object.assign({}, cr.payout, {
        bank: $('#pdBank').value.trim(),
        name: $('#pdAccName').value.trim()
      });
      /* only overwrite the number when it was actually revealed and edited —
         saving while masked must not store the mask over the real value */
      if (acc.dataset.masked === '0') cr.payout.number = acc.value.trim();
    }

    const url = $('#pdContentUrl').value.trim();
    if (url) setContentUrl(p, cr, url);
    else if (p.content && !p.content.views) detachContent(p);

    if ($('#pdStage').value !== p.stage) moveStage(p, $('#pdStage').value);
    closeDrawer(); notify(); toast('Saved');
  });
  $('#pdMsg').addEventListener('click', () => { closeDrawer(); location.hash = `#/messages/${cp.id}/outreach`; });
}
/* ============================================================
   CAMPAIGN TAB — CONTENT REVIEW
   ============================================================ */
export const REVISION_TYPES = ['Video', 'Subtitles / ratio', 'Audio', 'Edit', 'Caption', 'Tags & mentions', 'Timing'];

export function contentTab(mount, cp) {
  const ps = partsOf(cp.id).filter((p) => p.content);
  const pending = ps.filter((p) => p.stage === 'submitted' || p.stage === 'review');
  const live = ps.filter((p) => p.stage === 'live');

  mount.innerHTML = `
    <div class="grid g4" style="margin-bottom:16px;">
      ${statCard('Awaiting review', pending.length, { foot: pending.length ? 'oldest ' + daysAgo(pending.map((p) => p.content.submittedAt).sort()[0]) : 'all clear' })}
      ${statCard('Live posts', live.length)}
      ${statCard('Revisions requested', ps.reduce((a, p) => a + p.revisions, 0))}
      ${statCard('Avg. turnaround', ps.length ? (ps.reduce((a, p) => a + (p.shippedAt && p.content.submittedAt ? (new Date(p.content.submittedAt) - new Date(p.shippedAt)) / DAY : 0), 0) / ps.length).toFixed(1) + ' d' : '—', { foot: 'ship → draft in' })}
    </div>

    ${pending.length ? `<div class="sec-title">Review queue</div><div id="reviewQ" style="display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;margin-bottom:6px"></div>` : ''}
    <div class="sec-title">All content (${ps.length})</div>
    <div class="card" style="padding:0"><div class="tbl-wrap" style="max-height:${pending.length ? 34 : 62}vh;min-height:190px;overflow-y:auto" id="contentTbl"></div></div>
  `;

  if (pending.length) {
    $('#reviewQ').innerHTML = pending.map((p) => {
      const cr = byCreator[p.creatorId], c = p.content;
      return `<div class="card tight" style="flex:0 0 230px">
        <div style="aspect-ratio:16/6;border-radius:8px;background:linear-gradient(140deg, ${c.thumbTint}33, ${c.thumbTint}11);display:grid;place-items:center;color:${c.thumbTint};font-size:20px;margin-bottom:10px;">▶</div>
        <div class="who" style="margin-bottom:8px">${avatarHtml(cr.handle)}<div><div class="h">${esc(cr.handle)}</div><div class="s">${esc(c.format)} · submitted ${daysAgo(c.submittedAt)}</div></div></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">${stagePill(p.stage)}${p.revisions ? `<span class="pill yellow">rev ${p.revisions}</span>` : ''}</div>
        <div style="display:flex;gap:6px;">
          <button class="btn primary xs" data-approve="${p.id}">Approve</button>
          <button class="btn xs" data-revise="${p.id}">Request revision</button>
        </div>
      </div>`;
    }).join('');
    $$('[data-approve]', mount).forEach((b) => b.addEventListener('click', () => {
      const p = DB.participants.find((x) => x.id === b.dataset.approve);
      p.stage = 'live'; p.content.postedAt = iso(TODAY); p.content.curve = viewCurve(p.content.views || byCreator[p.creatorId].avgViews, 3, false);
      toast('Approved — moved to Live'); notify();
    }));
    $$('[data-revise]', mount).forEach((b) => b.addEventListener('click', () => openRevision(b.dataset.revise)));
  }

  $('#contentTbl').innerHTML = ps.length ? `<table class="tbl"><thead><tr>
      <th>Creator</th><th>Format</th><th>Stage</th><th>Posted</th><th class="num">Views</th><th class="num">Organic</th>
      <th class="num">Likes</th><th class="num">Comments</th><th class="num">Saves</th><th class="num">ER</th><th class="num">Viral</th><th></th>
    </tr></thead><tbody>${ps.map((p) => {
      const cr = byCreator[p.creatorId], c = p.content, v = viralScore(p);
      return `<tr>
        <td>${whoHtml(cr)}</td>
        <td><span class="tag">${esc(c.format)}</span>${c.boosted ? ' <span class="pill yellow">Ad</span>' : ''}</td>
        <td>${stagePill(p.stage)}</td>
        <td>${c.postedAt ? dLabel(c.postedAt) : '—'}</td>
        <td class="num">${c.views ? num(c.views) : '—'}</td>
        <td class="num">${c.views ? pct(c.organicViews / c.views, 0) : '—'}</td>
        <td class="num">${num(c.likes)}</td><td class="num">${num(c.comments)}</td><td class="num">${num(c.saves)}</td>
        <td class="num">${c.views ? pct(engagementsOf(c) / c.views) : '—'}</td>
        <td class="num" style="color:${v >= 6 ? 'var(--good)' : v >= 3 ? 'var(--warning)' : 'var(--text-2)'}">${v ? v.toFixed(1) + '×' : '—'}</td>
        <td><button class="btn xs" onclick="showParticipant('${p.id}')">Open</button></td>
      </tr>`;
    }).join('')}</tbody></table>` : `<div class="empty">No content submitted yet.</div>`;
}

export function openRevision(pid) {
  const p = DB.participants.find((x) => x.id === pid);
  const cr = byCreator[p.creatorId], cp = byCampaign[p.campaignId];
  openDrawer('Request revision', `
    <div class="who" style="margin-bottom:16px">${avatarHtml(cr.handle, true)}<div><div class="h" style="font-size:15px">${esc(cr.handle)}</div><div class="s">${esc(cp.brand)} · ${esc(p.content.format)}</div></div></div>
    <div class="field"><label>What needs to change</label>
      <div class="chips" id="revTypes">${REVISION_TYPES.map((t) => `<button class="chip" data-t="${t}">${t}</button>`).join('')}</div></div>
    <div class="field"><label>Timestamp (optional)</label><input type="text" id="revTime" placeholder="e.g. 00:04 – 00:09"/></div>
    <div class="field"><label>Details</label><textarea id="revNote" placeholder="Be specific — the creator sees this verbatim."></textarea></div>
    <div class="field"><label>Message to send</label><div class="msg-out" id="revPreview"></div></div>
    <div style="display:flex;gap:8px">
      <button class="btn primary" id="revSend">Log revision &amp; copy message</button>
      <button class="btn" onclick="closeDrawer()">Cancel</button>
    </div>
  `);
  const chosen = new Set();
  const build = () => {
    const list = [...chosen];
    const txt = `Hi ${cr.handle.replace('@', '')}! Thank you so much for the ${p.content.format.toLowerCase()} — it looks great. Before it goes live we have a small revision request from ${cp.brand}:\n\n` +
      (list.length ? list.map((t) => `• ${t}`).join('\n') + '\n\n' : '') +
      ($('#revTime').value ? `Timestamp: ${$('#revTime').value}\n` : '') +
      ($('#revNote').value ? `${$('#revNote').value}\n` : '') +
      `\nCould you send the updated version within 2 days? Let me know if anything is unclear — happy to jump on a quick call.\n\nThank you!\nVIVELY`;
    $('#revPreview').textContent = txt;
    return txt;
  };
  $$('#revTypes .chip').forEach((c) => c.addEventListener('click', () => {
    c.classList.toggle('on');
    chosen.has(c.dataset.t) ? chosen.delete(c.dataset.t) : chosen.add(c.dataset.t);
    build();
  }));
  ['revTime', 'revNote'].forEach((id) => $('#' + id).addEventListener('input', build));
  build();
  $('#revSend').addEventListener('click', () => {
    p.revisions++; p.stage = 'review';
    copyText(build(), 'Revision request');
    closeDrawer(); notify();
  });
}
/* ============================================================
   ANALYTICS — campaign tabs + cross-campaign section
   ============================================================ */
export function costCards(s) {
  return `<div class="grid g4" style="margin-bottom:16px;">
    ${statCard('CPM', s.reach ? money2(s.cpm) : '—', { hint: 'Cost per 1,000 people reached.', foot: 'per 1,000 reached' })}
    ${statCard('CPV', s.views ? money2(s.cpv) : '—', { hint: 'Cost per view.', foot: 'per view' })}
    ${statCard('CPE', s.eng ? money2(s.cpe) : '—', { hint: 'Cost per engagement.', foot: 'per engagement' })}
    ${statCard('CPI', s.confirmed ? wonK(s.cpi) : '—', { hint: 'Cost per influencer.', foot: 'per confirmed creator' })}
  </div>`;
}

/* ------------------------- campaign · performance ------------------------- */
export function campaignPerformanceTab(mount, cp) {
  const s = campaignStats(cp);
  const live = liveOf(cp.id);
  if (!live.length) { mount.innerHTML = `<div class="empty">No live content yet — performance appears once posts go live.</div>`; return; }

  const days = Math.min(60, Math.max(7, Math.round((TODAY - new Date(cp.start)) / DAY)));
  const ds = dailySeries([cp], days);

  mount.innerHTML = `
    ${costCards(s)}
    <div class="grid g-2-1">
      <div class="card">
        <div class="card-head"><h3>Views since campaign start</h3></div>
        <p class="card-sub">Daily incremental views across every live post in this campaign.</p>
        <div id="caTrend"></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Organic vs paid</h3></div>
        <div id="caSplit" style="margin-top:10px"></div>
        <div class="divider"></div>
        <div class="card-head"><h3>Engagement mix</h3></div>
        <div id="caMix" style="margin-top:10px"></div>
      </div>
    </div>`;

  lineChart($('#caTrend'), { labels: ds.labels, series: [{ name: 'Views', values: ds.views, area: true }], height: fitHeight(500, 220) });
  splitBar($('#caSplit'), [
    { label: 'Organic', value: s.organicViews, color: 'var(--s1)' },
    { label: 'Paid / boosted', value: s.paidViews, color: 'var(--s2)' }
  ]);
  splitBar($('#caMix'), ['likes', 'comments', 'shares', 'saves'].map((k, i) => ({
    label: k[0].toUpperCase() + k.slice(1),
    value: live.reduce((a, p) => a + p.content[k], 0),
    color: SERIES_HEX[[2, 4, 3, 6][i]]
  })));
}

/* -------------------------- campaign · creators -------------------------- */
export function campaignCreatorsTab(mount, cp) {
  const live = liveOf(cp.id);
  if (!live.length) { mount.innerHTML = `<div class="empty">No live content yet.</div>`; return; }

  mount.innerHTML = `
    <div class="grid g2" style="margin-bottom:16px;">
      <div class="card"><div class="card-head"><h3>Views by creator</h3></div>
        <p class="card-sub">Top 8 by total views.</p><div id="caByCreator"></div></div>
      <div class="card"><div class="card-head"><h3>Cost efficiency by tier</h3></div>
        <p class="card-sub">Where the budget actually bought reach.</p><div class="tbl-wrap" id="caTier" style="margin-top:10px"></div></div>
    </div>
    <div class="card"><div class="card-head"><h3>Viral leaderboard</h3></div>
      <p class="card-sub">Views ÷ that creator's own average, weighted by shares and saves. 1.0× is normal for them.</p>
      <div class="tbl-wrap" style="max-height:28vh;min-height:170px;overflow-y:auto" id="caViral"></div></div>`;

  barsH($('#caByCreator'), live.map((p) => ({ label: byCreator[p.creatorId].handle, value: p.content.views, color: 'var(--s1)' }))
    .sort((a, b) => b.value - a.value).slice(0, 8), { labelHead: 'Creator', valueHead: 'Views' });

  const tierRows = ['nano', 'micro', 'mid', 'macro'].map((t) => {
    const ps = live.filter((p) => byCreator[p.creatorId].tier === t);
    if (!ps.length) return null;
    const views = ps.reduce((a, p) => a + p.content.views, 0);
    const reach = ps.reduce((a, p) => a + p.content.reach, 0);
    const eng = ps.reduce((a, p) => a + engagementsOf(p.content), 0);
    const spend = ps.length * cp.productCostPer + ps.reduce((a, p) => a + p.fee, 0);
    return [t[0].toUpperCase() + t.slice(1), ps.length, kmb(views), pct(eng / (views || 1)),
            money2(reach ? spend / reach * 1000 : 0), money2(views ? spend / views : 0)];
  }).filter(Boolean);
  $('#caTier').innerHTML = `<table class="tbl"><thead><tr><th>Tier</th><th class="num">Posts</th><th class="num">Views</th><th class="num">ER</th><th class="num">CPM</th><th class="num">CPV</th></tr></thead>
    <tbody>${tierRows.map((r) => `<tr>${r.map((c, i) => `<td${i ? ' class="num"' : ' class="strong"'}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

  const viral = live.map((p) => ({ p, v: viralScore(p) })).sort((a, b) => b.v - a.v);
  $('#caViral').innerHTML = `<table class="tbl"><thead><tr><th>Creator</th><th class="num">Views</th><th class="num">vs baseline</th><th class="num">Comments</th><th class="num">Share+save rate</th><th class="num">Score</th></tr></thead>
    <tbody>${viral.map(({ p, v }) => {
      const cr = byCreator[p.creatorId], c = p.content;
      return `<tr class="clickable" onclick="showParticipant('${p.id}')">
        <td>${whoHtml(cr)}</td><td class="num">${num(c.views)}</td>
        <td class="num">${(c.views / (cr.avgViews || 1)).toFixed(1)}×</td>
        <td class="num">${num(c.comments)}</td>
        <td class="num">${pct((c.shares + c.saves) / (c.views || 1), 2)}</td>
        <td class="num" style="color:${v >= 5 ? 'var(--good)' : v >= 3 ? 'var(--warning)' : 'var(--text-2)'};font-weight:500">${v.toFixed(1)}</td></tr>`;
    }).join('')}</tbody></table>`;
}
