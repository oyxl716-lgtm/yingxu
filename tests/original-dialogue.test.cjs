const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const engine=require('../electron/engine.cjs'),automation=require('../electron/automation.cjs');
const {parseScript,restoreDialogue,locateQuote,restoreDialogueWithModel,resolveOriginalMap,recoverDialogueAfterTimeline}=require('../electron/original-dialogue.cjs');
const narration=require('../electron/narration.cjs');
const first='大家走进会议室开始开会。',second='散会后他们一起回家。';
const quote='这件事情一定要办得妥妥当当。';
function fixture(){
  const p=engine.freshProject();p.source={path:path.resolve('source.mp4'),duration:60,hasAudio:true};p.voice={path:path.resolve('voice.wav'),duration:4};
  p.script={path:path.resolve('script.txt'),text:`${first}\n原画：\n周总理：“${quote}”\n${second}`};
  p.analysis={source:{...p.source,segments:[{start:20,end:23,text:quote}]},voice:{...p.voice,segments:[{start:0,end:2,text:first},{start:2,end:4,text:second}]}};
  p.matches=[first,second].map((text,i)=>({id:'row'+i,text,scriptText:text,voiceStart:i*2,voiceEnd:(i+1)*2,confirmed:true,selected:0,candidates:[{start:10+i*20,end:12+i*20}]}));
  p.clips=[{id:'a',start:10,end:12,label:first,matchId:'row0'},{id:'b',start:30,end:32,label:second,matchId:'row1'}];return p;
}
test('explicit original markers are separated from narration, and quoted narration stays narration',()=>{
  assert.deepEqual(parseScript(`原画：\n甲：“${quote}”\n${first}\n他想起了“以前的承诺”。`).map(p=>p.kind),['original','narration','narration']);
  assert.deepEqual(narration.paragraphs(fixture().script.text),[first,second]);
});
test('screenshot format with corner quotes enters both original-audio matching and live word counts',async()=>{
  const q1='以你的智慧，你不应该在别人之下。',q2='所以我希望你离开你那破烂的公司。';
  const p=fixture();
  p.script.text=`${first}\n\n原画：\n苏萌：『${q1}』\n苏萌：『${q2}』\n\n${second}`;
  p.analysis.source.segments=[{start:20,end:22.5,text:q1},{start:23,end:26,text:q2}];
  assert.deepEqual(parseScript(p.script.text).filter(x=>x.kind==='original'),[{kind:'original',speaker:'苏萌',text:q1},{kind:'original',speaker:'苏萌',text:q2}]);
  const {parseScriptSummary}=await import('../src/script-format.mjs');
  const summary=parseScriptSummary(p.script.text);
  assert.equal(summary.originalQuotes,2);
  assert.equal(summary.originalChars,q1.length+q2.length);
  assert.equal(summary.narrationChars,first.length+second.length);
  assert.equal(summary.totalChars,summary.originalChars+summary.narrationChars);
  assert.deepEqual(narration.paragraphs(p.script.text),[first,second]);
  const restored=restoreDialogue(p);
  assert.equal(restored.inserted,2);
  assert.equal(restored.skipped,0);
  assert.equal(restored.project.clips.filter(c=>c.audioRole==='original').length,2);
});
test('unquoted speaker dialogue, inline markers and ASCII quotes under 【原画】 are parsed consistently',async()=>{
  const script=[
    '【原画】',
    '周总理：我今天发烧的事儿，不要跟任何人讲啊。',
    '警卫员：我已经汇报给毛主席了。',
    '这段看似斗嘴的对话，其实藏着周总理最让人心疼的一面。',
    '原画：邓颖超："你饭也不吃，回来就坐在这里发呆。"',
    '【原画：周总理：岸英牺牲了。】',
    '老友离去，晚辈牺牲。',
    '毛主席：没有原画标记时即使有冒号也属于旁白或引用'
  ].join('\n');
  const parsed=parseScript(script);
  assert.deepEqual(parsed.map(p=>({kind:p.kind,speaker:p.speaker||'',text:p.text})),[
    {kind:'original',speaker:'周总理',text:'我今天发烧的事儿，不要跟任何人讲啊。'},
    {kind:'original',speaker:'警卫员',text:'我已经汇报给毛主席了。'},
    {kind:'narration',speaker:'',text:'这段看似斗嘴的对话，其实藏着周总理最让人心疼的一面。'},
    {kind:'original',speaker:'邓颖超',text:'你饭也不吃，回来就坐在这里发呆。'},
    {kind:'original',speaker:'周总理',text:'岸英牺牲了。'},
    {kind:'narration',speaker:'',text:'老友离去，晚辈牺牲。'},
    {kind:'narration',speaker:'',text:'毛主席：没有原画标记时即使有冒号也属于旁白或引用'}
  ]);
  const {extractNarrationChunks}=require('../electron/tts-service.cjs');
  assert.deepEqual(extractNarrationChunks(script),[
    '这段看似斗嘴的对话，其实藏着周总理最让人心疼的一面。',
    '老友离去，晚辈牺牲。',
    '毛主席：没有原画标记时即使有冒号也属于旁白或引用'
  ]);
  const {parseScriptSummary}=await import('../src/script-format.mjs');
  const summary=parseScriptSummary(script);
  assert.equal(summary.originalQuotes,4);
  assert.equal(summary.narrationBlocks,3);
});
test('empty bracketed original marker with an inside colon starts original dialogue',async()=>{
  const script=`【原画：】\n周总理：${quote}\n${first}`;
  assert.deepEqual(parseScript(script),[
    {kind:'original',speaker:'周总理',text:quote},
    {kind:'narration',text:first}
  ]);
  const {parseScriptSummary}=await import('../src/script-format.mjs');
  const summary=parseScriptSummary(script);
  assert.equal(summary.originalQuotes,1);
  assert.equal(summary.narrationBlocks,1);

  const project=fixture();
  project.script.text=`【原画：】\n周总理：“${quote}”\n${first}\n${second}`;
  const restored=restoreDialogue(project);
  assert.equal(restored.inserted,1);
  assert.equal(restored.project.clips.filter(clip=>clip.audioRole==='original').length,1);
});
test('Traditional Chinese ASR transcripts match Simplified narration and 【原画】 dialogue',()=>{
  const p=engine.freshProject();
  p.source={path:path.resolve('source.mp4'),duration:900,hasAudio:true};
  p.voice={path:path.resolve('voice.wav'),duration:4};
  p.script={path:path.resolve('script.txt'),text:'【原画】\n周总理：我今天发烧的事儿，不要跟任何人讲啊。\n警卫员：我已经汇报给毛主席了。\n这段看似斗嘴的对话，其实藏着周总理最让人心疼的一面。'};
  p.analysis={
    source:{...p.source,segments:[
      {start:817.44,end:819.78,text:'我今天發燒的事'},
      {start:819.78,end:821.28,text:'不要跟任何人講'},
      {start:824.58,end:826.36,text:'我已經匯報給毛主席了'}
    ]},
    voice:{...p.voice,segments:[
      {start:0,end:2,text:'這段看似鬥嘴的對話'},
      {start:2,end:4,text:'其實藏著周總理最讓人心疼的一面'}
    ]}
  };
  p.matches=narration.alignNarration(p.analysis.voice,p.script);
  assert.ok(p.matches.some(m=>m.scriptAligned),'Traditional voice ASR should align to Simplified script');
  p.matches=p.matches.map((m,i)=>({...m,confirmed:true,selected:0,candidates:[{start:10+i*10,end:12+i*10}]}));
  p.clips=p.matches.map(m=>({id:m.id,start:m.candidates[0].start,end:m.candidates[0].end,label:m.scriptText,matchId:m.id}));
  const restored=restoreDialogue(p);
  assert.equal(restored.inserted,2);
  assert.equal(restored.skipped,0);
  assert.deepEqual(restored.project.clips.slice(0,2).map(c=>c.audioRole),['original','original']);
});
test('restoring source dialogue inserts at script boundaries, retains edits and never duplicates on repeat',async()=>{
  const p=fixture(),r=restoreDialogue(p);assert.equal(r.inserted,1);assert.equal(r.skipped,0);
  assert.deepEqual(r.project.clips.map(c=>c.audioRole||c.id),['a','original','b']);assert.equal(r.project.settings.audio,'story');
  assert.equal(p.clips.length,2);assert.equal(restoreDialogue(r.project).project.clips.length,3);
  const generated=automation.buildTimeline(p,p.matches);assert.equal(generated.clips[1].audioRole,'original');
  assert.equal(narration.auditTimeline(generated).narrationFrames,120);
  const validated=engine.validateProject(r.project);assert.equal(validated.clips[1].audioRole,'original');assert.deepEqual(validated.dialogueReport,{requested:1,inserted:1,skipped:0});
  const {audioPlan}=await import('../shared/audio-plan.mjs'),plan=audioPlan(validated);
  assert.deepEqual(plan.map(p=>p.kind),['voice','source','voice']);assert.equal(plan[2].voiceStart,2);assert.equal(plan[2].start,2+plan[1].duration);
  const {editTimeline}=await import('../src/timeline.mjs');
  const split=editTimeline(validated,{type:'split',id:validated.clips[1].id,at:21});assert.equal(split.clips.filter(c=>c.audioRole==='original').length,2);
  assert.equal(audioPlan(split).at(-1).voiceStart,2);
});
test('absent or badly rewritten source quotes never become guessed original audio',()=>{
  const p=fixture();p.analysis.source.segments=[{start:20,end:23,text:'宇宙飞船已经到达火星轨道'}];
  const r=restoreDialogue(p);assert.equal(r.inserted,0);assert.equal(r.skipped,1);assert.equal(r.project.clips,p.clips);assert.equal(r.project.dialogueReport.skipped,1);
  assert.equal(locateQuote(quote,narration.timedCharacters({duration:60,segments:[{start:0,end:1,text:'这件事情一定要'},{start:30,end:31,text:'办得妥妥当当'}]})),null);
  assert.throws(()=>restoreDialogue({...fixture(),source:{...p.source,hasAudio:false}}),/没有声音/);
});

test('locateQuote handles paraphrased clauses and ASR typos, and AI fallback recovers homophone quotes safely',async()=>{
  const chars=narration.timedCharacters({duration:120,segments:[
    {start:10,end:13,text:'现在朝鲜战场上的总指挥是彭老总'},
    {start:13,end:16,text:'我哪里有权利下命令啊'},
    {start:50,end:53,text:'父亲 密室来殿'},
  ]});
  const hit=locateQuote('现在前方由彭老总负责，我哪里能替他下命令啊。',chars);
  assert.ok(hit&&hit.start>=10&&hit.end<=16);

  const p=fixture();
  p.script={path:path.resolve('script.txt'),text:`${first}\n原画：\n甲：“父亲，前线来电。岸英出事了。”\n${second}`};
  p.analysis.source.segments=[{start:40,end:43,text:'父亲 密室来殿'},{start:50,end:53,text:'宇宙飞船起飞'}];
  const aiResult=await restoreDialogueWithModel(p,async()=>{
    return JSON.stringify({matches:[{id:0,startSec:40,endSec:43}]});
  },{baseUrl:'https://example.com/v1',model:'test-model'});
  assert.equal(aiResult.inserted,1);
  assert.equal(aiResult.skipped,0);

  const rejectedHallucination=await restoreDialogueWithModel(p,async()=>{
    return JSON.stringify({matches:[{id:0,startSec:50,endSec:53}]});
  },{baseUrl:'https://example.com/v1',model:'test-model'});
  assert.equal(rejectedHallucination.inserted,0);
  assert.equal(rejectedHallucination.skipped,1);

  const splitPause=fixture();
  splitPause.source.duration=240;
  splitPause.script={path:path.resolve('script.txt'),text:`${first}\n原画：\n吴海文：“中国空军没有俘虏。”\n${second}`};
  splitPause.analysis.source.segments=[
    {start:150.72,end:151.88,text:'中国空军'},
    {start:153.40,end:154.52,text:'我们也有服务'},
  ];
  const splitRecovered=await restoreDialogueWithModel(splitPause,async()=>{
    return JSON.stringify({matches:[{id:0,startSec:150.7,endSec:151.9}]});
  },{baseUrl:'https://example.com/v1',model:'test-model'});
  assert.equal(splitRecovered.inserted,1);
  const origClip=splitRecovered.project.clips.find(c=>c.audioRole==='original');
  assert.ok(origClip&&origClip.start<=150.72&&origClip.end>=154.52,'must extend across pause + misrecognized second half');

  const pauseChars=narration.timedCharacters({duration:400,segments:[
    {start:345.94,end:348.96,text:'我来看你了'},
    {start:353.34,end:355.02,text:'我想对你说'},
    {start:357.70,end:359.52,text:'在我心里'},
    {start:359.52,end:359.98,text:'我一向在你身边'},
    {start:361.32,end:363.56,text:'永远要给地方属于你'},
  ]});
  const pauseHit=locateQuote('我来看你了。我想对你说，在我心里，永远有个地方属于你。',pauseChars);
  assert.ok(pauseHit&&pauseHit.start<=346&&pauseHit.end>=363.5,'must allow >2.5s emotional pause inside multi-clause quote');
});

async function tonePower(file,at,duration=.3){
  const pcm=await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-ss',String(at),'-i',file,'-t',String(duration),'-vn','-ar','8000','-ac','1','-f','f32le','pipe:1']);
  const power=f=>{let re=0,im=0;for(let i=0;i<pcm.length/4;i++){const a=2*Math.PI*f*i/8000,v=pcm.readFloatLE(i*4);re+=v*Math.cos(a);im+=v*Math.sin(a);}return re*re+im*im;};
  return {source:power(440),voiceA:power(660),voiceB:power(880)};
}
test('real MP4 and Jianying sound alternate without overlap or skipping the narration after a dialogue',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-dialogue-'));
  try{
    const source=path.join(root,'原片.mp4'),voice=path.join(root,'解说.wav'),output=path.join(root,'交替.mp4'),ffmpeg=engine.findTool('ffmpeg');
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=4','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',source]);
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=660:duration=1','-f','lavfi','-i','sine=frequency=880:duration=1','-filter_complex','[0:a][1:a]concat=n=2:v=0:a=1[a]','-map','[a]',voice]);
    const p=engine.freshProject();p.source=await engine.probe(source);p.voice=await engine.probe(voice);p.settings.audio='story';
    p.clips=[{id:'a',start:0,end:1,label:'解说1'},{id:'b',start:2,end:3,label:'原画',audioRole:'original'},{id:'c',start:1,end:2,label:'解说2'}];
    await engine.exportVideo(p,output);assert.ok(Math.abs((await engine.probe(output)).duration-3)<.1);
    let power=await tonePower(output,.2);assert.ok(power.voiceA>power.source*100&&power.voiceA>power.voiceB*100);
    power=await tonePower(output,1.2);assert.ok(power.source>power.voiceA*100&&power.source>power.voiceB*100);
    power=await tonePower(output,2.2);assert.ok(power.voiceB>power.source*100&&power.voiceB>power.voiceA*100);
    const draft=await automation.worker({action:'draft',project:p,folder:root,ffmpeg});
    const data=JSON.parse(await fs.readFile(path.join(draft.path,'draft_content.json'),'utf8'));
    const meta=JSON.parse(await fs.readFile(path.join(draft.path,'draft_meta_info.json'),'utf8'));
    const lib=meta.draft_materials.find(g=>g.type===0).value;
    assert.ok(lib.some(m=>m.metetype==='video'&&m.id===data.materials.videos[0].id&&m.file_Path.endsWith('原片.mp4')));
    assert.ok(lib.some(m=>m.metetype==='music'&&m.file_Path.endsWith('解说.wav')));
    const sourceTrack=data.tracks.find(t=>t.name==='原片对白').segments,narrator=data.tracks.find(t=>t.name==='独立声音').segments;
    assert.equal(sourceTrack.length,1);assert.equal(sourceTrack[0].target_timerange.start,1000000);assert.equal(sourceTrack[0].target_timerange.duration,1000000);
    assert.deepEqual(narrator.map(s=>s.target_timerange.start),[0,2000000]);assert.deepEqual(narrator.map(s=>s.source_timerange.start),[0,1000000]);
    assert.ok(data.tracks.find(t=>t.name==='原片画面').segments.every(s=>s.volume===0));
    const originalFile=data.materials.audios.find(a=>a.id===sourceTrack[0].material_id).path;
    power=await tonePower(originalFile,.2);assert.ok(power.source>power.voiceA*100);
    p.settings.audio='voice';await engine.exportVideo(p,path.join(root,'仅解说.mp4'));
    const silence=await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-ss','1.2','-i',path.join(root,'仅解说.mp4'),'-t','0.2','-vn','-ar','8000','-ac','1','-f','f32le','pipe:1']);
    for(let i=0;i<silence.length;i+=4)assert.ok(Math.abs(silence.readFloatLE(i))<.001);
    const fractional={...p,settings:{...p.settings,audio:'story'},clips:[{id:'f1',start:1,end:1+20/30,label:'非整毫秒原画',audioRole:'original'}]};
    const fracDraft=await automation.worker({action:'draft',project:fractional,folder:root,ffmpeg});
    const fracData=JSON.parse(await fs.readFile(path.join(fracDraft.path,'draft_content.json'),'utf8'));
    assert.equal(fracData.tracks.find(t=>t.name==='原片对白').segments[0].target_timerange.duration,666667);
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('locateQuote handles anchored 3-char quotes safely and guards malformed char arrays',()=>{
  const chars=narration.timedCharacters({duration:1200,segments:[
    {start:100,end:102,text:'我凭什么相信你'},
    {start:1069.42,end:1070.80,text:'我凭什么教官'}
  ]});
  assert.equal(locateQuote('凭什么？',chars,0),null,'unanchored 3-char quotes should stay guarded');
  const nearHit=locateQuote('凭什么？',chars,1066);
  assert.ok(nearHit&&nearHit.start>=1069&&nearHit.end<=1071);
  assert.doesNotThrow(()=>locateQuote('中国空军没有俘虏',[{start:0,end:2,text:'中国空军没有俘虏'}]));
});

test('restoreDialogue trims/advances consecutive overlapping quotes so rapid dialogue never replays the same line',()=>{
  const script=[
    '原画：',
    '张石匠：“回来，别拦着她！”',
    '小环：“我走就走！”',
    '张石匠：“叫她走！”',
    '小环：“有什么了不起的，我就看看你们将来生什么样的狼崽子！”',
    '说完她跨出了院门。',
  ].join('\n');
  const segments=[
    {start:929.26,end:930.82,text:'我撞死到这儿'},
    {start:930.82,end:932.60,text:'回来别拉着她'},
    {start:932.60,end:933.66,text:'我走就走'},
    {start:933.66,end:934.32,text:'让她走'},
    {start:934.32,end:938.72,text:'有什么了不起的我就看看你们将来生什么样的狼崽子'},
  ];
  const project={
    source:{duration:2400,hasAudio:true},
    settings:{audio:'story'},
    script:{text:script},
    analysis:{source:{segments}},
    matches:[{id:'m1',text:'说完她跨出了院门。',scriptText:'说完她跨出了院门。',voiceStart:0,voiceEnd:2,selected:0,candidates:[{start:939,end:941}]}],
    clips:[{id:'c1',matchId:'m1',start:939,end:941,label:'说完她跨出了院门。'}],
  };
  const aiHits=new Map([
    [0,{start:929.26,end:933.66}],
    [1,{start:932.60,end:933.66}],
    [2,{start:932.60,end:935.70}],
    [3,{start:934.32,end:938.72}],
  ]);
  const res=restoreDialogue(project,aiHits);
  const orig=res.project.clips.filter(c=>c.audioRole==='original');
  assert.ok(orig.length>=3);
  for(let i=1;i<orig.length;i++){
    assert.ok(orig[i].start>=orig[i-1].end-0.05,`original clip ${i} (${orig[i].start}) must not overlap prev (${orig[i-1].end})`);
  }
});

test('opening hook repeat does not suppress body dialogue and backward homophone prefix extension keeps full quote',()=>{
  const script=[
    '原画：',
    '小环：“我喝耗子药我不活了我！”',
    '前面经过一整段铺垫。',
    '原画：',
    '小环：“我喝耗子药我不活了我！”',
    '二孩：“那生一堆儿子，个个都是浅皮麻子呀。”',
    '说完屋里陷入沉默。',
  ].join('\n');
  const segments=[
    {start:735.50,end:739.86,text:'我喝耗子药我不活了我'},
    {start:3419.58,end:3421.26,text:'那生意对儿子'},
    {start:3421.26,end:3424.12,text:'个儿个儿都是浅瓶麻子呀'},
  ];
  const project={
    source:{path:path.resolve('source.mp4'),duration:3600,hasAudio:true},
    settings:{audio:'story'},
    script:{text:script},
    analysis:{source:{segments}},
    matches:[
      {id:'m0',text:'前面经过一整段铺垫。',scriptText:'前面经过一整段铺垫。',voiceStart:0,voiceEnd:2,selected:0,candidates:[{start:220,end:222}]},
      {id:'m1',text:'说完屋里陷入沉默。',scriptText:'说完屋里陷入沉默。',voiceStart:2,voiceEnd:4,selected:0,candidates:[{start:3425,end:3427}]},
    ],
    clips:[
      {id:'c0',matchId:'m0',start:220,end:222,label:'前面经过一整段铺垫。'},
      {id:'c1',matchId:'m1',start:3425,end:3427,label:'说完屋里陷入沉默。'},
    ],
  };
  const res=restoreDialogue(project);
  const orig=res.project.clips.filter(c=>c.audioRole==='original');
  assert.equal(orig.length,3,'opening hook and body quote must both exist plus dialect quote');
  assert.ok(orig[2].start<=3419.65&&orig[2].end>=3424.1,'dialect homophone quote must include leading prefix segment');
});

test('timeline windowHint blocks far-away mis-match and AV clip recovery catches ASR-missed crying dialogue',async()=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-dlg-av-'));
  try{
    const fakeSource=path.join(tmp,'ep.mp4');
    await fs.writeFile(fakeSource,Buffer.alloc(81920,1));
    const script=[
      '老两口追到冰河边。',
      '原画：',
      '二孩：“别打了，你别打了，你快住手！”',
      '二孩吓得摔倒在雪地里。',
      '原画：',
      '婆婆：“你这是干什么呀，你这孩子！”',
      '旁边的张石匠气得抬脚踹了两下。',
    ].join('\n');
    const segments=[
      {start:401.0,end:403.0,text:'娘'},
      {start:415.5,end:417.6,text:'你这是干什么呀 你这孩子'},
      {start:2566.0,end:2567.2,text:'别打了 兔崽子'},
    ];
    const project={
      source:{path:fakeSource,size:81920,duration:3000,hasAudio:true},
      settings:{audio:'story'},
      script:{text:script},
      analysis:{source:{segments}},
      matches:[
        {id:'m0',text:'老两口追到冰河边。',scriptText:'老两口追到冰河边。',voiceStart:0,voiceEnd:1.5,selected:0,candidates:[{start:395,end:396.5}]},
        {id:'m1',text:'二孩吓得摔倒在雪地里。',scriptText:'二孩吓得摔倒在雪地里。',voiceStart:1.5,voiceEnd:3,selected:0,candidates:[{start:406,end:408}]},
        {id:'m2',text:'旁边的张石匠气得抬脚踹了两下。',scriptText:'旁边的张石匠气得抬脚踹了两下。',voiceStart:3,voiceEnd:5,selected:0,candidates:[{start:418,end:420}]},
      ],
      clips:[
        {id:'c0',matchId:'m0',start:395,end:396.5,label:'老两口追到冰河边。'},
        {id:'c1',matchId:'m1',start:406,end:408,label:'二孩吓得摔倒在雪地里。'},
        {id:'c2',matchId:'m2',start:418,end:420,label:'旁边的张石匠气得抬脚踹了两下。'},
      ],
    };

    const mapOutOfWindow=await resolveOriginalMap(project,async()=>{
      return JSON.stringify({matches:[{id:0,startSec:2566.0,endSec:2567.2}]});
    },{baseUrl:'https://example.com/v1',model:'test-model'});
    assert.equal(mapOutOfWindow.has(2),false,'pre-anchor quote must not jump past next anchor into 2566s');

    let sawVideoInput=false;
    const recovered=await recoverDialogueAfterTimeline(
      project,
      null,
      async(_cfg,msgs)=>{
        const content=msgs[0]?.content;
        if(Array.isArray(content)&&content.some(c=>c.type==='image_url')){
          sawVideoInput=true;
          return JSON.stringify({matches:[{id:0,startSec:409.2,endSec:413.8}]});
        }
        return JSON.stringify({matches:[{id:0,startSec:null,endSec:null}]});
      },
      {baseUrl:'https://example.com/v1',model:'test-model'},
      {
        cacheDir:tmp,
        ffmpeg:'ffmpeg',
        probeImpl:async()=>true,
        runImpl:async(_bin,args)=>{
          const outPath=args.at(-1);
          await fs.writeFile(outPath,Buffer.from('fake-mp4-bytes'));
        }
      }
    );
    assert.equal(sawVideoInput,true,'must invoke AV recovery when local/ASR lookup leaves quote unmatched');
    assert.equal(recovered.inserted,2);
    assert.equal(recovered.skipped,0);
    const avClip=recovered.project.clips.find(c=>c.audioRole==='original'&&c.label.includes('别打了'));
    assert.ok(avClip&&avClip.start>=409.0&&avClip.end<=414.2,'recovered AV clip must preserve timestamp window');
  }finally{
    await fs.rm(tmp,{recursive:true,force:true});
  }
});
