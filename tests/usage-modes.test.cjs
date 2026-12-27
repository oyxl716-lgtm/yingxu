const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const ledger=require('../electron/usage-ledger.cjs'),policy=require('../electron/editing-modes.cjs');
const a=require('../electron/automation.cjs'),writer=require('../electron/script-writer.cjs');
const cfg={baseUrl:'https://api.openlux.ai/v1',model:'gemini-3.8-flash',apiKey:'DO-NOT-LOG-KEY'};
async function sandbox(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-usage-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
const response=usage=>new Response(JSON.stringify({choices:[{message:{content:'secret content'}}],...(usage?{usage}:{})}),{headers:{'content-type':'application/json'}});
test('compatible response, streamed usage, missing usage and separate project totals',async t=>{
  const dir=await sandbox(t);ledger.saveSettings(dir,cfg,{input:1,output:2,cache:.5,budget:''});
  const s=ledger.createTask(dir,{projectId:'p1',label:'match'});
  await ledger.storage.run(s,async()=>{
    await a.chat(cfg,[{role:'user',content:'secret prompt'}],{fetchImpl:async()=>response({prompt_tokens:1000,completion_tokens:200,prompt_tokens_details:{cached_tokens:100}})});
    await a.chat(cfg,[{role:'user',content:'secret prompt'}],{stream:true,fetchImpl:async(_url,opts)=>{
      assert.equal(JSON.parse(opts.body).stream_options.include_usage,true);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":300,"completion_tokens":50}}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    await a.chat(cfg,[],{fetchImpl:async()=>response(null)});ledger.cacheHit(2);
  });ledger.finish(s,'complete');
  const other=ledger.createTask(dir,{projectId:'p2',label:'chat'});await ledger.storage.run(other,async()=>{await a.chat(cfg,[],{fetchImpl:async()=>response({prompt_tokens:10,completion_tokens:5})});});ledger.finish(other,'complete');
  const result=ledger.summary(dir,'p1',cfg);assert.equal(result.project.calls,3);assert.equal(result.project.input,1300);assert.equal(result.project.output,250);assert.equal(result.project.cached,100);assert.equal(result.project.cacheHits,2);assert.equal(result.project.unknownUsage,1);assert.equal(result.project.estimatedUsd,.00175);assert.equal(result.all.calls,4);assert.equal(result.recent[0].status,'complete');
  const raw=await fs.readFile(path.join(dir,'api-usage.jsonl'),'utf8');assert.ok(!raw.includes('DO-NOT-LOG-KEY')&&!raw.includes('secret prompt')&&!raw.includes('secret content'));
});
test('failure attempts, native usage and estimated budget stop subsequent requests',async t=>{
  const dir=await sandbox(t);ledger.saveSettings(dir,cfg,{input:1,output:2,cache:'',budget:.001});const s=ledger.createTask(dir,{projectId:'p'});let called=0;
  await ledger.storage.run(s,async()=>{
    await ledger.trackNative(cfg,async()=>({usageMetadata:{promptTokenCount:1000,candidatesTokenCount:100,thoughtsTokenCount:100}}));
    await assert.rejects(a.chat(cfg,[],{fetchImpl:async()=>{called++;return response({prompt_tokens:1,completion_tokens:1});}}),/停止追加/);
  });ledger.finish(s,'complete');assert.equal(called,0);assert.equal(s.totals.output,200);assert.equal(s.blocked,true);
  const dir2=await sandbox(t),s2=ledger.createTask(dir2,{projectId:'p'});
  await ledger.storage.run(s2,()=>assert.rejects(a.chat(cfg,[],{fetchImpl:async()=>new Response('denied',{status:401})}),/401/));ledger.finish(s2,'failed');assert.equal(ledger.summary(dir2,'p',cfg).project.failed,1);
});
test('index modes have independent cache and normal uses half as many screenshots',async t=>{
  const dir=await sandbox(t),source={path:path.join(dir,'sample.mp4'),name:'sample.mp4',duration:432};await fs.writeFile(source.path,'fake source');
  const sheets=[];let calls=0;
  const opts={source,config:cfg,cacheDir:dir,analysis:{segments:[]},workerImpl:async req=>{sheets.push(req.frames.length);await fs.writeFile(req.output,'fake image');return {};},chatImpl:async()=>{calls++;return 'scene summary';}};
  const normal=await writer.indexSource({...opts,indexMode:'normal'});const nCalls=calls,nFrames=sheets.reduce((a,b)=>a+b,0);assert.equal(normal.indexMode,'normal');assert.equal(nFrames,12);
  const fine=await writer.indexSource({...opts,indexMode:'fine'});assert.equal(fine.indexMode,'fine');assert.equal(sheets.reduce((a,b)=>a+b,0)-nFrames,24);assert.ok(calls-nCalls>nCalls);
  const before=calls;assert.equal((await writer.indexSource({...opts,indexMode:'normal'})).fromCache,true);assert.equal((await writer.indexSource({...opts,indexMode:'fine'})).fromCache,true);assert.equal(calls,before);
});
test('economy balanced precision policies actually differ while defaults remain compatible',()=>{
  assert.equal(policy.editingPolicy('economy').video,false);assert.equal(policy.editingPolicy('economy').expand,false);assert.equal(policy.editingPolicy('balanced').recoveryAttempts,2);assert.equal(policy.editingPolicy('precision').reviewAccepted,true);assert.equal(policy.editingPolicy('precision').recoveryAttempts,3);assert.equal(policy.indexMode(undefined),'fine');
});
test('precision mode adds visual verification and never reuses cheaper plan cache',async t=>{
  const root=await sandbox(t),source=path.join(root,'src.mp4'),voice=path.join(root,'voice.wav');await fs.writeFile(source,'fake video');await fs.writeFile(voice,'fake audio');
  const fp=await a.fingerprint(source);await fs.writeFile(path.join(root,`scene-cuts-2-${fp}.json`),JSON.stringify([{id:0,start:0,end:20},{id:1,start:20,end:40}]));
  const p={source:{path:source,duration:40},voice:{path:voice,duration:2},script:{text:'进门。'},analysis:{source:{model:'small',segments:[]},voice:{model:'small'}}};
  const rows=()=>[{text:'进门。',scriptText:'进门。',voiceStart:0,voiceEnd:2,candidates:[]}];
  const planner=require('../electron/event-planner.cjs'),s=require('../electron/scene-index.cjs');
  let calls=0,reviews=0;
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  t.mock.method(a,'chat',async(_cfg,msgs)=>{calls++;const content=msgs[0].content,txt=typeof content==='string'?content:content[0].text;if(txt.startsWith('你是影视解说剪辑师。先按'))return '{"groups":[{"id":0,"ranges":[{"start":0,"end":40}]}]}';if(txt.includes('actualPieces')||txt.startsWith('这是同一剧情段落')){reviews++;return '{"results":[{"id":0,"accepted":true,"reason":"确认进门"}]}';}if(txt.includes('accepted')&&!txt.includes('confidence')){reviews++;return '{"results":[{"id":0,"accepted":true,"reason":"确认进门"}]}';}return '{"results":[{"id":0,"start":5,"confidence":"high","reason":"截图中正在进门"}]}';});
  const economy=await planner.planRows(p,rows(),cfg,root,{indexMode:'normal',editMode:'economy'});assert.equal(economy.cachedGroups,0);const initial=calls;
  const precision=await planner.planRows(p,rows(),cfg,root,{indexMode:'normal',editMode:'precision'});assert.equal(precision.cachedGroups,0);assert.ok(calls-initial>initial);assert.ok(reviews>0);
  const after=calls;assert.equal((await planner.planRows(p,rows(),cfg,root,{indexMode:'normal',editMode:'precision'})).cachedGroups,1);assert.equal(calls,after);
});
