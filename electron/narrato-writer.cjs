const path=require('node:path');
const crypto=require('node:crypto');
const automation=require('./automation.cjs');
const {samePath}=require('./multi-source.cjs');
const templates=require('./narrato-templates.json');
const {resolveEffectiveWordCount,stripFences}=require('./script-writer.cjs');
const {parseScript}=require('./original-dialogue.cjs');

// NarratoAI's subtitle-first plot/copy stages, using the supplied original
// prompt snapshot. Only the transport and final original-dialogue format are
// adapted to Yingxu. No image upload or automatic timeline generation here.
const GENRES=['剧情/情感','悬疑/犯罪','动作/冒险','喜剧/轻松','科幻/奇幻','历史/战争','恐怖/惊悚','自定义类型'];
const MAX_SUBTITLE_CHARS=120000;
const render=(template,values)=>template.replace(/\$\{(\w+)\}/g,(_,key)=>String(values[key]??''));
function clock(sec){
  const n=Math.max(0,Math.round(Number(sec||0)*1000));
  const h=Math.floor(n/3600000),m=Math.floor(n/60000)%60,s=Math.floor(n/1000)%60,ms=n%1000;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(ms).padStart(3,'0')}`;
}
function sourceSubtitle(sources,analysis){
  const sections=[];let count=0;
  for(const [i,src] of sources.entries()){
    const match=analysis?.sources?.find(a=>samePath(a?.path,src.path))||(sources.length===1?analysis?.source:null);
    const lines=[];
    for(const seg of (match?.segments||[])){
      const text=String(seg?.text||'').trim().replace(/\s+/g,' ');
      if(!text)continue;
      const {start,end}=seg;
      if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||Math.round(end*1000)<=Math.round(start*1000)){
        throw new Error(`视频 ${i+1}（${src.name||path.basename(src.path)}）的字幕时间戳无效，请重新识别原片对白。`);
      }
      if(src.storyRange&&!require('./story-range.cjs').allowed(src,start,end))continue;
      lines.push(`[${clock(start)} --> ${clock(end)}] ${text}`);
    }
    count+=lines.length;
    sections.push(`# 视频 ${i+1}: ${src.name||path.basename(src.path)}\nvideo_id: ${i+1}\n${lines.join('\n')||'（本视频未识别到对白）'}`);
  }
  if(!count)throw new Error('原片未识别到有效字幕。NarratoAI 字幕优先创作需要对白；请检查原片音轨或识别结果。');
  const text=sections.join('\n\n');
  if(text.length>MAX_SUBTITLE_CHARS)throw new Error(`原片字幕共 ${text.length} 字符，超过当前单次创作上限 ${MAX_SUBTITLE_CHARS}。请分批选择剧集，避免静默截断剧情。`);
  return {text,count,key:crypto.createHash('sha256').update(JSON.stringify([sources.map(s=>s.path),text])).digest('hex')};
}
function textConfig(config){
  if(!config?.baseUrl||!config?.model)throw new Error('请先配置文本模型服务地址与模型名称。');
  try{if(new URL(config.baseUrl).hostname==='generativelanguage.googleapis.com')return {...config,baseUrl:'https://generativelanguage.googleapis.com/v1beta/openai'};}catch{}
  return config;
}
function checkedText(raw,label){const text=stripFences(raw);if(!text)throw new Error(`${label}返回空内容，请重新尝试。`);return text;}
function normalizeOriginalSoundRatio(value='auto'){
  if(value===undefined||value===null||value===''||value==='auto')return 'auto';
  const n=Number(value);
  if(!Number.isInteger(n)||n<0||n>90||n%10!==0)throw new Error('原片占比应选择智能规划或 0%—90%（每档 10%）。');
  return n;
}
function originalSoundRule(value){
  const ratio=normalizeOriginalSoundRatio(value);
  if(ratio==='auto')return '';
  if(ratio===0)return '\n\n## 原片占比：0%（纯解说）\n全部以自然解说旁白承接剧情，任何场景都不要输出原画、原声或原片对白标记，包括开头。将必要对白信息准确转述为旁白。此设置优先于其他保留原声的创作要求。';
  const focus=ratio<=30?'只保留关键对白、信息反转、情绪爆发或名场面原声。':ratio<=60?'解说串联人物动机与因果，原片原声承载关键场面和对白。':'以原片对白和表演为主，解说只承担开场、转场桥及必要的信息补充。';
  return `\n\n## 原片占比：${ratio}%（用户指定的成片时长规划目标）\n${focus}\n这里的比例是原片原声时长/(原声音频时长+解说配音时长)，不是原片画面或文字占比。根据字幕实际时间戳和预计旁白朗读时长，优先选择真实、连续、情节必要的原声对白，使原声时长尽量接近总成片时长的 ${ratio}%。预计原声时长约为预计旁白时长×${ratio}/${100-ratio}。不够时不得虚构、重复或插入无关对白凑比例；不得为满足比例破坏剧情。每段原声仍输出“原画：”和真实人物对白，不输出时间戳或比例说明。本设置优先于附加要求中的冲突原声比例。`;
}
function streamOptions({signal,onProgress,stage,maxTokens,temperature}){
  let last=0;
  return {signal,stream:true,maxTokens,temperature,onFinish:meta=>{
    if(['length','max_tokens','content_filter'].includes(meta?.finishReason)||(!meta?.sawDone&&!meta?.finishReason))throw new Error(`${stage}未完整返回，请缩小素材范围或调整模型后重试。`);
  },onDelta:({totalChars,reasoningChars})=>{
    const now=Date.now();if(now-last<350)return;last=now;
    const n=totalChars||reasoningChars||0;
    onProgress?.({progress:Math.min(.97,.08+.89*(1-Math.exp(-n/1800))),label:`${stage} · ${totalChars?`已生成 ${totalChars} 字`:`正在构思 ${reasoningChars||0} 字`}`});
  }};
}
async function analyzePlot({subtitles,title='',backgroundNotes='',config,signal,onProgress,chatImpl=automation.chat}){
  const auxiliary=[title.trim()?`用户提供的作品名称：${title.trim()}`:'',String(backgroundNotes||'').trim()?`用户补充背景资料（只用于辅助识别，不能覆盖字幕事实）：\n${String(backgroundNotes).trim()}`:''].filter(Boolean).join('\n\n');
  const input=[auxiliary,`# 原始字幕\n${subtitles.text}`].filter(Boolean).join('\n\n');
  onProgress?.({progress:.04,label:'正在理解原片字幕、人物关系与剧情结构'});
  const text=await chatImpl(textConfig(config),[{role:'system',content:templates.plotSystem},{role:'user',content:render(templates.plotUser,{subtitle_content:input})}],streamOptions({signal,onProgress,stage:'正在分析剧情',maxTokens:12000,temperature:.2}));
  const validated=checkedText(text,'剧情理解');
  onProgress?.({progress:1,label:'剧情理解完成，可审核修改'});
  return validated;
}
function copyPrompt({subtitles,plot,title,genre='剧情/情感',customGenre='',userPrompt='',wordCount='',openingRule='',language='简体中文（中国）',originalSoundRatio='auto'}){
  const fixed=String(userPrompt||'').trim();
  const spec=resolveEffectiveWordCount({userPrompt:fixed,wordCount});
  const count=spec?spec.label:'按当前剧情合理控制';
  const explicitRange=spec?.label?.includes('-');
  const range=spec?(explicitRange?`${spec.min}—${spec.max}`:`${Math.round(Number(spec.label)*.9)}—${Math.round(Number(spec.label)*1.1)}`):'';
  const ratio=normalizeOriginalSoundRatio(originalSoundRatio);
  const values={creative_requirements:fixed||'无额外要求，严格执行以下原版写作规则。',locked_copy_rule:ratio===0?'仅输出解说旁白，不保留原声片段。':'按映序固定格式保留真实原声对白；其余均为可审核的原创解说正文。',drama_name:String(title||'影视作品').trim(),plot_analysis:plot,subtitle_content:subtitles.text,narration_language:language,drama_genre:genre==='自定义类型'?String(customGenre||'自定义类型'):GENRES.includes(genre)?genre:GENRES[0],narration_word_count:count,opening_rule:String(openingRule||'').trim()||templates.opening};
  return render(templates.copyUser,values)+`\n\n## 映序输出兼容约束\n${range?`解说旁白字数（不含原画人物对白）要求：${range} 字，优先执行用户明确的字数要求。\n`:''}仅输出正文；如需保留真实原声，单独一行写“原画：”，随后按行输出“人物：『台词』”，用空行与旁白区分；台词只能来自原始字幕，无法确认人物或台词则写旁白，不要编造，不要复制时间戳。不得把剧情分析章节或 Markdown 混入正文。`+originalSoundRule(ratio);
}
async function generateCopy(options){
  const {subtitles,plot,config,signal,onProgress,chatImpl=automation.chat}=options;
  if(!String(plot||'').trim())throw new Error('请先完成剧情理解。');
  onProgress?.({progress:.03,label:'根据已审核剧情生成影视解说正文'});
  const raw=await chatImpl(textConfig(config),[{role:'system',content:templates.copySystem},{role:'user',content:copyPrompt(options)}],streamOptions({signal,onProgress,stage:'正在创作解说正文',maxTokens:32768,temperature:.65}));
  const text=checkedText(raw,'文案生成');
  const ratio=normalizeOriginalSoundRatio(options.originalSoundRatio);
  if(ratio!=='auto'){
    const originalCount=parseScript(text).filter(p=>p.kind==='original').length;
    if(ratio===0&&originalCount)throw new Error('模型生成的文案仍包含原声对白，未符合 0% 纯解说要求；已保留原文案，请重试。');
    if(ratio>0&&!originalCount)throw new Error(`模型未生成可识别的原声片段，未满足 ${ratio}% 的原片规划要求；已保留原文案，请重试。`);
  }
  onProgress?.({progress:1,label:'文案创作完成，请在右侧审核'});
  return text;
}
module.exports={GENRES,MAX_SUBTITLE_CHARS,sourceSubtitle,analyzePlot,copyPrompt,generateCopy,normalizeOriginalSoundRatio,originalSoundRule};
