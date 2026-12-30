/* Staff dashboard. Brand decisions are a read-only overlay on the staff roster. */
/* visit-order:begin (research/pm-next/295; the same text sits in client.html because the brand page loads no outside script)
   Order per-creator visit rows so nobody who booked is missed: upcoming visits first, nearest first; then visits already
   past, most recent first; then people with no valid date (not booked yet), in the order they came. Times are Korea time
   and are compared as real instants, never as strings. Equal times fall back to the handle (case-insensitive), then to the
   original position. Pure: returns a new array, the rows themselves are untouched. */
function vivelyVisitOrder(items, slotOf, handleOf, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now(), KST = 9 * 3600000, DAY = 86400000;
  const read = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](?:(\d{1,2}):(\d{2}))?)?/.exec(String(v == null ? '' : v).trim());
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3], hasTime = m[4] !== undefined, h = hasTime ? +m[4] : 0, mi = hasTime ? +m[5] : 0;
    const t = Date.UTC(y, mo - 1, d, h, mi), c = new Date(t);
    if (mo < 1 || mo > 12 || h > 23 || mi > 59 || c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) return null;
    return { t, past: hasTime ? t - KST < now : t - KST + DAY <= now };
  };
  const key = (it) => String((handleOf ? handleOf(it) : '') || '').replace(/^@/, '').trim().toLowerCase();
  return (items || []).map((it, i) => ({ it, i, k: key(it), v: read(slotOf(it)) })).sort((a, b) => {
    const ga = a.v ? (a.v.past ? 1 : 0) : 2, gb = b.v ? (b.v.past ? 1 : 0) : 2;
    if (ga !== gb) return ga - gb;
    if (ga !== 2 && a.v.t !== b.v.t) return ga === 0 ? a.v.t - b.v.t : b.v.t - a.v.t;
    if (ga !== 2 && a.k !== b.k) return a.k < b.k ? -1 : 1;
    return a.i - b.i;
  }).map((x) => x.it);
}
/* visit-order:end */
const campaignUI = (() => {
  const snapshots = new Map(), listings = new Map(), cards = new Map(), overPicks = new Map();
  /* A /summary answer that left before a save and arrives after it is older than what the person just saved:
     taking it put the old time back on the screen. Every local save bumps a counter per campaign; a read remembers
     the counter when it starts and is dropped if the counter has moved. */
  const saveSeq = new Map();
  const beginRead = id => saveSeq.get(id) || 0;
  function noteSaved(id, handle, slot, state) {
    saveSeq.set(id, beginRead(id) + 1);
    const snap = snapshots.get(id);
    if (!snap) return;
    const key = normHandle(handle), same = x => normHandle(x.handle) === key;
    ((snap.selection && snap.selection.decisions) || []).filter(same).forEach(d => {
      if (slot) { d.slot = slot; d.slotBy = 'staff'; if (state !== d.slotState) d.slotAnsweredAt = null; d.slotState = state || ''; d.slotProposed = ''; d.slotProposedAt = null; }
      else { d.slot = ''; delete d.slotBy; d.slotState = ''; d.slotProposed = ''; d.slotAnsweredAt = null; }
    });
    snap.booked = (snap.booked || []).filter(x => !same(x));
    if (slot) snap.booked.push({ handle: String(handle).replace(/^@/, ''), visitDate: slot.slice(0, 10), visitTime: slot.slice(11, 16) });
  }
  function acceptSummary(id, data, startedSeq) {
    if (beginRead(id) !== startedSeq) return false;
    snapshots.set(id, data);
    return true;
  }
  const stages = {outreach:'Recruiting', production:'On-going', live:'Reporting', wrapped:'Closed'};
  const linked = cp => !!cp.websiteCampaignId || cp.source === 'website';
  const kst = () => new Date(Date.now()+9*3600000).toISOString().slice(0,10);
  const shift = (date,n) => new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10);
  const identity = value => String(value||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  /* Campaign cards ask for participants repeatedly (status, accepted,
     uploads and totals). Scanning every participant for each card made a
     large workspace feel frozen. Build lookup maps once at render time. */
  let participantIndex = new Map(), socialIndex = new Map();
  function prepare() {
    participantIndex = new Map(); socialIndex = new Map();
    const add = (map, key, value) => {
      if (!key) return;
      let rows = map.get(key);
      if (!rows) map.set(key, rows = []);
      rows.push(value);
    };
    (DB.participants || []).forEach(p => {
      [p.campaignId, p.campaign_id].map(x => String(x || '').trim()).filter(Boolean)
        .forEach(x => add(participantIndex, 'id:' + x, p));
      [p.campaignId, p.campaignName, p.campaign, p.notionCampaignName, p.campaignTitle]
        .map(identity).filter(Boolean).forEach(x => add(participantIndex, 'name:' + x, p));
      const slug = identity(p.campaignSlug);
      if (slug) add(participantIndex, 'slug:' + slug, p);
    });
    (DB.socialContent || []).forEach(c => add(socialIndex, String(c.campaignId || ''), c));
  }
  function indexedRows(map, keys) {
    const found = new Set(), rows = [];
    keys.forEach(key => (map.get(key) || []).forEach(row => {
      if (!found.has(row)) { found.add(row); rows.push(row); }
    }));
    return rows;
  }
  function campaignParts(cp){
    const ids=[cp.id,cp.slug,cp.campaignId,cp.notionCampaignId,cp.excelCampaignId]
      .map(x=>String(x||'').trim()).filter(Boolean).map(x=>'id:'+x);
    const names=[cp.name,cp.campaignName,cp.notionName,cp.title].map(identity).filter(Boolean).map(x=>'name:'+x);
    const slug=identity(cp.slug);
    if(slug) ids.push('slug:'+slug);
    return indexedRows(participantIndex, ids.concat(names));
  }
  const campaignSocial = cp => socialIndex.get(String(cp.id || '')) || [];
  function creatorFor(p){
    const byId=byCreator[p?.creatorId||p?.creator_id];if(byId)return byId;
    const h=normHandle(p?.instagram||p?.handle||p?.username||p?.instagramHandle);
    return h?DB.creators.find(c=>normHandle(c.handle)===h)||{}:{};
  }
  const participantHandle = p => creatorFor(p)?.handle || p?.instagram || p?.handle || p?.username || p?.instagramHandle || '';
  function normalizeVisit(value){
    const s=String(value||'').trim();if(!s)return '';
    const m=s.match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/);
    if(m&&!/(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(s))return `${m[1]}T${m[2]}`;
    const d=new Date(s);if(Number.isNaN(+d))return '';
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(d);
    const get=k=>parts.find(x=>x.type===k)?.value||'';return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  }
  const participantSlot = p => normalizeVisit(p?.confirmedVisitAt||p?.visitAt||p?.visitDateTime||p?.visitDate&&`${p.visitDate} ${p.visitTime||''}`||'');
  function importedDecision(p){
    const raw=String(p?.importedStatus||p?.status||'').trim().toLowerCase();
    if(/brand\s*reject|reject|declin|withdraw|cancel|no\s*show|ghost/.test(raw)||p?.stage==='dropped')return 'rejected';
    if(/vively\s*confirm|brand\s*accept|accepted|confirmed|confirmation sent|shipped|booked|visited|waiting upload|uploaded|posted|in review|live/.test(raw))return 'accepted';
    return (STAGE_IDX[p?.stage]??-1)>=STAGE_IDX.confirmed?'accepted':'';
  }
  function sourceOf(cp){
    const raw=String(cp?.source||'').trim().toLowerCase();
    if(raw.includes('notion'))return 'notion';
    if(raw==='excel'||raw.includes('excel')||raw.includes('workbook'))return 'excel';
    if(raw==='website'||raw.includes('website'))return 'website';
    /* A Website campaign ID can be present only to power the brand portal.
       When the campaign also has a Notion database, Notion owns the roster
       unless the campaign explicitly declares another source. */
    if(cp?.notionDatabaseId||cp?.notionMapping||cp?.notionAutoLinked)return 'notion';
    if(cp?.workbook||/\.(?:csv|xlsx|xls)$/i.test(cp?.importedFrom||''))return 'excel';
    if(cp?.websiteCampaignId)return 'website';
    if(cp?.notionPageId)return 'notion';
    return 'website';
  }
  function filterCampaigns(items,tab='all',source='all',category=''){
    return items.filter(cp=>{
      const state=stage(cp);
      const statusMatch=tab==='all'||tab==='calendar'?true:tab==='wrapped'?state==='wrapped':tab==='recruiting'?state==='outreach':state==='production';
      return statusMatch&&(source==='all'||sourceOf(cp)===source)&&(!category||String(cp.category||'').trim()===category);
    });
  }
  const uploaded = p => !!(p.stage!=='dropped' && !/brand\s*reject|reject|declin|withdraw|cancel|no\s*show|ghost/i.test(String(p.importedStatus||p.status||'')) &&
    (/uploaded|updated|posted|live|in review/i.test(String(p.importedStatus||p.status||'')) || p.content && (p.stage==='live' || p.content.postedAt || p.content.publishedAt || p.content.url || p.content.postUrl)));
  const handle = p => normHandle(participantHandle(p));
  const picks = cp => snapshots.get(cp.id)?.selection?.decisions || [];
  const accepted = cp => {
    const rows=new Map((cards.get(cp.id)||picks(cp).filter(a=>a.choice==='accept')).map(a=>[normHandle(a.handle),a]));
    campaignParts(cp).forEach(p=>{const h=participantHandle(p),key=normHandle(h);if(!key)return;
      if(p.adminDecision==='applied'||p.adminDecision==='rejected'||importedDecision(p)==='rejected'||p.attendance==='cancelled')rows.delete(key);
      else if(importedDecision(p)==='accepted'&&!rows.has(key))rows.set(key,{handle:h});
    });
    return [...rows.values()];
  };
  function pending(cp) {
    const done = new Set(campaignParts(cp).filter(uploaded).map(handle).filter(Boolean));
    campaignSocial(cp).filter(c=>!!(c.postUrl||c.url)).forEach(c=>{
      const cr=byCreator[c.creatorId],h=normHandle(c.username||cr?.handle||'');if(h)done.add(h);
    });
    return accepted(cp).filter(a => !done.has(normHandle(a.handle)));
  }
  function isAccepted(cp,p){
    const h=normHandle(participantHandle(p));
    return !!h && accepted(cp).some(a=>normHandle(a.handle)===h);
  }
  function readyForReport(cp) {
    if (accepted(cp).length) return !pending(cp).length;
    if (linked(cp) || picks(cp).length) return false;
    const confirmed = campaignParts(cp).filter(p => importedDecision(p)==='accepted' && p.stage!=='dropped');
    return confirmed.length>0 && confirmed.every(uploaded);
  }
  function totals(cp) {
    const posts=campaignParts(cp).filter(uploaded).map(p=>p.content).filter(Boolean);
    campaignSocial(cp).filter(c=>!!(c.postUrl||c.url)).forEach(c=>posts.push(c));
    const seen=new Set();
    const unique=posts.filter(p=>{const key=p.id||p.platformPostId||p.postUrl||p.url;if(!key||seen.has(key))return false;seen.add(key);return true;});
    const sum=k=>unique.reduce((n,p)=>n+(Number(p[k])||0),0);
    const rates=unique.map(p=>Number(p.postEr)).filter(Number.isFinite);
    const views=sum('views');
    const er=rates.length ? rates.reduce((a,b)=>a+b,0)/rates.length/100 : null;
    return {posts:unique,sum,views,er};
  }
  function stage(cp) {
    if (cp.manualStage && Object.hasOwn(stages,cp.manualStage)) return cp.manualStage;
    if (cp.status==='wrapped' || cp.reportSentAt) return 'wrapped';
    const web = listings.get(cp.websiteCampaignId);
    if (web && web.isActive!==false && !web.paused && (web.live || web.status==='published') &&
        !['application_closed','in_progress','completed'].includes(web.status) && (!web.deadline || web.deadline>=kst()) &&
        !(web.spots && web.applicants>=web.spots)) return 'outreach';
    if (cp.reportGeneratedAt && readyForReport(cp)) return 'live';
    if (web || accepted(cp).length) return 'production';
    return ['planning','outreach'].includes(cp.status)?'outreach':'production';
  }
  function options(cp) {
    return '<option value="">Auto · '+stages[stage({...cp,status:cp.autoStage || cp.status,manualStage:''})]+'</option>'+
      Object.entries(stages).map(([id,title])=>`<option value="${id}" ${cp.manualStage===id?'selected':''}>${title}</option>`).join('');
  }
  function setStage(cp,value) {
    if(value && value!=='wrapped') delete cp.reportSentAt;
    if (value) { if(!cp.manualStage)cp.autoStage=cp.status; cp.manualStage=value; cp.status=value; }
    else if (cp.manualStage) { delete cp.manualStage; cp.status=cp.autoStage || 'production';delete cp.reportSentAt; }
  }
  async function api(url,body) {
    const res=await fetch(url,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const data=await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || 'Could not load campaign');
    return data;
  }
  const base=cp=>'/api/campaign-dash/'+encodeURIComponent(cp.id);
  async function loadListings(fresh=false) {
    const next=new Map();
    for(let page=1; ;page++) {
      const {data}=await api('/api/website/campaigns?pageSize=50&page='+page+'&sort=created_desc'+(fresh?'&fresh=1':''));
      data.items.forEach(row=>next.set(row.id,row));
      if (!(page<data.totalPages) || !data.items.length) break;
    }
    listings.clear();
    next.forEach((value,key)=>listings.set(key,value));
  }
  async function refreshWebsiteCampaigns(){
    await loadListings(true);
    const linkedCampaigns=DB.campaigns.filter(cp=>cp.websiteCampaignId);
    const results=[];
    for(const cp of linkedCampaigns){
      try{results.push({campaign:cp,ok:true,data:await api(base(cp)+'/applicants/refresh',{withRows:false})});}
      catch(error){results.push({campaign:cp,ok:false,error:error.message||'Could not refresh website campaign'});}
    }
    try{
      const {items}=await api('/api/campaign-dash/cards/accepted');
      cards.clear();overPicks.clear();items.forEach(row=>{cards.set(row.id,(row.handles||[]).map(handle=>({handle})));if(row.overPick)overPicks.set(row.id,row.overPick);});
    }catch(error){results.push({ok:false,error:error.message||'Could not refresh brand selections'});}
    return results;
  }
  function card(cp) {
    const web=listings.get(cp.websiteCampaignId), s=totals(cp), count=accepted(cp).length;
    const loaded=cards.has(cp.id) || !!snapshots.get(cp.id)?.selection;
    const name=web?.title || cp.name || cp.brand;
    const source=sourceOf(cp),sourceText={notion:'Notion',excel:'Excel',website:'Website'}[source];
    const sourceIcon={notion:'N',excel:'▤',website:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.7 5.5 3.7 9s-1.2 6.5-3.7 9c-2.5-2.5-3.7-5.5-3.7-9S9.5 5.5 12 3z"/></svg>'}[source];
    return `<article class="card cv-card">
      <div class="cv-flex"><div class="cp-card-meta"><small>${esc(web?.category || cp.category || 'Other')}</small><span class="cp-source-badge ${source}" aria-label="Source: ${sourceText}"><span class="cp-source-icon cp-icon-${source}" aria-hidden="true">${sourceIcon}</span>${sourceText}</span></div>${statusPill(stage(cp))}</div>
      <h3><a class="card-link" href="#/campaigns/${esc(cp.id)}/overview">${esc(name)}</a></h3>
      <div class="cv-sub">${esc(web?.brand || cp.brand)} · ${esc(cp.kind)}</div>
      <div class="cv-flex"><span>${esc(cp.start || '—')} – ${esc(cp.end || '—')}</span><span><a class="btn xs" href="#/campaigns/${esc(cp.id)}/booking">Visit schedule</a> <button class="btn xs" data-edit-cp="${esc(cp.id)}">Edit</button></span></div>
      <div class="cv-flex"><span>Brand confirmed</span><strong>${loaded?count:'—'} / ${web?.spots || Number(cp.targetCreators)||0}</strong></div>
      ${overPicks.has(cp.id)?`<div class="cv-flex"><a class="pill yellow" style="font-variant-numeric:tabular-nums" href="/campaign/${encodeURIComponent(cp.id)}#creators">Brand over-picked: ${Number(overPicks.get(cp.id).accept)} of ${Number(overPicks.get(cp.id).headcount)} (+${Number(overPicks.get(cp.id).over)})</a></div>`:''}
      <div class="bar"><i style="width:${Math.min(100,count*100/(web?.spots || Number(cp.targetCreators)||1))}%"></i></div>
      <div class="cv-metrics">${[['Views',kmb(s.views)],['ER',s.er!=null?pct(s.er,2):s.views?pct((s.sum('likes')+s.sum('comments')+s.sum('shares')+s.sum('saves'))/s.views,2):'—'],['Waiting upload',loaded?pending(cp).length:'—']].map(([l,v])=>`<div><small>${l}</small><b>${v}</b></div>`).join('')}</div>
    </article>`;
  }
  function grid(el,list) {
    el.onclick=e=>{const b=e.target.closest('[data-edit-cp]');if(b)openEditCampaign(byCampaign[b.dataset.editCp]);};
    const draw=()=>{if(el.isConnected)el.innerHTML=list.map(card).join('') || '<div class="empty">No campaigns in this view.</div>';};
    draw();
    if(list.some(linked)&&!list.every(cp=>!linked(cp)||listings.has(cp.websiteCampaignId)))loadListings().then(draw).catch(()=>{});
    api('/api/campaign-dash/cards/accepted').then(({items})=>{
      if(!el.isConnected)return;
      list.forEach(cp=>cards.set(cp.id,[]));
      overPicks.clear();
      items.forEach(row=>{cards.set(row.id,row.handles.map(handle=>({handle})));if(row.overPick)overPicks.set(row.id,row.overPick);});
      draw();
    }).catch(()=>{cards.clear();draw();});
  }
  function table(labels,rows) {
    return `<div class="tbl-wrap"><table class="tbl"><thead><tr>${labels.map(l=>'<th>'+l+'</th>').join('')}</tr></thead><tbody>${rows.map(row=>'<tr>'+row.map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')}</tbody></table>${rows.length?'':'<div class="empty">No records yet.</div>'}</div>`;
  }
  const ig=h=>/^[\w.]+$/.test(normHandle(h))?`<a target="_blank" rel="noopener noreferrer" href="https://www.instagram.com/${normHandle(h)}/">@${normHandle(h)}</a>`:esc(h);
  const rate=c=>Number.isFinite(c.postEr)?c.postEr/100:c.views?engagementsOf(c)/c.views:null;
  const postLink=c=>/^https?:\/\//i.test(c.postUrl||c.url||'')?`<a href="${esc(c.postUrl||c.url)}" target="_blank" rel="noopener noreferrer">View post ↗</a>`:'—';
  function content(ps) {
    return table(['Name','Instagram','Content link','Views','Likes','Comments','Saved','ER'],ps.map(p=>{
      const cr=byCreator[p.creatorId]||{},c=p.content;
      return [esc(p.fullName||cr.name||cr.fullName||cr.handle),ig(cr.handle),postLink(c),...['views','likes','comments','saves'].map(k=>c[k]==null?'—':num(c[k])),rate(c)==null?'—':pct(rate(c),2)];
    }));
  }
  /* Quiet the shared report (campaign-report.js is also the brand page, so it is tidied here, not there):
     drop the tracked "01 / OVERVIEW" kickers, give the totals an icon chip, and draw the Trends panel as a chart. */
  function polishReport(el) {
    const KEYS=['film','eye','heart','list','trend','check'];
    const run=()=>{
      const r=el.querySelector('.cv-report');
      if(!r)return;
      r.querySelectorAll(':scope > small, .cv-kpis small').forEach(n=>{if(/^\d\d \/ /.test(n.textContent.trim()))n.remove();});
      const tiles=[...r.querySelectorAll('.cv-kpis > div')].filter(d=>d.querySelector(':scope > b'));
      tiles.forEach((d,i)=>{
        if(d.querySelector('.ci'))return;
        const node=[...d.childNodes].find(n=>n.nodeType===3&&n.textContent.trim());
        if(!node)return;
        const label=document.createElement('span');
        label.className='cv-kl';
        label.textContent=node.textContent.trim();
        node.replaceWith(label);
        const k=tiles.length===6?KEYS[i]:null;
        const chip=typeof chipByKey==='function'&&k?chipByKey(k):typeof chipIcon==='function'?chipIcon(label.textContent):'';
        d.insertAdjacentHTML('afterbegin',chip);
      });
      const pressed=[...r.querySelectorAll('nav button')].findIndex(b=>b.getAttribute('aria-pressed')==='true');
      if(pressed===2&&!r.querySelector('.cv-trend')){
        const wrap=r.querySelector('.tbl-wrap');
        const pts=wrap?[...wrap.querySelectorAll('tbody tr')].map(tr=>[...tr.children].map(c=>c.textContent.trim())).map(c=>({d:c[0],v:Number(String(c[1]).replace(/,/g,''))})).filter(p=>/^\d{4}-\d\d-\d\d$/.test(p.d)&&Number.isFinite(p.v)):[];
        const box=document.createElement('div');
        box.className='cv-trend card';
        if(wrap)wrap.before(box);else r.appendChild(box);
        if(pts.length>=2&&typeof lineChart==='function'){
          const h=document.createElement('h3');h.textContent='Views by post date';box.appendChild(h);
          lineChart(box,{labels:pts.map(p=>p.d),series:[{name:'Views',values:pts.map(p=>p.v)}],title:'Views by post date',fit:true,height:200});
        }else{
          box.innerHTML='<p class="cv-trend-empty">A trend needs posts on at least two dates. It fills in as posts go live.</p>';
        }
      }
    };
    new MutationObserver(run).observe(el,{childList:true});
    run();
  }
  function report(el,cp) {
    const entries=totals(cp).posts.map(p=>{
      const c=p.content||p;
      return {...c,handle:byCreator[p.creatorId]?.handle || c.username,url:c.postUrl||c.url,date:String(c.postedAt||c.publishedAt||'').slice(0,10)};
    });
    campaignReport(el,cp.name||cp.brand,entries,{
      refresh:render, error:toast,
      async share(){
        const result=await api(base(cp)+'/report',{});
        const url=new URL(result.path,location.origin).href;
        if(result.count!==entries.length && !confirm(`The brand report includes ${result.count} published posts from saved data. This dashboard shows ${entries.length}. Copy the brand link?`))return;
        if(await copyText(url,'Korean report link (valid for 30 days)')) {
          cp.reportGeneratedAt=new Date().toISOString();
          persist();
          const status=document.getElementById('cpStatus');
          if(status && el.isConnected)status.innerHTML=options(cp);
        }else prompt('Copy the report link',url);
      },
      printed(){if(confirm('Was the report generated successfully?')){cp.reportGeneratedAt=new Date().toISOString();render();}},
      sent(){if(confirm('Have you already sent the report to the brand?')){cp.reportSentAt=new Date().toISOString();setStage(cp,'wrapped');render();}}
    });
    polishReport(el);
  }

  // Keep applicant contact data scoped to this tab. The brand portal receives only the shortlist.
  function applicants(cp,extra) {
    const local=campaignParts(cp), rows=[], used=new Set();
    const decisions=picks(cp);
    const booked=snapshots.get(cp.id)?.booked || [];
    function add(a,p,decision) {
      const cr=creatorFor(p)||{};
      const h=a?.instagram || cr.handle || p?.instagram || p?.handle || decision?.handle || '';
      const key=normHandle(h);
      const matches=x=>key && normHandle(x.handle)===key;
      const pick=p?.adminDecision?null:(decision || decisions.find(matches));
      const booking=booked.find(matches);
      const status=String(p?.adminDecision ? (p.importedStatus || p.adminDecision) : a?.status || p?.importedStatus || p?.stage || '').toLowerCase();
      const hasUpload=/\b(uploaded|posted|live)\b/.test(status)||(p?uploaded(p):false);
      const removed=['withdrawn','cancelled','canceled'].includes(status) || /withdraw|cancel|ghost|no show/i.test(p?.dropReason||'');
      const decisionState=importedDecision(p);
      const rejected=/reject|declin/.test(status) || decisionState==='rejected' || (!a && p?.stage==='dropped' && /reject|declin/i.test(p.dropReason||''));
      const confirmed=['approved','confirmed','done','vively confirmed','brand accepted','accepted','uploaded','updated','posted','live'].includes(status) || decisionState==='accepted' || hasUpload;
      const acceptanceStep=p?.adminDecision==='vively-accepted'||/vively\s*(?:confirmed|accepted)/.test(status)?'vively':
        p?.adminDecision==='brand-accepted'||pick?.choice==='accept'||booking||confirmed?'brand':'';
      let label='Applied',group='';
      if(removed)label='Withdrawn';
      else if(rejected){label=/brand/i.test(p?.dropReason||'')?'Brand rejected':'Vively rejected';group='rejected';}
      else if(pick?.choice==='reject'){label='Brand rejected';group='rejected';}
      else if(pick?.choice==='accept'){label='Brand accepted';group='accepted';}
      else if(pick?.choice==='optional')label='Backup';
      else if(pick || a?.sent)label='Awaiting brand';
      else if(hasUpload){label='Uploaded';group='accepted';}
      else if(confirmed){label=acceptanceStep==='vively'?'Vively accepted':'Brand accepted';group='accepted';}
      else if(p?.stage==='dropped')label='Dropped';
      const brandAccepted=hasUpload || pick?.choice==='accept' || !!booking || confirmed;
      const slot=participantSlot(p) || normalizeVisit(pick?.slot) || normalizeVisit(booking&&booking.visitDate+'T'+(booking.visitTime||'')) ||
        normalizeVisit(a?.visitDate && a.visitDate+'T'+(a.visitTime||'')) || '';
      const name=a?.fullName || p?.fullName || cr.name || cr.fullName || '';
      rows.push({h,name,nationality:a?.nationality||p?.nationality||cr.nationality||cr.country||'',followers:a?.followers??cr.followers,label,group,slot,p,blocked:cr.flag==='blocked',brandAccepted,uploaded:hasUpload,acceptanceStep,applicationId:a?.id||p?.applicationId||''});
      if(key)used.add(key);
    }
    /* Website data may be linked for brand review even when Notion owns the
       roster. Never let that secondary copy shadow the authoritative rows. */
    for(const a of sourceOf(cp)==='website'?(extra.rows||[]):[]){
      const key=normHandle(a.instagram);
      add(a,local.find(p=>p.applicationId===a.id && a.id) || (key && local.find(p=>handle(p)===key)));
    }
    for(const p of local)if(!handle(p)||!used.has(handle(p)))add(null,p);
    for(const d of decisions)if(!used.has(normHandle(d.handle)))add(null,null,d);
    return rows;
  }
  const myPage='https://www.vivelyglobal.com/my-page.html#mp-applications';
  const creatorDashboard='https://www.vivelyglobal.com/creator-dashboard/';
  const safeLink=s=>/^https:\/\/[^\s]+$/i.test(s||'')?s:'';
  function messageText(cp,r,kind,extra) {
    const f=extra.fields||{},brand=f.brand||cp.brand||cp.name;
    const hello='Hi '+(r.name || r.h || 'there')+'!';
    const date=r.slot.slice(0,10),time=r.slot.slice(11,16);
    const visit=date ? new Date(date+'T00:00:00Z').toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric',year:'numeric',timeZone:'UTC'})+(time?' at '+time+' KST':'') : '';
    if(kind==='website-acceptance')return `${hello}\n\nCongratulations! You’ve been selected for the ${brand} campaign. We’re excited to have you join us!\n\n⚠️ Please set your visiting date on My Page ${creatorDashboard}\n\nAddress and Guidelines are available on the website.\n\nPlease arrive on time for your reservation. If you need to reschedule, please contact us at least three days before your visit.\n\nThank you!\nThe Vively team`;
    if(kind==='website-d3' || kind==='website-d1')return `${hello}\n\nJust a friendly reminder that your visit for the ${brand} campaign is ${kind==='website-d3'?'in three days':'tomorrow'}, on ${visit||'[Visiting Date]'}. Please arrive on time, and let us know if you have any questions.${kind==='website-d1'?'\n\nFor the Location and Guidelines please check on our Website on “My Page”':''}\n\nSee you soon!`;
    if(kind==='website-overdue')return `${hello}\n\nThank you for joining the ${brand}! We’re excited to see what you created. If you haven’t posted your content yet, please upload it soon.\n\nAlready posted? Please submit your post link under My Page on the Vively website: ${myPage}\n\nIf you’ve already submitted your link, you’re all set. Thank you!`;
    if(kind==='reject')return `${hello}\n\nThank you for applying for the ${brand} campaign. We received more applications than we had spots, so unfortunately we couldn’t offer you a place this time.\n\nWe’d love to see you apply for another campaign. You can explore our open campaigns here: https://www.vivelyglobal.com/campaigns.html\n\nThanks again for your interest!\nThe Vively team`;
    if(kind===0)return `${hello}\n\nWe’re looking forward to seeing you today for your ${brand} visit${visit?' at '+visit:''}. Please arrive on time, and let us know if anything changes.\n\nSee you soon!\nThe Vively team`;
    if(kind===7)return `${hello}\n\nThank you for joining the ${brand} campaign! We’re excited to see what you created. If you haven’t posted your content yet, please upload it soon.\n\nAlready posted? Please submit your post link under My Page on the Vively website: ${myPage}\n\nIf you’ve already submitted your link, you’re all set. Thank you!`;
    if(kind===-3 || kind===-1)return `${hello}\n\nJust a friendly reminder that your visit for the ${brand} campaign is ${kind===-3?'in three days':'tomorrow'}${visit?', on '+visit:' ([visit date and time])'}. Please arrive on time, and let us know if you have any questions.\n\nSee you soon!`;
    if(kind===0 && !visit)return `${hello}\n\nThis is a friendly reminder about your visit for the ${brand} campaign today. Your confirmed visit time is [visit time]. Please arrive on time, and let us know if anything changes.\n\nSee you soon!`;
    const book=extra.booking||{},sc=book.schedule;
    const invite=r.p && book.invites?.find(i=>i.participantId===r.p.id && !i.revokedAt);
    const slots=f.visitSlots?.length || f.visitTimeSlots?.length;
    const reservation=sc?.status==='open' && invite?inviteUrl(invite._id):
      sc?.status==='open' && sc.publicToken?bookingUrl(sc.publicToken):slots?myPage:'';
    const guide=cp.websiteCampaignId?'https://www.vivelyglobal.com/campaign-detail.html?id='+encodeURIComponent(cp.websiteCampaignId):safeLink(cp.creatorGuidelineUrl);
    const address=f.venueAddress || cp.venue || sc?.address || '';
    const offline=visit || slots || address || sc || /visit|offline|hybrid/i.test(cp.kind||'') || /offline|hybrid/i.test(f.experienceType||'');
    const details=offline?[`Visiting date: ${reservation || '[reservation link]'}`,visit?'Scheduled visit: '+visit:'',`Address: ${address || '[address]'}`]:[];
    details.push('Guidelines: '+(guide||'[guidelines link]'));
    return `${hello}\n\nCongratulations! You’ve been selected for the ${brand} campaign. We’re excited to have you join us!\n\n${details.filter(Boolean).join('\n')}${offline?'\n\nPlease arrive on time for your reservation. If you need to reschedule, please contact us at least three days before your visit.':''}\n\nThank you!\nThe Vively team`;
  }
  function messages(el,cp,extra){
    const all=applicants(cp,extra);
    const group=el.dataset.group||'accepted',reject=group==='rejected';
    const texts=[];
    const button=(r,k,label)=>{
      if(sourceOf(cp)!=='website')return '<span class="cv-message-locked">Only Website Campaign Available</span>';
      if(r.blocked)return 'Blocked';
      const text=messageText(cp,r,k,extra);
      const missing=/\[(reservation link|address|guidelines link|visit date and time|visit time)\]/.test(text);
      return `<button class="btn xs" data-msg="${texts.push({text,missing})-1}">${esc(label)} · ${missing?'Review':'Copy'}</button>`;
    };
    const rows=all.filter(r=>r.group===group).map(r=>{
      const cells=[esc(r.name||'—'),ig(r.h)];
      if(reject)return [...cells,button(r,'reject','Rejection')];
      cells.push(esc(r.slot.replace('T',' ').trim()||'Not scheduled'),button(r,'acceptance','Acceptance'));
      const date=r.slot.slice(0,10);
      for(const n of [-3,-1,0,7]){
        if(n===7 && r.p && uploaded(r.p)){cells.push('Uploaded');continue;}
        cells.push(/^\d{4}-\d{2}-\d{2}$/.test(date)?button(r,n,shift(date,n)):button(r,n,n===-3?'H−3 · Visit':n===-1?'H−1 · Visit':n===0?'D-Day · Visit':'D+7 · Upload'));
      }
      return cells;
    });
    const labels=reject?['Name','Instagram','Rejected message']:['Name','Instagram','Visit date · KST','Acceptance','DM H−3 · Visit','DM H−1 · Visit','DM D-Day · Visit','DM H+7 · Upload'];
    el.innerHTML=`<div class="card cv-msg"><div class="seg">${['accepted','rejected'].map(g=>`<button data-group="${g}" aria-pressed="${g===group}" class="${g===group?'active':''}">${g==='accepted'?'Accepted':'Rejected'} (${all.filter(r=>r.group===g).length})</button>`).join('')}</div>
      <p>${sourceOf(cp)==='website'?'Copy a message to send on Instagram.':`<span class="cv-message-locked">Only Website Campaign Available</span>`} ${esc(extra.notice||'')}</p>${table(labels,rows)}</div>`;
    el.onclick=e=>{
      const d=e.target.dataset;
      if(d.group){el.dataset.group=d.group;messages(el,cp,extra);}
      if(d.msg==null)return;
      const {text,missing}=texts[d.msg];
      if(!missing)return copyText(text,'Message');
      openDrawer('Complete the message',`<p>Fill in the missing details in brackets before copying.</p><textarea id="cvDraft" rows="16" style="width:100%">${esc(text)}</textarea><button class="btn primary" id="cvCopy">Copy message</button>`);
      document.getElementById('cvCopy').onclick=()=>{
        const value=document.getElementById('cvDraft').value.trim();
        if(!value||/\[[^\]]+\]/.test(value))return toast('Complete the missing details first.');
        copyText(value,'Message');
      };
    };
  }
  /* who set the brand-portal time, when, and any change request on it (set by brand / set by staff) */
  function slotSource(cp,r){
    const d=picks(cp).find(x=>normHandle(x.handle)===normHandle(r.h)&&x.choice==='accept'&&x.slot);
    if(!d)return '';
    const by=d.slotBy==='staff'?'set by staff'+(d.slotActor?' ('+d.slotActor+')':''):d.slotBy==='brand'?'set by brand':'source not recorded';
    const at=d.slotAt?' · '+String(d.slotAt).slice(0,16).replace('T',' ')+' UTC':'';
    const c=d.change;
    const words={requested:'Change requested',accepted:'Change confirmed by brand',declined:'Change declined by brand',countered:'Brand chose another time',withdrawn:'Request withdrawn'};
    const answer=({awaiting_brand:'Waiting for the brand to answer',brand_accepted:'Accepted by brand'+(Number.isFinite(Date.parse(d.slotAnsweredAt||''))?' · '+new Date(Date.parse(d.slotAnsweredAt)+9*3600000).toISOString().slice(5,16).replace('T',' ')+' KST':''),
      brand_requested:'Brand requested change: '+String(d.slotProposed||'').replace('T',' ')+' KST (pending, the time above stays until you decide)',agreed:'Confirmed: the time the brand asked for'})[d.slotState]||'';
    return '<p class="card-sub" data-slot-source>Portal time '+esc(String(d.slot).replace('T',' '))+' KST · '+esc(by+at)+'</p>'+
      (answer?'<p class="card-sub" data-slot-answer="'+esc(d.slotState)+'">'+esc(answer)+'</p>':'')+
      (c?'<p class="card-sub" data-slot-change>'+esc((words[c.status]||c.status)+' ('+(c.source==='creator'?'asked by the creator':'asked by the team')+')'+(c.proposed?' · proposed '+c.proposed.replace('T',' ')+' KST':''))+'</p>':'');
  }
  function reminder(cp,p,row={}){
    const cr=byCreator[p?.creatorId]||{};
    const r={name:row.name && row.name!=='—'?row.name:p?.fullName||cr.name||'',h:row.h||cr.handle||'',slot:row.slot||(p&&visitSlotOf(p))||'',p};
    const delivery=!r.slot && cp.fulfilment!=='visit' && campaignShips(cp) && !cp.venue;
    const instagram=cr.platform && cr.platform!=='Instagram'?p?.instagram:r.h;
    const basis=delivery?p?.arrivingDate:r.slot;
    const date=String(basis||'').slice(0,10);
    const fields=[
      ['Name',r.name],['Instagram',instagram],['Creator type',cr.categories?.join(', ')||p?.contentType||cp.deliverables],
      ['Tier',cr.tier?cr.tier[0].toUpperCase()+cr.tier.slice(1):cr.followers?tierOf(cr.followers).label:'—'],['Campaign applied',cp.name||cp.brand],
      ...(delivery?[['Delivery address',p?.address||cr.address],['Phone number',p?.phone||cr.phone||p?.contact||cr.contact]]:
        [['Visiting date · KST',r.slot.replace('T',' ')],['Visit address',cp.venueAddress||cp.venue]])
    ];
    const restricted=cr.flag==='blocked'||p?.stage==='dropped'||(p&&attendanceOf(p)==='cancelled')||picks(cp).some(x=>normHandle(x.handle)===normHandle(r.h)&&x.choice==='reject');
    const options=delivery?[7]:[-3,-1,0,7];
    const initialSlot=String(r.slot||'').slice(0,16).replace('T',' ');
    openDrawer('Creator summary',`<dl class="kv">${fields.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v||'—')}</dd>`).join('')}</dl>
      <div class="divider"></div><h3>Visit booking</h3>
      ${slotSource(cp,r)}
      <label class="cv-book-field">Visit date and time · KST<input id="visitSlotEdit" type="datetime-local" value="${esc(initialSlot.replace(' ','T'))}"></label>
      <label class="cv-book-field">Admin notes / reason<textarea id="visitAdminReason" rows="3" placeholder="Required for rescheduling or cancelling"></textarea></label>
      <div class="cv-book-actions"><button class="btn sm" id="visitReschedule">Reschedule</button><button class="btn sm" id="visitCancel">Cancel visit</button><button class="btn primary sm" id="visitSave">Save</button></div>
      <p class="card-sub">Saving updates the booking used by both the admin and brand calendars.</p>
      <div class="divider"></div><h3>Send message</h3>
      ${restricted?'<p>Reminders unavailable for this creator.</p>':options.map(n=>`<div class="cv-flex cp-dm"><span>${n===7?'D+7 · Upload':n===0?'D-Day · Visit':n===-3?'H-3 · Visit':'H-1 · Visit'}<small>${/^\d{4}-\d\d-\d\d$/.test(date)?shift(date,n):'Date not set'}</small></span><button class="btn sm" data-remind="${n}" ${n!==7&&!date?'disabled':''}>Copy message</button></div>`).join('')}`);
    $$('[data-remind]').forEach(btn=>btn.onclick=()=>copyText(messageText(cp,r,Number(btn.dataset.remind),{}),'Reminder'));
    let bookingAction='save';
    const reason=$('#visitAdminReason'),slotInput=$('#visitSlotEdit');
    $('#visitReschedule').onclick=()=>{bookingAction='reschedule';slotInput.focus();toast('Choose a new date and time, add a reason, then Save.');};
    $('#visitCancel').onclick=()=>{bookingAction='cancel';toast('Add a cancellation reason, then Save.');};
    $('#visitSave').onclick=async()=>{
      const note=reason.value.trim(),value=slotInput.value;
      const hadBooking=!!r.p.bookingId;
      const editedSlot=!!value&&value.slice(0,16)!==String(r.slot||'').slice(0,16);
      if(bookingAction==='save'&&editedSlot)bookingAction='reschedule';
      if((bookingAction==='reschedule'||bookingAction==='cancel')&&!note)return toast('Add an admin note or reason before saving.');
      if(bookingAction==='reschedule'&&!value)return toast('Choose a new visit date and time.');
      if(!r.p)return toast('This calendar entry has no linked creator booking to update.');
      const save=$('#visitSave');save.disabled=true;
      try{
        if(hadBooking){
          if(bookingAction==='cancel'){
            await api('/api/booking/booking/'+encodeURIComponent(r.p.bookingId)+'/cancel',{reason:note,adminAction:true});
            r.p.attendance='cancelled';r.p.cancelReason=note;delete r.p.confirmedVisitAt;delete r.p.bookingId;
          }
          else if(bookingAction==='reschedule'){
            const data=await api('/api/booking/campaign/'+encodeURIComponent(cp.id));
            const slot=(data.slots||[]).find(s=>s.date===value.slice(0,10)&&s.time===value.slice(11,16));
            if(!slot)throw Error('No available booking slot matches that date and time. Add or open the slot in Booking first.');
            await fetch('/api/booking/booking/'+encodeURIComponent(r.p.bookingId)+'/move',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slotId:slot._id,reason:note,adminAction:true})}).then(async res=>{const x=await res.json();if(!res.ok||!x.ok)throw Error(x.error||'Could not move the booking.');});
            r.p.confirmedVisitAt=value.replace('T',' ');delete r.p.attendance;delete r.p.cancelReason;
          } else if(note)await fetch('/api/booking/booking/'+encodeURIComponent(r.p.bookingId),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({staffNote:note})});
        }else{
          if(bookingAction==='cancel'){r.p.attendance='cancelled';r.p.cancelReason=note;delete r.p.confirmedVisitAt;delete r.p.bookingId;}
          else if(bookingAction==='reschedule'){r.p.confirmedVisitAt=value;delete r.p.attendance;delete r.p.cancelReason;}
          else if(!value)return toast('Choose a visit date and time.');
          persist(true);const saved=await serverSave();if(!saved?.ok)throw Error('The calendar change could not be saved to the workspace.');
        }
        if(hadBooking){persist(true);const saved=await serverSave();if(!saved?.ok)throw Error('Booking updated, but workspace save failed.');}
        let portalSyncError='';
        if(picks(cp).some(x=>x.choice==='accept'&&normHandle(x.handle)===normHandle(r.h))){
          try{await api(base(cp)+'/visit-schedule',{handle:r.h,slot:bookingAction==='cancel'?'':String(value||r.slot||'').slice(0,16),reason:note});}
          catch(err){portalSyncError=err.message;}
        }
        toast(portalSyncError?'Admin calendar updated, but portal sync failed: '+portalSyncError:
          bookingAction==='cancel'?'Visit cancelled and calendar updated.':bookingAction==='reschedule'?'Visit rescheduled and calendars updated.':'Booking saved.');
        closeDrawer();render();
      }catch(err){toast(err.message||'Could not update this booking.');}
      finally{save.disabled=false;}
    };
    if(!delivery && cp.websiteCampaignId){
      const cell=$('#drawer dl dd:last-child');
      api('/api/website/campaign?id='+encodeURIComponent(cp.websiteCampaignId)).then(x=>{
        if(cell?.isConnected && x.data.fields.venueAddress)cell.textContent=x.data.fields.venueAddress;
      }).catch(()=>{});
    }
  }
  function openReminder(pid){
    const p=DB.participants.find(x=>x.id===pid);
    if(p)reminder(byCampaign[p.campaignId],p);
  }
  let homeMonth='',homeYear='',weekAnchor='';
  function home(view){
    const today=kst();
    const root=document.createElement('section');
    root.className='cp-home';view.replaceChildren(root);
    const month=d=>String(d||'').slice(0,7);
    const matches=d=>(!homeMonth||month(d).slice(5)===homeMonth)&&(!homeYear||month(d).slice(0,4)===homeYear);
    const fmt=d=>new Date(d+'T00:00Z').toLocaleDateString('en-GB',{month:'short',day:'numeric',timeZone:'UTC'});
    const postDate=c=>c.publishedAt||c.postedAt;
    const months=new Set([month(today)]);
    const add=d=>{if(/^\d{4}-\d\d$/.test(month(d)))months.add(month(d));};
    for(const cp of DB.campaigns){
      add(cp.start);add(cp.end);
      for(let d=month(cp.start),i=0;d && d<month(cp.end)&&i<120;i++) {
        const dt=new Date(d+'-01T00:00Z');if(!Number.isFinite(+dt))break;
        dt.setUTCMonth(dt.getUTCMonth()+1);d=month(dt.toISOString());add(d);
      }
    }
    DB.participants.forEach(p=>{add(p.appliedAt);add(visitSlotOf(p));});
    DB.socialContent.forEach(c=>add(postDate(c)));
    let webPending=null;
    const brandProgress=new Map();
    let brandProgressLoaded=false;
    function draw(){
      if(!root.isConnected)return;
      const camps=DB.campaigns.filter(c=>{
        const start=month(c.start),end=month(c.end||c.start);
        if(homeMonth&&homeYear){const key=homeYear+'-'+homeMonth;return start<=key&&end>=key;}
        const yearOK=!homeYear||start.slice(0,4)<=homeYear&&end.slice(0,4)>=homeYear;
        const monthOK=!homeMonth||(start.slice(0,4)===end.slice(0,4)?start.slice(5,7)<=homeMonth&&end.slice(5,7)>=homeMonth:homeMonth>=start.slice(5,7)||homeMonth<=end.slice(5,7));
        return yearOK&&monthOK;
      });
      const ids=new Set(camps.map(c=>c.id));
      const rows=DB.participants.filter(p=>ids.has(p.campaignId));
      const websiteCampaign=p=>sourceOf(byCampaign[p.campaignId])==='website';
      const websiteApplicant=p=>{
        if(!websiteCampaign(p))return false;
        const origin=String(p.applicationSource||p.submissionSource||p.source||'').trim().toLowerCase();
        return !/notion|excel|sheet|import|manual|admin board/.test(origin);
      };
      /* stage() reads every participant of a campaign, so asking it once per participant made this page a few thousand
         times slower than it needs to be (26 s at 4x slowdown with 1,400 participants). Once per campaign gives the same answer. */
      const wrappedMemo=new Map();
      const isWrapped=cp=>{let v=wrappedMemo.get(cp);if(v===undefined){v=stage(cp)==='wrapped';wrappedMemo.set(cp,v);}return v;};
      const active=rows.filter(p=>PLANNER_CONFIRMED.includes(p.stage) && attendanceOf(p)!=='cancelled' && !isWrapped(byCampaign[p.campaignId]));
      const creators=new Set(DB.creators.filter(c=>!c.directoryRemoved&&(!homeMonth&&!homeYear||c.campaignIds?.some(id=>ids.has(id)))).map(c=>c.id));
      rows.forEach(p=>{if(p.creatorId)creators.add(p.creatorId);});
      const posts=DB.socialContent.filter(c=>matches(postDate(c)) && (c.url||c.postUrl||postDate(c)));
      const views=posts.reduce((n,c)=>n+(Number(c.views)||0),0);
      const visits=visitsByDay('');
      const events=d=>(matches(d)?(visits[d]||[]):[]).filter(({p})=>p.stage!=='dropped'&&attendanceOf(p)!=='cancelled');
      const stats=[
        ['Open campaigns',camps.filter(c=>stage(c)==='outreach').length],
        ['Campaigns on-going',camps.filter(c=>stage(c)==='production').length],
        ['Campaigns closed',camps.filter(c=>stage(c)==='wrapped').length],
        ['Reports needed',camps.filter(c=>stage(c)!=='wrapped'&&!c.reportGeneratedAt&&(stage(c)==='live'||readyForReport(c))).length],
        ['Total creators',creators.size],['Content published',posts.length],['Blacklisted',[...creators].filter(id=>isBlocked(byCreator[id]||{})).length]
      ];
      const localPending=rows.filter(p=>!linked(byCampaign[p.campaignId])&&['sourced','contacted','replied','shortlisted'].includes(p.stage)&&matches(p.appliedAt||byCampaign[p.campaignId].start)).length;
      const brandsToConfirm=camps.map(cp=>{
        const progress=brandProgress.get(cp.id), target=Number(listings.get(cp.websiteCampaignId)?.spots)||Number(cp.targetCreators)||0;
        if(sourceOf(cp)!=='website'||!progress||!['sent','change_requested'].includes(progress.state)||!target||progress.approved>=target)return null;
        return {cp,brand:listings.get(cp.websiteCampaignId)?.brand||cp.brand||cp.name,campaign:listings.get(cp.websiteCampaignId)?.title||cp.name||cp.brand,approved:progress.approved,target};
      }).filter(Boolean);
      const needs=[
        ['Brands need to confirm creators',brandProgressLoaded?brandsToConfirm.length:'—','','brands-to-confirm'],
        ['Creators without a visit date',active.filter(p=>websiteApplicant(p)&&!campaignShips(byCampaign[p.campaignId])&&!visitSlotOf(p)).length,'','creators-no-date'],
        ["Need to send today's reminder",active.filter(p=>websiteApplicant(p)&&visitSlotOf(p).slice(0,10)===today&&!p.reminderFor&&!p.reminderSentAt).length,'','remind-today'],
        ['Send Accept/Reject Reminders',rows.filter(p=>websiteApplicant(p)&&['confirmed','shortlisted','replied','contacted','sourced'].includes(p.stage)).length,'','accept-reject-reminders'],
        ['Send D-3 Reminder',active.filter(p=>websiteApplicant(p)&&visitSlotOf(p).slice(0,10)===shift(today,3)).length,'','d3-reminders'],
        ['Send D-1 Reminders',active.filter(p=>websiteApplicant(p)&&visitSlotOf(p).slice(0,10)===shift(today,1)).length,'','d1-reminders'],
        ['Overdue content',active.filter(p=>websiteApplicant(p)&&postedState(p).state==='overdue').length,'','overdue-content'],
        ['Pending payouts',payoutRows().filter(x=>ids.has(x.cp.id)&&sourceOf(x.cp)==='website'&&!x.pay.paid).length,'','pending-payouts'],
        ['Send payment message',payoutRows().filter(x=>ids.has(x.cp.id)&&websiteApplicant(x.p)&&!x.pay.paid).length,'','payment-message']
      ];
      const visibleNeeds=needs.slice(0,5);
      function openAttention(key){
        const dlg=document.createElement('dialog');dlg.className='hm2-modal';
        const messages=[],ig=raw=>{const h=String(raw||'').replace(/^@/,'').trim();return /^[\w.]+$/.test(h)?`<a href="https://www.instagram.com/${encodeURIComponent(h)}/" target="_blank" rel="noopener noreferrer">@${esc(h)}</a>`:esc(raw||'—');};
        const person=p=>({p,cp:byCampaign[p.campaignId],cr:byCreator[p.creatorId]||{}});
        let title='',headers=[],data=[],empty='No matching creators.';
        const actionKeys=['accept-reject-reminders','d3-reminders','d1-reminders','payment-message'];
        if(actionKeys.includes(key)){
          const candidates=key==='accept-reject-reminders'?rows.filter(p=>websiteApplicant(p)&&(['confirmed','shortlisted','replied','contacted','sourced','dropped'].includes(p.stage)||/reject|withdraw/i.test(String(p.importedStatus||p.dropReason||'')))):
            key==='payment-message'?payoutRows().filter(x=>ids.has(x.cp.id)&&websiteApplicant(x.p)&&!x.pay.paid).map(x=>x.p):
            active.filter(p=>websiteApplicant(p)&&visitSlotOf(p).slice(0,10)===shift(today,key==='d3-reminders'?3:1));
          title=key==='accept-reject-reminders'?'Send Accept/Reject Reminders':key==='d3-reminders'?'Send D-3 Reminder':key==='d1-reminders'?'Send D-1 Reminders':'Send payment message';
          headers=['Name','Instagram handle','Campaign','Message'];
          data=candidates.map(p=>{const {cp,cr}=person(p),acceptedStatus=PLANNER_CONFIRMED.includes(p.stage)||p.stage==='shortlisted';
            const kind=key==='accept-reject-reminders'?(acceptedStatus?'website-acceptance':'reject'):key==='d3-reminders'?'website-d3':key==='d1-reminders'?'website-d1':'payment';
            const text=kind==='payment'?`Hi ${p.fullName||cr.name||'there'}! Your ${cp.brand||cp.name} campaign payment is ready. Please check your payment details on My Page. Thank you! — The Vively team`:messageText(cp,{name:p.fullName||cr.name,h:cr.handle||p.instagram,slot:visitSlotOf(p),p},kind,{});
            return [p.fullName||cr.name||'—',cr.handle||p.instagram,cp.name||cp.brand,text,sourceOf(cp)==='website'];
          });
          empty='No reminders to send right now.';
        }else if(key==='creators-no-date'){
          title='Creators without a visit date';headers=['Name','Instagram handle','Campaign','Copy message','Send'];
          data=active.filter(p=>websiteApplicant(p)&&!campaignShips(byCampaign[p.campaignId])&&!visitSlotOf(p)).map(p=>{const {cp,cr}=person(p);const text=`Hi ${p.fullName||cr.name||'there'}! Please choose or confirm your visit date for the ${cp.brand||cp.name} campaign as soon as possible. Let us know if you need help booking. Thank you! — VIVELY`;return [p.fullName||cr.name||'—',cr.handle||p.instagram,cp.name||cp.brand,text,p.id];});
          empty='No creators are waiting for a visit date.';
        }else if(key==='remind-today'){
          title='Creators visiting today';headers=['Name','Instagram handle','Copy message','Send'];
          data=active.filter(p=>websiteApplicant(p)&&visitSlotOf(p).slice(0,10)===today&&!p.reminderFor&&!p.reminderSentAt).map(p=>{const {cp,cr}=person(p);return [p.fullName||cr.name||'—',cr.handle||p.instagram,reminderMessage(cp,p),p.id];});
          empty='No creators are due to visit today.';
        }else if(key==='pending-payouts'){
          title='Pending payouts';headers=['Name','Instagram handle','Campaign','Reward'];
          data=payoutRows().filter(x=>ids.has(x.cp.id)&&sourceOf(x.cp)==='website'&&!x.pay.paid).map(({p,cp,cr,pay})=>[p.fullName||cr.name||'—',cr.handle||p.instagram,cp.name||cp.brand,wonK(pay.amount)]);
          empty='No unpaid creator rewards.';
        }else if(key==='overdue-content'){
          title='Overdue content';headers=['Name','Instagram handle','Campaign','Copy message','Send'];
          data=active.filter(p=>websiteApplicant(p)&&postedState(p).state==='overdue').map(p=>{const {cp,cr}=person(p);const text=messageText(cp,{name:p.fullName||cr.name,h:cr.handle||p.instagram,slot:visitSlotOf(p),p},'website-overdue',{});return [p.fullName||cr.name||'—',cr.handle||p.instagram,cp.name||cp.brand,text,p.id];});
          empty='No overdue content.';
        }else if(key==='brands-to-confirm'){
          title='Brands need to confirm creators';headers=['Brand','Campaign','Approval progress','Copy message'];
          data=brandsToConfirm.map(({cp,brand,campaign,approved,target})=>{
            const text=`안녕하세요, ${brand} 담당자님! 비블리 글로벌입니다. 원활한 시딩 진행을 위해 전달드린 크리에이터 리스트 확인 및 최종 선정(현재 ${approved}/${target}명 승인 완료)을 빠르게 부탁드립니다. 선정이 완료되는 대로 바로 시딩 절차를 시작하겠습니다. 감사합니다!`;
            return [brand,campaign,`${approved} / ${target}`,text];
          });
          empty=brandProgressLoaded?'모든 브랜드가 크리에이터 선정을 완료했습니다.':'브랜드 승인 현황을 불러오는 중입니다.';
        }else return;
        const close='<button type="button" class="icon-btn" data-attn-close aria-label="Close">×</button>';
        const body=actionKeys.includes(key)?data.map(row=>`<tr><td>${esc(row[0])}</td><td>${ig(row[1])}</td><td>${esc(row[2])}</td><td><div class="hm-message-bar"><textarea readonly rows="5">${esc(row[3])}</textarea><button class="btn sm" data-copy="${messages.push(row[3])-1}">Copy</button><button class="btn sm primary" data-send="${esc(row[1])}">Send</button></div></td></tr>`).join(''):data.map(row=>key==='brands-to-confirm'
          ? `<tr><td>${esc(row[0])}</td><td>${esc(row[1])}</td><td>${esc(row[2])}</td><td><button class="btn sm" data-copy="${messages.push(row[3])-1}">Copy message</button></td></tr>`
          : `<tr><td>${esc(row[0])}</td><td>${ig(row[1])}</td>${key==='remind-today'?`<td><button class="btn sm" data-copy="${messages.push(row[2])-1}">Copy message</button></td><td><button class="btn sm primary" data-send="${esc(row[3])}">Send</button></td>`:key==='pending-payouts'?`<td>${esc(row[2])}</td><td>${esc(row[3])}</td>`:key==='creators-no-date'?`<td>${esc(row[2])}</td><td><button class="btn sm" data-copy="${messages.push(row[3])-1}">Copy message</button></td><td><button class="btn sm primary" data-send="${esc(row[4])}">Send</button></td>`:`<td>${esc(row[2])}</td><td><button class="btn sm" data-copy="${messages.push(row[3])-1}">Copy message</button></td><td><button class="btn sm primary" data-send="${esc(row[4])}">Send</button></td>`}</tr>`).join('');
        dlg.innerHTML=`<div class="hm2-modal-head"><h3>${esc(title)}</h3>${close}</div><div class="hm2-modal-body"><table class="tbl"><thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>${data.length?'':`<p>${esc(empty)}</p>`}</div>`;
        document.body.append(dlg);dlg.showModal();
        dlg.addEventListener('click',e=>{const b=e.target.closest('button');if(b?.hasAttribute('data-attn-close')||e.target===dlg){dlg.close();return;}if(b?.hasAttribute('data-copy'))copyText(messages[Number(b.dataset.copy)],'Message');if(b?.hasAttribute('data-send'))toast('Instagram DM auto-send (MUSE) integration coming soon');});
        dlg.addEventListener('close',()=>dlg.remove(),{once:true});
      }
      function openRemainingNeeds(){
        const remaining=needs.slice(5),dlg=document.createElement('dialog');dlg.className='hm2-modal hm-needs-modal';
        dlg.innerHTML=`<div class="hm2-modal-head"><h3>More items needing attention</h3><button type="button" class="icon-btn" data-more-close aria-label="Close">×</button></div><div class="hm2-modal-body">${remaining.map(([label,count,,key])=>`<button class="hm-needs-more-row" type="button" data-home-more="${esc(key)}"><span>${esc(label)}</span><b>${num(count)}　›</b></button>`).join('')||'<p>No other items need attention.</p>'}</div>`;
        document.body.append(dlg);dlg.showModal();
        dlg.addEventListener('click',e=>{const b=e.target.closest('[data-home-more]');if(b){const key=b.dataset.homeMore;dlg.addEventListener('close',()=>openAttention(key),{once:true});dlg.close();return;}if(e.target===dlg||e.target.closest('[data-more-close]'))dlg.close();});
        dlg.addEventListener('close',()=>dlg.remove(),{once:true});
      }
      const chip=(k)=>typeof window.chipByKey==='function'?window.chipByKey(k):'',chipL=(l)=>typeof window.chipIcon==='function'?window.chipIcon(l):'';
      const anchor=weekAnchor||today,start=shift(anchor,-new Date(anchor).getUTCDay());
      const days=Array.from({length:7},(_,i)=>shift(start,i));
      const hr=(new Date().getUTCHours()+9)%24,account=(typeof authState!=='undefined'&&authState.user?.name)||window.session?.user?.name||document.querySelector('#acctWho b')?.textContent?.trim()||'there';
      const greeting=hr<12?'Good morning':hr<18?'Good afternoon':'Good night';
      const yearNow=Number(today.slice(0,4)),years=[...new Set([...months].map(m=>m.slice(0,4)))];
      root.innerHTML=`<div class="cv-flex hm-header"><h2>${greeting}, ${esc(account)}</h2><div class="hm-filters"><select aria-label="Filter by month" id="homeMonth"><option value="">All months</option>${Array.from({length:12},(_,i)=>String(i+1).padStart(2,'0')).map(m=>`<option value="${m}" ${m===homeMonth?'selected':''}>${new Date('2026-'+m+'-01T00:00:00Z').toLocaleDateString('en-US',{month:'long',timeZone:'UTC'})}</option>`).join('')}</select><select aria-label="Filter by year" id="homeYear"><option value="">All years</option>${[...new Set([...years,...Array.from({length:5},(_,i)=>String(yearNow+i))])].sort().reverse().map(y=>`<option value="${y}" ${y===homeYear?'selected':''}>${y}</option>`).join('')}</select></div></div>
        <div class="hm-stats card">${stats.map(([k,v])=>`<div><span class="hm-sl">${chipL(k)}<span>${k}</span></span><strong>${num(v)}</strong></div>`).join('')}</div>
        <div class="hm-middle"><div class="card"><h3>${chip('warn')}Needs your attention</h3>${visibleNeeds.map(([label,n,url,key])=>key
          ? `<button class="cv-flex hm-attn-action" type="button" data-home-modal="${key}"><span>${label}</span><b>${num(n)}　›</b></button>`
          : `<a class="cv-flex" href="${url}"><span>${label}</span><b>${num(n)}　›</b></a>`).join('')}${needs.length>5?`<button class="hm-needs-toggle" type="button" data-needs-toggle>See more</button>`:''}</div>
        <div class="card hm-perf"><div class="hm-perf-head"><h3>${chip('trend')}Performance highlights</h3><a class="btn sm" href="#/social">Check details →</a></div><div class="hm-perf-grid">
          <div class="hm-perf-cell views"><span class="hm-sl">${chip('eye')}<span>Total views</span></span><strong>${num(views)}</strong></div>
          <div class="hm-perf-cell"><span class="hm-sl">${chip('heart')}<span>Total likes</span></span><strong>${num(posts.reduce((n,c)=>n+(Number(c.likes)||0),0))}</strong></div>
          <div class="hm-perf-cell"><span class="hm-sl">${chip('users')}<span>Total comments</span></span><strong>${num(posts.reduce((n,c)=>n+(Number(c.comments)||0),0))}</strong></div>
          <div class="hm-perf-cell"><span class="hm-sl">${chip('check')}<span>Total saved</span></span><strong>${num(posts.reduce((n,c)=>n+(Number(c.saves)||0),0))}</strong></div>
        </div></div></div>
        <div class="card"><div class="cv-flex"><h3>${chip('cal')}Weekly calendar · KST</h3><div class="cv-flex">${fmt(start)} – ${fmt(days[6])}<button class="btn xs" data-week="-7" aria-label="Previous week">‹</button><button class="btn xs" data-week="0">Today</button><button class="btn xs" data-week="7" aria-label="Next week">›</button></div></div>
        ${days.some(d=>events(d).length)?calLegend():''}
        <div class="hm-week">${days.map((d,i)=>`<div class="${d===today?'is-today':''}"><b>${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][i]} ${fmt(d)}</b>${events(d).map(({cr,cp,p})=>`${(()=>{const s=calStatus(cp,p),hm=visitSlotOf(p).slice(11,16);return `<button class="hm-week-event source-${sourceOf(cp)}"${calAttrs(s,hm+' '+cr.handle+', '+cp.brand)} data-visit="${esc(p.id)}">${calGlyph(s.key)}<span class="cal-evt"><span class="cal-t">${esc(hm)}</span><span class="cal-h">${esc(cr.handle)}</span></span><span class="cal-stl">${s.label}</span><small>${esc(cp.brand)}</small></button>`;})()}`).join('')||'—'}</div>`).join('')}</div></div>`;
      $('#homeMonth').onchange=e=>{homeMonth=e.target.value;weekAnchor=homeMonth?(homeYear||today.slice(0,4))+'-'+homeMonth+'-01':today;home(view);};
      $('#homeYear').onchange=e=>{homeYear=e.target.value;weekAnchor=homeYear?(homeYear+'-'+(homeMonth||'01')+'-01'):today;home(view);};
      $$('[data-home-modal]',root).forEach(b=>b.onclick=()=>openAttention(b.dataset.homeModal));
      $('[data-needs-toggle]',root)?.addEventListener('click',openRemainingNeeds);
      $$('[data-week]',root).forEach(b=>b.onclick=()=>{weekAnchor=+b.dataset.week?shift(anchor,+b.dataset.week):today;draw();});
      $$('[data-visit]',root).forEach(b=>b.onclick=()=>openReminder(b.dataset.visit));
    }
    draw();
    if(DB.campaigns.some(linked))loadListings().then(draw).catch(()=>{});
    Promise.all(DB.campaigns.filter(linked).map(async cp=>{
      try{
        const result=await api('/api/campaign-dash/'+encodeURIComponent(cp.id)+'/summary');
        const selection=result.selection||{};
        brandProgress.set(cp.id,{state:selection.state||'open',approved:Number(selection.counts?.accept)||0});
      }catch(_){brandProgress.set(cp.id,{state:'open',approved:0});}
    })).then(()=>{if(root.isConnected){brandProgressLoaded=true;draw();}});
    api('/api/campaign-dash/cards/accepted').then(({items})=>{
      if(!root.isConnected)return;
      overPicks.clear();
      for(const row of items){cards.set(row.id,row.handles.map(handle=>({handle})));if(row.overPick)overPicks.set(row.id,row.overPick);}
      draw();
    }).catch(()=>{});
    (async()=>{
      let n=0;
      for(let page=1;root.isConnected;page++){
        const result=await api('/api/website/person',{action:'applications',status:'pending',sort:'created_desc',includeTest:false,page});
        if(!homeMonth&&!homeYear){n=result.total;break;}
        n+=result.items.filter(a=>matches(a.appliedAt)).length;
        if(page>=result.totalPages||!result.items.length)break;
      }
      webPending=n;draw();
    })().catch(()=>{});
  }
  /* ---- Calendar status colours (research/pm-next/363, 365, 366) ----
     One rule for every staff calendar. green = the brand accepted; yellow = sent to the brand, no final answer;
     red = Vively accepted or applied but not sent to the brand yet; neutral = rejected, dropped, cancelled, contacted,
     replied, or anything not mapped. It never guesses: a row with no usable status is neutral. Same facts as the roster
     (applicants() above): a staff decision (adminDecision) hides the brand's pick, and a brand pick shows the list was sent. */
  const CAL_BUCKETS={green:{key:'accepted',label:'Accepted',long:'Accepted by brand',tip:'The brand picked the creator, or the creator is confirmed or further along'},yellow:{key:'pending',label:'Pending',long:'Pending brand approval',tip:'Sent to the brand: no answer yet, or a Backup pick'},red:{key:'notsent',label:'Not sent',long:'Not sent to brand yet',tip:'Vively accepted or applied, not on a list sent to the brand'},neutral:{key:'other',label:'Other',long:'Other',tip:'Rejected, dropped, cancelled, contacted, replied or no status'}};
  const CAL_GREEN_STAGES=['brand-accepted','shipped','submitted','review','live'];
  function statusBucket(cp,p,opts){
    opts=opts||{};
    if(opts.brandSet||String(p&&p.id||'').startsWith('brand:'))return 'green';
    const key=normHandle(opts.handle||(p?participantHandle(p):''));
    const decision=key?picks(cp).find(a=>normHandle(a.handle)===key):null;
    if(!p){
      if(decision?.choice==='accept')return 'green';
      if(key&&(snapshots.get(cp.id)?.booked||[]).some(x=>normHandle(x.handle)===key))return 'green';
      return 'neutral';
    }
    const stage=p.stage,adm=p.adminDecision;
    if(stage==='dropped'||adm==='rejected'||attendanceOf(p)==='cancelled'||importedDecision(p)==='rejected'||/withdraw|cancel|ghost|no show/i.test(p.dropReason||''))return 'neutral';
    const pick=adm?null:decision;
    if(pick?.choice==='reject')return 'neutral';
    if(pick?.choice==='accept'||adm==='brand-accepted'||CAL_GREEN_STAGES.includes(stage))return 'green';
    if(pick)return 'yellow';
    /* same acceptance step as the roster (applicants() above): only an explicit Vively step is "not sent yet";
       a plain confirmed or accepted creator reads "Brand accepted" there, so it is green here too (founder 2026-12-28) */
    const said=String(adm?(p.importedStatus||adm):(p.importedStatus||stage||'')).toLowerCase();
    if(adm==='vively-accepted'||/vively\s*(?:confirmed|accepted)/.test(said))return 'red';
    if(stage==='shortlisted')return 'yellow';
    if(adm==='applied')return 'red';
    if(importedDecision(p)==='accepted')return 'green';
    if(stage==='sourced')return 'red';
    return 'neutral';
  }
  /* bucket plus the words every calendar shows (short label on the chip, long form for title and aria-label) */
  function calStatus(cp,p,opts){
    const bucket=statusBucket(cp,p,opts),m=CAL_BUCKETS[bucket];let long=m.long;
    if(bucket==='neutral'){const d=p?String(p.importedStatus||p.stage||'').trim():'';long=d?'Other status: '+d:'Status not recorded';}
    return {bucket,key:m.key,label:m.label,long};
  }
  const calGlyph=key=>`<svg class="cal-st" aria-hidden="true" focusable="false"><use href="#cs-${key}"/></svg>`;
  function calSprite(){
    if(typeof document==='undefined'||!document.body||document.getElementById('cs-sprite'))return;
    document.body.insertAdjacentHTML('beforeend','<svg id="cs-sprite" width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">'+
      '<symbol id="cs-accepted" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.2l2.3 2.3 4.2-4.6" fill="none" style="stroke:var(--surface)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></symbol>'+
      '<symbol id="cs-pending" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor"/></symbol>'+
      '<symbol id="cs-notsent" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.9" stroke-dasharray="2.6 2.2"/></symbol>'+
      '<symbol id="cs-other" viewBox="0 0 16 16"><path d="M4.5 8h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></symbol></svg>');
  }
  /* the one-line key above each calendar; the same words as the chips */
  function calLegend(){
    calSprite();
    return '<ul class="cal-legend" role="list" aria-label="Status colours">'+Object.values(CAL_BUCKETS).map(m=>`<li data-st="${m.key}" title="${m.tip}">${calGlyph(m.key)}${m.long}</li>`).join('')+'</ul>';
  }
  /* attributes shared by the chips of the Home and campaign-page calendars */
  const calAttrs=(s,text)=>` data-st="${s.key}" title="${esc(text+', '+s.long)}" aria-label="${esc(text+', '+s.long)}"`;
  function people(cp) {
    const rows=new Map();
    function person(h,name,slot){
      if(!h)return;
      const key=normHandle(h), prev=rows.get(key);
      rows.set(key,{h,name:name||prev?.name||'—',slot:slot||prev?.slot||''});
    }
    campaignParts(cp).filter(p=>p.stage!=='dropped'&&attendanceOf(p)!=='cancelled').forEach(p=>{
      const c=creatorFor(p)||{};
      const decision=picks(cp).find(a=>normHandle(a.handle)===normHandle(c.handle));
      if(decision?.choice==='reject')return;
      const slot=participantSlot(p)||normalizeVisit(decision?.slot);
      if(slot)person(c.handle||participantHandle(p),p.fullName||c.name||c.fullName,slot);
    });
    const snap=snapshots.get(cp.id);
    (snap?.booked||[]).forEach(a=>person(a.handle,'',normalizeVisit(a.visitDate+'T'+(a.visitTime||''))));
    for(const a of picks(cp)){
      if(a.choice==='accept')person(a.handle,'',a.slot);
      else rows.delete(normHandle(a.handle));
    }
    /* Reapply Vively's local booking state last: the brand snapshot is a
       useful sync source, while an admin reschedule/cancel must win. */
    campaignParts(cp).forEach(p=>{
      const c=creatorFor(p)||{},key=normHandle(c.handle||participantHandle(p));
      if(!key)return;
      if(p.attendance==='cancelled'){rows.delete(key);return;}
      const slot=participantSlot(p);if(slot){const prev=rows.get(key)||{};rows.set(key,{...prev,h:c.handle||participantHandle(p),name:p.fullName||c.name||c.fullName||prev.name||'—',slot});}
    });
    return [...rows.values()].map(r=>({...r,date:r.slot.slice(0,10),time:r.slot.slice(11,16)}));
  }
  function calendar(el,cp){
    let date=el.dataset.date||kst(),mode=el.dataset.mode||'Weekly';
    function draw(){
      const list=people(cp).filter(r=>/^\d{4}-\d{2}-\d{2}$/.test(r.date)).sort((a,b)=>a.slot.localeCompare(b.slot));
      const first=mode==='Monthly'?date.slice(0,7)+'-01':date;
      const start=shift(first,-new Date(first).getUTCDay());
      const dates=Array.from({length:mode==='Monthly'?42:7},(_,i)=>shift(start,i));
      const label=d=>new Date(d).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
      const parts=campaignParts(cp);
      const trigger=r=>{
        const s=calStatus(cp,parts.find(p=>handle(p)===normHandle(r.h)),{handle:r.h}),text=(r.time+' '+r.h).trim();
        return `<button class="cv-event"${calAttrs(s,text)} data-person="${list.indexOf(r)}">${calGlyph(s.key)}<span class="cal-evt"><span class="cal-t">${esc(r.time)}</span><span class="cal-h">${esc(r.h)}</span></span><span class="cal-stl">${s.label}</span></button>`;
      };
      el.openPerson=index=>{
        const r=list[index];
        reminder(cp,campaignParts(cp).find(p=>handle(p)===normHandle(r.h)),r);
      };
      const items=(d,h)=>list.filter(r=>r.date===d && (h==null || (r.time?Number(r.time.split(':')[0]):-1)===h)).map(trigger).join('');
      const hours=[...new Set([...Array.from({length:11},(_,i)=>10+i),...list.filter(r=>dates.includes(r.date)).map(r=>r.time?Number(r.time.split(':')[0]):-1)])].sort((a,b)=>a-b);
      const weekly=()=>table(['KST',...dates.map(label)],hours.map(h=>[h===-1?'TBD':h+':00',...dates.map(d=>items(d,h))]));
      const monthly=()=>table(['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],Array.from({length:6},(_,i)=>dates.slice(i*7,i*7+7).map(d=>d.slice(5)+items(d))));
      el.innerHTML=`<div class="card cv-calendar"><div class="cv-flex"><div><h3>${mode==='Monthly'?date.slice(0,7):mode==='Weekly'?start+' – '+dates[6]:'All visits'}</h3>Korea time (KST)</div>
      <div>${mode==='List'?'':'<button class="btn" data-step="-1">‹</button> <button class="btn" data-step="0">Today</button> <button class="btn" data-step="1">›</button>'}</div>
      <div class="seg">${['Weekly','Monthly','List'].map(m=>`<button class="${m===mode?'active':''}" data-mode="${m}">${m}</button>`).join('')}</div></div>
      ${list.length?calLegend():''}
      ${mode==='List'?table(['Date','Time','Instagram'],list.map(r=>[esc(r.date),esc(r.time),trigger(r)])):mode==='Monthly'?monthly():weekly()}
      <a href="#/campaigns/${esc(cp.id)}/booking">Manage booking slots</a></div>`;
    }
    el.onclick=e=>{
      const who=e.target.closest&&e.target.closest('[data-person]');
      if(who)return el.openPerson(who.dataset.person);
      const {step,mode:m}=e.target.dataset;
      if(m)mode=m;
      else if(step!=null){
        const dt=new Date(date.slice(0,7)+'-01');dt.setUTCMonth(dt.getUTCMonth()+Number(step));
        date=step==='0'?kst():mode==='Weekly'?shift(date,step*7):dt.toISOString().slice(0,10);
      } else return;
      el.dataset.mode=mode; el.dataset.date=date;
      draw();
    };
    draw();
  }
  /* ---- Creator status board: columns, one move, many moves (research/pm-next/289) ---- */
  const BOARD_COLUMNS=[['applied','Applied'],['vively','Vively accepted'],['brand','Brand accepted'],['uploaded','Uploaded'],['rejected','Rejected']];
  const BOARD_NAMES=Object.fromEntries(BOARD_COLUMNS);
  const BULK_MAX=50;   /* one bulk move: at most this many creators */
  const boardStatus=r=>r.group==='rejected'||/rejected|dropped/i.test(r.label)?'rejected':r.uploaded?'uploaded':r.acceptanceStep==='vively'?'vively':r.acceptanceStep==='brand'?'brand':'applied';
  const boardKey=(r,i)=>normHandle(r.h)||('row-'+i);
  /* The ticked creators. cap is the most that may be ticked at once. */
  function boardSelection(cap){
    const keys=new Set();
    return {
      has:k=>keys.has(k),
      size:()=>keys.size,
      list:()=>[...keys],
      toggle(k,on){
        if(!on){keys.delete(k);return true;}
        if(keys.has(k))return true;
        if(keys.size>=cap)return false;
        keys.add(k);return true;
      },
      /* tick or untick a whole column; ticking stops at the cap and says so */
      column(colKeys,on){
        let capped=false;
        colKeys.forEach(k=>{
          if(!on){keys.delete(k);return;}
          if(keys.has(k))return;
          if(keys.size>=cap){capped=true;return;}
          keys.add(k);
        });
        return {capped};
      },
      state(colKeys){const n=colKeys.filter(k=>keys.has(k)).length;return n===0?'none':n===colKeys.length?'all':'some';},
      keep(live){[...keys].forEach(k=>{if(!live.has(k))keys.delete(k);});},
      clear(){keys.clear();}
    };
  }
  /* The one place a card's status is written. A single move and a bulk move both come through here, so a bulk move does
     exactly what the same number of single moves would do to the record. Returns the participant, or null when the
     creator has no record. It does not save, draw, or call anything outside the browser. */
  /* The creator record for a board card (research/pm-next/290). A website applicant has none until somebody makes one, and the
     booking link in the approval email is found through it. Accepting a creator (Vively accepted, Brand accepted, Accepted)
     makes the record from what the card already shows: handle, name, followers. No email, no phone, no guessed numbers.
     A move that is not an accept (Rejected, Applied) never makes one. The handle must be a plain Instagram handle after
     normHandle (letters, digits, dots, underscores, 30 at most): anything else is refused, never stored. Null when there is
     no record and none may be made. A handle written another way (@, capitals, trailing dot, a profile link) finds the
     record that is already there, so a second move never makes a second record. */
  const ACCEPTING=['vively','brand','uploaded','accepted'];
  const HANDLE_OK=/^(?=.*[a-z0-9_])[a-z0-9._]{1,30}$/;
  /* Security review 292 (R1): a name that exists on every JavaScript object (constructor, __proto__, toString, hasOwnProperty ...)
     passes HANDLE_OK but can break code that keys a plain object by handle. Refused here, never stored, never matched. */
  const RESERVED_KEYS=new Set(Object.getOwnPropertyNames(Object.prototype).map(s=>s.toLowerCase()).concat('prototype'));
  const reservedHandle=k=>RESERVED_KEYS.has(k);
  const usableHandle=k=>HANDLE_OK.test(k)&&!reservedHandle(k);
  /* 292 (M1): an applicant's name must not start a spreadsheet formula. Control and bidi characters are dropped, then leading
     = + - @ and spaces are STRIPPED (the export also prefixes an apostrophe, see csvEscape in index.html). */
  const cleanName=s=>String(s||'').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,'').trim().replace(/^[=+\-@\s]+/,'').slice(0,120).trim();
  /* 292 (M2): followers are a whole number from 0 to 1 billion; Infinity, NaN and negatives become 0. */
  const cleanFollowers=v=>{const n=Number(v);return Number.isFinite(n)&&n>0?Math.min(Math.round(n),1e9):0;};
  function creatorForBoardRow(r,next){
    const k=normHandle(r.h);
    if(reservedHandle(k))return null;
    const have=k&&DB.creators.find(c=>normHandle(c.handle)===k);
    if(have)return have;
    if(!usableHandle(k)||!ACCEPTING.includes(next))return null;
    const followers=cleanFollowers(r.followers),id=newId('wb');
    const c={id,handle:'@'+k,name:cleanName(r.name)||k,platform:'Instagram',followers,er:0,avgViews:0,categories:[],country:'',languages:['EN'],
      tier:typeof tierOf==='function'?tierOf(followers).id:'',source:'Website application',rate:0,reliability:null,avgTurnaroundDays:null,campaignsDone:0,lastWorked:null,
      email:'',tags:[],notes:'',campaignIds:[],contentCount:0,totalViews:0,bestViews:0};
    DB.creators.push(c);byCreator[id]=c;
    return c;
  }
  /* Why a card could not be moved, in words for a toast. Only meaningful when applyBoardMove returned null. */
  function noRecordWhy(r){return usableHandle(normHandle(r.h))?'no creator record yet':'no usable Instagram handle';}
  /* "Could not move ..." for the creators a move skipped: names up to 5, then "and N more". The wording matches the long-toast
     pattern in index.html (TOAST_BAD), so it stays on screen 6 seconds. text is shown with textContent, never as markup. */
  function namesOf(list){
    return list.slice(0,5).map(e=>String(e.r.name||e.r.h||'a creator').slice(0,40)).join(', ')+(list.length>5?' and '+(list.length-5)+' more':'');
  }
  function skippedText(missing){
    const names=namesOf(missing);
    const whys=[...new Set(missing.map(e=>noRecordWhy(e.r)))];
    return 'Could not move '+plural(missing.length,'creator','creators')+' ('+names+'): '+(whys.length===1?whys[0]:'no creator record or no usable Instagram handle');
  }
  /* Before the saved workspace has arrived a move is made on the browser copy, and the server copy replaces it a moment later
     (research/pm-next/290, section 6). index.html decides; no page function means nothing to wait for (tests, other pages). */
  const notReadyText=()=>typeof workspaceNotReadyText==='function'?workspaceNotReadyText():'';
  function applyBoardMove(cp,r,next){
    const cr=creatorForBoardRow(r,next);
    if(!cr)return null;
    let p=r.p||campaignParts(cp).find(x=>creatorFor(x)?.id===cr.id);
    if(!p){p={id:newId('p'),campaignId:cp.id,creatorId:cr.id,source:'Admin board',fee:0,content:null,...(r.applicationId?{applicationId:r.applicationId}:{})};DB.participants.push(p);}
    p.adminDecision=next;
    if(next==='brand'){
      p.adminDecision='brand-accepted';p.importedStatus='Brand accepted';p.stage='confirmed';p.dropReason=null;
      if(typeof applyStageDates==='function')applyStageDates(p,'confirmed',cp);
      else if(!p.confirmedAt)p.confirmedAt=cp.start||new Date().toISOString().slice(0,10);
    }else if(next==='uploaded'){
      p.adminDecision='brand-accepted';p.importedStatus='Uploaded';p.stage='confirmed';p.dropReason=null;
      if(typeof applyStageDates==='function')applyStageDates(p,'confirmed',cp);
      else if(!p.confirmedAt)p.confirmedAt=cp.start||new Date().toISOString().slice(0,10);
    }else if(next==='vively'){
      p.adminDecision='vively-accepted';p.importedStatus='Vively confirmed';p.stage='confirmed';p.dropReason=null;
      if(!p.confirmedAt)p.confirmedAt=cp.start||new Date().toISOString().slice(0,10);
    }else if(next==='accepted'){
      p.importedStatus='Accepted';p.stage='confirmed';p.dropReason=null;
      if(typeof applyStageDates==='function')applyStageDates(p,'confirmed',cp);
      else if(!p.confirmedAt)p.confirmedAt=cp.start||new Date().toISOString().slice(0,10);
    }else if(next==='rejected'){
      p.importedStatus='Rejected';p.stage='dropped';p.dropReason='Rejected';
    }else{
      p.importedStatus='Applied';p.stage='sourced';p.dropReason=null;
    }
    return p;
  }
  /* A move writes the status back to the creator's Notion row for a Notion campaign (syncStageToNotion). Count those so the
     confirmation can say so. "Up to": the write is skipped when write-back is off or the status already matches. */
  function notionLinked(cp,r){
    if(sourceOf(cp)!=='notion'||(typeof WRITEBACK!=='undefined'&&WRITEBACK&&WRITEBACK.on===false))return false;
    const cr=DB.creators.find(c=>normHandle(c.handle)===normHandle(r.h));
    const p=r.p||(cr&&campaignParts(cp).find(x=>creatorFor(x)?.id===cr.id));
    return !!(p&&p.notionPageId);
  }
  /* What a bulk move would do, worked out before anything is changed. entries: [{r,key}]. */
  function planBulkMove(cp,entries,picked,next){
    const chosen=entries.filter(e=>picked.has(e.key));
    const moving=chosen.filter(e=>boardStatus(e.r)!==next);
    const from={};moving.forEach(e=>{const k=boardStatus(e.r);from[k]=(from[k]||0)+1;});
    return {chosen,moving,already:chosen.length-moving.length,from,notion:moving.filter(e=>notionLinked(cp,e.r)).length,next};
  }
  const plural=(n,one,many)=>n+' '+(n===1?one:many);
  /* Plain text pieces are escaped by the caller, the markup (strong) is added here from fixed strings and numbers only. */
  function bulkConfirmLines(plan){
    const n=plan.moving.length,to=BOARD_NAMES[plan.next];
    const body=[`Move <strong>${plural(n,'creator','creators')}</strong> to <strong>${to}</strong>?`];
    const parts=BOARD_COLUMNS.filter(([k])=>plan.from[k]).map(([k,l])=>l+' ('+plan.from[k]+')');
    if(parts.length)body.push('From '+parts.join(', ')+'.');
    if(plan.already)body.push(plural(plan.already,'selected creator is','selected creators are')+' already in '+to+' and will not change.');
    if(plan.notion)body.push('This also updates the status in Notion for up to '+plural(plan.notion,'creator','creators')+'.');
    return {title:'Move '+plural(n,'creator','creators')+'?',body,yes:'Yes, move '+plural(n,'creator','creators')};
  }
  /* The bulk move. One change to every record, then ONE save to this browser, ONE draw of the page and ONE save to the server.
     Notion rows are written one after another, as the same number of single moves would, but without a draw and a save each.
     A second server save follows only if Notion actually changed a row. */
  async function runBulkMove(cp,plan,next){
    const notReady=notReadyText();
    if(notReady){toast(notReady);return {moved:0,missing:0,notReady:true};}
    const moved=[],missing=[];
    plan.moving.forEach(e=>{const p=applyBoardMove(cp,e.r,next);if(p)moved.push({e,p});else missing.push(e);});
    const skipNote=missing.length?skippedText(missing):'';
    if(!moved.length){toast(skipNote+'. Nothing was moved.');return {moved:0,missing:missing.length};}
    persist(true);render();
    /* the skipped names ride in the save toast, and in the Notion toasts below, so no later message replaces them */
    const first=serverSave({silent:true}).then(result=>toastAfterSave(plural(moved.length,'creator','creators')+' moved to '+BOARD_NAMES[next]+(skipNote?'. '+skipNote:''),result));
    let wrote=0,failed=0;
    if(sourceOf(cp)==='notion'&&typeof pushStageToNotion==='function'){
      for(const {p} of moved){
        if(!p.notionPageId)continue;
        try{const why=await pushStageToNotion(p,p.stage);if(why===null){p.notionStatusError=null;wrote++;}}
        catch(err){failed++;}
      }
      if(wrote){serverSave({silent:true});toast('Notion updated for '+plural(wrote,'creator','creators')+(failed?'. Notion did not accept '+failed:'')+(skipNote?'. '+skipNote:''));}
      else if(failed)toast('Notion did not accept the change for '+plural(failed,'creator','creators')+(skipNote?'. '+skipNote:''));
    }
    await first;
    return {moved:moved.length,missing:missing.length,wrote,failed};
  }
  async function refreshRosterSource(cp,extra,redraw){
    const source=sourceOf(cp);
    if(source==='notion'){
      if(!cp.notionDatabaseId)throw Error('This campaign is not linked to a Notion database.');
      if(typeof runNotionSync!=='function')throw Error('Notion sync is unavailable.');
      if(!cp.notionMapping||!Object.values(cp.notionMapping).some(Boolean)){await healNotionMapping(cp);if(!cp.notionMapping||!Object.values(cp.notionMapping).some(Boolean)){openNotionMappingDrawer(cp);return;}}
      const result=await runNotionSync(cp,{batch:true});
      if(result.error)throw Error(result.error);
      persist(true);
      const saved=await serverSave({force:true,silent:true});
      if(!saved?.ok)throw Error('Notion refreshed, but the dashboard could not save the new creator list.');
      prepare();
      redraw();
      toast(`Notion refreshed · ${result.rows} rows · ${result.newRows} added · ${result.updated+result.adopted} updated`);
      return;
    }
    if(source==='excel'){
      if(typeof readCampaignSheet!=='function'||typeof refreshWorkbook!=='function')throw Error('Excel sync is unavailable.');
      const apply=async file=>{
        const parsed=await readCampaignSheet(file,cp.workbook);
        refreshWorkbook(cp,parsed);
        persist(true);
        const saved=await serverSave({force:true,silent:true});
        if(!saved?.ok)throw Error('Excel refreshed, but the dashboard could not save the new creator list.');
        prepare();
        redraw();
        toast(`Excel refreshed · ${parsed.length} source rows read`);
      };
      if(cp.workbook?.link){await apply(await workbookLink(cp.workbook.link));return;}
      const file=await new Promise(resolve=>{
        const input=document.createElement('input');
        input.type='file';input.accept='.xlsx,.csv';input.hidden=true;document.body.append(input);
        input.onchange=()=>{const selected=input.files&&input.files[0];input.remove();resolve(selected||null);};
        input.oncancel=()=>{input.remove();resolve(null);};
        input.click();
      });
      if(file)await apply(file);
      return;
    }
    if(!cp.websiteCampaignId)throw Error('Link this campaign to its Website campaign first.');
    const data=await api(base(cp)+'/applicants/refresh',{withRows:true});
    if(!Array.isArray(data.rows))throw Error('The Website did not return creator rows.');
    extra.rows=data.rows.slice();
    let page=data.nextPage;
    while(page){
      const more=await api(base(cp)+'/applicants?page='+page);
      extra.rows.push(...(more.rows||[]));page=more.nextPage;
    }
    extra.notice='';redraw();
    toast(`Website refreshed · ${extra.rows.length} applicants`);
  }
  function workflow(el,cp,extra){
    let rows=applicants(cp,extra);
    const allRows=rows;
    const statusFilter=extra.rosterStatus||'all',scheduleFilter=extra.rosterSchedule||'all',sortKey=extra.rosterSort||'name',sortDir=extra.rosterDir||1,search=String(extra.rosterSearch||'').trim().toLowerCase();
    rows=rows.filter(r=>{
      const statusOk=statusFilter==='all'||(statusFilter==='applied'&&['Applied','Awaiting brand','Backup'].includes(r.label))||
        (statusFilter==='vively'&&r.acceptanceStep==='vively')||(statusFilter==='brand'&&r.acceptanceStep==='brand'&&!r.uploaded)||(statusFilter==='uploaded'&&r.uploaded)||(statusFilter==='rejected'&&r.group==='rejected');
      const scheduleOk=scheduleFilter==='all'||(scheduleFilter==='scheduled'&&!!r.slot)||(scheduleFilter==='unscheduled'&&!r.slot);
      const searchOk=!search||String(r.h||'').toLowerCase().includes(search)||String(r.name||'').toLowerCase().includes(search);
      return statusOk&&scheduleOk&&searchOk;
    }).sort((a,b)=>{
      const av=sortKey==='followers'?Number(a.followers)||0:sortKey==='status'?a.label:sortKey==='visit'?a.slot:a.name||a.h;
      const bv=sortKey==='followers'?Number(b.followers)||0:sortKey==='status'?b.label:sortKey==='visit'?b.slot:b.name||b.h;
      return (typeof av==='number'?av-bv:String(av).localeCompare(String(bv)))*sortDir;
    });
    /* Visit sort (research/pm-next/295): upcoming visits nearest first, then past ones, then people with no date. Descending is that list reversed. */
    if(sortKey==='visit'){const ordered=vivelyVisitOrder(rows,r=>r.slot,r=>r.h);rows=sortDir===1?ordered:ordered.slice().reverse();}
    const snap=snapshots.get(cp.id),sel=snap?.selection;
    const tableRows=rows.map(r=>`<tr class="${r.brandAccepted&&!r.slot?'cv-unscheduled':''}"><td>${esc(r.name||'—')}</td><td>${esc(r.nationality||'—')}</td><td>${ig(r.h)}</td><td>${r.followers==null?'—':num(r.followers)}</td><td>${esc(r.label)}</td><td>${r.slot?esc(r.slot.replace('T',' ').trim()):r.brandAccepted?'<span class="pill amber">Not scheduled</span>':'<span class="pill grey" title="A visit date is available after acceptance">Locked</span>'}${r.brandAccepted&&!r.slot?` <a class="btn xs" href="#/campaigns/${esc(cp.id)}/booking">Open Schedule</a>`:''}</td></tr>`);
    const boardRows=allRows;
    /* Multi-select (research/pm-next/289). The picked set lives in `extra`, which is made per Creators tab mount, so it never
       outlives the board. Keys are the creator's handle, not the row number, so a late applicants answer cannot move a tick. */
    const keyOf=boardRows.map(boardKey);
    const pickedSet=extra.boardPick||(extra.boardPick=boardSelection(BULK_MAX));
    pickedSet.keep(new Set(keyOf));
    const boardHtml=`<section class="cv-status-board-wrap"><div class="cv-status-board-head"><div><h3>Creator status board</h3><p>Drag a creator to another status, or use the menu on their card. Tick several cards to move them together, up to ${BULK_MAX} at a time.</p></div></div><div class="cv-status-board">${BOARD_COLUMNS.map(([key,label])=>{
      const items=boardRows.map((r,i)=>({r,i})).filter(x=>boardStatus(x.r)===key);
      return `<section class="cv-status-column" data-board-status="${key}"><header><label class="cv-pick"><input type="checkbox" data-board-all="${key}" aria-label="Select all in ${esc(label)} (${items.length})" ${items.length?'':'disabled'}></label><strong>${label}</strong><span>${items.length}</span></header><div class="cv-status-list">${items.map(({r,i})=>`<article class="cv-status-card${pickedSet.has(keyOf[i])?' is-selected':''}" draggable="true" data-board-row="${i}" data-board-key="${esc(keyOf[i])}"><label class="cv-pick"><input type="checkbox" data-board-pick="${esc(keyOf[i])}" aria-label="Select ${esc(r.name||r.h||'this creator')}" ${pickedSet.has(keyOf[i])?'checked':''}></label><strong>${esc(r.name||'—')}</strong>${ig(r.h)}<small>${r.followers==null?'—':num(r.followers)} followers${r.slot?' · '+esc(r.slot.replace('T',' ')):''}</small><label>Move to<select data-board-move="${i}">${BOARD_COLUMNS.map(([v,l])=>`<option value="${v}" ${v===key?'selected':''}>${l}</option>`).join('')}</select></label></article>`).join('')||'<div class="cv-status-empty">No creators</div>'}</div></section>`;
    }).join('')}</div><div class="cv-bulk-bar" data-bulk-bar role="region" aria-label="Move selected creators" hidden><span class="cv-bulk-count" data-bulk-count>0 selected</span><span class="cv-bulk-hint">Up to ${BULK_MAX} at a time</span><label class="cv-bulk-to">Move to<select data-bulk-status><option value="">Choose status</option>${BOARD_COLUMNS.map(([v,l])=>`<option value="${v}">${l}</option>`).join('')}</select></label><button type="button" class="btn primary sm" data-bulk-go disabled>Move</button><button type="button" class="btn ghost sm" data-bulk-clear>Clear</button></div><div class="cv-bulk-live" role="status" aria-live="polite" data-bulk-live></div></section>`;
    el.innerHTML=`<div class="card cv-work"><div class="cv-flex cv-brand-review-head"><h3>Brand review · ${sel?esc(sel.state.replace('_',' ')):'Unavailable'}</h3>
      <div class="cv-brand-actions"><a class="btn sm" href="/campaign/${encodeURIComponent(cp.id)}#creators" target="_blank" rel="noopener">Manage applicants & brand access ↗</a>
      <button class="btn sm" data-copy>Copy brand link</button>
      <button class="btn primary sm" data-send ${!sel||sel.state!=='open'?'disabled':''}>Send confirmed list to brand</button></div></div>
      <p>Confirm creators first. Sending updates the brand portal. Share the link separately.</p>
      <div class="cv-roster-tools"><strong>All applicants · ${rows.length}</strong><button class="btn xs" type="button" data-refresh-creators ${extra.refreshing?'disabled':''}>${extra.refreshing?'Refreshing…':'Refresh creators ↻'}</button><label class="cv-roster-search">Search<input type="search" data-roster-search value="${esc(extra.rosterSearch||'')}" placeholder="Name or Instagram handle"/></label><label>Status<select data-roster-status><option value="all" ${statusFilter==='all'?'selected':''}>All</option><option value="applied" ${statusFilter==='applied'?'selected':''}>Applied</option><option value="vively" ${statusFilter==='vively'?'selected':''}>Vively accepted</option><option value="brand" ${statusFilter==='brand'?'selected':''}>Brand accepted</option><option value="uploaded" ${statusFilter==='uploaded'?'selected':''}>Uploaded</option><option value="rejected" ${statusFilter==='rejected'?'selected':''}>Rejected</option></select></label><label>Schedule<select data-roster-schedule><option value="all" ${scheduleFilter==='all'?'selected':''}>All</option><option value="scheduled" ${scheduleFilter==='scheduled'?'selected':''}>Scheduled</option><option value="unscheduled" ${scheduleFilter==='unscheduled'?'selected':''}>Not scheduled</option></select></label><label>Sort by<select data-roster-sort><option value="name" ${sortKey==='name'?'selected':''}>Name</option><option value="followers" ${sortKey==='followers'?'selected':''}>Followers</option><option value="status" ${sortKey==='status'?'selected':''}>Status</option><option value="visit" ${sortKey==='visit'?'selected':''}>Visit · KST</option></select></label><button class="btn xs" data-roster-dir>${sortDir===1?'Ascending ↑':'Descending ↓'}</button></div><span role="status">${esc(extra.notice||'')}</span>
      <div class="tbl-wrap"><table class="tbl"><thead><tr>${['Name','Nationality','Instagram','Followers','Status','Visit · KST'].map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${tableRows.join('')||'<tr><td colspan="6"><div class="empty">No applicants match these filters.</div></td></tr>'}</tbody></table></div>${boardHtml}</div>`;
    el.querySelector('[data-roster-search]').oninput=e=>{extra.rosterSearch=e.target.value;const cursor=e.target.selectionStart;workflow(el,cp,extra);const input=el.querySelector('[data-roster-search]');input.focus();input.setSelectionRange(cursor,cursor);};
    el.querySelector('[data-roster-status]').onchange=e=>{extra.rosterStatus=e.target.value;workflow(el,cp,extra);};
    el.querySelector('[data-roster-schedule]').onchange=e=>{extra.rosterSchedule=e.target.value;workflow(el,cp,extra);};
    el.querySelector('[data-roster-sort]').onchange=e=>{extra.rosterSort=e.target.value;workflow(el,cp,extra);};
    el.querySelector('[data-roster-dir]').onclick=()=>{extra.rosterDir=-sortDir;workflow(el,cp,extra);};
    el.querySelector('[data-refresh-creators]').onclick=async e=>{
      if(extra.refreshing)return;
      extra.refreshing=true;extra.notice='Refreshing '+({notion:'Notion',excel:'Excel',website:'Website'}[sourceOf(cp)]||'source')+' creators…';
      workflow(el,cp,extra);
      try{await refreshRosterSource(cp,extra,()=>{if(el.isConnected)workflow(el,cp,extra);});}
      catch(error){toast(error.message||'Creator refresh failed.');}
      finally{extra.refreshing=false;extra.notice='';if(el.isConnected)workflow(el,cp,extra);}
    };
    const currentBoardStatus=r=>boardStatus(r);
    const moveStatus=(r,next)=>{
      const previous=currentBoardStatus(r);if(!r||next===previous)return;
      const early=notReadyText();
      if(early){toast(early);workflow(el,cp,extra);return;}
      const names=BOARD_NAMES;
      const dlg=document.createElement('dialog');dlg.className='cv-status-confirm';
      dlg.innerHTML=`<form method="dialog"><h3>Move creator?</h3><p>Move <strong>${esc(r.name||r.h||'this creator')}</strong> from <strong>${names[previous]}</strong> to <strong>${names[next]}</strong>?</p><div class="cv-status-confirm-actions"><button class="btn" value="no">No</button><button class="btn primary" value="yes">Yes, move creator</button></div></form>`;
      document.body.append(dlg);dlg.showModal();
      dlg.addEventListener('close',()=>{
        const accepted=dlg.returnValue==='yes';dlg.remove();if(!accepted){if(el.isConnected)workflow(el,cp,extra);return;}
        if(!el.isConnected)return toast('Could not move '+String(r.name||r.h||'this creator').slice(0,40)+': the board was redrawn while you were choosing. Please try again.');
        const late=notReadyText();
        if(late){toast(late);workflow(el,cp,extra);return;}
        const p=applyBoardMove(cp,r,next);
        if(!p)return toast('Could not move '+String(r.name||r.h||'this creator').slice(0,40)+': '+noRecordWhy(r)+'.');
        persist(true);render();
        if(sourceOf(cp)==='notion'&&p.notionPageId)syncStageToNotion(p,p.stage);
        serverSave({silent:true}).then(result=>toastAfterSave(`${r.name||r.h} moved to ${BOARD_NAMES[next]}`,result));
      });
    };
    /* Bulk move. Selecting only toggles classes, checkbox state and the action bar: the board is not drawn again. */
    const bar=el.querySelector('[data-bulk-bar]'),live=el.querySelector('[data-bulk-live]');
    const goBtn=el.querySelector('[data-bulk-go]'),toSel=el.querySelector('[data-bulk-status]');
    const say=text=>{live.textContent='';live.textContent=text;};
    const colKeys=key=>boardRows.map((r,i)=>boardStatus(r)===key?keyOf[i]:null).filter(k=>k!==null);
    const paintPicks=()=>{
      const n=pickedSet.size();
      el.querySelectorAll('[data-board-key]').forEach(card=>{
        const on=pickedSet.has(card.dataset.boardKey);
        card.classList.toggle('is-selected',on);
        const box=card.querySelector('[data-board-pick]');if(box&&box.checked!==on)box.checked=on;
      });
      el.querySelectorAll('[data-board-all]').forEach(box=>{
        const st=pickedSet.state(colKeys(box.dataset.boardAll));
        box.checked=st==='all';box.indeterminate=st==='some';
      });
      bar.hidden=n===0;
      el.querySelector('[data-bulk-count]').textContent=n+' selected';
      goBtn.disabled=!n||!toSel.value;
    };
    paintPicks();
    el.querySelectorAll('[data-board-pick]').forEach(box=>box.onchange=()=>{
      const ok=pickedSet.toggle(box.dataset.boardPick,box.checked);
      paintPicks();
      say(ok?pickedSet.size()+' selected':'Limit reached: up to '+BULK_MAX+' creators in one move. '+pickedSet.size()+' selected');
    });
    el.querySelectorAll('[data-board-all]').forEach(box=>box.onchange=()=>{
      const keys=colKeys(box.dataset.boardAll),st=pickedSet.state(keys);
      const on=st!=='all'&&pickedSet.size()<BULK_MAX;
      const r=pickedSet.column(keys,on);
      paintPicks();
      say(!on&&st==='none'?'Limit reached: up to '+BULK_MAX+' creators in one move. '+pickedSet.size()+' selected':
        pickedSet.size()+' selected'+(r.capped?'. Limit reached: up to '+BULK_MAX+' creators in one move':''));
    });
    toSel.onchange=paintPicks;
    el.querySelector('[data-bulk-clear]').onclick=()=>extra.boardClear();
    /* the Escape listener is added once per Creators tab mount and always calls the newest draw of the board */
    extra.boardClear=()=>{pickedSet.clear();toSel.value='';paintPicks();say('Selection cleared');};
    if(!extra.boardEsc){
      extra.boardEsc=e=>{
        if(!el.isConnected){document.removeEventListener('keydown',extra.boardEsc);return;}
        if(e.key!=='Escape'||!pickedSet.size()||document.querySelector('dialog[open]'))return;
        extra.boardClear();
      };
      document.addEventListener('keydown',extra.boardEsc);
    }
    goBtn.onclick=()=>{
      const next=toSel.value;if(!next||!pickedSet.size())return;
      const early=notReadyText();
      if(early){toast(early);return;}
      const plan=planBulkMove(cp,boardRows.map((r,i)=>({r,key:keyOf[i]})),pickedSet,next);
      if(!plan.moving.length){toast('Everyone selected is already in '+BOARD_NAMES[next]+'.');return;}
      const lines=bulkConfirmLines(plan);
      const dlg=document.createElement('dialog');dlg.className='cv-status-confirm';
      dlg.innerHTML=`<form method="dialog"><h3>${esc(lines.title)}</h3>${lines.body.map(t=>`<p>${t}</p>`).join('')}<div class="cv-status-confirm-actions"><button class="btn" value="no">No</button><button class="btn primary" value="yes">${esc(lines.yes)}</button></div></form>`;
      document.body.append(dlg);dlg.showModal();
      dlg.addEventListener('close',()=>{
        const accepted=dlg.returnValue==='yes';dlg.remove();
        if(!accepted)return;
        if(!el.isConnected)return toast('Could not move '+plural(plan.moving.length,'creator','creators')+' ('+namesOf(plan.moving)+'): the board was redrawn while you were choosing. Please try again.');
        const late=notReadyText();
        if(late){toast(late);return;}
        pickedSet.clear();
        runBulkMove(cp,plan,next).catch(err=>toast('Could not finish the move: '+(err&&err.message||'unexpected error')+'. Check the board and try again.'));
      });
    };
    el.querySelectorAll('[data-board-move]').forEach(select=>select.onchange=()=>moveStatus(boardRows[Number(select.dataset.boardMove)],select.value));
    let draggedRow=null;
    el.querySelectorAll('[data-board-row]').forEach(card=>{
      card.ondragstart=()=>{draggedRow=Number(card.dataset.boardRow);card.classList.add('is-dragging');};
      card.ondragend=()=>{draggedRow=null;card.classList.remove('is-dragging');};
    });
    el.querySelectorAll('[data-board-status]').forEach(column=>{
      column.ondragover=e=>{e.preventDefault();column.classList.add('is-over');};
      column.ondragleave=e=>{if(!column.contains(e.relatedTarget))column.classList.remove('is-over');};
      column.ondrop=e=>{e.preventDefault();column.classList.remove('is-over');if(draggedRow!=null)moveStatus(boardRows[draggedRow],column.dataset.boardStatus);};
    });
    el.querySelector('[data-copy]').onclick=()=>copyBrandLink(cp.id);
    el.querySelector('[data-send]').onclick=async e=>{
      const btn=e.currentTarget;btn.disabled=true;
      try {
        const url=base(cp);
        if(linked(cp)){
          const data=await api(url+'/applicants');
          const ids=data.rows.filter(a=>a.canSend && ['confirmed','approved','done'].includes(a.status)&&!a.sent).map(a=>a.id);
          if(data.truncated)throw Error('Review the complete applicant list first.');
          if(!ids.length)throw Error('No new confirmed applicants to send.');
          if(!confirm('Share '+ids.length+' confirmed applicants on the brand portal?'))return;
          await api(url+'/shortlist',{applicationIds:ids,sent:true});
        }else{
          if(!confirm('Share the saved confirmed roster on the brand portal?'))return;
          const saved=await serverSave();
          if(!saved.ok)throw Error('Save the roster before sharing it.');
          await api(url+'/send-confirmed',{});
        }
        toast('Brand list updated');render();
      }catch(err){toast(err.message);}finally{btn.disabled=false;}
    };
  }
  function scheduleInfo(el,cp,extra){
    const website=!!cp.websiteCampaignId||cp.source==='website';
    const f=extra.websiteFields||{},local=cp.visitInfo||{};
    const address=website?String(f.venueAddress||''):String(local.venueAddress??cp.venueAddress??'');
    const dates=website?(f.visitSlots||[]):(local.visitSlots||cp.visitSlots||[]);
    const times=website?(f.visitTimeSlots||[]):(local.visitTimeSlots||cp.visitTimeSlots||[]);
    const defaultRange=()=>({start:'10:00',last:'17:00',closed:false,breakEnabled:false,breakStart:'12:00',breakEnd:'13:00'});
    let config=local.availability||{mode:'same',interval:'30',maxPerSlot:'1',duration:'60',ranges:{same:defaultRange()}};
    if(!config.ranges)config.ranges={same:defaultRange()};
    const modes=[['same','Same every day'],['weekend','Different weekdays & weekends'],['day','Different by day']];
    const dayNames=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
    const groupNames=config.mode==='same'?['All days (Mon–Sun)']:config.mode==='weekend'?['Weekdays (Mon–Fri)','Weekends (Sat–Sun)']:dayNames;
    const rangeKey=(i)=>config.mode==='same'?'same':config.mode==='weekend'?(i===0?'weekdays':'weekends'):dayNames[i].toLowerCase();
    const timeOptions=()=>Array.from({length:73},(_,i)=>{const mins=360+i*15,h=Math.floor(mins/60),m=mins%60,v=`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;return `<option value="${v}">${v}</option>`}).join('');
    const pick=(value)=>timeOptions().replace(`value="${value}"`,`value="${value}" selected`);
    const set=website?!!(address.trim()&&(dates.length||times.length)):!!(local.submitted&&address.trim()&&config.ranges);
    const rangeMarkup=(key,label)=>{const r={...defaultRange(),...(config.ranges[key]||{})};const start=Math.max(0,(Number(r.start.slice(0,2))*60+Number(r.start.slice(3,5))-360)/60);const end=Math.max(start,(Number(r.last.slice(0,2))*60+Number(r.last.slice(3,5))-360)/60);const left=Math.min(100,start/18*100),width=Math.max(1,Math.min(100-left,(end-start)/18*100));const breakLeft=Math.max(left,Math.min(100,(Number(r.breakStart.slice(0,2))*60+Number(r.breakStart.slice(3,5))-360)/1080*100));const breakWidth=r.breakEnabled?Math.max(0,Math.min(100-breakLeft,(Number(r.breakEnd.slice(0,2))*60+Number(r.breakEnd.slice(3,5))-360)/1080*100-breakLeft)):0;return `<div class="cv-hour-card ${r.closed?'is-closed':''}" data-hour-card="${key}"><div class="cv-hour-head"><strong>${label}</strong>${config.mode==='day'?`<label class="cv-closed"><input type="checkbox" data-range="${key}" data-field="closed" ${r.closed?'checked':''}> Closed</label>`:''}</div><div class="cv-hour-range"><label>Start time<select data-range="${key}" data-field="start" ${r.closed?'disabled':''}>${pick(r.start)}</select></label><span>to</span><label>Last start time<select data-range="${key}" data-field="last" ${r.closed?'disabled':''}>${pick(r.last)}</select></label></div><button type="button" class="cv-break-toggle" data-break="${key}" ${r.closed?'disabled':''}>${r.breakEnabled?'− Hide break time':'+ Set break time'}</button>${r.breakEnabled?`<div class="cv-break-range"><label>Break starts<select data-range="${key}" data-field="breakStart">${pick(r.breakStart)}</select></label><label>Break ends<select data-range="${key}" data-field="breakEnd">${pick(r.breakEnd)}</select></label></div>`:''}<div class="cv-hour-timeline" aria-label="Available hours from 06:00 to 24:00"><i style="left:${left}%;width:${width}%"></i>${r.breakEnabled?`<b style="left:${breakLeft}%;width:${breakWidth}%"></b>`:''}</div><div class="cv-hour-scale"><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div></div>`};
    el.innerHTML=`<section class="card cv-schedule-info">
      <div class="cv-flex"><div><h3>Visit info</h3><p class="card-sub">${website?'Synced from the website campaign visit form.':'Manage visit information for this campaign.'}</p></div>
      <span class="pill ${set?'green':'yellow'}">${set?'Schedule set':'Schedule unset'}</span></div>
      ${website?`<div class="cv-visit-fields"><div><small>Visit address</small><strong>${esc(address||'Not provided')}</strong></div><div><small>Available dates</small><strong>${esc(dates.length?dates.join('\n'):'Not provided')}</strong></div><div><small>Available date & time slots · KST</small><strong>${esc(times.length?times.join('\n'):'Not provided')}</strong></div></div>
        <button class="btn sm" data-schedule-brand-link>Copy brand portal link</button>`:
        `<div class="cv-visit-form"><label>Visit address<input data-visit-address value="${esc(address)}" placeholder="Venue address"/></label>
        <label>Available dates · one per line<textarea data-visit-dates rows="2" placeholder="YYYY-MM-DD\nYYYY-MM-DD">${esc(dates.join('\n'))}</textarea></label>
        <section class="cv-availability"><div><h4>When creators can come</h4><p>Enter the hours creators are allowed to visit (not regular store business hours).</p></div><div class="cv-segments" role="group" aria-label="Scheduling mode">${modes.map(([v,l])=>`<button type="button" data-mode="${v}" class="${config.mode===v?'active':''}">${l}</button>`).join('')}</div>${groupNames.map((label,i)=>rangeMarkup(rangeKey(i),label)).join('')}<p class="cv-hour-note">'Last start time' is the latest time a creator can begin their visit. The visit may finish after this time.</p></section>
        <section class="cv-slot-settings"><h4>Visit start interval</h4><div class="cv-segments cv-interval">${[['30','Every 30 min'],['60','Every 1 hour']].map(([v,l])=>`<button type="button" data-interval="${v}" class="${config.interval===v?'active':''}">${l}</button>`).join('')}</div><p>${config.interval==='30'?'With 30-min intervals, visits can start at 10:00, 10:30, 11:00, etc.':'Visits can start once every hour.'}</p><h4>Number of creators & visit duration</h4><div class="cv-capacity-grid"><label>Max creators per slot<select data-capacity><option value="1">1 creator</option><option value="2">2 creators</option><option value="3">3 creators</option><option value="4">4 creators</option><option value="5">5 creators</option><option value="6">6 creators</option></select><small>Number of creators who can visit together at the same time slot.</small></label><label>Visit duration<select data-duration><option value="30">30 minutes</option><option value="45">45 minutes</option><option value="60">1 hour</option><option value="90">1 hour 30 minutes</option><option value="120">2 hours</option></select><small>Estimated time from arrival until filming is finished and they leave.</small></label></div></section>
        <div class="cv-visit-actions"><label class="cv-visit-set"><input type="checkbox" data-visit-set ${local.submitted?'checked':''}/> Mark schedule as set</label><button class="btn primary sm" data-visit-save>Save visit info</button></div></div>`}
    </section><div id="cvSheetSync"></div><div id="cvBookingBoard"></div>`;
    if(window.sheetSyncUI)sheetSyncUI.mount(el.querySelector('#cvSheetSync'),cp,extra.sheetSync||{ready:false,why:'loading'});
    if(website){el.querySelector('[data-schedule-brand-link]').onclick=()=>copyBrandLink(cp.id);return;}
    el.querySelector('[data-capacity]').value=config.maxPerSlot||'1';el.querySelector('[data-duration]').value=config.duration||'60';
    const redraw=()=>{local.venueAddress=el.querySelector('[data-visit-address]').value;const d=el.querySelector('[data-visit-dates]').value.trim();local.visitSlots=d?d.split(/\n+/).map(x=>x.trim()).filter(Boolean):[];local.availability=config;scheduleInfo(el,cp,extra);bookingTab(el.querySelector('#cvBookingBoard'),cp);};
    el.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{config.mode=b.dataset.mode;redraw();});
    el.querySelectorAll('[data-interval]').forEach(b=>b.onclick=()=>{config.interval=b.dataset.interval;redraw();});
    el.querySelectorAll('[data-range]').forEach(input=>input.onchange=()=>{const key=input.dataset.range;config.ranges[key]||=defaultRange();config.ranges[key][input.dataset.field]=input.type==='checkbox'?input.checked:input.value;redraw();});
    el.querySelectorAll('[data-break]').forEach(b=>b.onclick=()=>{const key=b.dataset.break;config.ranges[key]||=defaultRange();config.ranges[key].breakEnabled=!config.ranges[key].breakEnabled;redraw();});
    el.querySelector('[data-capacity]').onchange=e=>{config.maxPerSlot=e.target.value;local.availability=config;};el.querySelector('[data-duration]').onchange=e=>{config.duration=e.target.value;local.availability=config;};
    el.querySelector('[data-visit-save]').onclick=async e=>{
      const button=e.currentTarget,addr=el.querySelector('[data-visit-address]').value.trim(),dayText=el.querySelector('[data-visit-dates]').value.trim(),submitted=el.querySelector('[data-visit-set]').checked;
      if(submitted&&(!addr||!dayText))return toast('Add a visit address and at least one available date before setting the schedule.');
      button.disabled=true;
      cp.visitInfo={...local,venueAddress:addr,visitSlots:dayText?dayText.split(/\n+/).map(x=>x.trim()).filter(Boolean):[],visitTimeSlots:times,availability:config,submitted};
      cp.venueAddress=addr;cp.visitSlots=cp.visitInfo.visitSlots;cp.visitTimeSlots=cp.visitInfo.visitTimeSlots;
      persist(true);
      try{const saved=await serverSave();if(!saved?.ok)throw Error('Visit info could not be saved to the server.');toast(submitted?'Schedule set.':'Visit info saved.');}
      catch(err){toast(err.message);button.disabled=false;}
      scheduleInfo(el,cp,extra);
      bookingTab(el.querySelector('#cvBookingBoard'),cp);
    };
  }
  function attach(mount,cp,tab){
    const area=document.createElement('div');
    mount.prepend(area);
    const extra={rows:[],notice:''};
    const update=()=>{
      const status=document.getElementById('cpStatus');
      if(status)status.innerHTML=options(cp);
    if(tab==='roster')workflow(area,cp,extra);
      if(tab==='messages')messages(area,cp,extra);
      if(tab==='calendar')calendar(area,cp);
      if(tab==='booking'){
        const snap=snapshots.get(cp.id)||{};
        const accepted=(snap.selection?.decisions||[]).filter(x=>x.choice==='accept'&&x.slot).map(x=>({handle:x.handle,visitDate:x.slot.slice(0,10),visitTime:x.slot.slice(11,16)}));
        const acceptedCreators=(snap.selection?.decisions||[]).filter(x=>x.choice==='accept').map(x=>({handle:x.handle,slot:x.slot||'',state:x.slotState||'',proposed:x.slotProposed||'',answeredAt:x.slotAnsweredAt||null,by:x.slotBy||''}));
        const acceptedHandles=new Set(acceptedCreators.map(x=>normHandle(x.handle)));
        const synced=new Map((snap.booked||[]).map(x=>[normHandle(x.handle),x]));
        accepted.forEach(x=>synced.set(normHandle(x.handle),x));
        /* A Vively-side date is the operational source of truth. Fold local/admin
           overrides onto the portal snapshot, and hide a cancelled visit. */
        partsOf(cp.id).forEach(p=>{
          const h=byCreator[p.creatorId]?.handle, key=normHandle(h);
          if(!key||!acceptedHandles.has(key))return;
          if(p.attendance==='cancelled'){synced.delete(key);return;}
          if(p.confirmedVisitAt){const slot=String(p.confirmedVisitAt).replace(' ','T');synced.set(key,{handle:h,visitDate:slot.slice(0,10),visitTime:slot.slice(11,16)});}
        });
        BOOKING.brandVisits=[...synced.values()];
        BOOKING.brandAccepted=acceptedCreators;
        /* the sheet sync card needs a sent brand list with at least one brand-accepted creator (the server checks again) */
        const listState=snap.selection?.state,listSent=['sent','change_requested'].includes(listState);
        extra.sheetSync={ready:listSent&&acceptedCreators.length>0,why:!snap.selection?'loading':!listSent?'notsent':'none',onChange:()=>{const started=beginRead(cp.id);api(base(cp)+'/summary').then(data=>{if(mount.isConnected&&acceptSummary(cp.id,data,started)){cards.delete(cp.id);update();}}).catch(()=>{});}};
        scheduleInfo(area,cp,extra);
        bookingTab(area.querySelector('#cvBookingBoard'),cp);
      }
    };
    if(tab==='messages'||tab==='roster'){
      /* A campaign can link a Website page for its brand portal while Notion
         remains the roster source. Loading Website applicants here made the
         stale Website copy win the handle de-duplication in applicants(),
         hiding creators and edits that had just arrived from Notion. Only
         hydrate this overlay when Website actually owns the roster. */
      if(cp.websiteCampaignId&&sourceOf(cp)==='website'){
        extra.notice='Loading website applicants…';
        api(base(cp)+'/applicants').then(async data=>{
          extra.rows=data.rows;
          extra.notice=data.truncated?'Loading remaining applicants…':'';
          if(data.truncated && data.nextPage){
            let page=data.nextPage;
            while(page && mount.isConnected){
              const batch=await api(base(cp)+'/applicants?page='+page);
              extra.rows.push(...batch.rows);
              page=batch.nextPage;
            }
            extra.notice='';
          }else if(data.truncated)extra.notice='The website returned an incomplete list.';
        }).catch(()=>{extra.notice='Website applications unavailable or incomplete. Check your approver access.';}).finally(()=>{if(mount.isConnected)update();});
      }
      if(tab==='messages'){
        api('/api/booking/campaign/'+encodeURIComponent(cp.id)).then(data=>{extra.booking=data;if(mount.isConnected)update();}).catch(()=>{});
        if(cp.websiteCampaignId)api('/api/website/campaign?id='+encodeURIComponent(cp.websiteCampaignId)).then(data=>{extra.fields=data.data.fields;if(mount.isConnected)update();}).catch(()=>{});
      }
    }
    if(tab==='booking'){const started=beginRead(cp.id);api(base(cp)+'/summary').then(data=>{
      if(!mount.isConnected)return;
      if(acceptSummary(cp.id,data,started)){cards.delete(cp.id);update();}
    }).catch(()=>{});}
    if(tab==='booking'&&cp.websiteCampaignId){
      const loadVisitInfo=()=>api('/api/website/campaign?id='+encodeURIComponent(cp.websiteCampaignId)).then(data=>{
        const next=data.data?.fields||{};
        if(JSON.stringify(next)!==JSON.stringify(extra.websiteFields||{})){extra.websiteFields=next;if(mount.isConnected)update();}
      }).catch(()=>{});
      loadVisitInfo();
      extra.visitInfoTimer=setInterval(()=>{if(mount.isConnected)loadVisitInfo();else clearInterval(extra.visitInfoTimer);},30000);
    }
    update();
    let last=JSON.stringify(snapshots.get(cp.id));
    async function refresh(){
      if(!mount.isConnected)return;
      if(!document.hidden){
        try{
          const started=beginRead(cp.id);
          const data=await api(base(cp)+'/summary');
          if(!mount.isConnected)return;
          const next=JSON.stringify({selection:data.selection,booked:data.booked});
          if(next!==last&&acceptSummary(cp.id,data,started)){last=next;cards.delete(cp.id);update();}
        }catch{if(mount.isConnected && snapshots.delete(cp.id)){last='';update();}}
      }
      if(mount.isConnected)setTimeout(refresh,30000);
    }
    if(linked(cp))loadListings().then(()=>{if(mount.isConnected)update();}).catch(()=>{});
    refresh();
  }
  /* the status board helpers, reached by tests/board-bulk-move.test.mjs as campaignUI.attach.board (the older tests rebuild the return line by text, so it stays as it was) */
  /* the calendar status helpers, reached by index.html and tests/calendar-status.test.mjs as campaignUI.attach.* (the return line stays as it was) */
  attach.statusBucket=statusBucket;attach.calStatus=calStatus;attach.calLegend=calLegend;attach.calGlyph=calGlyph;
  attach.board={boardSelection,boardStatus,boardKey,applyBoardMove,planBulkMove,bulkConfirmLines,runBulkMove,BULK_MAX,BOARD_NAMES};
    return {messageText,applicants,people,grid,linked,options,setStage,stage,sourceOf,filterCampaigns,content,report,attach,accepted,pending,isAccepted,totals,loadListings,refreshWebsiteCampaigns,home,openReminder,beginRead,noteSaved,acceptSummary,prepare};
})();
