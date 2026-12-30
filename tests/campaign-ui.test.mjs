import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function dashboard(){
  const entries = [{campaignId:'x',creatorId:'a', stage:'confirmed'}];
  const creators=[{id:'a',handle:'@min'}],campaigns=[{id:'x',name:'X'}];
  const context = vm.createContext({
    DB:{participants:entries,creators,campaigns},attendanceOf:p=>p.attendance||'',
    visitSlotOf:p=>p.confirmedVisitAt||p.visitAt||'', partsOf:()=>entries, byCreator:{a:creators[0]},byCampaign:{x:campaigns[0]}, normHandle:h=>String(h||'').replace(/^@/,''),
    STAGE_IDX:{sourced:0,contacted:1,replied:2,shortlisted:3,confirmed:4,shipped:5,submitted:6,review:7,live:8,dropped:9}
  });
  const source = fs.readFileSync(new URL('../campaign-ui.js',import.meta.url),'utf8');
  vm.runInContext(source.replace('return {messageText,applicants,people,grid,linked,options,setStage,stage,sourceOf,filterCampaigns,content,report,attach,accepted,pending,isAccepted,totals,loadListings,refreshWebsiteCampaigns,home,openReminder,beginRead,noteSaved,acceptSummary};','return {cards,listings,pending,totals,accepted,messageText,applicants,people,grid,linked,filterCampaigns,sourceOf,stage,setStage};')+';this.ui=campaignUI',context);
  return {ui:context.ui,entries};
}
test('website recruitment, report, closure, and manual override',()=>{
  const {ui,entries}=dashboard();
  const cp={id:'x',websiteCampaignId:'w',status:'production'};
  ui.listings.set('w',{live:true,isActive:true});
  assert.ok(ui.linked(cp));
  assert.equal(ui.stage(cp),'outreach');
  ui.listings.get('w').paused=true;
  assert.equal(ui.stage(cp),'production');
  ui.cards.set('x',[{handle:'min'}]);
  cp.reportGeneratedAt='2026-01-01';
  assert.equal(ui.pending(cp).length,1);
  assert.equal(ui.stage(cp),'production');
  entries[0].content={postUrl:'https://example.org/post',views:123,postEr:1.5};
  assert.equal(ui.pending(cp).length,0);
  assert.equal(ui.totals(cp).views,123);
  assert.equal(ui.totals(cp).er,0.015);
  assert.equal(ui.stage(cp),'live');
  ui.setStage(cp,'outreach');
  assert.equal(ui.stage(cp),'outreach');
  ui.setStage(cp,'');
  assert.equal(ui.stage(cp),'live');
  cp.reportSentAt='2026-01-02';
  assert.equal(ui.stage(cp),'wrapped');
});
test('Notion campaigns stay editable and dropped posts are excluded',()=>{
  const {ui,entries}=dashboard();
  const cp={source:'notion',id:'n',status:'production'};
  entries.push({stage:'dropped',content:{views:111,postUrl:'https://example.org'}});
  assert.equal(ui.linked(cp),false);
  assert.equal(ui.totals(cp).views,0);
  ui.setStage(cp,'wrapped');
  assert.equal(ui.stage(cp),'wrapped');
  ui.setStage(cp,'');
  assert.equal(ui.stage(cp),'production');
});

test('accepted imported statuses count as confirmed and uploaded sheet statuses count as delivered',()=>{
  const {ui,entries}=dashboard(),cp={id:'x',targetCreators:30};
  entries[0].stage='shortlisted';entries[0].importedStatus='Accepted';
  assert.equal(ui.accepted(cp).length,1);
  assert.equal(ui.pending(cp).length,1);
  entries[0].importedStatus='Uploaded';entries[0].content={postUrl:'https://example.org/post',views:5200,postEr:4.2};
  assert.equal(ui.pending(cp).length,0);
  assert.equal(ui.totals(cp).views,5200);
});

test('campaign source inference and status/source/category filters combine with AND logic',()=>{
  const {ui}=dashboard();
  const campaigns=[
    {id:'w1',source:'website',category:'Beauty',status:'production'},
    {id:'w2',websiteCampaignId:'web-2',category:'Cafe & Dining',status:'production'},
    {id:'w3',source:'website',websiteCampaignId:'web-3',notionDatabaseId:'legacy-link',category:'Beauty',status:'production'},
    {id:'n1',notionDatabaseId:'notion-db',category:'Beauty',status:'production'},
    {id:'n2',source:'notion-auto',category:'Beauty',status:'planning'},
    {id:'e1',workbook:{sheet:'Campaign'},category:'Beauty',status:'production'},
    {id:'c1',category:'Beauty',status:'wrapped'}
  ];
  assert.deepEqual(Array.from(ui.filterCampaigns(campaigns,'production','notion','Beauty'),c=>c.id),['n1']);
  assert.deepEqual(Array.from(ui.filterCampaigns(campaigns,'recruiting','notion','Beauty'),c=>c.id),['n2']);
  assert.deepEqual(Array.from(ui.filterCampaigns(campaigns,'wrapped','all','Beauty'),c=>c.id),['c1']);
  assert.deepEqual(Array.from(ui.filterCampaigns(campaigns,'all','excel','Beauty'),c=>c.id),['e1']);
  assert.deepEqual(Array.from(ui.filterCampaigns(campaigns,'calendar','website','Cafe & Dining'),c=>c.id),['w2']);
  assert.equal(ui.sourceOf(campaigns.find(c=>c.id==='w3')),'website');
  assert.equal(ui.sourceOf({source:'notion',websiteCampaignId:'web-linked'}),'notion');
  assert.equal(ui.sourceOf({importedFrom:'autumn.xlsx'}),'excel');
  assert.equal(ui.sourceOf({notionAutoLinked:true}),'notion');
  assert.equal(ui.sourceOf({id:'unknown'}),'website');
});

test('early rejections, pending applicants and reminder copy',()=>{
  const {ui}=dashboard(),cp={id:'x',brand:'Cafe',websiteCampaignId:'abc'};
  const rows=ui.applicants(cp,{rows:[{instagram:'min',fullName:'Min',status:'rejected'},{instagram:'new',status:'pending'}]});
  assert.equal(rows.length,2);
  assert.equal(rows[0].group,'rejected');
  assert.equal(rows[1].group,'');
  assert.match(ui.messageText(cp,rows[0],'reject',{}),/Hi Min![\s\S]*couldn’t offer/);
  const person={name:'Min',slot:'2026-12-18T12:00'};
  assert.match(ui.messageText(cp,person,-1,{}),/tomorrow.*12:00 KST/);
  assert.match(ui.messageText(cp,person,7,{}),/my-page.html/);
  assert.match(ui.messageText(cp,person,0,{}),/looking forward to seeing you today/);
});

test('Notion roster ignores linked Website applicants so stale rows cannot shadow Notion',()=>{
  const {ui}=dashboard();
  const cp={id:'x',source:'notion',websiteCampaignId:'linked-website'};
  const rows=ui.applicants(cp,{rows:[{instagram:'min',fullName:'Stale Website name',status:'applied'},
    {instagram:'website-only',fullName:'Website only',status:'applied'}]});
  assert.equal(rows.length,0);
});

test('website-only Home reminder templates include creator, brand, visit date, and links',()=>{
  const {ui}=dashboard(),cp={source:'website',brand:'Juno Seoul'},person={name:'Min Kim',slot:'2026-12-24T14:30'};
  const accepted=ui.messageText(cp,person,'website-acceptance',{});
  assert.match(accepted,/Hi Min Kim!/);
  assert.match(accepted,/selected for the Juno Seoul campaign/);
  assert.match(accepted,/https:\/\/www\.vivelyglobal\.com\/creator-dashboard\//);
  const d3=ui.messageText(cp,person,'website-d3',{});
  assert.match(d3,/in three days, on Thursday, December 24, 2026 at 14:30 KST/);
  const d1=ui.messageText(cp,person,'website-d1',{});
  assert.match(d1,/tomorrow, on Thursday, December 24, 2026 at 14:30 KST/);
  assert.match(d1,/For the Location and Guidelines please check on our Website on “My Page”/);
  const overdue=ui.messageText(cp,person,'website-overdue',{});
  assert.match(overdue,/Thank you for joining the Juno Seoul!/);
  assert.match(overdue,/https:\/\/www\.vivelyglobal\.com\/my-page\.html#mp-applications/);
});

test('legacy Notion and Excel campaign statuses and visits feed calendar, roster, and accepted messages',()=>{
  const {entries}=dashboard();
  const cp={id:'mongolian-uh-cell',slug:'mongolian-uh-cell',name:'Mongolian UH Cell',source:'notion'};
  const creators=[
    {id:'xuln',handle:'@_xuln_',name:'Xuln'},
    {id:'marg',handle:'@iammargadeee',name:'Marga'},
    {id:'miamor',handle:'@miamor.126',name:'Mia'},
    {id:'visit',handle:'@visit_to_korea',name:'Visit'},
    {id:'erin',handle:'@uronlyerinn',name:'Erin'},
    {id:'no-date',handle:'@no_date',name:'No Date'},
    {id:'reject',handle:'@reject_me',name:'Rejected'}
  ];
  const data=[
    ['xuln','2026-12-20 12:00','Vively confirmed'],['marg','2026-12-21 00:00','Vively confirmed'],
    ['miamor','2026-12-21 16:00','Accepted'],['visit','2026-12-23 14:00','Confirmed'],
    ['erin','2026-12-26 15:00','Vively confirmed'],['no-date','','Vively confirmed'],['reject','','Brand Rejected']
  ];
  const participants=data.map(([id,slot,status])=>({campaignId:'Mongolian UH Cell',creatorId:id,fullName:creators.find(c=>c.id===id).name,
    stage:status==='Brand Rejected'?'dropped':'confirmed',importedStatus:status,visitAt:slot,dropReason:status==='Brand Rejected'?'Brand rejected':''}));
  const ctx=vm.createContext({DB:{participants,creators,campaigns:[cp]},attendanceOf:p=>p.attendance||'',visitSlotOf:p=>p.confirmedVisitAt||p.visitAt||'',
    partsOf:()=>participants,byCreator:Object.fromEntries(creators.map(c=>[c.id,c])),byCampaign:{[cp.id]:cp},normHandle:h=>String(h||'').replace(/^@/,''),
    STAGE_IDX:{sourced:0,contacted:1,replied:2,shortlisted:3,confirmed:4,shipped:5,submitted:6,review:7,live:8,dropped:9}});
  const source=fs.readFileSync(new URL('../campaign-ui.js',import.meta.url),'utf8');
  vm.runInContext(source.replace('return {messageText,applicants,grid,linked,','return {messageText,applicants,people,grid,linked,')+';this.ui=campaignUI',ctx);
  const ui=ctx.ui,rows=ui.applicants(cp,{rows:[]}),accepted=rows.filter(r=>r.group==='accepted');
  assert.equal(accepted.length,6);
  assert.equal(rows.find(r=>r.h==='@iammargadeee').slot,'2026-12-21T00:00');
  assert.equal(rows.find(r=>r.h==='@no_date').brandAccepted,true);
  assert.equal(rows.find(r=>r.h==='@reject_me').group,'rejected');
  assert.equal(JSON.stringify(Array.from(ui.people(cp),r=>`${r.h} ${r.slot}`).sort()),JSON.stringify([
    '@_xuln_ 2026-12-20T12:00','@iammargadeee 2026-12-21T00:00','@miamor.126 2026-12-21T16:00',
    '@uronlyerinn 2026-12-26T15:00','@visit_to_korea 2026-12-23T14:00'
  ].sort()));
});

test('Home Weekly Calendar resolves a legacy campaign name and normalized creator handle',()=>{
  const cp={id:'mongolian-uh-cell',slug:'mongolian-uh-cell',name:'Mongolian UH Cell'};
  const creators=[{id:'xuln',handle:'@_xuln_'}];
  const participants=[{campaignId:'Mongolian UH Cell',instagram:'_xuln_',stage:'confirmed',visitAt:'2026-12-20 12:00'}];
  const context=vm.createContext({DB:{campaigns:[cp],participants,creators},byCampaign:{[cp.id]:cp},byCreator:{},
    attendanceOf:()=>'',findCreatorByHandle:h=>creators.find(c=>c.handle===`@${h.replace(/^@/,'')}`),
    visitSlotOf:p=>p.visitAt,parseVisitSlot:v=>{const m=String(v).match(/^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)$/);return m?new Date(+m[1],+m[2]-1,+m[3],+m[4],+m[5]):null;},
    dayKey:d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`});
  const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const start=html.indexOf('function dashboardCampaignKey('),end=html.indexOf('/* `scope` = a campaign',start);
  vm.runInContext(html.slice(start,end)+';this.getVisits=visitsByDay',context);
  const visits=context.getVisits(cp.id);
  assert.equal(visits['2026-12-20'][0].cr.handle,'@_xuln_');
  assert.equal(visits['2026-12-20'][0].cp.id,cp.id);
});

test('workbook refresh adds new handles once, preserves confirmed reservations and ignores removed rows',()=>{
  const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const code=html.slice(html.indexOf('function refreshWorkbook('),html.indexOf('function openManualCampaign('));
  const cp={id:'cp',workbook:{skipBlocked:true}};
  const rows=[{creatorId:'a',source:'Excel import',confirmedVisitAt:'2026-12-01 11:00'},{creatorId:'b',source:'Excel import'}];
  const context=vm.createContext({partsOf:()=>rows,byCreator:{a:{handle:'@first'},b:{handle:'@second'}},
    normHandle:h=>h.toLowerCase().replace(/^@/,''),appendWorkbookRows:(_,additions)=>{
      for(const r of additions){rows.push({creatorId:'c',source:'Excel import'});context.byCreator.c={handle:r.handle};}
    }});
  vm.runInContext(code,context);
  const parsed=[{handle:'First',visitAt:new Date('2026-12-03T10:00Z')},{handle:'@new'},{handle:'NEW'}];
  context.refreshWorkbook(cp,parsed);
  context.refreshWorkbook(cp,parsed);
  assert.equal(rows.length,3);
  assert.equal(rows[0].confirmedVisitAt,'2026-12-01 11:00');
  assert.equal(rows[0].visitAt,'2026-12-03 10:00');
  assert.equal(rows[1].creatorId,'b');
});
