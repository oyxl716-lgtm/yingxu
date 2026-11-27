const fs=require('node:fs/promises'),path=require('node:path');
const engine=require('../electron/engine.cjs'),a=require('../electron/automation.cjs');
(async()=>{
 const p=await engine.importFolder('D:/海棠依旧/第5集');p.analysis={};
 console.log('TOOLS',JSON.stringify(await a.worker({action:'status'})));
 for(const kind of ['voice','source']){
  let last=-1;
  p.analysis[kind]=await a.transcribe(p[kind],path.resolve('.local/analysis'),{model:'small',onProgress:data=>{const n=Math.floor(data.progress*20);if(n!==last){last=n;console.log(kind,Math.round(data.progress*100)+'%',data.label);}}});
  console.log('ASR',kind,p.analysis[kind].segments.length,p.analysis[kind].device);
 }
 p.matches=a.matchProject(p);
 await engine.saveProject(p,path.resolve('.local/海棠识别匹配检查.yingxu'));
 const info={sourceSegments:p.analysis.source.segments.length,voiceSegments:p.analysis.voice.segments.length,matchingRows:p.matches.length,withCandidates:p.matches.filter(r=>r.candidates.length).length};
 await fs.writeFile('.local/recognition-report.json',JSON.stringify(info,null,2));console.log('RESULT',JSON.stringify(info));
})().catch(e=>{console.error(e);process.exitCode=1;});
