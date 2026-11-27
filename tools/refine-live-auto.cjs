const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path');
const a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
app.setName('映序');app.setPath('userData',path.join(process.env.APPDATA,'映序'));
app.whenReady().then(async()=>{
  const config=await settingsStore(path.join(process.env.APPDATA,'映序/model-settings.json'),safeStorage).privateSettings();
  const file=path.resolve('examples/海棠第5集_AI自动匹配.yingxu');
  const p=await e.loadProject(file),rows=p.matches,targets=rows.filter(r=>r.weak),cache=path.join(process.env.APPDATA,'映序/thumbnails');
  const report=JSON.parse(await fs.readFile('docs/live-auto-check.json','utf8'));
  let index=0,done=0,recovered=0;
  await Promise.all(Array.from({length:2},async()=>{while(index<targets.length){
    const row=targets[index++];const result=await a.recoverCandidates(p,row,config,cache);
    if(result?.review.index>=0){row.candidates=result.candidates;row.selected=result.review.index;row.review=result.review;row.weak=false;recovered++;}
    await fs.writeFile('.local/refine-progress.json',JSON.stringify({done:++done,total:targets.length,recovered}));
  }}));
  const generated=a.buildTimeline({...p,matches:rows},rows);await e.saveProject(generated,file);
  report.retriedRows=targets.length;report.recoveredRows=recovered;report.weakCount=rows.filter(r=>r.weak).length;
  report.firstRows=rows.slice(0,5).map(r=>({text:r.text,start:r.candidates[r.selected].start,review:r.review}));
  await fs.writeFile('docs/live-auto-check.json',JSON.stringify(report,null,2));
  await fs.writeFile('.local/refine-progress.json',JSON.stringify({complete:true,...report}));app.quit();
}).catch(async error=>{await fs.writeFile('.local/refine-progress.json',JSON.stringify({error:error.message}));app.exit(1);});
