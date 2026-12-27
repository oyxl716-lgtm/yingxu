const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const engine=require('./engine.cjs');
const automation=require('./automation.cjs');
const {concurrent}=require('./concurrent.cjs');
const {requestJson,integer}=require('./model-json.cjs');

const VIDEO_CHUNKS_VERSION=1;
const SCENE_CARDS_VERSION=2;
const PROBE_TTL_FAIL_MS=24*60*60*1000;

const sha1=value=>crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');

function formatClock(seconds){
  const s=Math.max(0,Math.round(Number(seconds)||0));
  const m=Math.floor(s/60),r=s%60;
  return `${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`;
}

function isGoogleOfficialHost(baseUrl){
  try{return new URL(baseUrl).hostname==='generativelanguage.googleapis.com';}
  catch{return false;}
}

async function isRealSourceFile(source){
  if(!source?.path)return false;
  try{
    const stat=await fs.stat(source.path);
    return stat.size>=65536;
  }catch{
    return false;
  }
}

function sceneCardsPath(cacheDir,fingerprint){
  return path.join(cacheDir,`scene-cards-v${SCENE_CARDS_VERSION}-${fingerprint}.json`);
}

async function loadSceneCards(cacheDir,fingerprint){
  if(!cacheDir||!fingerprint)return null;
  try{
    const data=JSON.parse(await fs.readFile(sceneCardsPath(cacheDir,fingerprint),'utf8'));
    if(data?.version===SCENE_CARDS_VERSION&&data?.fingerprint===fingerprint&&Array.isArray(data.scenes)&&data.scenes.length){
      return data;
    }
  }catch{}
  return null;
}

function resolveFfmpegFontOpt(){
  const candidates=['C:/Windows/Fonts/consola.ttf','C:/Windows/Fonts/arial.ttf'];
  for(const p of candidates){
    if(fsSync.existsSync(p)){
      return `fontfile='${p.replace(/:/g,'\\:')}':`;
    }
  }
  return '';
}

async function probeInlineVideoSupport({config,ffmpeg,cacheDir,signal,chatImpl=automation.chat}={}){
  if(process.env.YINGXU_DISABLE_VIDEO_CHUNKS==='1')return false;
  if(!ffmpeg||!config?.baseUrl||!config?.model||isGoogleOfficialHost(config.baseUrl))return false;
  if(cacheDir)await fs.mkdir(cacheDir,{recursive:true});
  const probeFile=cacheDir
    ?path.join(cacheDir,`video-relay-probe-v2-${sha1([config.baseUrl,config.model])}.json`)
    :null;
  if(probeFile){
    try{
      const saved=JSON.parse(await fs.readFile(probeFile,'utf8'));
      if(saved?.ok===true)return true;
      if(saved?.ok===false&&Date.now()-(saved.checkedAt||0)<PROBE_TTL_FAIL_MS)return false;
    }catch{}
  }
  let probeMp4=null;
  try{
    probeMp4=path.join(os.tmpdir(),`yx-vprobe-${Date.now()}-${Math.random().toString(16).slice(2)}.mp4`);
    await engine.run(ffmpeg,[
      '-hide_banner','-loglevel','error','-y',
      '-f','lavfi','-i','color=c=red:s=256x144:d=1.5:r=6',
      '-f','lavfi','-i','color=c=blue:s=256x144:d=1.5:r=6',
      '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map','[v]','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',
      probeMp4,
    ],{timeout:30000,signal});
    const b64=(await fs.readFile(probeMp4)).toString('base64');
    const reply=await chatImpl(config,[{
      role:'user',
      content:[
        {type:'text',text:'这个3秒测试视频前半段和后半段分别是什么纯色？如果看不到视频画面请只回复 NO_VIDEO；如果看到了请简短回答颜色顺序（例如：先红后蓝）。'},
        {type:'image_url',image_url:{url:`data:video/mp4;base64,${b64}`}},
      ],
    }],{signal,maxTokens:512,temperature:0});
    const text=String(reply||'');
    const ok=/红/.test(text)&&/蓝/.test(text)&&!/NO_VIDEO/i.test(text);
    const shouldPersistFail=/NO_VIDEO/i.test(text)||(/红|蓝|色|video/i.test(text)&&text.trim().length>=4);
    if(probeFile&&(ok||shouldPersistFail)){
      const tmp=probeFile+'.tmp';
      await fs.writeFile(tmp,JSON.stringify({ok,reply:text.slice(0,120),checkedAt:Date.now()}),'utf8');
      await fs.rename(tmp,probeFile);
    }
    return ok;
  }catch(error){
    if(signal?.aborted)throw error;
    if(probeFile){
      const tmp=probeFile+'.tmp';
      await fs.writeFile(tmp,JSON.stringify({ok:false,error:String(error?.message||'').slice(0,120),checkedAt:Date.now()}),'utf8').catch(()=>{});
      await fs.rename(tmp,probeFile).catch(()=>{});
    }
    return false;
  }finally{
    if(probeMp4)await fs.rm(probeMp4,{force:true}).catch(()=>{});
  }
}

async function prepareWatermarkedChunks(source,fingerprint,cacheDir,ffmpeg,{chunkSeconds=300,fps=1,width=360,crf=31,signal,onProgress}={}){
  if(!await isRealSourceFile(source)||!ffmpeg)return null;
  const duration=Number(source.duration)||0;
  if(duration<=0)return null;
  const chunkDir=path.join(cacheDir,`vchunks-v${VIDEO_CHUNKS_VERSION}-${fingerprint}`);
  const manifestPath=path.join(chunkDir,'manifest.json');
  try{
    const saved=JSON.parse(await fs.readFile(manifestPath,'utf8'));
    if(saved?.version===VIDEO_CHUNKS_VERSION&&saved.chunkSeconds===chunkSeconds&&saved.fps===fps&&saved.width===width&&Array.isArray(saved.chunks)&&saved.chunks.length){
      const checks=await Promise.all(saved.chunks.map(async c=>{try{const st=await fs.stat(c.file);return st.size>512;}catch{return false;}}));
      if(checks.every(Boolean))return saved.chunks;
    }
  }catch{}

  await fs.rm(chunkDir,{recursive:true,force:true}).catch(()=>{});
  await fs.mkdir(chunkDir,{recursive:true});
  onProgress?.({progress:0.06,label:'正在为原片编码带秒数水印的 1fps 视频切片（本地加速）'});

  const fontOpt=resolveFfmpegFontOpt();
  const vf=`fps=${fps},scale=${width}:-2,drawtext=${fontOpt}text='%{eif\\:t\\:d}s':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=4`;
  const gop=Math.max(10,Math.round(fps*30));
  const pattern=path.join(chunkDir,'seg_%03d.mp4');
  await engine.run(ffmpeg,[
    '-hide_banner','-loglevel','error','-y',
    '-i',source.path,
    '-vf',vf,
    '-an','-c:v','libx264','-preset','veryfast','-crf',String(crf),
    '-g',String(gop),
    '-force_key_frames',`expr:gte(t,n_forced*${chunkSeconds})`,
    '-f','segment','-segment_time',String(chunkSeconds),'-reset_timestamps','1',
    pattern,
  ],{timeout:Math.max(240000,Math.ceil(duration*1000)),signal});

  const names=(await fs.readdir(chunkDir)).filter(n=>n.startsWith('seg_')&&n.endsWith('.mp4')).sort();
  if(!names.length)throw new Error('未能生成视频切片，请检查原片文件是否完整。');
  const chunks=names.map((name,i)=>{
    const start=i*chunkSeconds;
    const end=Math.min(duration,(i+1)*chunkSeconds);
    return {
      index:i,
      start:Number(start.toFixed(1)),
      end:Number(Math.max(start+1,end).toFixed(1)),
      label:`${formatClock(start)} - ${formatClock(end)}`,
      file:path.join(chunkDir,name),
    };
  });
  const tmp=manifestPath+'.tmp';
  await fs.writeFile(tmp,JSON.stringify({version:VIDEO_CHUNKS_VERSION,chunkSeconds,fps,width,chunks}),'utf8');
  await fs.rename(tmp,manifestPath);
  return chunks;
}

async function ensureSourceScenes(source,fingerprint,cacheDir,ffmpeg,{workerImpl=automation.worker,signal,onProgress}={}){
  const cutFile=path.join(cacheDir,`scene-cuts-3-${fingerprint}.json`);
  try{
    const saved=JSON.parse(await fs.readFile(cutFile,'utf8'));
    if(Array.isArray(saved)&&saved.length)return saved;
  }catch{}
  if(!await isRealSourceFile(source)){
    try{
      const legacy=JSON.parse(await fs.readFile(path.join(cacheDir,`scene-cuts-2-${fingerprint}.json`),'utf8'));
      if(Array.isArray(legacy)&&legacy.length)return legacy;
    }catch{}
  }
  onProgress?.({progress:0.04,label:'正在检测原片物理切镜位置'});
  const result=await workerImpl({action:'scenes',path:source.path,duration:source.duration,ffmpeg},{signal});
  const scenes=(result?.scenes||[]).map((sc,i)=>({...sc,id:Number.isInteger(sc.id)?sc.id:i}));
  if(scenes.length){
    const tmp=cutFile+'.tmp';
    await fs.writeFile(tmp,JSON.stringify(scenes),'utf8');
    await fs.rename(tmp,cutFile);
  }
  return scenes;
}

function buildShotInputList(scenesInChunk,segs){
  return scenesInChunk.map(sc=>{
    const line=(segs||[])
      .filter(r=>r.end>sc.start&&r.start<sc.end)
      .map(r=>r.text)
      .join('')
      .trim()
      .slice(0,40);
    return {
      id:sc.id,
      s:Number(sc.start.toFixed(1)),
      e:Number(sc.end.toFixed(1)),
      w:`${Math.round(sc.start)}s~${Math.round(sc.end)}s`,
      ...(line?{d:line}:{}),
    };
  });
}

async function requestChunkBatch({chunk,totalChunks,shotsBatch,dialogueSegs,cleanBg,needSummary,b64,config,signal,chatImpl}){
  const shotsInput=buildShotInputList(shotsBatch,dialogueSegs);
  const validIds=new Set(shotsBatch.map(sc=>sc.id));
  const dialogueText=(dialogueSegs||[])
    .filter(s=>needSummary||shotsBatch.some(b=>s.end>=b.start-5&&s.start<=b.end+5))
    .map(s=>`[${formatClock(s.start)}/${Math.round(s.start)}s] ${s.text}`)
    .join('\n')
    .slice(0,needSummary?5000:3000);
  const summaryRule=needSummary
    ?`"summary":"本段按时间顺序列出的详细剧情实景记录（350~600字，标注[分:秒]，写清场所、出场人物、关键动作、核心道具及对白冲突，严禁把台词提到却没出现在画面里的地点写成当前场景）",`
    :'';
  const prompt=[
    `这是原片第 ${chunk.index+1}/${totalChunks} 段连续 1fps 视频（${chunk.label}，即原片 ${Math.round(chunk.start)}s 至 ${Math.round(chunk.end)}s）。画面左上角黑框白字始终印着真实原片秒数（例如 165s），请以此秒数严格核对事件。`,
    cleanBg?`【已知人物/背景参考（帮助准确人名对应，场景地点仍须以视频实际画面为准）】\n${cleanBg.slice(0,2000)}`:'',
    `请结合下方参考对白与物理切镜列表，只返回一个严格 JSON 对象（字符串内不要使用未转义双引号，禁止 Markdown 围栏或解释文字）：
{${summaryRule}"shots":[{"id":0,"description":"不超过35字的可见画面（场所+人物+动作/道具）","people":["人物"],"actions":["动作"],"setting":"室外白天/室外夜晚/室内办公室/室内暗室/会场/戏台"}]}
要求：
1. shots 请覆盖本次物理镜头列表中的每个编号 id；
2. 每条 shot 必须核对视频左上角黑框白字秒数水印与列表中 w/s/e 的秒数是否一致！只能描述确实发生在 s 到 e 这几秒画面里的场所、人物与动作，严禁将前一个或后一个镜头的文字顺延错位套到当前编号；
3. 若画面是“室内办公桌/台灯/递文件汇报”却听到人物聊遇袭或战况，description 与 setting 必须如实写“室内办公室/汇报”，绝不能写成“室外开枪遇袭”。`,
    shotsInput.length?`本次需标注物理镜头（共 ${shotsInput.length} 个）：\n${JSON.stringify(shotsInput)}`:'',
    dialogueText?`参考对白：\n${dialogueText}`:'',
  ].filter(Boolean).join('\n\n');

  const parsed=await requestJson(chatImpl,config,[{
    role:'user',
    content:[
      {type:'text',text:prompt},
      {type:'image_url',image_url:{url:`data:video/mp4;base64,${b64}`}},
    ],
  }],{
    signal,
    maxTokens:8192,
    temperature:0.15,
    label:`连续视频分析（${chunk.index+1}/${totalChunks}）`,
    validate:value=>{
      if(needSummary&&(typeof value?.summary!=='string'||!value.summary.trim()))return undefined;
      if(shotsBatch.length&&(!Array.isArray(value?.shots)||value.shots.length<Math.max(1,Math.floor(shotsBatch.length*0.4))))return undefined;
      return value;
    },
  });

  const shots=[];
  for(const item of (parsed.shots||[])){
    const id=integer(item?.id);
    if(id===undefined||!validIds.has(id)||typeof item?.description!=='string'||!item.description.trim())continue;
    shots.push({
      id,
      description:item.description.trim().slice(0,200),
      people:Array.isArray(item.people)?item.people.map(v=>String(v).slice(0,40)).slice(0,6):[],
      actions:Array.isArray(item.actions)?item.actions.map(v=>String(v).slice(0,40)).slice(0,6):[],
      setting:typeof item.setting==='string'?item.setting.trim().slice(0,40):'',
    });
  }
  return {summary:typeof parsed.summary==='string'?parsed.summary.trim():'',shots};
}

async function analyzeChunkShots({chunk,totalChunks,scenesInChunk,dialogueInChunk,backgroundNotes,config,cacheDir,cacheKey,force,signal,chatImpl}){
  const chunkFile=path.join(cacheDir,`writer-vchunk-${cacheKey}-${chunk.index}.json`);
  if(!force){
    try{
      const saved=JSON.parse(await fs.readFile(chunkFile,'utf8'));
      if(saved&&typeof saved.summary==='string'&&saved.summary.trim()&&Array.isArray(saved.shots)){
        require('./usage-ledger.cjs').cacheHit();return {...saved,fromCache:true};
      }
    }catch{}
  }
  const b64=(await fs.readFile(chunk.file)).toString('base64');
  const cleanBg=String(backgroundNotes||'').trim();

  async function runBatch(batch,needSummary){
    try{
      return await requestChunkBatch({
        chunk,totalChunks,shotsBatch:batch,
        dialogueSegs:dialogueInChunk,
        cleanBg,needSummary,b64,config,signal,chatImpl,
      });
    }catch(error){
      if(error?.name!=='ModelJsonError'&&error?.constructor?.name!=='ModelJsonError')throw error;
      if(batch.length<=8){
        if(needSummary){
          return await requestChunkBatch({chunk,totalChunks,shotsBatch:[],dialogueSegs:dialogueInChunk,cleanBg,needSummary:true,b64,config,signal,chatImpl});
        }
        return {summary:'',shots:[]};
      }
      const mid=Math.ceil(batch.length/2);
      const first=await runBatch(batch.slice(0,mid),needSummary);
      const second=await runBatch(batch.slice(mid),false);
      return {summary:first.summary||second.summary,shots:[...first.shots,...second.shots]};
    }
  }

  // Keep per-request shot batches compact (<=20) so descriptions stay locked to screen timestamps.
  const {summary,shots}=await (async()=>{
    const full=scenesInChunk;
    const BATCH_MAX=20;
    if(full.length<=BATCH_MAX){
      return await runBatch(full,true);
    }
    let chunkSummary='';
    const allShots=[];
    for(let i=0;i<full.length;i+=BATCH_MAX){
      const part=await runBatch(full.slice(i,i+BATCH_MAX),i===0);
      if(!chunkSummary&&part.summary)chunkSummary=part.summary;
      allShots.push(...(part.shots||[]));
    }
    return {summary:chunkSummary,shots:allShots};
  })();

  const shotMap=new Map();
  for(const sh of shots)shotMap.set(sh.id,sh);
  const entry={
    start:chunk.start,
    end:chunk.end,
    label:chunk.label,
    summary:summary||`${chunk.label} 原片片段`,
    shots:[...shotMap.values()].sort((a,b)=>a.id-b.id),
    fromCache:false,
  };
  const tmp=chunkFile+'.tmp';
  await fs.writeFile(tmp,JSON.stringify({start:entry.start,end:entry.end,label:entry.label,summary:entry.summary,shots:entry.shots}),'utf8');
  await fs.rename(tmp,chunkFile);
  return entry;
}

async function indexSourceWithVideoChunks({source,fingerprint,analysis,backgroundNotes='',config,cacheDir,ffmpeg,force=false,signal,onProgress,chatImpl=automation.chat,workerImpl=automation.worker}){
  const scenes=await ensureSourceScenes(source,fingerprint,cacheDir,ffmpeg,{workerImpl,signal,onProgress});
  const chunks=await prepareWatermarkedChunks(source,fingerprint,cacheDir,ffmpeg,{chunkSeconds:300,fps:1,width:360,crf:31,signal,onProgress});
  if(!chunks?.length)throw new Error('未能准备视频分析切片。');
  const cleanBg=String(backgroundNotes||'').trim();
  const bgHash=cleanBg?sha1(cleanBg).slice(0,12):'';
  const cacheKey=sha1([VIDEO_CHUNKS_VERSION,SCENE_CARDS_VERSION,fingerprint,config.baseUrl,config.model,bgHash]);
  const segs=analysis?.segments||[];
  let done=0;
  const chunkResults=await concurrent(chunks,async chunk=>{
    const scenesInChunk=scenes.filter(sc=>sc.end>chunk.start+0.1&&sc.start<chunk.end-0.1);
    const dialogueInChunk=segs.filter(s=>s.end>=chunk.start-5&&s.start<=chunk.end+5);
    const res=await analyzeChunkShots({
      chunk,
      totalChunks:chunks.length,
      scenesInChunk,
      dialogueInChunk,
      backgroundNotes:cleanBg,
      config,
      cacheDir,
      cacheKey,
      force,
      signal,
      chatImpl,
    });
    done++;
    onProgress?.({progress:0.15+0.72*(done/chunks.length),label:`视频连续观看与逐镜建库（${done} / ${chunks.length} 段）`});
    return res;
  },{signal,state:{limit:2},maxWorkers:2});

  const cardById=new Map();
  for(const cr of chunkResults){
    for(const sh of (cr.shots||[]))cardById.set(sh.id,sh);
  }
  const mergedScenes=scenes.map(sc=>{
    const card=cardById.get(sc.id);
    return card
      ?{...sc,description:card.description,people:card.people,actions:card.actions,setting:card.setting}
      :sc;
  });

  const cardsOut=sceneCardsPath(cacheDir,fingerprint);
  const tmpCards=cardsOut+'.tmp';
  await fs.writeFile(tmpCards,JSON.stringify({
    version:SCENE_CARDS_VERSION,
    fingerprint,
    model:config.model,
    createdAt:Date.now(),
    scenes:mergedScenes,
  }),'utf8');
  await fs.rename(tmpCards,cardsOut);

  return {
    chapters:chunkResults.map(c=>({start:c.start,end:c.end,label:c.label,summary:c.summary})),
    scenes:mergedScenes,
    fromCache:chunkResults.every(c=>c.fromCache),
  };
}

async function encodeRangeVideoClip(source,start,end,cacheDir,ffmpeg,{fps=2,width=480,crf=28,signal}={}){
  if(!await isRealSourceFile(source)||!ffmpeg)return null;
  const duration=Number(source.duration)||0;
  const safeStart=Math.max(0,Math.min(Math.max(0,duration-0.5),Number(start)||0));
  const safeEnd=Math.min(duration,Math.max(safeStart+0.8,Number(end)||safeStart+10));
  const len=Number((safeEnd-safeStart).toFixed(2));
  if(len<=0||len>120)return null;
  await fs.mkdir(cacheDir,{recursive:true});
  const clipKey=sha1([source.path,source.size||0,Number(safeStart.toFixed(1)),Number(safeEnd.toFixed(1)),fps,width,crf]);
  const outFile=path.join(cacheDir,`vrange-v1-${clipKey}.mp4`);
  try{
    const st=await fs.stat(outFile);
    if(st.size>512)return {type:'image_url',image_url:{url:`data:video/mp4;base64,${(await fs.readFile(outFile)).toString('base64')}`}};
  }catch{}

  const coarse=Math.max(0,safeStart-3);
  const fine=Number((safeStart-coarse).toFixed(3));
  const fontOpt=resolveFfmpegFontOpt();
  const vf=`fps=${fps},scale=${width}:-2,drawtext=${fontOpt}text='%{eif\\:t+${safeStart.toFixed(2)}\\:d}s':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=4`;
  const tmpOut=`${outFile}.tmp.mp4`;
  try{
    await engine.run(ffmpeg,[
      '-hide_banner','-loglevel','error','-y',
      '-ss',String(coarse),'-i',source.path,
      '-ss',String(fine),'-t',String(len),
      '-vf',vf,
      '-an','-c:v','libx264','-preset','veryfast','-crf',String(crf),'-movflags','+faststart',
      tmpOut,
    ],{timeout:60000,signal});
    await fs.rename(tmpOut,outFile);
    const b64=(await fs.readFile(outFile)).toString('base64');
    return {type:'image_url',image_url:{url:`data:video/mp4;base64,${b64}`}};
  }catch(error){
    await fs.rm(tmpOut,{force:true}).catch(()=>{});
    if(signal?.aborted)throw error;
    return null;
  }
}

module.exports={
  VIDEO_CHUNKS_VERSION,
  SCENE_CARDS_VERSION,
  isRealSourceFile,
  sceneCardsPath,
  loadSceneCards,
  probeInlineVideoSupport,
  prepareWatermarkedChunks,
  ensureSourceScenes,
  indexSourceWithVideoChunks,
  encodeRangeVideoClip,
};
