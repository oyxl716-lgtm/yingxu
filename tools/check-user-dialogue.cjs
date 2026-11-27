// Read-only check of the last project. Never saves the project or a real draft.
const fs=require('node:fs/promises'),path=require('node:path');
const engine=require('../electron/engine.cjs'),{restoreDialogue}=require('../electron/original-dialogue.cjs');
(async()=>{
  const pointer=JSON.parse(await fs.readFile(path.join(process.env.APPDATA,'映序','last-project.json'),'utf8'));
  const p=await engine.loadProject(pointer.path);p.script=await engine.readScript(p.script.path);
  const result=restoreDialogue(p);
  const report={version:require('../package.json').version,project:p.name,readOnly:true,originalProjectUnchanged:true,requested:result.inserted+result.skipped,inserted:result.inserted,skipped:result.skipped,
    sourceRanges:result.project.clips.filter(c=>c.audioRole==='original').map(c=>({start:c.start,end:c.end})),reason:result.reason||'Only source dialogue with a sufficiently close transcript was inserted in the in-memory copy.'};
  await fs.writeFile('docs/user-dialogue-check.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
})().catch(error=>{console.error(error);process.exitCode=1;});
