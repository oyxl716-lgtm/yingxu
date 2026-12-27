const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const a=require('../electron/automation.cjs');
const sceneIndex=require('../electron/scene-index.cjs');
const planner=require('../electron/event-planner.cjs');
const continuity=require('../electron/continuity-planner.cjs');
const retrieval=require('../electron/scene-retrieval.cjs');
const engine=require('../electron/engine.cjs');
const output=require('../electron/continuous-export.cjs');

const makeRow=(i,start,text='他依然没有改变心意')=>({id:`row-${i}`,text,scriptText:'同一段连续的剧情。',voiceStart:i*2,voiceEnd:i*2+2,sentenceId:1,selected:0,confirmed:true,candidates:[{start,end:start+2,score:.5,method:'semantic'}],review:{index:0,reason:'原画面'},_reviewedRange:{start,end:start+2}});
const project=()=>({source:{duration:100},_plannedScenes:[{id:0,start:5,end:30,description:'同一房间同一人物'}],_reservedIntervals:[]});

test('same-shot beam search reduces two jump cuts to a continuous original-speed run',()=>{
  const p=project(),rows=[makeRow(0,10),makeRow(1,13),makeRow(2,16)];
  const before=continuity.measureRows(p,rows),groups=continuity.proposeContinuity(p,rows,p._plannedScenes,[]);
  assert.equal(before.discontinuities,2);assert.equal(groups.length,1);
  for(const change of groups[0].changes)continuity.applyVerifiedMove(change.row,change.parts,'同一剧情连续播放');
  const after=continuity.measureRows(p,rows);
  assert.equal(after.discontinuities,0);assert.equal(after.longestRunSeconds,6);assert.equal(after.narrationSeconds,6);
  assert.ok(rows.every(r=>r.candidates[0].speed===undefined));
});

test('continuity respects scene changes, reserved original dialogue and episode boundaries',()=>{
  const p=project();
  const rows=[makeRow(0,7),makeRow(1,12,'与此同时，另一边正在商量'),makeRow(2,15)];
  assert.ok(!continuity.sameFlow(rows[0],rows[1]));
  const two=[makeRow(0,7),makeRow(1,12)];
  const separate=[{id:0,start:5,end:9},{id:1,start:12,end:18}];
  assert.equal(continuity.proposeContinuity(p,two,separate,[]).length,0);
  assert.equal(continuity.proposeContinuity(p,two,p._plannedScenes,[{start:9,end:12}]).length,0);
  const multi={source:{duration:20,_virtualSources:[{index:0,offset:0,end:10,source:{duration:10}},{index:1,offset:10,end:20,source:{duration:10}}]}};
  const guard=continuity.makeGuard(multi,[{id:0,start:0,end:20}],[]);
  assert.equal(guard.valid({start:270,end:330}),false);
});

test('continuous original camera cuts are eligible only with compatible scene and cast metadata',()=>{
  const p=project(),row1=makeRow(0,2),row2=makeRow(1,6);
  const compatible=[{id:0,start:0,end:5,setting:'同一房间',people:['甲']},{id:1,start:5,end:10,setting:'同一房间',people:['甲']}];
  const unrelated=[compatible[0],{...compatible[1],setting:'另一个房间',people:['乙']}];
  assert.ok(continuity.proposeContinuity(p,[row1,row2],compatible,[]).length>0);
  assert.equal(continuity.proposeContinuity(p,[row1,row2],unrelated,[]).length,0);
});

test('dynamic retrieval weights prioritize action, dialogue and reaction differently',()=>{
  assert.ok(retrieval.retrievalIntent('他推开房门').clip>retrieval.retrievalIntent('他推开房门').dialogue);
  assert.ok(retrieval.retrievalIntent('他说道：“明天走”').dialogue>retrieval.retrievalIntent('他说道：“明天走”').clip);
  assert.ok(retrieval.retrievalIntent('他心中十分后悔').description>retrieval.retrievalIntent('他心中十分后悔').dialogue);
});

test('verified continuity is adopted only when all changed rows are accepted',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-continuity-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  t.mock.method(sceneIndex,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,AA=='}}));
  let accept=false;
  t.mock.method(a,'chat',async()=>JSON.stringify({results:[0,1,2].map(id=>({id,accepted:accept,reason:accept?'画面衔接连续':'人物动作不符'}))}));
  const config={baseUrl:'https://example.invalid',model:'mock'},p=project();
  let rows=[makeRow(0,10),makeRow(1,13),makeRow(2,16)];
  let stats=await planner.polishTimelineRows(p,rows,config,root);
  assert.equal(stats.smoothed,0);assert.equal(stats.after.discontinuities,2);assert.deepEqual(rows.map(r=>r.candidates[r.selected].start),[10,13,16]);
  accept=true;rows=[makeRow(0,10),makeRow(1,13),makeRow(2,16)];
  stats=await planner.polishTimelineRows(p,rows,config,root);
  assert.ok(stats.smoothed>0);assert.equal(stats.after.discontinuities,0);assert.ok(rows.every(r=>r.confirmed));
});

test('targeted weak-row retry verifies candidate and retains narration frame count',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-recheck-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  t.mock.method(sceneIndex,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,AA=='}}));
  let calls=0;t.mock.method(a,'chat',async()=>JSON.stringify({results:[{id:0,accepted:++calls>=2,reason:'真实动作依据'}]}));
  const p=project(),row=makeRow(0,10);
  row.confirmed=false;row.weak=true;row.needsReview=true;row.review={index:-1};delete row._reviewedRange;
  row.candidates.push({start:20,end:22,score:.4,method:'visual-index'});
  const report=await planner.polishTimelineRows(p,[row],{baseUrl:'https://example.invalid',model:'mock'},root);
  assert.equal(report.recovered,1);assert.equal(row.needsReview,false);assert.equal(row.candidates[0].start,20);assert.equal(continuity.span(row),60);
});

test('continuous cross-sentence export preserves review rows and original dialogue boundaries',()=>{
  const p={source:{path:path.resolve('source.mp4'),duration:20},clips:[
    {id:'a',start:0,end:2,matchId:'m1',sentenceId:1},{id:'b',start:2,end:4,matchId:'m2',sentenceId:2},
    {id:'c',start:4,end:5,audioRole:'original'},{id:'d',start:5,end:6,matchId:'m3',sentenceId:3,weak:true}]};
  const merged=output.mergeForVideo(p),draft=output.assignDraftRunIds(p);
  assert.equal(merged.clips.length,3);assert.equal(merged.clips[0].end,4);assert.equal(merged.clips[1].audioRole,'original');
  assert.equal(draft.clips.length,4);assert.equal(draft.clips[0].sentenceId,draft.clips[1].sentenceId);assert.notEqual(draft.clips[1].sentenceId,draft.clips[2].sentenceId);
  assert.equal(draft.clips[1].matchId,'m2');assert.equal(p.clips[0].end,2);
});

test('real MP4 and Jianying draft consolidate continuous video while preserving original voice duration and captions',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-continuous-export-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const src=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav'),ffmpeg=engine.findTool('ffmpeg');
  await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=s=320x180:r=30:d=8','-c:v','libx264',src]);
  await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=430:duration=6','-c:a','pcm_s16le',voice]);
  const p=engine.freshProject();p.source=await engine.probe(src);p.voice=await engine.probe(voice);p.settings.audio='voice';
  p.matches=[0,1,2].map(i=>({...makeRow(i,1+i*2,`第${i+1}句解说`),sentenceId:i}));
  p.clips=p.matches.map((r,i)=>({id:`clip-${i}`,matchId:r.id,sentenceId:i,start:1+i*2,end:3+i*2,label:r.text,evidence:'direct'}));
  const movie=await engine.exportVideo(p,path.join(root,'result.mp4'));assert.ok(Math.abs(movie.duration-6)<.15);
  const folder=path.join(root,'drafts');await a.worker({action:'draft',project:output.assignDraftRunIds(engine.validateProject(p)),folder,ffmpeg});
  const names=await fs.readdir(folder);const dir=path.join(folder,names[0]);
  const data=JSON.parse(await fs.readFile(path.join(dir,'draft_content.json'),'utf8'));
  const video=data.tracks.find(tr=>tr.name==='原片画面').segments;
  assert.equal(video.length,1,'continuous footage across sentence IDs must be one Jianying video segment');assert.ok(Math.abs(video[0].speed-1)<.001);
  assert.ok(Math.abs(video[0].target_timerange.duration-6000000)<5000);
  const srt=await fs.readFile(path.join(dir,'短字幕.srt'),'utf8');assert.ok(srt.includes('第1句解说')&&srt.includes('第2句解说')&&srt.includes('第3句解说'));
});
