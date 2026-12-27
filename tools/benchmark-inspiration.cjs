// Compare two saved Yingxu projects without calling a model or altering them.
// Run: node tools/benchmark-inspiration.cjs old.yingxu new.yingxu
const fs=require('node:fs');
const path=require('node:path');
const normalize=p=>path.normalize(String(p||'')).toLowerCase();
function assess(project){
  const clips=project.clips||[],matches=project.matches||[],used=new Map();
  let frames=0,jumps=0,runs=0,maxRun=0,run=0,repeated=0,nonOriginalSpeed=0,prev=null,originals=0,shortRuns=0;
  const flush=()=>{if(run){runs++;maxRun=Math.max(run,maxRun);if(run<45)shortRuns++;run=0;}};
  for(const c of clips){
    if(c.audioRole==='original'){originals++;flush();prev=null;continue;}
    const start=Math.round(c.start*30),end=Math.round(c.end*30),length=Number.isInteger(c.durationFrames)&&c.durationFrames>0?c.durationFrames:Math.max(1,end-start),src=normalize(c.sourcePath||project.source?.path);
    frames+=length;if(Math.abs(Number(c.speed??((end-start)/length))-1)>.001||Math.abs(length-(end-start))>1)nonOriginalSpeed++;
    if(prev&&(prev.src!==src||Math.abs(prev.end-start)>1)){jumps++;flush();}
    run+=length;const spans=used.get(src)||[];
    if(spans.some(s=>Math.min(s.end,end)-Math.max(s.start,start)>7))repeated++;
    spans.push({start,end});used.set(src,spans);prev={src,end};
  }
  flush();return {narrationRows:matches.length,editableClips:clips.length,originalDialogueClips:originals,narrationSeconds:Number((frames/30).toFixed(2)),jumpCuts:jumps,continuousRuns:runs,shortRuns,longestContinuousSeconds:Number((maxRun/30).toFixed(2)),repeatedSourceClips:repeated,nonOriginalSpeedClips:nonOriginalSpeed,pendingRows:matches.filter(r=>r.needsReview||r.weak||!r.confirmed).length};
}
if(require.main===module){
  const files=process.argv.slice(2);if(!files.length){console.error('Usage: node tools/benchmark-inspiration.cjs old.yingxu new.yingxu');process.exitCode=1;}
  else console.log(JSON.stringify(files.map(file=>({file:path.basename(file),...assess(JSON.parse(fs.readFileSync(file,'utf8')))})),null,2));
}
module.exports={assess};
