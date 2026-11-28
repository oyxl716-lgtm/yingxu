const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawn, spawnSync} = require('node:child_process');
const mammoth = require('mammoth');

const VIDEO = ['.mp4','.mov','.mkv','.webm','.avi','.m4v'];
const AUDIO = ['.wav','.mp3','.m4a','.aac','.flac','.ogg'];
const TEXT = ['.docx','.txt','.md'];
const id = () => crypto.randomUUID();
const tools = {};
function findTool(name) {
  if (tools[name]) return tools[name];
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [
    process.env[`YINGXU_${name.toUpperCase()}`],
    process.resourcesPath ? path.join(process.resourcesPath, 'bin', exe) : '',
    path.join(__dirname, '..', 'build-resources', 'bin', exe),
    path.join('E:/Tools/FFmpeg/ffmpeg-8.1.1-full_build/bin', exe),
  ];
  const found = spawnSync(process.platform==='win32'?'where.exe':'which',[name],{encoding:'utf8',windowsHide:true});
  candidates.push(...(found.stdout||'').trim().split(/\r?\n/));
  for(const file of candidates.filter(Boolean)) {
    const probe=spawnSync(file,['-version'],{windowsHide:true,timeout:5000,encoding:'utf8'});
    if(probe.status===0) return tools[name]=file;
  }
  throw new Error(`未找到 ${name}，请安装 FFmpeg 后重启程序。`);
}
function run(command,args,{signal,onProgress,maxBytes=8*1024*1024,timeout=0}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{windowsHide:true,signal});
    let output=[],length=0,stderr='',progressBuffer='';
    const timer=timeout?setTimeout(()=>child.kill(),timeout):null;
    child.stdout.on('data',data=>{
      length+=data.length;
      if(length>maxBytes){child.kill();return;}
      output.push(data);
      if(onProgress){
        progressBuffer+=data.toString();
        const lines=progressBuffer.split('\n'); progressBuffer=lines.pop();
        for(const line of lines) if(line.startsWith('out_time_us=')) onProgress(Number(line.split('=')[1])/1e6);
      }
    });
    child.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-5000);});
    child.on('error',error=>{clearTimeout(timer);reject(signal?.aborted?new Error('已取消导出'):error);});
    child.on('close',code=>{
      clearTimeout(timer);
      if(signal?.aborted) return reject(new Error('已取消导出'));
      if(code!==0) return reject(new Error(stderr.trim()||'媒体处理未完成，请检查文件是否可读取。'));
      if(length>maxBytes) return reject(new Error('文件分析结果过大。'));
      resolve(Buffer.concat(output));
    });
  });
}
async function probe(file) {
  const stat=await fs.stat(file);
  if(!stat.isFile()) throw new Error('请选择文件。');
  const data=JSON.parse((await run(findTool('ffprobe'),['-v','error','-show_format','-show_streams','-of','json',file],{timeout:20000})).toString());
  const video=data.streams.find(s=>s.codec_type==='video');
  const audio=data.streams.find(s=>s.codec_type==='audio');
  const duration=Number(data.format.duration||video?.duration||audio?.duration);
  if(!Number.isFinite(duration)||duration<=0) throw new Error('无法读取该媒体的时长，请换一个文件。');
  return {path:file,name:path.basename(file),duration,width:video?.width||0,height:video?.height||0,
    hasAudio:Boolean(audio),size:stat.size,mtimeMs:stat.mtimeMs,kind:video?'video':'audio'};
}
async function readScript(file) {
  const stat=await fs.stat(file);
  if(stat.size>20*1024*1024) throw new Error('文案文件超过 20 MB，请选择较小的文档。');
  let text=path.extname(file).toLowerCase()==='.docx'?(await mammoth.extractRawText({path:file})).value:
    (await fs.readFile(file)).toString('utf8').replace(/^\uFEFF/,'');
  text=text.trim().slice(0,200000);
  return {path:file,name:path.basename(file),text};
}
async function poster(source,start,cacheDir,signal,width=960) {
  await fs.mkdir(cacheDir,{recursive:true});
  const w=Math.max(160,Math.min(1920,Math.round(Number(width)||960)));
  const suffix=w===960?'':`:w${w}`;
  const key=crypto.createHash('sha1').update(`${source.path}:${source.size}:${source.mtimeMs||0}:${start}${suffix}`).digest('hex');
  const file=path.join(cacheDir,`${key}.jpg`);
  try {await fs.access(file);return file;}catch{}
  await run(findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-ss',String(Math.min(start,source.duration-.05)),
    '-i',source.path,'-frames:v','1','-vf',`scale=${w}:-2`,'-q:v',w<=480?'4':'3',file],{timeout:20000,signal});
  return file;
}
async function waveform(file) {
  const raw=await run(findTool('ffmpeg'),['-hide_banner','-loglevel','error','-i',file,
    '-vn','-ac','1','-ar','100','-f','s16le','pipe:1'],{maxBytes:12*1024*1024,timeout:60000});
  const peaks=[];const samples=Math.floor(raw.length/2);
  for(let b=0;b<512;b++){
    let sum=0,count=0;
    for(let i=Math.floor(b*samples/512);i<Math.floor((b+1)*samples/512);i++) {const n=raw.readInt16LE(i*2)/32768;sum+=n*n;count++;}
    peaks.push(Math.sqrt(sum/Math.max(1,count)));
  }
  const max=Math.max(.001,...peaks);return peaks.map(p=>p/max);
}
function freshProject() {
  return {format:'yingxu-project',version:1,id:id(),name:'未命名项目',source:null,voice:null,script:null,clips:[],
    settings:{ratio:'16:9',blackBar:true,barHeight:180,audio:'source'}};
}
function validateProject(input) {
  if(!input||input.format!=='yingxu-project'||input.version!==1) throw new Error('这不是可识别的映序项目文件。');
  const p=freshProject();p.id=typeof input.id==='string'?input.id:id();
  p.name=String(input.name||'未命名项目').slice(0,120);
  for(const kind of ['source','voice','script']) if(input[kind]) {
    if(typeof input[kind].path!=='string'||!path.isAbsolute(input[kind].path)) throw new Error('素材路径无效。');
    p[kind]={...input[kind]};delete p[kind].url;delete p[kind].posterUrl;
  }
  if(!Array.isArray(input.clips)||input.clips.length>500) throw new Error('片段数量无效（最多 500 段）。');
  p.clips=input.clips.map(c=>{
    if(!Number.isFinite(c.start)||!Number.isFinite(c.end)||c.start<0||c.end<=c.start||
      !p.source||c.end>p.source.duration+.01) throw new Error('片段入点或出点超出了原片范围。');
    return {id:typeof c.id==='string'?c.id:id(),start:c.start,end:c.end,label:String(c.label||'画面片段').slice(0,100),...(c.audioRole==='original'?{audioRole:'original'}:{}),...(c.matchId?{matchId:String(c.matchId).slice(0,100),weak:c.weak===true}:{})};
  });
  p.settings={ratio:input.settings?.ratio==='9:16'?'9:16':'16:9',blackBar:input.settings?.blackBar!==false,
    barHeight:Math.max(60,Math.min(360,Number(input.settings?.barHeight)||180)),
    audio:['source','voice','story','mute'].includes(input.settings?.audio)?input.settings.audio:'source'};
  if(input.dialogueReport&&['requested','inserted','skipped'].every(k=>Number.isInteger(input.dialogueReport[k])&&input.dialogueReport[k]>=0&&input.dialogueReport[k]<=500)){
    p.dialogueReport=Object.fromEntries(['requested','inserted','skipped'].map(k=>[k,input.dialogueReport[k]]));
  }
  if(input.analysis){
    const {cleanTranscript}=require('./automation.cjs');
    const sourceIndex=input.analysis.sourceIndex&&typeof input.analysis.sourceIndex==='object'&&Array.isArray(input.analysis.sourceIndex.chapters)&&p.source
      ?{
        fingerprint:String(input.analysis.sourceIndex.fingerprint||'').slice(0,128),
        mode:String(input.analysis.sourceIndex.mode||'chapters').slice(0,40),
        model:String(input.analysis.sourceIndex.model||'').slice(0,120),
        createdAt:Number(input.analysis.sourceIndex.createdAt)||Date.now(),
        chapters:input.analysis.sourceIndex.chapters.slice(0,120).filter(c=>c&&typeof c.summary==='string').map(c=>({
          start:Math.max(0,Number(c.start)||0),
          end:Math.max(0,Math.min(p.source.duration,Number(c.end)||0)),
          label:String(c.label||'').slice(0,80),
          summary:String(c.summary||'').slice(0,4000),
        })),
      }:null;
    p.analysis={source:cleanTranscript(input.analysis.source,p.source),voice:cleanTranscript(input.analysis.voice,p.voice),...(sourceIndex?{sourceIndex}:{})};
  }
  if(Array.isArray(input.agentMessages)){
    p.agentMessages=input.agentMessages.slice(-80)
      .filter(m=>m&&(m.role==='user'||m.role==='assistant')&&typeof m.content==='string'&&m.content.trim())
      .map(m=>({id:typeof m.id==='string'?m.id.slice(0,64):id(),role:m.role,content:m.content.slice(0,40000),createdAt:Number(m.createdAt)||Date.now()}));
  }
  if(Array.isArray(input.matches)&&input.matches.length<=500&&p.analysis?.source&&p.analysis?.voice){
    p.matches=input.matches.filter(r=>Number.isFinite(r.voiceStart)&&Number.isFinite(r.voiceEnd)&&r.voiceStart>=0&&r.voiceEnd>r.voiceStart&&r.voiceEnd<=p.voice.duration+.1)
      .map(r=>({id:String(r.id),text:String(r.text||'').slice(0,3000),scriptText:String(r.scriptText||'').slice(0,6000),voiceStart:r.voiceStart,voiceEnd:r.voiceEnd,
        speechStart:Number.isFinite(r.speechStart)?r.speechStart:r.voiceStart,speechEnd:Number.isFinite(r.speechEnd)?r.speechEnd:r.voiceEnd,
        boundaryMethod:r.boundaryMethod==='word-aligned'?'word-aligned':'segment-estimate',scriptAligned:r.scriptAligned===true,
        candidates:(Array.isArray(r.candidates)?r.candidates:[]).slice(0,4).filter(c=>Number.isFinite(c.start)&&Number.isFinite(c.end)&&c.start>=0&&c.end>c.start&&c.end<=p.source.duration+.01)
          .map(c=>({start:c.start,end:c.end,text:String(c.text||'').slice(0,4000),score:Math.max(0,Math.min(1,Number(c.score)||0)),method:['visual-index','semantic','fallback'].includes(c.method)?c.method:'dialogue'})),
        selected:Number.isInteger(r.selected)&&r.selected>=0&&r.selected<4?r.selected:0,confirmed:r.confirmed===true,
        weak:r.weak===true,review:r.review?{index:Number(r.review.index),reason:String(r.review.reason||'').slice(0,1000)}:null}));
  }
  return p;
}
async function importFolder(folder) {
  const files=(await fs.readdir(folder,{withFileTypes:true})).filter(d=>d.isFile()&&!d.name.startsWith('~$')&&!d.name.startsWith('.')).map(d=>path.join(folder,d.name));
  const videoFiles=files.filter(f=>VIDEO.includes(path.extname(f).toLowerCase()));
  const audioFiles=files.filter(f=>AUDIO.includes(path.extname(f).toLowerCase()));
  const textFiles=files.filter(f=>TEXT.includes(path.extname(f).toLowerCase()));
  if(!videoFiles.length) throw new Error('此文件夹中没有找到视频。请选择直接存放原片的文件夹。');
  const sizes=await Promise.all(videoFiles.map(async file=>({file,size:(await fs.stat(file)).size})));
  sizes.sort((a,b)=>b.size-a.size);
  const p=freshProject();p.name=path.basename(folder);
  p.source=await probe(sizes[0].file);
  if(audioFiles.length) p.voice=await probe(audioFiles.find(f=>/配音|旁白/.test(f))||audioFiles[0]);
  if(textFiles.length) p.script=await readScript(textFiles.find(f=>path.extname(f)==='.docx')||textFiles[0]);
  p.clips=[{id:id(),start:0,end:Math.min(15,p.source.duration),label:'片段 01'}];
  return p;
}
async function saveProject(input,file){
  const p=validateProject(input);
  if(!path.isAbsolute(file)||path.extname(file)!=='.yingxu')throw new Error('请选择 .yingxu 项目文件。');
  const temp=file+'.'+id()+'.tmp';
  const savedAt=new Date().toISOString();
  for(const kind of ['source','voice'])if(p[kind])delete p[kind].peaks;
  try{await fs.writeFile(temp,JSON.stringify({...p,savedAt},null,2),'utf8');await fs.rename(temp,file);}
  finally{await fs.rm(temp,{force:true});}
  return {path:file,savedAt};
}
async function loadProject(file){
  const stat=await fs.stat(file);
  if(stat.size>10*1024*1024)throw new Error('项目文件过大。');
  return validateProject(JSON.parse(await fs.readFile(file,'utf8')));
}
async function exportVideo(raw,output,{signal,onProgress=()=>{}}={}) {
  const project=validateProject(raw);
  if(!project.source||!project.clips.length) throw new Error('请先添加至少一个画面片段。');
  if(['voice','story'].includes(project.settings.audio)&&!project.voice) throw new Error('请先导入配音，或选择原片声音。');
  const plan=(await import('../shared/audio-plan.mjs')).audioPlan(project);
  const segmented=project.settings.audio==='story'||project.settings.audio==='voice'&&project.clips.some(c=>c.audioRole==='original');
  const ffmpeg=findTool('ffmpeg');
  const totalFrames=project.clips.reduce((sum,c)=>sum+Math.max(1,Math.round((c.end-c.start)*30)),0);
  const total=totalFrames/30;
  const work=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-export-'));
  const staging=path.join(path.dirname(output),`.yingxu-${id()}.mp4`);
  let elapsed=0;
  try {
    const ratio=project.settings.ratio==='9:16';const w=ratio?1080:1920,h=ratio?1920:1080;
    const vf=[`scale=${w}:${h}:force_original_aspect_ratio=decrease`,`pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`,'setsar=1','fps=30'];
    if(project.settings.blackBar) vf.push(`drawbox=x=0:y=ih-${project.settings.barHeight}:w=iw:h=${project.settings.barHeight}:color=black:t=fill`);
    const sourceAudio=project.settings.audio==='source';
    for(let i=0;i<project.clips.length;i++) {
      if(signal?.aborted) throw new Error('已取消导出');
      const c=project.clips[i],frames=Math.max(1,Math.round((c.end-c.start)*30)),duration=frames/30;
      const args=['-hide_banner','-loglevel','error','-y','-ss',String(c.start),'-i',project.source.path];
      let partAudio=sourceAudio?'0:a:0':null;
      if(segmented){
        const part=plan[i];
        if(part.kind==='source'&&project.source.hasAudio)partAudio='0:a:0';
        else if(part.kind==='voice'&&part.voiceStart<project.voice.duration){args.push('-ss',String(part.voiceStart),'-i',project.voice.path);partAudio='1:a:0';}
        else {args.push('-f','lavfi','-i','anullsrc=r=48000:cl=stereo');partAudio='1:a:0';}
      }else if(sourceAudio&&!project.source.hasAudio){args.push('-f','lavfi','-i','anullsrc=r=48000:cl=stereo');partAudio='1:a:0';}
      args.push('-t',String(duration),'-frames:v',String(frames),'-map','0:v:0','-vf',vf.join(','),'-c:v','libx264','-preset','veryfast','-crf','21','-pix_fmt','yuv420p');
      if(partAudio) args.push('-map',partAudio,'-af','apad','-c:a','aac','-ar','48000','-ac','2');
      else args.push('-an');
      args.push('-progress','pipe:1','-nostats',path.join(work,`part-${i}.mp4`));
      await run(ffmpeg,args,{signal,onProgress:sec=>onProgress({progress:Math.min(.94,(elapsed+Math.min(sec,duration))/total*.94),label:`正在处理片段 ${i+1} / ${project.clips.length}`})});
      elapsed+=duration;
    }
    await fs.writeFile(path.join(work,'concat.txt'),project.clips.map((c,i)=>`file 'part-${i}.mp4'\nduration ${Math.max(1,Math.round((c.end-c.start)*30))/30}`).join('\n'));
    onProgress({progress:.96,label:'正在合成视频'});
    const args=['-hide_banner','-loglevel','error','-y','-f','concat','-safe','1','-i',path.join(work,'concat.txt')];
    if(project.settings.audio==='voice'&&!segmented) args.push('-i',project.voice.path,'-map','0:v:0','-map','1:a:0','-c:v','copy','-af','apad','-c:a','aac','-ar','48000','-ac','2','-t',String(total));
    else args.push('-c','copy');
    args.push('-movflags','+faststart',staging);
    await run(ffmpeg,args,{signal});
    const info=await probe(staging);
    if(Math.abs(info.duration-total)>.2) throw new Error('导出时长检查未通过，请重试。');
    await fs.rename(staging,output);
    onProgress({progress:1,label:'导出完成'});
    return {path:output,duration:info.duration,width:info.width,height:info.height};
  } finally {
    await fs.rm(work,{recursive:true,force:true});
    await fs.rm(staging,{force:true});
  }
}
module.exports={VIDEO,AUDIO,TEXT,id,findTool,run,probe,poster,waveform,readScript,freshProject,validateProject,importFolder,saveProject,loadProject,exportVideo};
