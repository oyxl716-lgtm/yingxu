const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const planner=require('../electron/subtitle-planner.cjs');
const automation=require('../electron/automation.cjs');
const original=require('../electron/original-dialogue.cjs');
const modes=require('../electron/editing-modes.cjs');
const config={baseUrl:'https://example.invalid/v1',model:'test-text'};
async function temp(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-subtitle-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
const fixture=(count=100)=>({source:{path:path.resolve('episode.mp4'),duration:count*12+40,hasAudio:true},script:{text:'旁白。\n\n原画：\n苏萌：『这是必须保留的原画对白。』\n\n继续。'},analysis:{source:{segments:Array.from({length:count},(_,i)=>({start:i*12+2,end:i*12+5,text:i===3?'这是必须保留的原画对白。':`剧情事件${i}`}))}}});
const rows=(n=85)=>Array.from({length:n},(_,i)=>({id:`r${i}`,text:`剧情事件${i}`,scriptText:`剧情事件${i}`,voiceStart:5*i,voiceEnd:5*(i+1),candidates:[]}));
function mockReply(messages,confidence='high',subtitle=i=>i){const prompt=messages[0].content;const payload=JSON.parse(prompt.split('待定位旁白：').at(-1));return JSON.stringify({matches:payload.map(r=>({id:r.id,subtitleId:subtitle(r.id),confidence}))});}
function safeSelections(p,list,reserved=[]){const selected=list.map(r=>r.candidates[r.selected]).sort((a,b)=>a.start-b.start);for(let i=0;i<selected.length;i++){assert.ok(selected[i].start>=0&&selected[i].end<=p.source.duration);assert.ok(!i||selected[i-1].end<=selected[i].start+1e-8);assert.ok(reserved.every(r=>selected[i].start>=r.end||selected[i].end<=r.start));}for(const r of list)assert.equal(Math.round((r.candidates[r.selected].end-r.candidates[r.selected].start)*30),Math.round(r.voiceEnd*30)-Math.round(r.voiceStart*30));}
test('fast is the default; 85 rows take 3 text batches, no vision, exact durations, preserve original anchors and reuse cache',async t=>{
  const p=fixture(),dir=await temp(t),list=rows();let calls=0,vision=0;
  const opts={chatImpl:async(_cfg,m)=>{calls++;assert.equal(typeof m[0].content,'string');return mockReply(m);},reviewImpl:async()=>{vision++;throw new Error('fast must not review');}};
  const result=await planner.planRows(p,list,config,dir,opts);
  assert.equal(modes.editMode(undefined),'fast');assert.equal(modes.subtitleMode('precision'),false);assert.equal(modes.subtitleMode('balanced'),true);
  assert.equal(calls,3);assert.equal(vision,0);assert.equal(result.subtitleBatches,3);assert.equal(result.visualReviews,0);
  const reserved=original.collectReservedIntervals(p);assert.equal(reserved.length,1);safeSelections(p,list,reserved);
  assert.equal(list[1].evidence,'related');assert.equal(list[1].candidates[0].reviewStatus,'pending');
  const second=rows();const again=await planner.planRows(p,second,config,dir,opts);assert.equal(again.cachedGroups,3);assert.equal(calls,3);assert.deepEqual(second,list);
});
test('balanced caps visual checks and marks unreviewed uncertain rows; never calls full scene indexing',async t=>{
  const p=fixture(20),dir=await temp(t),list=rows(12);let vision=0;
  const result=await planner.planRows(p,list,config,dir,{mode:'balanced',chatImpl:async(_c,m)=>mockReply(m,'low'),reviewImpl:async()=>{vision++;return {index:0,reason:'seen'};}});
  assert.equal(vision,6);assert.equal(result.visualReviews,6);assert.equal(result.subtitleBatches,1);assert.ok(list.some(r=>r.needsReview));assert.ok(list.some(r=>r.evidence==='direct'));safeSelections(p,list,original.collectReservedIntervals(p));
});
test('fabricated subtitle IDs, duplicate IDs and malformed output do not publish a plan; cancellation stops requests',async t=>{
  const p=fixture(10),dir=await temp(t);let calls=0;const list=rows(2);
  await assert.rejects(planner.planRows(p,list,config,dir,{chatImpl:async(_c,m)=>{calls++;return mockReply(m,'high',()=>99999);}}),/字幕批量定位/);
  assert.equal(calls,2);assert.equal(list[0].candidates.length,0);
  assert.equal(planner.validatePlan({matches:[{id:0,subtitleId:0,confidence:'high'},{id:0,subtitleId:0,confidence:'high'}]},[{id:0},{id:1}],planner.subtitleIndex(p)),undefined);
  const controller=new AbortController();controller.abort();await assert.rejects(planner.planRows(p,rows(2),config,dir,{signal:controller.signal,chatImpl:async()=>{throw Error('should not call');}}),/abort/i);
});
test('virtual interval stays inside its source episode, and a no-match does not invent verified visual evidence',async t=>{
  const p=fixture(12);p.source.duration=120;p.source._virtualSources=[{index:0,offset:0,end:60,source:{duration:60}},{index:1,offset:60,end:120,source:{duration:60}}];
  assert.deepEqual(planner.intervalFor(p,59,150),{start:1650,end:1800});assert.deepEqual(planner.intervalFor(p,60,150),{start:1800,end:1950});
  const list=rows(3),dir=await temp(t);await planner.planRows(p,list,config,dir,{chatImpl:async(_c,m)=>mockReply(m,'low',()=>null)});
  assert.ok(list.every(r=>r.needsReview&&r.evidence==='missing'&&r.candidates[0].reviewStatus==='pending'));safeSelections(p,list,original.collectReservedIntervals(p));
});
