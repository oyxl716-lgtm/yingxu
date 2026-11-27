const fs=require('node:fs/promises'),path=require('node:path');
const e=require('../electron/engine.cjs'),a=require('../electron/automation.cjs'),n=require('../electron/narration.cjs');
(async()=>{
 const p=await e.loadProject(path.resolve('.local/海棠识别匹配检查.yingxu'));
 for(const kind of ['source','voice'])p.analysis[kind]=await a.transcribe(p[kind],path.join(process.env.APPDATA,'映序/analysis'));
 p.script=await e.readScript(p.script.path);
 const rows=a.alignNarration(p.analysis.voice,p.script);
 const result={voiceSeconds:p.voice.duration,rows:rows.length,wordAligned:rows.filter(r=>r.boundaryMethod==='word-aligned').length,
   scriptAligned:rows.filter(r=>r.scriptAligned).length,first:rows.slice(0,8),example:rows.filter(r=>/说话间|点名|陆续/.test(r.text))};
 await fs.writeFile('.local/word-alignment-check.json',JSON.stringify(result,null,2));
 console.log(JSON.stringify({ ...result,first:result.first.map(r=>({text:r.text,start:r.voiceStart,end:r.voiceEnd,speechEnd:r.speechEnd})),example:result.example.map(r=>({text:r.text,start:r.voiceStart,end:r.voiceEnd,speechEnd:r.speechEnd}))}));
})().catch(e=>{console.error(e);process.exitCode=1;});
