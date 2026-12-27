import React,{useEffect,useState} from 'react';
import InfoTip from './InfoTip.jsx';
import {IndexModeSelect,EditModeSelect,readIndexMode,readEditMode,savePreference} from './ApiUsagePanel.jsx';
import {AudioLines,ScanLine,Settings2,ArrowUpRight,Play,Check,CheckCircle2,Search,LoaderCircle,KeyRound,Eye,FolderOpen,RefreshCw,ChevronRight,AlertCircle,Download} from 'lucide-react';
const time=s=>`${String(Math.floor(s/60)).padStart(2,'0')}:${(s%60).toFixed(1).padStart(4,'0')}`;
const getSources=project=>Array.isArray(project?.sources)&&project.sources.length?project.sources:(project?.source?[project.source]:[]);
const clipSourceUrl=(project,item)=>{const list=getSources(project);return (item?.sourcePath&&list.find(s=>s.path===item.sourcePath)?.url)||list[0]?.url||project?.source?.url;};
const MODEL_CATALOG=[['tiny','快速 · tiny','75 MB'],['small','均衡 · small','464 MB'],['large-v3','精细 · large-v3','2.9 GB']];
export default function ToolsPanel({api,project,onChange,onPreview,onComplete,replaceClipId,onReplace,runTool,job,notify,initialTab='recognition',native,updateState,onUpdateState}){
  const [tab,setTab]=useState(initialTab),[status,setStatus]=useState(null),[model,setModel]=useState('small'),[device,setDevice]=useState('auto');
  const [transcriptKind,setTranscriptKind]=useState('source'),[query,setQuery]=useState(''),[rowIndex,setRowIndex]=useState(0),[posters,setPosters]=useState([]),[search,setSearch]=useState('');
  const [config,setConfig]=useState({baseUrl:'',model:'',hasKey:false,chatModels:[]}),[key,setKey]=useState(''),[showKey,setShowKey]=useState(false),[draft,setDraft]=useState(null);
  const [preview,setPreview]=useState(null),[sourcePreview,setSourcePreview]=useState(null);
  const [useModel,setUseModel]=useState(false),[draftName,setDraftName]=useState(project?.name||'');
  const [indexMode,setIndexMode]=useState(readIndexMode),[editMode,setEditMode]=useState(readEditMode);
  const rows=project?.matches||[],row=rows[rowIndex];
  const pendingRows=rows.filter(r=>r.needsReview).length;
  const nextPending=()=>{for(let offset=1;offset<=rows.length;offset++){const idx=(rowIndex+offset)%rows.length;if(rows[idx]?.needsReview){setRowIndex(idx);setSearch('');setPreview(null);break;}}};
  useEffect(()=>{document.querySelector('.narration-rows button.active')?.scrollIntoView({block:'nearest'});},[rowIndex]);
  const disabled=Boolean(job?.running);
  useEffect(()=>{setDraftName(project?.name||'');},[project?.id,project?.name]);
  useEffect(()=>{let live=true;(async()=>{try{const s=await api('toolsStatus');if(live){setStatus(s);if(s.models?.length&&!s.models.includes('small'))setModel(s.models[0]);}const c=await api('getModelSettings');if(live){setConfig(c);setUseModel(Boolean(c.baseUrl&&c.model));}}catch(e){if(live)setStatus({models:[],error:e.message});}})();return()=>{live=false;};},[]);
  useEffect(()=>{let live=true;setPosters([]);if(row&&native)api('candidatePosters',project,row).then(images=>{if(live)setPosters(images);}).catch(()=>{});return()=>{live=false;};},[row?.id,row?.candidates,native]);
  useEffect(()=>{const matchId=project?.clips?.find(c=>c.id===replaceClipId)?.matchId;if(matchId){const index=rows.findIndex(r=>r.id===matchId);if(index>=0)setRowIndex(index);}},[replaceClipId]);
  const perform=async(label,fn)=>{try{return await runTool(label,fn);}catch{return null;}};
  const download=name=>perform(`正在下载 ${name} 模型`,async()=>{
    const next=await api('downloadModel',name);
    if(next){setStatus(next);setModel(name);notify(`${name} 识别模型下载完成，可以直接开始识别。`);}
    return next;
  });
  const selectedReady=Boolean(status?.models?.includes(model));
  const recognize=kind=>perform(kind==='source'?'正在识别原片对白':'正在识别解说配音',async()=>{
    const analysis=await api('transcribe',project,kind,{model,device});
    onChange(p=>({...p,analysis:{...p.analysis,[kind]:analysis,...(kind==='source'&&Array.isArray(analysis?.sources)?{sources:analysis.sources}:{})},matches:undefined}));
    setTranscriptKind(kind);notify(`${kind==='source'?'原片':'配音'}识别完成，${analysis.segments.length} 段${analysis.cached?'（使用本地缓存）':''}`);return analysis;
  });
  const generate=()=>perform(useModel?'AI 自动匹配画面':'本地自动匹配画面',async()=>{
    const result=await api('autoMatch',project,{model,device,useModel,indexMode,editMode});
    onComplete(result.project);
    const quality=result.project.qualityReport;
    notify(`已生成 ${result.project.clips.length} 个原速片段。${quality?`编排非连续切换 ${quality.jumpCutsBefore} → ${quality.jumpCutsAfter} 次，自动重检通过 ${quality.recovered} 段。`:''}${result.weakCount?`${result.weakCount} 段待核验。`:''}${result.originalDialogue?.inserted?`已插入 ${result.originalDialogue.inserted} 段原画对白。`:``}${result.originalDialogue?.skipped?`${result.originalDialogue.skipped} 段原画未找到可靠对应，未插入。`:``}`);
    return result;
  });
  const updateRow=patch=>onChange(p=>({...p,matches:p.matches.map((r,i)=>i===rowIndex?{...r,...patch}:r)}));
  const rerank=()=>perform('正在按关键词重新检索',async()=>{const candidates=await api('searchCandidates',project,search||row.text,row.voiceEnd-row.voiceStart);updateRow({candidates,selected:0,confirmed:false,needsReview:true,segments:undefined,review:null});});
  const review=()=>perform('正在用模型复核画面',async()=>{const result=await api('reviewCandidates',project,row);updateRow({review:result,...(result.index>=0?{selected:result.index,confirmed:false}:{})});notify(result.index<0?'模型未找到能支持解说的画面，请重新检索。':'画面复核完成，请预览后确认。');});
  const choose=(candidate,index)=>{const target=replaceClipId||project.clips.find(c=>c.matchId===row.id)?.id;if(target)onReplace(candidate,posters[index],target);else updateRow({selected:index,confirmed:true,needsReview:false,weak:false,segments:undefined});};
  const saveConfig=()=>perform('正在保存模型设置',async()=>{const c=await api('saveModelSettings',{baseUrl:config.baseUrl,model:config.model,apiKey:key});setConfig(c);setKey('');notify('模型设置已保存，密钥保存在本机安全存储。');return c;});
  const exportDraft=()=>perform('正在生成剪映草稿',async()=>{const result=await api('exportDraft',project,draftName.trim());if(result){setDraft(result);notify(result.registered?`草稿「${result.name}」已生成并加入剪映列表`:'草稿已生成，请查看导入说明。');}return result;});
  const transcript=project?.analysis?.[transcriptKind];
  const transcriptRows=transcript?.segments.filter(s=>!query||s.text.includes(query))||[];
  const previewTranscriptLine=s=>{
    if(transcriptKind!=='source')return;
    const list=getSources(project);
    if(list.length<=1){setSourcePreview(s);return;}
    let cursor=0;
    for(const src of list){
      const end=cursor+(Number(src.duration)||0);
      if((s.sourcePath&&s.sourcePath===src.path)||(!s.sourcePath&&s.start<end)){
        setSourcePreview({...s,sourcePath:src.path,start:Math.max(0,s.start-cursor),end:Math.max(0,s.end-cursor)});
        return;
      }
      cursor=end;
    }
    setSourcePreview(s);
  };
  return <div className="automation-workspace">
    <nav className="tool-tabs">{[['recognition',AudioLines,'语音识别'],['matching',ScanLine,'画面匹配'],['model',Settings2,'模型配置'],['draft',ArrowUpRight,'剪映草稿']].map(([id,Icon,label])=><button key={id} className={tab===id?'active':''} onClick={()=>setTab(id)}><Icon size={16}/>{label}</button>)}</nav>
    <div className={`automation-content ${tab==='matching'?'matching-content':''}`}>
    {tab==='recognition'&&<>
      <div className="automation-heading"><div><h3 className="heading-with-tip">先听懂素材<InfoTip place="right" text="识别原片对白与解说配音，建立可检索的时间索引。"/></h3></div><span className={`local-badge ${status?.asr?'ready':''}`}><span/>{status===null?'检查本机工具':status.asr?(status.workerMode==='bundled'?'内置独立识别引擎':'本机识别'):'识别工具未就绪'}</span></div>
      {status?.error&&<div className="inline-message"><AlertCircle size={15}/>{status.error}</div>}
      {status&&<div className="env-checklist">
        <span className={`env-pill ${status.ffmpeg!==false?'ready':'missing'}`}><i/>视频引擎 FFmpeg · {status.ffmpeg!==false?'已就绪':'未找到'}</span>
        <span className={`env-pill ${status.asr?'ready':'missing'}`}><i/>识别引擎 · {status.asr?'已就绪':'未就绪'}</span>
        <span className={`env-pill ${status.draft?'ready':'missing'}`}><i/>剪映草稿 · {status.draft?'已就绪':'未就绪'}</span>
        {MODEL_CATALOG.map(([id,_title,size])=>{const ok=status.models?.includes(id);return ok?<span key={id} className="env-pill ready"><i/>{id} 模型 · 已就绪</span>:<button key={id} className="env-pill action" disabled={!native||disabled} onClick={()=>download(id)} title={`点击在线下载 ${id} 模型（约 ${size}）`}><Download size={12}/>下载 {id}（{size}）</button>;})}
      </div>}
      <div className="recognition-settings"><label>识别模型<select value={model} onChange={e=>setModel(e.target.value)} disabled={disabled}>{MODEL_CATALOG.map(([name,title,size])=>{const ok=status?.models?.includes(name);return <option key={name} value={name}>{title}{status?`（${ok?'已就绪':`未下载 · ${size}`}）`:''}</option>;})}</select></label><label>运算设备<select value={device} onChange={e=>setDevice(e.target.value)} disabled={disabled}><option value="auto">自动 · 优先显卡</option><option value="cuda">NVIDIA 显卡</option><option value="cpu">CPU</option></select></label>{status&&!selectedReady?<button className="button primary" disabled={!native||disabled} onClick={()=>download(model)}><Download size={13}/>下载 {model} 模型</button>:<span>优先使用内置或已缓存模型<br/>缺模型可上方一键下载</span>}</div>
      <div className="recognition-sources">{[['source','原片对白',getSources(project).length>1?{name:`共 ${getSources(project).length} 个原片视频`,duration:getSources(project).reduce((n,s)=>n+(Number(s.duration)||0),0),path:getSources(project).map(s=>s.name).join('、')}:project?.source],['voice','解说配音',project?.voice]].map(([kind,title,media])=><div className="recognition-source" key={kind}><div className="source-icon"><AudioLines size={22}/></div><div><strong>{title}</strong><span title={media?.path}>{media?.name||'尚未导入素材'}{media&&` · ${time(media.duration)}`}</span><small>{project?.analysis?.[kind]?`已识别 ${project.analysis[kind].segments.length} 段 · ${project.analysis[kind].model}`:selectedReady?'等待识别':`请先下载 ${model} 模型`}</small></div><button className="button secondary" disabled={!native||!media||!status?.asr||!selectedReady||disabled} onClick={()=>recognize(kind)}>{project?.analysis?.[kind]?<RefreshCw size={13}/>:<Play size={13}/>}开始识别</button></div>)}</div>
      <div className="transcript-heading"><div className="segmented">{[['source','原片对白'],['voice','解说配音']].map(([kind,name])=><button key={kind} className={transcriptKind===kind?'active':''} onClick={()=>setTranscriptKind(kind)}>{name}</button>)}</div><label className="search-field"><Search size={13}/><input placeholder="搜索识别内容" value={query} onChange={e=>setQuery(e.target.value)}/></label></div>
      {sourcePreview&&<div className="candidate-player"><video key={`${sourcePreview.sourcePath||''}:${sourcePreview.start}`} src={clipSourceUrl(project,sourcePreview)} controls autoPlay onLoadedMetadata={e=>{e.currentTarget.currentTime=sourcePreview.start;}} onTimeUpdate={e=>{if(e.currentTarget.currentTime>=sourcePreview.end)e.currentTarget.pause();}}/><button className="text-button" onClick={()=>setSourcePreview(null)}>关闭预览</button></div>}
      <div className="transcript-list">{transcriptRows.length?transcriptRows.slice(0,400).map((s,i)=><div className="transcript-line" key={i}><button disabled={transcriptKind!=='source'} onClick={()=>previewTranscriptLine(s)} title={transcriptKind==='source'?'预览原片此处':'配音时间'}>{transcriptKind==='source'&&Number.isInteger(s.sourceIndex)&&getSources(project).length>1?`V${s.sourceIndex+1} · `:''}{time(s.start)}<Play size={10}/></button><p>{s.text}</p></div>):<div className="automation-empty"><AudioLines size={28}/><p>{transcript?'没有找到匹配内容':'识别完成后，带时间点的对白会出现在这里。'}</p></div>}</div>
    </>}
      {tab==='recognition'&&transcriptRows.length>400&&<p className="field-note">当前显示前 400 段；输入关键词可检索全部 {transcript.segments.length} 段。</p>}
    {tab==='matching'&&<>
      <div className="automation-heading"><div><h3 className="heading-with-tip">{replaceClipId?'更换当前镜头':'自动匹配画面'}<InfoTip place="right" text="先用对白定位剧情，再看相关画面选镜头；只对拿不准的部分追加检查。"/></h3></div><button className="button primary" disabled={!project?.source||!project?.voice||disabled} onClick={generate}><ScanLine size={15}/>{useModel?'AI 自动匹配并生成时间线':'自动匹配并生成时间线'}</button></div>
      <div className="auto-match-options"><label><input type="checkbox" checked={useModel} disabled={disabled||!config.baseUrl||!config.model} onChange={e=>setUseModel(e.target.checked)}/><span>使用已配置模型定位场景并看图选择</span><small>{config.model||'尚未配置模型'}</small></label><InfoTip place="bottom" text={useModel?`会将文案、原片对白索引和候选截图发送到 ${config.baseUrl}。`:`本地模式按对白、文案和相邻镜头关系自动选择，不调用模型。`}/></div>
      {useModel&&<div className="editing-mode-row"><IndexModeSelect value={indexMode} onChange={v=>{setIndexMode(v);savePreference('indexMode',v);}} disabled={disabled}/><EditModeSelect value={editMode} onChange={v=>{setEditMode(v);savePreference('editMode',v);}} disabled={disabled}/></div>}
      {!rows.length?<div className="automation-empty tall"><ScanLine size={34}/><h4>点击上方按钮，一次完成匹配</h4><InfoTip place="top" text="先找相关剧情，再安排相邻解说；仅不确定的镜头会追加核验，结果自动缓存。"/></div>:<>
        <div className="match-summary"><span>{rows.length} 段配音 <i/>{pendingRows} 段待核验</span>{pendingRows>0?<button className="text-button" onClick={nextPending}>下一段待核验 <ChevronRight size={12}/></button>:<small>候选可预览</small>}</div>
        {project?.qualityReport&&<div className="match-summary" title="本次自动编排中源时间不连续的切换次数，不包含原片自然切镜；手动修改后的统计以重新匹配为准"><span>本次编排非连续切换：{project.qualityReport.jumpCutsBefore} → {project.qualityReport.jumpCutsAfter} 次</span><small>最长连续原片 {project.qualityReport.longestRunSeconds.toFixed(1)} 秒</small></div>}
        <div className="matching-layout"><div className="narration-rows" tabIndex={0} role="region" aria-label="配音段落列表">{rows.map((r,i)=><button className={i===rowIndex?'active':''} key={r.id} onClick={()=>{setRowIndex(i);setSearch('');setPreview(null);}}><span>{String(i+1).padStart(2,'0')}<small>{time(r.voiceStart)}</small>{r.needsReview?<small>待核验</small>:r.confirmed&&<CheckCircle2 size={12}/>}</span><p>{r.text}</p></button>)}</div>
        <div className="candidate-workspace" tabIndex={0} role="region" aria-label="候选画面列表">{row&&<><div className="current-narration"><small>配音 {time(row.voiceStart)} — {time(row.voiceEnd)} · {(row.voiceEnd-row.voiceStart).toFixed(1)} 秒</small><p>{row.text}</p></div><div className="candidate-search"><input aria-label="画面检索关键词" value={search} onChange={e=>setSearch(e.target.value)} placeholder="输入人物、对白或场景关键词"/><button onClick={rerank} disabled={disabled}><Search size={14}/></button></div>
          {preview&&<div className="candidate-player"><video key={`${preview.sourcePath||''}:${preview.start}`} src={clipSourceUrl(project,preview)} controls autoPlay onLoadedMetadata={e=>{e.currentTarget.currentTime=preview.start;}} onTimeUpdate={e=>{if(e.currentTarget.currentTime>=preview.end)e.currentTarget.pause();}}/><button className="text-button" onClick={()=>setPreview(null)}>关闭预览</button></div>}
          <div className="candidate-list">{row.candidates.map((c,i)=><div key={`${c.sourcePath||''}:${c.start}-${i}`} className={`candidate-item ${row.selected===i?'selected':''}`}><button className="candidate-image" onClick={()=>setPreview(c)} title="预览原片候选">{posters[i]?<img src={posters[i]} alt={`候选${i+1}画面`}/>:<ScanLine size={21}/>}<Play size={14} fill="currentColor"/><span>{c.sourceName?`${c.sourceName} `:''}{time(c.start)}</span></button><div className="candidate-info"><div><strong>候选 {i+1}</strong><small>{['hybrid-v1','hybrid-v2'].includes(c.scoreBasis)?`检索评分 ${Math.round(c.score*100)}/100`:c.method==='semantic'?'AI 场景定位':`对白相关度 ${Math.round(c.score*100)}%`}</small></div><p>{c.text}</p><button disabled={disabled} onClick={()=>choose(c,i)}>{row.confirmed&&row.selected===i?<><Check size={12}/>已采用</>:<>{replaceClipId?'替换时间线中此镜头':'采用此候选'} <ChevronRight size={12}/></>}</button></div></div>)}{!row.candidates.length&&<div className="inline-message">未找到相关对白，请更换关键词检索。</div>}</div>
          {row.review&&<div className="review-result"><Eye size={15}/><p><strong>{row.review.index<0?'需要重新选择画面':`模型建议：候选 ${row.review.index+1}`}</strong>{row.review.reason}</p></div>}
          <div className="visual-review"><button className="button secondary" disabled={!config.model||disabled||!row.candidates.length} onClick={review}><Eye size={14}/>用模型复核画面</button><InfoTip place="top" text={`将当前解说和候选截图发送到：${config.baseUrl||'尚未配置'}（需支持图片输入）。`}/></div>
        </>}</div></div>
      </>}
    </>}
    {tab==='model'&&<>
      <div className="automation-heading"><div><h3 className="heading-with-tip">连接你的模型<InfoTip place="right" text={`原片索引、画面匹配与对话框共用这套 API。${Array.isArray(config.chatModels)&&config.chatModels.length?`对话框可选：${config.chatModels.join('、')}${config.model?'、'+config.model:''}。`:''}`}/></h3></div><KeyRound size={23}/></div>
      <div className="model-form">
        <label><span className="heading-with-tip">服务地址<InfoTip place="right" text="支持 Chat Completions 兼容接口，可填写到 /v1 或 /chat/completions。"/></span><input aria-label="模型服务地址" placeholder="https://你的服务地址/v1" value={config.baseUrl} onChange={e=>setConfig(c=>({...c,baseUrl:e.target.value}))}/></label>
        <label><span className="heading-with-tip">索引/匹配主模型名称<InfoTip place="right" text="原片建立索引、自动匹配画面与视觉核验均固定使用这个主模型。"/></span><input aria-label="模型名称" placeholder="填写主模型（如 gemini-3-flash-preview）" value={config.model} onChange={e=>setConfig(c=>({...c,model:e.target.value}))}/></label>
        <label><span className="heading-with-tip">API 密钥<InfoTip place="right" text="密钥使用系统安全存储加密保存，不写入项目文件。"/></span> <span>{config.hasKey?'本机已保存':'未保存'}</span><div className="key-input"><input aria-label="API 密钥" type={showKey?'text':'password'} autoComplete="off" placeholder={config.hasKey?'留空保留已保存的密钥':'输入密钥，本地服务可留空'} value={key} onChange={e=>setKey(e.target.value)}/><button onClick={()=>setShowKey(!showKey)} title="显示或隐藏密钥"><Eye size={15}/></button></div></label>
        <div className="model-actions">
          <button className="button primary" onClick={saveConfig} disabled={disabled}>保存配置</button>
          <button className="button secondary" onClick={()=>perform('正在测试连接',async()=>{await api('testModel','main');notify('模型连接成功');})} disabled={disabled||!config.model}>测试已保存配置</button>
          {config.hasKey&&<button className="text-button" disabled={disabled} onClick={()=>perform('正在移除密钥',async()=>{const c=await api('saveModelSettings',{baseUrl:config.baseUrl,model:config.model,clearKey:true});setConfig(c);setKey('');notify('已移除保存的密钥');})}>移除密钥</button>}
        </div>
      </div>
    </>}
    {tab==='draft'&&<>
      <div className="automation-heading"><div><h3 className="heading-with-tip">交给剪映精剪<InfoTip place="right" text="将当前时间线导出为独立草稿，继续调整每一个镜头。"/></h3></div><ArrowUpRight size={25}/></div>
      <div className="draft-overview"><div><strong>{project?.clips?.length||0}<small>个镜头</small></strong><span>直接引用完整原片，可调整入出点</span></div><div><strong>{time(project?.clips?.reduce((n,c)=>n+c.end-c.start,0)||0)}<small>总时长</small></strong><span>{project?.settings?.audio==='story'?'人物对白与解说分别分轨':project?.settings?.audio==='voice'?'独立配音轨道':project?.settings?.audio==='mute'?'静音画面':'保留原片声音'}</span></div></div>
      <div className="draft-instructions"><h4>导出前</h4><ol><li>保存当前映序项目。</li><li>完全退出剪映，包括右下角托盘。</li><li>确认下方草稿名称后点导出，自动保存到剪映目录并加入列表。</li></ol><p>成功后打开剪映，按此名称即可在草稿列表快速找到。保留底部黑条，不生成字幕或开头花字；原片和配音请勿移动。</p></div>
      <label className="draft-name-field"><span>剪映草稿名称</span><input value={draftName} onChange={e=>setDraftName(e.target.value)} placeholder="输入在剪映中显示的名称" maxLength={80} disabled={disabled}/></label>
      <button className="button primary draft-export-button" onClick={exportDraft} disabled={disabled||!project?.clips?.length||!status?.draft||!draftName.trim()}><ArrowUpRight size={16}/>导出剪映草稿</button>
      {status&&!status.draft&&<p className="field-note">草稿生成工具未就绪，请检查 Python 中是否已安装 pyJianYingDraft。</p>}
      {draft&&<div className="draft-result"><CheckCircle2 size={22}/><div><strong>{draft.registered?'已加入剪映草稿列表':'草稿文件已生成，尚未加入列表'}</strong><p>{draft.name}</p><small>{draft.registered?'草稿已登记到剪映。若剪映正在打开，请重新启动或刷新草稿页。':draft.registerMessage||'请完全退出剪映和系统托盘后，点击“加入剪映列表”。'}</small><p className="field-note">第三方草稿格式可能随剪映版本变化；已明确显示登记状态。</p><div><button className="text-button" onClick={()=>api('reveal',draft.path)}>查看草稿文件夹 <FolderOpen size={13}/></button>{!draft.registered&&<button className="text-button" disabled={disabled} onClick={()=>perform('正在加入剪映列表',async()=>{const result=await api('registerDraft',draft.path);setDraft(d=>({...d,...result}));notify('草稿已加入剪映列表，请重新打开或刷新草稿页。');})}>加入剪映列表 <ChevronRight size={13}/></button>}</div></div></div>}
    </>}
    </div>
    {job&&<div className="tool-job"><div>{job.running?<LoaderCircle size={15} className="spin"/>:job.error?<AlertCircle size={15}/>:<CheckCircle2 size={15}/>}<span>{job.label}</span><small>{Math.round((job.progress||0)*100)}%</small>{job.running&&<button onClick={()=>api('cancelTool')}>取消任务</button>}</div><div className="progress-track"><span style={{width:`${(job.progress||0)*100}%`}}/></div></div>}
    <div className="update-bar">
      <div className="update-meta">
        <strong>软件更新 · v{updateState?.currentVersion||'0.6.3'}</strong>
        {updateState?.message&&<span>{updateState.message}</span>}
      </div>
      <div className="update-actions">
        {updateState?.status==='downloaded'?<button className="button primary" onClick={()=>api('installUpdate')}>重启并安装 v{updateState.latestVersion}</button>
        :updateState?.status==='available'?<button className="button primary" onClick={()=>api('downloadUpdate').catch(e=>notify(e.message,'error'))}><Download size={13}/>{updateState.manualOnly?'前往下载':'立即下载更新'} v{updateState.latestVersion}</button>
        :<button className="button secondary" disabled={!native||updateState?.status==='checking'||updateState?.status==='downloading'} onClick={()=>api('checkUpdates').then(s=>onUpdateState?.(s)).catch(e=>notify(e.message,'error'))}>{updateState?.status==='checking'?<LoaderCircle size={13} className="spin"/>:<RefreshCw size={13}/>}{updateState?.status==='downloading'?`正在下载 ${Math.round((updateState.progress||0)*100)}%`:updateState?.status==='checking'?'检查中…':'检查更新'}</button>}
      </div>
    </div>
  </div>;
}
