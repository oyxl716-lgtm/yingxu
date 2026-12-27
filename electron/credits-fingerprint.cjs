const fs=require('node:fs/promises'),path=require('node:path'),engine=require('./engine.cjs');
const WINDOW=180,HOP=1365/11025,DELAY=2.6;
const pop=x=>{x=x>>>0;x=x-((x>>>1)&0x55555555);x=(x&0x33333333)+((x>>>2)&0x33333333);return (((x+(x>>>4))&0x0f0f0f0f)*0x01010101)>>>24;};
async function fingerprints(file,edge,signal){
  const argv=['-hide_banner','-v','error',...(edge==='tail'?['-sseof','-'+WINDOW]:[]),'-i',file,'-map','0:a:0','-vn','-sn','-t',String(WINDOW),'-ac','1','-f','chromaprint','-algorithm','1','-fp_format','raw','pipe:1'];
  const raw=await engine.run(engine.findTool('ffmpeg'),argv,{signal,timeout:18000,maxBytes:100000});return Array.from({length:Math.floor(raw.length/4)},(_,i)=>raw.readUInt32LE(i*4));
}
// Long, aligned intervals of near-identical spectral fingerprints. Matching one
// isolated chord or silence cannot establish a repeated opening/end sequence.
function repeatedRun(a,b){
  let best=null;
  for(let delta=-(a.length-1);delta<b.length;delta++){
    const lo=Math.max(0,-delta),hi=Math.min(a.length,b.length-delta);
    if(hi-lo<180)continue;
    let run=-1,last=-1,good=0,bad=0,informative=0;
    const consider=()=>{if(run>=0&&last-run>=180&&good/(last-run+1)>=.80&&informative>=100){const score=last-run+1;if(!best||score>best.score)best={first:run,last,delta,score,ratio:good/(last-run+1)};}};
    for(let i=lo;i<hi;i++){
      const close=pop(a[i]^b[i+delta])<=7;
      // Very low-information constant fingerprints must not count as evidence.
      const varied=i>lo&&pop(a[i]^a[i-1])>=2;
      if(close){if(run<0){run=i;good=0;informative=0;}good++;if(varied)informative++;last=i;bad=0;}
      else if(run>=0&&++bad>8){consider();run=-1;last=-1;good=0;bad=0;informative=0;}
    }
    consider();
  }
  return best;
}
module.exports={WINDOW,HOP,DELAY,fingerprints,repeatedRun};
