const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const engine=require('./engine.cjs');
const defaultPoster=engine.poster;
const automation=require('./automation.cjs');
const {concurrent}=require('./concurrent.cjs');
const {samePath}=require('./multi-source.cjs');
const videoChunks=require('./video-chunks.cjs');

const INDEX_VERSION=4;

const FORMAT_CONTRACT=`
【最终输出格式硬性规范 — 必须严格遵守】
1. 只输出可直接使用的中文解说文案正文，绝对不要输出 JSON、Markdown 标题（#）、加粗星号（**）、列表编号、代码块（\`\`\`）或时间戳括号说明。
2. 当需要穿插原片人物真实台词时，必须使用以下固定结构：
原画：

说话人：“原片真实台词”

（如同一场连续有多句人物对白，换行继续写 说话人：“台词”；不要写多余解释。）
3. 旁白段落紧接其后，正常分段书写（不要加“旁白：”前缀，不要用引号整行包住旁白）。
4. 原画台词必须严守“实录原话”原则：优先一字不差摘录下方【原片对白时间索引】中的真实原句（如索引中有明显同音错字，可结合上下文和画面底部硬字幕修正错别字），绝不允许自己概括、脑补或改写成角色并未说出口的话标为“原画：”；如果不确定某句话原片是否真的说过，就写成普通旁白描述，不要硬插“原画：”。`.trim();

function isGoogleOfficial(baseUrl){
  try{return new URL(baseUrl).hostname==='generativelanguage.googleapis.com';}
  catch{return false;}
}
function compatibleConfig(config){return isGoogleOfficial(config?.baseUrl)?{...config,baseUrl:'https://generativelanguage.googleapis.com/v1beta/openai'}:config;}

function stripFences(text){
  const raw=String(text||'').trim();
  const match=/^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n([\s\S]*?)\s*```$/.exec(raw);
  return (match?match[1]:raw).trim();
}

function extractWordCountSpec(text=''){
  const src=String(text||'');
  for(const m of src.matchAll(/(\d{3,5})\s*[~～\-—到至]\s*(\d{3,5})\s*字/g)){
    const min=Number(m[1]),max=Number(m[2]);
    if(min>=300&&max>=min&&max<=20000)return {label:`${min}-${max}`,min,max};
  }
  const hits=[];
  for(const m of src.matchAll(/(?:目标|旁白|总字数|字数|每集|单集|一篇|控制在|约|写到|写足|保持在|大约|大概|不少于|至少)?\s*(\d{3,5})\s*字/g)){
    const n=Number(m[1]);
    if(n>=300&&n<=20000)hits.push({n,explicit:m[0].trim().length>String(m[1]).length+1});
  }
  if(!hits.length)return null;
  const preferred=hits.find(h=>h.explicit&&h.n>=400)||hits.filter(h=>h.n>=400).sort((a,b)=>b.n-a.n)[0]||hits[0];
  return {label:String(preferred.n),min:Math.round(preferred.n*0.95),max:Math.round(preferred.n*1.1)};
}

function resolveEffectiveWordCount({userPrompt='',wordCount='',latestUserMessage=''}){
  const chatSpec=extractWordCountSpec(latestUserMessage);
  if(chatSpec)return {...chatSpec,origin:'chat'};
  const promptSpec=extractWordCountSpec(String(userPrompt||'').split('${narration_word_count}').join(''));
  if(promptSpec)return {...promptSpec,origin:'prompt'};
  const cleanCount=String(wordCount||'').trim();
  if(cleanCount){
    const settingSpec=extractWordCountSpec(`${cleanCount}字`);
    if(settingSpec)return {...settingSpec,origin:'setting'};
  }
  return null;
}

function applyTemplatePlaceholders(userPrompt,{subtitles='',plot='',dramaName='',wordCount=''}){
  let text=String(userPrompt||'').trim();
  const cleanCount=String(wordCount||'').trim();
  const hasPromptCount=Boolean(extractWordCountSpec(text.split('${narration_word_count}').join('')));
  const countText=cleanCount?`${cleanCount} 字`:'根据原片内容合理控制篇幅';
  const replacements={
    '${creative_requirements}':'',
    '${locked_copy_rule}':'保留关键剧情与人物原声对白节点。',
    '${drama_name}':dramaName||'影视作品',
    '${drama_genre}':'剧情',
    '${narration_language}':'中文',
    '${narration_word_count}':countText,
    '${opening_rule}':'开场直接用冲突、悬念或最有冲击力的原片对白/画面抓人。',
    '${subtitle_content}':subtitles||'(暂无字幕索引，请结合视频画面理解剧情)',
    '${plot_analysis}':plot||'(请直接依据视频画面与对白梳理剧情)',
  };
  let hasSub=text.includes('${subtitle_content}');
  let hasPlot=text.includes('${plot_analysis}');
  let hasCount=text.includes('${narration_word_count}');
  for(const [token,value] of Object.entries(replacements)){
    text=text.split(token).join(value);
  }
  const extra=[];
  if(!hasPlot&&plot)extra.push(`【视频剧情与画面脉络整理】\n${plot}`);
  if(!hasSub&&subtitles)extra.push(`【原片对白时间索引（可供挑选“原画：”真实台词参考）】\n${subtitles}`);
  if(!hasCount&&!hasPromptCount&&cleanCount){
    extra.push(`【篇幅字数要求】\n纯解说旁白正文（不含“原画：”角色台词）目标总字数约 ${cleanCount} 字（允许上下浮动 10%）。请写足故事前因后果与人物博弈，不要草草几句带过结尾。`);
  }
  return [text,...extra,FORMAT_CONTRACT].filter(Boolean).join('\n\n');
}

function formatDialogueIndex(analysis,maxChars=24000){
  const segs=analysis?.segments||[];
  if(!segs.length)return '';
  const lines=[];
  for(const s of segs){
    if(!s.text)continue;
    const mm=String(Math.floor(s.start/60)).padStart(2,'0');
    const ss=String(Math.floor(s.start%60)).padStart(2,'0');
    lines.push(`[${mm}:${ss}] ${s.text}`);
  }
  return lines.join('\n').slice(0,maxChars);
}

function findAnalysisForSource(src,analysis,analysesByPath){
  if(Array.isArray(analysesByPath)){
    const hit=analysesByPath.find(item=>samePath(item?.path,src?.path));
    if(hit)return hit;
  }else if(analysesByPath&&typeof analysesByPath==='object'){
    for(const [k,v] of Object.entries(analysesByPath)){
      if(samePath(k,src?.path)||samePath(v?.path,src?.path))return v;
    }
  }
  return analysis||null;
}

function formatMultiDialogueIndex(sources,analysis,analysesByPath,maxChars=24000){
  if(!Array.isArray(sources)||sources.length<=1){
    return formatDialogueIndex(findAnalysisForSource(sources?.[0],analysis,analysesByPath),maxChars);
  }
  const perLimit=Math.max(2000,Math.floor(maxChars/sources.length));
  const sections=[];
  for(const [i,src] of sources.entries()){
    const item=findAnalysisForSource(src,null,analysesByPath);
    const body=formatDialogueIndex(item,perLimit);
    if(body){
      sections.push(`=== 视频 ${i+1}《${path.parse(src.name).name}》（${formatClock(src.duration)}）对白 ===\n${body}`);
    }
  }
  if(!sections.length&&analysis?.segments?.length){
    return formatDialogueIndex(analysis,maxChars);
  }
  return sections.join('\n\n').slice(0,maxChars);
}

function formatClock(seconds){
  const s=Math.max(0,Math.floor(Number(seconds)||0));
  return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`;
}

async function prepareLightweightVideo(source,cacheDir,ffmpeg,{signal,onProgress}={}){
  await fs.mkdir(cacheDir,{recursive:true});
  const key=crypto.createHash('sha1').update(`lite-v1:${source.path}:${source.size}:${source.mtimeMs||0}`).digest('hex');
  const outFile=path.join(cacheDir,`analysis-lite-${key}.mp4`);
  try{
    const st=await fs.stat(outFile);
    if(st.size>1024)return outFile;
  }catch{}
  onProgress?.({progress:0.06,label:'正在压缩轻量版原片用于视频分析（不改动原片）'});
  const args=['-hide_banner','-loglevel','error','-y','-i',source.path,
    '-vf',"scale='min(854,iw)':-2,fps=2",
    '-c:v','libx264','-preset','veryfast','-crf','31','-pix_fmt','yuv420p',
    ...(source.hasAudio?['-c:a','aac','-ac','1','-b:a','48k']:['-an']),
    '-movflags','+faststart',outFile];
  try{
    await engine.run(ffmpeg,args,{timeout:Math.max(240000,Math.ceil(source.duration*1000)),signal});
  }catch(error){
    await fs.rm(outFile,{force:true}).catch(()=>{});
    throw error;
  }
  return outFile;
}

async function uploadGoogleVideo(filePath,apiKey,{fetchImpl=fetch,signal,onProgress}={}){
  const stat=await fs.stat(filePath);
  const startRes=await fetchImpl('https://generativelanguage.googleapis.com/upload/v1beta/files',{
    method:'POST',
    headers:{
      'X-goog-api-key':apiKey,
      'X-Goog-Upload-Protocol':'resumable',
      'X-Goog-Upload-Command':'start',
      'X-Goog-Upload-Header-Content-Length':String(stat.size),
      'X-Goog-Upload-Header-Content-Type':'video/mp4',
      'Content-Type':'application/json',
    },
    body:JSON.stringify({file:{display_name:path.basename(filePath)}}),
    signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(30000)]),
  });
  if(!startRes.ok)throw new Error(`初始化视频上传失败（HTTP ${startRes.status}）`);
  const uploadUrl=startRes.headers.get('x-goog-upload-url');
  if(!uploadUrl)throw new Error('Google File API 未返回上传地址。');

  onProgress?.({progress:0.25,label:`正在上传分析版原片（${(stat.size/1e6).toFixed(1)} MB）`});
  const body=fsSync.createReadStream(filePath);
  const uploadRes=await fetchImpl(uploadUrl,{
    method:'POST',
    duplex:'half',
    headers:{
      'Content-Length':String(stat.size),
      'X-Goog-Upload-Offset':'0',
      'X-Goog-Upload-Command':'upload, finalize',
    },
    body,
    signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(300000)]),
  });
  if(!uploadRes.ok)throw new Error(`上传视频失败（HTTP ${uploadRes.status}）：${(await uploadRes.text()).slice(0,200)}`);
  let fileInfo=(await uploadRes.json())?.file;
  if(!fileInfo?.name)throw new Error('视频上传返回信息不完整。');

  for(let i=0;i<60;i++){
    if(fileInfo.state==='ACTIVE')return fileInfo;
    if(fileInfo.state==='FAILED')throw new Error('Google 视频预处理失败，请重试或换个格式的原片。');
    signal?.throwIfAborted();
    onProgress?.({progress:Math.min(0.65,0.4+i*0.008),label:'等待模型解析视频帧与音轨…'});
    await require('node:timers/promises').setTimeout(2500,undefined,{signal});
    const check=await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}`,{
      headers:{'X-goog-api-key':apiKey},
      signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(20000)]),
    });
    if(check.ok)fileInfo=await check.json();
  }
  throw new Error('等待 Google 解析视频超时。');
}

async function generateWithGoogleVideo({source,sources,analysis,analysesByPath,backgroundNotes='',config,userPrompt,wordCount='',cacheDir,ffmpeg,signal,onProgress,fetchImpl=fetch}){
  const list=Array.isArray(sources)&&sources.length?sources:[source];
  const uploadedList=[];
  try{
    const videoParts=[];
    for(const [vi,src] of list.entries()){
      const liteFile=await prepareLightweightVideo(src,cacheDir,ffmpeg,{
        signal,
        onProgress:ev=>onProgress?.({...ev,progress:(vi+Math.min(0.6,ev.progress||0))/list.length*0.7,label:list.length>1?`[${vi+1}/${list.length} ${src.name}] ${ev.label}`:ev.label}),
      });
      const uploaded=await uploadGoogleVideo(liteFile,config.apiKey,{
        fetchImpl,
        signal,
        onProgress:ev=>onProgress?.({...ev,progress:(vi+Math.max(0.2,ev.progress||0))/list.length*0.7,label:list.length>1?`[${vi+1}/${list.length} ${src.name}] ${ev.label}`:ev.label}),
      });
      uploadedList.push(uploaded);
      if(list.length>1)videoParts.push({text:`以下是第 ${vi+1} 个视频《${path.parse(src.name).name}》（时长 ${formatClock(src.duration)}）：`});
      videoParts.push({file_data:{mime_type:'video/mp4',file_uri:uploaded.uri}});
    }
    onProgress?.({progress:0.72,label:`正在由 ${config.model} 观看全部原片并创作文案`});
    const subtitles=formatMultiDialogueIndex(list,analysis,analysesByPath);
    const dramaName=list.map(s=>path.parse(s.name).name).join(' / ');
    const cleanBg=String(backgroundNotes||'').trim();
    const plot=cleanBg?`【用户补充人物与背景资料（核对人名与场所请以此为参考）】\n${cleanBg}`:'';
    const prompt=applyTemplatePlaceholders(userPrompt,{plot,subtitles,dramaName,wordCount});
    const data=await require('./usage-ledger.cjs').trackNative(config,async()=>{const res=await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`,{
      method:'POST',
      headers:{'Content-Type':'application/json','X-goog-api-key':config.apiKey},
      body:JSON.stringify({
        contents:[{parts:[
          ...videoParts,
          {text:prompt},
        ]}],
        generationConfig:{temperature:0.5,maxOutputTokens:8192},
      }),
      signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(240000)]),
    });
    if(!res.ok)throw new Error(`模型生成文案失败（HTTP ${res.status}）：${(await res.text()).slice(0,220)}`);
    return res.json();});
    const parts=data?.candidates?.[0]?.content?.parts||[];
    const text=parts.filter(p=>typeof p.text==='string').map(p=>p.text).join('\n').trim();
    if(!text)throw new Error('模型未返回有效文案内容。');
    onProgress?.({progress:1,label:'文案创作完成'});
    return {text:stripFences(text),mode:'google-video'};
  }finally{
    for(const uploaded of uploadedList){
      if(uploaded?.name){
        fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${uploaded.name}`,{
          method:'DELETE',headers:{'X-goog-api-key':config.apiKey},
        }).catch(()=>{});
      }
    }
  }
}

async function generateWithOpenAiFrames({source,sources,analysis,analysesByPath,backgroundNotes='',config,writerConfig,userPrompt,wordCount='',cacheDir,ffmpeg,signal,onProgress,indexMode='fine',chatImpl=automation.chat,workerImpl=automation.worker,fetchImpl=fetch}){
  const list=Array.isArray(sources)&&sources.length?sources:[source];
  const indexed=await indexSources({
    source:list[0],
    sources:list,
    analysis,
    analysesByPath,
    backgroundNotes,
    config,
    cacheDir,
    ffmpeg,
    force:false,
    indexMode,
    signal,
    onProgress:ev=>onProgress?.({...ev,progress:Math.min(0.72,(ev.progress||0)*0.72)}),
    chatImpl,
    workerImpl,
    fetchImpl,
  });

  const finalConfig=writerConfig||config;
  onProgress?.({progress:0.75,label:`正在由 ${finalConfig.model} 统稿撰写解说文案`});
  const chapterPlot=formatChapterIndexText({sourceIndex:indexed,sources:list});
  const cleanBg=String(backgroundNotes||'').trim();
  const plot=[
    cleanBg?`【用户补充人物与背景资料（涉及称呼/前情请优先核对）】\n${cleanBg}`:'',
    indexed.overview?`【全片人物关系、故事主线与爆点总览】\n${indexed.overview}`:'',
    chapterPlot?`【各时段实景画面与对白记录】\n${chapterPlot}`:'',
  ].filter(Boolean).join('\n\n');
  const subtitles=formatMultiDialogueIndex(list,analysis,analysesByPath);
  const dramaName=list.map(s=>path.parse(s.name).name).join(' / ');
  const prompt=applyTemplatePlaceholders(userPrompt,{plot,subtitles,dramaName,wordCount});
  let attemptStart=Date.now();
  let sawDelta=false,lastEmit=0,retryTag='';
  const waitTimer=setInterval(()=>{
    if(sawDelta)return;
    const sec=Math.max(1,Math.floor((Date.now()-attemptStart)/1000));
    onProgress?.({
      progress:Math.min(0.835,0.75+(1-Math.exp(-sec/60))*0.085),
      label:`正在由 ${finalConfig.model} 思考撰写${retryTag}（已等待 ${sec}s）`,
    });
  },2000);
  waitTimer.unref?.();
  let finalText;
  try{
    finalText=await chatImpl(finalConfig,[{role:'user',content:prompt}],{
      signal,
      stream:true,
      maxTokens:32768,
      onDelta:({totalChars,reasoningChars})=>{
        sawDelta=true;
        const now=Date.now();
        if(now-lastEmit<250&&totalChars<20)return;
        lastEmit=now;
        if(totalChars>0){
          onProgress?.({progress:0.84+0.14*(1-Math.exp(-totalChars/1800)),label:`${finalConfig.model} 正在写入文案（已生成 ${totalChars} 字）`});
        }else if(reasoningChars>0){
          onProgress?.({progress:0.78+0.06*(1-Math.exp(-reasoningChars/2500)),label:`${finalConfig.model} 正在构思文案（已推理 ${reasoningChars} 字）`});
        }
      },
      onRetry:({attempt,fallbackNonStream})=>{
        sawDelta=false;
        attemptStart=Date.now();
        retryTag=fallbackNonStream?' · 已切常规重试':` · 第${attempt+1}次重试`;
        onProgress?.({progress:0.75,label:`${finalConfig.model} 响应较慢或波动，正在第 ${attempt+1} 次重试…`});
      },
    });
  }finally{
    clearInterval(waitTimer);
  }
  onProgress?.({progress:1,label:'文案创作完成'});
  return {text:stripFences(finalText),mode:'openai-frames',sourceIndex:indexed};
}

async function generateScript(options){
  const {source,sources,config,userPrompt}=options;
  const list=Array.isArray(sources)&&sources.length?sources:(source?.path?[source]:[]);
  if(!list.length||!list[0]?.path)throw new Error('请先上传或导入原片。');
  if(!config?.baseUrl||!config?.model)throw new Error('请先在「模型配置」填写服务地址和模型名称。');
  if(!String(userPrompt||'').trim())throw new Error('请先填写或选择一条创作提示词。');
  if(options.indexMode!=='normal'&&isGoogleOfficial(config.baseUrl)&&config.apiKey){
    return generateWithGoogleVideo({...options,sources:list,source:list[0]});
  }
  return generateWithOpenAiFrames({...options,config:compatibleConfig(config),writerConfig:compatibleConfig(options.writerConfig),sources:list,source:list[0]});
}

async function resolveFingerprint(source){
  try{return await automation.fingerprint(source.path);}
  catch{return `${source.path}:${source.size||0}:${source.mtimeMs||0}`;}
}

async function buildVisualSheet(source,times,cacheDir,{signal,workerImpl=automation.worker}){
  const frames=times.map(t=>({time:t,label:formatClock(t)}));
  const directKey=crypto.createHash('sha1').update(JSON.stringify([INDEX_VERSION,source.path,source.size||0,source.mtimeMs||0,times.map(t=>Number(t.toFixed(3)))])).digest('hex');
  const directPath=path.join(cacheDir,`writer-sheet-v3-${directKey}.jpg`);
  if(engine.poster===defaultPoster&&frames.length>=2&&source.path){
    let exists=false;
    try{await fs.access(directPath);exists=true;}catch{}
    if(!exists){
      try{
        await workerImpl({action:'sheet',videoPath:source.path,frames,output:directPath},{signal});
        exists=true;
      }catch(err){
        if(signal?.aborted||err?.message==='已取消任务')throw err;
      }
    }
    if(exists){
      return {type:'image_url',image_url:{url:'data:image/jpeg;base64,'+(await fs.readFile(directPath)).toString('base64')}};
    }
  }
  const posterFrames=[];
  for(const t of times){
    const img=await engine.poster(source,t,cacheDir,signal,480);
    posterFrames.push({path:img,label:formatClock(t)});
  }
  const sheetPath=path.join(cacheDir,`writer-sheet-${crypto.createHash('sha1').update(JSON.stringify(posterFrames)).digest('hex')}.jpg`);
  try{await fs.access(sheetPath);}catch{await workerImpl({action:'sheet',frames:posterFrames,output:sheetPath},{signal});}
  return {type:'image_url',image_url:{url:'data:image/jpeg;base64,'+(await fs.readFile(sheetPath)).toString('base64')}};
}

async function buildStoryOverview({sources,chaptersText,subtitles,backgroundNotes='',config,cacheDir,cacheKey,force=false,signal,onProgress,chatImpl=automation.chat}){
  const cleanBg=String(backgroundNotes||'').trim();
  const ovKey=crypto.createHash('sha1').update(JSON.stringify([INDEX_VERSION,'overview',cacheKey,cleanBg,config.baseUrl,config.model])).digest('hex');
  const ovFile=path.join(cacheDir,`writer-overview-${ovKey}.json`);
  if(!force){
    try{
      const saved=JSON.parse(await fs.readFile(ovFile,'utf8'));
      if(saved&&typeof saved.overview==='string'&&saved.overview.trim()){
        return {overview:saved.overview.trim(),fromCache:true};
      }
    }catch{}
  }
  onProgress?.({progress:0.92,label:'正在梳理全片人物关系、故事线与爆点总览…'});
  const list=Array.isArray(sources)?sources:[];
  const dramaName=list.map(s=>path.parse(s.name).name).join('、')||'原片';
  const prompt=[
    `你是影视剧情索引整理助手。请通读以下《${dramaName}》全部时段的实景画面记录与对白时间索引${cleanBg?'（以及用户补充的人物背景资料）':''}，提炼一份准确、结构化的【全局人物关系、故事线与爆点总览】（不超过 1800 字）。`,
    `【硬性事实要求 — 严禁脑补未出现的地点或剧情】
1. 只能依据下方材料里实际写明的画面实景线索和对白总结，绝不凭猜测改写地点（例如材料显示在牢房/监狱铁窗内审讯，严禁写成医院、宿舍或会议室）。
2. 若对白与画面线索冲突，优先检查该时间段实景线索，分清“人物口中提到的地方”与“人物此刻真正身处的地点”。`,
    cleanBg?`【用户补充人物与背景资料】\n${cleanBg}`:'',
    `请严格按以下四栏输出：
一、【人物角色与关系表】
列出主要出场人物姓名/称呼、身份阵营、在片中的处境及相互关系。

二、【核心故事主线与因果链】
按时间顺序列出主线推进（核心人物想要什么 → 遭遇阻碍/对峙 → 做出什么选择 → 带来什么结果与反转）。

三、【真实场景切换清单（带时间段）】
按 [分:秒 - 分:秒] 列出关键场景转换及准确场所属性（如牢房审讯、办公室、战场等）。

四、【高能爆点与原画钩子候选（带 [分:秒]）】
挑选 5–8 处反常冲突、信息揭示、重大表态或适合做开头 2 秒黄金钩子/分集悬念断点的节点，标注具体时间点、画面动作及最有力的一句真实对白。`,
    `【全片各时段实景记录】\n${chaptersText.slice(0,26000)}`,
    subtitles?`【原片对白时间索引】\n${subtitles.slice(0,22000)}`:'',
  ].filter(Boolean).join('\n\n');
  const raw=await chatImpl(config,[{role:'user',content:prompt}],{signal,maxTokens:3600,temperature:0.2});
  const overview=stripFences(raw);
  if(overview){
    const tmp=ovFile+'.tmp';
    await fs.writeFile(tmp,JSON.stringify({version:INDEX_VERSION,overview}),'utf8');
    await fs.rename(tmp,ovFile);
  }
  return {overview,fromCache:false};
}

async function indexSource({source,analysis,backgroundNotes='',config,cacheDir,ffmpeg,force=false,signal,onProgress,indexMode='fine',chatImpl=automation.chat,workerImpl=automation.worker,fetchImpl=fetch}){
  const mode=require('./editing-modes.cjs').indexMode(indexMode);
  if(mode==='normal')config=compatibleConfig(config);
  if(!source?.path)throw new Error('请先上传或导入原片。');
  if(!config?.baseUrl||!config?.model)throw new Error('请先在「模型配置」填写服务地址和模型名称。');
  await fs.mkdir(cacheDir,{recursive:true});
  const cleanBg=String(backgroundNotes||'').trim();
  const fp=await resolveFingerprint(source);
  const bgHash=cleanBg?crypto.createHash('sha1').update(cleanBg).digest('hex').slice(0,12):'';
  // Retain the old fine-index cache keys; ordinary sparse-frame indexes are separate.
  const cacheKey=crypto.createHash('sha1').update(JSON.stringify([INDEX_VERSION,fp,config.baseUrl,config.model,bgHash,...(mode==='normal'?['normal']:[])])).digest('hex');
  const indexFile=path.join(cacheDir,`writer-source-index-${cacheKey}.json`);
  if(!force){
    try{
      const cached=JSON.parse(await fs.readFile(indexFile,'utf8'));
      if(cached?.version===INDEX_VERSION&&Array.isArray(cached.chapters)&&cached.chapters.length){
        require('./usage-ledger.cjs').cacheHit();
        onProgress?.({progress:1,label:'已加载本地缓存的原片剧情索引'});
        return {...cached,indexMode:mode,fromCache:true};
      }
    }catch{}
  }

  let result;
  if(mode==='fine'&&isGoogleOfficial(config.baseUrl)&&config.apiKey){
    const liteFile=await prepareLightweightVideo(source,cacheDir,ffmpeg,{signal,onProgress});
    let uploaded=null;
    try{
      uploaded=await uploadGoogleVideo(liteFile,config.apiKey,{fetchImpl,signal,onProgress});
      onProgress?.({progress:0.7,label:`正在由 ${config.model} 梳理全片人物、场景与爆点索引`});
      const subtitles=formatDialogueIndex(analysis,32000);
      const prompt=`请完整观看这部原片（片名：${path.parse(source.name).name}，总时长：${formatClock(source.duration)}），整理精准全片索引：
1. 先输出【人物角色与关系表】、【核心故事主线与因果链】与【高能爆点/原画钩子清单】；
2. 再按时间顺序列出全片详细分场索引：每场必须核实真实画面场景地点（例如牢房铁窗审讯 vs 医院病床等，严禁将对白提到的地点当成当前画面所在地点）、出场人物、关键动作、核心道具、无台词动作与重要原话。\n${cleanBg?`补充人物与背景资料：\n${cleanBg}\n`:''}${subtitles?`参考对白时间轴：\n${subtitles}`:''}`;
      const data=await require('./usage-ledger.cjs').trackNative(config,async()=>{const res=await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`,{
        method:'POST',
        headers:{'Content-Type':'application/json','X-goog-api-key':config.apiKey},
        body:JSON.stringify({
          contents:[{parts:[{file_data:{mime_type:'video/mp4',file_uri:uploaded.uri}},{text:prompt}]}],
          generationConfig:{temperature:0.2,maxOutputTokens:8192},
        }),
        signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(240000)]),
      });
      if(!res.ok)throw new Error(`建立视频索引失败（HTTP ${res.status}）：${(await res.text()).slice(0,220)}`);
      return res.json();});
      const parts=data?.candidates?.[0]?.content?.parts||[];
      const text=parts.filter(p=>typeof p.text==='string').map(p=>p.text).join('\n').trim();
      if(!text)throw new Error('模型未返回有效的全片剧情索引。');
      result={
        version:INDEX_VERSION,
        fingerprint:fp,
        mode:'google-video',
        model:config.model,
        createdAt:Date.now(),
        chapters:[{start:0,end:source.duration,label:`00:00 - ${formatClock(source.duration)}`,summary:stripFences(text)}],
      };
    }finally{
      if(uploaded?.name){
        fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${uploaded.name}`,{
          method:'DELETE',headers:{'X-goog-api-key':config.apiKey},
        }).catch(()=>{});
      }
    }
  }else if(mode==='fine'&&await videoChunks.isRealSourceFile(source)&&ffmpeg&&await videoChunks.probeInlineVideoSupport({config,ffmpeg,cacheDir,signal,chatImpl})){
    const vRes=await videoChunks.indexSourceWithVideoChunks({
      source,
      fingerprint:fp,
      analysis,
      backgroundNotes:cleanBg,
      config,
      cacheDir,
      ffmpeg,
      force,
      signal,
      onProgress,
      chatImpl,
      workerImpl,
    });
    const chapters=vRes.chapters;
    let overview='';
    if(chapters.length>1||Boolean(cleanBg)){
      const chText=chapters.map((c,i)=>`【第 ${i+1} 部分 ${c.label}】\n${c.summary}`).join('\n\n');
      const subs=formatDialogueIndex(analysis,22000);
      const ov=await buildStoryOverview({
        sources:[source],
        chaptersText:chText,
        subtitles:subs,
        backgroundNotes:cleanBg,
        config,
        cacheDir,
        cacheKey,
        force,
        signal,
        onProgress,
        chatImpl,
      });
      overview=ov.overview;
    }
    result={
      version:INDEX_VERSION,
      fingerprint:fp,
      mode:'openai-video-chunks',
      model:config.model,
      createdAt:Date.now(),
      ...(overview?{overview}:{}),
      chapters,
    };
  }else{
    const totalSamples=require('./editing-modes.cjs').samplingPlan(mode,source.duration);
    const batchSize=12;
    const batches=Math.ceil(totalSamples/batchSize);
    const segs=analysis?.segments||[];
    const jobs=Array.from({length:batches},(_,b)=>b);
    let done=0;
    const chapters=await concurrent(jobs,async(b,_idx,taskSignal)=>{
      taskSignal?.throwIfAborted();
      const chapterFile=path.join(cacheDir,`writer-chapter-${cacheKey}-${b}.json`);
      if(!force){
        try{
          const saved=JSON.parse(await fs.readFile(chapterFile,'utf8'));
          if(saved&&typeof saved.summary==='string'&&saved.summary.trim()){
            require('./usage-ledger.cjs').cacheHit();
            done++;
            onProgress?.({progress:0.08+0.82*(done/batches),label:`正在建立原片剧情索引（第 ${done} / ${batches} 章）`});
            return saved;
          }
        }catch{}
      }
      const startIdx=b*batchSize;
      const endIdx=Math.min(totalSamples,startIdx+batchSize);
      const times=[];
      let firstTime=source.duration,lastTime=0;
      for(let i=startIdx;i<endIdx;i++){
        const t=Math.min(Math.max(0.5,source.duration-0.5),(i+0.5)*source.duration/totalSamples);
        firstTime=Math.min(firstTime,t);lastTime=Math.max(lastTime,t);
        times.push(t);
      }
      const imageUrl=await buildVisualSheet(source,times,cacheDir,{signal:taskSignal,workerImpl});
      const chapterDialogue=segs.filter(s=>s.end>=firstTime-10&&s.start<=lastTime+10)
        .map(s=>`[${formatClock(s.start)}] ${s.text}`).join('\n').slice(0,6000);
      const visionPrompt=[
        `这是原片第 ${b+1}/${batches} 部分（${formatClock(firstTime)} - ${formatClock(lastTime)}）的按时间顺序抽帧拼图（共 ${times.length} 帧）。`,
        cleanBg?`【已知人物/背景参考（帮助准确人名对应，场景地点仍须以画面实景为准）】\n${cleanBg.slice(0,2000)}`:'',
        `请客观、精确记录这一时段的音画事实（不超过 650 字），严格按以下四项写出，严禁猜错地点或把对白提到的地点脑补成画面地点：
1. 场景地点（必须交代画面实景依据：如监狱牢房的铁窗栅栏/囚室床铺、审讯室桌椅、办公室、客厅、医院病床输液架与白大褂等；若牢房内有人生病、受伤或聊病情，只要画面是牢房/监狱而非病房，严禁写成“医院”；看不清具体场所时写“某室内/某户外”）；
2. 出场人物（结合参考对白与画面服饰，写明在场人物姓名/身份与处境，如提审者与被关押犯人）；
3. 关键动作与道具（谁在做何动作、所持物品、重要无台词过程）；
4. 核心冲突与对白节点（标注 [分:秒] 及核心台词/转折，不可编造）。`,
        `参考对白：\n${chapterDialogue||'(无对白信息)'}`,
      ].filter(Boolean).join('\n');
      const summary=await chatImpl(config,[{
        role:'user',
        content:[
          {type:'text',text:visionPrompt},
          imageUrl,
        ],
      }],{signal:taskSignal,maxTokens:1800,temperature:0.15});
      const entry={
        start:Number(firstTime.toFixed(1)),
        end:Number(lastTime.toFixed(1)),
        label:`${formatClock(firstTime)} - ${formatClock(lastTime)}`,
        summary:stripFences(summary),
      };
      const tmpChapter=chapterFile+'.tmp';
      await fs.writeFile(tmpChapter,JSON.stringify(entry),'utf8');
      await fs.rename(tmpChapter,chapterFile);
      done++;
      onProgress?.({progress:0.08+0.82*(done/batches),label:`正在建立原片剧情索引（第 ${done} / ${batches} 章）`});
      return entry;
    },{signal,state:{limit:3},maxWorkers:3});

    let overview='';
    if(chapters.length>1||Boolean(cleanBg)){
      const chText=chapters.map((c,i)=>`【第 ${i+1} 部分 ${c.label}】\n${c.summary}`).join('\n\n');
      const subs=formatDialogueIndex(analysis,22000);
      const ov=await buildStoryOverview({
        sources:[source],
        chaptersText:chText,
        subtitles:subs,
        backgroundNotes:cleanBg,
        config,
        cacheDir,
        cacheKey,
        force,
        signal,
        onProgress,
        chatImpl,
      });
      overview=ov.overview;
    }

    result={
      version:INDEX_VERSION,
      fingerprint:fp,
      mode:'openai-frames',
      model:config.model,
      createdAt:Date.now(),
      ...(overview?{overview}:{}),
      chapters,
    };
  }

  result.indexMode=mode;
  const tmpIndex=indexFile+'.tmp';
  await fs.writeFile(tmpIndex,JSON.stringify(result),'utf8');
  await fs.rename(tmpIndex,indexFile);
  onProgress?.({progress:1,label:'原片索引完成，可开始对话创作'});
  return result;
}

async function indexSources({source,sources,analysis,analysesByPath,backgroundNotes='',config,cacheDir,ffmpeg,force=false,signal,onProgress,indexMode='fine',chatImpl=automation.chat,workerImpl=automation.worker,fetchImpl=fetch}){
  const mode=require('./editing-modes.cjs').indexMode(indexMode);
  if(mode==='normal')config=compatibleConfig(config);
  const list=Array.isArray(sources)&&sources.length?sources:(source?.path?[source]:[]);
  if(!list.length)throw new Error('请先上传或导入原片。');
  const cleanBg=String(backgroundNotes||'').trim();
  const results=[];
  const span=list.length>1?0.88:1;
  for(const [vi,src] of list.entries()){
    signal?.throwIfAborted();
    const srcAnalysis=findAnalysisForSource(src,list.length===1?analysis:null,analysesByPath);
    const single=await indexSource({
      source:src,
      analysis:srcAnalysis,
      backgroundNotes:cleanBg,
      config,
      cacheDir,
      ffmpeg,
      force,
      indexMode:mode,
      signal,
      onProgress:ev=>onProgress?.({
        ...ev,
        progress:((vi+Math.min(1,ev.progress||0))/list.length)*span,
        label:list.length>1?`[${vi+1}/${list.length} ${src.name}] ${ev.label}`:ev.label,
      }),
      chatImpl,
      workerImpl,
      fetchImpl,
    });
    results.push({src,index:single});
  }
  const combinedFp=results.length===1
    ?results[0].index.fingerprint
    :crypto.createHash('sha1').update(JSON.stringify(results.map(r=>[r.src.path,r.index.fingerprint]))).digest('hex');
  const combinedChapters=results.flatMap((r,vi)=>r.index.chapters.map(c=>({
    ...c,
    sourceIndex:vi,
    sourcePath:r.src.path,
    sourceName:r.src.name,
  })));
  let overview=results.length===1?(results[0].index.overview||''):'';
  let overviewCached=results.length===1?Boolean(results[0].index.fromCache):true;
  if(results.length>1){
    const chText=results.map((r,vi)=>`=== 视频 ${vi+1}《${path.parse(r.src.name).name}》 ===\n`+r.index.chapters.map((c,i)=>`【第 ${i+1} 部分 ${c.label}】\n${c.summary}`).join('\n\n')).join('\n\n');
    const subs=formatMultiDialogueIndex(list,analysis,analysesByPath,24000);
    const multiOv=await buildStoryOverview({
      sources:list,
      chaptersText:chText,
      subtitles:subs,
      backgroundNotes:cleanBg,
      config,
      cacheDir,
      cacheKey:mode==='normal'?`${combinedFp}-normal`:combinedFp,
      force,
      signal,
      onProgress:ev=>onProgress?.({...ev,progress:0.9+(ev.progress||0)*0.09}),
      chatImpl,
    });
    overview=multiOv.overview;
    overviewCached=multiOv.fromCache;
  }
  return {
    version:INDEX_VERSION,
    fingerprint:combinedFp,
    mode:results[0].index.mode,
    indexMode:mode,
    model:config.model,
    createdAt:Date.now(),
    fromCache:results.every(r=>r.index.fromCache===true)&&overviewCached,
    ...(overview?{overview}:{}),
    sources:results.map(r=>({
      path:r.src.path,
      name:r.src.name,
      duration:r.src.duration,
      fingerprint:r.index.fingerprint,
      mode:r.index.mode,
      indexMode:mode,
      ...(r.index.overview?{overview:r.index.overview}:{}),
      chapters:r.index.chapters,
    })),
    chapters:combinedChapters,
  };
}

function formatChapterIndexText({sourceIndex,sources}){
  const list=Array.isArray(sources)?sources:[];
  if(Array.isArray(sourceIndex?.sources)&&sourceIndex.sources.length>1){
    return sourceIndex.sources.map((srcItem,vi)=>{
      const body=(srcItem.chapters||[])
        .map((c,i)=>`【第 ${i+1} 部分 ${c.label||`${formatClock(c.start)} - ${formatClock(c.end)}`}】\n${c.summary}`)
        .join('\n\n');
      return `=== 视频 ${vi+1}《${path.parse(srcItem.name||srcItem.path).name}》（时长 ${formatClock(srcItem.duration)}）剧情索引 ===\n${body||'(暂无章节摘要)'}`;
    }).join('\n\n');
  }
  return (sourceIndex?.chapters||[])
    .map((c,i)=>{
      const tag=list.length>1&&c.sourceName?`视频 ${(c.sourceIndex??0)+1}《${path.parse(c.sourceName).name}》 · `:'';
      return `【${tag}第 ${i+1} 部分 ${c.label||`${formatClock(c.start)} - ${formatClock(c.end)}`}】\n${c.summary}`;
    })
    .join('\n\n');
}

function buildChatSystemPrompt({source,sources,analysis,analysesByPath,sourceIndex,backgroundNotes='',userPrompt='',wordCount='',latestUserMessage=''}){
  const list=Array.isArray(sources)&&sources.length?sources:(source?.path?[source]:[]);
  const dramaName=list.length>1
    ?list.map(s=>path.parse(s.name).name).join('、')
    :(source?.name?path.parse(source.name).name:'影视作品');
  const durationLabel=list.length>1
    ?`共 ${list.length} 个视频（合计 ${formatClock(list.reduce((n,s)=>n+(Number(s.duration)||0),0))}：${list.map((s,i)=>`视频${i+1}《${path.parse(s.name).name}》${formatClock(s.duration)}`).join('、')}）`
    :(source?.duration?formatClock(source.duration):'未知');
  const chapterText=formatChapterIndexText({sourceIndex,sources:list});
  const overviewText=String(sourceIndex?.overview||'').trim();
  const cleanBg=String(backgroundNotes||'').trim();
  const dialogueText=formatMultiDialogueIndex(list,analysis,analysesByPath,36000);
  const cleanPrompt=String(userPrompt||'').trim();
  const cleanCount=String(wordCount||'').trim();
  if(!cleanPrompt&&!cleanCount){
    return [
      `以下提供当前视频《${dramaName}》（${list.length>1?durationLabel:`时长 ${durationLabel}`}）的全片人物关系/故事线/爆点总览、实景分段索引与对白索引作为参考资料；你的任务目标、角色定位、风格和输出格式完全以用户在对话中的输入为准，无任何前置限制（涉及场景地点、人物行动与台词必须严守索引实景线索，不可脑补未出现的地点）：`,
      cleanBg?`【用户补充人物与背景参考】\n${cleanBg}`:'',
      overviewText?`【全局人物关系、故事主线与爆点总览】\n${overviewText}`:'',
      `【原片画面与实景分段索引】\n${chapterText||'(暂无画面分段索引)'}`,
      `【原片对白时间索引】\n${dialogueText||'(暂无对白索引)'}`,
    ].filter(Boolean).join('\n\n');
  }
  const effectiveCount=resolveEffectiveWordCount({userPrompt:cleanPrompt,wordCount:cleanCount,latestUserMessage});

  const sections=[
    `你是用户的原片创作与校对助手。用户已对当前原片《${dramaName}》（${list.length>1?durationLabel:`总时长 ${durationLabel}`}）建立了剧情画面与对白索引，将在对话中向你下达具体任务（例如梳理剧情、净化文案、校对错别字与人名、局部修改或撰写解说正文等）。`,
    `【核心原则 — 你的任务与输出格式必须以用户当轮对话指令为最高优先】
1. 严格按用户在对话框里要求的目标、步骤和输出格式回复。用户要求做什么（如指出/纠正错别字、对比修正、保留原文结构净化、列大纲、局部微调）就做什么，绝对不要擅自把校对/净化/修改任务变成“重写一篇全新解说文案”。
2. 若原文案包含当前索引片段中未出现的前情或跨集衔接剧情（例如上一集结尾交代），请尊重并保留原文案的剧情脉络（如有需要仅简短标注“本段未在当前原片索引中出现”），切勿擅自删改或强行用当前集画面重写替代；对于当前原片内的人物姓名、错别字、原片真实台词和动作细节，则对照下方索引逐一校对纠正。
3. 涉及当前原片《${dramaName}》内的场景地点、人物关系、动作与台词时，必须忠实依据下方“全局总览”与“实景画面线索”，严禁把台词提到的地点当成当前画面所在地点，不凭空编造本片中不存在的场景或情节。
4. 仅当用户明确要求你直接写出「用于配音的解说文案完整正文」且未另外指定输出格式时，才按以下固定排版格式输出：\n${FORMAT_CONTRACT}`,
  ];

  if(cleanPrompt){
    const replaced=cleanPrompt
      .split('${drama_name}').join(dramaName)
      .split('${narration_word_count}').join(effectiveCount?`${effectiveCount.label} 字`:(cleanCount?`${cleanCount} 字`:'按用户要求控制'))
      .split('${subtitle_content}').join('(见下方原片真实对白时间索引)')
      .split('${plot_analysis}').join('(见下方全局总览与分时段原片剧情索引)');
    sections.push(`【用户账号专属写作规范（默认长期生效，对话中如用户有新要求以用户最新指令为准）】\n${replaced}`);
  }
  if(effectiveCount){
    const originDesc=effectiveCount.origin==='chat'
      ?'本轮用户在对话中明确指定'
      :(effectiveCount.origin==='prompt'?'用户写作规范正文中已明确规定':'界面默认兜底设置');
    sections.push(`【篇幅与字数达标要求（当前生效依据：${originDesc}）】
1. 当用户明确要求按此篇幅输出正式解说文案正文时，**纯解说旁白正文（不含“原画：”和角色台词）应尽量写够 ${effectiveCount.min}～${effectiveCount.max} 字**（目标约 ${effectiveCount.label} 字）。
2. 写足字数不能注水或凑空话，需结合前因铺垫、人物动作神态、对白承接与旁白拆解展开。`);
  }
  if(cleanBg)sections.push(`【用户补充人物与背景参考】\n${cleanBg}`);
  if(overviewText)sections.push(`【全局人物关系、故事主线与爆点总览】\n${overviewText}`);
  sections.push(`【已索引原片资料 — 分时段画面与剧情脉络】\n${chapterText||'(暂无画面分段索引)'}`);
  sections.push(`【已索引原片资料 — 原片真实对白时间索引（“原画：”台词必须严格摘自原片真实原话或画面硬字幕，严禁自己编造/改写概括成“原画：”）】\n${dialogueText||'(暂无对白索引)'}`);
  return sections.join('\n\n');
}

async function chatWithIndex({source,sources,analysis,analysesByPath,sourceIndex,backgroundNotes='',config,userPrompt='',wordCount='',messages=[],signal,onProgress,chatImpl=automation.chat}){
  const list=Array.isArray(sources)&&sources.length?sources:(source?.path?[source]:[]);
  if(!list.length)throw new Error('请先上传或导入原片。');
  const hasDialogue=Boolean(analysis?.segments?.length)||(Array.isArray(analysesByPath)?analysesByPath.some(a=>a?.segments?.length):Object.values(analysesByPath||{}).some(a=>a?.segments?.length));
  if(!sourceIndex?.chapters?.length&&!hasDialogue){
    throw new Error('请先点击「建立原片索引」，建好后即可在对话框中连续创作文案。');
  }
  if(!config?.baseUrl||!config?.model)throw new Error('请先在「模型配置」填写服务地址和模型名称。');
  const history=(Array.isArray(messages)?messages:[])
    .filter(m=>m&&(m.role==='user'||m.role==='assistant')&&typeof m.content==='string'&&m.content.trim())
    .slice(-24)
    .map(m=>({role:m.role,content:m.content}));
  if(!history.length||history.at(-1).role!=='user'){
    throw new Error('请输入你的创作要求。');
  }
  const systemPrompt=buildChatSystemPrompt({
    source:list[0],
    sources:list,
    analysis,
    analysesByPath,
    sourceIndex,
    backgroundNotes,
    userPrompt,
    wordCount,
    latestUserMessage:history.at(-1).content,
  });
  let attemptStart=Date.now();
  let sawDelta=false,lastEmit=0,finishMeta=null,retryTag='';
  onProgress?.({progress:0.04,label:`已发送原片索引，等待 ${config.model} 响应…`});
  const waitTimer=setInterval(()=>{
    if(sawDelta)return;
    const sec=Math.max(1,Math.floor((Date.now()-attemptStart)/1000));
    onProgress?.({
      progress:Math.min(0.145,0.04+(1-Math.exp(-sec/45))*0.105),
      label:`等待 ${config.model} 首字响应${retryTag}（已等待 ${sec}s）…`,
    });
  },2000);
  waitTimer.unref?.();
  let reply;
  try{
    reply=await chatImpl(config,[{role:'system',content:systemPrompt},...history],{
      signal,
      stream:true,
      maxTokens:32768,
      temperature:0.45,
      onDelta:({totalChars,reasoningChars})=>{
        sawDelta=true;
        const now=Date.now();
        if(now-lastEmit<250&&totalChars<20)return;
        lastEmit=now;
        if(totalChars>0){
          onProgress?.({progress:0.4+0.56*(1-Math.exp(-totalChars/1800)),label:`${config.model} 正在回复（已生成 ${totalChars} 字）…`});
        }else if(reasoningChars>0){
          onProgress?.({progress:0.15+0.24*(1-Math.exp(-reasoningChars/2500)),label:`${config.model} 正在思考（已推理 ${reasoningChars} 字）…`});
        }
      },
      onFinish:meta=>{finishMeta=meta;},
      onRetry:({attempt,fallbackNonStream})=>{
        sawDelta=false;
        attemptStart=Date.now();
        retryTag=fallbackNonStream?' · 已切常规重试':` · 第${attempt+1}次重试`;
        onProgress?.({progress:0.03,label:`${config.model} 响应较慢或波动，正在第 ${attempt+1} 次重试…`});
      },
    });
  }finally{
    clearInterval(waitTimer);
  }
  const finishReason=finishMeta?.finishReason||'';
  const truncated=Boolean(finishReason==='length'||finishReason==='max_tokens'||(finishMeta&&!finishMeta.sawDone&&!finishReason));
  return {reply:stripFences(reply),systemChars:systemPrompt.length,truncated,finishReason};
}

module.exports={
  FORMAT_CONTRACT,
  isGoogleOfficial,
  stripFences,
  extractWordCountSpec,
  resolveEffectiveWordCount,
  applyTemplatePlaceholders,
  formatDialogueIndex,
  generateScript,
  indexSource,
  indexSources,
  buildChatSystemPrompt,
  chatWithIndex,
};
