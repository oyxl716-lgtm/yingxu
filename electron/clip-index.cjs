// Local Chinese-CLIP visual keyframe index & fast text-to-shot recall.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const a=require('./automation.cjs');
const {requestJson,integer}=require('./model-json.cjs');

// v2 keys include actual scene boundaries so indexes are safe to reuse after
// an episode is reordered, excluded, or re-segmented.
const CLIP_INDEX_VERSION=2;

function indexFilePath(cacheDir,fingerprint){
  return path.join(cacheDir,`clip-index-v${CLIP_INDEX_VERSION}-${fingerprint}.npz`);
}

async function ensureSingleSourceClipIndex({sourcePath,duration,scenes,fingerprint,cacheDir,modelsDir,bundledModelsDir,signal,onProgress}){
  if(!sourcePath||!Number.isFinite(duration)||duration<=0||!fingerprint)return null;
  try{
    const stat=await fs.stat(sourcePath);
    if(stat.size<65536)return null; // Skip tiny placeholder test files cleanly.
  }catch{return null;}
  if(!Array.isArray(scenes)||!scenes.length)return null;
  const sceneKey=crypto.createHash('sha256').update(JSON.stringify(scenes.map(sc=>[sc.id,sc.start,sc.end]))).digest('hex').slice(0,16);
  const outPath=indexFilePath(cacheDir,`${fingerprint}-${sceneKey}`);
  try{
    const existing=await fs.stat(outPath);
    if(existing.size>256)return outPath;
  }catch{}
  await a.worker({
    action:'clip_index',
    path:sourcePath,
    duration,
    scenes:(scenes||[]).map((sc,idx)=>({id:Number.isInteger(sc.id)?sc.id:idx,start:sc.start,end:sc.end})),
    output:outPath,
    ...(modelsDir?{modelsDir}:{}),
    ...(bundledModelsDir?{bundledModelsDir}:{}),
  },{
    signal,
    onProgress:ev=>onProgress?.({
      progress:0.20+0.03*Math.max(0,Math.min(1,Number(ev?.progress)||0)),
      label:ev?.label||'正在建立本地画面向量索引',
    }),
  });
  return outPath;
}

async function ensureClipIndex(project,scenes,cacheDir,{modelsDir,bundledModelsDir,signal,onProgress}={}){
  if(process.env.YINGXU_DISABLE_CLIP==='1'||!cacheDir||!project?.source?.path)return null;
  const virtualEntries=project.source?._virtualSources;
  if(Array.isArray(virtualEntries)&&virtualEntries.length){
    const entries=[];
    let sceneOffset=0;
    for(const entry of virtualEntries){
      const src=entry.source;
      const sourceScenes=(scenes||[]).filter(sc=>sc.sourceIndex===entry.index&&!sc.unindexed);
      if(!sourceScenes.length)continue; // Never build a CLIP index for an excluded episode.
      const fp=await a.fingerprint(src.path);
      const localScenes=sourceScenes
        .map((sc,id)=>({id,start:Math.max(0,sc.start-entry.offset),end:Math.max(0,sc.end-entry.offset)}));
      const idxPath=await ensureSingleSourceClipIndex({
        sourcePath:src.path,
        duration:src.duration,
        scenes:localScenes,
        fingerprint:fp,
        cacheDir,
        modelsDir,
        bundledModelsDir,
        signal,
        onProgress,
      });
      // The worker uses a compact local ordinal + synthetic offset. Map it back
      // to the actual global scene ID, which can contain holes from filtering.
      if(idxPath)entries.push({path:idxPath,offset:entry.offset,sourceIndex:entry.index,sceneOffset,sceneIds:sourceScenes.map(sc=>sc.id)});
      sceneOffset+=localScenes.length;
    }
    if(!entries.length)return null;
    return {indexes:entries,duration:Number(project.source.duration)||0,modelsDir,bundledModelsDir};
  }
  const fp=await a.fingerprint(project.source.path);
  const idxPath=await ensureSingleSourceClipIndex({
    sourcePath:project.source.path,
    duration:Number(project.source.duration)||0,
    scenes,
    fingerprint:fp,
    cacheDir,
    modelsDir,
    bundledModelsDir,
    signal,
    onProgress,
  });
  if(!idxPath)return null;
  return {
    indexes:[{path:idxPath,offset:0,sourceIndex:0,sceneOffset:0}],
    duration:Number(project.source.duration)||0,
    modelsDir,
    bundledModelsDir,
  };
}

function buildClipQueryText(group){
  if(typeof group?.clipQuery==='string'&&group.clipQuery.trim()){
    return group.clipQuery.trim().slice(0,96);
  }
  const clauses=(group?.rows||[]).map(r=>String(r?.text||'').trim()).filter(Boolean);
  const joined=clauses.join(' ').replace(/[“”"'()（）【】]/g,' ').replace(/\s+/g,' ').trim();
  return joined.slice(0,96);
}

async function rewriteClipQueries(groups,config,{cacheDir,signal,chatImpl=a.chat}={}){
  if(!Array.isArray(groups)||!groups.length||!config?.baseUrl||!config?.model)return;
  const items=groups.map((g,idx)=>({
    idx,
    text:(g.rows||[]).map(r=>r.text).join(' ').slice(0,120),
    context:String(g.context||'').slice(0,180),
  }));
  const key=crypto.createHash('sha1').update(JSON.stringify([2,config.baseUrl,config.model,items])).digest('hex');
  const cacheFile=cacheDir?path.join(cacheDir,`clip-queries-v2-${key}.json`):null;
  let mapping=null;
  if(cacheFile){
    try{
      const saved=JSON.parse(await fs.readFile(cacheFile,'utf8'));
      if(Array.isArray(saved?.queries)&&saved.queries.length===groups.length)mapping=saved.queries;
    }catch{}
  }
  if(!mapping){
    try{
      const res=await requestJson(chatImpl,config,[{
        role:'user',
        content:`将解说词转写成适合中文图像向量检索的可见人物、动作、地点、道具和表情。用上下文消解代词，但只寻找当前分句所描述的事件；不要把抽象心理、后续对白或未出现的事物当成可见事实。只返回紧凑 JSON：{"items":[{"id":0,"visual":"25字以内画面词"}]}\n待改写：${JSON.stringify(items.map(x=>({id:x.idx,text:x.text,context:x.context})))}`,
      }],{
        signal,
        maxTokens:2048,
        temperature:0.1,
        label:'转译视觉检索词',
        validate:value=>{
          if(!Array.isArray(value?.items))return undefined;
          const byId=new Map();
          for(const item of value.items){
            const id=integer(item?.id);
            if(id!==undefined&&id>=0&&id<groups.length&&typeof item?.visual==='string'&&item.visual.trim()){
              byId.set(id,item.visual.trim().slice(0,96));
            }
          }
          if(!byId.size)return undefined;
          return items.map(x=>byId.get(x.idx)||'');
        },
      });
      mapping=res;
      if(cacheFile){
        await fs.mkdir(cacheDir,{recursive:true});
        const tmp=cacheFile+'.tmp';
        await fs.writeFile(tmp,JSON.stringify({queries:mapping}),'utf8');
        await fs.rename(tmp,cacheFile);
      }
    }catch(error){
      if(signal?.aborted)throw error;
      return;
    }
  }
  if(Array.isArray(mapping)){
    groups.forEach((g,i)=>{
      if(typeof mapping[i]==='string'&&mapping[i].trim())g.clipQuery=mapping[i].trim();
    });
  }
}

async function queryGroupsWithClip(clipIndex,groups,{signal,topK=6,minSeparation=14}={}){
  if(!clipIndex?.indexes?.length||!Array.isArray(groups)||!groups.length)return null;
  const queries=groups.map(buildClipQueryText);
  const res=await a.worker({
    action:'clip_query',
    indexes:clipIndex.indexes,
    queries,
    topK,
    minSeparation,
    duration:clipIndex.duration,
    ...(clipIndex.modelsDir?{modelsDir:clipIndex.modelsDir}:{}),
    ...(clipIndex.bundledModelsDir?{bundledModelsDir:clipIndex.bundledModelsDir}:{}),
  },{signal});
  const sceneMap=new Map();
  for(const entry of clipIndex.indexes){
    if(Array.isArray(entry.sceneIds))entry.sceneIds.forEach((id,i)=>sceneMap.set(entry.sceneOffset+i,id));
  }
  const remap=id=>sceneMap.size?(sceneMap.get(Number(id))??null):Number(id);
  const matches=(Array.isArray(res?.matches)?res.matches:[]).map(hit=>{
    if(!hit||typeof hit!=='object')return {ranges:[],sceneScores:{}};
    const ranges=(hit.ranges||[]).map(h=>({...h,sceneId:remap(h.sceneId)})).filter(h=>Number.isInteger(h.sceneId));
    const sceneScores={};
    for(const [id,value] of Object.entries(hit.sceneScores||{})){
      const mapped=remap(id);
      if(Number.isInteger(mapped)&&Number.isFinite(value))sceneScores[mapped]=Math.max(sceneScores[mapped]??-Infinity,value);
    }
    return {ranges,sceneScores};
  });
  groups.forEach((group,i)=>{
    const hit=matches[i];
    if(!hit)return;
    group.clipHints=Array.isArray(hit.ranges)?hit.ranges:[];
    group.clipSceneScores=hit.sceneScores&&typeof hit.sceneScores==='object'?hit.sceneScores:{};
  });
  return matches;
}

module.exports={CLIP_INDEX_VERSION,indexFilePath,ensureClipIndex,buildClipQueryText,rewriteClipQueries,queryGroupsWithClip};
