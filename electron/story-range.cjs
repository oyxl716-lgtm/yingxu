const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {projectSources,clipSource,samePath}=require('./multi-source.cjs');
const fp=require('./credits-fingerprint.cjs');
const frame=t=>Math.round(t*30);
function range(source){
  const duration=Number(source?.duration);
  const r=source?.storyRange;
  if(r&&Number.isFinite(r.start)&&Number.isFinite(r.end)&&r.start>=0&&r.end>r.start&&r.end<=duration+.01)return {start:r.start,end:Math.min(duration,r.end)};
  return {start:0,end:Number.isFinite(duration)?duration:Infinity};
}
function windows(source){
  return source?._virtualSources?.map(e=>{const r=range(e.source);return {start:e.offset+r.start,end:e.offset+r.end,index:e.index};})||[{...range(source),index:0}];
}
function allowed(source,start,end){
  return Number.isFinite(start)&&Number.isFinite(end)&&end>start&&windows(source).some(r=>start>=r.start-1e-6&&end<=r.end+1e-6);
}
function matchingView(project){
  const source=project.source;
  if(!source||!project.analysis?.source?.segments)return project;
  if(!windows(source).some(r=>r.start>0||r.end<source.duration-.01)&&!source._virtualSources?.some(e=>e.source.storyRange))return project;
  const a=project.analysis;
  return {...project,analysis:{...a,source:{...a.source,segments:a.source.segments.filter(s=>allowed(source,s.start,s.end))}}};
}
async function relatedSources(source,sources){
  const name=path.parse(source.path);const m=name.name.match(/^(.*?)(\d+)(\D*)$/);
  if(!m)return sources.filter(s=>!samePath(s.path,source.path)).map(s=>s.path).slice(0,1);
  const paths=[];const pattern=new RegExp('^'+m[1].replace(/[.*+?^$\{\}()|[\]\\]/g,'\\$&')+'(\\d+)'+m[3].replace(/[.*+?^$\{\}()|[\]\\]/g,'\\$&')+'$','i');
  const files=await fs.readdir(name.dir,{withFileTypes:true}).catch(()=>[]);
  for(const f of files){const p=path.parse(f.name);if(!f.isFile()||p.ext.toLowerCase()!==name.ext.toLowerCase())continue;const n=p.name.match(pattern);if(!n||Number(n[1])===Number(m[2]))continue;const dist=Math.abs(Number(n[1])-Number(m[2]));if(dist<=2)paths.push({path:path.join(name.dir,f.name),dist});}
  return paths.sort((a,b)=>a.dist-b.dist||a.path.localeCompare(b.path)).map(s=>s.path).slice(0,1);
}
async function detectSource(source,reference,cacheDir,{signal}={}){
  const duration=source.duration;
  if(!(duration>=600)||source.hasAudio===false||!reference)return null;
  const stat=await fs.stat(reference);
  const key=crypto.createHash('sha256').update(JSON.stringify([2,source.path,source.size,source.mtimeMs,reference,stat.size,stat.mtimeMs])).digest('hex');
  const cache=path.join(cacheDir,'story-range-'+key+'.json');
  try{const r=JSON.parse(await fs.readFile(cache,'utf8'));if(r===null)return null;if(r.start>=0&&r.end>r.start&&r.end<=duration&&r.method==='repeat-audio')return r;}catch{}
  let start=0,end=duration,head=false,tail=false;
  for(const edge of ['head','tail']){
    signal?.throwIfAborted();
    const [a,b]=await Promise.all([fp.fingerprints(source.path,edge,signal),fp.fingerprints(reference,edge,signal)]);
    const hit=fp.repeatedRun(a,b);if(!hit)continue;
    const first=hit.first*fp.HOP,last=hit.last*fp.HOP+fp.DELAY;
    if(edge==='head'&&first<=12&&last>=25&&last<=155&&hit.ratio>=.86){start=Math.ceil(last*30)/30;head=true;}
    if(edge==='tail'&&last>=fp.WINDOW-9&&first>=12&&first<=fp.WINDOW-25&&hit.ratio>=.86){end=Math.floor((duration-fp.WINDOW+first-0.35)*30)/30;tail=true;}
  }
  const result=(head||tail)&&end-start>duration*.65?{start,end,method:'repeat-audio',head,tail}:null;
  await fs.mkdir(cacheDir,{recursive:true});await fs.writeFile(cache,JSON.stringify(result)).catch(()=>{});
  return result;
}
async function detectProject(project,cacheDir,{signal,onProgress=()=>{}}={}){
  const sources=projectSources(project);
  const next=[];let detected=0,unconfirmed=0;const pending=[];
  for(const source of sources){
    signal?.throwIfAborted();
    if(source.storyRange?.method==='manual'||source.storyRange?.method==='verified'){next.push(source);continue;}
    if(source.storyRange?.method==='repeat-audio'&&source.storyRange.head&&source.storyRange.tail){next.push(source);continue;}
    onProgress({label:'本地识别片头片尾：'+source.name,progress:next.length/sources.length});
    let found=null;
    try{const [ref]=await relatedSources(source,sources);found=await detectSource(source,ref,cacheDir,{signal});}catch(error){if(signal?.aborted)throw error;}
    if(found){detected++;if(!found.head||!found.tail){unconfirmed++;if(source.duration>=600)pending.push(source.name);}next.push({...source,storyRange:found});}
    else{unconfirmed++;if(source.duration>=600)pending.push(source.name);next.push(source);}
  }
  return {project:{...project,sources:next,source:next[0]||null},detected,unconfirmed,pending};
}
function freeInterval(src,blocked,frames,preferred){
  const r=range(src),lo=Math.ceil(r.start*30-1e-6),hi=Math.floor(r.end*30+1e-6);let cursor=lo,best=null;
  for(const b of [...blocked.filter(x=>x.end>lo&&x.start<hi).sort((a,b)=>a.start-b.start),{start:hi,end:hi}]){
    const stop=Math.min(b.start,hi);
    if(stop-cursor>=frames){const start=Math.max(cursor,Math.min(stop-frames,frame(preferred)));const dist=Math.abs(start-frame(preferred));if(!best||dist<best.dist)best={start:start/30,end:(start+frames)/30,dist};}
    cursor=Math.max(cursor,b.end);if(cursor>=hi)break;
  }
  return best;
}
// Final hard gate: never publish credits through a fallback or a visual-model
// suggestion. Affected narration keeps exact frame count; untouched clips and
// original dialogue keep their original in/out points.
function repairProject(project){
  const sources=projectSources(project);
  if(!sources.some(s=>s.storyRange))return {project,changes:[],dropped:0};
  const p={...project,clips:project.clips.map(c=>({...c})),matches:project.matches?.map(r=>({...r,candidates:(r.candidates||[]).map(c=>({...c}))}))};
  const valid=c=>{const src=clipSource(p,c);return src&&allowed(src,c.start,c.end);};
  const blocked=new Map(sources.map(s=>[s.path,[]]));
  const srcOf=c=>clipSource(p,c);
  const reserve=c=>{const s=srcOf(c);blocked.get(s.path).push({start:Math.floor(c.start*30+1e-6),end:Math.ceil(c.end*30-1e-6)});};
  for(const c of p.clips.filter(valid))reserve(c);
  const changes=[];let dropped=0;
  for(let i=0;i<p.clips.length;i++){
    const c=p.clips[i];if(valid(c))continue;
    if(c.audioRole==='original'||!c.matchId||c.speed||c.durationMethod==='stitch'||p.clips.filter(x=>x.matchId===c.matchId).length!==1)throw new Error('有原画对白或特殊剪辑落在片头片尾范围，请检查剧情区间后重新匹配，未改动原时间线。');
    const src=srcOf(c),frames=Number.isInteger(c.durationFrames)?c.durationFrames:frame(c.end-c.start);
    const row=p.matches?.find(r=>r.id===c.matchId);
    const prev=p.clips.slice(0,i).reverse().find(x=>valid(x)&&samePath(srcOf(x).path,src.path));
    const next=p.clips.slice(i+1).find(x=>valid(x)&&samePath(srcOf(x).path,src.path));
    const target=prev?.end??next?.start??range(src).start;
    // Prefer existing credible candidates close to the preceding story, otherwise
    // use adjacent unused plot footage and explicitly mark it unverified.
    const candidates=(row?.candidates||[]).filter(valid).filter(x=>samePath(srcOf(x).path,src.path));
    const choices=candidates.filter(x=>Math.abs(x.start-target)<=160||((x.method==='semantic'||x.method==='visual-index')&&x.score>=.55)).sort((a,b)=>((Math.abs(a.start-target)<=160?1:0)+(a.score||0))-((Math.abs(b.start-target)<=160?1:0)+(b.score||0))).reverse();
    let pick=null,base=null;
    for(const x of choices){const fit=freeInterval(src,blocked.get(src.path),frames,x.start);if(fit&&Math.abs(fit.start-x.start)<.8){pick=fit;base=x;break;}}
    if(!pick)pick=freeInterval(src,blocked.get(src.path),frames,target);
    if(!pick)throw new Error('排除片头片尾后，可用非重复剧情画面不足。请增加原片或调整剧情区间。');
    const updated={...c,start:pick.start,end:pick.end,weak:true,evidence:'related'};delete updated.posterUrl;p.clips[i]=updated;reserve(updated);
    if(row){const chosen={...(base||{}),start:pick.start,end:pick.end,method:base?.method||'fallback',text:base?.text||'相邻剧情过渡画面（待核验）',score:base?.score||0,reviewStatus:'pending',...(c.sourcePath?{sourcePath:c.sourcePath}:{})};row.candidates=[chosen,...row.candidates.filter(x=>valid(x)&&Math.abs(x.start-pick.start)>.4)].slice(0,4);row.selected=0;row.weak=true;row.needsReview=true;row.confirmed=false;row.evidence='related';row.review={index:-1,reason:'已排除片头片尾，剧情画面待核验'};delete row.segments;}
    changes.push({index:i+1,id:c.id,old:[c.start,c.end],next:[pick.start,pick.end]});
  }
  for(const row of p.matches||[]){
    const selected=row.candidates[row.selected];const filtered=row.candidates.filter(valid);
    dropped+=row.candidates.length-filtered.length;
    if(filtered.length!==row.candidates.length){row.candidates=filtered;const idx=filtered.indexOf(selected);if(idx<0){const current=p.clips.find(c=>c.matchId===row.id&&valid(c));if(current)row.candidates.unshift({start:current.start,end:current.end,method:'fallback',score:0,text:'当前剧情镜头（待核验）',reviewStatus:'pending',...(current.sourcePath?{sourcePath:current.sourcePath}:{})});row.selected=0;row.confirmed=false;row.weak=true;row.needsReview=true;row.review={index:-1,reason:'片头片尾候选已移除'};}else{row.selected=idx;if(row.review){const original=project.matches?.find(r=>r.id===row.id)?.candidates?.[row.review.index];const newIdx=filtered.findIndex(x=>x.start===original?.start&&x.end===original?.end);row.review={...row.review,index:newIdx};}}}
  }
  if(p.clips.some(c=>!valid(c)))throw new Error('片头片尾检查未通过，未生成时间线。');
  return {project:p,changes,dropped};
}
module.exports={range,windows,allowed,matchingView,detectSource,detectProject,repairProject,freeInterval,relatedSources};
