const snap=s=>Math.round(s*30)/30;
const uuid=()=>globalThis.crypto.randomUUID();
const clipSourceDuration=(project,clip)=>{
  const list=Array.isArray(project?.sources)&&project.sources.length?project.sources:(project?.source?[project.source]:[]);
  const found=clip?.sourcePath?list.find(s=>s.path===clip.sourcePath):null;
  return Number((found||list[0])?.duration)||0;
};
export function editTimeline(project,action){
  const clips=project.clips.map(c=>({...c})),i=clips.findIndex(c=>c.id===action.id),c=clips[i];
  if(!c)throw new Error('请先选择镜头');
  if(action.type==='remove')clips.splice(i,1);
  else if(action.type==='duplicate')clips.splice(i+1,0,{...c,id:uuid(),label:c.label+' · 副本'});
  else if(action.type==='reorder'){
    let target=clips.findIndex(c=>c.id===action.target);
    if(target<0||target===i)return project;
    clips.splice(i,1);target=clips.findIndex(c=>c.id===action.target)+(action.after?1:0);clips.splice(target,0,c);
  }else if(action.type==='split'){
    const at=snap(action.at);
    if(at-c.start<1/30-1e-6||c.end-at<1/30-1e-6)throw new Error('请把播放头移到镜头中间再分割');
    const first={...c,end:at},second={...c,id:uuid(),start:at,label:c.label+' · 后段'};
    delete first.durationFrames;delete first.speed;delete second.durationFrames;delete second.speed;
    clips.splice(i,1,first,second);
  }else if(action.type==='trim'){
    const maxDur=clipSourceDuration(project,c);
    const start=action.edge==='start'?Math.max(0,Math.min(c.end-1/30,snap(action.at))):c.start;
    const end=action.edge==='end'?Math.max(c.start+1/30,Math.min(maxDur,snap(action.at))):c.end;
    const updated={...c,start,end};
    delete updated.durationFrames;delete updated.speed;
    clips[i]=updated;
  }else if(action.type==='confirm'){
    if(!c.weak)return project;
    clips[i]={...c,weak:false};
  }else if(action.type==='replace'){
    const duration=c.end-c.start;
    const nextPath=action.sourcePath||c.sourcePath;
    const maxDur=clipSourceDuration(project,{...c,sourcePath:nextPath});
    const start=Math.max(0,Math.min(maxDur-duration,snap(action.start)));
    const replaced={...c,start,end:start+duration,...(nextPath?{sourcePath:nextPath}:{}),posterUrl:action.posterUrl||undefined,weak:false};
    delete replaced.durationFrames;delete replaced.speed;
    clips[i]=replaced;
  }else throw new Error('不支持的镜头操作');
  if(clips.length>500)throw new Error('最多支持 500 个镜头');
  let matches=project.matches;
  if(action.type==='confirm'&&c.matchId&&matches){
    matches=matches.map(row=>{
      if(row.id!==c.matchId)return row;
      const pending=clips.some(part=>part.matchId===row.id&&part.audioRole!=='original'&&part.weak===true);
      const index=Number.isInteger(row.selected)?row.selected:0;
      return {...row,confirmed:!pending,weak:pending,needsReview:pending,candidates:row.candidates.map((cand,j)=>!pending&&j===index?{...cand,reviewStatus:'manual'}:cand),review:{index:pending?-1:index,reason:pending?'仍有其他拼接镜头需要核验':'用户已确认当前画面'}};
    });
  }
  if(action.type==='replace'&&c.matchId&&matches){
    matches=matches.map(row=>{
      if(row.id!==c.matchId)return row;
      const index=row.candidates.findIndex(candidate=>Math.abs(candidate.start-action.start)<.05&&(!action.sourcePath||candidate.sourcePath===action.sourcePath));
      if(index<0)return row;
      const parts=clips.filter(part=>part.matchId===row.id&&part.audioRole!=='original');
      const pending=parts.some(part=>part.weak===true);
      const candidates=row.candidates.map((candidate,i)=>i===index?{...candidate,reviewStatus:'manual'}:candidate);
      return {...row,candidates,selected:index,confirmed:!pending,weak:pending,needsReview:pending,
        review:{index:pending?-1:index,reason:pending?'仍有其他拼接镜头需要核验':'用户已手动采用画面'},
        segments:parts.length>1?parts.map(part=>({start:part.start,end:part.end,durationFrames:Math.round((part.end-part.start)*30),...(part.sourcePath?{sourcePath:part.sourcePath}:{})})):undefined};
    });
  }
  return {...project,clips,...(matches?{matches}:{})};
}
