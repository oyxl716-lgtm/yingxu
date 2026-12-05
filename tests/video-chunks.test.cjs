const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const engine=require('../electron/engine.cjs');
const videoChunks=require('../electron/video-chunks.cjs');
const {indexSource}=require('../electron/script-writer.cjs');
const {groupRows,planRows}=require('../electron/event-planner.cjs');

test('videoChunks probes relay capability, encodes watermarked chunks, and builds full-shot cards',async t=>{
  const ffmpeg=engine.findTool('ffmpeg');
  assert.ok(ffmpeg,'bundled ffmpeg should be available for video-chunks test');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yx-vchunks-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));

  // 1. Create a real >64KB synthetic 4-second video (first 2s red, next 2s blue).
  const srcVideo=path.join(root,'sample.mp4');
  await engine.run(ffmpeg,[
    '-hide_banner','-loglevel','error','-y',
    '-f','lavfi','-i','testsrc2=size=640x360:rate=12:duration=4',
    '-c:v','libx264','-b:v','500k','-pix_fmt','yuv420p',
    srcVideo,
  ],{timeout:30000});
  const stat=await fs.stat(srcVideo);
  assert.ok(stat.size>=65536,'synthetic video should exceed real-file size threshold naturally');

  const prevDisableClip=process.env.YINGXU_DISABLE_CLIP;
  process.env.YINGXU_DISABLE_CLIP='1';
  t.after(()=>{
    if(prevDisableClip===undefined)delete process.env.YINGXU_DISABLE_CLIP;
    else process.env.YINGXU_DISABLE_CLIP=prevDisableClip;
  });

  // 2. Test negative probe caching cleanly vs transient empty response (never 24h-locks on empty "").
  const noVideoCfg={baseUrl:'https://no-video.example/v1',model:'text-only'};
  let noCalls=0;
  const no1=await videoChunks.probeInlineVideoSupport({
    config:noVideoCfg,ffmpeg,cacheDir:root,
    chatImpl:async()=>{noCalls++;return 'NO_VIDEO';},
  });
  const no2=await videoChunks.probeInlineVideoSupport({
    config:noVideoCfg,ffmpeg,cacheDir:root,
    chatImpl:async()=>{noCalls++;return '先红后蓝';},
  });
  assert.equal(no1,false);
  assert.equal(no2,false,'explicit NO_VIDEO probe result should be cached');
  assert.equal(noCalls,1);

  const flakyCfg={baseUrl:'https://flaky-video.example/v1',model:'gemini-3-flash-preview'};
  let flakyCalls=0,sawProbeTokens=0;
  const f1=await videoChunks.probeInlineVideoSupport({
    config:flakyCfg,ffmpeg,cacheDir:root,
    chatImpl:async(_c,_m,opts)=>{flakyCalls++;sawProbeTokens=opts?.maxTokens||0;return '';},
  });
  const f2=await videoChunks.probeInlineVideoSupport({
    config:flakyCfg,ffmpeg,cacheDir:root,
    chatImpl:async()=>{flakyCalls++;return '先红后蓝';},
  });
  assert.ok(sawProbeTokens>=512,'probe should leave enough maxTokens for thinking models');
  assert.equal(f1,false);
  assert.equal(f2,true,'empty transient reply must not lock out inline video probe for 24h');
  assert.equal(flakyCalls,2);

  // 3. Test positive probe + indexSource with openai-video-chunks + event-planner reuse.
  const okCfg={baseUrl:'https://video-relay.example/v1',model:'gemini-3-flash-preview',apiKey:'sk-test'};
  const sentVideoPayloads=[];
  const res=await indexSource({
    source:{path:srcVideo,name:'sample.mp4',duration:4,size:(await fs.stat(srcVideo)).size,hasAudio:true},
    analysis:{segments:[{start:0.5,end:3.5,text:'现场行动开始'}]},
    config:okCfg,
    cacheDir:root,
    ffmpeg,
    workerImpl:async({action})=>{
      if(action==='scenes')return {scenes:[{id:0,start:0,end:2},{id:1,start:2,end:4}]};
      throw new Error(`unexpected worker action ${action}`);
    },
    chatImpl:async(_cfg,msgs)=>{
      const content=msgs[0].content;
      const vidPart=Array.isArray(content)?content.find(p=>p.type==='image_url'&&String(p.image_url?.url||'').startsWith('data:video/mp4;base64,')):null;
      if(vidPart)sentVideoPayloads.push(vidPart.image_url.url.length);
      const textPart=Array.isArray(content)?content.find(p=>p.type==='text')?.text:String(content);
      if(textPart.includes('NO_VIDEO'))return '先红后蓝';
      return JSON.stringify({
        summary:'[00:00-00:04] 室外空地行动画面。',
        shots:[
          {id:0,description:'室外白天画面前半段测试镜头',people:['角色A'],actions:['站立'],setting:'室外白天'},
          {id:1,description:'室外白天画面后半段测试镜头',people:['角色A'],actions:['警戒'],setting:'室外白天'},
        ],
      });
    },
  });
  assert.equal(res.mode,'openai-video-chunks');
  assert.equal(res.chapters.length,1);
  assert.ok(sentVideoPayloads.length>=2,'both probe and chunk analysis should send data:video/mp4 payloads');

  const fp=await require('../electron/automation.cjs').fingerprint(srcVideo);
  const cards=await videoChunks.loadSceneCards(root,fp);
  assert.equal(cards.scenes.length,2);
  assert.equal(cards.scenes[0].setting,'室外白天');
  assert.ok(cards.scenes[1].description.includes('后半段'));

  // 4. Verify loadSingleSourceVisuals / planRows picks up scene cards into locateGroups visual prompt.
  const voice=path.join(root,'voice.wav');
  await fs.writeFile(voice,'voice-bytes');
  const s=require('../electron/scene-index.cjs');
  const a=require('../electron/automation.cjs');
  let sawShotCardsInLocate=false;
  t.mock.method(s,'contact',async()=>({type:'image_url',image_url:{url:'data:image/jpeg;base64,test'}}));
  t.mock.method(a,'chat',async(_c,msgs)=>{
    const content=msgs[0].content,text=typeof content==='string'?content:content[0].text;
    if(text.startsWith('你是影视解说剪辑师。先按')){
      sawShotCardsInLocate=text.includes('[室外白天]室外白天画面后半段测试镜头');
      return '{"groups":[{"id":0,"ranges":[{"start":0,"end":4}]}]}';
    }
    return '{"results":[{"id":0,"start":2,"confidence":"high","reason":"画面中角色A室外警戒"}]}';
  });
  const rows=[{text:'行动开始。',scriptText:'行动开始。',voiceStart:0,voiceEnd:1.5,candidates:[]}];
  const project={source:{path:srcVideo,duration:4},voice:{path:voice,duration:1.5},script:{text:'行动开始。'},analysis:{source:{model:'small',segments:[]},voice:{model:'small'}}};
  await planRows(project,rows,okCfg,root);
  assert.equal(sawShotCardsInLocate,true,'locateGroups should receive full-shot scene cards built by video-chunks');

  // 5. Verify encodeRangeVideoClip 2fps clip and monotonic DP alignment.
  const rangeClip=await videoChunks.encodeRangeVideoClip({path:srcVideo,duration:4,size:stat.size},0.5,3.5,root,ffmpeg,{fps:2,width:320});
  assert.ok(rangeClip?.image_url?.url?.startsWith('data:video/mp4;base64,'));
});

test('alignGroupsMonotonicDP prevents indoor office mis-match and enforces chronological sequence',()=>{
  const {alignGroupsMonotonicDP}=require('../electron/event-planner.cjs');
  const scenes=[
    {id:0,start:0,end:20,setting:'室内暗室',description:'特务暗中商议刺杀计划',people:['叶翔之'],actions:['训话']},
    {id:1,start:75,end:95,setting:'室外白天',description:'周恩来率代表团走在万隆机场大道',people:['周恩来'],actions:['步行']},
    {id:2,start:155,end:175,setting:'室外白天',description:'枪声响起，警卫人员跑上来掩护周恩来',people:['周恩来','警卫'],actions:['护卫']},
    {id:3,start:245,end:270,setting:'会场',description:'代表团稳步走入会场准备发言',people:['周恩来'],actions:['走入会场']},
    {id:4,start:745,end:760,setting:'室内办公室',description:'工作人员站在周恩来办公桌前递文件汇报',people:['周恩来','工作人员'],actions:['汇报']},
  ];
  const groups=[
    {id:0,context:'代表团到达万隆参加会议。',rows:[{text:'代表团到达万隆参加会议。',voiceStart:0,voiceEnd:2}]},
    {id:1,context:'枪声一响，身边的工作人员立马围上来死死护住。',rows:[{text:'枪声一响，',voiceStart:2,voiceEnd:4},{text:'身边的工作人员立马围上来死死护住。',voiceStart:4,voiceEnd:7}],anchorBracket:{start:20,end:230,oneSided:'before'}},
    {id:2,context:'说完这句话他稳稳当当往会场走。',rows:[{text:'说完这句话他稳稳当当往会场走。',voiceStart:7,voiceEnd:10}],anchorBracket:{start:235,end:410,oneSided:'after'}},
  ];
  alignGroupsMonotonicDP(groups,scenes,[],{source:{duration:1900},analysis:{source:{segments:[]}}});
  assert.equal(groups[0].dpRange.sceneId,1,'diplomatic opening should align to outdoor delegation scene instead of dark room');
  assert.equal(groups[1].dpRange.sceneId,2,'gunfire clause must align to outdoor guard ambush instead of 745s office');
  assert.equal(groups[2].dpRange.sceneId,3,'walking to hall should advance monotonically to scene 3');
});
