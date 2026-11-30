import React,{useEffect,useMemo,useRef,useState} from 'react';
import {AudioLines,CheckCircle2,Mic,Play,Pause,Plus,RefreshCw,SlidersHorizontal,Trash2,Volume2,Power,PowerOff,Sparkles} from 'lucide-react';
import {parseScriptSummary} from './script-format.mjs';
import InfoTip from './InfoTip.jsx';

export default function VoiceStudio({api,native,project,embedded=false,resetSeq=0,onProjectChange,runTool,job,notify,onClose,onGoEditor,onGoAgent}){
  const [ttsState,setTtsState]=useState({serverUrl:'http://127.0.0.1:8081',installDir:'',selectedPresetId:'',speed:1,volume:1,inferMode:'普通推理',presets:[],health:{running:false}});
  const [newName,setNewName]=useState('');
  const [scriptDraft,setScriptDraft]=useState(project?.script?.text||'');
  const [playingId,setPlayingId]=useState('');
  const [showAdvanced,setShowAdvanced]=useState(false);
  const audioRef=useRef(null);
  const disabled=Boolean(job?.running);

  const loadState=async()=>{
    if(!native)return;
    try{const s=await api('getTtsState');setTtsState(s);}
    catch(e){notify(e.message,'error');}
  };
  useEffect(()=>{loadState();},[]);
  useEffect(()=>{setScriptDraft(project?.script?.text||'');},[project?.id,project?.script?.text,resetSeq]);

  const parsed=useMemo(()=>parseScriptSummary(scriptDraft),[scriptDraft]);
  const selectedPreset=ttsState.presets.find(p=>p.id===ttsState.selectedPresetId)||null;

  const updateSettings=async patch=>{
    setTtsState(s=>({...s,...patch}));
    if(!native)return;
    try{const s=await api('saveTtsSettings',patch);setTtsState(s);}
    catch(e){notify(e.message,'error');}
  };

  const addPreset=async explicitPath=>{
    if(!native)return notify('请在桌面版中使用本地参考音频克隆');
    try{
      const next=await api('pickReferenceAudio',{name:newName.trim(),explicitPath});
      if(next){setTtsState(next);setNewName('');notify('参考音频已保存为克隆音色');}
    }catch(e){notify(e.message,'error');}
  };

  const removePreset=async id=>{
    try{
      const next=await api('removeTtsPreset',id);
      setTtsState(next);
      notify('已移除该克隆音色');
    }catch(e){notify(e.message,'error');}
  };

  const toggleAudition=preset=>{
    const el=audioRef.current;
    if(!el||!preset.previewUrl)return;
    if(playingId===preset.id){el.pause();setPlayingId('');return;}
    el.src=preset.previewUrl;
    el.currentTime=0;
    setPlayingId(preset.id);
    el.play().catch(()=>{setPlayingId('');notify('参考音频试听失败','error');});
  };

  const startService=async()=>{
    try{
      const health=await runTool('启动本机 IndexTTS 语音服务',()=>api('startTtsServer'));
      await loadState();
      if(health?.running)notify('本机 IndexTTS 语音服务已就绪');
    }catch{}
  };

  const stopService=async()=>{
    try{
      await api('stopTtsServer');
      await loadState();
      notify('已停止本机语音服务并释放显存');
    }catch(e){notify(e.message,'error');}
  };

  const synthesize=async()=>{
    if(!scriptDraft.trim())return notify('请先在右侧填入或从「灵感」创作解说文案','error');
    if(!selectedPreset)return notify('请先选择或上传一个参考音色','error');
    try{
      const res=await runTool('正在克隆音色生成配音',()=>api('synthesizeVoiceover',project,{
        scriptText:scriptDraft,
        presetId:selectedPreset.id,
        speed:ttsState.speed,
        volume:ttsState.volume,
        inferMode:ttsState.inferMode,
      }));
      if(res?.project){
        onProjectChange(res.project);
        notify(`配音生成成功（共 ${res.synthesized.chunks} 段旁白，已写入当前项目）`);
      }
    }catch{}
  };

  const dropAudio=async e=>{
    e.preventDefault();
    e.stopPropagation();
    const file=e.dataTransfer?.files?.[0];
    if(!file||!native)return;
    await addPreset(window.yingxu.filePath(file));
  };

  return <section className={`studio-workspace ${embedded?'is-embedded':''}`} onDragOver={e=>e.preventDefault()} onDrop={dropAudio}>
    <audio ref={audioRef} onEnded={()=>setPlayingId('')} onPause={()=>setPlayingId('')}/>
    {embedded?<div className="voice-modal-toolbar">
      <div className="studio-header-actions">
        <span className={`service-pill ${ttsState.health?.running?'online':''}`}>
          <i/>{ttsState.health?.running?`IndexTTS 已就绪 (${ttsState.health.model||'1.5'})`:'语音服务未运行'}
        </span>
        <button className="button secondary" onClick={loadState} disabled={disabled} title="重新检查服务状态"><RefreshCw size={14}/>刷新</button>
        {ttsState.health?.running
          ?<button className="button secondary" onClick={stopService} disabled={disabled} title="停止语音服务以释放显卡显存"><PowerOff size={14}/>停止释放显存</button>
          :<button className="button primary" onClick={startService} disabled={!native||disabled}><Power size={14}/>启动本机语音服务</button>}
        <button className="button secondary" onClick={()=>setShowAdvanced(v=>!v)}><SlidersHorizontal size={14}/>服务路径</button>
      </div>
    </div>:<div className="studio-header">
      <div>
        <span className="eyebrow">映序 / 本地声音克隆工作台</span>
        <h1 className="heading-with-tip">配音与声音克隆<InfoTip place="right" text="直连本机 IndexTTS-1.5 引擎：上传几秒参考人声即可克隆音色，自动跳过“原画：”对白只合成旁白。"/></h1>
      </div>
      <div className="studio-header-actions">
        <span className={`service-pill ${ttsState.health?.running?'online':''}`}>
          <i/>{ttsState.health?.running?`IndexTTS 已就绪 (${ttsState.health.model||'1.5'})`:'语音服务未运行'}
        </span>
        <button className="button secondary" onClick={loadState} disabled={disabled} title="重新检查服务状态"><RefreshCw size={14}/>刷新</button>
        {ttsState.health?.running
          ?<button className="button secondary" onClick={stopService} disabled={disabled} title="停止语音服务以释放显卡显存"><PowerOff size={14}/>停止释放显存</button>
          :<button className="button primary" onClick={startService} disabled={!native||disabled}><Power size={14}/>启动本机语音服务</button>}
        <button className="button secondary" onClick={()=>setShowAdvanced(v=>!v)}><SlidersHorizontal size={14}/>服务路径</button>
      </div>
    </div>}

    {showAdvanced&&<div className="studio-config-bar">
      <label>语音服务地址<input value={ttsState.serverUrl} onChange={e=>setTtsState(s=>({...s,serverUrl:e.target.value}))} onBlur={e=>updateSettings({serverUrl:e.target.value})}/></label>
      <label>IndexTTS 目录<input value={ttsState.installDir} placeholder="例如 E:\index-tts1-win" onChange={e=>setTtsState(s=>({...s,installDir:e.target.value}))} onBlur={e=>updateSettings({installDir:e.target.value})}/></label>
      <small>提示：若识别显卡显存紧张，识别前可点击上方「停止释放显存」错开占用。</small>
    </div>}

    <div className="studio-columns voice-columns">
      <div className="studio-card">
        <div className="studio-card-head">
          <div>
            <h3 className="heading-with-tip">参考音色库<InfoTip place="right" text="支持拖入或上传 WAV / MP3 / M4A 参考人声，也会自动发现本机 prompts 目录样本。"/></h3>
          </div>
          <span className="count-chip">{ttsState.presets.length} 个音色</span>
        </div>

        <div className="voice-add-row">
          <input value={newName} onChange={e=>setNewName(e.target.value)} placeholder="给新克隆音色起个名字（可选）" disabled={disabled}/>
          <button className="button primary" onClick={()=>addPreset()} disabled={!native||disabled}><Plus size={14}/>添加克隆音色</button>
        </div>

        <div className="voice-preset-grid">
          {ttsState.presets.map(preset=>{
            const active=preset.id===selectedPreset?.id;
            const playing=playingId===preset.id;
            return <div key={preset.id} className={`voice-preset-card ${active?'active':''}`} onClick={()=>updateSettings({selectedPresetId:preset.id})}>
              <div className="voice-preset-top">
                <span className="voice-avatar"><Mic size={16}/></span>
                <div>
                  <strong>{preset.name}</strong>
                  <small>{preset.source==='user'?'我上传保存的音色':'本机 IndexTTS 样本'}</small>
                </div>
                {active&&<CheckCircle2 size={16} className="voice-check"/>}
              </div>
              <div className="voice-preset-actions" onClick={e=>e.stopPropagation()}>
                <button className="text-button" onClick={()=>toggleAudition(preset)} disabled={!preset.previewUrl}>
                  {playing?<><Pause size={12}/>暂停试听</>:<><Play size={12}/>试听参考</>}
                </button>
                {preset.source==='user'&&<button className="text-button danger" onClick={()=>removePreset(preset.id)} disabled={disabled}><Trash2 size={12}/>移除</button>}
              </div>
            </div>;
          })}
          {!ttsState.presets.length&&<div className="studio-empty">
            <Mic size={28}/>
            <p>还没有可用的克隆音色</p>
            <small>点击上方「添加克隆音色」或直接把 5~15 秒清晰人声音频拖进这里。</small>
          </div>}
        </div>
      </div>

      <div className="studio-card">
        <div className="studio-card-head">
          <div>
            <h3>参数调节与配音合成</h3>
            <small>仅合成旁白；已自动识别并跳过 {parsed.originalQuotes} 句“原画：”角色对白</small>
          </div>
          <div className="segmented">
            {['普通推理','快速推理'].map(m=><button key={m} className={ttsState.inferMode===m?'active':''} onClick={()=>updateSettings({inferMode:m})}>{m}</button>)}
          </div>
        </div>

        <div className="voice-sliders">
          <label>
            <span>语速 <strong>{ttsState.speed.toFixed(2)}x</strong></span>
            <input type="range" min="0.6" max="1.6" step="0.05" value={ttsState.speed}
              onChange={e=>setTtsState(s=>({...s,speed:Number(e.target.value)}))}
              onMouseUp={e=>updateSettings({speed:Number(e.currentTarget.value)})}
              onTouchEnd={e=>updateSettings({speed:Number(e.currentTarget.value)})}/>
          </label>
          <label>
            <span>音量 <strong>{Math.round(ttsState.volume*100)}%</strong></span>
            <input type="range" min="0.2" max="1.8" step="0.05" value={ttsState.volume}
              onChange={e=>setTtsState(s=>({...s,volume:Number(e.target.value)}))}
              onMouseUp={e=>updateSettings({volume:Number(e.currentTarget.value)})}
              onTouchEnd={e=>updateSettings({volume:Number(e.currentTarget.value)})}/>
          </label>
        </div>

        <label className="studio-textarea-label">
          <span className="heading-with-tip">待配音文案<InfoTip place="top" text="可直接修改；含“原画：”时自动跳过原片人物台词。"/></span>
          <textarea value={scriptDraft} onChange={e=>setScriptDraft(e.target.value)} placeholder="粘贴或填写文案…" disabled={disabled}/>
        </label>

        {project?.voice&&<div className="generated-voice-bar">
          <Volume2 size={16}/>
          <div>
            <strong>当前项目配音：{project.voice.name}</strong>
            <small>时长 {project.voice.duration?.toFixed(1)} 秒</small>
          </div>
          {project.voice.url&&<audio controls src={project.voice.url}/>}
        </div>}

        <div className="studio-footer-actions">
          <button className="button primary" onClick={synthesize} disabled={!native||disabled||!scriptDraft.trim()||!selectedPreset}>
            <AudioLines size={15}/>生成克隆配音并写入项目
          </button>
          {embedded
            ?<button className="button secondary" onClick={onClose||onGoAgent}><CheckCircle2 size={14}/>选好返回灵感</button>
            :<>
              <button className="button secondary" onClick={onGoAgent}><Sparkles size={14}/>返回灵感 Agent</button>
              <button className="button secondary" onClick={onGoEditor}>回到剪辑主页</button>
            </>}
        </div>
      </div>
    </div>
  </section>;
}
