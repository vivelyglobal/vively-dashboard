/* Same layout for staff and the read-only brand snapshot. */
function campaignReport(root, title, entries, actions = {}) {
  const html = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt = n => Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
  const percent = n => Number.isFinite(n) ? n.toFixed(2)+'%' : '—';
  const rows = [...entries].sort((a,b)=>b.views-a.views);
  const sum = k => rows.reduce((acc,r)=>acc+(Number(r[k])||0),0);
  const rates = rows.map(r=>r.postEr).filter(Number.isFinite);
  const daily = new Map();
  for(const r of rows) if(r.date) daily.set(r.date,(daily.get(r.date)||0)+(Number(r.views)||0));
  let ko = !actions.share, panel = 0;
  const t = (en,kr)=>ko?kr:en;
  const table = (labels,data)=>`<div class="tbl-wrap"><table class="tbl"><thead><tr>${labels.map(x=>'<th>'+x+'</th>').join('')}</tr></thead><tbody>${data.map(line=>'<tr>'+line.map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`;
  function draw(){
    const titles = ko?['성과 요약','핵심 내용','성과 추이','전체 게시물']:['Overview','Highlights','Trends','All posts'];
    const names = ko?['총 게시물','총 조회수','총 좋아요','총 댓글','총 리포스트','평균 반응률']:['Total posts','Total views','Total likes','Total comments','Total reposts','Average ER'];
    const values = [fmt(rows.length),fmt(sum('views')),fmt(sum('likes')),fmt(sum('comments')),fmt(sum('reposts')),rates.length?percent(rates.reduce((a,b)=>a+b,0)/rates.length):'—'];
    const link = r => /^https?:\/\//i.test(r.url)?`<a href="${html(r.url)}" target="_blank" rel="noopener noreferrer">${t('View post','게시물 보기')} ↗</a>`:'—';
    const labels=['Instagram',t('Post','게시물'),t('Views','조회수'),t('Likes','좋아요'),t('Comments','댓글'),t('Saved','저장'),t('ER','반응률')];
    const postRows=rows.map(r=>[html(r.handle),link(r),fmt(r.views),fmt(r.likes),fmt(r.comments),fmt(r.saves),percent(r.postEr)]);
    const body=[
      `<p>${t('Cumulative performance across campaign posts.','게시물의 누적 성과를 주요 지표로 확인합니다.')}</p>
      <div class="cv-kpis">${names.map((n,i)=>`<div><b>${values[i]}</b>${n}</div>`).join('')}</div>
      <p>${t('Average ER uses reported post engagement rates only.','평균 반응률은 유효한 게시물별 반응률의 산술 평균입니다. 누락된 수치는 제외됩니다.')}</p>
      <div class="cv-flex"><h3>${t('Top 3 by views','조회수 TOP 3')}</h3><button data-panel="3">${t('View all posts','전체 게시물 보기')} ↗</button></div>
      <div class="cv-kpis">${rows.slice(0,3).map((r,i)=>`<div><small>0${i+1} / TOP VIEWS</small><h3>${html(r.handle)}</h3>${fmt(r.views)} ${labels[2]} · ${link(r)}</div>`).join('')||t('No posts yet.','게시물이 없습니다.')}</div>`,
      table(labels,postRows.slice(0,3)),
      table([t('Post date','게시일'),labels[2]],[...daily.keys()].sort().map(d=>[html(d),fmt(daily.get(d))])),
      table(labels,postRows)
    ];
    root.innerHTML=`<section class="cv-report" lang="${ko?'ko':'en'}">
      <div class="cv-flex cv-tools"><strong>${html(title)}</strong><button data-lang>${ko?'English':'한국어'}</button><button data-refresh>${t('Refresh','새로고침')} ↻</button><button data-csv>${t('Download CSV','CSV 내보내기')} ↓</button><button data-copy>${t('Copy link','링크 복사')}</button></div>
      <nav>${titles.map((l,i)=>`<button data-panel="${i}" aria-pressed="${panel===i}">${l}</button>`).join('')}</nav>
      <small>0${panel+1} / ${['OVERVIEW','HIGHLIGHTS','TRENDS','POSTS'][panel]}</small>
      <h2>${panel?titles[panel]:t('Campaign performance','캠페인 성과 요약')}</h2>${body[panel]}
      ${actions.sent?`<div class="cv-flex no-print"><button data-print>${t('Generate report / PDF','보고서 / PDF 생성')}</button><button data-sent>${t('Mark report sent','보고서 발송 완료')}</button></div>`:''}</section>`;
    root.onclick=async e=>{
      const btn=e.target,d=btn.dataset;
      if(d.panel!=null){panel=Number(d.panel);draw();}
      if('lang' in d){ko=!ko;draw();}
      if('refresh' in d)actions.refresh?actions.refresh():location.reload();
      if('copy' in d){
        btn.disabled=true;
        try{
          if(actions.share)await actions.share();
          else {await navigator.clipboard.writeText(location.href);btn.textContent=t('Copied','복사 완료');}
        }catch(err){if(actions.error)actions.error(err.message);else prompt(t('Copy link','링크 복사'),location.href);}
        finally{btn.disabled=false;}
      }
      if('csv' in d){
        const lines=[labels,...rows.map(r=>[r.handle,r.url,r.views,r.likes,r.comments,r.saves,percent(r.postEr)])];
        const csv=lines.map(line=>line.map(x=>'"'+String(x??'').replace(/^([\s\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]*[=+@-]|[\t\r])/,"'$1").replace(/"/g,'""')+'"').join(',')).join('\r\n');
        const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));a.download='campaign.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      }
      if('print' in d){panel=0;draw();window.print();actions.printed();}
      if('sent' in d)actions.sent();
    };
  }
  draw();
}
