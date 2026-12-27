const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const a=require('../electron/automation.cjs');
const clip=require('../electron/clip-index.cjs');
const retrieval=require('../electron/scene-retrieval.cjs');
const planner=require('../electron/event-planner.cjs');
const sceneIndex=require('../electron/scene-index.cjs');

test('filtered episode IDs round-trip through compact CLIP indexing',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-remap-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const sources=await Promise.all([0,1,2].map(async i=>{
    const p=path.join(root,`ep${i}.mp4`);await fs.writeFile(p,Buffer.alloc(70000,i));return {path:p,duration:10};
  }));
  const p={source:{path:sources[0].path,duration:30,_virtualSources:sources.map((source,index)=>({source,index,offset:index*10,end:index*10+10}))}};
  const calls=[];
  t.mock.method(a,'fingerprint',async file=>path.basename(file));
  t.mock.method(a,'worker',async req=>{
    if(req.action==='clip_index'){calls.push(req);await fs.writeFile(req.output,Buffer.alloc(400));return {};}
    return {matches:[{ranges:[{sceneId:1,start:23,end:25,score:.6}],sceneScores:{0:.2,1:.6}}]};
  });
  const result=await clip.ensureClipIndex(p,[{id:4,start:0,end:5,sourceIndex:0},{id:11,start:10,end:20,sourceIndex:1,unindexed:true},{id:31,start:23,end:25,sourceIndex:2}],root);
  assert.equal(calls.length,2);assert.equal(calls[1].path,sources[2].path);assert.deepEqual(calls[1].scenes,[{id:0,start:3,end:5}]);
  const group={rows:[{text:'河边'}]};await clip.queryGroupsWithClip(result,[group]);
  assert.equal(group.clipHints[0].sceneId,31);assert.deepEqual(group.clipSceneScores,{4:.2,31:.6});
});

test('independent caption and dialogue signals supplement visual recall',()=>{
  const scenes=[{id:1,start:0,end:5,description:'屋内闲谈'},{id:2,start:10,end:15,description:'二孩把麻袋扛到河边'},{id:3,start:20,end:25,description:'二孩把麻袋扛到河边',unindexed:true}];
  const index=retrieval.buildSceneSearchIndex(scenes,[{start:11,end:14,text:'把麻袋放在河边'}]);
  const ranked=retrieval.rankSceneCandidates({rows:[{text:'把麻袋扛到河边'}],clipSceneScores:{1:.40,2:.35,3:.8}},index);
  assert.equal(ranked[0].sceneId,2);assert.equal(ranked[0].signals.clipCosine,.35);assert.ok(ranked[0].signals.description>0&&ranked[0].signals.dialogue>0);assert.ok(!ranked.some(c=>c.sceneId===3));
});

test('final verification only accepts actual changed pieces with explicit visual evidence',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-final-review-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const rows=[{id:'a',text:'河边',voiceStart:0,voiceEnd:2,selected:0,candidates:[{}],confirmed:true},{id:'b',text:'进门',voiceStart:2,voiceEnd:4,selected:0,candidates:[{}],confirmed:true}];
  const timeline={matches:rows,clips:[{matchId:'a',start:1,end:2},{matchId:'a',start:4,end:5},{matchId:'b',start:6,end:8}]};
  const sourceRows=[{id:'a',_reviewedRange:{start:1,end:3}},{id:'b',_reviewedRange:{start:6,end:8}}];
  let actualFrames=[];
  t.mock.method(sceneIndex,'contact',async(_p,frames)=>{actualFrames=frames;return {type:'image_url',image_url:{url:'data:image/jpeg;base64,AA=='}};});
  t.mock.method(a,'chat',async()=>JSON.stringify({results:[{id:0,accepted:false,reason:'画面不符'}]}));
  const audit=await planner.reviewFinalTimeline({source:{duration:20}},timeline,sourceRows,{baseUrl:'https://example.invalid',model:'mock'},root);
  assert.equal(audit.changed,1);assert.equal(audit.pending,1);assert.equal(rows[0].confirmed,false);assert.equal(rows[0].needsReview,true);assert.equal(rows[1].confirmed,true);assert.ok(actualFrames.some(f=>f.time>=4&&f.time<5));
});
