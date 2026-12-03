// Local Chinese-CLIP visual keyframe index & fast text-to-shot recall.
const fs=require('node:fs/promises');
const path=require('node:path');
const a=require('./automation.cjs');

const CLIP_INDEX_VERSION=1;

function indexFilePath(cacheDir,fingerprint){
  return path.join(cacheDir,`clip-index-v${CLIP_INDEX_VERSION}-${fingerprint}.npz`);
}

async function ensureSingleSourceClipIndex({sourcePath,duration,scenes,fingerprint,cacheDir,modelsDir,bundledModelsDir,signal,onProgress}){
  if(!sourcePath||!Number.isFinite(duration)||duration<=0||!fingerprint)return null;
  try{
    const stat=await fs.stat(sourcePath);
    if(stat.size<65536)return null; // Skip tiny placeholder test files cleanly.
  }catch{return null;}
  const outPath=indexFilePath(cacheDir,fingerprint);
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
      const fp=await a.fingerprint(src.path);
      const localScenes=(scenes||[])
        .filter(sc=>sc.sourceIndex===entry.index)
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
      if(idxPath)entries.push({path:idxPath,offset:entry.offset,sourceIndex:entry.index,sceneOffset});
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
  const clauses=(group?.rows||[]).map(r=>String(r?.text||'').trim()).filter(Boolean);
  const joined=clauses.join(' ').replace(/[“”"'()（）【】]/g,' ').replace(/\s+/g,' ').trim();
  return joined.slice(0,96);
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
  const matches=Array.isArray(res?.matches)?res.matches:[];
  groups.forEach((group,i)=>{
    const hit=matches[i];
    if(!hit)return;
    group.clipHints=Array.isArray(hit.ranges)?hit.ranges:[];
    group.clipSceneScores=hit.sceneScores&&typeof hit.sceneScores==='object'?hit.sceneScores:{};
  });
  return matches;
}

module.exports={CLIP_INDEX_VERSION,indexFilePath,ensureClipIndex,buildClipQueryText,queryGroupsWithClip};
