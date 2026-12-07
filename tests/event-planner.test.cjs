const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {concurrent}=require('../electron/concurrent.cjs');
const {groupRows,planRows,enforceContinuity,stabilizeMatches,rangesFrom,chooseScenes,locateGroups,verifyGroup}=require('../electron/event-planner.cjs');
const a=require('../electron/automation.cjs'),s=require('../electron/scene-index.cjs');

test('two lanes finish out of order but preserve order, and limit one stops new overlapping work',async()=>{
  let active=0,peak=0;const state={limit:2},starts=[];
  const output=await concurrent([0,1,2,3,4],async value=>{
    active++;peak=Math.max(peak,active);starts.push([value,active]);
    if(value===0){await delay(1);state.limit=1;await delay(40);}else await delay(20);
    active--;return value*2;
  },{state});
  assert.equal(peak,2);assert.deepEqual(output,[0,2,4,6,8]);
  assert.ok(starts.filter(([i])=>i>1).every(([,count])=>count===1));
});

test('an API failure cancels the other lane, waits for it, and launches no later jobs',async()=>{
  const started=[];let drained=false;
  await assert.rejects(concurrent([0,1,2,3],async(value,_i,signal)=>{
    started.push(value);
    if(value===0){await delay(5);throw new Error('401');}
    try{await delay(1000,undefined,{signal});}finally{drained=true;}
  }),/401/);
  assert.deepEqual(started,[0,1]);assert.equal(drained,true);
});

test('429 notifies the queue to slow down and retries the same request',async()=>{
  const state={limit:2};let requests=0;
  const result=await a.chat({baseUrl:'https://example.invalid/v1',model:'test'},[],{
    onRateLimit:()=>{state.limit=1;},fetchImpl:async()=>{
      requests++;return requests===1?{ok:false,status:429,headers:{get:()=>'.001'}}:{ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})};
    }});
  assert.equal(result,'ok');assert.equal(state.limit,1);assert.equal(requests,2);
});

test('parallel arrangement still builds the original clause order and exact voice frames',async()=>{
  const e=require('../electron/engine.cjs'),p=e.freshProject();
  p.source={path:path.resolve('source.mp4'),duration:100};p.voice={path:path.resolve('voice.wav'),duration:8.1};
  p.analysis={source:{path:p.source.path,segments:[{start:10,end:20,text:'到齐进屋'}]},voice:{path:p.voice.path,duration:8.1,segments:[
    {start:0,end:2.2,text:'大家到齐'},{start:2.3,end:5.7,text:'进屋开会'},{start:6,end:8.1,text:'会议结束'}]}};
  const result=await a.autoTimeline(p,{arrange:async rows=>{
    await concurrent(rows,async(row,i)=>{await delay((rows.length-i)*3);row.candidates=[{start:10+i*10,end:10+i*10+row.voiceEnd-row.voiceStart}];row.review={index:0,reason:'可见动作'};});
    return {modelReviewed:rows.length,groups:1};
  }});
  assert.deepEqual(result.project.clips.map(clip=>clip.start),[10,20,30]);
  assert.equal(result.alignment.frames,243);assert.equal(result.workflow.groups,1);
  assert.deepEqual(p.clips,[]);
});

test('grouping keeps paragraph context and limits work without changing narration boundaries',()=>{
  const rows=Array.from({length:9},(_,i)=>({scriptText:i<7?'宴请':'换衣',text:'句'+i,voiceStart:i*2,voiceEnd:i*2+2}));
  assert.deepEqual(groupRows(rows).map(group=>group.rows.length),[6,1,2]);
  assert.equal(groupRows(rows).at(-1).rows[0].voiceStart,14);
  const opening=['就是这么一句感慨，','耿飙二话不说，','脱下了军装。','1949年开国大典刚落幕，','西花厅里的事一件接一件：'];
  assert.deepEqual(groupRows(opening.map((text,i)=>({text,scriptText:'同一大段文案',voiceStart:i*2,voiceEnd:i*2+2}))).map(group=>group.rows.length),[3,2]);
});

test('joint planning rejects a backward event jump even if the model accepted all three pictures',()=>{
  const group={rows:[{text:'将军们来到西花厅。'},{text:'周总理笑着让他刮胡子，'},{text:'干净地接受任务。'}]};
  const results=[1436,1416,1420].map(start=>({start,accepted:true,reason:'模型接受'}));
  assert.deepEqual(enforceContinuity(group,results).map(item=>item.accepted),[false,true,true]);
  const flashback={rows:[{text:'他回想起此前的谈话。'},{text:'回到几天前。'},{text:'早在那时。'}]};
  assert.ok(enforceContinuity(flashback,results).every(item=>item.accepted));
});

test('real long event windows remain searchable while invalid source times and duplicate IDs are rejected',()=>{
  const groups=[{id:0},{id:64}],duration=2676.220998;
  const value={groups:[{id:0,ranges:[{start:2295.3,end:2332},{start:2553.8,end:2665.5}]},{id:64,ranges:[{start:2551.3,end:2665.5}]}]};
  assert.deepEqual(rangesFrom(value,groups,duration),value.groups.map(g=>g.ranges));
  for(const range of [{start:10,end:3000},{start:-1,end:10},{start:20,end:10},{start:NaN,end:20}])
    assert.equal(rangesFrom({groups:[{id:0,ranges:[range]}]},[{id:0}],duration),undefined);
  assert.equal(rangesFrom({groups:[value.groups[0],value.groups[0]]},groups,duration),undefined);
  const scenes=Array.from({length:600},(_,id)=>({id,start:id*4,end:id*4+4}));
  const selected=chooseScenes({source:{duration},analysis:{source:{segments:[]}}},{rows:[{text:'脱下军装'}]},[{start:0,end:2000}],scenes);
  assert.equal(selected.length,8);assert.ok(selected.at(-1).start>1800);
});

test('unreadable location batches split in the same lane, but service failures are not reformatted',async t=>{
  const groups=Array.from({length:4},(_,id)=>({id:id+10,context:'测试',rows:[{text:'测试'}]}));
  const project={source:{duration:100},analysis:{source:{segments:[]}}};let calls=0,active=0,peak=0;
  const mock=t.mock.method(a,'chat',async(_config,messages)=>{
    calls++;active++;peak=Math.max(peak,active);await delay(2);active--;
    const batch=JSON.parse(messages[0].content.split('待定位剧情段落：')[1]);
    return batch.length>2?'这批未完成':JSON.stringify({groups:batch.map(g=>({id:g.id,ranges:[{start:10,end:50}]}))});
  });
  assert.equal((await locateGroups(project,groups,{}, {scenes:[]},{})).length,4);
  assert.equal(calls,4);assert.equal(peak,1);
  mock.mock.mockImplementation(async()=>{calls++;throw new Error('401');});
  await assert.rejects(locateGroups(project,groups,{}, {scenes:[]},{}),/401/);assert.equal(calls,5);
});

test('location checkpoints survive a later visual API failure and are reused without another location request',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-location-checkpoint-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');await fs.writeFile(source,'s');await fs.writeFile(voice,'v');
  await fs.writeFile(path.join(root,`scene-cuts-2-${await a.fingerprint(source)}.json`),JSON.stringify([{id:0,start:0,end:30}]));
  const project={source:{path:source,duration:30},voice:{path:voice,duration:2},script:{text:'A'},analysis:{source:{model:'small',segments:[]},voice:{model:'small'}}};
  const rows=[{text:'进门。',scriptText:'A',voiceStart:0,voiceEnd:2,candidates:[]}];
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  let locations=0,fail=true;
  t.mock.method(a,'chat',async(_config,messages)=>{
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(typeof content==='string'){locations++;return '{"groups":[{"id":0,"ranges":[{"start":0,"end":30}]}]}';}
    if(fail)throw new Error('模拟视觉接口中断');
    if(text.startsWith('你在剪一条影视解说。'))return '{"results":[{"id":0,"start":10,"confidence":"high","reason":"截图中可见进门"}]}';
    throw new Error('unexpected review request');
  });
  const config={baseUrl:'https://example.invalid',model:'test'};
  await assert.rejects(planRows(project,rows,config,root),/模拟视觉接口中断/);
  assert.equal(locations,1);assert.equal(rows[0].review,undefined);
  fail=false;await planRows(project,rows,config,root);assert.equal(locations,1);assert.equal(rows[0].review.index,0);
});

test('joint review keeps valid decisions and retries only missing or duplicate shot IDs',async t=>{
  const project={source:{duration:100}},group={context:'同一场戏',rows:Array.from({length:4},(_,i)=>({text:`解说${i}`,voiceEnd:(i+1)*2}))};
  t.mock.method(s,'contact',async(_project,frames)=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'},labels:frames.map(frame=>frame.label)}));
  const checked=[];
  t.mock.method(a,'chat',async(_config,messages)=>{
    const text=messages[0].content[0].text;
    const rows=JSON.parse(text.split('待核验：')[1]);checked.push(rows.map(row=>row.id));
    if(checked.length===1)return JSON.stringify({results:[
      {id:1,accepted:false,reason:'动作没有出现'},
      {id:2,accepted:true,reason:'正在脱下外套'},
      {id:3,accepted:true,reason:'有画面证据'},
      {id:3,accepted:true,reason:'重复编号'},
      {id:99,accepted:true,reason:'不属于本组'}
    ]});
    return JSON.stringify({results:rows.map(row=>({id:row.id,accepted:true,reason:'补核后可见'}))});
  });
  const results=await verifyGroup(project,group,[10,20,30,40],{},'cache',{});
  assert.deepEqual(checked,[[0,1,2,3],[0,3]]);
  assert.deepEqual(results.map(item=>item.accepted),[true,false,true,true]);
  assert.equal(results[1].reason,'动作没有出现');
});

test('malformed visual review becomes an unverified transition without aborting its group',async t=>{
  const project={source:{duration:100}},group={context:'一场戏',rows:[{text:'他说话',voiceEnd:5},{text:'他起身',voiceEnd:10}]};
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  let calls=0;
  t.mock.method(a,'chat',async()=>{calls++;return '{"results":[';});
  const results=await verifyGroup(project,group,[10,20],{},'cache',{});
  assert.equal(calls,4);
  assert.deepEqual(results.map(item=>item.accepted),[false,false]);
  assert.ok(results.every(item=>item.reason.includes('无法核验')));
});

test('a group with repeated malformed targeted-review replies completes as a cached transition',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-bad-review-cache-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');await fs.writeFile(source,'source');await fs.writeFile(voice,'voice');
  await fs.writeFile(path.join(root,`scene-cuts-2-${await a.fingerprint(source)}.json`),JSON.stringify([{id:0,start:0,end:30}]));
  const project={source:{path:source,duration:30},voice:{path:voice,duration:2},script:{text:'同一段'},analysis:{source:{model:'small',segments:[]},voice:{model:'small'}}};
  const rows=[{text:'进门。',scriptText:'同一段',voiceStart:0,voiceEnd:2,candidates:[]}];
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  let verifyCalls=0;
  t.mock.method(a,'chat',async(_config,messages)=>{
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按'))return '{"groups":[{"id":0,"ranges":[{"start":0,"end":30}]}]}';
    if(text.startsWith('你在剪一条影视解说。'))return '{"results":[{"id":0,"start":10,"confidence":"low","reason":"动作细节看不清"}]}';
    verifyCalls++;return '{"results":[';
  });
  const config={baseUrl:'https://example.invalid',model:'test'};
  const result=await planRows(project,rows,config,root);
  assert.equal(result.groups,1);assert.equal(verifyCalls,8);
  assert.equal(rows[0].review.index,-1);assert.equal(rows[0].candidates[0].start,10);
  const cached=await planRows(project,rows,config,root);
  assert.equal(cached.cachedGroups,1);assert.equal(verifyCalls,8);
});

test('targeted planning uses two lanes, no full visual indexing, and resumes completed groups without API calls',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-parallel-plan-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');await fs.writeFile(source,'source');await fs.writeFile(voice,'voice');
  const fp=await a.fingerprint(source);
  await fs.writeFile(path.join(root,`scene-cuts-2-${fp}.json`),JSON.stringify(Array.from({length:10},(_,id)=>({id,start:id*10,end:id*10+10}))));
  const project={source:{path:source,duration:100},voice:{path:voice,duration:8},script:{text:'A\nB'},analysis:{source:{model:'small',segments:[{start:20,end:30,text:'握手换衣服'}]},voice:{model:'small'}}};
  const rows=Array.from({length:4},(_,i)=>({text:'句子'+i,scriptText:i<2?'A':'B',voiceStart:i*2,voiceEnd:i*2+2,candidates:[{start:20,end:22}]}));
  const frameBatches=[];
  t.mock.method(s,'contact',async(_project,frames)=>{frameBatches.push(frames);return {type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}};});
  t.mock.method(a,'worker',async()=>{throw new Error('should not rebuild the full source index');});
  let active=0,peak=0,calls=0,rejectOnce=true;
  t.mock.method(a,'chat',async(config,messages)=>{
    active++;peak=Math.max(peak,active);calls++;await delay(8);active--;
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按'))return JSON.stringify({groups:JSON.parse(text.split('待定位剧情段落：')[1]).map(group=>({id:group.id,ranges:[{start:10,end:50}]}))});
    if(text.startsWith('你在剪一条影视解说。')){
      const rows=JSON.parse(text.split('解说：')[1].split('\n镜头：')[0]);
      const isRejected=config.model==='recovery-test'&&text.includes('段落：A')&&rejectOnce;
      if(isRejected)rejectOnce=false;
      return JSON.stringify({results:rows.map(row=>({id:row.id,start:(text.includes('段落：A')?20:30)+row.id*2,confidence:isRejected&&row.id===0?'low':'high',reason:'在所选原片画面中找到对应动作'}))});
    }
    const ids=JSON.parse(text.split('待核验：')[1]).map(row=>row.id);
    return JSON.stringify({results:ids.map(id=>({id,accepted:!(config.model==='recovery-test'&&text.includes('段落：A')&&id===0),reason:'画面中可见对应动作'}))});
  });
  const config={baseUrl:'https://example.invalid',model:'test'};
  const result=await planRows(project,rows,config,root);
  assert.equal(result.groups,2);assert.equal(result.fullIndexRequired,false);assert.equal(peak,2);assert.equal(calls,3);
  assert.deepEqual(frameBatches.map(frames=>frames.length).sort(),[12,12]);
  assert.deepEqual(rows.map(row=>row.candidates[0].start),[20,22,30,32]);
  assert.ok(rows.every(row=>row.review.index===0));
  const cached=await planRows(project,rows,config,root);
  assert.equal(cached.cachedGroups,2);assert.equal(calls,3);
  const recovered=await planRows(project,rows,{...config,model:'recovery-test'},root);
  assert.equal(recovered.recovered,1);assert.ok(rows.every(row=>row.review.index===0));
  assert.equal(calls,9,'only the uncertain clause receives targeted review and a second scene search');
});

test('single-group location JSON failure falls back to dialogue/scene candidates instead of aborting planRows',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-location-fallback-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');await fs.writeFile(source,'s');await fs.writeFile(voice,'v');
  await fs.writeFile(path.join(root,`scene-cuts-2-${await a.fingerprint(source)}.json`),JSON.stringify([{id:0,start:0,end:15},{id:1,start:15,end:30}]));
  const project={source:{path:source,duration:30},voice:{path:voice,duration:4},script:{text:'A\nB'},analysis:{source:{model:'small',segments:[{start:5,end:8,text:'走进门'}]},voice:{model:'small'}}};
  const rows=[
    {text:'走进门',scriptText:'A',voiceStart:0,voiceEnd:2,candidates:[{start:5,end:7,score:0.9,method:'dialogue'}]},
    {text:'坐下来',scriptText:'B',voiceStart:2,voiceEnd:4,candidates:[{start:18,end:20,score:0.8,method:'dialogue'}]},
  ];
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  t.mock.method(a,'chat',async(_config,messages)=>{
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按')){
      const batch=JSON.parse(text.split('待定位剧情段落：')[1]);
      if(batch.some(g=>g.id===1))return '{"groups":[{"id":1';
      return JSON.stringify({groups:batch.map(g=>({id:g.id,ranges:[{start:0,end:15}]}))});
    }
    if(text.startsWith('你在剪一条影视解说。')){
      const batchRows=JSON.parse(text.split('解说：')[1].split('\n镜头：')[0]);
      return JSON.stringify({results:batchRows.map(r=>({id:r.id,start:text.includes('段落：A')?5:18,confidence:'high',reason:'画面匹配'}))});
    }
    return '{"results":[]}';
  });
  const result=await planRows(project,rows,{baseUrl:'https://example.invalid',model:'test'},root);
  assert.equal(result.groups,2);
  assert.equal(rows[0].candidates[0].start,5);
  assert.equal(rows[1].candidates[0].start,18);
});

test('silent gaps are indexed for action/b-roll lookup and long scenes sample denser frames',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-dense-silent-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');
  await fs.writeFile(source,'source');await fs.writeFile(voice,'voice');
  await fs.writeFile(path.join(root,`scene-cuts-2-${await a.fingerprint(source)}.json`),JSON.stringify([{id:0,start:0,end:22},{id:1,start:80,end:100}]));
  const project={source:{path:source,duration:100},voice:{path:voice,duration:2},script:{text:'战斗炮火'},analysis:{source:{model:'small',segments:[{start:5,end:8,text:'开会'}]},voice:{model:'small'}}};
  const rows=[{text:'加贺号防空火力网。',scriptText:'战斗炮火',voiceStart:0,voiceEnd:2,candidates:[]}];
  let locationPrompt='',sampledCount=0;
  t.mock.method(s,'contact',async(_project,frames)=>{sampledCount=frames.length;return {type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}};});
  t.mock.method(a,'chat',async(_config,messages)=>{
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按')){locationPrompt=text;return '{"groups":[{"id":0,"ranges":[{"start":80,"end":100}]}]}';}
    return '{"results":[{"id":0,"start":85,"confidence":"high","reason":"画面中出现防空火力"}]}';
  });
  await planRows(project,rows,{baseUrl:'https://example.invalid',model:'test'},root);
  assert.match(locationPrompt,/无对白动作\/空镜区间/);
  assert.equal(sampledCount,5,'long >16s scenes should receive 5 frame samples');
});

test('original dialogue anchor brackets keep silent action scenes in-sequence instead of jumping to later dialogue mentions',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-anchor-bracket-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),voice=path.join(root,'voice.wav');
  await fs.writeFile(source,'source');await fs.writeFile(voice,'voice');
  await fs.writeFile(path.join(root,`scene-cuts-2-${await a.fingerprint(source)}.json`),JSON.stringify([
    {id:0,start:150,end:155},{id:1,start:155,end:185},{id:2,start:185,end:200},{id:3,start:720,end:740}
  ]));
  const scriptText='原画：\n吴海文：“中国空军没有俘虏。”\n随着一声枪响，吴海文结束了自己的生命。\n原画：\n日军军官：“这才是真正的勇士。”';
  const project={
    source:{path:source,duration:800,hasAudio:true},
    voice:{path:voice,duration:2},
    script:{text:scriptText},
    analysis:{
      source:{model:'small',segments:[{start:150.7,end:154.5,text:'中国空军我们也有服务'},{start:724,end:730,text:'吴海文牺牲了不过是自杀'}]},
      voice:{model:'small'}
    }
  };
  const rows=[{text:'随着一声枪响，吴海文结束了自己的生命。',scriptText:'随着一声枪响，吴海文结束了自己的生命。',voiceStart:0,voiceEnd:2,candidates:[]}];
  const aiDialogueHits=new Map([[0,{start:150.6,end:154.7}],[2,{start:185.4,end:198.1}]]);
  let inspectedTimes=[];
  t.mock.method(s,'contact',async(_project,frames)=>{inspectedTimes=frames.map(f=>f.time);return {type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}};});
  t.mock.method(a,'chat',async(_config,messages)=>{
    const content=messages[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按'))return '{"groups":[{"id":0,"ranges":[{"start":720,"end":740}]}]}';
    return '{"results":[{"id":0,"start":166,"confidence":"high","reason":"截图中正在开枪倒地"}]}';
  });
  await planRows(project,rows,{baseUrl:'https://example.invalid',model:'test'},root,{aiDialogueHits});
  assert.ok(inspectedTimes.some(t=>t>=155&&t<=185),'anchor bracket must bring the 155-185 action scene into visual review');
  assert.ok(inspectedTimes.every(t=>t<700),'must not feed unrelated 720s dialogue talk when anchor bracket exists');
  assert.equal(rows[0].candidates[0].start,166);
});

test('character alias gating blocks cross-cut spillover onto wrong character and Way B stitches/slows cleanly',async()=>{
  const engine=require('../electron/engine.cjs');
  const automation=require('../electron/automation.cjs');
  const narration=require('../electron/narration.cjs');
  const charMatch=require('../electron/character-match.cjs');
  const scriptParagraph='偏偏小环她爹也是个犟脾气，婆家没人登门来接，死活不准闺女自己回去。';
  const scenes=[
    {id:0,start:657.0,end:658.2,people:['王老凿'],setting:'王家屋内'},
    {id:1,start:658.2,end:662.0,people:['王牧'],setting:'王家屋内'},
    {id:2,start:662.0,end:665.5,people:['王老凿'],setting:'王家屋内'},
    {id:3,start:670.0,end:672.0,people:['王老凿'],setting:'王家屋内'},
    {id:4,start:672.0,end:676.0,people:['王牧'],setting:'王家屋内'}
  ];
  const project={
    ...engine.freshProject(),
    source:{path:path.resolve('source.mp4'),duration:800,hasAudio:true},
    voice:{path:path.resolve('voice.wav'),duration:6.5},
    script:{path:path.resolve('script.txt'),text:scriptParagraph},
    analysis:{
      source:{segments:[]},
      voice:{segments:[]},
      sourceIndex:{
        overview:[
          '1. **王牧（朱晓环 / 小环）**：二孩的妻子，王老凿的女儿。',
          '2. **王老凿**：王牧的父亲，性格固执。'
        ].join('\n'),
        chapters:[]
      }
    }
  };
  const dir=charMatch.buildCharacterDirectory(project,scenes);
  const rows=[
    {id:'r0',text:'偏偏小环她爹也是个犟脾气，',scriptText:scriptParagraph,voiceStart:0,voiceEnd:2.0,selected:0,confirmed:true,review:{index:0,reason:'王老凿'},candidates:[{start:657.0,end:659.0,method:'semantic'}]},
    {id:'r1',text:'婆家没人登门来接，',scriptText:scriptParagraph,voiceStart:2.0,voiceEnd:4.0,selected:0,confirmed:true,review:{index:0,reason:'王老凿'},candidates:[{start:662.0,end:664.0,method:'semantic'}]},
    {id:'r2',text:'死活不准闺女自己回去。',scriptText:scriptParagraph,voiceStart:4.0,voiceEnd:6.5,selected:0,confirmed:true,review:{index:0,reason:'王老凿'},candidates:[{start:670.0,end:672.5,method:'semantic'}]}
  ];
  const subjects=charMatch.extractClauseSubjects(rows,dir);
  assert.equal(subjects[1][0],subjects[0][0],'comma continuation must inherit father subject');

  stabilizeMatches(project,rows,scenes,[]);
  // r0 (1.2s father -> cut at 658.2) should avoid Xiaohuan shot 1 by either full shot or dual-shot stitch with shot 2.
  const r0Segs=rows[0].segments||[rows[0].candidates[0]];
  for(const sg of r0Segs){
    const cov=charMatch.intervalSubjectCoverage(sg.start,sg.end,subjects[0],scenes,dir);
    assert.ok(cov.subjectRatio>=0.8,`r0 segment ${sg.start}-${sg.end} must stay on father, got ratio ${cov.subjectRatio}`);
  }
  // r1 chose 662.0 (father); cont (~659.0) crosses into Xiaohuan shot 1, so stabilizeMatches must keep 662.0!
  assert.ok(rows[1].candidates[0].start>=662.0&&rows[1].candidates[0].start<665.0,'r1 must NOT drag onto Xiaohuan cont');
  // r2 needs 2.5s on a 2.0s clean father shot (670-672) with only Xiaohuan after -> Way B slows cleanly >= 0.80x without entering 672-676!
  assert.equal(rows[2].candidates[0].start,670.0);
  assert.ok(rows[2].candidates[0].end<=672.01,'r2 must not bleed past 672.0 into Xiaohuan shot');
  assert.ok(rows[2].candidates[0].speed>=0.80&&rows[2].candidates[0].speed<1,'r2 must apply subtle slow-mo >=0.80x');

  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-wayb-'));
  try{
    const src=path.join(root,'ep.mp4'),voice=path.join(root,'voice.wav'),outMp4=path.join(root,'out.mp4'),ffmpeg=engine.findTool('ffmpeg');
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=red:s=320x180:r=30:d=700','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',src]);
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=440:duration=6.5','-c:a','pcm_s16le',voice]);
    project.source=await engine.probe(src);
    project.voice=await engine.probe(voice);
    const tl=automation.buildTimeline({...project,matches:rows},rows);
    assert.equal(narration.auditTimeline(tl).narrationFrames,195);
    const exported=await engine.exportVideo(tl,outMp4);
    assert.ok(Math.abs(exported.duration-6.5)<0.15,`exported Way B video duration (${exported.duration}) must match 6.5s voiceover`);
    const draftPy=path.resolve(__dirname,'../workers/media_worker.py');
    const draftReq=path.join(root,'draft_req.json');
    const draftOut=path.join(root,'drafts');
    await fs.writeFile(draftReq,JSON.stringify({action:'draft',project:tl,folder:draftOut,ffmpeg}),'utf8');
    await engine.run(automation.python(),[draftPy,draftReq]);
    const folders=await fs.readdir(draftOut);
    const content=JSON.parse(await fs.readFile(path.join(draftOut,folders[0],'draft_content.json'),'utf8'));
    const segs=content.tracks.find(tr=>tr.name==='原片画面').segments;
    const slowedSeg=segs.find(sg=>sg.speed<0.99);
    assert.ok(slowedSeg&&Math.abs(slowedSeg.target_timerange.duration-2500000)<5000,'Jianying draft must preserve exact timeline duration with gentle speed');
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('long wrong-subject opening shot does not trap subsequent comma clause when subject changes to new character scene',()=>{
  const engine=require('../electron/engine.cjs');
  const scriptParagraph='爹娘非要他跟捡来的日本女人传宗接代，老实巴交的二孩实在不想委屈自家媳妇，只好壮着胆把装在麻袋里的日本女人扛到河边。';
  const scenes=[
    {id:45,start:173.3,end:181.5,people:['张大婶'],setting:'室内暗室'},
    {id:56,start:227.2,end:236.7,people:['二孩'],setting:'室外白天'}
  ];
  const project={
    ...engine.freshProject(),
    source:{path:path.resolve('source.mp4'),duration:400,hasAudio:true},
    voice:{path:path.resolve('voice.wav'),duration:10},
    script:{path:path.resolve('script.txt'),text:scriptParagraph},
    analysis:{source:{segments:[]},voice:{segments:[]}}
  };
  const rows=[
    {id:'o0',text:'爹娘非要他跟捡来的日本女人传宗接代，',scriptText:scriptParagraph,voiceStart:0,voiceEnd:3.2,selected:0,confirmed:true,review:{index:0,reason:'张大婶'},candidates:[{start:173.5,end:176.7,method:'semantic'}]},
    {id:'o1',text:'老实巴交的二孩实在不想委屈自家媳妇，',scriptText:scriptParagraph,voiceStart:3.2,voiceEnd:6.4,selected:0,confirmed:true,review:{index:0,reason:'二孩背麻袋'},candidates:[{start:230.6,end:233.8,method:'semantic'}]},
    {id:'o2',text:'只好壮着胆把装在麻袋里的日本女人扛到河边。',scriptText:scriptParagraph,voiceStart:6.4,voiceEnd:10.0,selected:0,confirmed:true,review:{index:0,reason:'二孩扛麻袋'},candidates:[{start:235.0,end:238.6,method:'semantic'}]}
  ];
  stabilizeMatches(project,rows,scenes,[]);
  assert.ok(rows[1].candidates[0].start>=227,'o1 switching subject to 二孩 must NOT stay trapped inside 173-181 张大婶 long shot');
  assert.ok(rows[2].candidates[0].start>=230,'o2 must continue in 二孩 river scene');
});

test('pronoun inheritance, threat cutaways, controlled shot reuse, and dark-room venue guards work cleanly',()=>{
  const engine=require('../electron/engine.cjs');
  const charMatch=require('../electron/character-match.cjs');
  const {hasSubjectSubstituteContradiction}=require('../electron/event-planner.cjs');
  const scenes=[
    {id:0,start:60,end:70,people:['叶翔之'],setting:'室内暗室',description:'暗室密谋'},
    {id:1,start:70,end:85,people:['周恩来','随行人员'],setting:'室外白天',description:'周恩来走入会场'},
    {id:2,start:190,end:195,people:['刺客'],setting:'室外白天',description:'刺客瞄准'},
    {id:3,start:237,end:246,people:['周恩来'],setting:'室外白天',description:'周恩来稳稳当当往会场走'},
    {id:4,start:268,end:274,people:['披汶'],setting:'室内暗室',description:'泰国总理披汶在暗室内交谈'},
    {id:5,start:638,end:650,people:['叶主任','特务'],setting:'室内暗室',description:'叶主任密谋'},
    {id:6,start:920,end:932,people:['苏加诺','周恩来'],setting:'会场',description:'苏加诺与周恩来在会议室交谈'},
  ];
  const dir=charMatch.buildCharacterDirectory(null,scenes,null);
  const paraWalk='说完这句话，他步子没乱，继续稳稳当当往会场走。';
  const paraSu='话虽说得轻松，旁边的印尼总统苏加诺却捏了一把汗。眼看外头局势凶险，他打算把万隆全城的警察都调过来，';
  const paraThreat='随行人员忍不住问他，刚遇上刺杀，';
  const subjWalk=charMatch.extractClauseSubjects([
    {text:'说完这句话，',scriptText:paraWalk,_prevSpeaker:'周恩来'},
    {text:'他步子没乱，',scriptText:paraWalk},
    {text:'继续稳稳当当往会场走。',scriptText:paraWalk},
  ],dir);
  assert.ok(subjWalk[0].length&&subjWalk[1].length&&subjWalk[2].length,'pronoun 他 after 原画·周恩来 must bind 周恩来 to all 3 clauses');

  const subjSu=charMatch.extractClauseSubjects([
    {text:'旁边的印尼总统苏加诺却捏了一把汗。',scriptText:paraSu},
    {text:'眼看外头局势凶险，',scriptText:paraSu},
    {text:'他打算把万隆全城的警察都调过来，',scriptText:paraSu},
  ],dir);
  assert.equal(subjSu[1].length,0,'general peril clause can cutaway without locking character');
  assert.deepEqual(subjSu[2],subjSu[0],'cross-sentence 他 must inherit 苏加诺 from paragraph');

  const subjThreat=charMatch.extractClauseSubjects([
    {text:'随行人员忍不住问他，',scriptText:paraThreat},
    {text:'刚遇上刺杀，',scriptText:paraThreat},
  ],dir);
  assert.equal(subjThreat[1].length,0,'threat cutaway clause must allow 刺客 shots instead of rejecting for 随行人员');

  assert.equal(hasSubjectSubstituteContradiction('继续稳稳当当往会场走。','室内暗室中手下汇报周恩来'),true,'dark room must contradict walking into venue');

  // Test cutaway return + controlled reuse + no wrong dark-room jump when unused shots run out
  const project={
    ...engine.freshProject(),
    source:{path:path.resolve('source.mp4'),duration:1200,hasAudio:true},
    voice:{path:path.resolve('voice.wav'),duration:20},
    script:{path:path.resolve('script.txt'),text:paraSu},
    analysis:{source:{segments:[]},voice:{segments:[]}}
  };
  const rows=[
    {id:'s0',text:'旁边的印尼总统苏加诺却捏了一把汗。',scriptText:paraSu,voiceStart:0,voiceEnd:3,selected:0,confirmed:true,review:{index:0,reason:'苏加诺'},candidates:[{start:920,end:923,method:'semantic'}]},
    {id:'s1',text:'眼看外头局势凶险，',scriptText:paraSu,voiceStart:3,voiceEnd:5.5,selected:0,confirmed:true,review:{index:0,reason:'特务暗室密谋'},candidates:[{start:638.5,end:641,method:'semantic'}]},
    {id:'s2',text:'他打算把万隆全城的警察都调过来，',scriptText:paraSu,voiceStart:5.5,voiceEnd:9,selected:0,confirmed:true,review:{index:0,reason:'苏加诺在会场交谈'},candidates:[{start:923.2,end:926.7,method:'semantic'}]},
    // Even if s3 repeats the 920-932 Suharno shot after it was used, controlled reuse must stay in 920-932 instead of jumping to dark room!
    {id:'s3',text:'架上机枪等重武器，',scriptText:paraSu,voiceStart:9,voiceEnd:12,selected:0,confirmed:true,review:{index:0,reason:'苏加诺在会场激昂陈词'},candidates:[{start:920,end:923,method:'semantic'}]},
  ];
  stabilizeMatches(project,rows,scenes,[]);
  assert.ok(rows[2].candidates[0].start>=920&&rows[2].candidates[0].start<932,'cutaway comma clause returning to 苏加诺 must stay at 923s instead of dragging into 638s dark room');
  assert.ok(rows[3].candidates[0].start>=920&&rows[3].candidates[0].start<932,'controlled reuse must keep matching Suharno conference shot rather than jumping to unrelated room');
});

test('sentence-first continuity, action-prop guard, and 41-episode coarse filtering work end-to-end',async t=>{
  const engine=require('../electron/engine.cjs');
  const {hasSubjectSubstituteContradiction,selectRelevantSourceIndices}=require('../electron/event-planner.cjs');

  // 1. Action-prop contradiction catches phone/oral report replacing physical action
  assert.equal(hasSubjectSubstituteContradiction('他低头看表确认时间。','办公室里人在电话里口头提及时间'),true);
  assert.equal(hasSubjectSubstituteContradiction('他低头看表确认时间。','画面中男子低头看手表指针'),false);

  // 2. Sentence-first continuity preserves continuous playback across internal drama cut
  const scenes=[
    {id:0,start:100,end:103,people:['周恩来'],setting:'会场',description:'周恩来特写'},
    {id:1,start:103,end:107,people:['周恩来','陈毅'],setting:'会场',description:'双人近景交谈'},
    {id:2,start:125,end:130,people:['周恩来'],setting:'会场',description:'另一处发言'}
  ];
  const para='会议室内气氛紧张，周恩来冷静分析着当前的局势，随后起身向众人表态。';
  const rows=[
    {id:'m0',text:'会议室内气氛紧张，',scriptText:para,sentenceId:0,voiceStart:0,voiceEnd:2,selected:0,confirmed:true,review:{index:0,reason:'周恩来'},candidates:[{start:100,end:102,method:'semantic'}]},
    {id:'m1',text:'周恩来冷静分析着当前的局势，',scriptText:para,sentenceId:0,voiceStart:2,voiceEnd:4.5,selected:0,confirmed:true,review:{index:0,reason:'周恩来另一段'},candidates:[{start:125,end:127.5,method:'semantic'}]},
    {id:'m2',text:'随后起身向众人表态。',scriptText:para,sentenceId:0,voiceStart:4.5,voiceEnd:6.5,selected:0,confirmed:true,review:{index:0,reason:'周恩来表态'},candidates:[{start:127.5,end:129.5,method:'semantic'}]},
  ];
  const p={...engine.freshProject(),source:{path:path.resolve('src.mp4'),duration:200},voice:{path:path.resolve('v.wav'),duration:6.5},script:{text:para}};
  stabilizeMatches(p,rows,scenes,[]);
  // m0 sets Zhou Enlai -> m1 mentions Zhou Enlai -> same character inside continuous scene should flow smoothly on 102s rather than fragmenting to 125s!
  assert.ok(Math.abs(rows[1].candidates[0].start-102)<0.05,'comma clause continuing same subject should play continuously across cut');
  assert.ok(Math.abs(rows[2].candidates[0].start-104.5)<0.05,'third clause of same sentence should stay continuous');

  // 3. 41-episode coarse filtering picks relevant episodes without indexing all 41
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yx-41ep-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const virtualEntries=Array.from({length:41},(_,i)=>({
    index:i,
    offset:i*1000,
    end:(i+1)*1000,
    source:{path:path.join(root,`ep${String(i+1).padStart(2,'0')}.mp4`),name:`ep${i+1}.mp4`,duration:1000},
  }));
  const multiProj={
    script:{text:'万隆会议开幕当天，代表们争论不休，周恩来力挽狂澜。'},
    analysis:{source:{segments:[
      {sourceIndex:5,start:5100,end:5110,text:'万隆会议开幕当天大家争论不休'},
      {sourceIndex:18,start:18200,end:18210,text:'周恩来力挽狂澜稳定了会场'},
      {sourceIndex:37,start:37100,end:37110,text:'代表们最终握手签署了公报'},
    ]}},
  };
  const selected=await selectRelevantSourceIndices(virtualEntries,multiProj,null,root,{rows:[{text:'万隆会议开幕当天'}],anchorBrackets:[{start:37095,end:37120}]});
  assert.ok(selected.has(5)&&selected.has(18)&&selected.has(37),'41-episode filter must retain ASR & anchor matched episodes');
  assert.ok(selected.size<=15,'41-episode filter must shortlist instead of indexing all 41 episodes');
});
