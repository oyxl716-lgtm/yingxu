const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path');
const engine=require('../electron/engine.cjs'),automation=require('../electron/automation.cjs');
const {buildSceneIndex}=require('../electron/scene-index.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
const data=path.join(process.env.APPDATA,'映序');
const log=path.resolve('.local/scene-retry-live.json');
app.setName('映序');app.setPath('userData',data);
app.whenReady().then(async()=>{
 const config=await settingsStore(path.join(data,'model-settings.json'),safeStorage).privateSettings();
 const recent=JSON.parse(await fs.readFile(path.join(data,'last-project.json'),'utf8'));
 const project=await engine.loadProject(recent.path);
 if(project.script)project.script=await engine.readScript(project.script.path);
 const cache=path.join(data,'analysis');
 project.analysis={...project.analysis,source:await automation.transcribe(project.source,cache,{model:project.analysis?.source?.model||'small'})};
 const controller=new AbortController();let completed=0,attempts=0;
 try{
   await buildSceneIndex(project,config,cache,{signal:controller.signal,onProgress:event=>{
     if(event.label.startsWith('正在重试'))attempts++;
     completed=Number(event.label.match(/(\d+) \/ \d+$/)?.[1])||0;
     if(completed>=8)controller.abort();
   }});
 }catch(error){if(!controller.signal.aborted)throw error;}
 await fs.writeFile(log,JSON.stringify({ok:true,completed,formatRetries:attempts}));app.quit();
}).catch(async error=>{await fs.writeFile(log,JSON.stringify({ok:false,error:error.message}));app.exit(1);});
