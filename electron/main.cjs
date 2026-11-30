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
const {concurrent}=require('./concurrent.cjs');
const {settingsStore}=require('./model-settings.cjs');
const {recentProjects}=require('./recent-projects.cjs');
const {promptStore}=require('./prompt-presets.cjs');
const {ttsService}=require('./tts-service.cjs');
const scriptWriter=require('./script-writer.cjs');
const jianying=require('./jianying.cjs');

protocol.registerSchemesAsPrivileged([{scheme:'yingxu-media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
let win,exportController,toolStatus,dirty=false,closeApproved=false;
const modelSettings=()=>settingsStore(path.join(app.getPath('userData'),'model-settings.json'),safeStorage);
const promptPresets=()=>promptStore(path.join(app.getPath('userData'),'prompt-presets.json'));
let ttsInstance;
const tts=()=>ttsInstance??=ttsService({userDataDir:app.getPath('userData'),ffmpegPath:()=>engine.findTool('ffmpeg'),engine});
const scriptsDir=()=>path.join(app.getPath('userData'),'scripts');
const analysisCache=()=>path.join(app.getPath('userData'),'analysis');
const modelsDir=()=>path.join(app.getPath('userData'),'models');
const bundledModelsDir=()=>process.resourcesPath?path.join(process.resourcesPath,'models'):path.join(__dirname,'../build-resources/models');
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
    analysis:s.analysis||p.analysis,
    voice:s.voice||p.voice,
    script:s.script||p.script,
    matches:s.matches||p.matches,
    clips:s.clips?.length?s.clips:p.clips,
    agentMessages:s.agentMessages?.length?s.agentMessages:p.agentMessages,
    dialogueReport:s.dialogueReport||p.dialogueReport,
    settings:s.settings||p.settings,
  });
}
async function toolTask(label,fn,{projectId='',projectName='',projectPath=null}={}){
  const key=String(projectId||'__global__');
  if(runningTasks.has(key)){
    throw new Error(projectId?'当前项目已有任务正在运行，请等待完成或取消；你可以新建或切换其他项目同步运行。':'已有工具任务正在运行，请等待完成或取消。');
  }
  const controller=new AbortController();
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
      await remember(entry.path,clean.name,clean.id).catch(()=>{});
    }
    if(emitPatch&&win&&!win.isDestroyed()){
      win.webContents.send('yingxu:project-patch',await hydrate(clean));
    }
    return clean;
  };
  let taskFailed=false;
  try{
    return await fn({signal:controller.signal,onProgress,syncProject,bindPath:p=>{if(p){entry.path=p;taskStates.set(key,pubState());}}});
  }catch(err){
    taskFailed=true;
    entry.error=true;
    entry.label=err?.message||'任务执行失败';
    throw err;
  }finally{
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
const recent=()=>recentStore??=recentProjects(app.getPath('userData'));
const remember=async(file,name,projectId='')=>{
  await recent().remember(file,name,projectId);
  await fs.writeFile(path.join(app.getPath('userData'),'last-project.json'),JSON.stringify({path:file}));
};
function mediaUrl(file){const key=crypto.createHash('sha256').update(file).digest('hex');mediaPaths.set(key,file);return `yingxu-media://local/${key}`;}
async function hydrate(project,{signal}={}){
  const p=engine.validateProject(project);
  if(p.source){
    p.source=await engine.probe(p.source.path);
    p.source.url=mediaUrl(p.source.path);
    p.source.posterUrl=mediaUrl(await engine.poster(p.source,p.clips[0]?.start||0,cache(),signal));
    await concurrent(p.clips,async(clip,_i,taskSignal)=>{clip.posterUrl=mediaUrl(await engine.poster(p.source,clip.start,cache(),taskSignal));},{signal});
  }
  if(p.voice){p.voice=await engine.probe(p.voice.path);p.voice.url=mediaUrl(p.voice.path);p.voice.peaks=await engine.waveform(p.voice.path);}
  if(p.script) p.script=await engine.readScript(p.script.path);
  for(const kind of ['source','voice'])if(p[kind]){
    const fp=await automation.fingerprint(p[kind].path);
    const model=p.analysis?.[kind]?.model||'small';
    for(const file of [`asr-v${automation.ASR_VERSION}-${fp}-${model}.json`,`asr-${fp}-${model}.json`]){
      try{const cached=JSON.parse(await fs.readFile(path.join(analysisCache(),file),'utf8'));
        if(cached.fingerprint===fp&&cached.segments?.some(s=>s.words?.length)){
          if(!p.analysis?.[kind]||cached.asrVersion===automation.ASR_VERSION){p.analysis={...p.analysis,[kind]:automation.cleanTranscript(cached,p[kind])};}
          break;
        }
      }catch{}
    }
  }
  if(p.analysis)for(const kind of ['source','voice'])if(p.analysis[kind]&&p[kind]&&p.analysis[kind].fingerprint!==await automation.fingerprint(p[kind].path)){p.analysis[kind]=null;delete p.matches;}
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
      const analysis=await runOnLocalGpu(
        ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地识别…'}),
        ()=>automation.transcribe(p[kind],analysisCache(),{...task,model:options.model||'small',device:options.device||'auto',modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir()})
      );
      return analysis;
    },{projectId:p.id,projectName:p.name});
  },
  async match(project){
    const p=engine.validateProject(project);
    for(const kind of ['source','voice'])if(!p.analysis?.[kind]||p.analysis[kind].fingerprint!==await automation.fingerprint(p[kind].path))throw new Error('素材已变化，请重新识别原片和配音。');
    return automation.matchProject(p);
  },
  async autoMatch(project,options={}){
    let p=engine.validateProject(project);
    if(!p.source||!p.voice)throw new Error('请先导入原片和解说配音。');
    return toolTask('自动匹配画面',async task=>{
      const config=options.useModel?await modelSettings().privateSettings():null;
      if(options.useModel&&(!config.baseUrl||!config.model))throw new Error('请先保存模型配置，或关闭 AI 看图匹配。');
      for(const [i,kind] of ['source','voice'].entries()){
        const fp=await automation.fingerprint(p[kind].path);
        const needAsr=!p.analysis?.[kind]||p.analysis[kind].fingerprint!==fp||p.analysis[kind].model!==(options.model||'small')||!p.analysis[kind].segments.some(s=>s.words?.length)||(kind==='source'&&p.analysis[kind].asrVersion!==automation.ASR_VERSION);
        if(needAsr){
          const analysis=await runOnLocalGpu(
            ()=>task.onProgress({progress:i*.1,label:`等待其他项目完成本地识别（${kind==='source'?'原片':'配音'}）…`}),
            ()=>automation.transcribe(p[kind],analysisCache(),{...task,model:options.model||'small',device:options.device||'auto',modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
              onProgress:event=>task.onProgress({...event,progress:i*.1+(event.progress||0)*.1,label:`${kind==='source'?'原片':'配音'}识别：${event.label}`})})
          );
          p.analysis={...p.analysis,[kind]:analysis};
        }
      }
      const result=await automation.autoTimeline(p,{...task,
        arrange:config?rows=>eventPlanner.planRows(p,rows,config,analysisCache(),{...task,concurrency:4}):null});
      if(config&&result.originalDialogue?.skipped>0){
        try{
          task.onProgress({progress:.89,label:'正在用模型补检未命中的原画对白'});
          const recovered=await require('./original-dialogue.cjs').restoreDialogueWithModel(result.project,automation.chat,config,{signal:task.signal});
          result.project=engine.validateProject(recovered.project);
          result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
        }catch(error){if(task.signal.aborted)throw error;}
      }
      task.onProgress({progress:.92,label:'生成时间线和镜头缩略图'});
      result.project=await hydrate(result.project,{signal:task.signal});
      if(task.signal.aborted)throw new Error('已取消任务');
      const existingPath=runningTasks.get(result.project.id)?.path;
      const recovery=path.join(app.getPath('userData'),'recovery');await fs.mkdir(recovery,{recursive:true});
      result.recoveryPath=existingPath||path.join(recovery,`自动匹配-${Date.now()}.yingxu`);
      task.bindPath(result.recoveryPath);
      await writeProjectFileSerialized(result.project,result.recoveryPath);
      await remember(result.recoveryPath,result.project.name,result.project.id);
      await task.syncProject(result.project,{emitPatch:false});
      return result;
    },{projectId:p.id,projectName:p.name});
  },
  async searchCandidates(project,text,duration){
    const p=engine.validateProject(project);if(!p.analysis?.source)throw new Error('请先识别原片对白。');
    return automation.rank(String(text).slice(0,3000),p.analysis.source.segments,p.source.duration,Math.max(1,Math.min(30,Number(duration)||6)));
  },
  async candidatePosters(project,row){
    const p=engine.validateProject(project);if(!p.source)return [];
    return Promise.all((row?.candidates||[]).slice(0,4).map(async c=>{if(!Number.isFinite(c.start)||c.start<0||c.start>=p.source.duration)return null;return mediaUrl(await engine.poster(p.source,c.start,cache()));}));
  },
  async reviewCandidates(project,row){const p=engine.validateProject(project);return toolTask('正在复核画面',async options=>automation.reviewCandidates(p,row,await modelSettings().privateSettings(),cache(),options),{projectId:p.id,projectName:p.name});},
  async applyMatches(project){const p=engine.validateProject(project);return hydrate(automation.buildTimeline(p,p.matches));},
  async restoreDialogue(project){
    const p=engine.validateProject(project);if(p.script)p.script=await engine.readScript(p.script.path);
    if(p.source&&p.analysis?.source?.asrVersion!==automation.ASR_VERSION){
      const model=p.analysis?.source?.model||'small';
      p.analysis={...p.analysis,source:await toolTask('正在补全原片对白识别',task=>runOnLocalGpu(()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地识别…'}),()=>automation.transcribe(p.source,analysisCache(),{...task,model,device:'auto',modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir()})),{projectId:p.id,projectName:p.name})};
    }
    const dialogue=require('./original-dialogue.cjs');
    let result=dialogue.restoreDialogue(p);
    const usedAi=p.matches?.some(m=>m.review||m.candidates?.some(c=>c.method==='semantic'));
    if(result.skipped>0&&usedAi){
      try{
        const config=await modelSettings().privateSettings();
        if(config?.baseUrl&&config?.model)result=await dialogue.restoreDialogueWithModel(p,automation.chat,config);
      }catch{}
    }
    return {...result,project:await hydrate(engine.validateProject(result.project))};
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
    let target=existingPath||runningTasks.get(p.id)?.path||taskStates.get(p.id)?.path||'';
    if(!target||typeof target!=='string'||!path.isAbsolute(target)||path.extname(target).toLowerCase()!=='.yingxu'){
      const recovery=path.join(app.getPath('userData'),'recovery');await fs.mkdir(recovery,{recursive:true});
      const safeName=String(p.name||'未命名项目').replace(/[<>:"/\\|?*]/g,'_').slice(0,60)||'未命名项目';
      target=path.join(recovery,`${safeName}-${Date.now()}.yingxu`);
    }
    if(runningTasks.has(p.id))runningTasks.get(p.id).path=target;
    if(taskStates.has(p.id)){taskStates.get(p.id).path=target;publishTasksState();}
    projectSnapshots.set(p.id,{project:p,path:target,updatedAt:Date.now()});
    await writeProjectFileSerialized(p,target);
    await remember(target,p.name,p.id);
    return {archived:true,path:target};
  },
  async exportScriptFile(text,suggestedName='解说文案.txt'){
    const clean=String(text||'').trim();
    if(!clean)throw new Error('没有可导出的文案内容。');
    const r=await dialog.showSaveDialog(win,{title:'导出解说文案',defaultPath:path.join(app.getPath('documents'),suggestedName),filters:[{name:'文本文件',extensions:['txt']}]});
    if(r.canceled)return null;
    await fs.writeFile(r.filePath,clean,'utf8');
    return r.filePath;
  },
  async generateAgentScript(project,{prompt,wordCount='',recognizeFirst=true,model='small',device='auto',modelName=''}={}){
    let p=engine.validateProject(project);
    if(!p.source)throw new Error('请先在左侧「灵感」页面上传或导入原片。');
    return toolTask('正在看片创作文案',async task=>{
      const config=await modelSettings().privateSettings();
      if(!config.baseUrl||!config.model)throw new Error('请先在「模型配置」填写并保存模型服务地址与名称。');
      const chosen=String(modelName||'').trim();
      const writerConfig=chosen?await modelSettings().privateChatSettings(chosen):config;
      if(recognizeFirst){
        const fp=await automation.fingerprint(p.source.path);
        const needAsr=!p.analysis?.source||p.analysis.source.fingerprint!==fp||!p.analysis.source.segments?.some(s=>s.words?.length)||p.analysis.source.asrVersion!==automation.ASR_VERSION;
        if(needAsr){
          const analysis=await runOnLocalGpu(
            ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地语音识别…'}),
            ()=>automation.transcribe(p.source,analysisCache(),{...task,model,device,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
              onProgress:ev=>task.onProgress({...ev,progress:(ev.progress||0)*0.22,label:`原片对白识别：${ev.label}`})})
          );
          p.analysis={...p.analysis,source:analysis};
          await task.syncProject(p);
        }
      }
      const generated=await scriptWriter.generateScript({
        source:p.source,
        analysis:p.analysis?.source,
        config,
        writerConfig,
        userPrompt:prompt,
        wordCount,
        cacheDir:analysisCache(),
        ffmpeg:engine.findTool('ffmpeg'),
        signal:task.signal,
        onProgress:ev=>task.onProgress({...ev,progress:recognizeFirst?0.22+(ev.progress||0)*0.78:(ev.progress||0)}),
      });
      await fs.mkdir(scriptsDir(),{recursive:true});
      const outFile=path.join(scriptsDir(),`创作文案-${Date.now()}.txt`);
      await fs.writeFile(outFile,generated.text,'utf8');
      p.script={path:outFile,name:`${path.parse(p.source.name).name}-创作文案.txt`,text:generated.text};
      await task.syncProject(p,{emitPatch:false});
      return {text:generated.text,mode:generated.mode,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async indexAgentSource(project,{recognizeFirst=true,force=false,model='small',device='auto'}={}){
    let p=engine.validateProject(project);
    if(!p.source)throw new Error('请先上传或导入原片。');
    return toolTask('正在为原片建立对话索引',async task=>{
      const config=await modelSettings().privateSettings();
      if(!config.baseUrl||!config.model)throw new Error('请先在「模型配置」填写并保存模型服务地址与名称。');
      let asrWeight=0;
      if(recognizeFirst){
        const fp=await automation.fingerprint(p.source.path);
        const needAsr=!p.analysis?.source||p.analysis.source.fingerprint!==fp||!p.analysis.source.segments?.some(s=>s.words?.length)||p.analysis.source.asrVersion!==automation.ASR_VERSION;
        if(needAsr){
          asrWeight=0.28;
          const analysis=await runOnLocalGpu(
            ()=>task.onProgress({progress:0.01,label:'等待其他项目完成本地语音识别…'}),
            ()=>automation.transcribe(p.source,analysisCache(),{...task,model,device,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
              onProgress:ev=>task.onProgress({...ev,progress:(ev.progress||0)*asrWeight,label:`原片对白识别：${ev.label}`})})
          );
          p.analysis={...p.analysis,source:analysis};
          await task.syncProject(p);
        }
      }
      const sourceIndex=await scriptWriter.indexSource({
        source:p.source,
        analysis:p.analysis?.source,
        config,
        cacheDir:analysisCache(),
        ffmpeg:engine.findTool('ffmpeg'),
        force,
        signal:task.signal,
        onProgress:ev=>task.onProgress({...ev,progress:asrWeight+(ev.progress||0)*(1-asrWeight)}),
      });
      p.analysis={...p.analysis,sourceIndex};
      await task.syncProject(p,{emitPatch:false});
      return {sourceIndex,project:await hydrate(p)};
    },{projectId:p.id,projectName:p.name});
  },
  async chatAgentScript(project,{messages=[],prompt='',wordCount='',modelTarget='chat',modelName=''}={}){
    let p=engine.validateProject(project);
    if(!p.source)throw new Error('请先上传或导入原片。');
    return toolTask('AI 正在基于原片索引回复',async task=>{
      const chosen=String(modelName||'').trim();
      const config=chosen?await modelSettings().privateChatSettings(chosen):(modelTarget==='main'?await modelSettings().privateSettings():await modelSettings().privateChatSettings());
      if(!config.baseUrl||!config.model)throw new Error('请先在「模型配置」填写并保存模型服务地址与名称。');
      const res=await scriptWriter.chatWithIndex({
        source:p.source,
        analysis:p.analysis?.source,
        sourceIndex:p.analysis?.sourceIndex,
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

      let asrUpdated=false;
      for(const [i,kind] of ['source','voice'].entries()){
        const fp=await automation.fingerprint(p[kind].path);
        const needAsr=!p.analysis?.[kind]||p.analysis[kind].fingerprint!==fp||p.analysis[kind].model!==asrModel||!p.analysis[kind].segments.some(s=>s.words?.length)||(kind==='source'&&p.analysis[kind].asrVersion!==automation.ASR_VERSION);
        if(needAsr){
          const analysis=await runOnLocalGpu(
            ()=>task.onProgress({progress:progressOffset+i*0.08,label:`等待其他项目完成本地识别（${kind==='source'?'原片':'配音'}）…`}),
            ()=>automation.transcribe(p[kind],analysisCache(),{...task,model:asrModel,device:asrDevice,modelsDir:modelsDir(),bundledModelsDir:bundledModelsDir(),
              onProgress:ev=>task.onProgress({...ev,progress:progressOffset+i*0.08+(ev.progress||0)*0.08,label:`${kind==='source'?'原片':'配音'}识别：${ev.label}`})})
          );
          p.analysis={...p.analysis,[kind]:analysis};
          asrUpdated=true;
        }
      }
      if(asrUpdated)await task.syncProject(p);

      const result=await automation.autoTimeline(p,{
        ...task,
        onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.40}),
        arrange:activeConfig?rows=>eventPlanner.planRows(p,rows,activeConfig,analysisCache(),{
          ...task,
          concurrency:4,
          onProgress:ev=>task.onProgress({...ev,progress:0.52+(ev.progress||0)*0.36}),
        }):null,
      });
      if(activeConfig&&result.originalDialogue?.skipped>0){
        try{
          task.onProgress({progress:0.90,label:'正在用模型补检未命中的原画对白'});
          const recovered=await require('./original-dialogue.cjs').restoreDialogueWithModel(result.project,automation.chat,activeConfig,{signal:task.signal});
          result.project=engine.validateProject(recovered.project);
          result.originalDialogue={inserted:recovered.inserted,skipped:recovered.skipped};
        }catch(error){if(task.signal.aborted)throw error;}
      }
      task.onProgress({progress:0.94,label:'生成时间线和镜头缩略图'});
      result.project=await hydrate(result.project,{signal:task.signal});
      if(task.signal.aborted)throw new Error('已取消任务');
      const existingPath=runningTasks.get(result.project.id)?.path;
      const recovery=path.join(app.getPath('userData'),'recovery');await fs.mkdir(recovery,{recursive:true});
      result.recoveryPath=existingPath||path.join(recovery,`自动匹配-${Date.now()}.yingxu`);
      task.bindPath(result.recoveryPath);
      await writeProjectFileSerialized(result.project,result.recoveryPath);
      await remember(result.recoveryPath,result.project.name,result.project.id);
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
      generate:folder=>automation.worker({action:'draft',project:p,folder,draftName:cleanDraftName,ffmpeg:engine.findTool('ffmpeg')},options),
      register:automation.registerDraft,
    }),{projectId:p.id,projectName:p.name});
  },
  async finishClose(){dirty=false;closeApproved=true;win.close();return true;},
  async environment(){let available=true;try{engine.findTool('ffmpeg');engine.findTool('ffprobe');}catch{available=false;}return{ffmpeg:available,version:app.getVersion(),projectDir:app.getPath('documents')};},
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
    await remember(item.path,project.name,project.id);
    return {project,path:item.path,task:taskStates.get(project.id)||null};
  },
  async importFolder(){const r=await dialog.showOpenDialog(win,{title:'选择原片、文案和配音所在的文件夹',properties:['openDirectory']});return r.canceled?null:hydrate(await engine.importFolder(r.filePaths[0]));},
  async importFile(kind,current,explicitPath){
    if(!['source','voice','script'].includes(kind))throw new Error('不支持的素材类型。');
    const extensions=kind==='source'?engine.VIDEO:kind==='voice'?engine.AUDIO:engine.TEXT;
    let file=explicitPath;
    if(!file){const result=await dialog.showOpenDialog(win,{title:{source:'选择原片',voice:'选择配音',script:'选择文案'}[kind],properties:['openFile'],filters:[{name:'支持的文件',extensions:extensions.map(e=>e.slice(1))}]});if(result.canceled)return null;file=result.filePaths[0];}
    if(!extensions.includes(path.extname(file).toLowerCase()))throw new Error('不支持此文件格式。');
    const p=engine.validateProject(current);
    if(p.analysis&&['source','voice'].includes(kind))p.analysis[kind]=null;
    delete p.matches;
    if(kind==='script')p.script=await engine.readScript(file);
    else p[kind]=await engine.probe(file);
    if(kind==='source'){
      if(p.source.kind!=='video')throw new Error('请选择视频文件。');
      p.clips=[{id:engine.id(),start:0,end:Math.min(15,p.source.duration),label:'片段 01'}];
      if(p.name==='未命名项目')p.name=path.parse(file).name;
    }
    return hydrate(p);
  },
  async save(project,file){
    const p=engine.validateProject(project);
    if(!file){const r=await dialog.showSaveDialog(win,{title:'保存映序项目',defaultPath:path.join(app.getPath('documents'),p.name.replace(/[<>:"/\\|?*]/g,'_')+'.yingxu'),filters:[{name:'映序项目',extensions:['yingxu']}]});if(r.canceled)return null;file=r.filePath;}
    if(!path.isAbsolute(file)||path.extname(file)!=='.yingxu')throw new Error('请选择 .yingxu 项目文件。');
    const result=await writeProjectFileSerialized(p,file);
    if(runningTasks.has(p.id))runningTasks.get(p.id).path=file;
    if(taskStates.has(p.id)){taskStates.get(p.id).path=file;publishTasksState();}
    projectSnapshots.set(p.id,{project:p,path:file,updatedAt:Date.now()});
    await remember(file,p.name,p.id);dirty=false;return result;
  },
  async open(){const r=await dialog.showOpenDialog(win,{title:'打开映序项目',properties:['openFile'],filters:[{name:'映序项目',extensions:['yingxu']}]});if(r.canceled)return null;const file=r.filePaths[0];const project=await hydrate(await engine.loadProject(file));await remember(file,project.name,project.id);return {project,path:file,task:taskStates.get(project.id)||null};},
  async export(project){
    if(exportController||toolController)throw new Error('已有任务正在运行。');
    const p=engine.validateProject(project);
    if(!p.clips.length)throw new Error('请先添加画面片段。');
    const r=await dialog.showSaveDialog(win,{title:'导出试剪视频',defaultPath:path.join(app.getPath('videos'),p.name.replace(/[<>:"/\\|?*]/g,'_')+'_试剪.mp4'),filters:[{name:'MP4 视频',extensions:['mp4']}]});
    if(r.canceled)return null;
    const output=r.filePath;
    if(path.resolve(output).toLowerCase()===path.resolve(p.source.path).toLowerCase())throw new Error('请使用其他文件名，不能覆盖原片。');
    exportController=new AbortController();
    try{return await engine.exportVideo(p,output,{signal:exportController.signal,onProgress:data=>{if(!win.isDestroyed())win.webContents.send('yingxu:progress',data);}});}finally{exportController=null;}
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
      const result=dialog.showMessageBoxSync(win,{type:'question',buttons:['返回编辑','保存后退出','不保存退出'],defaultId:0,cancelId:0,message:'当前项目有未保存的修改。',detail:'保存项目后，可以继续调整片段和画布设置。'});
      if(result===2){closeApproved=true;win.close();}
      else if(result===1)win.webContents.send('yingxu:command','saveAndClose');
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
