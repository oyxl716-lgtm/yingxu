const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const engine=require('./engine.cjs');
const automation=require('./automation.cjs');

const FORMAT_CONTRACT=`
【最终输出格式硬性规范 — 必须严格遵守】
1. 只输出可直接使用的中文解说文案正文，绝对不要输出 JSON、Markdown 标题（#）、加粗星号（**）、列表编号、代码块（\`\`\`）或时间戳括号说明。
2. 当需要穿插原片人物真实台词时，必须使用以下固定结构：
原画：

说话人：“原片真实台词”

（如同一场连续有多句人物对白，换行继续写 说话人：“台词”；不要写多余解释。）
3. 旁白段落紧接其后，正常分段书写（不要加“旁白：”前缀，不要用引号整行包住旁白）。
4. 原画台词必须尽量贴近真实对白原话，不要凭空改写角色台词，以便后续精确检索原片音画。`.trim();

function isGoogleOfficial(baseUrl){
  try{return new URL(baseUrl).hostname==='generativelanguage.googleapis.com';}
  catch{return false;}
}

function stripFences(text){
  const raw=String(text||'').trim();
  const match=/^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n([\s\S]*?)\s*```$/.exec(raw);
  return (match?match[1]:raw).trim();
}

function applyTemplatePlaceholders(userPrompt,{subtitles='',plot='',dramaName='',wordCount=''}){
  let text=String(userPrompt||'').trim();
  const cleanCount=String(wordCount||'').trim();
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
  if(!hasCount&&cleanCount){
    extra.push(`【篇幅字数要求】\n纯解说旁白正文（不含“原画：”角色台词）目标总字数约 ${cleanCount} 字（允许上下浮动 10%）。请写足故事前因后果与人物博弈，不要草草几句带过结尾。`);
  }
  return [text,...extra,FORMAT_CONTRACT].filter(Boolean).join('\n\n');
}

function formatDialogueIndex(analysis){
  const segs=analysis?.segments||[];
  if(!segs.length)return '';
  const lines=[];
  for(const s of segs){
    if(!s.text)continue;
    const mm=String(Math.floor(s.start/60)).padStart(2,'0');
    const ss=String(Math.floor(s.start%60)).padStart(2,'0');
    lines.push(`[${mm}:${ss}] ${s.text}`);
  }
  return lines.join('\n').slice(0,24000);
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

async function generateWithGoogleVideo({source,analysis,config,userPrompt,wordCount='',cacheDir,ffmpeg,signal,onProgress,fetchImpl=fetch}){
  const liteFile=await prepareLightweightVideo(source,cacheDir,ffmpeg,{signal,onProgress});
  let uploaded=null;
  try{
    uploaded=await uploadGoogleVideo(liteFile,config.apiKey,{fetchImpl,signal,onProgress});
    onProgress?.({progress:0.72,label:`正在由 ${config.model} 观看全片并创作文案`});
    const subtitles=formatDialogueIndex(analysis);
    const prompt=applyTemplatePlaceholders(userPrompt,{subtitles,dramaName:path.parse(source.name).name,wordCount});
    const res=await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`,{
      method:'POST',
      headers:{'Content-Type':'application/json','X-goog-api-key':config.apiKey},
      body:JSON.stringify({
        contents:[{parts:[
          {file_data:{mime_type:'video/mp4',file_uri:uploaded.uri}},
          {text:prompt},
        ]}],
        generationConfig:{temperature:0.5,maxOutputTokens:8192},
      }),
      signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(240000)]),
    });
    if(!res.ok)throw new Error(`模型生成文案失败（HTTP ${res.status}）：${(await res.text()).slice(0,220)}`);
    const data=await res.json();
    const parts=data?.candidates?.[0]?.content?.parts||[];
    const text=parts.filter(p=>typeof p.text==='string').map(p=>p.text).join('\n').trim();
    if(!text)throw new Error('模型未返回有效文案内容。');
    onProgress?.({progress:1,label:'文案创作完成'});
    return {text:stripFences(text),mode:'google-video'};
  }finally{
    if(uploaded?.name){
      fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${uploaded.name}`,{
        method:'DELETE',headers:{'X-goog-api-key':config.apiKey},
      }).catch(()=>{});
    }
  }
}

async function generateWithOpenAiFrames({source,analysis,config,userPrompt,wordCount='',cacheDir,signal,onProgress,chatImpl=automation.chat,workerImpl=automation.worker}){
  const totalSamples=Math.min(72,Math.max(12,Math.ceil(source.duration/35)));
  const batchSize=12;
  const batches=Math.ceil(totalSamples/batchSize);
  const segs=analysis?.segments||[];
  const summaries=[];

  for(let b=0;b<batches;b++){
    signal?.throwIfAborted();
    onProgress?.({progress:0.08+0.55*(b/batches),label:`正在抽取并阅读第 ${b+1} / ${batches} 章原片画面`});
    const startIdx=b*batchSize;
    const endIdx=Math.min(totalSamples,startIdx+batchSize);
    const frames=[];
    let firstTime=source.duration,lastTime=0;
    for(let i=startIdx;i<endIdx;i++){
      const t=Math.min(Math.max(0.5,source.duration-0.5),(i+0.5)*source.duration/totalSamples);
      firstTime=Math.min(firstTime,t);lastTime=Math.max(lastTime,t);
      const img=await engine.poster(source,t,cacheDir,signal);
      const mm=String(Math.floor(t/60)).padStart(2,'0');
      const ss=String(Math.floor(t%60)).padStart(2,'0');
      frames.push({path:img,label:`${mm}:${ss}`});
    }
    const sheetPath=path.join(cacheDir,`writer-sheet-${crypto.createHash('sha1').update(JSON.stringify(frames)).digest('hex')}.jpg`);
    try{await fs.access(sheetPath);}catch{await workerImpl({action:'sheet',frames,output:sheetPath},{signal});}
    const imageUrl={type:'image_url',image_url:{url:'data:image/jpeg;base64,'+(await fs.readFile(sheetPath)).toString('base64')}};
    const chapterDialogue=segs.filter(s=>s.end>=firstTime-10&&s.start<=lastTime+10)
      .map(s=>`[${String(Math.floor(s.start/60)).padStart(2,'0')}:${String(Math.floor(s.start%60)).padStart(2,'0')}] ${s.text}`).join('\n').slice(0,4000);
    const summary=await chatImpl(config,[{
      role:'user',
      content:[
        {type:'text',text:`这是原片第 ${b+1}/${batches} 部分的按时间顺序抽帧拼图。请客观记录画面中的主要人物动作、情绪冲突、场景推进与关键事件（不超过 450 字），仅列出你在图片与参考对白中看到的真实事实，不要编造。\n参考对白：\n${chapterDialogue||'(无对白信息)'}`},
        imageUrl,
      ],
    }],{signal,maxTokens:1600});
    summaries.push(`【第 ${b+1} 部分 ${Math.floor(firstTime/60)}:${String(Math.floor(firstTime%60)).padStart(2,'0')} - ${Math.floor(lastTime/60)}:${String(Math.floor(lastTime%60)).padStart(2,'0')}】\n${summary}`);
  }

  onProgress?.({progress:0.75,label:`正在由 ${config.model} 统稿撰写解说文案`});
  const plot=summaries.join('\n\n');
  const subtitles=formatDialogueIndex(analysis);
  const prompt=applyTemplatePlaceholders(userPrompt,{plot,subtitles,dramaName:path.parse(source.name).name,wordCount});
  const finalText=await chatImpl(config,[{role:'user',content:prompt}],{signal,maxTokens:8192});
  onProgress?.({progress:1,label:'文案创作完成'});
  return {text:stripFences(finalText),mode:'openai-frames'};
}

async function generateScript(options){
  const {source,config,userPrompt}=options;
  if(!source?.path)throw new Error('请先上传或导入原片。');
  if(!config?.baseUrl||!config?.model)throw new Error('请先在「模型配置」填写服务地址和模型名称。');
  if(!String(userPrompt||'').trim())throw new Error('请先填写或选择一条创作提示词。');
  if(isGoogleOfficial(config.baseUrl)&&config.apiKey){
    return generateWithGoogleVideo(options);
  }
  return generateWithOpenAiFrames(options);
}

module.exports={
  FORMAT_CONTRACT,
  isGoogleOfficial,
  stripFences,
  applyTemplatePlaceholders,
  formatDialogueIndex,
  generateScript,
};
