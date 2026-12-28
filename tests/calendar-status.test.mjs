import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/* Calendar status colours (research/pm-next/363, 365, 366): one helper, every row of the mapping table. */
const STAGES = ['sourced','contacted','replied','shortlisted','confirmed','brand-accepted','shipped','submitted','review','live','dropped'];
function load(){
  const creators = [{id:'a',handle:'@min'},{id:'b',handle:'@bee'}], campaigns = [{id:'x',name:'X',brand:'B'}];
  const entries = [];
  const context = vm.createContext({
    DB:{participants:entries,creators,campaigns},attendanceOf:p=>p.attendance||'',
    visitSlotOf:p=>p.confirmedVisitAt||p.visitAt||'', partsOf:()=>entries, byCreator:{a:creators[0],b:creators[1]}, byCampaign:{x:campaigns[0]},
    normHandle:h=>String(h||'').replace(/^@/,'').toLowerCase(), esc:s=>String(s).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';'),
    STAGE_IDX:Object.fromEntries(STAGES.map((s,i)=>[s,i]))
  });
  const source = fs.readFileSync(new URL('../campaign-ui.js',import.meta.url),'utf8');
  vm.runInContext(source+';this.ui=campaignUI',context);
  const ui = context.ui, cp = campaigns[0];
  const bucket = (p, decisions, opts) => {
    if (decisions) ui.acceptSummary('x',{selection:{state:'sent',decisions},booked:[]},ui.beginRead('x'));
    return ui.attach.statusBucket(cp,p,opts);
  };
  return {ui,cp,bucket,entries};
}
const P = (o={}) => ({id:'p1',campaignId:'x',creatorId:'a',stage:'sourced',...o});

test('green: the brand accepted, or the creator is past that step', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'confirmed'}),[{handle:'min',choice:'accept'}]),'green');          // brand pick accept
  assert.equal(bucket(P({adminDecision:'brand-accepted'}),[]),'green');                          // staff recorded brand accepted
  for (const s of ['brand-accepted','shipped','submitted','review','live']) assert.equal(bucket(P({stage:s}),[]),'green',s);
  assert.equal(bucket(null,[],{brandSet:true}),'green');                                         // brand-set visit entry
  assert.equal(bucket(P({stage:'sourced'}),[{handle:'min',choice:'accept'}]),'green');
});
test('yellow: sent to the brand and no final answer, shortlisted, backup', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'confirmed'}),[{handle:'min',choice:'none'}]),'yellow');          // on a sent list, undecided
  assert.equal(bucket(P({stage:'sourced'}),[{handle:'min',choice:'optional'}]),'yellow');        // Backup
  assert.equal(bucket(P({stage:'shortlisted'}),[]),'yellow');                                    // waiting approval / pending
});
test('plain confirmed or accepted reads Brand accepted, as the roster does (founder 2026-12-28)', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'confirmed'}),[]),'green');
  assert.equal(bucket(P({stage:'confirmed',importedStatus:'Confirmed'}),[]),'green');
  assert.equal(bucket(P({stage:'confirmed',importedStatus:'Accepted'}),[]),'green');
  assert.equal(bucket(P({stage:'confirmed',importedStatus:'Brand accepted'}),[]),'green');
  assert.equal(bucket(P({stage:'sourced',importedStatus:'Waiting upload'}),[]),'green');
});
test('red: an explicit Vively step or applied, and not on a sent list', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'confirmed',importedStatus:'Vively confirmed'}),[]),'red');
  assert.equal(bucket(P({stage:'confirmed',importedStatus:'Vively accepted'}),[]),'red');
  assert.equal(bucket(P({stage:'confirmed',adminDecision:'applied'}),[]),'red');
  assert.equal(bucket(P({stage:'sourced'}),[]),'red');
  assert.equal(bucket(P({stage:'sourced',adminDecision:'applied'}),[]),'red');
  assert.equal(bucket(P({stage:'confirmed',adminDecision:'vively-accepted'}),[]),'red');
  /* another creator's pick does not count for this one */
  assert.equal(bucket(P({stage:'confirmed',adminDecision:'vively-accepted'}),[{handle:'bee',choice:'accept'}]),'red');
  assert.equal(bucket(P({stage:'confirmed'}),[{handle:'bee',choice:'accept'}]),'green');   // plain confirmed is brand accepted
});
test('neutral: rejected, dropped, cancelled, contacted, replied, unmapped, no status', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'dropped'}),[]),'neutral');
  assert.equal(bucket(P({stage:'confirmed'}),[{handle:'min',choice:'reject'}]),'neutral');
  assert.equal(bucket(P({adminDecision:'rejected'}),[]),'neutral');
  assert.equal(bucket(P({stage:'confirmed',attendance:'cancelled'}),[]),'neutral');
  for (const t of ['Brand rejected','Rejected','Cancelled','No show','Ghosted','Withdrawn']) assert.equal(bucket(P({stage:'confirmed',importedStatus:t}),[]),'neutral',t);
  assert.equal(bucket(P({stage:'live',dropReason:'Cancelled by creator'}),[]),'neutral');
  assert.equal(bucket(P({stage:'contacted'}),[]),'neutral');
  assert.equal(bucket(P({stage:'replied'}),[]),'neutral');
  assert.equal(bucket(P({stage:'something-new'}),[]),'neutral');
  assert.equal(bucket(P({stage:undefined}),[]),'neutral');                                      // no usable status: never guess
  assert.equal(bucket(null,[]),'neutral');                                                       // no participant and no brand answer
  assert.equal(bucket(P({stage:'contacted'}),[{handle:'min',choice:'reject'}]),'neutral');
});
test('a staff decision hides the brand pick, as the roster does; brand-only rows read the list', () => {
  const {bucket} = load();
  assert.equal(bucket(P({stage:'confirmed',adminDecision:'vively-accepted'}),[{handle:'min',choice:'accept'}]),'red');
  assert.equal(bucket(null,[{handle:'min',choice:'accept'}],{handle:'@min'}),'green');
  assert.equal(bucket(null,[{handle:'min',choice:'none'}],{handle:'@min'}),'neutral');
});
test('words and glyphs: every bucket has a label, a long form and a distinct glyph key', () => {
  const {ui,cp} = load();
  const f = ui.attach.calStatus;
  assert.deepEqual([f(cp,P({stage:'live'})).label,f(cp,P({stage:'live'})).long],['Accepted','Accepted by brand']);
  assert.deepEqual([f(cp,P({stage:'shortlisted'})).label,f(cp,P({stage:'shortlisted'})).long],['Pending','Pending brand approval']);
  assert.deepEqual([f(cp,P({stage:'sourced'})).label,f(cp,P({stage:'sourced'})).long],['Not sent','Not sent to brand yet']);
  assert.equal(f(cp,P({stage:'confirmed'})).label,'Accepted');
  assert.equal(f(cp,P({stage:'contacted'})).long,'Other status: contacted');
  assert.equal(f(cp,null).long,'Status not recorded');
  const keys = [P({stage:'live'}),P({stage:'shortlisted'}),P({stage:'sourced'}),P({stage:'contacted'})].map(p=>f(cp,p).key);
  assert.equal(new Set(keys).size,4);
  const legend = ui.attach.calLegend();
  for (const w of ['Accepted by brand','Pending brand approval','Not sent to brand yet','Other']) assert.ok(legend.includes(w),w);
});
test('staff calendars use the helper; client.html has no calendar-status code', () => {
  const read = n => fs.readFileSync(new URL('../'+n,import.meta.url),'utf8');
  const ui = read('campaign-ui.js'), idx = read('index.html'), client = read('client.html');
  assert.ok(/calStatus\(cp,p\)/.test(ui) && /calStatus\(cp,parts/.test(ui) && idx.includes('attach.calStatus('), 'calendars A, C and D call the shared helper');
  assert.equal((ui.match(/calLegend\(\)/g)||[]).length >= 3, true);
  assert.ok(!/statusBucket|calStatus|calLegend|data-st=|cal-stl|cal-legend|cs-accepted|cs-notsent|--(cal-(ok|wait|undec)|pal-(green|yellow|rose|lavender|neutral))/.test(client), 'client.html carries no calendar-status code');
});
test('a synthetic brand-set visit entry (id brand:...) is green without a flag, as on Home', () => {
  const {bucket} = load();
  assert.equal(bucket({id:'brand:x:c1',campaignId:'x',creatorId:'b'},[]),'green');
});
test('pastel palette tokens are defined once, with the founder hex values (2026-12-28)', () => {
  const css = fs.readFileSync(new URL('../campaign-ui.css',import.meta.url),'utf8');
  for (const hex of ['#CDEBD6','#3F8F5B','#FBEBB5','#B8890E','#F8D0D4','#C45A66','#DCD2F4','#7E67C2','#E6E9EF','#8A93A6','#9AD5B0','#EBD58A','#EFA9B1','#C3B4EE','#5B6577','#98A2B5'])
    assert.ok(css.includes(hex), hex);
  assert.ok(!/--cal-ok-ink|rgba\(111,206,111/.test(css), 'old status colours are gone');
});
