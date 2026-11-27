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
