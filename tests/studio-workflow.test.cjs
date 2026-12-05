const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');

const {promptStore}=require('../electron/prompt-presets.cjs');
const {ttsService,extractNarrationChunks,atempoFilters}=require('../electron/tts-service.cjs');
const {isGoogleOfficial,stripFences,extractWordCountSpec,resolveEffectiveWordCount,applyTemplatePlaceholders,generateScript,indexSource,indexSources,buildChatSystemPrompt,chatWithIndex}=require('../electron/script-writer.cjs');
const {virtualizeProject,demapVirtualResult}=require('../electron/multi-source.cjs');
const {concurrent}=require('../electron/concurrent.cjs');
const automation=require('../electron/automation.cjs');

test('promptStore stores only user prompts with save, select, and delete',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-prompts-'));
  try{
    const store=promptStore(path.join(dir,'prompt-presets.json'));
    const initial=await store.list();
    assert.deepEqual(initial,{selectedId:'',wordCount:'1800-2500',customWordCount:1800,presets:[]});
    const prefs=await store.savePreferences({wordCount:'custom',customWordCount:2200});
    assert.equal(prefs.wordCount,'custom');
    assert.equal(prefs.customWordCount,2200);

    await assert.rejects(()=>store.save({name:'',content:'abc'}),/名称/);
    await assert.rejects(()=>store.save({name:'风格A',content:''}),/内容/);

    const s1=await store.save({name:'年代剧风格',content:'大白话带点毒舌。'});
    assert.equal(s1.presets.length,1);
    const id1=s1.selectedId;

    const s2=await store.save({name:'悬疑风格',content:'开头抛暗钩。'});
    assert.equal(s2.presets.length,2);
    assert.notEqual(s2.selectedId,id1);

    await store.select(id1);
    const updated=await store.save({id:id1,name:'年代剧风格v2',content:'补充前因后果。'});
    assert.equal(updated.presets.find(p=>p.id===id1).name,'年代剧风格v2');

    const afterDelete=await store.remove(id1);
    assert.equal(afterDelete.presets.length,1);
    assert.equal(afterDelete.selectedId,afterDelete.presets[0].id);

    const seeded=promptStore(path.join(dir,'seeded.json'),{defaultPresetsFile:path.join(__dirname,'../electron/default-prompt-presets.json')});
    const seededList=await seeded.list();
    assert.equal(seededList.presets.length,4);
    assert.deepEqual(seededList.presets.map(p=>p.name),['电视剧解说开头','电视剧原片开头','电视剧分集','影视解说']);
    await seeded.remove(seededList.presets[0].id);
    const afterSeededDelete=await seeded.list();
    assert.equal(afterSeededDelete.presets.length,3,'deleted built-in preset stays dismissed');
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('extractNarrationChunks skips 原画 dialogue lines and splits long narration safely',()=>{
  const script=`原画：

蒋经国：“父亲，前线来电。岸英在那边出事了。”

蒋介石：“他把自己的儿子也送过去了。”

前线形势十分紧张，条件也异常艰苦。岸英跟随部队到了那里，最终未能平安归来。

原画：

岸英：“请您转告我父亲，我一定不给他丢脸。”

周总理很快主持召开工作会议，统筹各方力量，全力做好前线保障。`;

  const chunks=extractNarrationChunks(script,40);
  assert.ok(chunks.length>=2);
  const joined=chunks.join('');
  assert.ok(!joined.includes('蒋经国'));
  assert.ok(!joined.includes('请您转告我父亲'));
  assert.ok(joined.includes('前线形势十分紧张'));
  assert.ok(joined.includes('周总理很快主持召开工作会议'));
  assert.ok(chunks.every(c=>c.length<=40));
});

test('atempoFilters handles speed clamping cleanly',()=>{
  assert.deepEqual(atempoFilters(1.0),[]);
  assert.deepEqual(atempoFilters(1.25),['atempo=1.250']);
  assert.deepEqual(atempoFilters(0.5),['atempo=0.500']);
});

test('ttsService persists reference voices and skips original dialogue on synthesizeVoiceover',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-tts-test-'));
  try{
    const refFile=path.join(dir,'ref.wav');
    await fs.writeFile(refFile,Buffer.from('RIFF0000WAVE'));
    const calls=[];
    const fakeEngine={
      run:async(_cmd,args)=>{
        const out=args[args.length-1];
        await fs.writeFile(out,Buffer.from('RIFF_MERGED'));
        return Buffer.alloc(0);
      },
    };
    const fakeFetch=async(url,init={})=>{
      if(url.endsWith('/health')){
        return {ok:true,json:async()=>({status:'ok',model:'IndexTTS-1.5',device:'cuda:0',busy:false})};
      }
      if(url.endsWith('/tts')){
        calls.push(init.body.get('text'));
        return {ok:true,arrayBuffer:async()=>Uint8Array.from([82,73,70,70]).buffer};
      }
      throw new Error('unexpected url '+url);
    };
    const service=ttsService({userDataDir:dir,ffmpegPath:()=>'ffmpeg',engine:fakeEngine,fetchImpl:fakeFetch});
    const state=await service.addPreset({name:'剧情男声',sourceFile:refFile});
    assert.equal(state.presets[0].name,'剧情男声');
    assert.ok(state.presets[0].audioPath.startsWith(path.join(dir,'voice-prompts')));

    const out=await service.synthesizeVoiceover({
      scriptText:'原画：\n\n甲：“这句不能配音。”\n\n旁白第一句在这里。\n\n旁白第二句在这里。',
      presetId:state.presets[0].id,
      autoStart:false,
    });
    assert.deepEqual(calls,['旁白第一句在这里。','旁白第二句在这里。']);
    assert.equal(out.chunks,2);
    assert.ok(out.path.endsWith('.wav'));

    await service.removePreset(state.presets[0].id);
    const after=await service.readState();
    assert.equal(after.presets.some(p=>p.id===state.presets[0].id),false);
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('ttsService skips per-chunk ffmpeg re-encode when wav is already 24kHz mono 16-bit PCM',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-tts-fastwav-'));
  try{
    const refFile=path.join(dir,'ref.wav');
    await fs.writeFile(refFile,Buffer.from('RIFF0000WAVE'));
    const valid24k=Buffer.alloc(48);
    valid24k.write('RIFF',0,'ascii');valid24k.writeUInt32LE(40,4);valid24k.write('WAVE',8,'ascii');
    valid24k.write('fmt ',12,'ascii');valid24k.writeUInt32LE(16,16);valid24k.writeUInt16LE(1,20);
    valid24k.writeUInt16LE(1,22);valid24k.writeUInt32LE(24000,24);valid24k.writeUInt32LE(48000,28);
    valid24k.writeUInt16LE(2,32);valid24k.writeUInt16LE(16,34);valid24k.write('data',36,'ascii');valid24k.writeUInt32LE(4,40);

    const ffmpegCalls=[];
    const fakeEngine={
      run:async(_cmd,args)=>{
        ffmpegCalls.push(args);
        await fs.writeFile(args[args.length-1],valid24k);
        return Buffer.alloc(0);
      },
    };
    const fakeFetch=async(url)=>{
      if(url.endsWith('/health'))return {ok:true,json:async()=>({status:'ok',model:'IndexTTS-1.5',busy:false})};
      if(url.endsWith('/tts'))return {ok:true,arrayBuffer:async()=>valid24k.buffer};
      throw new Error('unexpected url '+url);
    };
    const service=ttsService({userDataDir:dir,ffmpegPath:()=>'ffmpeg',engine:fakeEngine,fetchImpl:fakeFetch});
    const state=await service.addPreset({name:'测试音色',sourceFile:refFile});
    await service.synthesizeVoiceover({scriptText:'第一段旁白在这里。\n\n第二段旁白在这里。',presetId:state.presets[0].id,autoStart:false});
    // Only gap.wav + single final concat pass (no per-chunk normalization runs).
    assert.equal(ffmpegCalls.length,2);
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('ttsService auto-trims long (>18s) reference voice prompts to 15s to prevent IndexTTS positional max_len crash',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-tts-trimref-'));
  try{
    const refFile=path.join(dir,'long-ref.wav');
    await fs.writeFile(refFile,Buffer.from('LONG_REF_WAV'));
    let sentBufferLen=0,trimCmd=null;
    const valid24k=Buffer.alloc(20000,1);
    valid24k.write('RIFF',0,'ascii');valid24k.writeUInt32LE(19992,4);valid24k.write('WAVE',8,'ascii');
    valid24k.write('fmt ',12,'ascii');valid24k.writeUInt32LE(16,16);valid24k.writeUInt16LE(1,20);
    valid24k.writeUInt16LE(1,22);valid24k.writeUInt32LE(24000,24);valid24k.writeUInt32LE(48000,28);
    valid24k.writeUInt16LE(2,32);valid24k.writeUInt16LE(16,34);valid24k.write('data',36,'ascii');valid24k.writeUInt32LE(19956,40);

    const fakeEngine={
      probe:async()=>({duration:113.8}),
      run:async(_cmd,args)=>{
        if(args.includes('-t')&&args[args.indexOf('-t')+1]==='15')trimCmd=args;
        await fs.writeFile(args[args.length-1],valid24k);
        return Buffer.alloc(0);
      },
    };
    const fakeFetch=async(url,init={})=>{
      if(url.endsWith('/health'))return {ok:true,json:async()=>({status:'ok',model:'IndexTTS-1.5',busy:false})};
      if(url.endsWith('/tts')){
        const blob=init.body.get('prompt_audio');
        sentBufferLen=blob.size;
        return {ok:true,arrayBuffer:async()=>valid24k.buffer.slice(0,48)};
      }
      throw new Error('unexpected url '+url);
    };
    const service=ttsService({userDataDir:dir,ffmpegPath:()=>'ffmpeg',engine:fakeEngine,fetchImpl:fakeFetch});
    const state=await service.addPreset({name:'长样本音色',sourceFile:refFile});
    await service.synthesizeVoiceover({scriptText:'测试长样本自动裁剪防崩溃。',presetId:state.presets[0].id,autoStart:false});
    assert.ok(trimCmd&&trimCmd.includes('15'),'must run ffmpeg 15s trim on >18s reference prompt');
    assert.equal(sentBufferLen,valid24k.length,'must upload trimmed 15s buffer instead of 113.8s raw file');
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('concurrent supports 4 parallel lanes and automation.chat retries transient 500/524 relay errors',async()=>{
  let active=0,peak=0;
  const out=await concurrent([0,1,2,3,4,5,6,7],async v=>{
    active++;peak=Math.max(peak,active);
    await new Promise(r=>setTimeout(r,15));
    active--;return v+1;
  },{state:{limit:4},maxWorkers:4});
  assert.equal(peak,4);
  assert.deepEqual(out,[1,2,3,4,5,6,7,8]);

  let tries=0;
  const reply=await automation.chat({baseUrl:'https://example.invalid/v1',model:'test'},[{role:'user',content:'hi'}],{
    fetchImpl:async()=>{
      tries++;
      if(tries===1)return {ok:false,status:500,headers:{get:()=>null}};
      if(tries===2)return {ok:false,status:524,headers:{get:()=>null}};
      return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})};
    },
  });
  assert.equal(reply,'ok');
  assert.equal(tries,3);

  let streamTries=0;
  const fallbackReply=await automation.chat({baseUrl:'https://example.invalid/v1',model:'test-model'},[{role:'user',content:'hi'}],{
    stream:true,
    firstByteTimeoutMs:80,
    streamIdleTimeoutMs:80,
    fetchImpl:async(_url,init)=>{
      streamTries++;
      const body=JSON.parse(init.body);
      if(body.stream){
        const stream=new ReadableStream({
          start(controller){
            const enc=new TextEncoder();
            const t=setInterval(()=>{
              try{controller.enqueue(enc.encode(': keepalive\n\n'));}catch{clearInterval(t);}
            },20);
            init.signal?.addEventListener('abort',()=>{clearInterval(t);try{controller.close();}catch{}},{once:true});
          },
        });
        return {ok:true,headers:{get:()=>'text/event-stream'},body:stream};
      }
      return {ok:true,headers:{get:()=>'application/json'},json:async()=>({choices:[{message:{content:'non-stream-ok'}}]})};
    },
  });
  assert.equal(fallbackReply,'non-stream-ok');
  assert.equal(streamTries,2,'keepalive-only SSE stream must time out and recover via non-stream retry');
});

test('stabilizeMatches prevents mid-sentence jumps, deduplicates repeats, and avoids reserved 原画 intervals',()=>{
  const {stabilizeMatches}=require('../electron/event-planner.cjs');
  const {collectReservedIntervals}=require('../electron/original-dialogue.cjs');

  const project={
    source:{duration:300,hasAudio:true},
    script:{text:'第一句开始了，还没说完就结束。\n原画：\n甲：“请您转告我父亲，我一定不给他丢脸。”\n后一句继续推进。'},
    analysis:{source:{segments:[{start:120,end:126,text:'请您转告我父亲我一定不给他丢脸'}]}},
  };
  const reserved=collectReservedIntervals(project);
  assert.equal(reserved.length,1);
  assert.ok(reserved[0].start<=120&&reserved[0].end>=126);

  const scenes=[
    {id:0,start:20,end:35},
    {id:1,start:50,end:70},
    {id:2,start:100,end:118},
    {id:3,start:120,end:128},
    {id:4,start:140,end:160},
  ];
  const rows=[
    {text:'第一句开始了，',scriptText:'第一句开始了，还没说完就结束。',voiceStart:0,voiceEnd:2,selected:0,candidates:[{start:20,end:22}]},
    // Same unfinished sentence jumped to 100s -> should continue smoothly at 22s instead!
    {text:'还没说完就结束。',scriptText:'第一句开始了，还没说完就结束。',voiceStart:2,voiceEnd:5,selected:0,candidates:[{start:100,end:103}]},
    // New sentence tried repeating 20s and also overlaps earlier; should resolve cleanly without repeating 20..25!
    {text:'重复尝试。',scriptText:'重复尝试。',voiceStart:5,voiceEnd:8,selected:0,candidates:[{start:20,end:23}]},
    // Narration colliding with reserved 原画 [120, 126] -> should avoid [120, 126]!
    {text:'后一句继续推进。',scriptText:'后一句继续推进。',voiceStart:8,voiceEnd:12,selected:0,candidates:[{start:121,end:125},{start:142,end:146}]},
  ];
  stabilizeMatches(project,rows,scenes,reserved);
  assert.equal(rows[0].candidates[rows[0].selected].start,20);
  assert.equal(rows[1].candidates[rows[1].selected].start,22);
  assert.ok(rows[2].candidates[rows[2].selected].start>=25,'should advance past [20, 25]');
  assert.equal(rows[3].candidates[rows[3].selected].start,142,'should choose candidate avoiding reserved 原画');

  const semanticRows=[
    {text:'推开门一看，',scriptText:'推开门一看，周总理倒在地板上。',voiceStart:0,voiceEnd:1.5,selected:0,review:{index:0},candidates:[{start:50,end:51.5,method:'semantic'}]},
    {text:'周总理倒在地板上。',scriptText:'推开门一看，周总理倒在地板上。',voiceStart:1.5,voiceEnd:4,selected:0,review:{index:0},candidates:[{start:55,end:57.5,method:'semantic'}]},
    {text:'紧接着警卫员冲过去。',scriptText:'紧接着警卫员冲过去。',voiceStart:4,voiceEnd:6,selected:0,review:{index:0},candidates:[{start:119,end:121,method:'semantic'}]},
  ];
  stabilizeMatches(project,semanticRows,scenes,reserved);
  assert.equal(semanticRows[1].candidates[0].start,55,'should keep vision-reviewed forward action cut in same sentence');
  assert.ok(semanticRows[2].candidates[0].end<=120,'should pull pre-dialogue shot just before reserved interval instead of jumping past it');

  // Regression: semantic shots must never slide across a scene cut into an unrelated future shot (e.g. from opera into rain).
  const operaScenes=[
    {id:10,start:195,end:209.5},
    {id:11,start:209.6,end:225},
  ];
  const operaRows=[
    {text:'这边高志航和弟兄们还在台下看戏，',scriptText:'这边高志航和弟兄们还在台下看戏，',voiceStart:0,voiceEnd:3,selected:0,review:{index:0},candidates:[{start:206,end:209,method:'semantic'}]},
  ];
  stabilizeMatches(project,operaRows,operaScenes,[{start:200,end:209.1}]);
  assert.ok(operaRows[0].candidates[0].start<209.5,'semantic shot must stay inside original opera scene instead of sliding past scene cut into next unrelated scene');

  // Same-scene conflict must advance forward after prevCand.end rather than sliding backward into an earlier hole.
  const darkRoomScenes=[{id:20,start:0,end:60}];
  const darkRoomRows=[
    {text:'第一句开始了。',scriptText:'第一句开始了。',voiceStart:0,voiceEnd:2,selected:0,review:{index:0},candidates:[{start:12,end:14,method:'semantic'}]},
    {text:'第二句推进。',scriptText:'第二句推进。',voiceStart:2,voiceEnd:4,selected:0,review:{index:0},candidates:[{start:25,end:27,method:'semantic'}]},
    {text:'第三句继续。',scriptText:'第三句继续。',voiceStart:4,voiceEnd:6,selected:0,review:{index:0},candidates:[{start:12,end:14,method:'semantic'}]},
  ];
  stabilizeMatches(project,darkRoomRows,darkRoomScenes,[]);
  assert.ok(darkRoomRows[2].candidates[0].start>=27,'same-scene follow-up should stay ahead of prevCand.end');

  // Rejected (review.index === -1) prev clip in same sentence must never overwrite verified follow-up clips.
  const mixedRows=[
    {text:'为了搅黄外交，',scriptText:'为了搅黄外交，暗杀小队来了。',voiceStart:0,voiceEnd:2,selected:0,review:{index:-1},candidates:[{start:280,end:282,method:'semantic'}]},
    {text:'暗杀小队来了。',scriptText:'为了搅黄外交，暗杀小队来了。',voiceStart:2,voiceEnd:5,selected:0,review:{index:0},candidates:[{start:58,end:61,method:'semantic'}]},
  ];
  stabilizeMatches(project,mixedRows,[{id:30,start:50,end:70},{id:31,start:275,end:290}],[]);
  assert.equal(mixedRows[1].candidates[0].start,58,'verified shot should not be pulled onto rejected prev timestamp');

  // Saturated cut semantic deduplication: must move to a free compatible-setting scene instead of overlapping.
  const packedScenes=[
    {id:40,start:916,end:919.5,setting:'会场'},
    {id:41,start:920,end:925,setting:'室外'},
    {id:42,start:947,end:955,setting:'会场'},
  ];
  const packedRows=[
    {text:'第一句。',scriptText:'A',voiceStart:0,voiceEnd:2,selected:0,review:{index:0},candidates:[{start:916,end:918,method:'semantic'}]},
    {text:'第二句，',scriptText:'B',voiceStart:2,voiceEnd:4,selected:0,review:{index:0},candidates:[{start:920,end:922,method:'semantic'}]},
    {text:'第三句。',scriptText:'C',voiceStart:4,voiceEnd:7,selected:0,review:{index:0},candidates:[{start:916,end:919,method:'semantic'}]},
  ];
  stabilizeMatches({source:{duration:1000}},packedRows,packedScenes,[]);
  assert.ok(packedRows[2].candidates[0].start>=947&&packedRows[2].candidates[0].end<=955,'should resolve saturated semantic conflict to free same-setting cut instead of duplicating 916s');

  // Mid-sentence comma micro-skips (<=2.2s) must play continuously instead of chopping every comma;
  // same-scene consecutive chronological sentences must not jump backward.
  const commaScenes=[
    {id:50,start:256,end:266,setting:'室外'},
    {id:51,start:266,end:280,setting:'室外'},
  ];
  const commaRows=[
    {text:'戏台子上摆着几个麻袋，',scriptText:'长句。',voiceStart:0,voiceEnd:2.5,selected:0,review:{index:0},candidates:[{start:257.5,end:260,method:'semantic'}]},
    {text:'里面装的全是女人，',scriptText:'长句。',voiceStart:2.5,voiceEnd:4.3,selected:0,review:{index:0},candidates:[{start:261.8,end:263.6,method:'semantic'}]},
    {text:'一毛钱一斤。',scriptText:'长句。',voiceStart:4.3,voiceEnd:5.5,selected:0,review:{index:0},candidates:[{start:263.5,end:264.7,method:'semantic'}]},
    {text:'新的一句往后走。',scriptText:'新句。',voiceStart:5.5,voiceEnd:7.5,selected:0,review:{index:0},candidates:[{start:258,end:260,method:'semantic'}]},
  ];
  stabilizeMatches({source:{duration:1000}},commaRows,commaScenes,[]);
  assert.equal(commaRows[1].candidates[0].start,260,'comma clause should play continuously from 260s instead of 1.8s jump-cut');
  assert.equal(commaRows[2].candidates[0].start,261.8,'next comma clause should continue smoothly from 261.8s');
  assert.ok(commaRows[3].candidates[0].start>=263,'consecutive chronological sentence must not jump backward inside same scene');
});

test('hasSubjectSubstituteContradiction flags assassin dialogue substitutes on diplomatic clauses without rejecting genuine plot sentences',()=>{
  const {hasSubjectSubstituteContradiction,sentenceForClause}=require('../electron/event-planner.cjs');
  const paragraph='1955年，周恩来远赴印尼参加万隆亚非会议，可这趟奔着和平去的外交之行，从一开始就不太平。为了搅黄新中国的外交破局，蒋介石那边暗中凑了一支二十八人的暗杀小队，专门冲着周恩来而来。';
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(paragraph,'1955年，'),'开场镜头展示暗杀小队聚集商讨'),true);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(paragraph,'周恩来远赴印尼参加万隆亚非会议，'),'对应台词讨论刺杀细节及周恩来'),true);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(paragraph,'可这趟奔着和平去的外交之行，'),'暗杀小队策划开幕式行动'),true);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(paragraph,'为了搅黄新中国的外交破局，'),'镜头1中杀手对话谈论暗杀与枪法'),false);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(paragraph,'专门冲着周恩来而来。'),'镜头3至4中商议武器检查与深夜运走'),false);
  // Outdoor gunfire/ambush/air-raid clauses must reject indoor office briefing substitutes without combat evidence.
  const ambush='枪声一响，身边的工作人员立马围上来死死护住，场面瞬间乱成一团。';
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(ambush,'枪声一响，'),'S124截图中工作人员围在周恩来身边汇报情况'),true);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(ambush,'身边的工作人员立马围上来死死护住，'),'S124连续镜头展现风波刚过去的室内场景'),true);
  assert.equal(hasSubjectSubstituteContradiction(sentenceForClause(ambush,'枪声一响，'),'S18截图中持枪人员开枪后警卫冲出掩护'),false);
});

test('attachOriginalAnchors supports one-sided before/after brackets when only one adjacent original quote matches',()=>{
  const {attachOriginalAnchors,groupRows}=require('../electron/event-planner.cjs');
  const scriptText=[
    '1955年外交之行。',
    '原画：',
    '现场人员：“有伏击！”',
    '枪声一响，身边的工作人员立马围上来死死护住。',
    '原画：',
    '周恩来：“这很正常，这种事情我们经历过很多次了。”',
    '说完这句话，他步子没乱，继续稳稳当当往会场走。',
    '原画：',
    '代表：“欢迎来到万隆。”',
  ].join('\n');
  const rows=[
    {text:'1955年外交之行。',scriptText:'1955年外交之行。',voiceStart:0,voiceEnd:2},
    {text:'枪声一响，',scriptText:'枪声一响，身边的工作人员立马围上来死死护住。',voiceStart:2,voiceEnd:4},
    {text:'身边的工作人员立马围上来死死护住。',scriptText:'枪声一响，身边的工作人员立马围上来死死护住。',voiceStart:4,voiceEnd:7},
    {text:'说完这句话，他步子没乱，继续稳稳当当往会场走。',scriptText:'说完这句话，他步子没乱，继续稳稳当当往会场走。',voiceStart:7,voiceEnd:10},
  ];
  const groups=groupRows(rows);
  const project={
    source:{duration:1900},
    script:{text:scriptText},
    // Only the middle quote (232.8–236.5s) and a distant closing quote (700s) match in ASR/AI.
    analysis:{source:{segments:[{start:232.8,end:236.5,text:'这很正常这种事情我们经历过很多次了'},{start:700,end:704,text:'欢迎来到万隆'}]}},
  };
  const aiHits=new Map([[4,{start:232.8,end:236.5}],[7,{start:700,end:704}]]);
  attachOriginalAnchors(project,groups,aiHits);
  assert.equal(groups[1].anchorBracket?.oneSided,'before');
  assert.ok(groups[1].anchorBracket.start>=20&&groups[1].anchorBracket.end<=232.7);
  assert.equal(groups[2].anchorBracket?.oneSided,'after');
  assert.ok(groups[2].anchorBracket.start>=236.6&&groups[2].anchorBracket.end<=420);

  // Backstory / surrender narration right after a quote must NOT be trapped inside a post-quote one-sided bracket.
  const backScript=[
    '原画：',
    '小环：“这主意是你出的？”',
    '这会儿日本已经投降，极右分子逼着平民自杀。',
  ].join('\n');
  const backRows=[
    {text:'这会儿日本已经投降，',scriptText:'这会儿日本已经投降，极右分子逼着平民自杀。',voiceStart:0,voiceEnd:2},
    {text:'极右分子逼着平民自杀。',scriptText:'这会儿日本已经投降，极右分子逼着平民自杀。',voiceStart:2,voiceEnd:4},
  ];
  const backGroups=groupRows(backRows);
  attachOriginalAnchors({source:{duration:2400},script:{text:backScript},analysis:{source:{segments:[{start:687,end:707,text:'这主意是你出的'}]}}},backGroups,new Map([[1,{start:687,end:707}]]));
  assert.equal(backGroups[0].anchorBracket,undefined,'backstory flashback must remain free to search opening war scenes');
});

test('loadWriterChapters loads matching cached chapter visual facts',async()=>{
  const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
  const {loadWriterChapters}=require('../electron/event-planner.cjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yx-writer-ch-'));
  try{
    await fs.writeFile(path.join(dir,'writer-source-index-aaa.json'),JSON.stringify({
      version:3,
      fingerprint:'fp-123',
      chapters:[
        {start:10,end:100,label:'00:10 - 01:40',summary:'机场跑道与飞行员整队'},
        {start:1040,end:1190,label:'17:20 - 19:50',summary:'戏台京剧演出及天上敌机盘旋'},
      ],
    }));
    const chapters=await loadWriterChapters(dir,'fp-123',50);
    assert.equal(chapters.length,2);
    assert.equal(chapters[1].start,1090);
    assert.equal(chapters[1].end,1240);
    assert.ok(chapters[1].summary.includes('天上敌机盘旋'));
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('planRows invalidates cached group plans when writer-source-index chapters are re-indexed',async t=>{
  const a=require('../electron/automation.cjs');
  const s=require('../electron/scene-index.cjs');
  const {planRows}=require('../electron/event-planner.cjs');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yx-plan-reindex-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'src.mp4'),voice=path.join(root,'voice.wav');
  await fs.writeFile(source,'source-video');
  await fs.writeFile(voice,'voice-audio');
  const fp=await a.fingerprint(source);
  await fs.writeFile(path.join(root,`scene-cuts-2-${fp}.json`),JSON.stringify([{id:0,start:0,end:20},{id:1,start:20,end:40}]));
  await fs.writeFile(path.join(root,'writer-source-index-v1.json'),JSON.stringify({
    version:3,fingerprint:fp,chapters:[{start:0,end:40,summary:'初版章节摘要'}],
  }));
  const project={source:{path:source,duration:40},voice:{path:voice,duration:2},script:{text:'进门。'},analysis:{source:{model:'small',segments:[]},voice:{model:'small'}}};
  const rows=[{text:'进门。',scriptText:'进门。',voiceStart:0,voiceEnd:2,candidates:[]}];
  let chatCalls=0;
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  t.mock.method(a,'chat',async(_cfg,msgs)=>{
    chatCalls++;
    const content=msgs[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按'))return '{"groups":[{"id":0,"ranges":[{"start":0,"end":40}]}]}';
    return '{"results":[{"id":0,"start":5,"confidence":"high","reason":"截图中正在进门"}]}';
  });
  const cfg={baseUrl:'https://example.invalid',model:'test'};
  const r1=await planRows(project,rows,cfg,root);
  assert.equal(r1.cachedGroups,0);
  const callsAfterRun1=chatCalls;
  const r2=await planRows(project,rows,cfg,root);
  assert.equal(r2.cachedGroups,1);
  assert.equal(chatCalls,callsAfterRun1,'identical chapter index should hit cache');
  await new Promise(r=>setTimeout(r,20));
  await fs.writeFile(path.join(root,'writer-source-index-v1.json'),JSON.stringify({
    version:3,fingerprint:fp,chapters:[{start:0,end:40,summary:'重新索引后的新章节摘要'}],
  }));
  const r3=await planRows(project,rows,cfg,root);
  assert.equal(r3.cachedGroups,0,'updated chapter index should invalidate stale event-plan cache');
  assert.ok(chatCalls>callsAfterRun1);
});

test('scriptWriter formats placeholders, cleans fences, and handles OpenAI frames flow',async()=>{
  assert.equal(isGoogleOfficial('https://generativelanguage.googleapis.com/v1beta/openai'),true);
  assert.equal(isGoogleOfficial('https://api.openlux.ai/v1'),false);
  assert.equal(stripFences('```text\n原画：\n\n甲：“你好”\n```'),'原画：\n\n甲：“你好”');

  const prompt=applyTemplatePlaceholders('风格：紧凑。\n材料：${subtitle_content}',{subtitles:'[00:10] 甲：开始行动',dramaName:'测试片',wordCount:'1800-2500'});
  assert.ok(prompt.includes('[00:10] 甲：开始行动'));
  assert.ok(prompt.includes('1800-2500 字'));
  assert.ok(prompt.includes('原画：'));
  assert.ok(!prompt.includes('${subtitle_content}'));

  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-writer-'));
  try{
    const fakePoster=path.join(dir,'frame.jpg');
    await fs.writeFile(fakePoster,Buffer.from([0xff,0xd8,0xff,0xd9]));
    // Mock engine.poster dynamically on the cached module for deterministic offline testing.
    const engine=require('../electron/engine.cjs');
    const origPoster=engine.poster;
    engine.poster=async()=>fakePoster;
    try{
      const modelsCalled=[];
      const res=await generateScript({
        source:{path:path.join(dir,'movie.mp4'),name:'movie.mp4',duration:120,size:1000,hasAudio:true},
        analysis:{segments:[{start:5,end:8,text:'走吧。'}]},
        config:{baseUrl:'https://api.openlux.ai/v1',model:'gemini-3-flash-preview',apiKey:'sk-test'},
        writerConfig:{baseUrl:'https://api.openlux.ai/v1',model:'gpt-6.2-sol',apiKey:'sk-test'},
        userPrompt:'写一段紧凑解说',
        cacheDir:dir,
        workerImpl:async({output})=>{await fs.writeFile(output,Buffer.from([0xff,0xd8,0xff,0xd9]));},
        chatImpl:async cfg=>{
          modelsCalled.push(cfg.model);
          return modelsCalled.length===1?'第1部分剧情记录':'```\n原画：\n\n角色：“走吧。”\n\n他们立刻出发。```';
        },
      });
      assert.equal(res.mode,'openai-frames');
      assert.deepEqual(modelsCalled,['gemini-3-flash-preview','gpt-6.2-sol']);
      assert.ok(res.text.startsWith('原画：'));
    }finally{
      engine.poster=origPoster;
    }
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('scriptWriter builds reusable source index and runs multi-turn chat grounded in indexed source',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-index-chat-'));
  try{
    const fakePoster=path.join(dir,'frame.jpg');
    await fs.writeFile(fakePoster,Buffer.from([0xff,0xd8,0xff,0xd9]));
    const engine=require('../electron/engine.cjs');
    const origPoster=engine.poster;
    engine.poster=async()=>fakePoster;
    try{
      let indexCalls=0;
      const source={path:path.join(dir,'ep1.mp4'),name:'ep1.mp4',duration:120,size:2048,hasAudio:true};
      const analysis={segments:[{start:12,end:15,text:'你到底想干嘛？'}]};
      const config={baseUrl:'https://api.openlux.ai/v1',model:'gemini-3-flash-preview',apiKey:'sk-test'};
      const index1=await indexSource({
        source,
        analysis,
        config,
        cacheDir:dir,
        workerImpl:async({output})=>{await fs.writeFile(output,Buffer.from([0xff,0xd8,0xff,0xd9]));},
        chatImpl:async()=>{indexCalls++;return '00:00-02:00 两人当面争执对质。';},
      });
      assert.equal(index1.chapters.length,1);
      assert.equal(indexCalls,1);

      const index2=await indexSource({
        source,
        analysis,
        config,
        cacheDir:dir,
        chatImpl:async()=>{indexCalls++;return 'should not call';},
      });
      assert.equal(index2.fromCache,true);
      assert.equal(indexCalls,1);

      const sys=buildChatSystemPrompt({source,analysis,sourceIndex:index1,userPrompt:'语气毒舌口语化',wordCount:'1300'});
      assert.ok(sys.includes('两人当面争执对质'));
      assert.ok(sys.includes('[00:12] 你到底想干嘛？'));
      assert.ok(sys.includes('语气毒舌口语化'));
      assert.ok(sys.includes('原画：'));
      const pureChatSys=buildChatSystemPrompt({source,analysis,sourceIndex:index1,latestUserMessage:'帮我检查文案错别字'});
      assert.ok(pureChatSys.includes('无任何前置限制'));
      assert.ok(pureChatSys.includes('两人当面争执对质'));
      assert.ok(pureChatSys.includes('[00:12] 你到底想干嘛？'));
      assert.ok(!pureChatSys.includes('最终输出格式硬性规范'));
      assert.ok(!pureChatSys.includes('【篇幅'));

      const promptOverridesSetting=resolveEffectiveWordCount({userPrompt:'每集控制在1300字左右',wordCount:'1800-2500',latestUserMessage:'写第1集'});
      assert.equal(promptOverridesSetting.label,'1300');
      assert.equal(promptOverridesSetting.origin,'prompt');
      const chatOverridesBoth=resolveEffectiveWordCount({userPrompt:'每集控制在1300字左右',wordCount:'1800-2500',latestUserMessage:'改写到1500字'});
      assert.equal(chatOverridesBoth.label,'1500');
      assert.equal(chatOverridesBoth.origin,'chat');
      const settingFallback=resolveEffectiveWordCount({userPrompt:'纯大白话，不要写空话',wordCount:'1800-2500',latestUserMessage:'写第1集'});
      assert.equal(settingFallback.label,'1800-2500');
      assert.equal(settingFallback.origin,'setting');
      const noConflictPrompt=applyTemplatePlaceholders('单集约1300字，只写核心冲突。',{wordCount:'1800-2500'});
      assert.ok(!noConflictPrompt.includes('1800-2500 字'));

      let seenMessages=null;
      const progressEvents=[];
      const chatRes=await chatWithIndex({
        source,
        analysis,
        sourceIndex:index1,
        config,
        userPrompt:'每集控制在1300字左右，语气毒舌口语化',
        wordCount:'1800-2500',
        messages:[{role:'user',content:'按规范写第1集，1500字'}],
        onProgress:ev=>progressEvents.push(ev),
        chatImpl:async(_cfg,msgs,opts)=>{
          seenMessages=msgs;
          opts?.onDelta?.({reasoningChars:500,totalChars:0});
          opts?.onDelta?.({reasoningChars:500,totalChars:120});
          opts?.onFinish?.({finishReason:'stop',sawDone:true});
          return '```\n原画：\n\n甲：“你到底想干嘛？”\n\n他一句话直接把对方逼到墙角。\n```';
        },
      });
      assert.equal(seenMessages[0].role,'system');
      assert.ok(seenMessages[0].content.includes('1425～1650 字'));
      assert.ok(!seenMessages[0].content.includes('1800-2500'));
      assert.equal(seenMessages[1].role,'user');
      assert.ok(chatRes.reply.startsWith('原画：'));
      assert.equal(chatRes.truncated,false);
      assert.ok(progressEvents.some(e=>e.progress>0.4));
      const cutRes=await chatWithIndex({
        source,
        analysis,
        sourceIndex:index1,
        config,
        messages:[{role:'user',content:'写下去'}],
        chatImpl:async(_cfg,_msgs,opts)=>{
          opts?.onFinish?.({finishReason:'length',sawDone:true});
          return '调整前（后句）：总理烧到三十';
        },
      });
      assert.equal(cutRes.truncated,true);
      assert.equal(cutRes.finishReason,'length');

      const p=engine.freshProject();
      p.source=source;
      p.analysis={source:null,voice:null,sourceIndex:index1};
      p.agentMessages=[{id:'m1',role:'user',content:'写第1集'},{id:'m2',role:'assistant',content:chatRes.reply}];
      const validated=engine.validateProject(p);
      assert.equal(validated.analysis.sourceIndex.chapters.length,1);
      assert.equal(validated.agentMessages.length,2);
    }finally{
      engine.poster=origPoster;
    }
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('sheet stdio daemon handles Chinese file paths without UTF-8/GBK mojibake',async()=>{
  const engine=require('../electron/engine.cjs');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-stdio-cn-'));
  const dir=path.join(root,'映序测试');
  await fs.mkdir(dir,{recursive:true});
  try{
    const frame=path.join(dir,'帧截图.jpg');
    const sheet=path.join(dir,'拼图输出.jpg');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=red:s=160x90:d=0.1','-frames:v','1',frame]);
    const res=await automation.worker({action:'sheet',frames:[{path:frame,label:'00:01'}],output:sheet});
    assert.equal(res.path,sheet);
    const stat=await fs.stat(sheet);
    assert.ok(stat.size>100);

    const video=path.join(dir,'测试视频.mp4');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=2','-c:v','libx264','-pix_fmt','yuv420p',video]);
    const sceneIndex=require('../electron/scene-index.cjs');
    const source=await engine.probe(video);
    const pyavRes=await sceneIndex.contact({source},[{time:0.2,label:'S0'},{time:1.2,label:'S1'}],dir);
    assert.match(pyavRes.image_url.url,/^data:image\/jpeg;base64,/);
  }finally{
    automation.closeSheetWorker();
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('multi-video indexSources caches per video, builds unified prompt, and maps virtual matches back to sources',async()=>{
  const engine=require('../electron/engine.cjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-multi-index-'));
  try{
    const fakePoster=path.join(dir,'frame.jpg');
    await fs.writeFile(fakePoster,Buffer.from([0xff,0xd8,0xff,0xd9]));
    const origPoster=engine.poster;
    engine.poster=async()=>fakePoster;
    try{
      const src1={path:path.join(dir,'ep20.mp4'),name:'ep20.mp4',duration:60,size:1001,hasAudio:true};
      const src2={path:path.join(dir,'ep21.mp4'),name:'ep21.mp4',duration:80,size:1002,hasAudio:true};
      const a1={path:src1.path,duration:60,fingerprint:'fp1',segments:[{start:10,end:14,text:'第一集准备行动',words:[{start:10,end:14,text:'第一集准备行动'}]}]};
      const a2={path:src2.path,duration:80,fingerprint:'fp2',segments:[{start:20,end:25,text:'第二集秘密会面',words:[{start:20,end:25,text:'第二集秘密会面'}]}]};
      const config={baseUrl:'https://api.openlux.ai/v1',model:'gemini-3-flash-preview',apiKey:'sk-test'};
      let calls=0;
      const idx1=await indexSources({
        sources:[src1],
        analysesByPath:[a1],
        config,
        cacheDir:dir,
        workerImpl:async({output})=>{await fs.writeFile(output,Buffer.from([0xff,0xd8,0xff,0xd9]));},
        chatImpl:async()=>{calls++;return '第20集准备行动。';},
      });
      assert.equal(idx1.sources.length,1);
      assert.equal(calls,1);

      const idx2=await indexSources({
        sources:[src1,src2],
        analysesByPath:[a1,a2],
        config,
        cacheDir:dir,
        workerImpl:async({output})=>{await fs.writeFile(output,Buffer.from([0xff,0xd8,0xff,0xd9]));},
        chatImpl:async(_cfg,msgs)=>{
          calls++;
          const txt=typeof msgs[0].content==='string'?msgs[0].content:msgs[0].content[0].text;
          return txt.includes('高能爆点')?'一、【人物角色与关系表】\n主角准备跨集行动。\n四、【高能爆点】\n[00:20] 秘密会面': '第21集秘密会面。';
        },
      });
      assert.equal(idx2.sources.length,2);
      assert.equal(idx2.chapters.length,2);
      assert.equal(idx2.chapters[0].sourcePath,src1.path);
      assert.equal(idx2.chapters[1].sourcePath,src2.path);
      assert.ok(idx2.overview.includes('人物角色与关系表'));
      assert.equal(calls,3,'reuses cached index for src1, indexes src2, and synthesizes multi-video overview');

      const sys=buildChatSystemPrompt({sources:[src1,src2],analysesByPath:[a1,a2],sourceIndex:idx2,backgroundNotes:'第一集牢房审讯',latestUserMessage:'总结两集'});
      assert.ok(sys.includes('共 2 个视频'));
      assert.ok(sys.includes('第一集牢房审讯'));
      assert.ok(sys.includes('高能爆点'));
      assert.ok(sys.includes('ep20'));
      assert.ok(sys.includes('ep21'));
      assert.ok(sys.includes('第一集准备行动'));
      assert.ok(sys.includes('第二集秘密会面'));

      // Multi-chapter episode (300s -> 17 samples -> 2 batches) generates overview + validates backgroundNotes.
      const epLong={path:path.join(dir,'ep-long.mp4'),name:'ep-long.mp4',duration:300,size:2048,hasAudio:true};
      const epPrompts=[];
      const longIdx=await indexSource({
        source:epLong,
        analysis:{segments:[{start:20,end:25,text:'你把实话招出来吧。'}]},
        backgroundNotes:'周恩来在监狱审讯犯人',
        config,
        cacheDir:dir,
        workerImpl:async({output})=>{await fs.writeFile(output,Buffer.from([0xff,0xd8,0xff,0xd9]));},
        chatImpl:async(_cfg,msgs)=>{
          const text=typeof msgs[0].content==='string'?msgs[0].content:msgs[0].content[0].text;
          epPrompts.push(text);
          return text.includes('人物角色与关系表')?'一、【人物角色与关系表】周恩来审讯犯人\n三、【真实场景切换清单】[00:20] 监狱牢房':'1. 场景地点：监狱牢房铁窗内（非医院）。';
        },
      });
      assert.equal(longIdx.chapters.length,2);
      assert.ok(longIdx.overview.includes('监狱牢房'));
      assert.ok(epPrompts.some(t=>t.includes('严禁写成“医院”')&&t.includes('周恩来在监狱审讯犯人')));
      const proj=engine.freshProject();
      proj.source=epLong;proj.sources=[epLong];proj.backgroundNotes='周恩来在监狱审讯犯人';
      proj.analysis={source:null,voice:null,sourceIndex:longIdx};
      const validatedProj=engine.validateProject(proj);
      assert.equal(validatedProj.backgroundNotes,'周恩来在监狱审讯犯人');
      assert.ok(validatedProj.analysis.sourceIndex.overview.includes('监狱牢房'));

      const p=engine.freshProject();
      p.sources=[src1,src2];p.source=src1;
      p.voice={path:path.join(dir,'voice.wav'),name:'voice.wav',duration:6};
      p.analysis={sources:[a1,a2],voice:{duration:6,segments:[{start:0,end:3,text:'他们准备行动',words:[{start:0,end:3,text:'他们准备行动'}]},{start:3,end:6,text:'随后秘密会面',words:[{start:3,end:6,text:'随后秘密会面'}]}]}};
      const {virtualProject,isMulti}=virtualizeProject(p);
      assert.equal(isMulti,true);
      assert.equal(virtualProject.source.duration,140);
      assert.equal(virtualProject.analysis.source.segments[1].start,80,'ep21 dialogue shifted by ep20 duration 60s');
      const matched=await automation.autoTimeline(virtualProject);
      const finalProject=demapVirtualResult(p,matched.project);
      assert.equal(finalProject.clips.length,2);
      assert.equal(finalProject.clips[0].sourcePath,src1.path);
      assert.equal(finalProject.clips[1].sourcePath,src2.path);
      assert.ok(finalProject.clips[1].start<60,'demapped to local ep21 timestamp');
    }finally{
      engine.poster=origPoster;
    }
  }finally{
    await fs.rm(dir,{recursive:true,force:true});
  }
});
