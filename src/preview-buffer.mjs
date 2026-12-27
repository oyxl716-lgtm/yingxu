import {clipTimelineDuration} from '../shared/audio-plan.mjs';

const sources=p=>p?.sources?.length?p.sources:p?.source?[p.source]:[];
const source=(p,c)=>sources(p).find(s=>s.path===c?.sourcePath)||sources(p)[0];
const speed=c=>(c.end-c.start)/(clipTimelineDuration(c)||1);

export function continuousCut(project,previous,next){
  return Boolean(previous&&next&&source(project,previous)?.path===source(project,next)?.path&&Math.abs(previous.end-next.start)<.034&&Math.abs(speed(previous)-1)<.001&&Math.abs(speed(next)-1)<.001);
}

// Look beyond natural contiguous cuts so the standby decoder can start before
// a short preceding clause is reached.
export function nextPreviewCut(project,clipId){
  const clips=project?.clips||[],index=clips.findIndex(c=>c.id===clipId);
  if(index<0)return null;
  for(let i=index+1;i<clips.length;i++){
    if(continuousCut(project,clips[i-1],clips[i]))continue;
    const src=source(project,clips[i]);
    return src?.url?{clipId:clips[i].id,url:src.url,time:clips[i].start,rate:speed(clips[i])}:null;
  }
  return null;
}

export function prepareVideo(video,target){
  if(!video||!target)return;
  video.muted=true;video.pause();video.preload='auto';
  if(video.getAttribute('src')!==target.url){video.removeAttribute('poster');video.setAttribute('src',target.url);}
  else seekPreparedVideo(video,target);
}

export function seekPreparedVideo(video,target){
  if(!video||!target||video.getAttribute('src')!==target.url||video.readyState<1)return;
  if(Math.abs(video.currentTime-target.time)>.015)video.currentTime=target.time;
  video.playbackRate=target.rate||1;
}

export function preparedVideoReady(video,target,url,time){
  return Boolean(video&&target&&target.url===url&&Math.abs(target.time-time)<.025&&video.getAttribute('src')===url&&video.readyState>=2&&!video.seeking&&Math.abs(video.currentTime-time)<.045);
}
