import React,{useEffect,useMemo,useRef,useState} from 'react';
import {AlertCircle,Check,CheckCircle2,ChevronDown,ChevronUp,Copy,Database,Download,FileText,Film,FolderOpen,MessageSquare,Mic,Plus,RefreshCw,Save,Send,Settings2,Sparkles,Trash2,Wand2,X,Zap} from 'lucide-react';
import {extractWordCountFromPrompt,parseScriptSummary} from './script-format.mjs';
import InfoTip from './InfoTip.jsx';

const WORD_COUNT_OPTIONS=[
  ['auto','不限字数（由提示词控制）'],
  ['600-900','精简短篇 · 600–900 字（约 2–4 分钟）'],
  ['1200-1600','标准中篇 · 1200–1600 字（约 5–7 分钟）'],
  ['1800-2500','深度长篇 · 1800–2500 字（约 7–10 分钟）'],
  ['custom','自定义字数…'],
];

const STARTER_PROMPTS=[
  '先把这集梳理成 2～3 条互相独立又可衔接的 3 分钟故事线大纲，先别写正文。',
  '请写出第 1 集解说文案正文（约 1300 字，包含“原画：”真实台词），结尾留好悬念方便衔接下一集。',
  '挑出本集最狠、最有反差的几句原片台词，建议几种开场明暗钩方案。',
];

const QUICK_INSERTS=[
  ['写第1集','请写出第 1 集完整解说文案正文（包含“原画：”真实台词）。'],
  ['接下一集','请承接上一集的结尾悬念，写出下一集完整解说文案正文（包含“原画：”真实台词）。'],
  ['扩写到1500字','上面这版篇幅偏短。请保留主线和“原画：”台词，把每个核心场景的前因、人物动作神态、对白铺垫和旁白心理判断写透，扩写到纯解说旁白 1450～1600 字再完整输出一版。'],
  ['再毒舌一点','整体剧情不错，请把旁白改得更口语、更毒舌一点，保留“原画：”台词。'],
  ['压缩字数','篇幅偏长，请精简中段过渡，把纯旁白控制在 1300 字左右重新输出一版。'],
];

const scriptKeyOf=text=>{const s=String(text||'').trim();return `${s.length}:${s.slice(0,40)}:${s.slice(-40)}`;};

export default function InspirationAgent({api,native,project,resetSeq=0,modelRefreshKey=1,onDraftChange,onImportSource,onProjectChange,onCompleteMatch,runTool,job,onDismissJob,notify,onOpenModelConfig,onOpenVoiceStudio}){
  const [modelConfig,setModelConfig]=useState({baseUrl:'',model:'',hasKey:false,chatModels:[],chat:{baseUrl:'',model:'',hasKey:false}});
  const [promptState,setPromptState]=useState({selectedId:'',wordCount:'1800-2500',customWordCount:1800,presets:[]});
  const [promptName,setPromptName]=useState('');
  const [promptContent,setPromptContent]=useState('');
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
  const [recognizeFirst,setRecognizeFirst]=useState(true);
  const [ttsState,setTtsState]=useState({selectedPresetId:'',presets:[],speed:1,volume:1,inferMode:'快速推理',health:{running:false}});
  const [useExistingVoice,setUseExistingVoice]=useState(false);
  const chatEndRef=useRef(null);

  const disabled=Boolean(job?.running);
  const stats=useMemo(()=>parseScriptSummary(scriptText),[scriptText]);
  const voiceMatchesCurrentScript=Boolean(project?.voice?.scriptKey&&project.voice.scriptKey===scriptKeyOf(scriptText));
  const chaptersCount=project?.analysis?.sourceIndex?.chapters?.length||0;
  const dialogueCount=project?.analysis?.source?.segments?.length||0;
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
  useEffect(()=>{if(native&&modelRefreshKey)api('getModelSettings').then(setModelConfig).catch(()=>{});},[modelRefreshKey]);
  useEffect(()=>{
    if(!modelOptions.length)return;
    if(!selectedModelName||!modelOptions.some(o=>o.name===selectedModelName)){
      const preferred=modelOptions.find(o=>!o.isMain)?.name||modelOptions[0].name;
      setSelectedModelName(preferred);
    }
  },[modelOptions,selectedModelName]);
  useEffect(()=>{const next=project?.script?.text||'';setScriptText(next);onDraftChange?.(next);setUseExistingVoice(false);},[project?.id,project?.script?.text]);
  useEffect(()=>{setMessages(Array.isArray(project?.agentMessages)?project.agentMessages:[]);},[project?.id,project?.agentMessages]);
  useEffect(()=>{chatEndRef.current?.scrollIntoView({behavior:'smooth'});},[messages.length]);
  useEffect(()=>{
    if(!resetSeq)return;
    setScriptText('');
    setMessages([]);
    setChatInput('');
    onDraftChange?.('');
    setPromptName('');
    setPromptContent('');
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
  const promptWordSpec=useMemo(()=>extractWordCountFromPrompt(promptContent),[promptContent]);

  const buildIndex=async(force=false)=>{
    if(!project?.source)return notify('请先上传或导入原片','error');
    if(!modelConfig.baseUrl||!modelConfig.model)return notify('请先配置模型服务地址和模型名称','error');
    try{
      const res=await runTool('正在为原片建立对话索引',()=>api('indexAgentSource',project,{
        recognizeFirst,
        force,
      }));
      if(res?.project){
        onProjectChange(res.project);
        const c=res.sourceIndex?.chapters?.length||0;
        const d=res.project?.analysis?.source?.segments?.length||0;
        notify(res.sourceIndex?.fromCache?`已加载缓存索引（${c} 段剧情 · ${d} 句对白），可直接对话创作`:`原片索引完成（${c} 段剧情 · ${d} 句对白），现在可以在对话框中创作了`);
      }
    }catch{}
  };

  const generateScript=async()=>{
    if(!project?.source)return notify('请先上传或导入原片','error');
    if(!promptContent.trim())return notify('请先选择或填写写作规范提示词模板','error');
    if(!modelConfig.baseUrl||!modelConfig.model)return notify('请先配置模型服务地址和模型名称','error');
    const chosenModel=activeChatOption?.name||'';
    try{
      const res=await runTool('AI 正在观看原片创作文案',()=>api('generateAgentScript',project,{
        prompt:promptContent,
        wordCount:resolvedWordCount,
        recognizeFirst,
        modelName:chosenModel,
      }));
      if(res?.project){
        onProjectChange(res.project);
        notify(`文案创作完成（${res.mode==='google-video'?'Google 原生整片理解':'视觉抽帧+剧情分析'}），已填入右侧文案区`);
      }
    }catch{}
  };

  const sendMessage=async(overrideText)=>{
    const content=String(overrideText??chatInput).trim();
    if(!content)return;
    if(!project?.source)return notify('请先上传或导入原片','error');
    if(!sourceIndexed)return notify('请先点击上方「建立原片索引」，索引完成后即可连续对话创作','error');
    const chosenModel=activeChatOption?.name||'';
    const chatBase=(chosenModel&&chosenModel===modelConfig.chat?.model&&modelConfig.chat?.baseUrl)?modelConfig.chat.baseUrl:modelConfig.baseUrl;
    if(!chatBase||!chosenModel)return notify('请先配置模型服务地址和模型名称','error');

    const userMsg={id:`u-${Date.now()}`,role:'user',content,createdAt:Date.now()};
    const nextMessages=[...messages,userMsg];
    const previousMessages=messages;
    setMessages(nextMessages);
    setModelMenuOpen(false);
    if(overrideText===undefined)setChatInput('');
    try{
      const res=await runTool(`AI（${chosenModel}）正在回复`,()=>api('chatAgentScript',project,{
        messages:nextMessages,
        prompt:'',
        wordCount:'',
        modelName:chosenModel,
      }));
      if(res?.project){
        onProjectChange(res.project);
        if(Array.isArray(res.project.agentMessages))setMessages(res.project.agentMessages);
      }else{
        setMessages(previousMessages);
        if(overrideText===undefined)setChatInput(content);
      }
    }catch{
      setMessages(previousMessages);
      if(overrideText===undefined)setChatInput(content);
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
    if(!project?.source)return notify('请先上传原片','error');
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
        matchOptions:{useModel:Boolean(modelConfig.baseUrl&&modelConfig.model)},
      }));
      if(result?.project){
        onCompleteMatch(result.project);
        notify(`一键匹配完成！已生成 ${result.project.clips.length} 个镜头并同步到「剪辑」主页。${result.originalDialogue?.inserted?`已自动插入 ${result.originalDialogue.inserted} 段原画对白。`:''}`);
      }
    }catch{}
  };

  const dropSource=async e=>{
    e.preventDefault();
    e.stopPropagation();
    const file=e.dataTransfer?.files?.[0];
    if(!file||!native)return;
    await onImportSource(window.yingxu.filePath(file));
  };

  const renderSpecFields=()=><>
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
        placeholder="填写账号写作规范，或从上方选择已保存模板…" disabled={disabled}/>
    </label>

    <div className="word-count-row">
      <label>
        <span className="heading-with-tip">兜底旁白字数<InfoTip place="top" text={promptWordSpec?`已检测到提示词内字数要求（${promptWordSpec.label} 字），将优先按提示词或对话本轮指令执行；此选项仅作兜底。`:'仅在提示词正文和本轮对话均未写明字数时生效。'}/></span>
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
    <button type="button" className="chat-model-pill" disabled={disabled} onClick={()=>setModelMenuOpen(v=>!v)} title="切换成稿模型（看片分析使用主模型）">
      <span className={`model-badge-icon is-${activeChatOption?.tone||'teal'}`}>{activeChatOption?.isMain?<Zap size={12}/>:<Sparkles size={12}/>}</span>
      <span className="chat-model-pill-name">{activeChatOption?activeChatOption.name:'选择模型'}</span>
      {modelMenuOpen?<ChevronDown size={13}/>:<ChevronUp size={13}/>}
    </button>
  </div>;

  return <section className="studio-workspace" onDragOver={e=>e.preventDefault()} onDrop={dropSource}>
    <div className="studio-header">
      <div>
        <span className="eyebrow">映序 / 原片索引对话创作工作台</span>
        <h1 className="heading-with-tip">灵感 Agent<InfoTip place="right" text="流程：上传原片 → 一键建立全片剧情与对白索引 → 在对话框里多轮拆集、写稿、改稿 → 采用到右侧一键克隆配音并匹配画面。"/></h1>
      </div>
      <div className="studio-header-actions">
        <span className={`service-pill ${(modelConfig.baseUrl&&modelConfig.model)||(modelConfig.chat?.baseUrl&&modelConfig.chat?.model)?'online':''}`}>
          <i/>{activeChatOption&&activeChatOption.name!==modelConfig.model?`索引：${modelConfig.model||'未配'} · 对话：${activeChatOption.name}`:(modelConfig.model?`模型：${modelConfig.model}`:'尚未配置模型')}
        </span>
        <button className="button secondary" onClick={onOpenModelConfig}><Settings2 size={14}/>模型配置</button>
        <button className="button secondary" onClick={onOpenVoiceStudio}><Mic size={14}/>声音克隆设置</button>
      </div>
    </div>

    {job?.error&&!job?.running&&<div className="studio-error-banner" role="alert">
      <AlertCircle size={16}/>
      <div><strong>上次任务失败：</strong><span>{job.label}</span>{voiceMatchesCurrentScript&&<small> · 本轮生成的克隆配音和已匹配进度已保留，可直接点「一键匹配画面」断点续跑。</small>}</div>
      <button onClick={()=>onDismissJob?.()} aria-label="关闭错误提示"><X size={14}/></button>
    </div>}

    <div className="studio-columns agent-columns">
      <div className="studio-card agent-chat-column">
        <div className={`agent-source-box ${agentMode==='chat'&&chaptersCount>0?'has-index-ready':''}`}>
          <div className="agent-source-main">
            <div className="agent-source-meta">
              <Film size={18}/>
              <div>
                <strong>{project?.source?project.source.name:'尚未上传原片'}</strong>
                {project?.source&&<small>{`${Math.floor(project.source.duration/60)}分${Math.round(project.source.duration%60)}秒 · ${project.source.width}×${project.source.height}`}</small>}
              </div>
            </div>
            {agentMode==='chat'&&<div className={`inline-index-pill ${chaptersCount>0?'is-ready':''}`}>
              <Database size={13}/>
              <span>{chaptersCount>0?`已索引 ${chaptersCount} 段 · ${dialogueCount} 句对白`:dialogueCount>0?`已识别 ${dialogueCount} 句对白（待建画面索引）`:'未建立原片索引'}</span>
              <InfoTip place="bottom" text={chaptersCount>0?'同片索引已缓存复用，在下方直接对话拆集、写稿、修改无需重新看片。':'建立原片画面与对白索引后，可在对话框里直接自由创作并自动输出“原画：”固定格式。'}/>
            </div>}
          </div>
          <div className="agent-source-actions">
            <button className="button secondary compact-btn" onClick={()=>onImportSource()} disabled={!native||disabled}><FolderOpen size={14}/>{project?.source?'更换原片':'上传原片'}</button>
            {agentMode==='chat'&&<>
              <label className="studio-checkbox compact-check" title="提取原片真实人声对白时间轴">
                <input type="checkbox" checked={recognizeFirst} onChange={e=>setRecognizeFirst(e.target.checked)} disabled={disabled}/>
                <span>含对白索引</span>
              </label>
              <button className={`button compact-btn ${chaptersCount>0?'secondary':'primary'}`} onClick={()=>buildIndex(chaptersCount>0)} disabled={!native||disabled||!project?.source}>
                {chaptersCount>0?<><RefreshCw size={13}/>重新索引</>:<><Sparkles size={13}/>建立原片索引</>}
              </button>
            </>}
          </div>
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
              ?<>一键按规范看片写稿，直接填入右侧<InfoTip place="bottom" text="适合一次性直接出稿：选好写作规范后点右下角「看片自动创作文案」，会自动识片、写稿并直接填入右侧固定格式文案区。"/></>
              :<>只基于原片索引与原画排版格式对话<InfoTip place="bottom" text="纯对话创作：不加载自动文案那边的写作规范，完全以你在对话框下的指令为准，生成正文自动带“原画：”固定排版格式。"/></>}
          </span>
        </div>

        {agentMode==='auto'?<div className="agent-auto-panel">
          {renderSpecFields()}
          <div className="auto-writer-footer">
            <label className="studio-checkbox compact-check" title="提取原片真实人声对白时间轴，便于精确还原“原画：”台词">
              <input type="checkbox" checked={recognizeFirst} onChange={e=>setRecognizeFirst(e.target.checked)} disabled={disabled}/>
              <span>含对白索引</span>
            </label>
            <div className="auto-writer-actions">
              {renderModelPicker()}
              <button
                type="button"
                className="button primary oneclick-cta"
                onClick={generateScript}
                disabled={!native||disabled||!project?.source}
                title="直接按原片和当前写作规范自动生成完整文案并填入右侧文案区"
              >
                <Sparkles size={15}/>看片自动创作文案
              </button>
            </div>
          </div>
        </div>:<>
          <div className="agent-chat-head">
            <span className="heading-with-tip">原片创作对话（{messages.length?`已对话 ${Math.ceil(messages.length/2)} 轮`:'等待开始'}）<InfoTip place="right" text="每次回复仅基于全片索引、原画固定排版格式与你的对话指令创作；满意后点「采用到右侧文案区」即可配音剪辑。"/></span>
            {messages.length>0&&<button className="text-button" onClick={clearChat} disabled={disabled}><Trash2 size={12}/>清空对话</button>}
          </div>

          <div className="agent-chat-messages">
            {messages.length===0?<div className="agent-chat-empty">
              <Sparkles size={22}/>
              <strong>{sourceIndexed?'索引已就绪，可以直接开始对话创作':'在上方点击「建立原片索引」后即可在此对话创作'}</strong>
              <div className="starter-chips">
                {STARTER_PROMPTS.map((text,i)=><button key={i} type="button" className="starter-chip" disabled={disabled||!sourceIndexed} onClick={()=>sendMessage(text)}>{text}</button>)}
              </div>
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
            <div className="quick-insert-row">
              {QUICK_INSERTS.map(([label,text])=><button key={label} type="button" className="quick-pill" disabled={disabled} onClick={()=>setChatInput(text)}>{label}</button>)}
            </div>
            <div className="chat-composer-shell">
              <textarea
                rows={6}
                value={chatInput}
                onChange={e=>setChatInput(e.target.value)}
                onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendMessage();}}}
                placeholder={sourceIndexed?'输入指令，例如：“先给我列 3 条 3 分钟故事线大纲” 或 “写第 1 集，约 1500 字，口语犀利一点”':'请先在顶部点击「建立原片索引」…'}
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
          <textarea value={scriptText} onChange={e=>{const v=e.target.value;setScriptText(v);onDraftChange?.(v);}}
            placeholder={`在左侧对话创作后点击「采用到右侧文案区」，或直接粘贴固定格式文案：\n\n原画：\n\n角色：“原片真实台词。”\n\n解说旁白段落紧接在后……`} disabled={disabled}/>
        </label>

        <div className="oneclick-box">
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
            <button className="button primary oneclick-cta" onClick={oneClickMatch} disabled={!native||disabled||!project?.source||!scriptText.trim()}>
              <Wand2 size={16}/>一键匹配画面
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>;
}
