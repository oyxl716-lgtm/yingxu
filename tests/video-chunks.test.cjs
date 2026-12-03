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

  // 2. Test negative probe caching cleanly.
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
  assert.equal(no2,false,'negative probe result should be cached');
  assert.equal(noCalls,1);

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
});
