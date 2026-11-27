const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path');
const a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
const {groupRows,planRows}=require('../electron/event-planner.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
const data=path.join(process.env.APPDATA,'映序'),log=path.resolve('.local/direct-workflow-live-check.json');
app.setName('映序');app.setPath('userData',data);
app.whenReady().then(async()=>{
  const config=await settingsStore(path.join(data,'model-settings.json'),safeStorage).privateSettings();
  const recent=JSON.parse(await fs.readFile(path.join(data,'last-project.json'),'utf8'));
  const project=await e.loadProject(recent.path);project.script=await e.readScript(project.script.path);
  for(const kind of ['source','voice'])project.analysis[kind]=await a.transcribe(project[kind],path.join(data,'analysis'),{model:project.analysis[kind]?.model||'small'});
  const rows=a.matchProject(project);rows.forEach((row,i)=>{row.previousText=rows[i-1]?.text||'';row.nextText=rows[i+1]?.text||'';});
  const groups=groupRows(rows),chosen=[groups[0],groups.find(group=>group.rows.some(row=>row.text.includes('说话间')))].filter(Boolean);
  const selected=chosen.flatMap(group=>group.rows);
  let active=0,peak=0,requests=0,totalRequestMs=0;const started=Date.now(),chat=a.chat;
  a.chat=async(...args)=>{active++;requests++;peak=Math.max(peak,active);const begin=Date.now();try{return await chat(...args);}finally{totalRequestMs+=Date.now()-begin;active--;}};
  try{
    const result=await planRows(project,selected,config,path.join(data,'analysis'),{onProgress:event=>fs.writeFile(log,JSON.stringify({...event,requests,peak,active,elapsedSeconds:(Date.now()-started)/1000})).catch(()=>{})});
    const report={done:true,...result,fullGroups:groups.length,fullClauses:rows.length,testedGroups:chosen.length,testedClauses:selected.length,requests,peakConcurrentRequests:peak,
      elapsedSeconds:(Date.now()-started)/1000,summedRequestSeconds:totalRequestMs/1000,rows:selected.map(row=>({text:row.text,start:row.candidates[0].start,accepted:row.review.index>=0,reason:row.review.reason}))};
    await fs.writeFile(log,JSON.stringify(report,null,2));
  }catch(error){await fs.writeFile(log,JSON.stringify({error:error.message,requests,peak,elapsedSeconds:(Date.now()-started)/1000}));process.exitCode=1;}
  app.quit();
}).catch(async error=>{await fs.writeFile(log,JSON.stringify({error:error.message}));app.exit(1);});
