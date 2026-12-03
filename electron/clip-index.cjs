// Local Chinese-CLIP visual keyframe index & fast text-to-shot recall.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const a=require('./automation.cjs');
const {requestJson,integer}=require('./model-json.cjs');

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
  const key=crypto.createHash('sha1').update(JSON.stringify([1,config.model,items.map(x=>x.text)])).digest('hex');
  const cacheFile=cacheDir?path.join(cacheDir,`clip-queries-v1-${key}.json`):null;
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
        content:`把下面的解说词改写成适合在画面图像向量库（CLIP）里搜图的具体视觉画面关键词（只保留看得见的人物/人群/地点/天气/车辆/动作/道具，去掉“没想到、从一开始就不太平”等抽象修辞；例如“周恩来赴印尼参会”→“机场停机坪飞机代表团走下舷梯”；“枪声一响，工作人员围上来死死护住”→“室外道路持枪狙击警卫扑上围拢掩护人员”）。只返回紧凑 JSON：{"items":[{"id":0,"visual":"25字以内画面词"}]}\n待改写：${JSON.stringify(items.map(x=>({id:x.idx,text:x.text})))}`,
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
  const matches=Array.isArray(res?.matches)?res.matches:[];
  groups.forEach((group,i)=>{
    const hit=matches[i];
    if(!hit)return;
    group.clipHints=Array.isArray(hit.ranges)?hit.ranges:[];
    group.clipSceneScores=hit.sceneScores&&typeof hit.sceneScores==='object'?hit.sceneScores:{};
  });
  return matches;
}

module.exports={CLIP_INDEX_VERSION,indexFilePath,ensureClipIndex,buildClipQueryText,rewriteClipQueries,queryGroupsWithClip};
