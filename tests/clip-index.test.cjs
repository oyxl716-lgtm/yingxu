const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const clipIndex=require('../electron/clip-index.cjs');
const automation=require('../electron/automation.cjs');
const engine=require('../electron/engine.cjs');
const {chooseScenes,locateGroups,planRows}=require('../electron/event-planner.cjs');

test('clipIndex.buildClipQueryText cleans quotes and truncates safely',()=>{
  const q=clipIndex.buildClipQueryText({rows:[{text:'“周恩来”'},{text:'远赴印尼参加【万隆亚非会议】！'}]});
  assert.equal(q,'周恩来 远赴印尼参加 万隆亚非会议 ！');
  assert.ok(clipIndex.buildClipQueryText({rows:[{text:'一'.repeat(200)}]}).length<=96);
  const qCustom=clipIndex.buildClipQueryText({clipQuery:'室外街头 枪响 警卫围拢掩护',rows:[{text:'原台词'}]});
  assert.equal(qCustom,'室外街头 枪响 警卫围拢掩护');
});

test('clipIndex.rewriteClipQueries converts narration into visual CLIP terms and caches',async()=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'yx-clip-rewrite-'));
  try{
    const groups=[{rows:[{text:'这趟外交之行，'},{text:'从一开始就不太平。'}]}];
    let calls=0;
    const chatImpl=async()=>{calls++;return JSON.stringify({items:[{id:0,visual:'机场跑道飞机外交代表团人群'}]});};
    await clipIndex.rewriteClipQueries(groups,{baseUrl:'https://x.invalid/v1',model:'m'},{cacheDir:tmp,chatImpl});
    assert.equal(groups[0].clipQuery,'机场跑道飞机外交代表团人群');
    assert.equal(calls,1);
    const groups2=[{rows:[{text:'这趟外交之行，'},{text:'从一开始就不太平。'}]}];
    await clipIndex.rewriteClipQueries(groups2,{baseUrl:'https://x.invalid/v1',model:'m'},{cacheDir:tmp,chatImpl});
    assert.equal(groups2[0].clipQuery,'机场跑道飞机外交代表团人群');
    assert.equal(calls,1,'second identical call should reuse cache');
  }finally{
    await fs.rm(tmp,{recursive:true,force:true});
  }
});

test('media_worker status reports bundled Chinese-CLIP and runs real clip_index + clip_query end-to-end',async()=>{
  const bundledModelsDir=path.resolve(__dirname,'../build-resources/models');
  const st=await automation.worker({action:'status',ffmpeg:engine.findTool('ffmpeg'),bundledModelsDir});
  assert.equal(st.clip,true,'Chinese-CLIP model should be detected in build-resources/models');

  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-clip-e2e-'));
  try{
    const vid=path.join(tmp,'sample.mp4');
    // Build a 6-second synthetic video (0-3s blue sky, 3-6s fiery red scene).
    await engine.run(engine.findTool('ffmpeg'),[
      '-hide_banner','-loglevel','error','-y',
      '-f','lavfi','-i','color=c=0x1e64ff:s=320x240:d=3',
      '-f','lavfi','-i','color=c=0xdc2814:s=320x240:d=3',
      '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map','[v]','-c:v','libx264','-pix_fmt','yuv420p','-g','15',vid,
    ],{timeout:30000});

    const outNpz=path.join(tmp,'idx.npz');
    const scenes=[{id:0,start:0,end:3},{id:1,start:3,end:6}];
    const res=await automation.worker({
      action:'clip_index',
      path:vid,
      duration:6,
      scenes,
      output:outNpz,
      bundledModelsDir,
      autoDownload:false,
    });
    assert.ok(res.count>=2&&res.dim===512);
    const stat=await fs.stat(outNpz);
    assert.ok(stat.size>500);

    const qRes=await automation.worker({
      action:'clip_query',
      indexes:[{path:outNpz,offset:0,sourceIndex:0,sceneOffset:0}],
      queries:['蓝色的天空海洋背景','火红的火焰红色画面'],
      topK:2,
      minSeparation:1.5,
      duration:6,
      bundledModelsDir,
      autoDownload:false,
    });
    assert.equal(qRes.matches.length,2);
    assert.equal(qRes.matches[0].ranges[0].sceneId,0,'blue query should rank blue scene first');
    assert.equal(qRes.matches[1].ranges[0].sceneId,1,'red query should rank red scene first');
  }finally{
    automation.closeSheetWorker();
    await fs.rm(tmp,{recursive:true,force:true});
  }
});

test('eventPlanner chooseScenes prioritizes CLIP visual scores and locateGroups attaches clipVisualHints',async t=>{
  const scenes=Array.from({length:12},(_,id)=>({id,start:id*5,end:id*5+5}));
  const group={
    id:0,
    context:'高志航看戏',
    rows:[{text:'看戏'}],
    clipSceneScores:{'10':0.52,'4':0.49},
    clipHints:[{start:42,end:58,score:0.52}],
  };
  const project={source:{duration:60},analysis:{source:{segments:[]}}};
  const picked=chooseScenes(project,group,[{start:0,end:60}],scenes);
  assert.ok(picked.some(s=>s.id===10),'top CLIP scene 10 should be prioritized');
  assert.ok(picked.some(s=>s.id===4),'second CLIP scene 4 should be prioritized');

  let capturedPrompt='';
  t.mock.method(automation,'chat',async(_cfg,msgs)=>{
    capturedPrompt=msgs[0].content;
    return JSON.stringify({groups:[{id:0,ranges:[{start:40,end:55}]}]});
  });
  const ranges=await locateGroups(project,[group],{baseUrl:'http://x',model:'m'},{scenes,chapters:[]});
  assert.deepEqual(ranges,[[{start:40,end:55}]]);
  assert.ok(capturedPrompt.includes('clipVisualHints'));
  assert.ok(capturedPrompt.includes('0.52'));
});
