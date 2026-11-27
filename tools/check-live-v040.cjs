const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
const e=require('../electron/engine.cjs'),a=require('../electron/automation.cjs'),s=require('../electron/scene-index.cjs'),n=require('../electron/narration.cjs');
const {settingsStore}=require('../electron/model-settings.cjs');
app.setName('映序');app.setPath('userData',path.join(process.env.APPDATA,'映序'));
const folder=path.resolve('.local/v040-live-check');
app.whenReady().then(async()=>{
 await fs.mkdir(folder,{recursive:true});const progress=data=>fs.writeFile(path.join(folder,'progress.json'),JSON.stringify(data)).catch(()=>{});
 const config=await settingsStore(path.join(process.env.APPDATA,'映序/model-settings.json'),safeStorage).privateSettings();
 const original=await e.loadProject(path.resolve('.local/海棠识别匹配检查.yingxu'));
 for(const kind of ['source','voice'])original.analysis[kind]=await a.transcribe(original[kind],path.join(process.env.APPDATA,'映序/analysis'));
 original.script=await e.readScript(original.script.path);
 const all=a.alignNarration(original.analysis.voice,original.script),i=all.findIndex(r=>r.text.includes('说话间'));
 const chosen=all.slice(i,i+3),voiceStart=chosen[0].voiceStart,voiceEnd=chosen.at(-1).voiceEnd;
 const p=e.freshProject();p.name='分句切镜实测';p.settings.audio='voice';
 const media=[['source',1400,40],['voice',voiceStart,voiceEnd-voiceStart]];
 for(const [kind,start,duration] of media){
  const output=path.join(folder,kind+(kind==='source'?'.mp4':'.wav'));
  try{await fs.access(output);}catch{await e.run(e.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-ss',String(start),'-i',original[kind].path,'-t',String(duration),...(kind==='source'?['-c:v','libx264','-preset','ultrafast','-an']:['-vn']),output]);}
  p[kind]=await e.probe(output);
  const segments=original.analysis[kind].segments.filter(r=>r.end>start&&r.start<start+duration).map(r=>({start:Math.max(0,r.start-start),end:Math.min(duration,r.end-start),text:r.text,
    words:r.words.filter(w=>w.end>start&&w.start<start+duration).map(w=>({start:Math.max(0,w.start-start),end:Math.min(duration,w.end-start),text:w.text}))}));
  p.analysis={...p.analysis,[kind]:{path:output,fingerprint:await a.fingerprint(output),duration:p[kind].duration,segments}};
 }
 p.script={path:original.script.path,text:chosen.map(r=>r.text).join('\n')};
 p.analysis.scenes=await s.buildSceneIndex(p,config,path.join(folder,'cache'),{onProgress:progress});
 const result=await a.autoTimeline(p,{locate:rows=>s.locateEvents(p,rows,config),review:row=>s.reviewEvent(p,row,config,path.join(folder,'cache')),
  recover:row=>s.recoverEvent(p,row,config,path.join(folder,'cache')),onProgress:progress});
 n.auditTimeline(result.project);await e.saveProject(result.project,path.join(folder,'实测项目.yingxu'));
 await e.exportVideo(result.project,path.join(folder,'实测视频.mp4'),{onProgress:progress});
 const draft=await a.worker({action:'draft',project:result.project,folder,ffmpeg:e.findTool('ffmpeg')});
 const data=JSON.parse(await fs.readFile(path.join(draft.path,'draft_content.json'),'utf8'));
 const shots=data.tracks.find(t=>t.name==='原片画面').segments;let frames=0;
 shots.forEach((shot,j)=>{const row=result.project.matches[j];assert.equal(shot.target_timerange.start,Math.round(frames*1e6/30));frames+=Math.round((row.voiceEnd-row.voiceStart)*30);assert.equal(shot.target_timerange.start+shot.target_timerange.duration,Math.round(frames*1e6/30));});
 const report={done:true,sceneCount:p.analysis.scenes.length,alignment:result.alignment,modelReviewed:result.modelReviewed,weakCount:result.weakCount,
  shots:result.project.matches.map(r=>({text:r.text,voiceStart:r.voiceStart,voiceEnd:r.voiceEnd,originalStart:1400+r.candidates[r.selected].start,review:r.review})),video:path.join(folder,'实测视频.mp4'),draft:draft.path};
 await fs.writeFile(path.join(folder,'report.json'),JSON.stringify(report,null,2));progress(report);app.quit();
}).catch(async error=>{await fs.writeFile(path.join(folder,'error.txt'),error.stack||String(error));app.exit(1);});
