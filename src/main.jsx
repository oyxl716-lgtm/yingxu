import React,{useState,useEffect,useLayoutEffect,useRef,useCallback,useMemo} from 'react';
import {createRoot} from 'react-dom/client';
import {Clapperboard,Film,FolderOpen,Save,ArrowUpRight,Plus,Play,Pause,ChevronLeft,ChevronRight,
  Volume2,VolumeX,Music2,FileText,SlidersHorizontal,Settings2,Layers3,Check,CheckCircle2,
  X,FolderInput,Monitor,Smartphone,Tv,LoaderCircle,Minus,Keyboard,AlertCircle,
  PanelLeftClose,Expand,RotateCcw,ArrowRight,ChevronDown,FilePlus2,ScanLine,AudioLines,Folder,Clock3,Sparkles,Mic} from 'lucide-react';
import './style.css';
import ToolsPanel from './ToolsPanel';
import Timeline from './Timeline.jsx';
import RecentProjects from './RecentProjects.jsx';
import InspirationAgent from './InspirationAgent.jsx';
import VoiceStudio from './VoiceStudio.jsx';
import {editTimeline} from './timeline.mjs';
import {audioPlan,clipTimelineDuration} from '../shared/audio-plan.mjs';
import {continuousCut,nextPreviewCut,prepareVideo,seekPreparedVideo,preparedVideoReady} from './preview-buffer.mjs';

const native=Boolean(window.yingxu);
const api=async(name,...args)=>{
  if(native){const result=await window.yingxu.call(name,...args);if(!result.ok)throw new Error(result.error);return result.value;}
  if(name==='environment')return {ffmpeg:true,version:'0.6.3',preview:true};
  if(name==='demo')return fetch('/demo.json').then(r=>{if(!r.ok)throw new Error('示例素材暂不可用，请在桌面版导入素材。');return r.json();});
  if(name==='newProject')return {format:'yingxu-project',version:1,id:crypto.randomUUID(),name:'未命名项目',source:null,sources:[],clips:[],settings:{ratio:'16:9',blackBar:true,barHeight:180,audio:'source',scale:100,uniformScale:true,scaleX:100,scaleY:100,posX:0,posY:0}};
  if(name==='toolsStatus')return {asr:true,draft:true,models:['tiny','small','large-v3'],preview:true};
  if(name==='getModelSettings')return {baseUrl:'',model:'',hasKey:false,chatModels:[],chat:{baseUrl:'',model:'',hasKey:false}};
  if(name==='recentProjects')return [];
  if(name==='getTasksState')return {};
  if(name==='getUpdateState')return {status:'idle',currentVersion:'0.6.3',latestVersion:'',progress:0,message:''};
  throw new Error('请在映序桌面程序中使用此功能。');
};
const time=(seconds=0,precise=false)=>{
  const s=Math.max(0,Number(seconds)||0),h=Math.floor(s/3600),m=Math.floor(s/60)%60;
  return `${h?String(h).padStart(2,'0')+':':''}${String(m).padStart(2,'0')}:${String(Math.floor(s)%60).padStart(2,'0')}${precise?'.'+String(Math.round(s%1*100)%100).padStart(2,'0'):''}`;
};
const bytes=b=>b>1e9?`${(b/1e9).toFixed(2)} GB`:`${Math.round(b/1e6)} MB`;
const getSources=p=>Array.isArray(p?.sources)&&p.sources.length?p.sources:(p?.source?[p.source]:[]);
const clipSource=(p,c)=>{const list=getSources(p);return (c?.sourcePath&&list.find(s=>s.path===c.sourcePath))||list[0]||null;};
const canvasSize=ratio=>ratio==='9:16'?[1080,1920]:ratio==='4:3'?[1440,1080]:[1920,1080];
const videoTransformStyle=settings=>{
  const [cw,ch]=canvasSize(settings?.ratio);
  const uniform=settings?.uniformScale!==false;
  const sx=(uniform?(settings?.scale??100):(settings?.scaleX??100))/100;
  const sy=(uniform?(settings?.scale??100):(settings?.scaleY??100))/100;
  const px=Number(settings?.posX)||0,py=Number(settings?.posY)||0;
  if(sx===1&&sy===1&&px===0&&py===0)return undefined;
  return {transform:`translate(${(px/cw)*100}%, ${(-py/ch)*100}%) scale(${sx}, ${sy})`,transformOrigin:'center center'};
};
function NumericInput({value,min,max,step=1,disabled,onCommit,...rest}){
  const [draft,setDraft]=useState(String(value));
  const focused=useRef(false);
  useEffect(()=>{if(!focused.current)setDraft(String(value));},[value]);
  const commit=raw=>{
    const parsed=Math.round(Number(raw));
    if(raw===''||raw==='-'||!Number.isFinite(parsed)){setDraft(String(value));return;}
    const clamped=Math.max(min,Math.min(max,parsed));
    setDraft(String(clamped));onCommit(clamped);
  };
  return <input {...rest} type="number" min={min} max={max} step={step} disabled={disabled} value={draft}
    onFocus={()=>{focused.current=true;}}
    onChange={e=>{const raw=e.target.value;setDraft(raw);const parsed=Math.round(Number(raw));if(raw!==''&&raw!=='-'&&Number.isFinite(parsed))onCommit(Math.max(min,Math.min(max,parsed)));}}
    onBlur={e=>{focused.current=false;commit(e.target.value);}}
    onKeyDown={e=>{if(e.key==='Enter'){commit(e.currentTarget.value);e.currentTarget.blur();}}}/>;
}
const IconButton=({icon:Icon,label,onClick,active,disabled,children,...props})=><button className={`icon-button ${active?'active':''}`} title={label} aria-label={label} onClick={onClick} disabled={disabled} {...props}><Icon size={17}/>{children}</button>;

function App(){
  const [project,setProject]=useState(null),[env,setEnv]=useState({}),[busy,setBusy]=useState('正在准备工作区'),[toast,setToast]=useState(null);
  const [selected,setSelected]=useState(null),[mode,setMode]=useState('timeline'),[playing,setPlaying]=useState(false),[muted,setMuted]=useState(false);
  const [sourceTime,setSourceTime]=useState(0),[voiceTime,setVoiceTime]=useState(0);
  const [dirty,setDirty]=useState(false),[savedPath,setSavedPath]=useState(null),[savedAt,setSavedAt]=useState(null);
  const [modal,setModal]=useState(null),[assetFilter,setAssetFilter]=useState('all'),[zoom,setZoom]=useState(1),[exportState,setExportState]=useState(null);
  const [toolJob,setToolJob]=useState(null),[projectTasks,setProjectTasks]=useState({}),[toolTab,setToolTab]=useState('recognition');
  const [workspace,setWorkspace]=useState('editor');
  const [resetSeq,setResetSeq]=useState(0);
  const agentDraftRef=useRef('');
  const [updateState,setUpdateState]=useState({status:'idle',currentVersion:'0.6.3',latestVersion:'',progress:0,message:''});
  const [rename,setRename]=useState(false),[isVoicePlaying,setIsVoicePlaying]=useState(false);
  const [exportMenu,setExportMenu]=useState(false),[draftNameInput,setDraftNameInput]=useState('');
  const history=useRef({undo:[],redo:[]}),[historyTick,setHistoryTick]=useState(0),[replaceClipId,setReplaceClipId]=useState(null);
  const [previewSourcePath,setPreviewSourcePath]=useState('');
  const player=useRef(null),voicePlayer=useRef(null),stage=useRef(null),projectRef=useRef(project),selectedRef=useRef(selected),modeRef=useRef(mode),savedPathRef=useRef(savedPath),toastTimer=useRef(null),audition=useRef(false),pendingVideoRef=useRef(null);
  const videoSlots=useRef([null,null]),activeSlot=useRef(0),preparedCut=useRef(null),pendingCut=useRef(null),mutedRef=useRef(muted);
  const attachVideo0=useCallback(el=>{videoSlots.current[0]=el;if(activeSlot.current===0)player.current=el;if(el)el.dataset.active=String(activeSlot.current===0);},[]);
  const attachVideo1=useCallback(el=>{videoSlots.current[1]=el;if(activeSlot.current===1)player.current=el;if(el)el.dataset.active=String(activeSlot.current===1);},[]);
  const clips=project?.clips||[],clip=clips.find(c=>c.id===selected),clipIndex=clips.findIndex(c=>c.id===selected);
  const sources=getSources(project);
  const exportedVideo=project?.lastExport?.available?project.lastExport:null;
  const activeVideoSource=mode==='export'&&exportedVideo?exportedVideo:(mode==='timeline'?clipSource(project,clip):(sources.find(s=>s.path===previewSourcePath)||project?.source||null));
  const total=clips.reduce((sum,c)=>sum+clipTimelineDuration(c),0),offset=clips.slice(0,Math.max(0,clipIndex)).reduce((sum,c)=>sum+clipTimelineDuration(c),0);
  const voiceMode=['voice','story'].includes(project?.settings.audio);
  const soundPlan=useMemo(()=>project?audioPlan(project):[],[project?.clips,project?.settings.audio]);
  const soundPlanRef=useRef(soundPlan);soundPlanRef.current=soundPlan;
  const clipSpeed=clip?((clip.end-clip.start)/(clipTimelineDuration(clip)||1)):1;
  const timelineTime=mode==='timeline'&&playing&&voiceMode?Math.min(total,voiceTime):(clip?Math.min(total,Math.max(offset,offset+(sourceTime-clip.start)/(clipSpeed||1))):0);
  projectRef.current=project;selectedRef.current=selected;modeRef.current=mode;savedPathRef.current=savedPath;mutedRef.current=muted;
  const notice=useCallback((text,type='info')=>{clearTimeout(toastTimer.current);setToast({text,type});toastTimer.current=setTimeout(()=>setToast(null),type==='error'?9000:4500);},[]);
  const clipMuted=(p,c)=>mutedRef.current||(modeRef.current==='timeline'&&p?.settings.audio!=='source'&&!(p?.settings.audio==='story'&&c?.audioRole==='original'));
  // The active element owns its source imperatively. Swapping to a prepared
  // decoder must not cause React to assign src again and discard the buffer.
  useLayoutEffect(()=>{
    const video=player.current,url=activeVideoSource?.url;if(workspace!=='editor'||!video||!url)return;
    if(video.getAttribute('src')!==url){video.setAttribute('poster',activeVideoSource?.posterUrl||'');video.preload='auto';video.setAttribute('src',url);}
    video.muted=clipMuted(project,clip);
  },[workspace,activeVideoSource?.url,mode,selected,muted,project?.settings.audio]);
  useEffect(()=>{
    if(workspace!=='editor'||mode!=='timeline'){preparedCut.current=null;pendingCut.current=null;return;}
    const target=nextPreviewCut(project,selected),slot=1-activeSlot.current,video=videoSlots.current[slot];
    if(!target||!video){preparedCut.current=null;return;}
    const old=preparedCut.current;
    if(old?.slot===slot&&old.url===target.url&&old.time===target.time)return;
    preparedCut.current={...target,slot};prepareVideo(video,preparedCut.current);
  },[workspace,mode,selected,project?.clips]);
  const swapPrepared=(p,next,time)=>{
    const target=preparedCut.current,slot=1-activeSlot.current,video=videoSlots.current[slot],old=player.current,url=clipSource(p,next)?.url;
    if(!preparedVideoReady(video,target,url,time)||target.slot!==slot)return false;
    preparedCut.current=null;pendingVideoRef.current=null;pendingCut.current=null;
    // Change ownership before pause events from the old element are delivered.
    activeSlot.current=slot;player.current=video;video.dataset.active='true';video.muted=clipMuted(p,next);
    if(old){old.dataset.active='false';old.muted=true;old.pause();}
    video.play().catch(()=>notice('此视频格式无法直接播放，可尝试 MP4（H.264）文件。','error'));
    return true;
  };
  const change=fn=>{const old=projectRef.current,next=typeof fn==='function'?fn(old):fn;if(next===old)return;history.current.undo.push(old);if(history.current.undo.length>40)history.current.undo.shift();history.current.redo=[];projectRef.current=next;setProject(next);setHistoryTick(n=>n+1);setDirty(true);};
  const accept=(p,path=null)=>{pendingCut.current=null;pendingVideoRef.current=null;preparedCut.current=null;setRename(false);history.current={undo:[],redo:[]};setHistoryTick(n=>n+1);player.current?.pause();voicePlayer.current?.pause();setPlaying(false);setIsVoicePlaying(false);projectRef.current=p;setProject(p);setSelected(p.clips[0]?.id||null);setMode('timeline');setDirty(false);setSavedPath(path);setSavedAt(null);setSourceTime(p.clips[0]?.start||0);};
  const action=async(label,fn)=>{setBusy(label);try{return await fn();}catch(e){notice(e.message,'error');}finally{setBusy('');}};
  useEffect(()=>{
    let cancelled=false;
    (async()=>{try{const environment=await api('environment');if(cancelled)return;setEnv(environment);if(native){const restored=await api('bootstrap');if(!cancelled)accept(restored.project,restored.path);}else{try{const demo=await api('demo');if(!cancelled)accept(demo);}catch{if(!cancelled)accept(await api('newProject'));}}}catch(e){notice(e.message,'error');}finally{if(!cancelled)setBusy('');}})();
    return()=>{cancelled=true;clearTimeout(toastTimer.current);};
  },[]);
  useEffect(()=>{if(native)return window.yingxu.onProgress(data=>setExportState(s=>({...s,...data})));},[]);
  useEffect(()=>{if(native)api('setDirty',dirty).catch(()=>{});},[dirty]);
  useEffect(()=>{if(native)return window.yingxu.onToolProgress(data=>{
    const key=data.projectId||'__global__';
    setProjectTasks(prev=>({...prev,[key]:{...prev[key],...data,key,projectId:data.projectId||'',running:true,error:false}}));
    if(!data.projectId||data.projectId===projectRef.current?.id)setToolJob(s=>({...s,...data,running:true}));
  });},[]);
  useEffect(()=>{
    if(!native)return;
    api('getTasksState').then(map=>{if(map&&typeof map==='object')setProjectTasks(map);}).catch(()=>{});
    return window.yingxu.onTasksState(map=>{if(map&&typeof map==='object')setProjectTasks(map);});
  },[]);
  useEffect(()=>{api('getUpdateState').then(setUpdateState).catch(()=>{});if(native)return window.yingxu.onUpdateState(setUpdateState);},[]);
  useEffect(()=>{if(native)return window.yingxu.onProjectPatch(patched=>{
    if(!patched?.id||patched.id!==projectRef.current?.id)return;
    projectRef.current=patched;setProject(patched);setDirty(true);
  });},[]);
  const runTool=async(label,fn,explicitPid)=>{
    const pid=explicitPid!==undefined?explicitPid:(projectRef.current?.id||'__global__');
    const pname=pid!=='__global__'?(projectRef.current?.name||''):'';
    setProjectTasks(prev=>({...prev,[pid]:{...prev[pid],key:pid,projectId:pid==='__global__'?'':pid,name:pname,label,progress:0,running:true,error:false}}));
    if(pid==='__global__'||pid===projectRef.current?.id)setToolJob({projectId:pid==='__global__'?'':pid,label,progress:0,running:true});
    try{
      const result=await fn();
      const doneState={projectId:pid==='__global__'?'':pid,name:pname,label:result===null?'已取消操作':'任务完成',progress:result===null?0:1,running:false,error:false,completedAt:Date.now()};
      setProjectTasks(prev=>({...prev,[pid]:{...prev[pid],...doneState}}));
      if(pid==='__global__'||pid===projectRef.current?.id)setToolJob(doneState);
      return result;
    }catch(error){
      const errState={projectId:pid==='__global__'?'':pid,name:pname,label:error.message,progress:0,running:false,error:true,completedAt:Date.now()};
      setProjectTasks(prev=>({...prev,[pid]:{...prev[pid],...errState}}));
      if(pid==='__global__'||pid===projectRef.current?.id)setToolJob(errState);
      notice(pid!=='__global__'&&pid!==projectRef.current?.id&&pname?`「${pname}」${error.message}`:error.message,'error');
      throw error;
    }
  };
  const applyProjectUpdate=(next,mode='change')=>{
    if(!next)return;
    if(next.id===projectRef.current?.id){
      if(mode==='install')installTimeline(next);
      else change(next);
    }else{
      notice(`项目「${next.name||'未命名项目'}」后台任务已完成，可在「最近项目」中切换查看`);
    }
  };
  const dismissJob=()=>{
    setToolJob(null);
    const pid=projectRef.current?.id;
    if(pid)setProjectTasks(prev=>{if(!prev[pid]||prev[pid].running)return prev;const next={...prev};delete next[pid];return next;});
  };
  const archiveCurrentIfNeeded=async()=>{
    const cur=projectRef.current;
    if(!native||!cur)return false;
    const hasContent=Boolean(cur.source||cur.voice||cur.script||cur.clips?.length||cur.agentMessages?.length||agentDraftRef.current?.trim()||projectTasks[cur.id]?.running);
    if(!hasContent)return false;
    const res=await api('archiveToRecent',cur,savedPath,agentDraftRef.current);
    return Boolean(res?.archived);
  };
  const checkDiscard=()=>{if(exportState?.running){notice('请先等待视频导出完成，或取消导出。');return false;}return true;};
  const loadDemo=()=>{if(checkDiscard())action('正在读取示例素材',async()=>{await archiveCurrentIfNeeded();agentDraftRef.current='';accept(await api('demo'));});};
  const newProject=()=>{
    if(exportState?.running){notice('请先等待视频导出完成，或取消导出。');return;}
    action('正在保存并新建项目',async()=>{
      const cur=projectRef.current;
      const wasRunning=Boolean(cur?.id&&projectTasks[cur.id]?.running);
      const archived=await archiveCurrentIfNeeded();
      agentDraftRef.current='';
      accept(await api('newProject'));
      setToolJob(null);
      setResetSeq(n=>n+1);
      notice(wasRunning?'原项目已保存并在后台继续运行，已新建空白项目':(archived?'原项目已自动保存到最近项目，已新建空白项目':'已新建空白项目'));
    });
  };
  const importFolder=()=>{if(checkDiscard())action('正在读取素材和文案',async()=>{const p=await api('importFolder');if(p){accept(p);setDirty(true);notice('素材已导入，可以开始标记片段');}});};
  const importSources=explicitPaths=>{
    if(currentTask?.running||exportState?.running){notice('当前项目有任务正在运行，请等待完成或取消后再调整原片；也可以点右上角「新建项目」并行处理其他片子。');return;}
    return action('正在导入原片视频',async()=>{
      const p=await api('addSources',projectRef.current,explicitPaths);
      if(p){const keep=selectedRef.current;accept(p,savedPath);if(p.clips.some(c=>c.id===keep))setSelected(keep);setDirty(true);notice(`已加载 ${getSources(p).length} 个原片视频`);}
    });
  };
  const importSourceFolder=()=>{
    if(currentTask?.running||exportState?.running){notice('当前项目有任务正在运行，请等待完成或取消后再调整原片；也可以点右上角「新建项目」并行处理其他片子。');return;}
    return action('正在扫描并导入原片文件夹',async()=>{
      const p=await api('addSourceFolder',projectRef.current);
      if(p){const keep=selectedRef.current;accept(p,savedPath);if(p.clips.some(c=>c.id===keep))setSelected(keep);setDirty(true);notice(`已按集数加载 ${getSources(p).length} 个原片视频`);}
    });
  };
  const removeSourceFile=targetPath=>{
    if(currentTask?.running||exportState?.running){notice('当前项目有任务正在运行，请等待完成或取消后再移除原片。');return;}
    return action('正在移除原片',async()=>{
      const p=await api('removeSource',projectRef.current,targetPath);
      if(p){accept(p,savedPath);if(previewSourcePath===targetPath)setPreviewSourcePath('');setDirty(true);notice('已移除该原片视频');}
    });
  };
  const reorderSourceFile=(fromIdx,toIdx)=>{
    if(currentTask?.running||exportState?.running)return;
    return action('正在调整原片顺序',async()=>{
      const p=await api('reorderSource',projectRef.current,fromIdx,toIdx);
      if(p){accept(p,savedPath);setDirty(true);}
    });
  };
  const importFile=(kind,path)=>{
    if(kind==='source')return importSources(path);
    if(currentTask?.running||exportState?.running){notice('当前项目有任务正在运行，请等待完成或取消后再替换素材；也可以点右上角「新建项目」并行处理其他片子。');return;}
    return action('正在导入素材',async()=>{const p=await api('importFile',kind,projectRef.current,path);if(p){const keep=selectedRef.current;accept(p,savedPath);if(kind!=='source')setSelected(keep);setDirty(true);notice('素材已导入');}});
  };
  const openProject=()=>{if(exportState?.running){notice('请先等待视频导出完成，或取消导出。');return;}action('正在打开项目',async()=>{await archiveCurrentIfNeeded();const result=await api('open');if(result){agentDraftRef.current='';accept(result.project,result.path);setToolJob(result.task||null);setModal(null);notice('项目已打开');}});};
  const openRecentProject=file=>{if(exportState?.running){notice('请先等待视频导出完成，或取消导出。');return;}action('正在切换项目',async()=>{await archiveCurrentIfNeeded();const result=await api('openRecentProject',file);agentDraftRef.current='';accept(result.project,result.path);setToolJob(result.task||null);setModal(null);if(result.project?.lastExport?.available){setMode('export');setSourceTime(0);notice(`项目已打开，已自动加载成片「${result.project.lastExport.name}」`);}else{notice(result.task?.running?`已切换到「${result.project.name}」（后台任务进行中）`:'项目已打开');}});};
  const showRecentProjects=()=>{setExportMenu(false);player.current?.pause();voicePlayer.current?.pause();setModal('recent');};
  const saveProject=(closeAfter=false)=>action('正在保存项目',async()=>{const result=await api('save',projectRef.current,savedPath);if(result){setSavedPath(result.path);setSavedAt(result.savedAt);setDirty(false);notice('项目已保存');if(closeAfter===true)await api('finishClose');}});
  const exportProject=async()=>{
    setExportMenu(false);
    player.current?.pause();voicePlayer.current?.pause();setPlaying(false);setIsVoicePlaying(false);
    setExportState({progress:0,label:'正在自动导出到软件 exports 目录',running:true});
    try{
      const result=await api('export',projectRef.current,savedPathRef.current);
      if(result){
        if(result.project){
          projectRef.current=result.project;setProject(result.project);setDirty(false);
          if(result.projectPath)setSavedPath(result.projectPath);
        }
        setExportState({progress:1,label:'视频已自动保存到软件目录',running:false,result});
        notice(`视频已自动保存到软件 exports 目录：${result.project?.lastExport?.name||''}`);
      }else setExportState(null);
    }catch(error){setExportState(null);notice(error.message,'error');}
  };
  const exportToJianying=()=>{
    setExportMenu(false);player.current?.pause();voicePlayer.current?.pause();setPlaying(false);
    setDraftNameInput(projectRef.current?.name||'');
    setModal('exportDraft');
  };
  const confirmExportToJianying=async e=>{
    e?.preventDefault?.();
    const chosenName=draftNameInput.trim();
    if(!chosenName){notice('请输入剪映草稿名称','error');return;}
    setModal(null);
    try{
      const result=await runTool('导出到剪映',()=>api('exportDraft',projectRef.current,chosenName));
      if(result){setExportState({progress:1,label:result.registered?`已导出「${result.name}」到剪映`:'草稿已保存，尚未加入剪映列表',running:false,result:{...result,isDraft:true}});if(result.registered)notice(`导出成功（${result.name}），打开剪映即可在草稿列表找到。`);}
    }catch{}
  };
  const registerExportDraft=async()=>{
    if(!exportState?.result?.path)return;
    try{
      const result=await runTool('正在加入剪映草稿列表',()=>api('registerDraft',exportState.result.path));
      if(result?.registered){setExportState(state=>({...state,label:'已加入剪映草稿列表',result:{...state.result,registered:true,registerMessage:''}}));notice('草稿已加入剪映列表，请重新打开或刷新剪映草稿页。');}
    }catch(error){setExportState(state=>state?({...state,result:{...state.result,registerMessage:error.message}}):state);}
  };
  const goClip=(id,autoplay=false)=>{
    const p=projectRef.current,c=p?.clips.find(c=>c.id===id);if(!c)return;
    const list=getSources(p);
    const prevClip=p?.clips.find(item=>item.id===selectedRef.current);
    const prevSrc=modeRef.current==='timeline'?clipSource(p,prevClip):(list.find(s=>s.path===previewSourcePath)||p?.source);
    const nextSrc=clipSource(p,c);
    const switchingVideo=Boolean(nextSrc?.url&&prevSrc?.url&&nextSrc.url!==prevSrc.url);
    selectedRef.current=c.id;setSelected(c.id);if(!autoplay)pendingCut.current=null;
    if(player.current){
      if(autoplay&&swapPrepared(p,c,c.start)){
        // Already decoded by the standby element.
      }else if(switchingVideo){
        pendingVideoRef.current={time:c.start,play:autoplay};
      }else{
        player.current.currentTime=c.start;
        if(autoplay)player.current.play().catch(e=>notice('此格式暂无法预览，可尝试 MP4 文件。','error'));
        else{player.current.pause();voicePlayer.current?.pause();}
      }
    }
    setSourceTime(c.start);
  };
  const togglePlay=()=>{
    if(!player.current||!project?.source)return;
    if(playing){pendingCut.current=null;if(pendingVideoRef.current)pendingVideoRef.current.play=false;player.current.pause();voicePlayer.current?.pause();setPlaying(false);return;}
    if(mode==='timeline'&&!clip){notice('请先添加画面片段');return;}
    if(mode==='timeline'&&clip&&(player.current.currentTime<clip.start-.04||player.current.currentTime>=clip.end-.03))player.current.currentTime=clip.start;
    audition.current=false;
    player.current.play().catch(()=>notice('此视频格式无法直接播放，可尝试 MP4（H.264）文件。','error'));
    if(mode==='timeline'&&voiceMode&&voicePlayer.current){const part=soundPlan[clipIndex],local=Math.max(0,(player.current.currentTime-clip.start)/(part.speed||1));voicePlayer.current.currentTime=part.voiceStart+local;setVoiceTime(part.start+local);if(part.kind==='voice')voicePlayer.current.play().catch(()=>{});else voicePlayer.current.pause();}
  };
  const updateTime=(paint=true)=>{
    const video=player.current;if(!video)return;
    if(modeRef.current==='timeline'&&['voice','story'].includes(projectRef.current?.settings.audio)&&!video.paused&&!audition.current)return;
    if(paint)setSourceTime(video.currentTime);
    if(modeRef.current!=='timeline'||video.paused)return;
    const list=projectRef.current?.clips||[],i=list.findIndex(c=>c.id===selectedRef.current),c=list[i];
    if(c&&video.currentTime>=c.end-.015){
      if(list[i+1]){
        const next=list[i+1],p=projectRef.current;
        const src=clipSource(p,c),nextSrc=clipSource(p,next);
        if(src?.path===nextSrc?.path&&Math.abs(c.end-next.start)<.034){selectedRef.current=next.id;setSelected(next.id);}
        else goClip(next.id,true);
      }
      else{video.pause();voicePlayer.current?.pause();video.currentTime=c.end;setSourceTime(c.end);}
    }
  };
  useEffect(()=>{
    if(!playing||mode!=='timeline'||['voice','story'].includes(project?.settings.audio))return;
    let request,lastPaint=0;
    const tick=now=>{const paint=now-lastPaint>45;if(paint)lastPaint=now;updateTime(paint);request=requestAnimationFrame(tick);};
    request=requestAnimationFrame(tick);return()=>cancelAnimationFrame(request);
  },[playing,mode,project?.settings.audio,workspace]);
  useEffect(()=>{
    if(!playing||mode!=='timeline'||!['voice','story'].includes(project?.settings.audio))return;
    let request,lastPaint=0;
    const tick=now=>{
      const video=player.current,audio=voicePlayer.current,p=projectRef.current;
      if(!video||!audio||audition.current)return;
      const plan=soundPlanRef.current,i=plan.findIndex(c=>c.clipId===selectedRef.current),part=plan[i];
      if(!part)return;
      if(pendingCut.current){
        // A buffer miss must not allow the narration to advance while decoding.
        if(pendingVideoRef.current||video.seeking||video.readyState<2){if(now-pendingCut.current.startedAt>8000){pendingCut.current=null;if(pendingVideoRef.current)pendingVideoRef.current.play=false;audio.pause();video.pause();setPlaying(false);notice('下一镜头缓冲超时，请点击播放重试。','error');return;}request=requestAnimationFrame(tick);return;}
        pendingCut.current=null;if(video.paused)video.play().catch(()=>{});
        if(part.kind==='voice'&&audio.paused)audio.play().catch(()=>{});
      }
      const voiceClock=part.kind==='voice'&&!audio.ended;
      const local=Math.max(0,voiceClock?audio.currentTime-part.voiceStart:(video.currentTime-part.sourceStart)/(part.speed||1));
      if(local>=part.duration-.008||video.ended){
        const next=plan[i+1];
        if(!next){audio.pause();video.pause();setPlaying(false);setVoiceTime(part.start+part.duration);setSourceTime(part.sourceStart+part.duration);return;}
        const nextClipObj=p?.clips.find(c=>c.id===next.clipId),prevClipObj=p?.clips.find(c=>c.id===selectedRef.current);
        const nextUrl=clipSource(p,nextClipObj)?.url,prevUrl=clipSource(p,prevClipObj)?.url;
        const continuous=continuousCut(p,prevClipObj,nextClipObj);
        selectedRef.current=next.clipId;setSelected(next.clipId);
        const swapped=!continuous&&swapPrepared(p,nextClipObj,next.sourceStart);
        if(swapped){
          player.current.playbackRate=next.speed||1;
        }else if(nextUrl&&prevUrl&&nextUrl!==prevUrl){
          video.playbackRate=1;
          pendingVideoRef.current={time:next.sourceStart,play:true};
          pendingCut.current={clipId:next.clipId,startedAt:now};audio.pause();
        }else{
          video.playbackRate=next.speed||1;
          if(Math.abs(video.currentTime-next.sourceStart)>(continuous?.8:.08)){if(!continuous){pendingCut.current={clipId:next.clipId,startedAt:now};audio.pause();}video.currentTime=next.sourceStart;}
          if(video.paused)video.play().catch(()=>{});
        }
        if(next.kind==='voice'){if(part.kind!=='voice'||pendingCut.current||Math.abs(audio.currentTime-next.voiceStart)>.12)audio.currentTime=next.voiceStart;if(audio.paused&&!pendingCut.current)audio.play().catch(()=>{});}else audio.pause();
        setVoiceTime(next.start);setSourceTime(next.sourceStart);
      }else{
        const expected=part.sourceStart+local*(part.speed||1);
        if(voiceClock&&!pendingVideoRef.current&&video.readyState>=1&&!video.seeking){
          const drift=expected-video.currentTime;
          const baseRate=part.speed||1;
          // Never accelerate/decelerate an original-speed preview to follow
          // narration. Only resync on a significant drift; continuous source
          // clip boundaries do not trigger a new seek.
          if(Math.abs(baseRate-1)<.001){if(video.playbackRate!==1)video.playbackRate=1;if(Math.abs(drift)>.85)video.currentTime=expected;}
          else if(Math.abs(drift)>.75||drift<-.20){video.playbackRate=baseRate;video.currentTime=expected;}
          else if(Math.abs(video.playbackRate-baseRate)>.02){video.playbackRate=baseRate;}
        }else if(video.playbackRate!==1){video.playbackRate=1;}
        if(now-lastPaint>45){setVoiceTime(part.start+local);setSourceTime(expected);lastPaint=now;}
      }
      request=requestAnimationFrame(tick);
    };
    request=requestAnimationFrame(tick);return()=>{cancelAnimationFrame(request);if(player.current)player.current.playbackRate=1;};
  },[playing,mode,project?.settings.audio]);
  const seek=seconds=>{
    if(!player.current)return;
    pendingCut.current=null;
    if(mode==='source'||mode==='export'){player.current.currentTime=seconds;setSourceTime(seconds);return;}
    let remaining=seconds;
    for(let i=0;i<clips.length;i++){
      const c=clips[i],duration=clipTimelineDuration(c),speed=(c.end-c.start)/(duration||1);
      if(remaining<duration||i===clips.length-1){
        const curClip=clips.find(item=>item.id===selectedRef.current);
        const switching=clipSource(projectRef.current,c)?.url!==clipSource(projectRef.current,curClip)?.url;
        const seekTarget=c.start+Math.min(remaining,duration)*speed;
        selectedRef.current=c.id;setSelected(c.id);
        if(switching){pendingVideoRef.current={time:seekTarget,play:playing};}
        else{player.current.currentTime=seekTarget;}
        setSourceTime(seekTarget);
        break;
      }
      remaining-=duration;
    }
    const part=soundPlan.find(p=>seconds<p.start+p.duration)||soundPlan.at(-1);
    if(voicePlayer.current&&part){voicePlayer.current.currentTime=part.voiceStart+Math.max(0,seconds-part.start);if(part.kind!=='voice')voicePlayer.current.pause();else if(playing)voicePlayer.current.play().catch(()=>{});}setVoiceTime(seconds);
  };
  const setting=(key,value)=>{if(key==='audio'){player.current?.pause();voicePlayer.current?.pause();setPlaying(false);}change(p=>({...p,settings:{...p.settings,[key]:value}}));};
  const updateSettings=patch=>change(p=>({...p,settings:{...p.settings,...patch}}));
  const restoreHistory=direction=>{
    if(busy||toolJob?.running||exportState?.running)return;
    const from=history.current[direction],to=history.current[direction==='undo'?'redo':'undo'];if(!from.length)return;
    const p=from.pop();to.push(projectRef.current);projectRef.current=p;setProject(p);setDirty(true);setHistoryTick(n=>n+1);
    const c=p.clips.find(c=>c.id===selected)||p.clips[0];setSelected(c?.id||null);setMode('timeline');player.current?.pause();voicePlayer.current?.pause();if(c&&player.current)player.current.currentTime=c.start;setSourceTime(c?.start||0);
  };
  const editClip=command=>{
    if(busy||toolJob?.running||exportState?.running)return;
    try{
      const old=projectRef.current,oldIndex=old.clips.findIndex(c=>c.id===command.id);
      const next=editTimeline(old,{...command,at:command.type==='split'?(player.current?.currentTime??sourceTime):command.at});
      if(next===old)return;change(next);if(command.type==='confirm'){notice('已确认此镜头，无需重新匹配。');return;}player.current?.pause();voicePlayer.current?.pause();setMode('timeline');
      const focus=next.clips.find(c=>c.id===command.id)||next.clips[Math.min(oldIndex,next.clips.length-1)];
      setSelected(focus?.id||null);setSourceTime(focus?.start||0);if(player.current&&focus)player.current.currentTime=focus.start;
      if(native&&focus&&((command.type==='trim'&&command.edge==='start')||command.type==='replace')){
        api('candidatePosters',next,{candidates:[focus]}).then(images=>{
          const current=projectRef.current;if(!images[0]||!current.clips.some(c=>c.id===focus.id&&c.start===focus.start))return;
          const refreshed={...current,clips:current.clips.map(c=>c.id===focus.id?{...c,posterUrl:images[0]}:c)};
          projectRef.current=refreshed;setProject(refreshed);
        }).catch(()=>{});
      }
    }catch(error){notice(error.message,'error');}
  };
  const installTimeline=p=>{
    change(p);player.current?.pause();voicePlayer.current?.pause();setPlaying(false);setMode('timeline');setSelected(p.clips[0]?.id||null);setSourceTime(p.clips[0]?.start||0);if(player.current)player.current.currentTime=p.clips[0]?.start||0;setModal(null);
  };
  const restoreOriginal=()=>runTool('正在按文案补回原画对白',async()=>{
    player.current?.pause();voicePlayer.current?.pause();
    const result=await api('restoreDialogue',projectRef.current);
    if(result.inserted)installTimeline(result.project);else change(result.project);
    notice(result.inserted?`已补回 ${result.inserted} 段人物对白${result.skipped?`；${result.skipped} 段未找到可靠对应，未插入。`:'，解说会自动让开。'}`:result.reason);
    return result;
  }).catch(()=>{});
  const repairFlash=async id=>{
    player.current?.pause();voicePlayer.current?.pause();setPlaying(false);
    try{const result=await runTool('本地检测闪帧',()=>api('repairFlash',projectRef.current,id));
      if(result.changes?.length){change(result.project);goClip(id);notice(`已消除首尾短残帧，镜头时长保持不变（本地处理）`);}
      else notice(result.blocked?'发现短残帧，但安全微调会与其他片段冲突，请手动更换镜头。':result.unchecked?'此次未完成切镜检查，请稍后重试。':!result.eligible?'此次选中镜头需要保留原声或属于拼接片段，未移动。':'未发现可安全修复的首尾短残帧。');
    }catch{}
  };
  const openMatching=(replace=false)=>{setReplaceClipId(replace?selected:null);setToolTab('matching');setModal('tools');player.current?.pause();voicePlayer.current?.pause();};
  useEffect(()=>{
    const handler=e=>{
      if(e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement||e.target instanceof HTMLSelectElement)return;
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();saveProject();}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();restoreHistory(e.shiftKey?'redo':'undo');}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='y'){e.preventDefault();restoreHistory('redo');}
      else if(modal){if(e.key==='Escape')setModal(null);return;}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='b'){e.preventDefault();editClip({type:'split',id:selected});}
      else if(e.key==='Delete'){e.preventDefault();editClip({type:'remove',id:selected});}
      else if(e.code==='Space'){e.preventDefault();togglePlay();}
    };window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler);
  });
  useEffect(()=>{if(!native)return;return window.yingxu.onCommand(command=>({new:newProject,open:openProject,recent:showRecentProjects,save:saveProject,saveAndClose:()=>saveProject(true),autoSaveAndClose:()=>api('autoSaveAndClose',projectRef.current,savedPathRef.current,agentDraftRef.current).catch(()=>api('finishClose'))}[command]?.()));});
  useEffect(()=>{
    if(!native||!dirty||busy||exportState?.running||Boolean(activeJob?.running))return;
    const snap=projectRef.current;
    if(!snap)return;
    const hasContent=Boolean(snap.source||snap.voice||snap.script||snap.clips?.length||snap.agentMessages?.length);
    if(!hasContent)return;
    const timer=setTimeout(async()=>{
      if(projectRef.current!==snap||exportState?.running)return;
      try{
        const res=await api('archiveToRecent',snap,savedPathRef.current,agentDraftRef.current);
        if(res?.archived&&res.path){
          setSavedPath(res.path);setSavedAt(new Date().toISOString());
          if(projectRef.current===snap)setDirty(false);
        }
      }catch{}
    },1500);
    return()=>clearTimeout(timer);
  },[dirty,project,busy,exportState?.running]);
  const drop=async e=>{
    e.preventDefault();if(!native){notice('请在桌面版中拖入本地文件');return;}
    const files=[...e.dataTransfer.files];if(!files.length)return;
    const videoPaths=[];let otherFile=null;
    for(const f of files){
      const fp=window.yingxu.filePath(f),ext=f.name.split('.').pop().toLowerCase();
      if(['docx','txt','md'].includes(ext))otherFile={kind:'script',path:fp};
      else if(['wav','mp3','m4a','aac','flac','ogg'].includes(ext))otherFile={kind:'voice',path:fp};
      else videoPaths.push(fp);
    }
    if(videoPaths.length)await importSources(videoPaths);
    if(otherFile)await importFile(otherFile.kind,otherFile.path);
  };
  const toggleVoice=()=>{if(!voicePlayer.current)return;if(isVoicePlaying)voicePlayer.current.pause();else{audition.current=true;player.current?.pause();voicePlayer.current.currentTime=0;voicePlayer.current.play().catch(()=>notice('配音播放失败','error'));}};
  const currentTask=(project?.id&&projectTasks[project.id])||null;
  const globalTask=projectTasks['__global__']||null;
  const activeJob=(currentTask&&(currentTask.running||currentTask.error))?currentTask:(globalTask&&(globalTask.running||globalTask.error))?globalTask:(toolJob?.running||toolJob?.error?toolJob:null);
  const runningProjects=Object.values(projectTasks).filter(t=>t.running&&t.projectId);
  const disabled=Boolean(busy)||exportState?.running||Boolean(activeJob?.running);
  const hasSource=Boolean(project?.source);

  return <div className="app-shell" onDragOver={e=>e.preventDefault()} onDrop={drop}>
    <aside className="rail">
      <div className="brand" title="映序"><Clapperboard size={25} strokeWidth={1.8}/></div>
      <div className="rail-links">
        <button className={`rail-link ${workspace==='editor'&&(!modal||modal==='recent')?'selected':''}`} onClick={()=>{setWorkspace('editor');setModal(null);}} title="剪辑工作台"><Layers3 size={20}/><span>剪辑</span></button>
        <button className={`rail-link ${workspace==='agent'&&!modal?'selected':''}`} onClick={()=>{setWorkspace('agent');setModal(null);player.current?.pause();voicePlayer.current?.pause();}} title="灵感 Agent · 看片写文案与一键匹配"><Sparkles size={20}/><span>灵感</span></button>
        <button className={`rail-link ${workspace==='voice'&&!modal?'selected':''}`} onClick={()=>{setWorkspace('voice');setModal(null);player.current?.pause();voicePlayer.current?.pause();}} title="本地配音与声音克隆"><Mic size={20}/><span>配音</span></button>
        <button className={`rail-link ${modal==='assets'?'selected':''}`} onClick={()=>setModal('assets')} title="导入素材"><Folder size={20}/><span>素材</span></button>
        <button className={`rail-link ${modal==='script'?'selected':''}`} onClick={()=>setModal('script')} title="查看文案"><FileText size={20}/><span>文案</span></button>
      </div>
      <div className="rail-bottom"><button className={`rail-link ${modal==='tools'?'selected':''}`} onClick={()=>setModal('tools')} title="工具与设置"><Settings2 size={20}/><span>工具</span></button><span className="rail-version">{env.version||'0.6.3'}</span></div>
    </aside>

    <header className="topbar">
      <div className="project-heading"><span className="product-name">映序<span className="product-divider"/></span>
        <div className="project-title-wrap">{rename?<input className="rename-input" autoFocus value={project?.name||''} onChange={e=>change(p=>({...p,name:e.target.value}))} onBlur={()=>setRename(false)} onKeyDown={e=>{if(e.key==='Enter')setRename(false);}}/>:<button className="project-title" onClick={()=>setRename(true)} title="重命名项目">{project?.name||'影视解说工作台'}<ChevronDown size={13}/></button>}
        <span className="save-status"><span className={`status-dot ${dirty?'unsaved':''}`}/>{busy?'正在准备':dirty?'有未保存的修改':savedAt?'已保存到本机':savedPath?'已打开项目':project?.demo?'试剪项目 · 本次素材':'本地项目'}</span></div>
      </div>
      <div className="top-actions"><IconButton icon={FilePlus2} label="新建项目" onClick={newProject} disabled={Boolean(busy)||exportState?.running}/><IconButton icon={FolderOpen} label="打开项目" onClick={openProject} disabled={Boolean(busy)||exportState?.running}/><span className="toolbar-divider"/>
        <button className="button recent-projects-button" onClick={showRecentProjects} disabled={Boolean(busy)||exportState?.running} title={runningProjects.length?`有 ${runningProjects.length} 个项目正在后台运行`:'查看或切换最近项目'}>
          <Clock3 size={15}/>最近项目{runningProjects.length>0&&<span className="recent-running-badge"><LoaderCircle size={11} className="spin"/>{runningProjects.length}</span>}
        </button>
        <button className="button secondary" onClick={()=>saveProject()} disabled={!project||disabled}><Save size={15}/>保存项目</button>
        <div className="export-menu-wrap"><button className="button primary" aria-haspopup="menu" aria-expanded={exportMenu} onClick={()=>setExportMenu(value=>!value)} disabled={!clips.length||disabled}><ArrowUpRight size={16}/>导出<ChevronDown size={13}/></button>{exportMenu&&<><button className="menu-dismiss" tabIndex={-1} aria-label="收起导出菜单" onClick={()=>setExportMenu(false)}/><div className="export-menu" role="menu"><button role="menuitem" onClick={exportProject}><Film size={17}/><span><strong>导出视频</strong><small>自动保存到软件 exports 目录</small></span></button><button role="menuitem" onClick={exportToJianying}><ArrowUpRight size={17}/><span><strong>导出到剪映</strong><small>生成可继续精剪的草稿</small></span></button></div></>}</div></div>
    </header>

    <InspirationAgent api={api} native={native} project={project}
      active={workspace==='agent'}
      resetSeq={resetSeq}
      modelRefreshKey={modal==='tools'?0:1}
      voiceRefreshKey={modal==='voice'?0:1}
      onDraftChange={text=>{agentDraftRef.current=text;}}
      onImportSource={explicitPaths=>importSources(explicitPaths)}
      onImportSourceFolder={importSourceFolder}
      onRemoveSource={removeSourceFile}
      onReorderSource={reorderSourceFile}
      onProjectChange={p=>applyProjectUpdate(p,'change')}
      onCompleteMatch={p=>applyProjectUpdate(p,'install')}
      runTool={runTool} job={activeJob} onDismissJob={dismissJob} notify={notice}
      onOpenModelConfig={()=>{setToolTab('model');setModal('tools');}}
      onOpenVoiceStudio={()=>{setModal('voice');}}/>

    {workspace==='voice'&&<VoiceStudio api={api} native={native} project={project}
      resetSeq={resetSeq}
      onProjectChange={p=>applyProjectUpdate(p,'change')}
      runTool={runTool} job={activeJob} notify={notice}
      onGoAgent={()=>{setWorkspace('agent');setModal(null);}}
      onGoEditor={()=>{setWorkspace('editor');setModal(null);}}/>}

    {workspace==='editor'&&<>
    <aside className="asset-panel">
      <div className="panel-heading"><h2>素材库 <span>{[project?.source,project?.voice,project?.script,exportedVideo].filter(Boolean).length.toString().padStart(2,'0')}</span></h2><IconButton icon={Plus} label="添加素材" onClick={()=>setModal('assets')} disabled={disabled}/></div>
      <div className="asset-filters">{[['all','全部'],['source','视频'],...(exportedVideo?[['export','成片']]:[]),['voice','音频'],['script','文案']].map(([key,label])=><button key={key} className={assetFilter===key?'active':''} onClick={()=>setAssetFilter(key)}>{label}</button>)}</div>
      <div className="asset-list">
        {exportedVideo&&['all','export'].includes(assetFilter)&&<button className={`asset-item ${mode==='export'?'asset-selected':''}`} onClick={()=>{setMode('export');player.current?.pause();setSourceTime(0);if(player.current)player.current.currentTime=0;}}>
          <div className="asset-thumb video-thumb">{exportedVideo.posterUrl?<img src={exportedVideo.posterUrl} alt="已导出成片"/>:<Film size={16}/>}<Film size={11}/></div><div className="asset-copy"><strong title={exportedVideo.path}>{exportedVideo.name}</strong><span>{time(exportedVideo.duration)} <i/> 自动保存成片</span></div><span className="asset-type">成片</span></button>}
        {['all','source'].includes(assetFilter)&&sources.map((src,idx)=><button key={src.path} className={`asset-item ${mode==='source'&&activeVideoSource?.path===src.path?'asset-selected':''}`} onClick={()=>{setPreviewSourcePath(src.path);setMode('source');player.current?.pause();setSourceTime(0);if(player.current&&activeVideoSource?.path===src.path)player.current.currentTime=0;}}>
          <div className="asset-thumb video-thumb"><img src={src.posterUrl} alt="原片缩略图"/><Film size={11}/></div><div className="asset-copy"><strong title={src.name}>{src.name}</strong><span>{time(src.duration)} <i/> {src.width} × {src.height}</span></div><span className="asset-type">{sources.length>1?`原片${idx+1}`:'原片'}</span></button>)}
        {project?.voice&&['all','voice'].includes(assetFilter)&&<button className={`asset-item ${isVoicePlaying?'asset-selected':''}`} onClick={toggleVoice}><div className="asset-thumb audio-thumb"><AudioLines size={24}/></div><div className="asset-copy"><strong title={project.voice.name}>{project.voice.name}</strong><span>{time(project.voice.duration)} <i/> 点击试听</span></div><span className="asset-type">配音</span></button>}
        {project?.script&&['all','script'].includes(assetFilter)&&<button className="asset-item" onClick={()=>setModal('script')}><div className="asset-thumb script-thumb"><FileText size={22}/></div><div className="asset-copy"><strong title={project.script.name}>{project.script.name}</strong><span>{project.script.text.replace(/\s/g,'').length.toLocaleString()} 字 <i/> 点击查看</span></div><span className="asset-type">文案</span></button>}
        {!hasSource&&<div className="empty-assets"><FolderOpen size={26}/><p>把素材放进来</p><span>支持视频、配音和 Word 文案</span></div>}
      </div>
      <button className="import-folder" onClick={importFolder} disabled={disabled}><FolderInput size={16}/><span>导入素材文件夹</span><span className="key-hint">＋</span></button>
      <div className="script-section"><div className="small-heading"><span><FileText size={14}/>解说文案</span>{project?.script&&<button onClick={()=>setModal('script')} title="展开文案"><Expand size={13}/></button>}</div>
        <div className="script-excerpt">{project?.script?<>{project.script.text.split(/\n\s*\n/).slice(0,4).map((paragraph,i)=><p key={i}>{paragraph}</p>)}</>:<p className="muted">导入文案后，可在这里对照画面。支持 .docx、.txt 和 .md。</p>}</div>
        {project?.script&&<span className="script-fade"/>}
      </div>
      <div className="local-note"><span className="status-dot"/>素材保留在本机<span title="项目文件保存素材路径，请勿移动原片">本地工作区</span></div>
    </aside>

    <main className="preview-panel">
      <div className="preview-header"><h2>画面预览</h2><div className="segmented preview-modes"><button className={mode==='timeline'?'active':''} onClick={()=>{setMode('timeline');player.current?.pause();if(clip)goClip(clip.id);}}>时间线</button><button className={mode==='source'?'active':''} onClick={()=>{setMode('source');player.current?.pause();}}>原片</button>{exportedVideo&&<button className={mode==='export'?'active':''} onClick={()=>{setMode('export');player.current?.pause();setSourceTime(0);if(player.current)player.current.currentTime=0;}}>成片</button>}</div>{mode==='export'&&exportedVideo&&<button className="text-button" onClick={()=>api('reveal',exportedVideo.path)} title={exportedVideo.path}>打开成片位置 <ArrowUpRight size={13}/></button>}<span className="preview-resolution">{project?.settings.ratio||'16:9'}<span>30 FPS</span></span></div>
      <div className="preview-space">
        <div ref={stage} className={`video-stage ${mode!=='export'&&project?.settings.ratio==='9:16'?'portrait':mode!=='export'&&project?.settings.ratio==='4:3'?'ratio-4-3':''}`}>
          {hasSource||exportedVideo?<>{[0,1].map(slot=><video key={slot} ref={slot===0?attachVideo0:attachVideo1} className="preview-buffer" preload="auto" style={mode==='export'?undefined:videoTransformStyle(project?.settings)}
            onLoadedMetadata={e=>{const video=e.currentTarget;if(video!==player.current){if(preparedCut.current?.slot===slot)seekPreparedVideo(video,preparedCut.current);return;}const pending=pendingVideoRef.current;if(pending){pendingVideoRef.current=null;video.currentTime=pending.time;setSourceTime(pending.time);if(pending.play)video.play().catch(()=>notice('此视频格式无法直接播放，可尝试 MP4（H.264）文件。','error'));}else{const t=modeRef.current==='timeline'?(projectRef.current?.clips?.find(c=>c.id===selectedRef.current)?.start||0):0;video.currentTime=t;setSourceTime(t);}}}
            onTimeUpdate={e=>{if(e.currentTarget===player.current)updateTime();}}
            onPlay={e=>{if(e.currentTarget===player.current)setPlaying(true);}}
            onPause={e=>{if(e.currentTarget!==player.current||pendingVideoRef.current?.play||pendingCut.current)return;if(player.current?.ended&&modeRef.current==='timeline'&&['voice','story'].includes(projectRef.current?.settings.audio))return;setPlaying(false);if(!audition.current)voicePlayer.current?.pause();}}
            onEnded={e=>{if(e.currentTarget!==player.current)return;if(modeRef.current==='timeline'){if(['voice','story'].includes(projectRef.current?.settings.audio))return;const list=projectRef.current?.clips||[],i=list.findIndex(c=>c.id===selectedRef.current);if(i>=0&&list[i+1]){goClip(list[i+1].id,true);return;}}setPlaying(false);voicePlayer.current?.pause();}}
            onError={e=>{if(e.currentTarget!==player.current)return;pendingCut.current=null;pendingVideoRef.current=null;setPlaying(false);voicePlayer.current?.pause();notice('当前视频格式无法预览，请尝试 H.264 编码的 MP4。','error');}}
            onClick={togglePlay}/>)}
          {mode!=='export'&&project?.settings.blackBar&&<div className="subtitle-mask" style={{height:`${project.settings.barHeight/(project.settings.ratio==='9:16'?1920:1080)*100}%`}}/>}
          <div className="preview-badge"><span/>{mode==='export'&&exportedVideo?`已保存成片 · ${exportedVideo.name}`:mode==='source'?(sources.length>1&&activeVideoSource?`原片预览 · ${activeVideoSource.name}`:'原片预览'):'试剪预览'}</div>
          {!playing&&<button className="stage-play" onClick={togglePlay} aria-label="播放画面"><Play size={25} fill="currentColor"/></button>}
          </>:<div className="empty-stage"><Clapperboard size={46} strokeWidth={1}/><h3>从一段原片开始</h3><p>导入素材，标记你想留下的画面。</p><button className="button primary" onClick={importFolder}><Plus size={16}/>导入素材</button><button className="text-button" onClick={loadDemo}>打开本次试剪示例 <ArrowRight size={13}/></button></div>}
          {busy&&<div className="loading-scrim"><LoaderCircle size={25} className="spin"/><span>{busy}</span></div>}
        </div>
      </div>
      <div className="transport">
        <input type="range" className="seekbar" aria-label="播放进度" min="0" max={mode==='export'?(exportedVideo?.duration||1):mode==='source'?(activeVideoSource?.duration||1):total||1} step="0.01" value={mode==='source'||mode==='export'?sourceTime:timelineTime} disabled={!hasSource&&!exportedVideo} onChange={e=>seek(Number(e.target.value))} style={{'--progress':`${((mode==='source'||mode==='export'?sourceTime:timelineTime)/((mode==='export'?(exportedVideo?.duration||1):mode==='source'?(activeVideoSource?.duration||1):total||1)))*100}%`}}/>
        <div className="transport-row"><div className="transport-left"><IconButton icon={Volume2} label={muted?'取消静音':'静音'} onClick={()=>setMuted(!muted)} active={muted}/><span className="time-display">{time(mode==='source'||mode==='export'?sourceTime:timelineTime,true)}<span> / {time(mode==='export'?exportedVideo?.duration:mode==='source'?activeVideoSource?.duration:total,true)}</span></span></div>
          <div className="playback-buttons"><IconButton icon={ChevronLeft} label="上一个片段" onClick={()=>goClip(clips[Math.max(0,clipIndex-1)]?.id)} disabled={!clips.length||mode==='export'}/><button className="transport-play" onClick={togglePlay} aria-label={playing?'暂停':'播放'} disabled={!hasSource&&!exportedVideo}>{playing?<Pause size={18} fill="currentColor"/>:<Play size={18} fill="currentColor"/>}</button><IconButton icon={ChevronRight} label="下一个片段" onClick={()=>goClip(clips[Math.min(clips.length-1,clipIndex+1)]?.id)} disabled={!clips.length||mode==='export'}/></div>
          <div className="transport-right"><span className="preview-quality">适应画布</span><IconButton icon={Expand} label="全屏预览" onClick={()=>stage.current?.requestFullscreen?.()}/></div>
        </div>
      </div>
      <div className="preview-footnote"><span><Keyboard size={13}/><kbd>Space</kbd> 播放 / 暂停</span><button onClick={()=>setModal('tools')}>工具与设置 <span className="tiny-dot"/> v{env.version||'0.6.3'}</button></div>
    </main>

    <aside className="inspector">
      <div className="panel-heading"><h2>画面与导出</h2><SlidersHorizontal size={16} className="muted"/></div>
      <div className="inspector-content">
        <div className="section-label">画布设置</div>
        <div className="ratio-options">
          <button className={project?.settings.ratio==='16:9'?'active':''} disabled={!project||disabled} onClick={()=>setting('ratio','16:9')}><Monitor size={17}/><span>16:9 <small>横屏</small></span>{project?.settings.ratio==='16:9'&&<Check size={12}/>}</button>
          <button className={project?.settings.ratio==='4:3'?'active':''} disabled={!project||disabled} onClick={()=>setting('ratio','4:3')}><Tv size={17}/><span>4:3 <small>标准</small></span>{project?.settings.ratio==='4:3'&&<Check size={12}/>}</button>
          <button className={project?.settings.ratio==='9:16'?'active':''} disabled={!project||disabled} onClick={()=>setting('ratio','9:16')}><Smartphone size={16}/><span>9:16 <small>竖屏</small></span>{project?.settings.ratio==='9:16'&&<Check size={12}/>}</button>
        </div>
        <div className="transform-panel">
          <div className="transform-header">
            <span>位置大小</span>
            <button type="button" className="transform-reset" title="重置位置与缩放" disabled={!project||disabled} onClick={()=>updateSettings({scale:100,uniformScale:true,scaleX:100,scaleY:100,posX:0,posY:0})}><RotateCcw size={13}/></button>
          </div>
          {project?.settings.uniformScale!==false?<>
            <div className="transform-scale-row">
              <span>缩放</span>
              <input type="range" aria-label="画面缩放" min="10" max="400" step="1" value={Math.min(400,project?.settings.scale??100)} disabled={!project||disabled} style={{'--range-pct':`${((Math.min(400,project?.settings.scale??100)-10)/390)*100}%`}} onChange={e=>{const v=Math.max(10,Math.min(500,Number(e.target.value)||100));updateSettings({scale:v,scaleX:v,scaleY:v});}}/>
              <div className="transform-pct-box"><NumericInput aria-label="缩放百分比" min={10} max={500} value={project?.settings.scale??100} disabled={!project||disabled} onCommit={v=>updateSettings({scale:v,scaleX:v,scaleY:v})}/><small>%</small></div>
            </div>
          </>:<>
            <div className="transform-scale-row">
              <span>水平</span>
              <input type="range" aria-label="水平缩放" min="10" max="400" step="1" value={Math.min(400,project?.settings.scaleX??100)} disabled={!project||disabled} style={{'--range-pct':`${((Math.min(400,project?.settings.scaleX??100)-10)/390)*100}%`}} onChange={e=>setting('scaleX',Math.max(10,Math.min(500,Number(e.target.value)||100)))}/>
              <div className="transform-pct-box"><NumericInput aria-label="水平缩放百分比" min={10} max={500} value={project?.settings.scaleX??100} disabled={!project||disabled} onCommit={v=>setting('scaleX',v)}/><small>%</small></div>
            </div>
            <div className="transform-scale-row">
              <span>垂直</span>
              <input type="range" aria-label="垂直缩放" min="10" max="400" step="1" value={Math.min(400,project?.settings.scaleY??100)} disabled={!project||disabled} style={{'--range-pct':`${((Math.min(400,project?.settings.scaleY??100)-10)/390)*100}%`}} onChange={e=>setting('scaleY',Math.max(10,Math.min(500,Number(e.target.value)||100)))}/>
              <div className="transform-pct-box"><NumericInput aria-label="垂直缩放百分比" min={10} max={500} value={project?.settings.scaleY??100} disabled={!project||disabled} onCommit={v=>setting('scaleY',v)}/><small>%</small></div>
            </div>
          </>}
          <div className="setting-row"><label htmlFor="uniform-scale">等比缩放</label><button id="uniform-scale" role="switch" aria-checked={project?.settings.uniformScale!==false} aria-label="等比缩放" className={`toggle ${project?.settings.uniformScale!==false?'on':''}`} disabled={!project||disabled} onClick={()=>{const next=project?.settings.uniformScale===false;if(next){const s=project?.settings.scaleX??project?.settings.scale??100;updateSettings({uniformScale:true,scale:s,scaleX:s,scaleY:s});}else{const s=project?.settings.scale??100;updateSettings({uniformScale:false,scaleX:project?.settings.scaleX??s,scaleY:project?.settings.scaleY??s});}}}><span/></button></div>
          <div className="transform-pos-row">
            <span>位置</span>
            <label className="pos-input-box"><span>X</span><NumericInput aria-label="水平位置 X" min={-4000} max={4000} value={project?.settings.posX??0} disabled={!project||disabled} onCommit={v=>setting('posX',v)}/></label>
            <label className="pos-input-box"><span>Y</span><NumericInput aria-label="垂直位置 Y" min={-4000} max={4000} value={project?.settings.posY??0} disabled={!project||disabled} onCommit={v=>setting('posY',v)}/></label>
          </div>
        </div>
        <div className="setting-row"><label htmlFor="black-bar">底部黑条</label><button id="black-bar" role="switch" aria-checked={Boolean(project?.settings.blackBar)} aria-label="底部黑条" className={`toggle ${project?.settings.blackBar?'on':''}`} disabled={!project||disabled} onClick={()=>setting('blackBar',!project.settings.blackBar)}><span/></button></div>
        {project?.settings.blackBar&&<div className="bar-height-row"><span>黑条高度</span><input type="number" aria-label="黑条高度" min="60" max="360" step="10" value={project.settings.barHeight} disabled={disabled} onChange={e=>setting('barHeight',Math.max(60,Math.min(360,Number(e.target.value)||60)))}/><small>px</small></div>}
        <div className="inspector-divider"/>
        <div className="section-label">导出声音</div><select aria-label="导出声音" value={project?.settings.audio||'source'} disabled={!project||disabled} onChange={e=>setting('audio',e.target.value)}><option value="source">保留原片声音</option><option value="story" disabled={!project?.voice}>解说与原画对白交替</option><option value="voice" disabled={!project?.voice}>仅使用解说配音</option><option value="mute">静音画面</option></select>
        <p className="field-note">{project?.settings.audio==='story'?'解说段播放配音；标为“原画”的片段播放人物对白，配音暂停后再继续。':project?.settings.audio==='voice'?'仅播放配音，已插入的原画段留空，不叠加人物声音。':project?.settings.audio==='mute'?'仅导出画面，不包含声音。':'按时间线顺序拼接，保留各片段的原片声音。'}</p>
        <button className="button secondary original-restore" disabled={disabled||!project?.analysis?.source||!project?.matches?.length} onClick={restoreOriginal}><AudioLines size={14}/>按文案补回原画对白</button>
        {project?.dialogueReport&&<p className="field-note" role="status">上次补回：{project.dialogueReport.inserted} / {project.dialogueReport.requested} 段人物对白。{project.dialogueReport.skipped>0?`还有 ${project.dialogueReport.skipped} 段未找到可靠对应，未插入。`:'人物对白已按文案插入。'}</p>}
      </div>
      <button className="next-tools" onClick={()=>openMatching()}><span><ScanLine size={16}/>画面匹配</span><small>自动生成时间线 <ArrowRight size={12}/></small></button>
    </aside>

    <Timeline project={project} selected={selected} currentTime={timelineTime} disabled={disabled}
      onSelect={id=>{setMode('timeline');goClip(id);}} onSeek={seconds=>{modeRef.current='timeline';setMode('timeline');seek(seconds);}}
      onEdit={editClip} onUndo={()=>restoreHistory('undo')} onRedo={()=>restoreHistory('redo')}
      canUndo={history.current.undo.length>0} canRedo={history.current.redo.length>0}
      onMatch={()=>openMatching()} onReplace={()=>openMatching(true)} onRepairFlash={repairFlash} onImport={importFolder}/>
    </>}

    <footer className="statusbar"><span><span className="status-dot"/>{env.ffmpeg?'视频引擎就绪':'正在检查视频引擎'}<span className="status-separator">/</span>{native?'本地桌面版':'浏览器预览'}</span><span>映序 {env.version||'0.6.3'} <span className="status-separator">·</span> 解说剪辑工作台</span></footer>
    {project?.voice&&<audio ref={voicePlayer} src={project.voice.url} onPlay={()=>setIsVoicePlaying(true)} onPause={()=>setIsVoicePlaying(false)} onEnded={()=>setIsVoicePlaying(false)} muted={muted}/>}
    {toast&&<div className={`toast ${toast.type}`} role="status">{toast.type==='error'?<X size={17}/>:<CheckCircle2 size={17}/>}<span>{toast.text}</span><button onClick={()=>setToast(null)} aria-label="关闭提示"><X size={14}/></button></div>}
    {(activeJob?.running||activeJob?.error)&&modal!=='tools'&&<div className={`global-tool-progress ${activeJob.error?'is-error':''}`}>{activeJob.error?<AlertCircle size={17}/>:<LoaderCircle size={17} className="spin"/>}<strong>{activeJob.error?`执行中断：${activeJob.label}`:activeJob.label}</strong><span>{activeJob.error?'已保留已完成进度':`${Math.round((activeJob.progress||0)*100)}%`}</span>{activeJob.running?<button onClick={()=>api('cancelTool',activeJob.projectId||'')}>取消</button>:<button onClick={dismissJob}>关闭</button>}<div className="progress-track"><span style={{width:`${(activeJob.progress||0)*100}%`}}/></div></div>}
    {exportState&&<div className={`export-progress ${exportState.result?.isDraft?'draft-export-state':''}`}><div className="export-progress-heading">{exportState.running?<LoaderCircle size={18} className="spin"/>:exportState.result?.isDraft&&!exportState.result.registered?<AlertCircle size={18}/>:<CheckCircle2 size={18}/>}<strong>{exportState.label}</strong><span>{Math.round(exportState.progress*100)}%</span><IconButton icon={X} label={exportState.running?'取消导出':'关闭导出结果'} onClick={()=>exportState.running?api('cancelExport'):setExportState(null)}/></div><div className="progress-track"><span style={{width:`${exportState.progress*100}%`}}/></div>{exportState.result?.isDraft&&!exportState.result.registered&&<><p className="draft-register-note">{exportState.result.registerMessage||'草稿文件已生成，但还没有加入剪映的草稿列表。请完全退出剪映（包括右下角托盘），再点下面按钮。'}</p><button className="button primary draft-register-button" onClick={registerExportDraft} disabled={Boolean(activeJob?.running)}>加入剪映草稿列表</button></>}{exportState.result&&<div className="export-progress-actions">{!exportState.result.isDraft&&exportedVideo&&<button className="text-button" onClick={()=>{setMode('export');setSourceTime(0);if(player.current)player.current.currentTime=0;}}>立即预览成片 <Play size={13}/></button>}<button className="text-button" onClick={()=>api('reveal',exportState.result.path)}>{exportState.result.isDraft?'打开草稿所在位置':'打开视频所在位置'} <ArrowUpRight size={13}/></button></div>}</div>}
    {modal&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setModal(null);}}><section className={`modal ${modal==='script'?'script-modal':''} ${modal==='tools'||modal==='voice'?'tools-modal':''} ${modal==='recent'?'recent-modal':''} ${modal==='exportDraft'?'export-draft-modal':''}`} role="dialog" aria-modal="true" aria-label={{tools:'工具与设置',assets:'导入素材',script:'解说文案',recent:'最近项目',voice:'声音克隆设置',exportDraft:'导出到剪映'}[modal]}><div className="modal-heading"><div><span className="eyebrow">映序 / 本地工作区</span><h2>{{tools:'工具与设置',assets:'导入素材',script:'解说文案',recent:'最近项目',voice:'声音克隆设置',exportDraft:'导出到剪映'}[modal]}</h2></div><IconButton icon={X} label="关闭窗口" onClick={()=>setModal(null)}/></div>
      {modal==='exportDraft'&&<form className="export-draft-form" onSubmit={confirmExportToJianying}>
        <label className="draft-name-field">
          <span>剪映草稿名称（在剪映列表中显示的名称）</span>
          <input autoFocus onFocus={e=>e.target.select()} value={draftNameInput} onChange={e=>setDraftNameInput(e.target.value)} placeholder="例如：海棠依旧 第10集解说" maxLength={80}/>
        </label>
        <p className="export-draft-hint">共 {clips.length} 个镜头 · 总时长 {time(total)}。导出前请确认剪映已完全退出（含托盘），若重名会自动在末尾加序号。</p>
        <div className="export-draft-actions">
          <button type="button" className="button secondary" onClick={()=>setModal(null)}>取消</button>
          <button type="submit" className="button primary" disabled={!draftNameInput.trim()}><ArrowUpRight size={15}/>确认导出</button>
        </div>
      </form>}
      {modal==='recent'&&<RecentProjects api={api} currentPath={savedPath} currentId={project?.id} tasks={projectTasks} onOpen={openRecentProject} onBrowse={openProject} onCancelTask={id=>api('cancelTool',id)} disabled={Boolean(busy)||exportState?.running}/>}
      {modal==='assets'&&<><p className="modal-description">选择一个文件夹，或分别加入你的素材。</p><button className="folder-import-large" onClick={()=>{setModal(null);importFolder();}}><FolderInput size={24}/><span><strong>导入素材文件夹</strong><small>自动找到原片、配音和文案</small></span><ArrowRight size={18}/></button><div className="import-options">{[['source',Film,'原片视频（可多选）','MP4 · MOV · MKV'],['voice',Music2,'解说配音','WAV · MP3 · M4A'],['script',FileText,'解说文案','Word · TXT · Markdown']].map(([kind,Icon,title,description])=><button key={kind} onClick={()=>{setModal(null);importFile(kind);}}><Icon size={21}/><strong>{title}</strong><small>{description}</small><Plus size={15}/></button>)}</div><button className="text-button demo-button" onClick={()=>{setModal(null);loadDemo();}}>打开《海棠依旧》第5集试剪示例 <ArrowRight size={13}/></button></>}
      {modal==='script'&&<><div className="script-modal-meta"><span>{project?.script?.name||'尚未导入文案'}</span><button className="text-button" onClick={()=>importFile('script')}>更换文案 <FolderOpen size={13}/></button></div><div className="full-script">{project?.script?.text||'导入你的 Word 或文本文件，即可在这里对照文案剪辑。'}</div></>}
      {modal==='voice'&&<VoiceStudio embedded api={api} native={native} project={project} resetSeq={resetSeq} onProjectChange={p=>applyProjectUpdate(p,'change')} runTool={runTool} job={activeJob} notify={notice} onClose={()=>setModal(null)} onGoAgent={()=>setModal(null)} onGoEditor={()=>{setModal(null);setWorkspace('editor');}}/>}
      {modal==='tools'&&<ToolsPanel onComplete={p=>applyProjectUpdate(p,'install')} replaceClipId={replaceClipId} onReplace={(candidate,posterUrl,targetId)=>{editClip({type:'replace',id:targetId||replaceClipId,start:candidate.start,sourcePath:candidate.sourcePath,posterUrl});setModal(null);}} api={api} project={project} initialTab={toolTab} job={activeJob} native={native} notify={notice} runTool={runTool} updateState={updateState} onUpdateState={setUpdateState} onChange={value=>{change(value);if(typeof value!=='function'){player.current?.pause();voicePlayer.current?.pause();setSelected(value.clips[0]?.id||null);setSourceTime(value.clips[0]?.start||0);}}} onPreview={segment=>{setModal(null);if(segment?.sourcePath)setPreviewSourcePath(segment.sourcePath);setMode('source');player.current?.pause();if(player.current)player.current.currentTime=segment.start;setSourceTime(segment.start);}}/>}
    </section></div>}
  </div>;
}
createRoot(document.getElementById('root')).render(<App/>);
