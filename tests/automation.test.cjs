const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const engine=require('../electron/engine.cjs');
const automation=require('../electron/automation.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');

test('silent automatic ASR worker exit retries on CPU and surfaces a second failure',async()=>{
  const calls=[],progress=[];
  const output=await automation.transcribeWorker({action:'asr',device:'auto',model:'small'},
    {onProgress:event=>progress.push(event.label)},async request=>{
      calls.push(request.device);
      if(calls.length===1)throw Object.assign(new Error('local tool exit code -1073740791'),{workerSilent:true});
      return {device:request.device,segments:[{words:[{text:'正常'}]}]};
    });
  assert.deepEqual(calls,['auto','cpu']);assert.equal(output.device,'cpu');assert.match(progress[0],/CPU 重试/);
  await assert.rejects(automation.transcribeWorker({action:'asr',device:'auto'}, {},async()=>{
    throw Object.assign(new Error('本地工具没有完成：进程未发出结果行；退出码 -1073740791'),{workerSilent:true});
  }),/CPU 重试，仍未成功/);
  await assert.rejects(automation.transcribeWorker({action:'asr',device:'cpu'}, {},async()=>{
    throw Object.assign(new Error('Python 找不到识别模型'),{workerSilent:true});
  }),/找不到识别模型/);
  const cudaCalls=[];
  const cudaFallback=await automation.transcribeWorker({action:'asr',device:'auto',model:'small'},{},async request=>{
    cudaCalls.push(request.device);
    if(cudaCalls.length===1)throw new Error('本地工具没有完成：Library cublas64_12.dll is not found or cannot be loaded');
    return {device:request.device,segments:[{words:[{text:'正常'}]}]};
  });
  assert.deepEqual(cudaCalls,['auto','cpu']);
  assert.equal(cudaFallback.device,'cpu');

  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-asr-cp-'));
  try{
    const doneCp=path.join(tmp,'done.jsonl');
    await fs.writeFile(doneCp,JSON.stringify({start:0,end:48,text:'前面全部识别'})+'\n'+JSON.stringify({__complete__:true})+'\n','utf8');
    let retried=false;
    const recovered=await automation.transcribeWorker({action:'asr',device:'auto',model:'small',duration:50,checkpointPath:doneCp},{},async request=>{
      if(request.device==='auto')throw Object.assign(new Error('cuda teardown exit'),{workerSilent:true});
      retried=true;return {device:'cpu',segments:[]};
    });
    assert.equal(retried,false);
    assert.equal(recovered.segments.length,1);
    assert.equal(recovered.segments[0].text,'前面全部识别');

    const partialWav=path.join(tmp,'src.wav');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=440:duration=14','-ar','16000','-ac','1',partialWav]);
    const partCp=path.join(tmp,'part.jsonl');
    await fs.writeFile(partCp,JSON.stringify({start:0,end:11,text:'前半段已识别'})+'\n','utf8');
    let resumeOffset=null;
    const partialResumed=await automation.transcribeWorker({action:'asr',device:'auto',model:'small',path:partialWav,duration:14,checkpointPath:partCp},{},async request=>{
      if(request.device==='auto')throw Object.assign(new Error('cuda tail crash'),{workerSilent:true});
      resumeOffset=request.offset;
      return {device:'cpu',segments:[{start:11.2,end:13.8,text:'后半段补齐'}]};
    });
    assert.equal(resumeOffset,11);
    assert.deepEqual(partialResumed.segments.map(s=>s.text),['前半段已识别','后半段补齐']);
  }finally{await fs.rm(tmp,{recursive:true,force:true});}
});

test('dialogue retrieval finds source quote and does not fabricate a hit for absent terms',()=>{
  const segments=[{start:10,end:13,text:'今天请客的菜单还没有准备好啊。'},
    {start:30,end:34,text:'像这样的将军服，我还没穿过呢。'},
    {start:60,end:64,text:'欢迎你们来外交部工作。'}];
  assert.equal(automation.rank('像这样的将军服我还没穿过呢',segments,100,5)[0].start,29.8);
  assert.deepEqual(automation.rank('火星太空飞船',segments,100,5),[]);
  const shortAndParaphrase=[
    {start:10,end:13,text:'今天晚饭准备好了'},
    {start:40,end:43,text:'我哪里有权利下命令啊'},
    {start:80,end:82,text:'岸英在那边工作很努力'}
  ];
  assert.equal(automation.rank('岸英',shortAndParaphrase,100,5)[0].start,79.8);
  assert.equal(automation.rank('我哪里能替他下命令啊',shortAndParaphrase,100,5)[0].start,39.8);
});

test('narration grouping preserves silence, total duration and candidate confirmation gate',()=>{
  const p=engine.freshProject();p.source={path:path.resolve('原片.mp4'),duration:100};p.voice={path:path.resolve('配音.wav'),duration:12};
  p.analysis={source:{path:p.source.path,duration:100,segments:[{start:20,end:25,text:'请客的菜单还没有准备好'},{start:60,end:68,text:'欢迎你们来外交部工作'}]},
    voice:{path:p.voice.path,duration:12,segments:[{start:.5,end:2,text:'请客的菜单'},{start:2,end:4,text:'还没有准备好'},{start:4,end:7,text:'今天准备宴请客人'},{start:7.5,end:11,text:'欢迎你们来外交部工作'}]}};
  p.matches=automation.matchProject(p);
  assert.equal(p.matches[0].voiceStart,0);assert.equal(p.matches.at(-1).voiceEnd,12);assert.equal(p.matches.length,4);
  assert.throws(()=>automation.buildTimeline(p,p.matches),/确认/);
  p.matches.forEach(r=>r.confirmed=true);
  const generated=automation.buildTimeline(p,p.matches);
  assert.equal(generated.settings.audio,'voice');assert.ok(Math.abs(generated.clips.reduce((n,c)=>n+c.end-c.start,0)-12)<.00001);
  assert.equal(generated.analysis.source.segments.length,2);assert.equal(generated.matches[0].confirmed,true);
  assert.equal(automation.cleanTranscript(p.analysis.source,{...p.source,path:'wrong'}),null);
});

test('many matched cuts share the 30 fps clock without accumulating narration drift',()=>{
  const p=engine.freshProject();p.source={path:path.resolve('原片.mp4'),duration:100};p.voice={path:path.resolve('配音.wav'),duration:417.024};
  const rows=Array.from({length:65},(_,i)=>({text:'解说',voiceStart:i*p.voice.duration/65,voiceEnd:(i+1)*p.voice.duration/65,
    confirmed:true,selected:0,candidates:[{start:19.813,end:30}]}));
  const generated=automation.buildTimeline(p,rows);
  const length=generated.clips.reduce((sum,c)=>sum+c.end-c.start,0);
  assert.ok(Math.abs(length-p.voice.duration)<1/30);
  for(const clip of generated.clips)assert.ok(Math.abs((clip.end-clip.start)*30-Math.round((clip.end-clip.start)*30))<1e-6);
});

test('script alignment corrects recognition names without changing narration boundaries',()=>{
  const voice={duration:15,segments:[{start:0,end:7,text:'就是这么轻声一句感慨梗标当场拖下了军装'},{start:8,end:14,text:'周总理请神老先生换上长衫'}]};
  const rows=automation.alignNarration(voice,{text:'就是这么轻声一句感慨，耿飙当场脱下了军装。\n周总理请沈老先生换上长衫。'});
  assert.match(rows[1].text,/耿飙/);assert.match(rows[2].text,/沈老先生/);
  assert.equal(rows[2].voiceStart,7);assert.equal(rows[2].voiceEnd,15);
  const mismatched=automation.alignNarration(voice,{text:'这是一篇完全无关的火星旅行作文。'});
  assert.equal(mismatched[0].text,voice.segments[0].text);
});

test('unverified final narration uses a neighboring transition instead of an unrelated opening',()=>{
  const rows=[{voiceStart:0,voiceEnd:6,selected:0,candidates:[{start:80,end:86}]},
    {weak:true,voiceStart:6,voiceEnd:10,selected:0,review:{index:-1},candidates:[{start:5,end:9}]}];
  automation.connectTransitions({source:{duration:100}},rows);
  assert.equal(rows[1].candidates[rows[1].selected].start,86);
  assert.equal(rows[1].candidates[0].method,'fallback');

  // With planned scenes & reserved 原画 intervals, transition must not collide with 原画.
  const rowsReserved=[
    {voiceStart:0,voiceEnd:4,selected:0,candidates:[{start:10,end:14}]},
    {weak:true,voiceStart:4,voiceEnd:7,selected:0,review:{index:-1},candidates:[{start:15,end:18}]},
  ];
  automation.connectTransitions({
    source:{duration:100},
    _plannedScenes:[{id:0,start:10,end:14.2},{id:1,start:14.2,end:20},{id:2,start:30,end:40}],
    _reservedIntervals:[{start:14.1,end:19.8}],
  },rowsReserved);
  const pickedStart=rowsReserved[1].candidates[rowsReserved[1].selected].start;
  assert.ok(pickedStart>=30&&pickedStart<=40,'transition should jump to safe cut instead of reserved 原画');
});

test('weak opening of a new paragraph anchors to that paragraph instead of bleeding previous scene',()=>{
  const rows=[
    {scriptText:'第一段。',voiceStart:0,voiceEnd:2,selected:0,candidates:[{start:628,end:630}]},
    {weak:true,scriptText:'第二段第一句，第二段最后一句。',voiceStart:2,voiceEnd:6,selected:0,review:{index:-1},candidates:[{start:5,end:9}]},
    {scriptText:'第二段第一句，第二段最后一句。',voiceStart:6,voiceEnd:9,selected:0,candidates:[{start:213.5,end:216.5}]},
  ];
  automation.connectTransitions({source:{duration:700}},rows);
  assert.equal(rows[1].candidates[rows[1].selected].start,209.5);

  // Never step backwards across a scene cut into a villain dark-room shot for a positive opening.
  const rowsDark=[
    {weak:true,scriptText:'外交之行开始。',voiceStart:0,voiceEnd:3,selected:0,review:{index:-1},candidates:[{start:5,end:8}]},
    {scriptText:'外交之行开始。',voiceStart:3,voiceEnd:6,selected:0,candidates:[{start:70,end:73}]},
  ];
  automation.connectTransitions({
    source:{duration:200},
    _plannedScenes:[
      {id:0,start:58,end:70,setting:'室内暗室',description:'叶翔之密谋'},
      {id:1,start:70,end:82,setting:'室外白天',description:'代表团赴会'},
    ],
  },rowsDark);
  assert.ok(rowsDark[0].candidates[rowsDark[0].selected].start>=70,'positive opening transition must not back into 58-70s dark room');
});

test('automatic editing requires no confirmations, fills unmatched narration and keeps total voice time',async()=>{
  const p=engine.freshProject();p.source={path:path.resolve('片.mp4'),duration:100};p.voice={path:path.resolve('音.wav'),duration:20};
  p.analysis={source:{path:p.source.path,segments:[{start:22,end:28,text:'今天欢迎来外交部工作'}]},voice:{path:p.voice.path,duration:20,
    segments:[{start:0,end:8,text:'欢迎来外交部工作'},{start:8,end:16,text:'火星太空飞船'},{start:16,end:20,text:'新一段解说'}]}};
  const result=await automation.autoTimeline(p);assert.ok(result.project.clips.length>=3);assert.ok(result.weakCount>=1);
  assert.ok(Math.abs(result.project.clips.reduce((n,c)=>n+c.end-c.start,0)-20)<1/30);
  assert.ok(result.project.matches.some(r=>r.needsReview&&!r.confirmed));assert.ok(result.project.clips.every(c=>c.matchId));
  assert.ok(result.project.clips.every(c=>!c.speed||c.speed===1));
  const ai=await automation.autoTimeline(p,{locate:async rows=>rows.map(()=>40),review:async()=>({index:0,reason:'可见人物动作'})});
  assert.equal(ai.modelReviewed,3);assert.equal(ai.project.clips[0].start,40);assert.equal(ai.weakCount,0);
  const expanded=await automation.autoTimeline(p,{review:async()=>({index:-1,reason:'动作不在候选中'}),recover:async()=>({
    candidates:[{start:50,end:58,text:'新候选',score:0,method:'semantic'}],review:{index:0,reason:'新候选可见对应动作'}})});
  assert.equal(expanded.project.clips[0].start,50);assert.equal(expanded.weakCount,0);
  await assert.rejects(automation.autoTimeline(p,{review:async()=>{throw new Error('401');}}),/原时间线已保留/);
  const cancel=new AbortController();cancel.abort();await assert.rejects(automation.autoTimeline(p,{signal:cancel.signal}),/取消/);
});

test('model settings keep key encrypted, preserve or remove it explicitly, and never reveal it in public settings',async()=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-key-test-'));
  try{
    const file=path.join(folder,'settings.json');const key='test-secret-do-not-log';
    const secure={isAsyncEncryptionAvailable:async()=>true,encryptStringAsync:async text=>Buffer.from([...text].reverse().join('')),decryptStringAsync:async buffer=>({result:[...buffer.toString()].reverse().join(''),shouldReEncrypt:false})};
    const store=settingsStore(file,secure);
    const pub=await store.save({baseUrl:'http://127.0.0.1:1234/v1',model:'test-vision',apiKey:key});
    assert.equal(pub.hasKey,true);assert.equal(pub.apiKey,undefined);assert.ok(!(await fs.readFile(file,'utf8')).includes(key));
    await store.save({...pub,model:'other',apiKey:''});assert.equal((await store.privateSettings()).apiKey,key);
    const withChatModel=await store.save({...pub,model:'gemini-3-flash-preview',apiKey:'',chat:{baseUrl:'',model:'claude-sonnet-4-5',apiKey:''}});
    assert.equal(withChatModel.chat.model,'claude-sonnet-4-5');
    assert.equal(withChatModel.chat.hasKey,false);
    assert.equal(withChatModel.chat.apiKey,undefined);
    const sameProviderChat=await store.privateChatSettings();
    assert.equal(sameProviderChat.baseUrl,'http://127.0.0.1:1234/v1');
    assert.equal(sameProviderChat.model,'claude-sonnet-4-5');
    assert.equal(sameProviderChat.apiKey,key);
    const chatKey='chat-only-secret';
    const separateChat=await store.save({...withChatModel,chatModels:['gemini-4-neon','gpt-6.2-sol'],chat:{baseUrl:'https://chat.example/v1',model:'gpt-5',apiKey:chatKey}});
    assert.equal(separateChat.chat.hasKey,true);
    assert.equal(separateChat.chat.apiKey,undefined);
    assert.deepEqual(separateChat.chatModels,['gemini-4-neon','gpt-6.2-sol']);
    assert.deepEqual(await store.privateChatSettings(),{baseUrl:'https://chat.example/v1',model:'gpt-5',apiKey:chatKey,isDedicated:true});
    assert.deepEqual(await store.privateChatSettings('gpt-6.2-sol'),{baseUrl:'http://127.0.0.1:1234/v1',model:'gpt-6.2-sol',apiKey:key,isDedicated:true});
    await store.save({...pub,clearKey:true,chat:{clearKey:true}});assert.equal((await store.privateSettings()).apiKey,'');
    const unavailable=settingsStore(file,{isAsyncEncryptionAvailable:async()=>false});
    await assert.rejects(unavailable.save({...pub,apiKey:key}),/没有保存/);
  }finally{await fs.rm(folder,{recursive:true,force:true});}
});

test('model request uses configured compatible endpoint, rejects errors and supports cancellation',async()=>{
  let captured;
  const text=await automation.chat({baseUrl:'http://localhost:5555/v1/',model:'vision-test',apiKey:'test'},[{role:'user',content:'连接检查'}],{
    fetchImpl:async(url,options)=>{captured={url,options};return {ok:true,json:async()=>({choices:[{message:{content:'连接成功'}}]})};}});
  assert.equal(text,'连接成功');assert.equal(captured.url,'http://localhost:5555/v1/chat/completions');assert.equal(captured.options.redirect,'error');
  assert.equal(JSON.parse(captured.options.body).model,'vision-test');
  await assert.rejects(automation.chat({baseUrl:'https://example.invalid/v1',model:'x'},[],{fetchImpl:async()=>({ok:false,status:401})}),/401/);
  const cancel=new AbortController();cancel.abort();
  await assert.rejects(automation.chat({baseUrl:'http://localhost/v1',model:'x'},[],{signal:cancel.signal,
    fetchImpl:async(_url,options)=>{options.signal.throwIfAborted();}}),{name:'AbortError'});
  assert.throws(()=>automation.endpoint('file:///secret'),/有效/);
  const payloads=[];
  const jsonReply=await automation.chat({baseUrl:'http://localhost:5556/v1',model:'relay-compat',apiKey:'test'},[{role:'user',content:'返回JSON'}],{
    jsonObject:true,reasoningEffort:'low',
    fetchImpl:async(_url,options)=>{
      const body=JSON.parse(options.body);payloads.push(body);
      if(body.reasoning_effort)return {ok:false,status:400,text:async()=>'unsupported parameter: reasoning_effort'};
      if(body.response_format)return {ok:false,status:400,text:async()=>'unsupported parameter: response_format'};
      return {ok:true,json:async()=>({choices:[{message:{content:'{"ok":true}'}}]})};
    }
  });
  assert.equal(jsonReply,'{"ok":true}');
  assert.deepEqual(payloads.map(p=>[Boolean(p.response_format),p.reasoning_effort||null]),[[true,'low'],[true,null],[false,null]]);
  payloads.length=0;
  await automation.chat({baseUrl:'http://localhost:5556/v1',model:'relay-compat',apiKey:'test'},[{role:'user',content:'第二次'}],{
    jsonObject:true,reasoningEffort:'low',
    fetchImpl:async(_url,options)=>{payloads.push(JSON.parse(options.body));return {ok:true,json:async()=>({choices:[{message:{content:'{}'}}]})};}
  });
  assert.equal(payloads[0].response_format,undefined);assert.equal(payloads[0].reasoning_effort,undefined);
  const sseUpdates=[];
  const sseChunks=[
    'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"length"}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const enc=new TextEncoder();
  let finishInfo=null;
  const streamText=await automation.chat({baseUrl:'http://localhost:5557/v1',model:'gemini-4-neon',apiKey:'test'},[{role:'user',content:'hi'}],{
    stream:true,
    maxTokens:32768,
    onDelta:d=>sseUpdates.push(d.totalChars),
    onFinish:meta=>{finishInfo=meta;},
    fetchImpl:async()=>({
      ok:true,
      headers:{get:name=>name.toLowerCase()==='content-type'?'text/event-stream':''},
      body:new ReadableStream({
        start(c){sseChunks.forEach(s=>c.enqueue(enc.encode(s)));c.close();}
      }),
    }),
  });
  assert.equal(streamText,'你好，世界');
  assert.deepEqual(sseUpdates,[0,3,5]);
  assert.equal(finishInfo?.finishReason,'length');
  assert.equal(finishInfo?.sawDone,true);
  await assert.rejects(automation.chat({baseUrl:'http://localhost:5557/v1',model:'gemini-4-neon',apiKey:'test'},[{role:'user',content:'err'}],{
    stream:true,
    fetchImpl:async()=>({
      ok:true,
      headers:{get:()=>'text/event-stream'},
      body:new ReadableStream({start(c){c.enqueue(enc.encode('data: {"error":{"message":"channel quota exceeded"}}\n\n'));c.close();}}),
    }),
  }),/channel quota exceeded/);
  const capPayloads=[];
  const cappedReply=await automation.chat({baseUrl:'http://localhost:5558/v1',model:'cap-model',apiKey:'test'},[{role:'user',content:'hi'}],{
    maxTokens:32768,
    fetchImpl:async(_u,opts)=>{
      const body=JSON.parse(opts.body);
      capPayloads.push(body.max_tokens);
      if(body.max_tokens>16384)return {ok:false,status:400,text:async()=>'max_tokens exceeds 16384 limit'};
      return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})};
    },
  });
  assert.equal(cappedReply,'ok');
  assert.deepEqual(capPayloads,[32768,16384]);
  assert.equal(automation.modelsEndpoint('https://api.openlux.ai/v1/chat/completions'),'https://api.openlux.ai/v1/models');
  const fetchedModels=await automation.fetchModels({baseUrl:'https://api.openlux.ai/v1',apiKey:'sk'},{
    fetchImpl:async()=>({ok:true,json:async()=>({data:[{id:'gpt-6.2-sol'},{id:'gemini-4-neon'},{id:'gpt-6.2-sol'}]})}),
  });
  assert.deepEqual(fetchedModels,['gemini-4-neon','gpt-6.2-sol']);
});

test('editable Jianying draft preserves cuts, voice and black mask without any subtitle or flower materials',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-jy-check-'));
  try{
    const video=path.join(root,'原片.mp4'),voice=path.join(root,'旁白.wav');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=green:s=320x180:r=30:d=3','-c:v','libx264',video]);
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=700:duration=2',voice]);
    const p=engine.freshProject();p.name='草稿测试';p.source=await engine.probe(video);p.voice=await engine.probe(voice);
    p.clips=[{id:'1',start:1,end:2,label:'镜头一'},{id:'2',start:0,end:1,label:'镜头二'}];p.settings.audio='voice';
    const localAppData=path.join(root,'AppData','Local'),userData=path.join(localAppData,'JianyingPro','User Data');
    const registry=path.join(userData,'Projects','com.lveditor.draft','root_meta_info.json');
    const old={all_draft_store:[{draft_id:'existing',draft_name:'用户原草稿'}],draft_ids:1};
    await fs.mkdir(path.dirname(registry),{recursive:true});await fs.writeFile(registry,JSON.stringify(old));
    await fs.mkdir(path.join(userData,'Config'),{recursive:true});
    await fs.writeFile(path.join(userData,'Config','globalSetting'),`[General]\ncurrentCustomDraftPath=${root.replaceAll('\\','\\\\')}\n`);
    const result=await require('../electron/jianying.cjs').exportToJianying({localAppData,inspect:()=>({running:false}),
      generate:folder=>automation.worker({action:'draft',project:p,folder,ffmpeg:engine.findTool('ffmpeg')}),register:automation.registerDraft});
    assert.equal(result.registered,true);assert.equal(path.dirname(result.path),root);
    const data=JSON.parse(await fs.readFile(path.join(result.path,'draft_content.json'),'utf8'));
    assert.equal(data.duration,2000000);assert.equal(data.materials.texts?.length||0,0);
    const shots=data.tracks.find(t=>t.name==='原片画面').segments;
    assert.equal(shots.length,2);assert.equal(shots[0].source_timerange.start,1000000);assert.equal(shots[1].target_timerange.start,1000000);
    assert.equal(data.tracks.find(t=>t.name==='独立声音').segments.length,1);assert.ok(data.tracks.some(t=>t.name==='底部黑条'));
    assert.equal(data.materials.videos.filter(v=>v.type==='photo').length,1);
    await automation.registerDraft(result.path,registry);await automation.registerDraft(result.path,registry);
    const current=JSON.parse(await fs.readFile(registry,'utf8'));assert.equal(current.all_draft_store.length,2);assert.equal(current.all_draft_store[1].draft_name,'用户原草稿');assert.equal(current.draft_ids,2);
    assert.match(current.all_draft_store[0].draft_name,/^草稿测试_映序_/);assert.equal(current.all_draft_store[0].draft_fold_path,result.path.replaceAll('\\','/'));
    assert.ok((await fs.readdir(path.dirname(registry))).some(name=>name.endsWith('.bak')));
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('Jianying draft merges contiguous same-sentence video & narration audio blocks and writes decoupled SRT/CSV',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yx-draft-merge-'));
  try{
    const ffmpeg=engine.findTool('ffmpeg');
    const src=path.join(root,'ep01.mp4'),voice=path.join(root,'voice.wav');
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=320x180:d=8','-c:v','libx264','-pix_fmt','yuv420p',src]);
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=f=440:d=5','-ar','16000','-ac','1',voice]);
    const p=engine.freshProject();
    p.source=await engine.probe(src);p.voice=await engine.probe(voice);p.settings.audio='story';
    p.matches=[
      {id:'m1',text:'第一分句，',voiceStart:0,voiceEnd:2,speechStart:0,speechEnd:2,confirmed:true,selected:0,sentenceId:0,evidence:'direct',candidates:[{start:0,end:2}]},
      {id:'m2',text:'第二分句。',voiceStart:2,voiceEnd:4,speechStart:2,speechEnd:4,confirmed:true,selected:0,sentenceId:0,evidence:'direct',candidates:[{start:2,end:4}]},
      {id:'m3',text:'最后一句。',voiceStart:4,voiceEnd:5,speechStart:4,speechEnd:5,confirmed:true,selected:0,sentenceId:1,evidence:'related',candidates:[{start:5,end:6}]},
    ];
    p.clips=[
      {id:'c1',start:0,end:2,label:'第一分句，',matchId:'m1',sentenceId:0,evidence:'direct',durationMethod:'normal'},
      {id:'c2',start:2,end:4,label:'第二分句。',matchId:'m2',sentenceId:0,evidence:'direct',durationMethod:'normal'},
      {id:'c3',start:5,end:6,label:'最后一句。',matchId:'m3',sentenceId:1,evidence:'related',durationMethod:'normal'},
    ];
    const draft=await automation.worker({action:'draft',project:engine.validateProject(p),folder:root,ffmpeg});
    const data=JSON.parse(await fs.readFile(path.join(draft.path,'draft_content.json'),'utf8'));
    assert.equal(data.tracks.find(t=>t.name==='原片画面').segments.length,2,'contiguous same-sentence clips should merge into 1 Jianying video block');
    assert.equal(data.tracks.find(t=>t.name==='独立声音').segments.length,1,'all contiguous narration clips without original dialogue merge into 1 audio block');
    const srt=await fs.readFile(path.join(draft.path,'短字幕.srt'),'utf8');
    const csv=await fs.readFile(path.join(draft.path,'时间线核对表.csv'),'utf8');
    assert.match(srt,/第一分句/);assert.match(srt,/第二分句/);
    assert.match(csv,/direct/);assert.match(csv,/related/);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('fractional sentence cuts use identical frame boundaries in MP4 and Jianying export',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-frame-check-'));
  try{
    const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=2','-c:v','libx264',source]);
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=duration=2',voice]);
    const p=engine.freshProject();p.source=await engine.probe(source);p.voice=await engine.probe(voice);p.settings.audio='voice';
    const lengths=[5,8,7,11,6,9,14];let at=0;
    p.clips=lengths.map((frames,i)=>({id:String(i),start:0,end:frames/30,label:'句子'}));
    const output=path.join(root,'aligned.mp4');await engine.exportVideo(p,output);
    const info=JSON.parse((await engine.run(engine.findTool('ffprobe'),['-v','error','-select_streams','v:0','-count_frames','-show_entries','stream=nb_read_frames,duration','-of','json',output])).toString());
    assert.equal(Number(info.streams[0].nb_read_frames),60);
    const result=await automation.worker({action:'draft',project:p,folder:root,ffmpeg:engine.findTool('ffmpeg')});
    const customResult=await automation.worker({action:'draft',project:p,folder:root,draftName:'我的剧第10集',ffmpeg:engine.findTool('ffmpeg')});
    assert.equal(customResult.name,'我的剧第10集');
    const customDup=await automation.worker({action:'draft',project:p,folder:root,draftName:'我的剧第10集',ffmpeg:engine.findTool('ffmpeg')});
    assert.equal(customDup.name,'我的剧第10集_2');
    const data=JSON.parse(await fs.readFile(path.join(result.path,'draft_content.json'),'utf8'));
    data.tracks.find(t=>t.name==='原片画面').segments.forEach((seg,i)=>{
      assert.equal(seg.target_timerange.start,Math.round(at*1e6/30));at+=lengths[i];
      assert.equal(seg.target_timerange.start+seg.target_timerange.duration,Math.round(at*1e6/30));
    });
    assert.equal(data.duration,2000000);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});
