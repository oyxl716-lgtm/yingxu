import React,{useEffect,useMemo,useState} from 'react';
import {AlertCircle,CheckCircle2,Copy,Download,FileText,Film,FolderOpen,Mic,Plus,Save,Settings2,Sparkles,Trash2,Wand2,X} from 'lucide-react';
import {parseScriptSummary} from './script-format.mjs';

const WORD_COUNT_OPTIONS=[
  ['auto','不限字数（由提示词控制）'],
  ['600-900','精简短篇 · 600–900 字（约 2–4 分钟）'],
  ['1200-1600','标准中篇 · 1200–1600 字（约 5–7 分钟）'],
  ['1800-2500','深度长篇 · 1800–2500 字（约 7–10 分钟）'],
  ['custom','自定义字数…'],
];

const scriptKeyOf=text=>{const s=String(text||'').trim();return `${s.length}:${s.slice(0,40)}:${s.slice(-40)}`;};

export default function InspirationAgent({api,native,project,resetSeq=0,onDraftChange,onImportSource,onProjectChange,onCompleteMatch,runTool,job,onDismissJob,notify,onOpenModelConfig,onOpenVoiceStudio}){
  const [modelConfig,setModelConfig]=useState({baseUrl:'',model:'',hasKey:false});
  const [promptState,setPromptState]=useState({selectedId:'',wordCount:'1800-2500',customWordCount:1800,presets:[]});
  const [promptName,setPromptName]=useState('');
  const [promptContent,setPromptContent]=useState('');
  const [scriptText,setScriptText]=useState(project?.script?.text||'');
  const [recognizeFirst,setRecognizeFirst]=useState(true);
  const [ttsState,setTtsState]=useState({selectedPresetId:'',presets:[],speed:1,volume:1,inferMode:'快速推理',health:{running:false}});
  const [useExistingVoice,setUseExistingVoice]=useState(false);

  const disabled=Boolean(job?.running);
  const stats=useMemo(()=>parseScriptSummary(scriptText),[scriptText]);
  const voiceMatchesCurrentScript=Boolean(project?.voice?.scriptKey&&project.voice.scriptKey===scriptKeyOf(scriptText));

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
  useEffect(()=>{loadAll();},[]);
  useEffect(()=>{const next=project?.script?.text||'';setScriptText(next);onDraftChange?.(next);setUseExistingVoice(false);},[project?.id,project?.script?.text]);
  useEffect(()=>{
    if(!resetSeq)return;
    setScriptText('');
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
      notify(asNew?'已另存为新的提示词模板':'提示词已保存，下次打开可直接选用');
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

  const generateScript=async()=>{
    if(!project?.source)return notify('请先上传或导入原片','error');
    if(!promptContent.trim())return notify('请先填写你的创作提示词','error');
    if(!modelConfig.baseUrl||!modelConfig.model)return notify('请先配置模型服务地址和模型名称','error');
    try{
      const res=await runTool('AI 正在观看原片创作文案',()=>api('generateAgentScript',project,{
        prompt:promptContent,
        wordCount:resolvedWordCount,
        recognizeFirst,
      }));
      if(res){
        setScriptText(res.text);
        if(res.project)onProjectChange(res.project);
        notify(`文案创作完成（${res.mode==='google-video'?'Google 原生整片理解':'视觉抽帧+剧情分析'}）`);
      }
    }catch{}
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

  return <section className="studio-workspace" onDragOver={e=>e.preventDefault()} onDrop={dropSource}>
    <div className="studio-header">
      <div>
        <span className="eyebrow">映序 / 全流程创作工作台</span>
        <h1>灵感 Agent</h1>
        <p>上传原片 → 用你的专属提示词创作固定格式文案 → 点击「一键匹配画面」自动克隆配音并排好主页时间线。</p>
      </div>
      <div className="studio-header-actions">
        <span className={`service-pill ${modelConfig.baseUrl&&modelConfig.model?'online':''}`}>
          <i/>{modelConfig.model?`模型：${modelConfig.model}`:'尚未配置模型'}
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
      <div className="studio-card">
        <div className="studio-card-head">
          <div>
            <h3>1. 原片与你的创作提示词</h3>
            <small>共用你在「模型配置」保存的 API 地址与密钥；提示词全部由你自定义并永久保存在本机</small>
          </div>
        </div>

        <div className="agent-source-box">
          <div className="agent-source-meta">
            <Film size={20}/>
            <div>
              <strong>{project?.source?project.source.name:'尚未上传原片（可点击右侧选择或直接拖入视频）'}</strong>
              <small>{project?.source?`${Math.floor(project.source.duration/60)}分${Math.round(project.source.duration%60)}秒 · ${project.source.width}×${project.source.height}`:'支持 MP4 / MOV / MKV 等格式，仅在本地分析与剪辑'}</small>
            </div>
          </div>
          <button className="button secondary" onClick={()=>onImportSource()} disabled={!native||disabled}><FolderOpen size={14}/>{project?.source?'更换原片':'上传原片'}</button>
        </div>

        <div className="prompt-toolbar">
          <select aria-label="已保存的提示词模板" value={promptState.selectedId} onChange={e=>selectPrompt(e.target.value)} disabled={disabled}>
            <option value="">{promptState.presets.length?'选择我保存的提示词…':'暂无已保存提示词（下方输入后保存）'}</option>
            {promptState.presets.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <input value={promptName} onChange={e=>setPromptName(e.target.value)} placeholder="模板名称，例如：年代剧毒舌解说" disabled={disabled}/>
          <button className="button secondary" onClick={()=>savePrompt(false)} disabled={!native||disabled} title="保存或更新当前模板"><Save size={14}/>保存</button>
          <button className="button secondary" onClick={()=>savePrompt(true)} disabled={!native||disabled} title="另存为一个新模板"><Plus size={14}/>另存为</button>
          {promptState.selectedId&&<button className="button secondary danger-btn" onClick={deletePrompt} disabled={!native||disabled} title="删除当前模板"><Trash2 size={14}/></button>}
        </div>

        <label className="studio-textarea-label prompt-editor-label">
          <span>创作提示词正文（无需写输出 JSON 或格式代码，软件会自动强制约束“原画：”固定格式）</span>
          <textarea value={promptContent} onChange={e=>setPromptContent(e.target.value)}
            placeholder="填写你的解说风格、开场钩子要求、叙事节奏或从知识库贴入修改后的写作规范…" disabled={disabled}/>
        </label>

        <div className="word-count-row">
          <label>
            <span>目标旁白字数</span>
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

        <label className="studio-checkbox">
          <input type="checkbox" checked={recognizeFirst} onChange={e=>setRecognizeFirst(e.target.checked)} disabled={disabled}/>
          <span>创作前先提取原片真实对白（强烈推荐，可让AI生成的“原画：”台词一字不差匹配原片声音）</span>
        </label>

        <div className="studio-footer-actions">
          <button className="button primary" onClick={generateScript} disabled={!native||disabled||!project?.source||!promptContent.trim()}>
            <Sparkles size={15}/>看片自动创作文案
          </button>
        </div>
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
            placeholder={`创作完成的文案将显示在这里（固定格式如下，可直接手动修改）：\n\n原画：\n\n角色：“原片真实台词。”\n\n解说旁白段落紧接在后……`} disabled={disabled}/>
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
          <p className="oneclick-hint">
            <CheckCircle2 size={14}/>{useExistingVoice&&project?.voice?(voiceMatchesCurrentScript?'检测到当前文案已生成过配音，点击「一键匹配画面」将跳过重新配音并自动从断点续跑。':'已勾选复用项目当前配音，点击「一键匹配画面」将直接识别并进入主页时间线。'):'点击下方「一键匹配画面」将自动执行：保存文案 → IndexTTS 克隆合成旁白配音 → 语音识别与 AI 画面匹配 → 自动进入主页「剪辑」时间线。'}
          </p>
          <div className="studio-footer-actions">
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
