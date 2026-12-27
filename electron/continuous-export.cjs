// Export keeps the original edit rows and sidecar captions. A contiguous run of
// accepted 1x narration clips can be encoded as one physical clip; Jianying's
// existing worker can merge its video segments by a shared synthetic sentenceId.
const {clipSource,samePath}=require('./multi-source.cjs');
const frames=c=>Number.isInteger(c?.durationFrames)&&c.durationFrames>0?c.durationFrames:Math.round((c.end-c.start)*30);
const originalSpeed=c=>Math.abs((c.speed??1)-1)<.001&&Math.abs((c.end-c.start)*30-frames(c))<.001&&Math.abs(c.start*30-Math.round(c.start*30))<.001;
function mayJoin(project,a,b){
  return Boolean(a&&b&&a.matchId&&b.matchId&&!a.weak&&!b.weak&&a.audioRole!=='original'&&b.audioRole!=='original'&&originalSpeed(a)&&originalSpeed(b)&&
    Math.round(a.end*30)===Math.round(b.start*30)&&Math.abs(a.end-b.start)<.001&&samePath(clipSource(project,a)?.path,clipSource(project,b)?.path));
}
function mergeForVideo(project){
  const clips=[];
  for(const c of project.clips||[]){const previous=clips.at(-1);if(mayJoin(project,previous,c)){previous.end=c.end;delete previous.durationFrames;delete previous.speed;}else clips.push({...c});}
  return {...project,clips};
}
function assignDraftRunIds(project){
  if(!(project.clips||[]).some(c=>c.matchId))return project;
  let run=0,previous=null;
  return {...project,clips:project.clips.map(c=>{if(!mayJoin(project,previous,c))run++;previous=c;return {...c,sentenceId:run};})};
}
module.exports={mayJoin,mergeForVideo,assignDraftRunIds};
