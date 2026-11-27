const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path');
const a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
app.setName('映序');
app.setPath('userData',path.join(process.env.APPDATA,'映序'));
const logFile=path.resolve('.local/live-auto-progress.json');
app.whenReady().then(async()=>{
  const config=await settingsStore(path.join(process.env.APPDATA,'映序/model-settings.json'),safeStorage).privateSettings();
  const p=await e.loadProject(path.resolve('.local/海棠识别匹配检查.yingxu'));
  const cacheDir=path.join(process.env.APPDATA,'映序/thumbnails');
  const started=Date.now();
  const result=await a.autoTimeline(p,{
    locate:rows=>a.locateScenes(p,rows,config),
    review:row=>a.reviewCandidates(p,row,config,cacheDir),
    recover:row=>a.recoverCandidates(p,row,config,cacheDir),
    onProgress:event=>{fs.writeFile(logFile,JSON.stringify({...event,elapsedSeconds:Math.round((Date.now()-started)/1000)})).catch(()=>{});}
  });
  const folder=path.resolve('examples');await fs.mkdir(folder,{recursive:true});
  const file=path.join(folder,'海棠第5集_AI自动匹配.yingxu');await e.saveProject(result.project,file);
  const report={clips:result.project.clips.length,rows:result.project.matches.length,weakCount:result.weakCount,modelReviewed:result.modelReviewed,
    modelFailed:result.modelFailed,elapsedSeconds:Math.round((Date.now()-started)/1000),path:file,
    firstRows:result.project.matches.slice(0,5).map(r=>({text:r.text,start:r.candidates[r.selected].start,review:r.review}))};
  await fs.writeFile('docs/live-auto-check.json',JSON.stringify(report,null,2));
  await fs.writeFile(logFile,JSON.stringify({done:true,...report}));app.quit();
}).catch(async error=>{await fs.writeFile(logFile,JSON.stringify({error:error.message}));app.exit(1);});
