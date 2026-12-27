import React,{useEffect,useMemo,useRef,useState} from 'react';
import {AlertCircle,Check,CheckCircle2,ChevronDown,ChevronUp,Copy,Database,Download,FileText,Film,FolderOpen,MessageSquare,Mic,Plus,RefreshCw,Save,Send,Settings2,Sparkles,Trash2,Wand2,X,Zap} from 'lucide-react';
import {extractWordCountFromPrompt,parseScriptSummary} from './script-format.mjs';
import InfoTip from './InfoTip.jsx';
import ApiUsagePanel,{IndexModeSelect,EditModeSelect,readIndexMode,readEditMode,savePreference} from './ApiUsagePanel.jsx';
import {clipTimelineFrames} from '../shared/audio-plan.mjs';

const WORD_COUNT_OPTIONS=[
  ['auto','不限字数（由提示词控制）'],
  ['600-900','精简短篇 · 600–900 字（约 2–4 分钟）'],
  ['1200-1600','标准中篇 · 1200–1600 字（约 5–7 分钟）'],
  ['1800-2500','深度长篇 · 1800–2500 字（约 7–10 分钟）'],
  ['custom','自定义字数…'],
];
const FILM_GENRES=['剧情/情感','悬疑/犯罪','动作/冒险','喜剧/轻松','科幻/奇幻','历史/战争','恐怖/惊悚','自定义类型'];
const ORIGINAL_SOUND_OPTIONS=[['auto','智能占比（默认）'],...Array.from({length:10},(_,i)=>[String(i*10),i===0?'0% · 纯解说':`${i*10}%`])];
const originalSoundRatioOf=project=>{const value=String(project?.narrationOriginalSoundRatio??'auto');return ORIGINAL_SOUND_OPTIONS.some(([key])=>key===value)?value:'auto';};

const scriptKeyOf=text=>{const s=String(text||'').trim();return `${s.length}:${s.slice(0,40)}:${s.slice(-40)}`;};

export default function InspirationAgent({api,native,project,active=true,resetSeq=0,modelRefreshKey=1,voiceRefreshKey=1,onDraftChange,onImportSource,onImportSourceFolder,onRemoveSource,onReorderSource,onProjectChange,onCompleteMatch,runTool,job,onDismissJob,notify,onOpenModelConfig,onOpenVoiceStudio}){
  const [modelConfig,setModelConfig]=useState({baseUrl:'',model:'',hasKey:false,chatModels:[],chat:{baseUrl:'',model:'',hasKey:false}});
  const [promptState,setPromptState]=useState({selectedId:'',wordCount:'1800-2500',customWordCount:1800,presets:[]});
  const [promptName,setPromptName]=useState('');
  const [promptContent,setPromptContent]=useState('');
  const [useCustomRequirements,setUseCustomRequirements]=useState(false);
  const [agentMode,setAgentMode]=useState(()=>{try{return localStorage.getItem('yingxu.agentMode')==='chat'?'chat':'auto';}catch{return 'auto';}});
  const switchAgentMode=next=>{
    setAgentMode(next);
    setModelMenuOpen(false);
    try{localStorage.setItem('yingxu.agentMode',next);}catch{}
  };
  const [messages,setMessages]=useState(project?.agentMessages||[]);
  const [chatInput,setChatInput]=useState('');
  const [selectedModelName,setSelectedModelName]=useState(()=>{try{return localStorage.getItem('yingxu.chatModel')||'';}catch{return '';}});
  const [modelMenuOpen,setModelMenuOpen]=useState(false);
  const [scriptText,setScriptText]=useState(project?.script?.text||'');
  const [backgroundNotes,setBackgroundNotes]=useState(project?.backgroundNotes||'');
  const [showBgBox,setShowBgBox]=useState(Boolean(project?.backgroundNotes));
  const [showOverview,setShowOverview]=useState(false);
  const [filmTitle,setFilmTitle]=useState(project?.narrationAnalysis?.title||'');
  const [filmGenre,setFilmGenre]=useState('剧情/情感');
  const [narrationLanguage,setNarrationLanguage]=useState('简体中文（中国）');
  const [originalSoundRatio,setOriginalSoundRatio]=useState(()=>originalSoundRatioOf(project));
  const [customGenre,setCustomGenre]=useState('');
  const [openingRule,setOpeningRule]=useState('');
  const [plotText,setPlotText]=useState(project?.narrationAnalysis?.text||'');
  const [plotKey,setPlotKey]=useState(project?.narrationAnalysis?.key||'');
  const [showPlot,setShowPlot]=useState(Boolean(project?.narrationAnalysis?.text));
  const [recognizeFirst,setRecognizeFirst]=useState(true);
  const [indexMode,setIndexMode]=useState(readIndexMode);
  const [editMode,setEditMode]=useState(readEditMode);
  const chooseIndexMode=next=>{setIndexMode(next);savePreference('indexMode',next);};
  const chooseEditMode=next=>{setEditMode(next);savePreference('editMode',next);};
  const [ttsState,setTtsState]=useState({selectedPresetId:'',presets:[],speed:1,volume:1,inferMode:'快速推理',health:{running:false}});
  const [useExistingVoice,setUseExistingVoice]=useState(false);
  const [rangeEditor,setRangeEditor]=useState(null);
  const chatEndRef=useRef(null);
  const lastResetSeqRef=useRef(resetSeq);
  const activeProjectIdRef=useRef(project?.id||'');
  activeProjectIdRef.current=project?.id||'';

  const disabled=Boolean(job?.running);
  const sources=Array.isArray(project?.sources)&&project.sources.length?project.sources:(project?.source?[project.source]:[]);
  const sourceSignature=sources.map(s=>s.path).join('\n');
  const sourceSignatureRef=useRef({id:project?.id,signature:sourceSignature});
  const totalSourceDuration=sources.reduce((n,s)=>n+(Number(s.duration)||0),0);
  const formatDur=sec=>{const s=Math.max(0,Math.round(sec||0)),h=Math.floor(s/3600),m=Math.floor(s/60)%60,r=s%60;return h?`${h}小时${m}分${r}秒`:`${Math.floor(s/60)}分${r}秒`;};
  const editRange=src=>setRangeEditor({path:src.path,start:String(src.storyRange?.start??0),end:String(src.storyRange?.end??Math.floor(src.duration*100)/100)});
  const saveRange=()=>{const src=sources.find(s=>s.path===rangeEditor?.path);const a=Number(rangeEditor?.start),b=Number(rangeEditor?.end);if(!src||!rangeEditor.start.trim()||!rangeEditor.end.trim()||!Number.isFinite(a)||!Number.isFinite(b)||a<0||b<=a||b>src.duration)return notify('请输入有效剧情入点和出点（秒）','error');const next=sources.map(s=>s.path===src.path?{...s,storyRange:{start:a,end:b,method:'manual'}}:s);onProjectChange({...project,sources:next,source:next[0],narrationAnalysis:undefined});setPlotKey('');setPlotText('');setRangeEditor(null);notify('剧情范围已保存；后续匹配仅使用该区间');};
  const detectRanges=async()=>{try{const res=await runTool('本地识别片头片尾',()=>api('detectStoryRanges',project),project.id);if(res?.project){onProjectChange(res.project);if(res.detected){setPlotKey('');setPlotText('');}notify(res.pending?.length?'已完成自动检查；未确认的片源请点击「剧情范围」校准': '剧情范围已确认，匹配将排除片头片尾');}}catch{}};
  const stats=useMemo(()=>parseScriptSummary(scriptText),[scriptText]);
  const voiceMatchesCurrentScript=Boolean(project?.voice?.scriptKey&&project.voice.scriptKey===scriptKeyOf(scriptText));
  const actualOriginalRatio=useMemo(()=>{
    const clips=project?.clips||[],mode=project?.settings?.audio;
    if(!voiceMatchesCurrentScript||!project?.dialogueReport||!clips.some(c=>c.matchId)||!['story','voice'].includes(mode))return null;
    const all=clips.reduce((n,c)=>n+clipTimelineFrames(c),0);
    const original=mode==='story'?clips.filter(c=>c.audioRole==='original').reduce((n,c)=>n+clipTimelineFrames(c),0):0;
    return all?original/all*100:null;
  },[project?.clips,project?.dialogueReport,project?.settings?.audio,voiceMatchesCurrentScript]);
  const chaptersCount=project?.analysis?.sourceIndex?.chapters?.length||0;
  const dialogueCount=project?.analysis?.source?.segments?.length||0;
  const indexedSources=project?.analysis?.sourceIndex?.sources;
  const isSrcIndexed=src=>{
    if(Array.isArray(indexedSources))return indexedSources.some(item=>item.path===src.path&&item.chapters?.length>0&&(item.indexMode||'fine')===indexMode);
    return sources.length===1&&chaptersCount>0&&(project?.analysis?.sourceIndex?.indexMode||'fine')===indexMode;
  };
  const indexedCount=sources.filter(isSrcIndexed).length;
  const allSourcesIndexed=sources.length>0&&indexedCount>=sources.length&&chaptersCount>0;
  const sourceIndexed=chaptersCount>0||dialogueCount>0;
  const activePreset=promptState.presets.find(p=>p.id===promptState.selectedId);

  const loadAll=async()=>{
    if(!native)return;
    try{
      const [cfg,prompts,tts]=await Promise.all([api('getModelSettings'),api('getPromptPresets'),api('getTtsState')]);
      setModelConfig(cfg);
      setPromptState(prompts);
      const active=prompts.presets.find(p=>p.id===prompts.selectedId)||prompts.presets[0]||null;
      if(active){setPromptName(active.name);setPromptContent(active.content);}
      setTtsState(tts);
    }catch(e){notify(e.message,'error');}
  };
  const modelOptions=useMemo(()=>{
    const names=[...new Set([
      ...(Array.isArray(modelConfig.chatModels)?modelConfig.chatModels:[]),
      ...(modelConfig.chat?.model?[modelConfig.chat.model]:[]),
      ...(modelConfig.model?[modelConfig.model]:[]),
    ].filter(Boolean))];
    return names.map(name=>({
      id:name,
      name,
      isMain:name===modelConfig.model,
      tone:name===modelConfig.model?'teal':'violet',
    }));
  },[modelConfig]);
  const activeChatOption=modelOptions.find(o=>o.name===selectedModelName)||modelOptions[0]||null;

  useEffect(()=>{loadAll();},[]);
  useEffect(()=>{if(native&&active&&modelRefreshKey)api('getModelSettings').then(setModelConfig).catch(()=>{});},[active,modelRefreshKey]);
  useEffect(()=>{if(native&&active&&voiceRefreshKey)api('getTtsState').then(setTtsState).catch(()=>{});},[active,voiceRefreshKey]);
  useEffect(()=>{
    if(!modelOptions.length)return;
    if(!selectedModelName||!modelOptions.some(o=>o.name===selectedModelName)){
      const preferred=modelOptions.find(o=>!o.isMain)?.name||modelOptions[0].name;
      setSelectedModelName(preferred);
    }
  },[modelOptions,selectedModelName]);
  useEffect(()=>{const next=project?.script?.text||'';setScriptText(next);onDraftChange?.(next);setUseExistingVoice(false);},[project?.id,project?.script?.text]);
  useEffect(()=>{const nextBg=project?.backgroundNotes||'';setBackgroundNotes(nextBg);if(nextBg)setShowBgBox(true);setShowOverview(false);},[project?.id,project?.backgroundNotes]);
  useEffect(()=>{setMessages(Array.isArray(project?.agentMessages)?project.agentMessages:[]);},[project?.id,project?.agentMessages]);
  useEffect(()=>{
    const previous=sourceSignatureRef.current;
    const isNew=previous.id!==project?.id;
    const changed=previous.signature!==sourceSignature;
    sourceSignatureRef.current={id:project?.id,signature:sourceSignature};
    if(isNew||changed){
      const saved=isNew?project?.narrationAnalysis:null;
      setFilmTitle(saved?.title||'');setPlotText(saved?.text||'');setPlotKey(saved?.key||'');setShowPlot(Boolean(saved?.text));
      if(isNew){setFilmGenre('剧情/情感');setNarrationLanguage('简体中文（中国）');setOriginalSoundRatio(originalSoundRatioOf(project));setCustomGenre('');setOpeningRule('');setUseCustomRequirements(false);}
    }
  },[project?.id,sourceSignature]);
  useEffect(()=>{
    if(project?.narrationAnalysis?.key&&project.narrationAnalysis.text){setPlotText(project.narrationAnalysis.text);setPlotKey(project.narrationAnalysis.key);setShowPlot(true);}
  },[project?.id,project?.narrationAnalysis?.createdAt]);
  useEffect(()=>{chatEndRef.current?.scrollIntoView({behavior:'smooth'});},[messages.length]);
  useEffect(()=>{
    if(resetSeq===lastResetSeqRef.current)return;
    lastResetSeqRef.current=resetSeq;
    setScriptText('');
    setBackgroundNotes('');
    setShowBgBox(false);
    setShowOverview(false);
    setFilmTitle('');setFilmGenre('剧情/情感');setNarrationLanguage('简体中文（中国）');setOriginalSoundRatio('auto');setCustomGenre('');setOpeningRule('');setPlotText('');setPlotKey('');setShowPlot(false);
    setMessages([]);
    setChatInput('');
    onDraftChange?.('');
    setPromptName('');
    setPromptContent('');
    setUseCustomRequirements(false);
    setUseExistingVoice(false);
    setPromptState(s=>({...s,selectedId:''}));
    if(native)api('selectPromptPreset','').catch(()=>{});
  },[resetSeq]);
  useEffect(()=>{if(voiceMatchesCurrentScript)setUseExistingVoice(true);},[voiceMatchesCurrentScript,project?.voice?.path]);

  const selectPrompt=async id=>{
    const found=promptState.presets.find(p=>p.id===id);
    if(found){setPromptName(found.name);setPromptContent(found.content);}
    else{setPromptName('');setPromptContent('');}
    if(native)await api('selectPromptPreset',id).then(setPromptState).catch(()=>{});
  };

  const savePrompt=async(asNew=false)=>{
    if(!native)return;
    try{
      const next=await api('savePromptPreset',{
        id:asNew?'':(promptState.presets.find(p=>p.id===promptState.selectedId)?.id||''),
        name:promptName.trim(),
        content:promptContent,
      });
      setPromptState(next);
      const active=next.presets.find(p=>p.id===next.selectedId);
      if(active){setPromptName(active.name);setPromptContent(active.content);}
      notify(asNew?'已另存为新的提示词模板':'写作规范已保存，后续对话将默认带上');
    }catch(e){notify(e.message,'error');}
  };

  const deletePrompt=async()=>{
    if(!native||!promptState.selectedId)return;
    try{
      const next=await api('deletePromptPreset',promptState.selectedId);
      setPromptState(next);
      const active=next.presets.find(p=>p.id===next.selectedId)||null;
      setPromptName(active?.name||'');
      setPromptContent(active?.content||'');
      notify('已删除该提示词模板');
    }catch(e){notify(e.message,'error');}
  };

  const updateWordPreferences=async patch=>{
    setPromptState(s=>({...s,...patch}));
    if(native)await api('savePromptPreferences',patch).catch(()=>{});
  };

  const resolvedWordCount=promptState.wordCount==='auto'?'':(promptState.wordCount==='custom'?String(promptState.customWordCount||1800):promptState.wordCount);
  const promptWordSpec=useMemo(()=>useCustomRequirements?extractWordCountFromPrompt(promptContent):null,[promptContent,useCustomRequirements]);

  const buildIndex=async(force=false)=>{
    if(!sources.length)return notify('请先上传或导入原片','error');
    if(!modelConfig.baseUrl||!modelConfig.model)return notify('请先配置模型服务地址和模型名称','error');
    try{
      const res=await runTool(sources.length>1?`正在为 ${sources.length} 个原片建立对话索引`:'正在为原片建立对话索引',()=>api('indexAgentSource',project,{
        recognizeFirst,
        force,
        indexMode,
        backgroundNotes,
      }));
      if(res?.project){
        onProjectChange(res.project);
        const c=res.sourceIndex?.chapters?.length||0;
        const d=res.project?.analysis?.source?.segments?.length||0;
        notify(res.sourceIndex?.fromCache?`已加载缓存索引（${sources.length} 个视频 · ${c} 段剧情 · ${d} 句对白${res.sourceIndex?.overview?' · 含总览与爆点':''}），可直接对话创作`:`原片索引完成（${res.sourceIndex?.sources?.length||sources.length} 个视频 · ${c} 段剧情 · ${d} 句对白${res.sourceIndex?.overview?' · 含人物/主线/爆点总览':''}），现在可以在对话框中创作了`);
      }
    }catch{}
  };

  const validateWriter=()=>{
    if(!sources.length)return notify('请先上传或导入原片','error');
    const chosen=activeChatOption?.name||'';
    const base=chosen===modelConfig.chat?.model&&modelConfig.chat?.baseUrl?modelConfig.chat.baseUrl:modelConfig.baseUrl;
    if(!base||!chosen)return notify('请先配置文本模型服务地址和模型名称','error');
    return chosen;
  };
  const analyzePlot=async()=>{
    const chosenModel=validateWriter();if(!chosenModel)return;
    const launchedId=project.id;
    try{
      const res=await runTool('正在分析原片剧情',()=>api('analyzeAgentPlot',project,{title:filmTitle,modelName:chosenModel,backgroundNotes}),launchedId);
      if(res?.project){onProjectChange(res.project);if(activeProjectIdRef.current===launchedId){setPlotText(res.plot);setPlotKey(res.plotKey);setShowPlot(true);}notify(`剧情分析完成（${res.subtitleCount}句对白），可审核后生成文案`);}
    }catch{}
  };
  const generateScript=async()=>{
    const chosenModel=validateWriter();if(!chosenModel)return;
    if(filmGenre==='自定义类型'&&!customGenre.trim())return notify('请填写自定义影视类型','error');
    const launchedId=project.id;
    try{
      const res=await runTool('AI 正在分析字幕并创作文案',()=>api('generateAgentScript',project,{
        prompt:useCustomRequirements?promptContent:'',
        wordCount:resolvedWordCount,
        title:filmTitle,
        genre:filmGenre,
        language:narrationLanguage,
        originalSoundRatio,
        customGenre,
        openingRule,
        plotAnalysis:plotText,
        plotKey,
        modelName:chosenModel,
        backgroundNotes,
      }),launchedId);
      if(res?.project){
        onProjectChange(res.project);
        if(activeProjectIdRef.current===launchedId){setPlotText(res.plot);setPlotKey(res.plotKey);setShowPlot(true);}
        notify('文案创作完成，已填入右侧文案区，请审核后配音剪辑');
      }
    }catch{}
  };

  const sendMessage=async(overrideText)=>{
    const content=String(overrideText??chatInput).trim();
    if(!content)return;
    if(!sources.length)return notify('请先上传或导入原片','error');
    if(!sourceIndexed)return notify('请先点击上方「建立原片索引」，索引完成后即可连续对话创作','error');
    const chosenModel=activeChatOption?.name||'';
    const chatBase=(chosenModel&&chosenModel===modelConfig.chat?.model&&modelConfig.chat?.baseUrl)?modelConfig.chat.baseUrl:modelConfig.baseUrl;
    if(!chatBase||!chosenModel)return notify('请先配置模型服务地址和模型名称','error');

    const userMsg={id:`u-${Date.now()}`,role:'user',content,createdAt:Date.now()};
    const nextMessages=[...messages,userMsg];
    const previousMessages=messages;
    const launchedId=project.id;
    setMessages(nextMessages);
    setModelMenuOpen(false);
    if(overrideText===undefined)setChatInput('');
    try{
      const res=await runTool(`AI（${chosenModel}）正在回复`,()=>api('chatAgentScript',project,{
        messages:nextMessages,
        prompt:'',
        wordCount:'',
        modelName:chosenModel,
        backgroundNotes,
      }),launchedId);
      if(res?.project){
        onProjectChange(res.project);
        if(activeProjectIdRef.current===launchedId&&Array.isArray(res.project.agentMessages))setMessages(res.project.agentMessages);
        if(res.truncated){
          notify(res.finishReason==='length'||res.finishReason==='max_tokens'
            ?'提示：本次回复达到长度上限，后半段未显示完整；可直接发送“继续”让 AI 接着写。'
            :'提示：连接中途结束导致后半段未收全，可直接发送“继续”或再试一次。','error');
        }
      }else if(activeProjectIdRef.current===launchedId){
        setMessages(previousMessages);
        if(overrideText===undefined)setChatInput(content);
      }
    }catch{
      if(activeProjectIdRef.current===launchedId){
        setMessages(previousMessages);
        if(overrideText===undefined)setChatInput(content);
      }
    }
  };

  const clearChat=async()=>{
    if(!messages.length)return;
    setMessages([]);
    if(native&&project){
      try{
        const next=await api('clearAgentChat',project);
        onProjectChange(next);
      }catch{}
    }
    notify('已清空当前对话（原片索引已保留）');
  };

  const adoptReply=async text=>{
    const clean=String(text||'').trim();
    if(!clean)return;
    setScriptText(clean);
    onDraftChange?.(clean);
    if(native&&project){
      try{
        const p=await api('saveScriptText',project,clean);
        onProjectChange(p);
      }catch(e){return notify(e.message,'error');}
    }
    notify('已采用到右侧「固定格式文案区」，可直接点「一键匹配画面」');
  };

  const applyScriptToProject=async()=>{
    if(!scriptText.trim())return notify('请先输入或创作文案','error');
    try{
      const p=await api('saveScriptText',project,scriptText);
      onProjectChange(p);
      notify('已将文案写入当前项目');
    }catch(e){notify(e.message,'error');}
  };

  const copyText=async(text,label)=>{
    if(!text.trim())return notify('没有可复制的内容','error');
    await navigator.clipboard.writeText(text);
    notify(label);
  };

  const exportTxt=async()=>{
    if(!scriptText.trim())return notify('没有可导出的文案','error');
    try{
      const saved=await api('exportScriptFile',scriptText,`${project?.name||'创作文案'}.txt`);
      if(saved)notify('文案已导出');
    }catch(e){notify(e.message,'error');}
  };

  const oneClickMatch=async()=>{
    if(!sources.length)return notify('请先上传原片','error');
    if(!scriptText.trim())return notify('请先创作或填写解说文案','error');
    if(!(useExistingVoice&&project?.voice)&&!ttsState.selectedPresetId){
      return notify('请先选择克隆音色，或在右侧勾选使用已有配音','error');
    }
    try{
      const result=await runTool('一键克隆配音并匹配画面',()=>api('oneClickAgentMatch',project,{
        scriptText,
        useExistingVoice:Boolean(useExistingVoice&&project?.voice),
        ttsOptions:{
          presetId:ttsState.selectedPresetId,
          speed:ttsState.speed,
          volume:ttsState.volume,
          inferMode:ttsState.inferMode,
        },
        matchOptions:{useModel:Boolean(modelConfig.baseUrl&&modelConfig.model),indexMode,editMode},
      }));
      if(result?.project){
        onCompleteMatch(result.project);
        const quality=result.project.qualityReport;
        notify(`一键匹配完成！已生成 ${result.project.clips.length} 个原速片段并同步到「剪辑」主页。${result.workflow?.subtitleBatches!==undefined?`字幕匹配 ${result.workflow.subtitleBatches} 批新请求、${result.workflow.cachedGroups} 批缓存、${result.workflow.visualReviews} 次看图复核。`:''}${result.storyGuard?`已排除片头片尾，修正 ${result.storyGuard.fixed} 段，移除 ${result.storyGuard.dropped} 个无效候选。`:''}${result.flashGuard?`本地防闪帧修复 ${result.flashGuard.fixed} 处${result.flashGuard.unchecked||result.flashGuard.blocked?`，${result.flashGuard.unchecked+result.flashGuard.blocked} 处未完成安全修复` :''}。`:''}${quality?`编排非连续切换 ${quality.jumpCutsBefore} → ${quality.jumpCutsAfter} 次，自动重检通过 ${quality.recovered} 段。`:''}${result.weakCount?`其中 ${result.weakCount} 段解说画面待核验。`:''}${result.originalDialogue?.inserted?`已自动插入 ${result.originalDialogue.inserted} 段原画对白。`:''}${result.originalDialogue?.skipped?`另有 ${result.originalDialogue.skipped} 段原画尚未找到，请检查。`:''}`);
      }
    }catch{}
  };

  const dropSource=async e=>{
    e.preventDefault();
    e.stopPropagation();
    const files=[...(e.dataTransfer?.files||[])];
    if(!files.length||!native)return;
    const paths=files.map(f=>window.yingxu.filePath(f)).filter(Boolean);
    if(paths.length)await onImportSource(paths);
  };

  const renderSpecFields=()=><>
    <label className="studio-checkbox compact-check narrato-custom-check"><input type="checkbox" checked={useCustomRequirements} onChange={e=>setUseCustomRequirements(e.target.checked)} disabled={disabled}/><span>附加账号写作要求</span></label>
    {useCustomRequirements&&<>
    <div className="prompt-toolbar">
      <select aria-label="已保存的提示词模板" value={promptState.selectedId} onChange={e=>selectPrompt(e.target.value)} disabled={disabled}>
        <option value="">{promptState.presets.length?'选择我保存的提示词…':'暂无已保存提示词'}</option>
        {promptState.presets.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <input value={promptName} onChange={e=>setPromptName(e.target.value)} placeholder="模板名称" disabled={disabled}/>
      <button className="button secondary" onClick={()=>savePrompt(false)} disabled={!native||disabled} title="保存或更新当前模板"><Save size={14}/>保存</button>
      <button className="button secondary" onClick={()=>savePrompt(true)} disabled={!native||disabled} title="另存为一个新模板"><Plus size={14}/>另存为</button>
      {promptState.selectedId&&<button className="button secondary danger-btn" onClick={deletePrompt} disabled={!native||disabled} title="删除当前模板"><Trash2 size={14}/></button>}
    </div>

    <label className="studio-textarea-label auto-spec-editor">
      <textarea value={promptContent} onChange={e=>setPromptContent(e.target.value)}
        placeholder="可选：填写账号风格、原声开场、信息增量等额外创作要求；留空则使用内置影视解说提示词。" disabled={disabled}/>
    </label>
    </>}

    <div className="word-count-row">
      <label>
        <span className="heading-with-tip">目标旁白字数<InfoTip place="top" text={promptWordSpec?`已检测到附加要求中的字数（${promptWordSpec.label} 字），将优先执行该要求。`:'内置影视解说提示词会根据此选项控制正文篇幅。'}/></span>
        <select value={promptState.wordCount||'1800-2500'} onChange={e=>updateWordPreferences({wordCount:e.target.value})} disabled={disabled}>
          {WORD_COUNT_OPTIONS.map(([val,label])=><option key={val} value={val}>{label}</option>)}
        </select>
      </label>
      {promptState.wordCount==='custom'&&<label className="custom-count-field">
        <span>自定义字数</span>
        <div>
          <input type="number" min="100" max="15000" step="100" value={promptState.customWordCount||1800}
            onChange={e=>setPromptState(s=>({...s,customWordCount:Number(e.target.value)||1800}))}
            onBlur={e=>updateWordPreferences({customWordCount:Number(e.target.value)||1800})} disabled={disabled}/>
          <small>字</small>
        </div>
      </label>}
    </div>
  </>;

  const renderModelPicker=()=><div className="chat-model-picker">
    {modelMenuOpen&&<>
      <button type="button" className="menu-dismiss" tabIndex={-1} aria-label="收起模型选择" onClick={()=>setModelMenuOpen(false)}/>
      <div className="chat-model-menu" role="menu" onClick={e=>e.stopPropagation()}>
        {modelOptions.length?modelOptions.map(opt=><button key={opt.id} type="button" role="menuitem"
          className={`chat-model-option ${activeChatOption?.name===opt.name?'is-selected':''}`}
          onClick={()=>{setSelectedModelName(opt.name);try{localStorage.setItem('yingxu.chatModel',opt.name);}catch{};setModelMenuOpen(false);}}>
          <span className={`model-badge-icon is-${opt.tone}`}>{opt.isMain?<Zap size={14}/>:<Sparkles size={14}/>}</span>
          <span className="chat-model-option-copy">
            <strong>{opt.name}</strong>
          </span>
          {activeChatOption?.name===opt.name&&<Check size={15} className="chat-model-check"/>}
        </button>):<div className="chat-model-empty">尚未配置可用模型</div>}
      </div>
    </>}
    <button type="button" className="chat-model-pill" disabled={disabled} onClick={()=>setModelMenuOpen(v=>!v)} title="选择剧情分析与文案创作的文本模型">
      <span className={`model-badge-icon is-${activeChatOption?.tone||'teal'}`}>{activeChatOption?.isMain?<Zap size={12}/>:<Sparkles size={12}/>}</span>
      <span className="chat-model-pill-name">{activeChatOption?activeChatOption.name:'选择模型'}</span>
      {modelMenuOpen?<ChevronDown size={13}/>:<ChevronUp size={13}/>}
    </button>
  </div>;

  return <section className="studio-workspace" style={active?undefined:{display:'none'}} aria-hidden={!active} onDragOver={e=>e.preventDefault()} onDrop={dropSource}>
    <div className="studio-header">
      <div>
        <span className="eyebrow">映序 / 原片索引对话创作工作台</span>
        <h1 className="heading-with-tip">灵感 Agent<InfoTip place="right" text="流程：上传原片 → 一键建立全片剧情与对白索引 → 在对话框里多轮拆集、写稿、改稿 → 采用到右侧一键克隆配音并匹配画面。"/></h1>
      </div>
      <div className="studio-header-actions">
        <button className="button secondary" onClick={onOpenModelConfig}><Settings2 size={14}/>模型配置</button>
        <button className="button secondary" onClick={onOpenVoiceStudio}><Mic size={14}/>声音克隆设置</button>
      </div>
    </div>

    <ApiUsagePanel api={api} native={native} projectId={project?.id||''} active={active} running={disabled} modelRefreshKey={modelRefreshKey} notify={notify}/>
    {job?.error&&!job?.running&&<div className="studio-error-banner" role="alert">
      <AlertCircle size={16}/>
      <div><strong>上次任务失败：</strong><span>{job.label}</span>{voiceMatchesCurrentScript&&<small> · 本轮生成的克隆配音和已匹配进度已保留，可直接点「一键匹配画面」断点续跑。</small>}</div>
      <button onClick={()=>onDismissJob?.()} aria-label="关闭错误提示"><X size={14}/></button>
    </div>}

    <div className="studio-columns agent-columns">
      <div className="studio-card agent-chat-column">
        <div className={`agent-source-box ${agentMode==='chat'&&allSourcesIndexed?'has-index-ready':''}`}>
          <div className="agent-source-top">
            <div className="agent-source-main">
              <div className="agent-source-meta">
                <Film size={18}/>
                <div>
                  <strong>{sources.length===0?'尚未上传原片':sources.length===1?sources[0].name:`已上传 ${sources.length} 个原片视频 · 共 ${formatDur(totalSourceDuration)}`}</strong>
                  {sources.length===1&&<small>{`${formatDur(sources[0].duration)} · ${sources[0].width}×${sources[0].height}`}</small>}
                </div>
              </div>
              {agentMode==='chat'&&<div className={`inline-index-pill ${allSourcesIndexed?'is-ready':''}`}>
                <Database size={13}/>
                <span>{allSourcesIndexed?`已索引 ${sources.length>1?`${indexedCount}/${sources.length} 个视频 · `:''}${chaptersCount} 段 · ${dialogueCount} 句对白${project?.analysis?.sourceIndex?.overview?' · 含总览':''}`:indexedCount>0?`已索引 ${indexedCount}/${sources.length} 个视频（新增视频待索引）`:dialogueCount>0?`已识别 ${dialogueCount} 句对白（待建画面索引）`:'未建立原片索引'}</span>
                {project?.analysis?.sourceIndex?.overview&&<button type="button" className="text-button inline-ov-btn" onClick={()=>setShowOverview(v=>!v)}>{showOverview?'收起总览':'查看总览'}</button>}
                <InfoTip place="bottom" text={allSourcesIndexed?'索引已包含人物关系表、因果故事主线、真实场景清单与高能爆点候选，以及逐段实景和对白时间轴。':'支持上传多个视频并依次建立完整实景、人物关系、故事线与爆点索引；新增视频时会保留已缓存索引。'}/>
              </div>}
            </div>
            <div className="agent-source-actions">
              <button type="button" className={`button secondary compact-btn ${backgroundNotes.trim()?'has-notes':''}`} onClick={()=>setShowBgBox(v=>!v)} disabled={disabled} title="可选补充人物名单、身份关系或前情提要，帮助看片与索引更精准识别人名与场景">人物/背景{backgroundNotes.trim()?' · 已填':''}</button>
              <button className="button secondary compact-btn" onClick={()=>onImportSource()} disabled={!native||disabled} title="支持多选或分批添加多个原片视频"><FolderOpen size={14}/>{sources.length?'添加视频':'上传原片'}</button>
              {onImportSourceFolder&&<button className="button secondary compact-btn" onClick={()=>onImportSourceFolder()} disabled={!native||disabled} title="直接选择一个存放整季多集原片的文件夹（支持最多 100 集）"><FolderOpen size={14}/>导入文件夹</button>}
              {agentMode==='chat'&&<>
                <IndexModeSelect value={indexMode} onChange={chooseIndexMode} disabled={disabled}/>
                <label className="studio-checkbox compact-check" title="提取原片真实人声对白时间轴">
                  <input type="checkbox" checked={recognizeFirst} onChange={e=>setRecognizeFirst(e.target.checked)} disabled={disabled}/>
                  <span>含对白索引</span>
                </label>
                <button className={`button compact-btn ${allSourcesIndexed?'secondary':'primary'}`} onClick={()=>buildIndex(false)} disabled={!native||disabled||!sources.length}>
                  {allSourcesIndexed?<><RefreshCw size={13}/>复用索引</>:indexedCount>0?<><RefreshCw size={13}/>补充索引</>:<><Sparkles size={13}/>建立原片索引</>}
                </button>
                {allSourcesIndexed&&<button className="text-button" onClick={()=>buildIndex(true)} disabled={!native||disabled} title="强制重新分析，可能产生 API 费用">重新分析</button>}
              </>}
            </div>
          </div>
          {sources.length>0&&<div className="agent-source-list">
            {sources.map((src,idx)=><div key={src.path} className={`agent-source-chip ${agentMode==='chat'&&isSrcIndexed(src)?'indexed':''}`}>
              <span className="chip-index">{idx+1}</span>
              <span className="chip-name" title={src.path}>{src.name}</span>
              <small>{formatDur(src.duration)}</small>
              <button type="button" className="text-button" title={src.storyRange?`剧情区间 ${formatDur(src.storyRange.start)}–${formatDur(src.storyRange.end)}`:'手动确认有效剧情范围'} disabled={disabled} onClick={()=>editRange(src)}>{src.storyRange?(src.storyRange.method==='repeat-audio'&&(!src.storyRange.head||!src.storyRange.tail)?'范围待确认':'剧情范围 ✓'):'剧情范围'}</button>
              {agentMode==='chat'&&isSrcIndexed(src)&&<i className="chip-done" title="已建立剧情索引"/>}
              {sources.length>1&&<div className="chip-move">
                <button type="button" title="上移顺序" aria-label={`上移 ${src.name}`} disabled={!native||disabled||idx===0} onClick={()=>onReorderSource?.(idx,idx-1)}><ChevronUp size={12}/></button>
                <button type="button" title="下移顺序" aria-label={`下移 ${src.name}`} disabled={!native||disabled||idx===sources.length-1} onClick={()=>onReorderSource?.(idx,idx+1)}><ChevronDown size={12}/></button>
              </div>}
              <button type="button" className="chip-remove" title="移除此视频" aria-label={`移除 ${src.name}`} disabled={!native||disabled} onClick={()=>onRemoveSource?.(src.path)}><X size={12}/></button>
            </div>)}
          </div>}
          {sources.length>0&&<div className="editing-mode-row" style={{flexWrap:'wrap',gap:8}}><button type="button" className="button secondary compact-btn" onClick={detectRanges} disabled={!native||disabled}><RefreshCw size={13}/>自动识别片头片尾</button><small>{sources.every(s=>s.storyRange&&(s.storyRange.method!=='repeat-audio'||(s.storyRange.head&&s.storyRange.tail)))?'已确认有效剧情范围':'优先自动识别重复片头片尾，未确认可手动设置'}</small></div>}
          {rangeEditor&&sources.some(s=>s.path===rangeEditor.path)&&<div className="agent-bg-notes" style={{padding:10}}><strong>有效剧情范围（秒）</strong><div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap',marginTop:6}}><label>入点 <input type="number" min="0" step="0.1" style={{width:90}} disabled={disabled} value={rangeEditor.start} onChange={e=>setRangeEditor(r=>({...r,start:e.target.value}))}/></label><label>出点 <input type="number" min="0" step="0.1" style={{width:90}} disabled={disabled} value={rangeEditor.end} onChange={e=>setRangeEditor(r=>({...r,end:e.target.value}))}/></label><button type="button" className="button primary compact-btn" disabled={disabled} onClick={saveRange}>保存</button><button type="button" className="text-button" onClick={()=>setRangeEditor(null)}>取消</button></div><small>原片文件不会裁切；只限制写稿、自动匹配和候选镜头的范围。</small></div>}
          {showBgBox&&<div className="agent-bg-notes">
            <textarea rows={2} value={backgroundNotes} disabled={disabled}
              placeholder="可选：补充人物名单、身份关系或关键场景提示（例如：周恩来在监狱审讯犯人，非医院场景），建立索引和写稿会自动参考此信息。"
              onChange={e=>setBackgroundNotes(e.target.value)}
              onBlur={()=>{if(project&&(project.backgroundNotes||'')!==backgroundNotes.trim())onProjectChange({...project,backgroundNotes:backgroundNotes.trim()||undefined});}}/>
          </div>}
          {showOverview&&project?.analysis?.sourceIndex?.overview&&<div className="agent-overview-drawer">
            <div className="overview-head"><strong>全局人物关系 · 故事主线 · 爆点总览</strong><button type="button" className="text-button" onClick={()=>setShowOverview(false)}>收起</button></div>
            <pre>{project.analysis.sourceIndex.overview}</pre>
          </div>}
        </div>

        <div className="agent-mode-bar">
          <div className="segmented agent-mode-switch" role="tablist" aria-label="文案创作模式">
            <button type="button" role="tab" aria-selected={agentMode==='auto'} className={agentMode==='auto'?'active':''} onClick={()=>switchAgentMode('auto')}>
              <Sparkles size={13}/>看片自动文案
            </button>
            <button type="button" role="tab" aria-selected={agentMode==='chat'} className={agentMode==='chat'?'active':''} onClick={()=>switchAgentMode('chat')}>
              <MessageSquare size={13}/>原片对话创作
              {chaptersCount>0&&<span className="mode-ready-dot" title="原片索引已就绪"/>}
            </button>
          </div>
          <span className="agent-mode-meta">
            {agentMode==='auto'
              ?<>字幕理解 → 剧情审核 → 解说正文<InfoTip place="bottom" text="采用 NarratoAI 的内置影视解说模板：先提取真实对白，分析人物关系及剧情，再生成独立的解说正文。此阶段不匹配画面。"/></>
              :<>纯对话创作，完全以你输入的提示词为准<InfoTip place="bottom" text="无前置提示词限制：仅随附当前原片的画面与对白索引作为参考资料，所有任务要求、风格与输出格式完全由你在对话框的输入决定。"/></>}
          </span>
        </div>

        {agentMode==='auto'?<div className="agent-auto-panel">
          <div className="narrato-settings">
            <label><span>作品名称</span><input value={filmTitle} onChange={e=>setFilmTitle(e.target.value)} placeholder={sources[0]?.name?.replace(/\.[^.]+$/,'')||'例如：白鹿原'} disabled={disabled}/></label>
            <label><span>影视类型</span><select value={filmGenre} onChange={e=>setFilmGenre(e.target.value)} disabled={disabled}>{FILM_GENRES.map(g=><option key={g}>{g}</option>)}</select></label>
            <label><span>解说语言</span><select value={narrationLanguage} onChange={e=>setNarrationLanguage(e.target.value)} disabled={disabled}>{['简体中文（中国）','繁體中文','English','日本語','한국어'].map(l=><option key={l}>{l}</option>)}</select></label>
            {filmGenre==='自定义类型'&&<label className="narrato-wide"><span>自定义类型</span><input value={customGenre} onChange={e=>setCustomGenre(e.target.value)} disabled={disabled} placeholder="输入类型和叙事方向"/></label>}
            <label className="narrato-hook"><span>开头钩子（可选）</span><input value={openingRule} onChange={e=>setOpeningRule(e.target.value)} disabled={disabled} placeholder="留空使用：人物困境＋反常信息＋悬念问题"/></label>
            <label><span className="heading-with-tip">原片占比<InfoTip place="top" text="智能占比保留当前 AI 自主规划逻辑。手动占比是生成文案时的原声音频时长目标，不是原片画面比例；实际成片时长取决于配音和真实对白匹配。0% 表示纯解说。"/></span><select aria-label="原片占比" value={originalSoundRatio} onChange={e=>setOriginalSoundRatio(e.target.value)} disabled={disabled}>{ORIGINAL_SOUND_OPTIONS.map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
          </div>
          <div className="narrato-stage-head"><strong>剧情理解</strong><span>{plotKey?'已分析 · 可修改':'通过原片对白自动分析'}</span><button type="button" className="button secondary compact-btn" onClick={analyzePlot} disabled={!native||disabled||!sources.length}><FileText size={14}/>{plotKey?'重新分析剧情':'分析剧情'}</button></div>
          {plotKey&&<div className="narrato-plot-box"><button className="text-button" type="button" onClick={()=>setShowPlot(v=>!v)}>{showPlot?<ChevronUp size={13}/>:<ChevronDown size={13}/>} {showPlot?'收起剧情理解':'查看 / 修改剧情理解'}</button>{showPlot&&<textarea aria-label="可编辑的剧情理解" value={plotText} onChange={e=>setPlotText(e.target.value)} disabled={disabled} rows={8}/>}</div>}
          <div className="narrato-stage-head"><strong>解说创作</strong><span>内置模板 · 可附加账号创作要求</span></div>
          {renderSpecFields()}
          <div className="auto-writer-footer">
            <small className="narrato-footnote">{plotText.trim()?'按审核后的剧情出稿':'自动分析剧情后出稿'} · 不进行画面匹配</small>
            <div className="auto-writer-actions">
              {renderModelPicker()}
              <button
                type="button"
                className="button primary oneclick-cta"
                onClick={generateScript}
                disabled={!native||disabled||!sources.length}
                title="根据原片字幕、剧情理解和内置提示词生成解说正文"
              >
                <Sparkles size={15}/>{plotText.trim()?'生成解说文案':'一键分析并生成文案'}
              </button>
            </div>
          </div>
        </div>:<>
          <div className="agent-chat-head">
            <span className="heading-with-tip">原片创作对话（{messages.length?`已对话 ${Math.ceil(messages.length/2)} 轮`:'等待开始'}）<InfoTip place="right" text="仅附上已索引的原片画面与对白作为参考资料，无前置提示词；满意后点「采用到右侧文案区」即可配音剪辑。"/></span>
            {messages.length>0&&<button className="text-button" onClick={clearChat} disabled={disabled}><Trash2 size={12}/>清空对话</button>}
          </div>

          <div className="agent-chat-messages">
            {messages.length===0?<div className="agent-chat-empty">
              <Sparkles size={22}/>
              <strong>{sourceIndexed?'索引已就绪，可以直接开始对话创作':'在上方点击「建立原片索引」后即可在此对话创作'}</strong>
            </div>:messages.map(msg=>{
              const replyChars=msg.role==='assistant'?String(msg.content||'').replace(/\s+/g,'').length:0;
              return <div key={msg.id} className={`chat-bubble-row ${msg.role==='user'?'is-user':'is-assistant'}`}>
              <div className="chat-bubble">
                <div className="chat-bubble-text">{msg.content}</div>
                {msg.role==='assistant'&&<div className="chat-bubble-actions">
                  <button type="button" className="adopt-btn" onClick={()=>adoptReply(msg.content)} disabled={disabled}><Check size={13}/>采用到右侧文案区</button>
                  <button type="button" className="text-button" onClick={()=>copyText(msg.content,'已复制这条回复')}><Copy size={12}/>复制</button>
                  <span className="chat-bubble-stats">约 {replyChars.toLocaleString()} 字</span>
                </div>}
              </div>
            </div>;})}
            <div ref={chatEndRef}/>
          </div>

          <div className="agent-chat-composer">
            <div className="chat-composer-shell">
              <textarea
                rows={6}
                value={chatInput}
                onChange={e=>setChatInput(e.target.value)}
                onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendMessage();}}}
                placeholder={sourceIndexed?'输入你的指令或提示词，完全按你的要求执行…':'请先在顶部点击「建立原片索引」…'}
                disabled={disabled}
              />
              <div className="chat-composer-bar">
                <span className="chat-composer-hint"/>
                <div className="chat-composer-controls">
                  {renderModelPicker()}
                  <button type="button" className="button primary chat-send-btn" onClick={()=>sendMessage()} disabled={!native||disabled||!sourceIndexed||!chatInput.trim()} title="发送">
                    <Send size={15}/>发送
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>}
      </div>

      <div className="studio-card">
        <div className="studio-card-head">
          <div>
            <h3>2. 固定格式文案与一键匹配画面</h3>
            <small>检测到 {stats.originalQuotes} 句“原画：”角色台词 · {stats.narrationBlocks} 段解说旁白</small>
          </div>
          <div className="script-mini-actions">
            <button className="text-button" onClick={()=>copyText(stats.narrationText,'已只复制旁白（可直接去外部配音）')}><Copy size={12}/>只复制旁白</button>
            <button className="text-button" onClick={()=>copyText(scriptText,'已复制完整文案')}><Copy size={12}/>复制全文</button>
            <button className="text-button" onClick={exportTxt}><Download size={12}/>导出TXT</button>
          </div>
        </div>

        <label className="studio-textarea-label script-editor-label">
          <textarea value={scriptText} onChange={e=>{const v=e.target.value;setScriptText(v);setUseExistingVoice(false);onDraftChange?.(v);}}
            placeholder={`在左侧对话创作后点击「采用到右侧文案区」，或直接粘贴固定格式文案：\n\n原画：\n\n角色：“原片真实台词。”\n\n解说旁白段落紧接在后……`} disabled={disabled}/>
        </label>
        <div className="script-word-count" aria-live="polite" title="不计空白、原画标记和原画人物名，含正文标点。原声字数不是实际时长占比。">
          <span>总字数 <strong>{stats.totalChars.toLocaleString('zh-CN')}</strong></span>
          <span>旁白 <strong>{stats.narrationChars.toLocaleString('zh-CN')}</strong></span>
          <span>原声 <strong>{stats.originalChars.toLocaleString('zh-CN')}</strong></span>
          {actualOriginalRatio!==null&&<span className="script-actual-ratio">成片原声 <strong>{actualOriginalRatio.toFixed(1)}%</strong></span>}
        </div>

        <div className="oneclick-box">
          <div className="editing-mode-row"><EditModeSelect value={editMode} onChange={chooseEditMode} disabled={disabled}/><small>{editMode==='fast'?'字幕批量定位 · 不调用视觉模型':editMode==='balanced'?'字幕优先 · 最多6次疑难看图复核':'完整视觉分析 · 耗时和API消耗较高'}</small></div>
          <div className="oneclick-voice-row">
            <label>
              <span>克隆配音音色</span>
              <select value={ttsState.selectedPresetId} onChange={async e=>{
                const id=e.target.value;
                setTtsState(s=>({...s,selectedPresetId:id}));
                if(native)await api('saveTtsSettings',{selectedPresetId:id}).catch(()=>{});
              }} disabled={disabled||(useExistingVoice&&Boolean(project?.voice))}>
                <option value="">{ttsState.presets.length?'选择克隆音色…':'暂无音色，请点击右侧去上传参考音频'}</option>
                {ttsState.presets.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label>
              <span>配音模式</span>
              <select value={ttsState.inferMode||'快速推理'} onChange={async e=>{
                const inferMode=e.target.value;
                setTtsState(s=>({...s,inferMode}));
                if(native)await api('saveTtsSettings',{inferMode}).catch(()=>{});
              }} disabled={disabled||(useExistingVoice&&Boolean(project?.voice))}>
                <option value="快速推理">快速推理（推荐·更省时）</option>
                <option value="普通推理">普通推理（较慢）</option>
              </select>
            </label>
            {project?.voice&&<label className="studio-checkbox inline-check">
              <input type="checkbox" checked={useExistingVoice} onChange={e=>setUseExistingVoice(e.target.checked)} disabled={disabled}/>
              <span>改用当前项目已有配音（{project.voice.name}）</span>
            </label>}
          </div>
          <div className="studio-footer-actions">
            <InfoTip place="top" text={useExistingVoice&&project?.voice?(voiceMatchesCurrentScript?'当前文案已生成过配音，点击「一键匹配画面」将跳过重新配音并从断点续跑。':'已勾选复用项目当前配音，将直接识别并进入主页时间线。'):'将自动保存文案 → IndexTTS 合成旁白配音 → 语音识别与 AI 画面匹配 → 进入主页时间线。'}/>
            <button className="button secondary" onClick={applyScriptToProject} disabled={!native||disabled||!scriptText.trim()}><FileText size={14}/>仅写入项目文案</button>
            <button className="button primary oneclick-cta" onClick={oneClickMatch} disabled={!native||disabled||!sources.length||!scriptText.trim()}>
              <Wand2 size={16}/>一键匹配画面
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>;
}
