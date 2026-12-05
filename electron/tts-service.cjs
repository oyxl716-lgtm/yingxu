const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {parseScript}=require('./original-dialogue.cjs');

const DEFAULT_SERVER_URL='http://127.0.0.1:8081';
const DEFAULT_INSTALL_DIRS=['E:/index-tts1-win','D:/index-tts1-win'];
const AUDIO_EXT=new Set(['.wav','.mp3','.m4a','.aac','.flac','.ogg']);

function detectInstallDir(preferred=''){
  const candidates=[preferred,process.env.YINGXU_INDEXTTS_DIR,...DEFAULT_INSTALL_DIRS].filter(Boolean);
  for(const dir of candidates){
    if(fsSync.existsSync(path.join(dir,'api_server.py'))&&fsSync.existsSync(path.join(dir,'python310','python.exe'))){
      return path.resolve(dir);
    }
  }
  return preferred?path.resolve(preferred):'';
}

function normalizeServerUrl(raw){
  const url=new URL(String(raw||DEFAULT_SERVER_URL).trim()||DEFAULT_SERVER_URL);
  if(!['http:','https:'].includes(url.protocol))throw new Error('语音服务地址格式无效。');
  return url.toString().replace(/\/$/,'');
}

function extractNarrationChunks(scriptText,maxChars=180){
  const parts=parseScript(scriptText);
  const chunks=[];
  let current='';
  const pushCurrent=()=>{if(current.trim()){chunks.push(current.trim());current='';}};
  for(const part of parts){
    if(part.kind!=='narration')continue;
    const sentences=String(part.text||'').trim().split(/(?<=[。！？!?；;\n])/).map(s=>s.trim()).filter(Boolean);
    for(const sentence of sentences){
      if(sentence.length>maxChars){
        pushCurrent();
        const clauses=sentence.split(/(?<=[，,、：:])/).map(s=>s.trim()).filter(Boolean);
        let piece='';
        for(const clause of clauses){
          if(piece&&piece.length+clause.length>maxChars){chunks.push(piece.trim());piece=clause;}
          else if(!piece&&clause.length>maxChars){
            for(let i=0;i<clause.length;i+=maxChars)chunks.push(clause.slice(i,i+maxChars));
          }else piece+=clause;
        }
        if(piece.trim())chunks.push(piece.trim());
        continue;
      }
      if(current&&current.length+sentence.length>maxChars)pushCurrent();
      current+=sentence;
    }
    pushCurrent();
  }
  return chunks;
}

function isMono24kPcmWav(buf){
  return buf.length>=44&&buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WAVE'
    &&buf.readUInt16LE(20)===1&&buf.readUInt16LE(22)===1&&buf.readUInt32LE(24)===24000&&buf.readUInt16LE(34)===16;
}

function atempoFilters(speed){
  let s=Math.max(0.5,Math.min(2.0,Number(speed)||1));
  if(Math.abs(s-1)<0.01)return [];
  const filters=[];
  while(s>2){filters.push('atempo=2.0');s/=2;}
  while(s<0.5){filters.push('atempo=0.5');s/=0.5;}
  filters.push(`atempo=${s.toFixed(3)}`);
  return filters;
}

function ttsService({userDataDir,ffmpegPath,engine,fetchImpl=fetch}){
  const settingsFile=path.join(userDataDir,'voice-settings.json');
  const promptsDir=path.join(userDataDir,'voice-prompts');
  const voiceoversDir=path.join(userDataDir,'voiceovers');
  const pidFile=path.join(userDataDir,'indextts.pid');
  let serverChild=null;

  async function scanLocalPrompts(installDir){
    const dir=installDir?path.join(installDir,'prompts'):'';
    if(!dir||!fsSync.existsSync(dir))return [];
    try{
      const entries=await fs.readdir(dir,{withFileTypes:true});
      return entries.filter(e=>e.isFile()&&AUDIO_EXT.has(path.extname(e.name).toLowerCase()))
        .map(e=>({id:`local:${e.name}`,name:path.parse(e.name).name,audioPath:path.join(dir,e.name),source:'local'}));
    }catch{return [];}
  }

  async function readState(){
    let saved={};
    try{saved=JSON.parse(await fs.readFile(settingsFile,'utf8'));}catch{}
    const installDir=detectInstallDir(saved.installDir||'');
    const serverUrl=(()=>{try{return normalizeServerUrl(saved.serverUrl);}catch{return DEFAULT_SERVER_URL;}})();
    const userPresets=Array.isArray(saved.presets)?saved.presets
      .filter(p=>p&&typeof p.id==='string'&&typeof p.name==='string'&&typeof p.audioPath==='string'&&fsSync.existsSync(p.audioPath))
      .map(p=>({id:p.id,name:p.name.trim().slice(0,60),audioPath:p.audioPath,source:'user'})):[];
    const localPrompts=await scanLocalPrompts(installDir);
    const seen=new Set(userPresets.map(p=>path.resolve(p.audioPath).toLowerCase()));
    const presets=[...userPresets,...localPrompts.filter(p=>!seen.has(path.resolve(p.audioPath).toLowerCase()))];
    const selectedPresetId=presets.some(p=>p.id===saved.selectedPresetId)?saved.selectedPresetId:(presets[0]?.id||'');
    return {
      serverUrl,
      installDir,
      selectedPresetId,
      speed:Math.max(0.5,Math.min(2.0,Number(saved.speed)||1.0)),
      volume:Math.max(0.2,Math.min(2.0,Number(saved.volume)||1.0)),
      inferMode:saved.inferMode==='普通推理'?'普通推理':'快速推理',
      presets,
    };
  }

  async function writeState(state){
    await fs.mkdir(userDataDir,{recursive:true});
    const payload={
      serverUrl:state.serverUrl,
      installDir:state.installDir,
      selectedPresetId:state.selectedPresetId,
      speed:state.speed,
      volume:state.volume,
      inferMode:state.inferMode,
      presets:state.presets.filter(p=>p.source==='user').map(({id,name,audioPath})=>({id,name,audioPath})),
    };
    const temp=`${settingsFile}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp,JSON.stringify(payload,null,2),'utf8');
    await fs.rename(temp,settingsFile);
    return readState();
  }

  async function saveSettings(patch={}){
    const current=await readState();
    const next={
      ...current,
      ...(patch.serverUrl!==undefined?{serverUrl:normalizeServerUrl(patch.serverUrl)}:{}),
      ...(patch.installDir!==undefined?{installDir:detectInstallDir(patch.installDir)}:{}),
      ...(patch.selectedPresetId!==undefined?{selectedPresetId:String(patch.selectedPresetId)}:{}),
      ...(patch.speed!==undefined?{speed:Math.max(0.5,Math.min(2.0,Number(patch.speed)||1.0))}:{}),
      ...(patch.volume!==undefined?{volume:Math.max(0.2,Math.min(2.0,Number(patch.volume)||1.0))}:{}),
      ...(patch.inferMode!==undefined?{inferMode:patch.inferMode==='快速推理'?'快速推理':'普通推理'}:{}),
    };
    return writeState(next);
  }

  async function addPreset({name,sourceFile}){
    if(!sourceFile||!path.isAbsolute(sourceFile))throw new Error('请选择参考音频文件。');
    const ext=path.extname(sourceFile).toLowerCase();
    if(!AUDIO_EXT.has(ext))throw new Error('仅支持 WAV、MP3、M4A、AAC、FLAC 或 OGG 参考音频。');
    const label=String(name||path.parse(sourceFile).name).trim().slice(0,60)||'克隆音色';
    await fs.mkdir(promptsDir,{recursive:true});
    const id=crypto.randomUUID();
    const dest=path.join(promptsDir,`${id}${ext}`);
    await fs.copyFile(sourceFile,dest);
    const current=await readState();
    const next={
      ...current,
      selectedPresetId:id,
      presets:[{id,name:label,audioPath:dest,source:'user'},...current.presets],
    };
    return writeState(next);
  }

  async function removePreset(id){
    const current=await readState();
    const target=current.presets.find(p=>p.id===id&&p.source==='user');
    if(!target)throw new Error('内置本地样本目录文件不能在此删除，仅可删除你上传保存的克隆音色。');
    try{await fs.rm(target.audioPath,{force:true});}catch{}
    const presets=current.presets.filter(p=>p.id!==id);
    const selectedPresetId=current.selectedPresetId===id?(presets[0]?.id||''):current.selectedPresetId;
    return writeState({...current,presets,selectedPresetId});
  }

  async function checkHealth(explicitUrl){
    const state=await readState();
    const serverUrl=explicitUrl?normalizeServerUrl(explicitUrl):state.serverUrl;
    try{
      const response=await fetchImpl(`${serverUrl}/health`,{signal:AbortSignal.timeout(2500)});
      if(!response.ok)return {running:false,serverUrl,installDir:state.installDir,error:`HTTP ${response.status}`};
      const data=await response.json();
      return {
        running:data?.status==='ok',
        serverUrl,
        installDir:state.installDir,
        model:data?.model||'IndexTTS',
        device:data?.device||'cuda:0',
        busy:Boolean(data?.busy),
        lowVram:Boolean(data?.low_vram),
        gpuFreeMb:data?.gpu_free_mb??null,
      };
    }catch(error){
      return {running:false,serverUrl,installDir:state.installDir,error:error.message};
    }
  }

  async function startServer({onProgress,signal}={}){
    const state=await readState();
    const existing=await checkHealth(state.serverUrl);
    if(existing.running)return existing;
    const installDir=detectInstallDir(state.installDir);
    if(!installDir)throw new Error('未找到本机 IndexTTS 目录（如 E:\\index-tts1-win）。请先确认路径或手动启动语音服务。');
    const url=new URL(state.serverUrl);
    const host=url.hostname||'127.0.0.1';
    const port=url.port||'8081';
    const pythonExe=path.join(installDir,'python310','python.exe');
    const apiScript=path.join(installDir,'api_server.py');
    const env={...process.env,PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1'};
    delete env.PYTHONHOME;delete env.PYTHONPATH;delete env.PYTHONEXECUTABLE;
    env.PATH=[path.join(installDir,'python310'),path.join(installDir,'python310','Scripts'),path.join(installDir,'python310','ffmpeg','bin'),process.env.PATH].filter(Boolean).join(path.delimiter);
    await fs.mkdir(userDataDir,{recursive:true});
    const logStream=fsSync.openSync(path.join(userDataDir,'indextts-server.log'),'w');
    onProgress?.({progress:.1,label:'正在启动本机 IndexTTS 语音服务（加载模型约需 15 秒）'});
    const child=spawn(pythonExe,['-s',apiScript,'--host',host,'--port',port],{
      cwd:installDir,env,windowsHide:true,detached:false,stdio:['ignore',logStream,logStream],
    });
    fsSync.closeSync(logStream);
    serverChild=child;
    await fs.writeFile(pidFile,String(child.pid),'utf8').catch(()=>{});
    child.on('exit',()=>{if(serverChild===child)serverChild=null;});

    for(let i=0;i<60;i++){
      signal?.throwIfAborted();
      if(child.exitCode!==null)throw new Error(`IndexTTS 启动失败（退出码 ${child.exitCode}），请检查显卡环境或日志。`);
      const health=await checkHealth(state.serverUrl);
      if(health.running)return health;
      onProgress?.({progress:Math.min(.9,.15+i*0.012),label:'等待 IndexTTS 加载模型到显卡…'});
      await require('node:timers/promises').setTimeout(1000,undefined,{signal});
    }
    throw new Error('等待 IndexTTS 启动超时，请检查显存是否足够或手动运行启动脚本。');
  }

  async function stopServer(){
    let pid=serverChild?.pid||0;
    if(!pid){
      try{pid=Number(await fs.readFile(pidFile,'utf8'))||0;}catch{}
    }
    if(pid){
      if(process.platform==='win32'){
        await new Promise(resolve=>{
          const killer=spawn('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
          killer.on('close',resolve);killer.on('error',resolve);
        });
      }else{
        try{process.kill(pid);}catch{}
      }
    }
    serverChild=null;
    await fs.rm(pidFile,{force:true}).catch(()=>{});
    return checkHealth();
  }

  async function requestChunk(serverUrl,refAudioBuffer,refFilename,text,inferMode,signal){
    for(let attempt=0;attempt<6;attempt++){
      signal?.throwIfAborted();
      const form=new FormData();
      form.append('prompt_audio',new Blob([refAudioBuffer]),refFilename);
      form.append('text',text);
      form.append('infer_mode',inferMode);
      const response=await fetchImpl(`${serverUrl}/tts`,{
        method:'POST',body:form,
        signal:AbortSignal.any([signal||new AbortController().signal,AbortSignal.timeout(120000)]),
      });
      if(response.status===409){
        await require('node:timers/promises').setTimeout(1500,undefined,{signal});
        continue;
      }
      if(!response.ok){
        const detail=await response.text().catch(()=>'');
        throw new Error(`IndexTTS 合成失败（${response.status}）：${detail.slice(0,200)||'请检查服务状态'}`);
      }
      return Buffer.from(await response.arrayBuffer());
    }
    throw new Error('IndexTTS 队列繁忙，等待超时。');
  }

  async function prepareRefAudio(audioPath,workDir,ffmpeg,signal){
    const fallback=async()=>({
      buffer:await fs.readFile(audioPath),
      name:path.basename(audioPath),
    });
    if(!ffmpeg||typeof engine.probe!=='function')return fallback();
    let info=null;
    try{info=await engine.probe(audioPath);}catch{return fallback();}
    if(!info||!Number.isFinite(info.duration)||info.duration<=18)return fallback();
    const clipped=path.join(workDir,'ref-15s.wav');
    try{
      await engine.run(ffmpeg,[
        '-hide_banner','-loglevel','error','-y',
        '-i',audioPath,
        '-af','silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB',
        '-t','15','-ar','24000','-ac','1','-c:a','pcm_s16le',clipped,
      ],{timeout:25000,signal});
      const st=await fs.stat(clipped);
      if(st.size>16000)return {buffer:await fs.readFile(clipped),name:'ref-15s.wav'};
    }catch{}
    return fallback();
  }

  async function synthesizeVoiceover({scriptText,presetId,speed,volume,inferMode,autoStart=true,signal,onProgress=()=>{}}){
    const chunks=extractNarrationChunks(scriptText);
    if(!chunks.length)throw new Error('文案里没有可配音的旁白段落（仅含“原画：”对白，无需克隆配音）。');
    const state=await readState();
    const chosenId=presetId||state.selectedPresetId;
    const preset=state.presets.find(p=>p.id===chosenId);
    if(!preset)throw new Error('请先在左侧「配音」页面选择或上传一个参考音色。');

    let health=await checkHealth(state.serverUrl);
    if(!health.running){
      if(!autoStart)throw new Error('本机 IndexTTS 语音服务尚未启动，请先在「配音」页面启动服务。');
      health=await startServer({signal,onProgress});
    }

    const work=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'yingxu-tts-'));
    const ffmpeg=ffmpegPath();
    const {buffer:refBuffer,name:refName}=await prepareRefAudio(preset.audioPath,work,ffmpeg,signal);
    const usedSpeed=speed!==undefined?Number(speed):state.speed;
    const usedVolume=volume!==undefined?Number(volume):state.volume;
    const usedMode=inferMode||state.inferMode;

    try{
      const partFiles=[];
      for(let i=0;i<chunks.length;i++){
        signal?.throwIfAborted();
        onProgress({progress:i/chunks.length*0.85,label:`正在克隆配音 ${i+1} / ${chunks.length} 段（${preset.name}）`});
        const wav=await requestChunk(state.serverUrl,refBuffer,refName,chunks[i],usedMode,signal);
        const rawPart=path.join(work,`part-${String(i).padStart(4,'0')}.wav`);
        await fs.writeFile(rawPart,wav);
        partFiles.push(rawPart);
      }
      onProgress({progress:0.9,label:'正在合并配音轨道并调整语速与音量'});
      await fs.mkdir(voiceoversDir,{recursive:true});
      const outPath=path.join(voiceoversDir,`配音-${preset.name.replace(/[<>:"/\\|?*]/g,'_')}-${Date.now()}.wav`);

      const gapFile=path.join(work,'gap.wav');
      await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t','0.16','-c:a','pcm_s16le',gapFile],{timeout:15000,signal});
      const normParts=[];
      for(let i=0;i<partFiles.length;i++){
        const head=await fs.readFile(partFiles[i]);
        if(isMono24kPcmWav(head.subarray(0,44))){
          normParts.push(partFiles[i]);
        }else{
          const norm=path.join(work,`norm-${String(i).padStart(4,'0')}.wav`);
          await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-i',partFiles[i],'-ar','24000','-ac','1','-c:a','pcm_s16le',norm],{timeout:30000,signal});
          normParts.push(norm);
        }
      }
      const listLines=[];
      normParts.forEach((f,i)=>{
        listLines.push(`file '${f.replace(/\\/g,'/').replace(/'/g,"'\\''")}'`);
        if(i<normParts.length-1)listLines.push(`file '${gapFile.replace(/\\/g,'/').replace(/'/g,"'\\''")}'`);
      });
      const listFile=path.join(work,'concat.txt');
      await fs.writeFile(listFile,listLines.join('\n'),'utf8');

      const post=[...atempoFilters(usedSpeed),...(Math.abs(usedVolume-1)>=0.01?[`volume=${usedVolume.toFixed(2)}`]:[])];
      const args=['-hide_banner','-loglevel','error','-y','-f','concat','-safe','0','-i',listFile,
        ...(post.length?['-af',post.join(',')]:[]),
        '-c:a','pcm_s16le','-ar','48000','-ac','2',outPath];
      await engine.run(ffmpeg,args,{timeout:120000,signal});
      onProgress({progress:1,label:'配音生成完成'});
      return {path:outPath,chunks:chunks.length,presetName:preset.name};
    }finally{
      await fs.rm(work,{recursive:true,force:true}).catch(()=>{});
    }
  }

  return {
    readState,
    saveSettings,
    addPreset,
    removePreset,
    checkHealth,
    startServer,
    stopServer,
    synthesizeVoiceover,
    extractNarrationChunks,
  };
}

module.exports={ttsService,extractNarrationChunks,detectInstallDir,atempoFilters};
