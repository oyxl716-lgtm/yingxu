require('./console-pipes.cjs').protectConsolePipes();
const {app,BrowserWindow,ipcMain,dialog,protocol,Menu,shell,safeStorage}=require('electron');
const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const {createReadStream}=require('node:fs');
const {Readable}=require('node:stream');
const path=require('node:path');
const crypto=require('node:crypto');
const engine=require('./engine.cjs');
const automation=require('./automation.cjs');
const eventPlanner=require('./event-planner.cjs');
const subtitlePlanner=require('./subtitle-planner.cjs');
const flashGuard=require('./flash-guard.cjs');
const storyRange=require('./story-range.cjs');
const {concurrent}=require('./concurrent.cjs');
const {settingsStore}=require('./model-settings.cjs');
const {recentProjects}=require('./recent-projects.cjs');
const {promptStore}=require('./prompt-presets.cjs');
const {ttsService}=require('./tts-service.cjs');
const scriptWriter=require('./script-writer.cjs');
const narratoWriter=require('./narrato-writer.cjs');
const usageLedger=require('./usage-ledger.cjs');
const editingModes=require('./editing-modes.cjs');
const jianying=require('./jianying.cjs');
const {projectSources,clipSource,samePath,resolveVirtualTime,virtualizeProject,demapVirtualResult,findSourceAnalysis,buildMergedTranscript}=require('./multi-source.cjs');

protocol.registerSchemesAsPrivileged([{scheme:'yingxu-media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
let win,exportController,toolStatus,dirty=false,closeApproved=false;
const modelSettings=()=>settingsStore(path.join(app.getPath('userData'),'model-settings.json'),safeStorage);
async function resolveDialogueAnchors(project,config,task,limited){
  const original=require('./original-dialogue.cjs');
  if(!limited)return original.resolveOriginalMap(project,automation.chat,config,{signal:task.signal});
  // Exact local dialogue hits are always retained. Limit supplementary requests
  // independently from the text planner instead of repeatedly searching after matching.
  const local=await original.resolveOriginalMap(project,null,null,{signal:task.signal});
  if(local.size>=original.parseScript(project.script?.text).filter(p=>p.kind==='original').length)return local;
  let calls=0;
  const signal=AbortSignal.any([task.signal,AbortSignal.timeout(90000)]);
  const boundedChat=(...args)=>{if(++calls>2)throw new Error('原画补检达到本次请求上限');return automation.chat(...args);};
  try{return await original.resolveOriginalMap(project,boundedChat,config,{signal});}
  catch(error){if(task.signal.aborted||usageLedger.storage.getStore()?.blocked)throw error;return local;}
}
const promptPresets=()=>promptStore(path.join(app.getPath('userData'),'prompt-presets.json'),{defaultPresetsFile:path.join(__dirname,'default-prompt-presets.json')});
let ttsInstance;
const tts=()=>ttsInstance??=ttsService({userDataDir:app.getPath('userData'),ffmpegPath:()=>engine.findTool('ffmpeg'),engine});
const scriptsDir=()=>path.join(app.getPath('userData'),'scripts');
const analysisCache=()=>path.join(app.getPath('userData'),'analysis');
async function prepareStoryRanges(p,task){
  const report=await storyRange.detectProject(p,analysisCache(),{signal:task.signal,onProgress:e=>task.onProgress({label:e.label,progress:.01})});
  Object.assign(p,report.project);
  if(report.pending.length)throw new Error('未能确认 '+report.pending.slice(0,3).join('、')+' 的完整片头片尾。请在灵感页「剧情范围」中确认有效区间，避免误用片头片尾。');
  return report;
}
function enforceStoryRanges(result){
  const report=storyRange.repairProject(result.project);
  require('./narration.cjs').auditTimeline(report.project);
  result.project=report.project;result.storyGuard={fixed:report.changes.length,dropped:report.dropped};
  if(report.changes.length)result.weakCount=report.project.clips.filter(c=>c.weak&&c.audioRole!=='original').length;
}
async function guardMatchedProject(result,task,from,to){
  task.onProgress({progress:from,label:'本地检查短残帧（不调用模型）'});
  try{
    const flash=await flashGuard.scanAndRepair(result.project,analysisCache(),{signal:task.signal,onProgress:e=>task.onProgress({...e,progress:from+(e.progress||0)*(to-from)})});
    require('./narration.cjs').auditTimeline(flash.project);
    result.project=flash.project;result.flashGuard={fixed:flash.changes.length,scanned:flash.scanned,screened:flash.screened,unchecked:flash.unchecked,blocked:flash.blocked};
  }catch(error){if(task.signal.aborted)throw error;result.flashGuard={fixed:0,scanned:0,screened:0,unchecked:result.project.clips.filter(c=>flashGuard.eligible(result.project,c)).length,blocked:0};}
}
const modelsDir=()=>path.join(app.getPath('userData'),'models');
const bundledModelsDir=()=>process.resourcesPath?path.join(process.resourcesPath,'models'):path.join(__dirname,'../build-resources/models');
let cachedAppStorageDir;
function resolveAppStorageDir(){
  if(cachedAppStorageDir)return cachedAppStorageDir;
  const base=process.env.YINGXU_APP_DIR
    ?path.resolve(process.env.YINGXU_APP_DIR)
    :(app.isPackaged?path.dirname(app.getPath('exe')):path.resolve(__dirname,'..'));
  try{
    fsSync.mkdirSync(path.join(base,'exports'),{recursive:true});
    fsSync.mkdirSync(path.join(base,'projects'),{recursive:true});
    const probe=path.join(base,'exports',`.yingxu-write-${process.pid}`);
    fsSync.writeFileSync(probe,'');
    fsSync.unlinkSync(probe);
    cachedAppStorageDir=base;
    return base;
  }catch{
    cachedAppStorageDir=app.getPath('userData');
    return cachedAppStorageDir;
  }
}
const exportsDir=()=>path.join(resolveAppStorageDir(),'exports');
const projectsDir=()=>path.join(resolveAppStorageDir(),'projects');
const tryFindFfmpeg=()=>{try{return engine.findTool('ffmpeg');}catch{return '';}};
const UPDATE_REPO='https://github.com/oyxl716-lgtm/yingxu/releases';
let updateState={status:'idle',currentVersion:app.getVersion(),latestVersion:'',progress:0,message:'',releaseUrl:UPDATE_REPO,manualOnly:false};
let updaterBound=false;
const setUpdateState=patch=>{updateState={...updateState,...patch};if(win&&!win.isDestroyed())win.webContents.send('yingxu:update-state',updateState);return updateState;};
const hasAutoUpdateConfig=()=>app.isPackaged&&Boolean(process.resourcesPath)&&fsSync.existsSync(path.join(process.resourcesPath,'app-update.yml'));
const compareVersions=(a,b)=>{
  const pa=String(a||'').replace(/^v/i,'').split('.').map(n=>parseInt(n,10)||0);
  const pb=String(b||'').replace(/^v/i,'').split('.').map(n=>parseInt(n,10)||0);
  for(let i=0;i<Math.max(pa.length,pb.length);i++){const d=(pa[i]||0)-(pb[i]||0);if(d)return d;}
  return 0;
};
function ensureUpdater(){
  if(!hasAutoUpdateConfig())return null;
  const {autoUpdater}=require('electron-updater');
  if(!updaterBound){
    updaterBound=true;
    autoUpdater.autoDownload=false;
    autoUpdater.autoInstallOnAppQuit=true;
    autoUpdater.on('checking-for-update',()=>setUpdateState({status:'checking',progress:0,message:'正在连接 GitHub 检查最新版本…'}));
    autoUpdater.on('update-available',info=>setUpdateState({status:'available',latestVersion:info.version,manualOnly:false,progress:0,message:`发现新版本 v${info.version}，可以立即下载更新。`}));
    autoUpdater.on('update-not-available',info=>setUpdateState({status:'latest',latestVersion:info?.version||app.getVersion(),progress:0,message:`当前 v${app.getVersion()} 已是最新版本。`}));
    autoUpdater.on('download-progress',info=>setUpdateState({status:'downloading',progress:Math.round(info.percent||0)/100,message:`正在下载更新 ${Math.round(info.percent||0)}%`}));
    autoUpdater.on('update-downloaded',info=>setUpdateState({status:'downloaded',latestVersion:info.version,progress:1,message:`v${info.version} 已下载完成，点击“重启并安装”即可升级。`}));
    autoUpdater.on('error',err=>setUpdateState({status:'error',progress:0,message:`检查或下载更新失败：${err?.message||'网络异常'}`}));
  }
  return autoUpdater;
}
const runningTasks=new Map();
const taskStates=new Map();
const projectSnapshots=new Map();
const projectWriteQueues=new Map();
let gpuQueue=Promise.resolve();
let gpuActive=false;
async function runOnLocalGpu(onWait,fn){
  if(gpuActive)onWait?.();
  const prev=gpuQueue;
  let release;
  gpuQueue=new Promise(r=>{release=r;});
  try{
    await prev.catch(()=>{});
    gpuActive=true;
    return await fn();
  }finally{
    gpuActive=false;
    release();
  }
}
function snapshotTasksMap(){
  const out={};
  for(const [k,v] of taskStates.entries())out[k]={...v};
  return out;
}
function publishTasksState(){
  if(win&&!win.isDestroyed())win.webContents.send('yingxu:tasks-state',snapshotTasksMap());
}
async function writeProjectFileSerialized(projectObj,file){
  const norm=path.normalize(file).toLowerCase();
  const prev=projectWriteQueues.get(norm)||Promise.resolve();
  const run=prev.then(()=>engine.saveProject(projectObj,file),()=>engine.saveProject(projectObj,file));
  projectWriteQueues.set(norm,run.catch(()=>{}));
  return run;
}
function mergeLiveSnapshot(p){
  const snap=projectSnapshots.get(p.id);
  if(!snap?.project)return p;
  const s=snap.project;
  return engine.validateProject({
    ...p,
    source:s.source||p.source,
    sources:s.sources?.length?s.sources:p.sources,
    analysis:s.analysis||p.analysis,
    voice:s.voice||p.voice,
    script:s.script||p.script,
    matches:s.matches||p.matches,
    clips:s.clips?.length?s.clips:p.clips,
    agentMessages:s.agentMessages?.length?s.agentMessages:p.agentMessages,
    backgroundNotes:s.backgroundNotes||p.backgroundNotes,
    dialogueReport:s.dialogueReport||p.dialogueReport,
    exports:s.exports?.length?s.exports:p.exports,
    lastExport:s.lastExport||p.lastExport,
    settings:s.settings||p.settings,
  });
}
async function toolTask(label,fn,{projectId='',projectName='',projectPath=null}={}){
  const key=String(projectId||'__global__');
  if(runningTasks.has(key)){
    throw new Error(projectId?'当前项目已有任务正在运行，请等待完成或取消；你可以新建或切换其他项目同步运行。':'已有工具任务正在运行，请等待完成或取消。');
  }
  const controller=new AbortController();
  const accounting=usageLedger.createTask(app.getPath('userData'),{projectId:String(projectId||''),label});
  const entry={key,projectId:String(projectId||''),name:String(projectName||''),path:projectPath||taskStates.get(key)?.path||null,label,progress:0,running:true,error:false,updatedAt:Date.now(),completedAt:null,controller};
  runningTasks.set(key,entry);
  const pubState=()=>({key:entry.key,projectId:entry.projectId,name:entry.name,path:entry.path,label:entry.label,progress:entry.progress,running:entry.running,error:entry.error,updatedAt:entry.updatedAt,completedAt:entry.completedAt});
  taskStates.set(key,pubState());
  publishTasksState();
  let lastPushAt=0;
  const onProgress=data=>{
    if(data.label)entry.label=data.label;
    if(Number.isFinite(data.progress))entry.progress=data.progress;
    entry.updatedAt=Date.now();
    taskStates.set(key,pubState());
    if(win&&!win.isDestroyed())win.webContents.send('yingxu:tool-progress',{...data,projectId:entry.projectId,label:entry.label});
    const now=Date.now();
    if(now-lastPushAt>=350||entry.progress>=0.99){lastPushAt=now;publishTasksState();}
  };
  const syncProject=async(projectObj,{emitPatch=true}={})=>{
    const clean=engine.validateProject(projectObj);
    if(clean.name)entry.name=clean.name;
    const savedAtMs=Date.now();
    projectSnapshots.set(clean.id,{project:clean,path:entry.path,updatedAt:savedAtMs});
    if(entry.path){
      await writeProjectFileSerialized(clean,entry.path).catch(()=>{});
      await remember(entry.path,clean.name,clean.id,{exportPath:clean.lastExport?.path,exportName:clean.lastExport?.name}).catch(()=>{});
    }
    if(emitPatch&&win&&!win.isDestroyed()){
      win.webContents.send('yingxu:project-patch',await hydrate(clean));
    }
    return clean;
  };
  let taskFailed=false;
  try{
    return await usageLedger.storage.run(accounting,()=>fn({signal:controller.signal,onProgress,syncProject,bindPath:p=>{if(p){entry.path=p;taskStates.set(key,pubState());}}}));
  }catch(err){
    taskFailed=true;
    entry.error=true;
    entry.label=err?.message||'任务执行失败';
    throw err;
  }finally{
    usageLedger.finish(accounting,controller.signal.aborted?'cancelled':taskFailed?'failed':'complete');
    runningTasks.delete(key);
    entry.running=false;
    entry.completedAt=Date.now();
    entry.updatedAt=entry.completedAt;
    if(!taskFailed){
      if(controller.signal.aborted){entry.label='已取消操作';}
      else{entry.label='任务完成';entry.progress=1;}
    }
    taskStates.set(key,pubState());
    publishTasksState();
  }
}
const mediaPaths=new Map();
const cache=()=>path.join(app.getPath('userData'),'thumbnails');
let recentStore;
const recent=()=>recentStore??=recentProjects(app.getPath('userData'),{projectsDir:projectsDir()});
const remember=async(file,name,projectId='',extra={})=>{
  await recent().remember(file,name,projectId,extra);
  await fs.writeFile(path.join(app.getPath('userData'),'last-project.json'),JSON.stringify({path:file}));
};
function mediaUrl(file){const key=crypto.createHash('sha256').update(file).digest('hex');mediaPaths.set(key,file);return `yingxu-media://local/${key}`;}
function normalizeSourceListForProject(p){
  const list=projectSources(p);
  p.sources=list;
  p.source=list[0]||null;
  return list;
}
async function ensureSourcesTranscribed(p,{model='small',device='auto',task,progressStart=0,progressSpan=0.22,syncAfter=true}={}){
  const sources=normalizeSourceListForProject(p);
  if(!sources.length)return false;
  const existing=Array.isArray(p.analysis?.sources)?[...p.analysis.sources]:[];
  if(!existing.length&&p.analysis?.source&&sources[0]){
    existing.push({...p.analysis.source,path:sources[0].path});
  }
  const nextList=[];
  let updated=false;
  for(const [i,src] of sources.entries()){
    const fp=await automation.fingerprint(src.path);
    const cached=findSourceAnalysis({analysis:{sources:existing,source:i===0?p.analysis?.source:null}},src,i);
    const needAsr=!cached||cached.fingerprint!==fp||cached.model!==model||!cached.segments?.some(s=>s.words?.length)||cached.asrVersion!==automation.ASR_VERSION;
    if(needAsr){
      const baseProg=progressStart+(i/sources.length)*progressSpan;
      const itemSpan=progressSpan/sources.length;
      const analysis=await runOnLocalGpu(
        ()=>task.onProgress({progress:Math.max(0.01,baseProg),label:`等待其他项目完成本地识别（${sources.length>1?`${i+1}/${sources.length} `:''}${src.name}）…`}),
        ()=>automation.transcribe(src,analysisCache(),{...task,model,device,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
          onProgress:ev=>task.onProgress({...ev,progress:baseProg+(ev.progress||0)*itemSpan,label:`原片对白识别${sources.length>1?` ${i+1}/${sources.length}`:''}：${ev.label}`})})
      );
      nextList.push({...analysis,path:src.path});
      updated=true;
    }else{
      nextList.push({...cached,path:src.path});
    }
  }
  p.analysis={...p.analysis,sources:nextList};
  if(sources.length>1){
    let cursor=0;
    const entries=sources.map((src,index)=>{const offset=Math.round(cursor*30)/30;cursor=offset+(Number(src.duration)||0);return {index,source:src,offset,end:cursor};});
    p.analysis.source=buildMergedTranscript(p,entries);
  }else if(nextList[0]){
    p.analysis.source=nextList[0];
  }
  if(updated&&syncAfter&&task?.syncProject)await task.syncProject(p);
  return updated;
}
async function hydrate(project,{signal}={}){
  const p=engine.validateProject(project);
  const srcList=normalizeSourceListForProject(p);
  if(srcList.length){
    const probed=await concurrent(srcList,async(src,i,taskSignal)=>{
      const info=await engine.probe(src.path);
      info.url=mediaUrl(info.path);
      const thumbAt=i===0&&(!p.clips[0]?.sourcePath||samePath(p.clips[0].sourcePath,info.path))?(p.clips[0]?.start||0):0;
      info.posterUrl=mediaUrl(await engine.poster(info,thumbAt,cache(),taskSignal));
      return info;
    },{signal,state:{limit:4},maxWorkers:4});
    p.sources=probed;
    p.source=probed[0];
    await concurrent(p.clips,async(clip,_i,taskSignal)=>{
      const clipSrc=clipSource(p,clip);
      clip.posterUrl=mediaUrl(await engine.poster(clipSrc,clip.start,cache(),taskSignal));
    },{signal});
  }
  if(p.voice){const saved=p.voice;p.voice=await engine.probe(saved.path);if(saved.scriptKey)p.voice.scriptKey=saved.scriptKey;p.voice.url=mediaUrl(p.voice.path);p.voice.peaks=await engine.waveform(p.voice.path);}
  if(p.script) p.script=await engine.readScript(p.script.path);
  if(p.sources.length){
    const loadedSources=[];
    let changed=false;
    for(const [i,src] of p.sources.entries()){
      const fp=await automation.fingerprint(src.path);
      let entry=findSourceAnalysis(p,src,i);
      if(entry&&entry.fingerprint!==fp){entry=null;changed=true;}
      const model=entry?.model||'small';
      for(const file of [`asr-v${automation.ASR_VERSION}-${fp}-${model}.json`,`asr-${fp}-${model}.json`]){
        try{const cached=JSON.parse(await fs.readFile(path.join(analysisCache(),file),'utf8'));
          if(cached.fingerprint===fp&&cached.segments?.some(s=>s.words?.length)){
            if(!entry||cached.asrVersion===automation.ASR_VERSION){entry={...automation.cleanTranscript(cached,src),path:src.path};}
            break;
          }
        }catch{}
      }
      if(entry)loadedSources.push({...entry,path:src.path});
    }
    if(changed)delete p.matches;
    if(loadedSources.length===p.sources.length&&loadedSources.length){
      p.analysis={...p.analysis,sources:loadedSources};
      if(p.sources.length>1){
        let cursor=0;
        const entries=p.sources.map((src,index)=>{const offset=Math.round(cursor*30)/30;cursor=offset+(Number(src.duration)||0);return {index,source:src,offset,end:cursor};});
        p.analysis.source=buildMergedTranscript(p,entries);
      }else{
        p.analysis.source=loadedSources[0];
      }
    }else if(p.analysis?.source&&p.sources.length===1){
      const fp=await automation.fingerprint(p.source.path);
      if(p.analysis.source.fingerprint!==fp){p.analysis.source=null;delete p.matches;}
    }
  }
  if(p.analysis?.voice&&p.voice&&p.analysis.voice.fingerprint!==await automation.fingerprint(p.voice.path)){p.analysis.voice=null;delete p.matches;}
  const hydrateExportItem=async item=>{
    if(!item?.path)return null;
    try{
      const stat=await fs.stat(item.path);
      if(!stat.isFile())return {...item,available:false};
      const probed=await engine.probe(item.path).catch(()=>null);
      let posterUrl='';
      if(probed){
        try{posterUrl=mediaUrl(await engine.poster(probed,Math.min(0.5,Math.max(0,(probed.duration||0)*0.1)),cache(),signal));}catch{}
      }
      return {
        ...item,
        duration:probed?.duration||item.duration||0,
        width:probed?.width||item.width||0,
        height:probed?.height||item.height||0,
        size:stat.size,
        available:true,
        url:mediaUrl(item.path),
        ...(posterUrl?{posterUrl}:{}),
      };
    }catch{
      return {...item,available:false};
    }
  };
  if(Array.isArray(p.exports)&&p.exports.length){
    p.exports=(await Promise.all(p.exports.map(hydrateExportItem))).filter(Boolean);
    p.lastExport=p.exports.find(e=>e.available)||p.exports[0];
  }else if(p.lastExport){
    p.lastExport=await hydrateExportItem(p.lastExport);
  }
  return p;
}
const calls={
  async setDirty(value){dirty=Boolean(value);return true;},
  async getTasksState(){return snapshotTasksMap();},
  async cancelTool(projectId=''){
    const pid=String(projectId||'');
    if(pid&&runningTasks.has(pid)){runningTasks.get(pid).controller.abort();return true;}
    if(!pid&&runningTasks.has('__global__')){runningTasks.get('__global__').controller.abort();return true;}
    if(!pid&&runningTasks.size===1){for(const entry of runningTasks.values())entry.controller.abort();return true;}
    return false;
  },
  async toolsStatus(){
    const ffmpeg=tryFindFfmpeg();
    try{return toolStatus={...await automation.worker({action:'status',ffmpeg,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir()}),ffmpeg:Boolean(ffmpeg)};}
    catch(error){return {asr:false,draft:false,ffmpeg:Boolean(ffmpeg),models:[],missingModels:['tiny','small','large-v3'],error:error.message};}
  },
  async downloadModel(modelName){
    return toolTask(`正在下载 ${modelName} 识别模型`,task=>automation.worker({action:'download_model',model:modelName,ffmpeg:tryFindFfmpeg(),modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir()},task));
  },
  async getModelSettings(){return modelSettings().publicSettings();},
  async getApiUsage(projectId=''){return usageLedger.summary(app.getPath('userData'),String(projectId||''),await modelSettings().publicSettings());},
  async saveApiUsageSettings(input={}){const config=await modelSettings().publicSettings();usageLedger.saveSettings(app.getPath('userData'),config,input);return usageLedger.summary(app.getPath('userData'),String(input.projectId||''),config);},
  async saveModelSettings(input){return modelSettings().save(input);},
  async fetchAvailableModels(draft={}){
    const saved=await modelSettings().privateSettings();
    const baseUrl=String(draft?.baseUrl||'').trim()||saved.baseUrl;
    const apiKey=String(draft?.apiKey||'').trim()||((!draft?.baseUrl||String(draft.baseUrl).trim()===saved.baseUrl)?saved.apiKey:'');
    return {models:await automation.fetchModels({baseUrl,apiKey})};
  },
  async testModel(target='main'){return toolTask(target==='chat'?'测试对话模型连接':'测试模型连接',async options=>{const cfg=target==='chat'?await modelSettings().privateChatSettings():await modelSettings().privateSettings();await automation.chat(cfg,[{role:'user',content:'请只回复：连接成功'}],options);return {connected:true};});},
  async transcribe(project,kind,options={}){
    if(!['source','voice'].includes(kind))throw new Error('识别素材类型无效。');
    const p=engine.validateProject(project);
    return toolTask('正在识别',async task=>{
      if(kind==='source'){
        await ensureSourcesTranscribed(p,{model:options.model||'small',device:options.device||'auto',task,progressStart:0,progressSpan:1,syncAfter:false});
        return p.analysis?.source?{...p.analysis.source,sources:p.analysis.sources}:null;
      }
      const analysis=await runOnLocalGpu(
        ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地识别…'}),
        ()=>automation.transcribe(p[kind],analysisCache(),{...task,model:options.model||'small',device:options.device||'auto',modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir()})
      );
      return analysis;
    },{projectId:p.id,projectName:p.name});
  },
  async match(project){
    const p=engine.validateProject(project);
    if(!p.analysis?.voice||p.analysis.voice.fingerprint!==await automation.fingerprint(p.voice.path))throw new Error('配音已变化，请重新识别配音。');
    for(const [i,src] of projectSources(p).entries()){
      const a=findSourceAnalysis(p,src,i);
      if(!a||a.fingerprint!==await automation.fingerprint(src.path))throw new Error('原片素材已变化，请重新识别原片和配音。');
    }
    const virtual=virtualizeProject(p),isMulti=virtual.isMulti,virtualProject=storyRange.matchingView(virtual.virtualProject);
    const voiceEnvelope=await automation.loadVoiceEnvelope(virtualProject);
    const rows=automation.matchProject(virtualProject,voiceEnvelope);for(const row of rows)row.candidates=row.candidates.filter(c=>storyRange.allowed(virtualProject.source,c.start,c.end));
    if(!isMulti)return rows;
    return rows.map(r=>({
      ...r,
      candidates:r.candidates.map(c=>{
        const hit=resolveVirtualTime(virtualProject.source,c.start);
        return {...c,sourcePath:hit.source.path,sourceName:hit.source.name,sourceIndex:hit.index,start:hit.localTime,end:Math.min(hit.source.duration,hit.localTime+(c.end-c.start))};
      }),
    }));
  },
  async autoMatch(project,options={}){
    let p=engine.validateProject(project);
    if(!p.source||!p.voice)throw new Error('请先导入原片和解说配音。');
    return toolTask('自动匹配画面',async task=>{
      await prepareStoryRanges(p,task);
      const config=options.useModel?await modelSettings().privateSettings():null;
      if(options.useModel&&(!config.baseUrl||!config.model))throw new Error('请先保存模型配置，或关闭 AI 看图匹配。');
      await ensureSourcesTranscribed(p,{model:options.model||'small',device:options.device||'auto',task,progressStart:0,progressSpan:0.10,syncAfter:false});
      const voiceFp=await automation.fingerprint(p.voice.path);
      const needVoice=!p.analysis?.voice||p.analysis.voice.fingerprint!==voiceFp||p.analysis.voice.model!==(options.model||'small')||!p.analysis.voice.segments.some(s=>s.words?.length);
      if(needVoice){
        const analysis=await runOnLocalGpu(
          ()=>task.onProgress({progress:0.10,label:'等待其他项目完成本地识别（配音）…'}),
          ()=>automation.transcribe(p.voice,analysisCache(),{...task,model:options.model||'small',device:options.device||'auto',modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
            onProgress:event=>task.onProgress({...event,progress:0.10+(event.progress||0)*.10,label:`配音识别：${event.label}`})})
        );
        p.analysis={...p.analysis,voice:analysis};
      }
      const virtual=virtualizeProject(p),isMulti=virtual.isMulti,virtualProject=storyRange.matchingView(virtual.virtualProject);
      const mode=editingModes.editMode(options.editMode),useSubtitles=Boolean(config&&editingModes.subtitleMode(mode));
      let aiDialogueHits=null;
      if(config&&virtualProject.source?.hasAudio&&virtualProject.analysis?.source?.segments?.length){
        try{
          task.onProgress({progress:.18,label:'正在定位原画对白时间锚点'});
          aiDialogueHits=await resolveDialogueAnchors(virtualProject,config,task,useSubtitles);
        }catch(error){if(task.signal.aborted)throw error;}
      }
      const result=await automation.autoTimeline(virtualProject,{...task,
        plannedRowsFinal:useSubtitles,
        arrange:useSubtitles?rows=>subtitlePlanner.planRows(virtualProject,rows,config,analysisCache(),{...task,mode,aiDialogueHits}):config?rows=>eventPlanner.planRows(virtualProject,rows,config,analysisCache(),{...task,concurrency:2,aiDialogueHits,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),indexMode:editingModes.indexMode(options.indexMode),editMode:mode}):null,
        polish:config&&!useSubtitles?rows=>eventPlanner.polishTimelineRows(virtualProject,rows,config,path.join(analysisCache(),'continuity-review'),{...task,editMode:mode}):null,
        verifyFinal:config&&!useSubtitles?(timeline,rows)=>eventPlanner.reviewFinalTimeline(virtualProject,timeline,rows,config,path.join(analysisCache(),'final-shot-review'),task):null});
      if(useSubtitles&&aiDialogueHits?.size&&result.originalDialogue?.skipped>0){
        const recovered=require('./original-dialogue.cjs').restoreDialogue(result.project,aiDialogueHits);
        result.project=recovered.project;result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
      }else if(!useSubtitles&&(aiDialogueHits?.size||config)&&result.originalDialogue?.skipped>0){
        try{
          if(config)task.onProgress({progress:.89,label:'正在结合时间线与原声音画补检未命中的原画对白'});
          const recovered=await require('./original-dialogue.cjs').recoverDialogueAfterTimeline(
            result.project,aiDialogueHits,automation.chat,config,
            {cacheDir:analysisCache(),ffmpeg:engine.findTool('ffmpeg'),signal:task.signal,onProgress:task.onProgress}
          );
          result.project=recovered.project;
          result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
        }catch(error){if(task.signal.aborted)throw error;}
      }
      result.project=engine.validateProject(isMulti?demapVirtualResult(p,result.project):{...result.project,analysis:p.analysis});
      enforceStoryRanges(result);
      await guardMatchedProject(result,task,.90,.92);
      task.onProgress({progress:.92,label:'生成时间线和镜头缩略图'});
      result.project=await hydrate(result.project,{signal:task.signal});
      if(task.signal.aborted)throw new Error('已取消任务');
      const existingPath=runningTasks.get(result.project.id)?.path;
      const outProjects=projectsDir();await fs.mkdir(outProjects,{recursive:true});
      result.recoveryPath=existingPath||path.join(outProjects,`自动匹配-${Date.now()}.yingxu`);
      task.bindPath(result.recoveryPath);
      await writeProjectFileSerialized(result.project,result.recoveryPath);
      await remember(result.recoveryPath,result.project.name,result.project.id,{exportPath:result.project.lastExport?.path,exportName:result.project.lastExport?.name});
      await task.syncProject(result.project,{emitPatch:false});
      return result;
    },{projectId:p.id,projectName:p.name});
  },
  async detectStoryRanges(project){const p=engine.validateProject(project);return toolTask('本地识别剧情范围',async task=>{const report=await storyRange.detectProject(p,analysisCache(),{signal:task.signal,onProgress:task.onProgress});return {...report,project:await hydrate(report.project)};},{projectId:p.id,projectName:p.name});},
  async searchCandidates(project,text,duration){
    const p=engine.validateProject(project);if(!p.analysis?.source)throw new Error('请先识别原片对白。');
    const virtual=virtualizeProject(p),isMulti=virtual.isMulti,virtualProject=storyRange.matchingView(virtual.virtualProject);
    const ranked=automation.rank(String(text).slice(0,3000),virtualProject.analysis.source.segments,virtualProject.source.duration,Math.max(1,Math.min(30,Number(duration)||6))).filter(c=>storyRange.allowed(virtualProject.source,c.start,c.end));
    if(!isMulti)return ranked;
    return ranked.map(c=>{
      const hit=resolveVirtualTime(virtualProject.source,c.start);
      return {...c,sourcePath:hit.source.path,sourceName:hit.source.name,sourceIndex:hit.index,start:hit.localTime,end:Math.min(hit.source.duration,hit.localTime+(c.end-c.start))};
    });
  },
  async candidatePosters(project,row){
    const p=engine.validateProject(project);if(!p.source)return [];
    return Promise.all((row?.candidates||[]).slice(0,4).map(async c=>{
      const cSrc=clipSource(p,c);
      if(!cSrc||!storyRange.allowed(cSrc,c.start,c.end))return null;
      return mediaUrl(await engine.poster(cSrc,c.start,cache()));
    }));
  },
  async repairFlash(project,clipId){
    const p=engine.validateProject(project);
    if(!p.clips.some(c=>c.id===clipId))throw new Error('请先选中需要修复的镜头。');
    return toolTask('本地检测闪帧',async task=>{
      const report=await flashGuard.scanAndRepair(p,analysisCache(),{clipId,signal:task.signal,onProgress:task.onProgress,deadlineMs:25000});
      const fixes=new Map(report.changes.map(c=>[c.clipId,c]));
      const clips=await Promise.all(project.clips.map(async c=>{const fix=fixes.get(c.id);if(!fix)return c;const next={...c,start:fix.start,end:fix.end};next.posterUrl=mediaUrl(await engine.poster(clipSource(p,next),next.start,cache(),task.signal));return next;}));
      return {...report,project:{...project,clips,matches:report.project.matches}};
    },{projectId:p.id,projectName:p.name});
  },
  async reviewCandidates(project,row){const p=engine.validateProject(project);return toolTask('正在复核画面',async options=>automation.reviewCandidates(p,row,await modelSettings().privateSettings(),cache(),options),{projectId:p.id,projectName:p.name});},
  async applyMatches(project){const p=engine.validateProject(project);const report=storyRange.repairProject(automation.buildTimeline(p,p.matches));return hydrate(report.project);},
  async restoreDialogue(project){
    const p=engine.validateProject(project);if(p.script)p.script=await engine.readScript(p.script.path);
    const needSrcAsr=projectSources(p).some((src,i)=>{const a=findSourceAnalysis(p,src,i);return !a||a.asrVersion!==automation.ASR_VERSION;});
    if(p.source&&needSrcAsr){
      const model=p.analysis?.source?.model||'small';
      await toolTask('正在补全原片对白识别',task=>ensureSourcesTranscribed(p,{model,device:'auto',task,progressStart:0,progressSpan:1,syncAfter:false}),{projectId:p.id,projectName:p.name});
    }
    const dialogue=require('./original-dialogue.cjs');
    const virtual=virtualizeProject(p),isMulti=virtual.isMulti,virtualProject=storyRange.matchingView(virtual.virtualProject);
    let result=dialogue.restoreDialogue(virtualProject);
    const usedAi=p.matches?.some(m=>m.review||m.candidates?.some(c=>c.method==='semantic'));
    if(result.skipped>0&&usedAi){
      try{
        const config=await modelSettings().privateSettings();
        if(config?.baseUrl&&config?.model)result=await dialogue.restoreDialogueWithModel(virtualProject,automation.chat,config);
      }catch{}
    }
    const finalProject=isMulti?demapVirtualResult(p,result.project):{...result.project,analysis:p.analysis};
    const clean=storyRange.repairProject(engine.validateProject(finalProject));
    return {...result,project:await hydrate(clean.project)};
  },
  async getPromptPresets(){return promptPresets().list();},
  async savePromptPreset(input){return promptPresets().save(input);},
  async selectPromptPreset(id){return promptPresets().select(id);},
  async deletePromptPreset(id){return promptPresets().remove(id);},
  async savePromptPreferences(patch){return promptPresets().savePreferences(patch);},
  async getTtsState(){
    const state=await tts().readState();
    const health=await tts().checkHealth(state.serverUrl);
    return {
      ...state,
      health,
      presets:state.presets.map(p=>({...p,previewUrl:mediaUrl(p.audioPath)})),
    };
  },
  async saveTtsSettings(patch){
    await tts().saveSettings(patch);
    return calls.getTtsState();
  },
  async pickReferenceAudio(input={}){
    let file=input.explicitPath;
    if(!file){
      const result=await dialog.showOpenDialog(win,{title:'选择用于声音克隆的参考音频',properties:['openFile'],filters:[{name:'音频文件',extensions:engine.AUDIO.map(e=>e.slice(1))}]});
      if(result.canceled)return null;
      file=result.filePaths[0];
    }
    await tts().addPreset({name:input.name,sourceFile:file});
    return calls.getTtsState();
  },
  async removeTtsPreset(id){
    await tts().removePreset(id);
    return calls.getTtsState();
  },
  async ttsHealth(url){return tts().checkHealth(url);},
  async startTtsServer(){return toolTask('正在启动本机 IndexTTS 语音服务',task=>tts().startServer(task));},
  async stopTtsServer(){return tts().stopServer();},
  async saveScriptText(project,text,name='创作文案.txt'){
    const p=engine.validateProject(project);
    const clean=String(text||'').trim();
    if(!clean)throw new Error('文案内容不能为空。');
    await fs.mkdir(scriptsDir(),{recursive:true});
    const outFile=path.join(scriptsDir(),`文案-${Date.now()}.txt`);
    await fs.writeFile(outFile,clean,'utf8');
    p.script={path:outFile,name:String(name||'创作文案.txt').slice(0,80),text:clean};
    return hydrate(p);
  },
  async archiveToRecent(project,existingPath,unsavedScript=''){
    let p=engine.validateProject(project);
    if(runningTasks.has(p.id)||projectSnapshots.has(p.id)){
      p=mergeLiveSnapshot(p);
    }
    const cleanUnsaved=String(unsavedScript||'').trim();
    if(cleanUnsaved&&(!p.script||p.script.text!==cleanUnsaved)){
      await fs.mkdir(scriptsDir(),{recursive:true});
      const outFile=path.join(scriptsDir(),`文案-${Date.now()}.txt`);
      await fs.writeFile(outFile,cleanUnsaved,'utf8');
      p.script={path:outFile,name:p.script?.name||`${p.source?path.parse(p.source.name).name:'创作'}-文案.txt`,text:cleanUnsaved};
    }
    if(!p.source&&!p.voice&&!p.script&&!p.clips.length&&!p.agentMessages?.length)return {archived:false};
    let target=existingPath||runningTasks.get(p.id)?.path||taskStates.get(p.id)?.path||projectSnapshots.get(p.id)?.path||'';
    if(!target||typeof target!=='string'||!path.isAbsolute(target)||path.extname(target).toLowerCase()!=='.yingxu'){
      const outProjects=projectsDir();await fs.mkdir(outProjects,{recursive:true});
      const safeName=String(p.name||'未命名项目').replace(/[<>:"/\\|?*]/g,'_').slice(0,60)||'未命名项目';
      target=path.join(outProjects,`${safeName}-${Date.now()}.yingxu`);
    }
    if(runningTasks.has(p.id))runningTasks.get(p.id).path=target;
    if(taskStates.has(p.id)){taskStates.get(p.id).path=target;publishTasksState();}
    projectSnapshots.set(p.id,{project:p,path:target,updatedAt:Date.now()});
    await writeProjectFileSerialized(p,target);
    await remember(target,p.name,p.id,{exportPath:p.lastExport?.path,exportName:p.lastExport?.name});
    return {archived:true,path:target};
  },
  async autoSaveAndClose(project,existingPath,unsavedScript=''){
    try{await calls.archiveToRecent(project,existingPath,unsavedScript);}catch{}
    dirty=false;closeApproved=true;
    if(win&&!win.isDestroyed())win.close();
    return true;
  },
  async exportScriptFile(text,suggestedName='解说文案.txt'){
    const clean=String(text||'').trim();
    if(!clean)throw new Error('没有可导出的文案内容。');
    const r=await dialog.showSaveDialog(win,{title:'导出解说文案',defaultPath:path.join(app.getPath('documents'),suggestedName),filters:[{name:'文本文件',extensions:['txt']}]});
    if(r.canceled)return null;
    await fs.writeFile(r.filePath,clean,'utf8');
    return r.filePath;
  },
  async analyzeAgentPlot(project,{title='',model='small',device='auto',modelName='',backgroundNotes}={}){
    const p=engine.validateProject(project);
    if(typeof backgroundNotes==='string')p.backgroundNotes=backgroundNotes.trim().slice(0,12000)||undefined;
    const sources=normalizeSourceListForProject(p);
    if(!sources.length)throw new Error('请先在左侧「灵感」页面上传或导入原片。');
    return toolTask('影视解说 · 剧情理解',async task=>{
      const chosen=String(modelName||'').trim();
      const config=chosen?await modelSettings().privateChatSettings(chosen):await modelSettings().privateSettings();
      if(!config.baseUrl||!config.model)throw new Error('请先配置文本模型服务地址和名称。');
      await prepareStoryRanges(p,task);
      await ensureSourcesTranscribed(p,{model,device,task,progressStart:0,progressSpan:0.48,syncAfter:true});
      const subtitles=narratoWriter.sourceSubtitle(projectSources(p),p.analysis);
      const name=String(title||path.parse(sources[0].name).name).trim();
      const text=await narratoWriter.analyzePlot({subtitles,title:name,backgroundNotes:p.backgroundNotes||'',config,signal:task.signal,onProgress:ev=>task.onProgress({...ev,progress:0.48+(ev.progress||0)*0.52})});
      p.narrationAnalysis={text,key:subtitles.key,title:name,backgroundNotes:p.backgroundNotes||'',subtitleCount:subtitles.count,createdAt:Date.now()};
      await task.syncProject(p,{emitPatch:false});
      return {plot:text,plotKey:subtitles.key,subtitleCount:subtitles.count,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async generateAgentScript(project,{prompt='',wordCount='',title='',genre='剧情/情感',customGenre='',language='简体中文（中国）',openingRule='',originalSoundRatio='auto',plotAnalysis='',plotKey='',model='small',device='auto',modelName='',backgroundNotes}={}){
    let p=engine.validateProject(project);
    const ratio=narratoWriter.normalizeOriginalSoundRatio(originalSoundRatio);
    if(typeof backgroundNotes==='string')p.backgroundNotes=backgroundNotes.trim().slice(0,12000)||undefined;
    const sources=normalizeSourceListForProject(p);
    if(!sources.length)throw new Error('请先在左侧「灵感」页面上传或导入原片。');
    return toolTask('影视解说 · 自动创作文案',async task=>{
      const chosen=String(modelName||'').trim();
      const config=chosen?await modelSettings().privateChatSettings(chosen):await modelSettings().privateSettings();
      if(!config.baseUrl||!config.model)throw new Error('请先配置文本模型服务地址和名称。');
      await prepareStoryRanges(p,task);
      await ensureSourcesTranscribed(p,{model,device,task,progressStart:0,progressSpan:0.28,syncAfter:true});
      const subtitles=narratoWriter.sourceSubtitle(projectSources(p),p.analysis);
      const name=String(title||path.parse(sources[0].name).name).trim();
      if(String(plotAnalysis||'').trim()&&plotKey!==subtitles.key)throw new Error('原片字幕已变化，请重新分析剧情后再生成文案。');
      let plot=String(plotAnalysis||'').trim();
      if(!plot&&p.narrationAnalysis?.key===subtitles.key&&p.narrationAnalysis.title===name&&p.narrationAnalysis.backgroundNotes===(p.backgroundNotes||''))plot=p.narrationAnalysis.text;
      if(!plot)plot=await narratoWriter.analyzePlot({subtitles,title:name,backgroundNotes:p.backgroundNotes||'',config,signal:task.signal,onProgress:ev=>task.onProgress({...ev,progress:0.28+(ev.progress||0)*0.34})});
      p.narrationAnalysis={text:plot,key:subtitles.key,title:name,backgroundNotes:p.backgroundNotes||'',subtitleCount:subtitles.count,createdAt:Date.now()};
      await task.syncProject(p);
      const text=await narratoWriter.generateCopy({subtitles,plot,title:name,genre,customGenre,language,openingRule,originalSoundRatio:ratio,userPrompt:prompt,wordCount,config,signal:task.signal,onProgress:ev=>task.onProgress({...ev,progress:0.62+(ev.progress||0)*0.38})});
      await fs.mkdir(scriptsDir(),{recursive:true});
      const outFile=path.join(scriptsDir(),`创作文案-${Date.now()}.txt`);
      await fs.writeFile(outFile,text,'utf8');
      p.script={path:outFile,name:`${path.parse(p.source.name).name}-创作文案.txt`,text};
      p.narrationOriginalSoundRatio=ratio;
      await task.syncProject(p,{emitPatch:false});
      return {text,mode:'subtitle-narrato',plot,plotKey:subtitles.key,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async indexAgentSource(project,{recognizeFirst=true,force=false,model='small',device='auto',backgroundNotes,indexMode='fine'}={}){
    let p=engine.validateProject(project);
    if(typeof backgroundNotes==='string')p.backgroundNotes=backgroundNotes.trim().slice(0,12000)||undefined;
    const sources=normalizeSourceListForProject(p);
    if(!sources.length)throw new Error('请先上传或导入原片。');
    return toolTask(sources.length>1?`正在为 ${sources.length} 个原片建立对话索引`:'正在为原片建立对话索引',async task=>{
      const config=await modelSettings().privateSettings();
      if(!config.baseUrl||!config.model)throw new Error('请先在「模型配置」填写并保存模型服务地址与名称。');
      let asrWeight=0;
      if(recognizeFirst){
        const needAny=sources.some((src,i)=>{const a=findSourceAnalysis(p,src,i);return !a||!a.segments?.some(s=>s.words?.length)||a.asrVersion!==automation.ASR_VERSION;});
        if(needAny)asrWeight=0.28;
        await ensureSourcesTranscribed(p,{model,device,task,progressStart:0,progressSpan:asrWeight||0.28,syncAfter:true});
      }
      const sourceIndex=await scriptWriter.indexSources({
        source:p.source,
        sources,
        analysis:p.analysis?.source,
        analysesByPath:p.analysis?.sources,
        backgroundNotes:p.backgroundNotes||'',
        config,
        cacheDir:analysisCache(),
        ffmpeg:engine.findTool('ffmpeg'),
        force,
        indexMode:editingModes.indexMode(indexMode),
        signal:task.signal,
        onProgress:ev=>task.onProgress({...ev,progress:asrWeight+(ev.progress||0)*(1-asrWeight)}),
      });
      p.analysis={...p.analysis,sourceIndex};
      await task.syncProject(p,{emitPatch:false});
      return {sourceIndex,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async chatAgentScript(project,{messages=[],prompt='',wordCount='',modelTarget='chat',modelName='',backgroundNotes}={}){
    let p=engine.validateProject(project);
    if(typeof backgroundNotes==='string')p.backgroundNotes=backgroundNotes.trim().slice(0,12000)||undefined;
    const sources=normalizeSourceListForProject(p);
    if(!sources.length)throw new Error('请先上传或导入原片。');
    return toolTask('AI 正在基于原片索引回复',async task=>{
      const chosen=String(modelName||'').trim();
      const config=chosen?await modelSettings().privateChatSettings(chosen):(modelTarget==='main'?await modelSettings().privateSettings():await modelSettings().privateChatSettings());
      if(!config.baseUrl||!config.model)throw new Error('请先在「模型配置」填写并保存模型服务地址与名称。');
      const res=await scriptWriter.chatWithIndex({
        source:p.source,
        sources,
        analysis:p.analysis?.source,
        analysesByPath:p.analysis?.sources,
        sourceIndex:p.analysis?.sourceIndex,
        backgroundNotes:p.backgroundNotes||'',
        config,
        userPrompt:prompt,
        wordCount,
        messages,
        signal:task.signal,
        onProgress:task.onProgress,
      });
      const nextMessages=[
        ...messages.filter(m=>m&&(m.role==='user'||m.role==='assistant')&&typeof m.content==='string'&&m.content.trim()),
        {id:engine.id(),role:'assistant',content:res.reply,createdAt:Date.now()},
      ];
      p.agentMessages=nextMessages;
      await task.syncProject(p,{emitPatch:false});
      return {reply:res.reply,truncated:Boolean(res.truncated),finishReason:res.finishReason||'',project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async clearAgentChat(project){
    const p=engine.validateProject(project);
    p.agentMessages=[];
    return hydrate(p);
  },
  async synthesizeVoiceover(project,{scriptText,presetId,speed,volume,inferMode}={}){
    let p=engine.validateProject(project);
    const text=String(scriptText||p.script?.text||'').trim();
    if(!text)throw new Error('请先输入或创作解说文案。');
    return toolTask('正在用克隆音色生成配音',async task=>{
      if(scriptText&&scriptText!==p.script?.text){
        await fs.mkdir(scriptsDir(),{recursive:true});
        const scriptFile=path.join(scriptsDir(),`文案-${Date.now()}.txt`);
        await fs.writeFile(scriptFile,text,'utf8');
        p.script={path:scriptFile,name:p.script?.name||'创作文案.txt',text};
      }
      const out=await runOnLocalGpu(
        ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地语音合成…'}),
        ()=>tts().synthesizeVoiceover({scriptText:text,presetId,speed,volume,inferMode,autoStart:true,signal:task.signal,onProgress:task.onProgress})
      );
      p.voice=await engine.probe(out.path);
      if(p.analysis)p.analysis.voice=null;
      delete p.matches;
      if(['source','mute'].includes(p.settings.audio))p.settings={...p.settings,audio:'story'};
      await task.syncProject(p,{emitPatch:false});
      return {synthesized:out,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async oneClickAgentMatch(project,{scriptText,useExistingVoice=false,ttsOptions={},matchOptions={}}={}){
    let p=engine.validateProject(project);
    if(!p.source)throw new Error('请先上传或导入原片。');
    const text=String(scriptText||p.script?.text||'').trim();
    if(!text)throw new Error('请先创作或填入解说文案。');
    return toolTask('一键配音并匹配画面',async task=>{
      await prepareStoryRanges(p,task);
      await fs.mkdir(scriptsDir(),{recursive:true});
      const scriptFile=path.join(scriptsDir(),`创作文案-${Date.now()}.txt`);
      await fs.writeFile(scriptFile,text,'utf8');
      p.script={path:scriptFile,name:p.script?.name||`${path.parse(p.source.name).name}-创作文案.txt`,text};
      const scriptKey=`${text.length}:${text.slice(0,40)}:${text.slice(-40)}`;

      let progressOffset=0;
      if(!useExistingVoice||!p.voice){
        const synth=await runOnLocalGpu(
          ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地声音克隆…'}),
          ()=>tts().synthesizeVoiceover({
            scriptText:text,
            presetId:ttsOptions.presetId,
            speed:ttsOptions.speed,
            volume:ttsOptions.volume,
            inferMode:ttsOptions.inferMode,
            autoStart:true,
            signal:task.signal,
            onProgress:ev=>task.onProgress({...ev,progress:(ev.progress||0)*0.36,label:`克隆配音：${ev.label}`}),
          })
        );
        p.voice={...(await engine.probe(synth.path)),scriptKey};
        if(p.analysis)p.analysis.voice=null;
        delete p.matches;
        if(['source','mute'].includes(p.settings.audio))p.settings={...p.settings,audio:'story'};
        await task.syncProject(p);
        progressOffset=0.36;
      }

      const config=matchOptions.useModel!==false?await modelSettings().privateSettings():null;
      const activeConfig=config?.baseUrl&&config?.model?config:null;
      const asrModel=matchOptions.model||'small';
      const asrDevice=matchOptions.device||'auto';

      await ensureSourcesTranscribed(p,{model:asrModel,device:asrDevice,task,progressStart:progressOffset,progressSpan:0.10,syncAfter:true});
      const voiceFp=await automation.fingerprint(p.voice.path);
      const needVoice=!p.analysis?.voice||p.analysis.voice.fingerprint!==voiceFp||p.analysis.voice.model!==asrModel||!p.analysis.voice.segments.some(s=>s.words?.length);
      if(needVoice){
        const analysis=await runOnLocalGpu(
          ()=>task.onProgress({progress:progressOffset+0.08,label:'等待其他项目完成本地识别（配音）…'}),
          ()=>automation.transcribe(p.voice,analysisCache(),{...task,model:asrModel,device:asrDevice,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
            onProgress:ev=>task.onProgress({...ev,progress:progressOffset+0.08+(ev.progress||0)*0.08,label:`配音识别：${ev.label}`})})
        );
        p.analysis={...p.analysis,voice:analysis};
        await task.syncProject(p);
      }

      const virtual=virtualizeProject(p),isMulti=virtual.isMulti,virtualProject=storyRange.matchingView(virtual.virtualProject);
      const mode=editingModes.editMode(matchOptions.editMode),useSubtitles=Boolean(activeConfig&&editingModes.subtitleMode(mode));
      let aiDialogueHits=null;
      if(activeConfig&&virtualProject.source?.hasAudio&&virtualProject.analysis?.source?.segments?.length){
        try{
          task.onProgress({progress:0.50,label:'正在定位原画对白时间锚点'});
          aiDialogueHits=await resolveDialogueAnchors(virtualProject,activeConfig,task,useSubtitles);
        }catch(error){if(task.signal.aborted)throw error;}
      }
      const result=await automation.autoTimeline(virtualProject,{
        ...task,
        plannedRowsFinal:useSubtitles,
        onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.40}),
        polish:activeConfig&&!useSubtitles?rows=>eventPlanner.polishTimelineRows(virtualProject,rows,activeConfig,path.join(analysisCache(),'continuity-review'),{...task,editMode:mode,onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.40})}):null,
        verifyFinal:activeConfig&&!useSubtitles?(timeline,rows)=>eventPlanner.reviewFinalTimeline(virtualProject,timeline,rows,activeConfig,path.join(analysisCache(),'final-shot-review'),{...task,onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.40})}):null,
        arrange:useSubtitles?rows=>subtitlePlanner.planRows(virtualProject,rows,activeConfig,analysisCache(),{...task,mode,aiDialogueHits,onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.36})}):activeConfig?rows=>eventPlanner.planRows(virtualProject,rows,activeConfig,analysisCache(),{
          ...task,
          concurrency:2,
          aiDialogueHits,
          indexMode:editingModes.indexMode(matchOptions.indexMode),
          editMode:mode,
          modelsDir:modelsDir(),
          bundledModelsDir:bundledModelsDir(),
          onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.36}),
        }):null,
      });
      if(aiDialogueHits?.size&&result.originalDialogue?.skipped>0){
        try{
          const recovered=require('./original-dialogue.cjs').restoreDialogue(result.project,aiDialogueHits);
          result.project=recovered.project;
          result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
        }catch{}
      }else if(!useSubtitles&&activeConfig&&result.originalDialogue?.skipped>0){
        try{
          task.onProgress({progress:0.90,label:'正在用模型补检未命中的原画对白'});
          const recovered=await require('./original-dialogue.cjs').restoreDialogueWithModel(result.project,automation.chat,activeConfig,{signal:task.signal});
          result.project=recovered.project;
          result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
        }catch(error){if(task.signal.aborted)throw error;}
      }
      result.project=engine.validateProject(isMulti?demapVirtualResult(p,result.project):{...result.project,analysis:p.analysis});
      enforceStoryRanges(result);
      await guardMatchedProject(result,task,.92,.94);
      task.onProgress({progress:0.94,label:'生成时间线和镜头缩略图'});
      result.project=await hydrate(result.project,{signal:task.signal});
      if(task.signal.aborted)throw new Error('已取消任务');
      const existingPath=runningTasks.get(result.project.id)?.path;
      const outProjects=projectsDir();await fs.mkdir(outProjects,{recursive:true});
      result.recoveryPath=existingPath||path.join(outProjects,`自动匹配-${Date.now()}.yingxu`);
      task.bindPath(result.recoveryPath);
      await writeProjectFileSerialized(result.project,result.recoveryPath);
      await remember(result.recoveryPath,result.project.name,result.project.id,{exportPath:result.project.lastExport?.path,exportName:result.project.lastExport?.name});
      await task.syncProject(result.project,{emitPatch:false});
      return result;
    },{projectId:p.id,projectName:p.name});
  },
  async registerDraft(folder){
    if(typeof folder!=='string'||!path.isAbsolute(folder))throw new Error('草稿路径无效。');
    const state=jianying.detectJianyingProcesses(jianying.tasklist());
    if(state.running)throw new Error(state.reason);
    const registry=path.join(process.env.LOCALAPPDATA||path.join(app.getPath('home'),'AppData/Local'),'JianyingPro/User Data/Projects/com.lveditor.draft/root_meta_info.json');
    await automation.registerDraft(folder,registry);
    try{await automation.registerDraft(folder,path.join(path.dirname(folder),'root_meta_info.json'));}catch{}
    return {registered:true};
  },
  async exportDraft(project,draftName=''){
    const p=engine.validateProject(project);if(!p.clips.length)throw new Error('请先添加画面片段。');
    if(['voice','story'].includes(p.settings.audio)&&!p.voice)throw new Error('请先导入配音。');
    const cleanDraftName=String(draftName||'').trim();
    return toolTask('正在导出到剪映',options=>jianying.exportToJianying({
      localAppData:process.env.LOCALAPPDATA||path.join(app.getPath('home'),'AppData/Local'),
      generate:folder=>automation.worker({action:'draft',project:require('./continuous-export.cjs').assignDraftRunIds(p),folder,draftName:cleanDraftName,ffmpeg:engine.findTool('ffmpeg')},options),
      register:automation.registerDraft,
    }),{projectId:p.id,projectName:p.name});
  },
  async finishClose(){dirty=false;closeApproved=true;win.close();return true;},
  async environment(){let available=true;try{engine.findTool('ffmpeg');engine.findTool('ffprobe');}catch{available=false;}return{ffmpeg:available,version:app.getVersion(),projectDir:projectsDir(),exportDir:exportsDir()};},
  async bootstrap(){
    return {project:engine.freshProject(),path:null};
  },
  async demo(){
    const p=await engine.importFolder('D:/海棠依旧/第5集');
    p.name='海棠依旧 · 第5集';p.demo=true;
    p.clips=[{id:engine.id(),start:2141.6,end:2146.25,label:'开场 · 一身军装'},
      {id:engine.id(),start:2155,end:2162.86,label:'人物反应'},
      {id:engine.id(),start:392,end:397.62,label:'西花厅 · 赴宴'}];
    const hydrated=await hydrate(p);hydrated.demo=true;return hydrated;
  },
  async newProject(){return engine.freshProject();},
  async recentProjects(){
    const items=await recent().list();
    return items.map(item=>{
      const normPath=path.normalize(item.path).toLowerCase();
      let task=item.projectId?taskStates.get(item.projectId):null;
      if(!task){
        for(const t of taskStates.values()){
          if(t.path&&path.normalize(t.path).toLowerCase()===normPath){task=t;break;}
        }
      }
      return {...item,task:task||null};
    });
  },
  async removeRecentProject(file){await recent().remove(file);return calls.recentProjects();},
  async clearRecentProjects(){await recent().clear();return [];},
  async openRecentProject(file){
    if(exportController)throw new Error('请先等待视频导出完成，或取消导出。');
    const item=(await recent().list()).find(item=>item.path===file);
    if(!item)throw new Error('该项目已从最近列表移除，请使用“打开项目”重新选择。');
    if(!item.available)throw new Error('项目文件已移动或删除，请使用“打开项目”选择新的位置。');
    let rawProject=await engine.loadProject(item.path);
    const snap=projectSnapshots.get(rawProject.id);
    if(snap&&(runningTasks.has(rawProject.id)||snap.updatedAt>=(Date.parse(rawProject.savedAt||'')||0))){
      rawProject=snap.project;
    }
    if(runningTasks.has(rawProject.id))runningTasks.get(rawProject.id).path=item.path;
    if(taskStates.has(rawProject.id)){taskStates.get(rawProject.id).path=item.path;publishTasksState();}
    const project=await hydrate(rawProject);
    await remember(item.path,project.name,project.id,{exportPath:project.lastExport?.path,exportName:project.lastExport?.name});
    return {project,path:item.path,task:taskStates.get(project.id)||null};
  },
  async importFolder(){const r=await dialog.showOpenDialog(win,{title:'选择原片、文案和配音所在的文件夹',properties:['openDirectory']});return r.canceled?null:hydrate(await engine.importFolder(r.filePaths[0]));},
  async addSources(current,explicitPaths){
    let files=Array.isArray(explicitPaths)?explicitPaths.filter(Boolean):(typeof explicitPaths==='string'&&explicitPaths?[explicitPaths]:null);
    if(!files?.length){
      const result=await dialog.showOpenDialog(win,{title:'上传或添加原片视频（可多选）',properties:['openFile','multiSelections'],filters:[{name:'视频文件',extensions:engine.VIDEO.map(e=>e.slice(1))}]});
      if(result.canceled||!result.filePaths?.length)return null;
      files=result.filePaths;
    }
    for(const file of files){
      if(!engine.VIDEO.includes(path.extname(file).toLowerCase()))throw new Error(`不支持此视频格式：${path.basename(file)}`);
    }
    const p=engine.validateProject(current);
    const existing=normalizeSourceListForProject(p);
    let added=0;
    for(const file of files){
      if(existing.some(s=>samePath(s.path,file)))continue;
      if(existing.length>=100)throw new Error('最多支持上传 100 个原片视频。');
      const probed=await engine.probe(file);
      if(probed.kind!=='video')throw new Error('请选择视频文件。');
      existing.push(probed);
      added++;
    }
    if(!added)return hydrate(p);
    p.sources=existing;
    p.source=existing[0]||null;
    delete p.matches;
    if(!p.clips.length&&p.source){
      p.clips=[{id:engine.id(),start:0,end:Math.min(15,p.source.duration),label:'片段 01',...(p.sources.length>1?{sourcePath:p.source.path}:{})}];
    }
    if(p.name==='未命名项目'&&p.source)p.name=path.parse(p.source.name).name+(p.sources.length>1?` 等${p.sources.length}片`:'');
    return hydrate(p);
  },
  async addSourceFolder(current,explicitFolder){
    let folder=typeof explicitFolder==='string'&&explicitFolder?explicitFolder:null;
    if(!folder){
      const result=await dialog.showOpenDialog(win,{title:'选择包含多个原片视频的文件夹（按集数顺序导入）',properties:['openDirectory']});
      if(result.canceled||!result.filePaths?.[0])return null;
      folder=result.filePaths[0];
    }
    const entries=(await fs.readdir(folder,{withFileTypes:true})).filter(d=>d.isFile()&&!d.name.startsWith('~$')&&!d.name.startsWith('.'));
    const videoFiles=entries
      .map(d=>path.join(folder,d.name))
      .filter(f=>engine.VIDEO.includes(path.extname(f).toLowerCase()))
      .sort((a,b)=>path.basename(a).localeCompare(path.basename(b),'zh-Hans-CN',{numeric:true}));
    if(!videoFiles.length)throw new Error('所选文件夹中没有找到支持的视频文件。');
    const p=engine.validateProject(current);
    const existing=normalizeSourceListForProject(p);
    const pending=videoFiles.filter(f=>!existing.some(s=>samePath(s.path,f))).slice(0,Math.max(0,100-existing.length));
    if(!pending.length)return hydrate(p);
    const probed=await concurrent(pending,async f=>{
      const info=await engine.probe(f);
      if(info.kind!=='video')return null;
      return info;
    },{state:{limit:6},maxWorkers:6});
    for(const item of probed)if(item)existing.push(item);
    p.sources=existing;
    p.source=existing[0]||null;
    delete p.matches;
    if(!p.clips.length&&p.source){
      p.clips=[{id:engine.id(),start:0,end:Math.min(15,p.source.duration),label:'片段 01',...(p.sources.length>1?{sourcePath:p.source.path}:{})}];
    }
    if(p.name==='未命名项目'&&p.source)p.name=path.basename(folder);
    return hydrate(p);
  },
  async removeSource(current,targetPath){
    const p=engine.validateProject(current);
    const remaining=normalizeSourceListForProject(p).filter(s=>!samePath(s.path,targetPath));
    p.sources=remaining;
    p.source=remaining[0]||null;
    p.clips=p.clips.filter(c=>c.sourcePath?!samePath(c.sourcePath,targetPath):Boolean(p.source));
    delete p.matches;
    if(p.analysis?.sources){
      p.analysis.sources=p.analysis.sources.filter(a=>!samePath(a.path,targetPath));
    }
    if(p.analysis?.sourceIndex?.sources){
      const kept=p.analysis.sourceIndex.sources.filter(s=>!samePath(s.path,targetPath));
      if(kept.length){
        p.analysis.sourceIndex={
          ...p.analysis.sourceIndex,
          sources:kept,
          chapters:kept.flatMap((s,idx)=>(s.chapters||[]).map(c=>({...c,sourceIndex:idx,sourcePath:s.path,sourceName:s.name}))),
        };
      }else{
        delete p.analysis.sourceIndex;
      }
    }
    if(!p.clips.length&&p.source){
      p.clips=[{id:engine.id(),start:0,end:Math.min(15,p.source.duration),label:'片段 01',...(p.sources.length>1?{sourcePath:p.source.path}:{})}];
    }
    return hydrate(p);
  },
  async reorderSource(current,fromIndex,toIndex){
    const p=engine.validateProject(current);
    const list=[...normalizeSourceListForProject(p)];
    if(fromIndex<0||fromIndex>=list.length||toIndex<0||toIndex>=list.length||fromIndex===toIndex)return hydrate(p);
    const [item]=list.splice(fromIndex,1);
    list.splice(toIndex,0,item);
    p.sources=list;
    p.source=list[0]||null;
    delete p.matches;
    if(p.analysis?.sourceIndex?.sources){
      const reordered=list.map(s=>p.analysis.sourceIndex.sources.find(item=>samePath(item.path,s.path))).filter(Boolean);
      if(reordered.length){
        p.analysis.sourceIndex={
          ...p.analysis.sourceIndex,
          sources:reordered,
          chapters:reordered.flatMap((s,idx)=>(s.chapters||[]).map(c=>({...c,sourceIndex:idx,sourcePath:s.path,sourceName:s.name}))),
        };
      }
    }
    return hydrate(p);
  },
  async importFile(kind,current,explicitPath){
    if(kind==='source')return calls.addSources(current,explicitPath);
    if(!['voice','script'].includes(kind))throw new Error('不支持的素材类型。');
    const extensions=kind==='voice'?engine.AUDIO:engine.TEXT;
    let file=explicitPath;
    if(!file){const result=await dialog.showOpenDialog(win,{title:{voice:'选择配音',script:'选择文案'}[kind],properties:['openFile'],filters:[{name:'支持的文件',extensions:extensions.map(e=>e.slice(1))}]});if(result.canceled)return null;file=result.filePaths[0];}
    if(!extensions.includes(path.extname(file).toLowerCase()))throw new Error('不支持此文件格式。');
    const p=engine.validateProject(current);
    if(p.analysis&&kind==='voice')p.analysis.voice=null;
    delete p.matches;
    if(kind==='script')p.script=await engine.readScript(file);
    else p[kind]=await engine.probe(file);
    return hydrate(p);
  },
  async save(project,file){
    const p=engine.validateProject(project);
    if(!file){await fs.mkdir(projectsDir(),{recursive:true});const r=await dialog.showSaveDialog(win,{title:'保存映序项目',defaultPath:path.join(projectsDir(),p.name.replace(/[<>:"/\\|?*]/g,'_')+'.yingxu'),filters:[{name:'映序项目',extensions:['yingxu']}]});if(r.canceled)return null;file=r.filePath;}
    if(!path.isAbsolute(file)||path.extname(file)!=='.yingxu')throw new Error('请选择 .yingxu 项目文件。');
    const result=await writeProjectFileSerialized(p,file);
    if(runningTasks.has(p.id))runningTasks.get(p.id).path=file;
    if(taskStates.has(p.id)){taskStates.get(p.id).path=file;publishTasksState();}
    projectSnapshots.set(p.id,{project:p,path:file,updatedAt:Date.now()});
    await remember(file,p.name,p.id,{exportPath:p.lastExport?.path,exportName:p.lastExport?.name});dirty=false;return result;
  },
  async open(){const r=await dialog.showOpenDialog(win,{title:'打开映序项目',properties:['openFile'],filters:[{name:'映序项目',extensions:['yingxu']}]});if(r.canceled)return null;const file=r.filePaths[0];const project=await hydrate(await engine.loadProject(file));await remember(file,project.name,project.id,{exportPath:project.lastExport?.path,exportName:project.lastExport?.name});return {project,path:file,task:taskStates.get(project.id)||null};},
  async export(project,existingPath=''){
    if(exportController||toolController)throw new Error('已有任务正在运行。');
    const p=engine.validateProject(project);
    if(!p.clips.length)throw new Error('请先添加画面片段。');
    const outDir=exportsDir();
    await fs.mkdir(outDir,{recursive:true});
    const safeName=String(p.name||'成片').replace(/[<>:"/\\|?*]/g,'_').trim().slice(0,60)||'成片';
    const d=new Date();
    const stamp=`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}_${String(d.getHours()).padStart(2,'0')}${String(d.getMinutes()).padStart(2,'0')}${String(d.getSeconds()).padStart(2,'0')}`;
    let output=path.join(outDir,`${safeName}_${stamp}.mp4`);
    let suffix=2;
    while(fsSync.existsSync(output)||projectSources(p).some(s=>path.resolve(output).toLowerCase()===path.resolve(s.path).toLowerCase())){
      output=path.join(outDir,`${safeName}_${stamp}_${suffix++}.mp4`);
    }
    exportController=new AbortController();
    try{
      const exported=await engine.exportVideo(p,output,{signal:exportController.signal,onProgress:data=>{if(!win.isDestroyed())win.webContents.send('yingxu:progress',data);}});
      const stat=await fs.stat(output).catch(()=>null);
      const exportEntry={
        path:output,
        name:path.basename(output),
        duration:exported.duration,
        width:exported.width,
        height:exported.height,
        size:stat?.size||0,
        exportedAt:new Date().toISOString(),
      };
      p.lastExport=exportEntry;
      p.exports=[exportEntry,...(p.exports||[]).filter(e=>!samePath(e.path,output))].slice(0,10);
      const saved=await calls.archiveToRecent(p,existingPath);
      dirty=false;
      const hydrated=await hydrate(p);
      return {...exported,project:hydrated,projectPath:saved?.path||existingPath||''};
    }finally{exportController=null;}
  },
  async cancelExport(){exportController?.abort();return true;},
  async reveal(file){if(typeof file!=='string'||!path.isAbsolute(file))throw new Error('路径无效。');shell.showItemInFolder(file);},
  async getUpdateState(){return updateState;},
  async checkUpdates(){
    const updater=ensureUpdater();
    if(updater){
      try{await updater.checkForUpdates();return updateState;}
      catch(err){return setUpdateState({status:'error',message:`检查更新失败：${err?.message||'网络异常'}`});}
    }
    setUpdateState({status:'checking',progress:0,message:'正在连接 GitHub 检查最新版本…'});
    try{
      const ymlRes=await fetch('https://github.com/oyxl716-lgtm/yingxu/releases/latest/download/latest.yml',{headers:{'User-Agent':'yingxu-desktop'},signal:AbortSignal.timeout(12000)});
      let latest='',releaseUrl=UPDATE_REPO;
      if(ymlRes.ok){
        const text=await ymlRes.text();
        latest=/^version:\s*([^\s#]+)/m.exec(text)?.[1]?.replace(/^v/i,'')||'';
        if(latest)releaseUrl=`https://github.com/oyxl716-lgtm/yingxu/releases/tag/v${latest}`;
      }else if(ymlRes.status===404){
        const tagRes=await fetch('https://github.com/oyxl716-lgtm/yingxu/releases/latest',{headers:{'User-Agent':'yingxu-desktop'},redirect:'manual',signal:AbortSignal.timeout(12000)});
        const loc=tagRes.headers.get('location')||'';
        const match=/\/releases\/tag\/v?([^/?#]+)/i.exec(loc);
        if(match){latest=match[1];releaseUrl=loc.startsWith('http')?loc:`https://github.com${loc}`;}
        else if(tagRes.status===200||tagRes.status===404){
          return setUpdateState({status:'latest',latestVersion:app.getVersion(),manualOnly:true,message:`GitHub 仓库暂无已发布版本，当前 v${app.getVersion()} 已是最新。`});
        }else throw new Error(`HTTP ${tagRes.status}`);
      }else throw new Error(`HTTP ${ymlRes.status}`);
      if(latest&&compareVersions(latest,app.getVersion())>0){
        return setUpdateState({status:'available',latestVersion:latest,manualOnly:true,releaseUrl,message:`发现新版本 v${latest}，点击打开 GitHub 下载新版安装包。`});
      }
      return setUpdateState({status:'latest',latestVersion:latest||app.getVersion(),manualOnly:true,message:`当前 v${app.getVersion()} 已是最新版本。`});
    }catch(err){
      return setUpdateState({status:'error',message:`无法连接 GitHub 检查更新：${err?.message||'网络异常'}`});
    }
  },
  async downloadUpdate(){
    const updater=ensureUpdater();
    if(updater&&!updateState.manualOnly){
      setUpdateState({status:'downloading',progress:0,message:'正在准备下载更新…'});
      await updater.downloadUpdate();
      return updateState;
    }
    await shell.openExternal(updateState.releaseUrl||UPDATE_REPO);
    return updateState;
  },
  async installUpdate(){
    const updater=ensureUpdater();
    if(!updater)throw new Error('请从安装包版运行自动安装。');
    closeApproved=true;
    updater.quitAndInstall();
    return true;
  },
};

async function createWindow(){
  protocol.handle('yingxu-media',async request=>{
    const key=new URL(request.url).pathname.slice(1),file=mediaPaths.get(key);
    if(!file)return new Response('Not found',{status:404});
    try{
      const stat=await fs.stat(file),range=request.headers.get('Range');
      const ext=path.extname(file).toLowerCase();
      const mime={'.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.mkv':'video/x-matroska','.wav':'audio/wav','.mp3':'audio/mpeg','.m4a':'audio/mp4','.jpg':'image/jpeg','.png':'image/png'}[ext]||'application/octet-stream';
      let start=0,end=stat.size-1,status=200;
      if(range){const match=/^bytes=(\d+)-(\d*)$/.exec(range);if(!match)return new Response(null,{status:416});start=Number(match[1]);end=match[2]?Math.min(end,Number(match[2])):end;status=206;if(start>end||start>=stat.size)return new Response(null,{status:416});}
      const headers={'Content-Type':mime,'Content-Length':String(end-start+1),'Accept-Ranges':'bytes','Cache-Control':'no-store'};
      if(status===206)headers['Content-Range']=`bytes ${start}-${end}/${stat.size}`;
      if(request.method==='HEAD')return new Response(null,{status,headers});
      const stream=createReadStream(file,{start,end});request.signal.addEventListener('abort',()=>stream.destroy(),{once:true});
      return new Response(Readable.toWeb(stream),{status,headers});
    }catch{return new Response('Media unavailable',{status:404});}
  });
  win=new BrowserWindow({width:1480,height:960,minWidth:1120,minHeight:760,backgroundColor:'#0b0c0f',title:'映序 · 影视解说工作台',
    icon:path.join(__dirname,'../assets/icon.ico'),autoHideMenuBar:true,
    webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  const menu=Menu.buildFromTemplate([{label:'项目',submenu:[{label:'新建项目',accelerator:'CmdOrCtrl+N',click:()=>win.webContents.send('yingxu:command','new')},{label:'打开项目',accelerator:'CmdOrCtrl+O',click:()=>win.webContents.send('yingxu:command','open')},{label:'最近项目',click:()=>win.webContents.send('yingxu:command','recent')},{label:'保存项目',accelerator:'CmdOrCtrl+S',click:()=>win.webContents.send('yingxu:command','save')},{type:'separator'},{role:'quit',label:'退出映序'}]},{label:'视图',submenu:[{role:'resetZoom',label:'实际大小'},{role:'togglefullscreen',label:'全屏'}]}]);
  Menu.setApplicationMenu(menu);
  ipcMain.handle('yingxu:call',async(event,name,...args)=>{
    if(event.sender!==win.webContents||!Object.hasOwn(calls,name))throw new Error('此操作不可用。');
    try{return {ok:true,value:await calls[name](...args)};}catch(error){return {ok:false,error:error.message};}
  });
  if(process.env.YINGXU_DEV_URL)await win.loadURL(process.env.YINGXU_DEV_URL);
  else await win.loadFile(path.join(__dirname,'../dist/index.html'));
  win.on('close',event=>{
    if(closeApproved)return;
    if(runningTasks.size>0){const result=dialog.showMessageBoxSync(win,{type:'question',buttons:['继续任务','取消全部任务并退出'],defaultId:0,cancelId:0,message:`还有 ${runningTasks.size} 个项目或工具任务正在后台运行，是否退出？`});if(result===0){event.preventDefault();return;}for(const entry of runningTasks.values())entry.controller.abort();}
    if(exportController){const result=dialog.showMessageBoxSync(win,{type:'question',buttons:['继续导出','取消导出并退出'],defaultId:0,cancelId:0,message:'视频正在导出，是否退出？'});if(result===0){event.preventDefault();return;}exportController.abort();}
    if(dirty){
      event.preventDefault();
      dirty=false;
      const timer=setTimeout(()=>{if(win&&!win.isDestroyed()){closeApproved=true;win.close();}},1800);
      win.webContents.once('destroyed',()=>clearTimeout(timer));
      win.webContents.send('yingxu:command','autoSaveAndClose');
      return;
    }
  });
}
if(!app.requestSingleInstanceLock())app.quit();
else{
  app.on('second-instance',()=>{if(win){if(win.isMinimized())win.restore();win.focus();}});
  app.whenReady().then(createWindow).catch(error=>{dialog.showErrorBox('映序启动失败',error.message);app.quit();});
}
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',()=>{ttsInstance?.stopServer().catch(()=>{});automation.closeSheetWorker?.();});
