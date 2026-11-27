const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
const planner=require('../electron/event-planner.cjs'),{decode}=require('../electron/model-json.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
const {concurrent}=require('../electron/concurrent.cjs');
const data=path.join(process.env.APPDATA,'映序'),output=path.resolve('.local/location-diagnostic');
app.setName('映序');app.setPath('userData',data);
app.whenReady().then(async()=>{
 await fs.mkdir(output,{recursive:true});
 const config=await settingsStore(path.join(data,'model-settings.json'),safeStorage).privateSettings();
 const recent=JSON.parse(await fs.readFile(path.join(data,'last-project.json'),'utf8'));
 const p=await e.loadProject(recent.path);p.script=await e.readScript(p.script.path);
 for(const kind of ['source','voice'])p.analysis[kind]=await a.transcribe(p[kind],path.join(data,'analysis'),{model:p.analysis[kind]?.model||'small'});
 const rows=a.matchProject(p),groups=planner.groupRows(rows),all=process.argv[2]==='all',start=Number(process.argv[2]||4);
 const selected=all?groups:groups.slice(start,start+4),fp=await a.fingerprint(p.source.path);
 const key=crypto.createHash('sha256').update(JSON.stringify([2,fp,config.baseUrl,config.model,p.script.text])).digest('hex');
 let scenes;try{scenes=JSON.parse(await fs.readFile(path.join(data,'analysis',`scene-index-${key}.json`),'utf8')).scenes;}catch{scenes=JSON.parse(await fs.readFile(path.join(data,'analysis',`scene-cuts-2-${fp}.json`),'utf8'));}
 let requests=0,active=0,peak=0;const chat=a.chat,started=Date.now();
 a.chat=async(...args)=>{
   const number=++requests;active++;peak=Math.max(peak,active);let reply;try{reply=await chat(...args);}finally{active--;}
   const name=all?'full':`batch-${start}`,file=path.join(output,`${name}-reply-${number}.txt`);await fs.writeFile(file,reply);
   let parsed;try{parsed=decode(reply,v=>v);}catch{}
   const diagnostic={expectedIds:selected.map(g=>g.id),jsonValid:parsed!==undefined,returnedIds:parsed?.groups?.map(g=>g.id),
     ranges:parsed?.groups?.map(g=>({id:g.id,ranges:g.ranges})),characters:reply.length};
   await fs.writeFile(path.join(output,`${name}-summary-${number}.json`),JSON.stringify(diagnostic,null,2));return reply;
 };
 const name=all?'full':`batch-${start}`,state={limit:2};let completed=0;
 try{
   const batches=[];for(let i=0;i<selected.length;i+=4)batches.push(selected.slice(i,i+4));
   const results=await concurrent(batches,async(batch,_i,signal)=>{
     const ranges=await planner.locateGroups(p,batch,config,{scenes},{signal,onRateLimit:()=>{state.limit=1;}});
     completed+=batch.length;
     await fs.writeFile(path.join(output,`${name}-positions-${batch[0].id}.json`),JSON.stringify({ids:batch.map(g=>g.id),ranges}));
     await fs.writeFile(path.join(output,`${name}-progress.json`),JSON.stringify({completed,groups:selected.length,requests,peak,elapsedSeconds:Math.round((Date.now()-started)/1000)}));
     return ranges;
   },{state});
   const ranges=results.flat();
   await fs.writeFile(path.join(output,`${name}-result.json`),JSON.stringify({ok:true,groups:ranges.length,requests,peak,elapsedSeconds:Math.round((Date.now()-started)/1000),longWindows:ranges.flat().filter(r=>r.end-r.start>95).length,ranges}));
 }catch(error){await fs.writeFile(path.join(output,`${name}-result.json`),JSON.stringify({ok:false,completed,requests,error:error.message}));}
 app.quit();
}).catch(async error=>{await fs.writeFile(path.join(output,'error.json'),JSON.stringify({error:error.message}));app.exit(1);});
