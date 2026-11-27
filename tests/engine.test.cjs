const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const engine=require('../electron/engine.cjs');

test('invalid and out-of-range clip bounds cannot reach export',()=>{
  const p=engine.freshProject();p.source={path:path.resolve('source.mp4'),duration:10};
  for(const [start,end] of [[-1,2],[5,4],[0,11],[NaN,2],[0,Infinity]]){
    p.clips=[{start,end}];assert.throws(()=>engine.validateProject(p),/入点或出点/);
  }
  p.clips=[{id:'1',start:1.2,end:4.8,label:'中文镜头'}];
  p.source.url='yingxu-media://not-persisted';
  const restored=engine.validateProject(JSON.parse(JSON.stringify(p)));
  assert.equal(restored.source.url,undefined);assert.equal(restored.clips[0].end,4.8);
});

test('project persistence restores Chinese paths, clip order and settings without transient URLs',async()=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-project-'));
  try{
    const file=path.join(folder,'项目 保存.yingxu');const p=engine.freshProject();
    p.name='海棠依旧 · 第5集';p.source={path:path.join(folder,'原片.mp4'),duration:99,url:'transient',posterUrl:'transient'};
    p.voice={path:path.join(folder,'配音.wav'),duration:50,peaks:[.1,.7],url:'transient'};
    p.clips=[{id:'2',start:50,end:55,label:'后场景在前'},{id:'1',start:2,end:7,label:'前场景在后'}];
    p.settings={ratio:'9:16',blackBar:false,barHeight:220,audio:'voice'};
    await engine.saveProject(p,file);let restored=await engine.loadProject(file);
    assert.equal(restored.name,p.name);assert.deepEqual(restored.clips,p.clips);assert.deepEqual(restored.settings,p.settings);
    assert.equal(restored.source.url,undefined);assert.equal(restored.source.posterUrl,undefined);assert.equal(restored.voice.peaks,undefined);
    p.name='覆盖保存';await engine.saveProject(p,file);restored=await engine.loadProject(file);assert.equal(restored.name,'覆盖保存');
    assert.equal((await fs.readdir(folder)).filter(f=>f.endsWith('.tmp')).length,0);
    await assert.rejects(engine.saveProject(p,path.join(folder,'原片.mp4')),/项目文件/);
  }finally{await fs.rm(folder,{recursive:true,force:true});}
});

test('real FFmpeg concatenation preserves order, audio modes, portrait size and duration',async()=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-check-'));
  try{
    const source=path.join(folder,'中文 原片.mp4'),voice=path.join(folder,'配音.wav');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=red:s=320x180:r=30:d=1','-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=1','-f','lavfi','-i','sine=frequency=440:duration=2','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]','-map','[v]','-map','2:a','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',source]);
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=660:duration=3',voice]);
    const p=engine.freshProject();p.source=await engine.probe(source);p.voice=await engine.probe(voice);
    p.clips=[{id:'b',start:1,end:1.5,label:'先蓝'},{id:'a',start:0,end:.5,label:'后红'}];
    let output=path.join(folder,'原声.mp4'),progress=[];
    await engine.exportVideo(p,output,{onProgress:data=>progress.push(data.progress)});
    let info=await engine.probe(output);assert.equal(info.width,1920);assert.equal(info.height,1080);assert.equal(info.hasAudio,true);assert.ok(Math.abs(info.duration-1)<.1);assert.equal(progress.at(-1),1);
    const rgb=await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-ss','0.1','-i',output,'-frames:v','1','-vf','crop=16:16:100:100,scale=1:1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
    assert.ok(rgb[2]>rgb[0]+100,'first clip must be blue, not red');
    const mask=await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-ss','0.1','-i',output,'-frames:v','1','-vf','crop=16:16:100:1000,scale=1:1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
    assert.ok(Math.max(...mask)<10,'bottom subtitle mask must be black');
    p.settings.audio='voice';p.settings.ratio='9:16';output=path.join(folder,'竖屏 配音.mp4');
    await engine.exportVideo(p,output);info=await engine.probe(output);assert.equal(info.width,1080);assert.equal(info.height,1920);assert.equal(info.hasAudio,true);assert.ok(Math.abs(info.duration-1)<.1);
    p.settings.audio='mute';output=path.join(folder,'静音.mp4');await engine.exportVideo(p,output);info=await engine.probe(output);assert.equal(info.hasAudio,false);
    const controller=new AbortController();controller.abort();
    const cancelled=path.join(folder,'取消.mp4');await assert.rejects(engine.exportVideo(p,cancelled,{signal:controller.signal}),/已取消/);await assert.rejects(fs.access(cancelled));
    const peaks=await engine.waveform(voice);assert.equal(peaks.length,512);assert.ok(peaks.every(x=>Number.isFinite(x)&&x>=0&&x<=1));
  } finally {await fs.rm(folder,{recursive:true,force:true});}
});
