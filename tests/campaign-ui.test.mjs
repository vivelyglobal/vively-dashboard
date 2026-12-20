import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function dashboard(){
  const entries = [{creatorId:'a', stage:'confirmed'}];
  const context = vm.createContext({
    visitSlotOf:()=>"", partsOf:()=>entries, byCreator:{a:{handle:'@min'}}, normHandle:h=>h.replace(/^@/,''),
    STAGE_IDX:{confirmed:4,live:8}
  });
  const source = fs.readFileSync(new URL('../campaign-ui.js',import.meta.url),'utf8');
  vm.runInContext(source.replace('return {messageText,applicants,grid,linked,','return {cards,listings,pending,totals,messageText,applicants,grid,linked,')+';this.ui=campaignUI',context);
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
  assert.match(ui.messageText(cp,person,0,{}),/\[reservation link\]/);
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
