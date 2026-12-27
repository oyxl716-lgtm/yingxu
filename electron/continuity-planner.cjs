// A shot may span several narration rows. Optimize source-time continuity, not
// the number of editable timeline items. All proposed changes are frame exact,
// stay inside known scene boundaries and require visual approval before adoption.
const {resolveVirtualTime}=require('./multi-source.cjs');
const FPS=30;
const frame=t=>Math.round(Number(t)*FPS);
const span=row=>Math.max(0,frame(row.voiceEnd)-frame(row.voiceStart));
const switchRE=/(?:与此同时|另一边|另一头|镜头一转|画面一转|数年后|多年后|几天后|次日|翌日|转眼间|回忆起|回到过去|从前|此前|后来到了|另一方面)/;
const actionRE=/(?:推开|关上|跑向|冲进|举起|扔下|捡起|倒下|站起|转身|走进|走出|跳下|拉开|抓住|撞倒|拍桌|扛起|拔出|拿出|打开|挥手|递给|跪下|摔倒|抬起)/;
const overlap=(a,b)=>Math.max(0,Math.min(a.end,b.end)-Math.max(a.start,b.start));
function rowPieces(row){
  const frames=span(row),c=row.candidates?.[row.selected];
  if(!frames||!c||!Number.isFinite(c.start))return [];
  const segs=row.segments;
  if(Array.isArray(segs)&&segs.length>1){
    const parts=segs.map(s=>({start:frame(s.start),end:frame(s.start)+(Number.isInteger(s.durationFrames)&&s.durationFrames>0?s.durationFrames:frame(s.end)-frame(s.start))}));
    if(parts.every(p=>p.end>p.start)&&parts.reduce((n,p)=>n+p.end-p.start,0)===frames)return parts;
  }
  return [{start:frame(c.start),end:frame(c.start)+frames}];
}
function sameFlow(a,b){
  return Boolean(a&&b&&!switchRE.test(String(b.text||''))&&Math.abs(frame(a.voiceEnd)-frame(b.voiceStart))<=2&&
    ((a.scriptText&&a.scriptText===b.scriptText)||(Number.isInteger(a.sentenceId)&&a.sentenceId===b.sentenceId)));
}
function sameSource(source,a,b){
  return resolveVirtualTime(source,Math.max(0,a)/FPS).index===resolveVirtualTime(source,Math.max(0,b)/FPS).index;
}
function contiguous(source,a,b){return a&&b&&Math.abs(a.end-b.start)<=1&&sameSource(source,a.end-1,b.start);}
function cuts(source,parts){let n=0;for(let i=1;i<parts.length;i++)if(!contiguous(source,parts[i-1],parts[i]))n++;return n;}
function measureRows(project,rows){
  let discontinuities=0,withinFlow=0,shortPieces=0,frames=0,longestRun=0,run=0,previous=null,prevRow=null;
  for(const row of rows){
    for(const p of rowPieces(row)){
      const len=p.end-p.start;frames+=len;
      if(previous&&!contiguous(project.source,previous,p)){
        discontinuities++;if(prevRow===row||sameFlow(prevRow,row))withinFlow++;
        if(run<45)shortPieces++;longestRun=Math.max(longestRun,run);run=0;
      }
      run+=len;previous=p;prevRow=row;
    }
  }
  if(run&&run<45)shortPieces++;longestRun=Math.max(longestRun,run);
  return {discontinuities,withinFlow,shortRuns:shortPieces,continuousRuns:frames?discontinuities+1:0,longestRunSeconds:Number((longestRun/FPS).toFixed(2)),narrationSeconds:Number((frames/FPS).toFixed(2))};
}
function makeSceneLookup(scenes){
  const ordered=(scenes||[]).filter(s=>!s.unindexed&&Number.isFinite(s.start)&&s.end>s.start).map(s=>({...s,first:Math.ceil(s.start*FPS-1e-6),last:Math.floor(s.end*FPS+1e-6)})).sort((a,b)=>a.first-b.first);
  return t=>{let lo=0,hi=ordered.length;while(lo<hi){const m=(lo+hi)>>1;if(ordered[m].first<=t)lo=m+1;else hi=m;}const s=ordered[lo-1];return s&&t<s.last?s:null;};
}
function blockedIntervals(reserved){return (reserved||[]).filter(r=>Number.isFinite(r.start)&&r.end>r.start).map(r=>({start:Math.floor(r.start*FPS),end:Math.ceil(r.end*FPS)}));}
function makeGuard(project,scenes,reserved){
  const lookup=makeSceneLookup(scenes),blocked=blockedIntervals(reserved);
  const sameShot=(a,b)=>a&&b&&a.first===b.first&&a.last===b.last;
  const compatible=(a,b)=>{
    if(sameShot(a,b))return true;
    if(!a||!b||!a.setting||!b.setting||String(a.setting).trim()!==String(b.setting).trim())return false;
    const people=Array.isArray(a.people)?a.people.map(x=>String(x).trim()).filter(Boolean):[];
    const other=Array.isArray(b.people)?b.people.map(x=>String(x).trim()).filter(Boolean):[];
    return people.some(name=>other.includes(name));
  };
  // Natural cuts already present in the original film are permitted when every
  // traversed shot has matching location and a shared visible character. Missing
  // metadata means we do not assume shot-to-shot compatibility.
  const continuousEvent=(p,anchor)=>{
    let cursor=p.start;
    for(let n=0;n<8&&cursor<p.end;n++){
      const shot=lookup(cursor);if(!shot||!compatible(anchor,shot))return false;
      if(p.end<=shot.last)return true;
      const next=lookup(shot.last)||lookup(shot.last+1);
      if(!next||next.first>shot.last+1||next.last<=shot.last)return false;
      cursor=Math.max(shot.last,next.first);
    }
    return false;
  };
  return {lookup,valid:(p)=>p.start>=0&&p.end>p.start&&p.end<=Math.floor((project.source?.duration||0)*FPS+1e-6)&&sameSource(project.source,p.start,p.end-1)&&!blocked.some(r=>overlap(r,p)>0),
    inShot:(p)=>{const shot=lookup(p.start);return shot&&p.end<=shot.last?shot:null;},continuousEvent};
}
// Beam-search each continuous script passage. It considers both a forward
// continuation and an earlier start that leads exactly into the next verified
// shot. Strong action matches can move only very slightly inside the same shot.
function proposeContinuity(project,rows,scenes=[],reserved=[]){
  const guard=makeGuard(project,scenes,reserved),original=rows.map(rowPieces),groups=[];
  let i=0;
  while(i<rows.length){let j=i+1;while(j<rows.length&&j-i<24&&rows[j].voiceEnd-rows[i].voiceStart<=60&&sameFlow(rows[j-1],rows[j]))j++;
    if(j-i>1){
      let beam=[{cost:0,path:[],tail:original[i-1]?.at(-1)}];
      for(let k=i;k<j;k++){
        const base=original[k],row=rows[k],length=span(row),next=original[k+1]?.[0];
        if(!base.length||!length){beam=[];break;}
        const nextBeam=[];
        for(const state of beam){
          const variants=[{parts:base,moved:false,drift:0}];
          const oldShot=guard.lookup(base[0].start),action=actionRE.test(String(row.text||''));
          const maxDrift=(row.weak||row.needsReview?5:action?1.5:3.5)*FPS;
          const starts=[...(state.tail&&k>i?[state.tail.end]:[]),...(next&&k+1<j?[next.start-length]:[])];
          for(const start of new Set(starts)){
            const part={start,end:start+length},drift=Math.abs(start-base[0].start);
            if(drift>maxDrift||(drift===0&&base.length===1)||!oldShot||!guard.valid(part)||!guard.continuousEvent(part,oldShot))continue;
            variants.push({parts:[part],moved:true,drift});
          }
          for(const v of variants){
            const jump=state.tail&&!contiguous(project.source,state.tail,v.parts[0])?1:0;
            const cost=state.cost+2.8*(jump+cuts(project.source,v.parts))+0.3*Math.max(0,v.parts.length-1)+(v.moved?.15+v.drift/FPS*(action?.65:.25):0);
            nextBeam.push({cost,path:[...state.path,v],tail:v.parts.at(-1)});
          }
        }
        nextBeam.sort((a,b)=>a.cost-b.cost);
        const seen=new Set();beam=nextBeam.filter(v=>{const key=v.tail.start+':'+v.tail.end;if(seen.has(key))return false;seen.add(key);return true;}).slice(0,8);
      }
      if(beam.length){
        const after=original[j]?.[0];const best=beam.sort((a,b)=>(a.cost+2.8*(after&&!contiguous(project.source,a.tail,after)?1:0))-(b.cost+2.8*(after&&!contiguous(project.source,b.tail,after)?1:0)))[0];
        const before=original[i-1]?.at(-1),oldParts=[...(before?[before]:[]),...original.slice(i,j).flat(),...(after?[after]:[])];
        const newParts=[...(before?[before]:[]),...best.path.flatMap(v=>v.parts),...(after?[after]:[])];
        if(cuts(project.source,newParts)<cuts(project.source,oldParts)){
          const changes=best.path.flatMap((v,n)=>v.moved?[{index:i+n,row:rows[i+n],parts:v.parts.map(p=>({start:p.start/FPS,end:p.end/FPS})),start:v.parts[0].start/FPS}]:[]);
          // Never repeat a source span already used in another narration row.
          const modified=new Set(changes.map(c=>c.index));
          const safe=changes.every(change=>change.parts.every(p=>{
            const interval={start:frame(p.start),end:frame(p.end)};
            return original.every((parts,k)=>k===change.index||modified.has(k)||!parts.some(old=>overlap(old,interval)>2))&&changes.every(other=>other.index===change.index||!other.parts.some(old=>overlap({start:frame(old.start),end:frame(old.end)},interval)>2));
          }));
          if(changes.length&&safe)groups.push({start:i,end:j,changes});
        }
      }
    }
    i=j;
  }
  return groups;
}
function applyVerifiedMove(row,parts,reason,candidateBase){
  const first=parts[0],old=candidateBase||row.candidates?.[row.selected];
  const candidate={...old,start:first.start,end:first.end,text:reason||'连续原片画面已复核',method:'semantic',reviewStatus:'verified'};
  // A different timecode must not inherit an old unmatched retrieval score.
  if(!old||Math.abs(old.start-first.start)>.06){candidate.score=0;delete candidate.signals;delete candidate.scoreBasis;}
  row.candidates=[candidate,...(row.candidates||[]).filter(c=>Math.abs(c.start-first.start)>.05)].slice(0,4);
  row.selected=0;row.confirmed=true;row.weak=false;row.needsReview=false;row.evidence='direct';row.review={index:0,reason:candidate.text};
  if(parts.length>1)row.segments=parts.map(p=>({...p,durationFrames:frame(p.end)-frame(p.start)}));else delete row.segments;
  row._reviewedRange={start:first.start,end:first.end};
  row._reviewedPieces=parts.map(p=>({start:p.start,end:p.end}));
}
module.exports={FPS,frame,span,rowPieces,sameFlow,measureRows,makeGuard,proposeContinuity,applyVerifiedMove};
