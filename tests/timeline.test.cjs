const {test}=require('node:test'),assert=require('node:assert/strict');
const {editTimeline}=require('../src/timeline.mjs');
const project=()=>({source:{duration:100},clips:[{id:'a',start:10,end:16,label:'镜头一',matchId:'m'},{id:'b',start:30,end:34,label:'镜头二'}]});
test('split retains source continuity and matching link, refuses empty edge clips',()=>{
  const p=project(),next=editTimeline(p,{type:'split',id:'a',at:12.5});
  assert.deepEqual(next.clips.map(c=>[c.start,c.end]),[[10,12.5],[12.5,16],[30,34]]);
  assert.equal(next.clips[1].matchId,'m');assert.notEqual(next.clips[0].id,next.clips[1].id);assert.equal(p.clips.length,2);
  assert.throws(()=>editTimeline(p,{type:'split',id:'a',at:10}),/中间/);
});
test('trimming clamps to source limits and retains at least one frame',()=>{
  let p=editTimeline(project(),{type:'trim',id:'a',edge:'start',at:-5});assert.equal(p.clips[0].start,0);
  p=editTimeline(p,{type:'trim',id:'a',edge:'end',at:200});assert.equal(p.clips[0].end,100);
  p=editTimeline(p,{type:'trim',id:'a',edge:'start',at:200});assert.ok(p.clips[0].end-p.clips[0].start>=1/30-1e-6);
});
test('reorder, duplicate, delete and replace keep distinct ids and replacement duration',()=>{
  let p=editTimeline(project(),{type:'reorder',id:'a',target:'b',after:true});assert.deepEqual(p.clips.map(c=>c.id),['b','a']);
  p=editTimeline(p,{type:'duplicate',id:'a'});assert.equal(p.clips.length,3);assert.notEqual(p.clips[2].id,'a');
  p=editTimeline(p,{type:'replace',id:'a',start:99});assert.equal(p.clips[1].start,94);assert.equal(p.clips[1].end,100);
  p=editTimeline(p,{type:'remove',id:'b'});assert.equal(p.clips.length,2);
});
test('manually adopting a candidate only clears review when all stitched clips are reviewed',()=>{
  const p={...project(),clips:[{id:'a',start:10,end:12,label:'一',matchId:'m',weak:true},{id:'b',start:20,end:22,label:'二',matchId:'m',weak:true}],matches:[{id:'m',confirmed:false,needsReview:true,candidates:[{start:30,end:32},{start:40,end:42}],selected:0}]};
  const first=editTimeline(p,{type:'replace',id:'a',start:30});
  assert.equal(first.matches[0].needsReview,true);assert.equal(first.matches[0].confirmed,false);
  const next=editTimeline(first,{type:'replace',id:'b',start:40});
  assert.equal(next.matches[0].needsReview,false);assert.equal(next.matches[0].confirmed,true);
  assert.equal(next.matches[0].candidates[1].reviewStatus,'manual');assert.deepEqual(next.matches[0].segments.map(x=>x.durationFrames),[60,60]);
});
test('confirming a reviewed picture only clears its pending flag, never changes its source times',()=>{
  const p={...project(),clips:[{id:'a',start:10,end:12,matchId:'m',weak:true},{id:'b',start:20,end:22,matchId:'m',weak:true}],matches:[{id:'m',needsReview:true,selected:0,candidates:[{start:10,end:12}]}]};
  const one=editTimeline(p,{type:'confirm',id:'a'});assert.equal(one.clips[0].weak,false);assert.equal(one.matches[0].needsReview,true);assert.equal(one.clips[1].weak,true);
  const done=editTimeline(one,{type:'confirm',id:'b'});assert.deepEqual(done.clips.map(c=>[c.start,c.end]),[[10,12],[20,22]]);assert.equal(done.matches[0].needsReview,false);assert.equal(done.matches[0].confirmed,true);assert.equal(done.matches[0].candidates[0].reviewStatus,'manual');assert.equal(p.clips[0].weak,true);
});
