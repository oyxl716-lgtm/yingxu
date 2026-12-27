const {test}=require('node:test'),assert=require('node:assert/strict');
const g=require('../electron/story-range.cjs'),f=require('../electron/credits-fingerprint.cjs'),planner=require('../electron/subtitle-planner.cjs'),writer=require('../electron/narrato-writer.cjs');
const {auditTimeline}=require('../electron/narration.cjs');
function source(path='ep05.mp4',start=10,end=90){return {path,name:path,duration:100,storyRange:{start,end,method:'manual'}};}
test('repeating aligned fingerprints require substantial informative evidence; silence and unrelated audio are rejected',()=>{
  let state=42;const gen=n=>Array.from({length:n},()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;});
  const theme=gen(400),a=[...theme,...gen(100)],b=[...gen(21),...theme,...gen(200)];
  const run=f.repeatedRun(a,b);assert.ok(run&&run.score>=400);assert.equal(run.delta,21);
  assert.equal(f.repeatedRun(new Array(450).fill(0),new Array(450).fill(0)),null);
  assert.equal(f.repeatedRun(gen(450),gen(450)),null);
});
test('subtitle matching excludes opening/ending lyrics and never allocates a fallback across an episode or story boundary',()=>{
  const sa=source('a'),sb=source('b',12,80);
  const p={source:{...sa,duration:200,_virtualSources:[{source:sa,index:0,offset:0,end:100},{source:sb,index:1,offset:100,end:200}]},analysis:{source:{segments:[{start:2,end:5,text:'opening lyrics'},{start:10,end:13,text:'story A'},{start:92,end:95,text:'ending lyrics'},{start:103,end:105,text:'opening B'},{start:112,end:116,text:'story B'}]}}};
  assert.deepEqual(planner.subtitleIndex(p).map(x=>x.text),['story A','story B']);
  assert.equal(planner.intervalFor(p,95,60),null);
  assert.equal(planner.intervalFor(p,110,60),null);
  const r=planner.nearestGap(p,100,60,[]);assert.ok(g.allowed(p.source,r.start/30,r.end/30));
  assert.deepEqual(g.matchingView(p).analysis.source.segments.map(s=>s.text),['story A','story B']);
  assert.equal(p.analysis.source.segments.length,5);
});
test('writing inputs exclude manually confirmed credits, but retain original timestamps',()=>{
  const s=source();const input=writer.sourceSubtitle([s],{source:{segments:[{start:1,end:3,text:'opening'},{start:11,end:12,text:'plot dialogue'},{start:95,end:98,text:'credits'}]}});
  assert.equal(input.count,1);assert.match(input.text,/00:00:11,000/);assert.doesNotMatch(input.text,/opening|credits/);
});
test('repair replaces only illegal narration, preserves frame counts and original dialogue, removes unsafe alternatives',()=>{
  const src=source();const p={source:src,sources:[src],settings:{audio:'story'},voice:{duration:4},clips:[{id:'a',matchId:'a',start:50,end:52},{id:'orig',audioRole:'original',start:52,end:55},{id:'b',matchId:'b',start:96,end:98}],matches:[{id:'a',voiceStart:0,voiceEnd:2,selected:0,candidates:[{start:50,end:52},{start:1,end:3}]},{id:'b',voiceStart:2,voiceEnd:4,selected:0,candidates:[{start:96,end:98},{start:55,end:57,score:.6,method:'semantic'}]}]};
  const result=g.repairProject(p);
  assert.equal(result.changes.length,1);assert.deepEqual(result.project.clips.slice(0,2),p.clips.slice(0,2));
  assert.deepEqual(auditTimeline(result.project),auditTimeline(p));
  assert.ok(result.project.clips.every(c=>g.allowed(src,c.start,c.end)));
  assert.ok(result.project.matches.flatMap(r=>r.candidates).every(c=>g.allowed(src,c.start,c.end)));
  assert.equal(result.project.matches[1].confirmed,false);
  assert.equal(p.clips[2].start,96);
});
test('an original dialogue in excluded content is not silently retimed',()=>{
  const s=source();assert.throws(()=>g.repairProject({source:s,sources:[s],clips:[{id:'a',audioRole:'original',start:98,end:100}]}),/原画对白/);
});
test('untouched ordinary sources remain compatible',()=>{const p={source:{path:'clip.mp4',duration:100},clips:[]};assert.equal(g.repairProject(p).project,p);});
