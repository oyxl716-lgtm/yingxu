// A local, frame-preserving guard for remnants of the previous/next shot.
// Never move original-dialogue material, retime clips, or call a cloud model.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const engine=require('./engine.cjs');
const automation=require('./automation.cjs');
const {clipSource,samePath,projectSources}=require('./multi-source.cjs');
const MAX_SLIVER=.35,MAX_SHIFT=.43;
const frame=t=>Math.round(t*30);
const sourceKey=src=>path.normalize(src.path).toLowerCase();
function eligible(project,clip){
  return Boolean(clip?.matchId&&clip.audioRole!=='original'&&project.settings?.audio!=='source'&&clip.durationMethod!=='stitch'&&(!clip.speed||Math.abs(clip.speed-1)<.001)&&clip.end-clip.start>.7&&project.clips.filter(c=>c.matchId===clip.matchId).length===1);
}
function edgeFlags(project,index,clip,cuts){
  const same=(a,b)=>a&&b&&samePath(clipSource(project,a)?.path,clipSource(project,b)?.path);
  const before=project.clips[index-1],after=project.clips[index+1];
  const continuousHead=same(before,clip)&&Math.abs(before.end-clip.start)<.034;
  const continuousTail=same(clip,after)&&Math.abs(clip.end-after.start)<.034;
  return {
    head:continuousHead?[]:cuts.filter(t=>t>clip.start+.002&&t-clip.start<=MAX_SLIVER).sort((a,b)=>a-b),
    tail:continuousTail?[]:cuts.filter(t=>t<clip.end-.002&&clip.end-t<=MAX_SLIVER).sort((a,b)=>b-a)
  };
}
function repairInterval(project,index,cuts){
  const clip=project.clips[index];if(!eligible(project,clip))return {status:'skipped'};
  const actual=cuts.filter(Number.isFinite),flags=edgeFlags(project,index,clip,actual);
  if(!flags.head.length&&!flags.tail.length)return {status:'clean'};
  const duration=Number.isInteger(clip.durationFrames)?clip.durationFrames:frame(clip.end-clip.start);
  const src=clipSource(project,clip),old=frame(clip.start),candidateFrames=new Set();
  // Leave a fraction of a source frame past a true cut; the preview decoder
  // sees the following shot, even for 25 fps material on our 30 fps timeline.
  for(const t of flags.head)candidateFrames.add(Math.ceil((t+.02)*30-1e-6));
  for(const t of flags.tail)candidateFrames.add(Math.floor((t-.012)*30+1e-6)-duration);
  const options=[...candidateFrames].sort((a,b)=>Math.abs(a-old)-Math.abs(b-old));
  for(const startFrame of options){
    const start=startFrame/30,end=(startFrame+duration)/30;
    if(!require('./story-range.cjs').allowed(src,start,end)||Math.abs(start-clip.start)>MAX_SHIFT||Math.abs(start-clip.start)<.002)continue;
    if(project.clips.some((c,i)=>i!==index&&samePath(clipSource(project,c)?.path,src.path)&&Math.min(c.end,end)-Math.max(c.start,start)>.002))continue;
    const remaining=edgeFlags(project,index,{...clip,start,end},actual);
    if(remaining.head.length||remaining.tail.length)continue;
    return {status:'fixed',start,end,oldStart:clip.start,oldEnd:clip.end,head:flags.head.length,tail:flags.tail.length};
  }
  return {status:'blocked'};
}
function applyScans(project,scans){
  const p={...project,clips:project.clips.map(c=>({...c})),matches:project.matches?.map(r=>({...r,candidates:r.candidates?.map(c=>({...c}))||[]}))};
  const changes=[];let blocked=0,clean=0;
  for(const {index,cuts} of scans.sort((a,b)=>a.index-b.index)){
    const result=repairInterval(p,index,cuts);if(result.status==='blocked'){blocked++;continue;}if(result.status!=='fixed'){clean++;continue;}
    const c=p.clips[index];p.clips[index]={...c,start:result.start,end:result.end};delete p.clips[index].posterUrl;
    const row=p.matches?.find(r=>r.id===c.matchId);if(row){const selected=row.candidates?.[row.selected];if(selected&&Math.abs(selected.start-c.start)<.051&&Math.abs(selected.end-c.end)<.051){selected.start=result.start;selected.end=result.end;}}
    changes.push({clipId:c.id,index:index+1,...result});
  }
  return {project:p,changes,blocked,clean};
}
async function probeCuts(source,start,end,{signal}={}){
  // Bound the demux input, not the sparse selected output, to avoid scanning
  // forward through the rest of an episode when no cut is found.
  const base=Math.max(0,Math.floor(start*10)/10),stop=Math.min(source.duration,Math.ceil(end*10)/10);
  if(stop-base<.15)return [];
  const output=await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-v','error','-threads','2','-ss',String(base),'-t',String(stop-base),'-i',source.path,'-an','-sn','-vf',"scale=320:-2,select='gt(scene,0.22)',metadata=print:key=lavfi.scene_score:file=-",'-f','null','-'],{signal,timeout:12000,maxBytes:256*1024});
  return [...output.toString().matchAll(/pts_time:([\d.]+)\s*/g)].map(m=>base+Number(m[1])).filter(t=>t>=base&&t<=stop+.05);
}
async function scanAndRepair(project,cacheDir,{signal,onProgress=()=>{},clipId=null,deadlineMs=60000,probeImpl=probeCuts}={}){
  const outer=signal;signal=AbortSignal.any([outer||new AbortController().signal,AbortSignal.timeout(deadlineMs)]);
  const entries=new Map();await fs.mkdir(cacheDir,{recursive:true});
  for(const src of projectSources(project)){
    try{const fp=await automation.fingerprint(src.path);let coarse=null;try{const saved=JSON.parse(await fs.readFile(path.join(cacheDir,`scene-cuts-3-${fp}.json`),'utf8'));if(Array.isArray(saved)&&saved.length)coarse=saved.map(s=>s.start).filter(t=>Number.isFinite(t)&&t>0);}catch{}
      entries.set(sourceKey(src),{fp,coarse});}catch{}
  }
  const jobs=[];let screened=0,eligibleCount=0;
  for(let i=0;i<project.clips.length;i++){
    const clip=project.clips[i];if((clipId&&clip.id!==clipId)||!eligible(project,clip))continue;eligibleCount++;
    const src=clipSource(project,clip),entry=entries.get(sourceKey(src));
    if(!clipId&&entry?.coarse&&!entry.coarse.some(t=>Math.abs(t-clip.start)<.60||Math.abs(t-clip.end)<.60)){screened++;continue;}
    jobs.push({index:i,clip,src,entry});
  }
  const scans=[];let cursor=0,failed=0;
  // Two local decoders, bounded by time. A selected-clip repair always probes
  // real frames, even if the coarse index missed the transition.
  async function worker(){while(!signal.aborted&&cursor<jobs.length){const job=jobs[cursor++];try{
    const {clip,src,entry}=job;
    const intervals=clip.end-clip.start<=12?[[clip.start-.7,clip.end+.7]]:[[clip.start-.7,clip.start+.7],[clip.end-.7,clip.end+.7]];
    const cuts=[];
    for(const [a,b] of intervals){signal.throwIfAborted();const begin=Math.max(0,Math.floor(a)),end=Math.min(src.duration,Math.ceil(b));const key=entry?.fp&&crypto.createHash('sha256').update(JSON.stringify([1,entry.fp,begin,end])).digest('hex');const file=key&&path.join(cacheDir,`flash-cuts-${key}.json`);let found=null;
      if(file){try{const data=JSON.parse(await fs.readFile(file,'utf8'));if(Array.isArray(data)&&data.every(Number.isFinite))found=data;}catch{}}
      if(found===null){found=await probeImpl(src,begin,end,{signal});if(file){const temp=file+'-'+crypto.randomUUID()+'.tmp';await fs.writeFile(temp,JSON.stringify(found));await fs.rename(temp,file).catch(()=>{});}}
      cuts.push(...found);
    }
    scans.push({index:job.index,cuts});
  }catch(error){if(!signal.aborted)failed++;}
  onProgress({progress:jobs.length?Math.min(1,(scans.length+failed)/jobs.length):1,label:`本地防闪帧检查 ${scans.length+failed} / ${jobs.length}`});}}
  await Promise.all([worker(),worker()]);outer?.throwIfAborted();
  return {...applyScans(project,scans),eligible:eligibleCount,screened,scanned:scans.length,failed,unchecked:jobs.length-scans.length};
}
module.exports={eligible,edgeFlags,repairInterval,applyScans,probeCuts,scanAndRepair,MAX_SLIVER};
