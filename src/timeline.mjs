const snap=s=>Math.round(s*30)/30;
const uuid=()=>globalThis.crypto.randomUUID();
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
    clips.splice(i,1,{...c,end:at},{...c,id:uuid(),start:at,label:c.label+' · 后段'});
  }else if(action.type==='trim'){
    const start=action.edge==='start'?Math.max(0,Math.min(c.end-1/30,snap(action.at))):c.start;
    const end=action.edge==='end'?Math.max(c.start+1/30,Math.min(project.source.duration,snap(action.at))):c.end;
    clips[i]={...c,start,end};
  }else if(action.type==='replace'){
    const duration=c.end-c.start;
    const start=Math.max(0,Math.min(project.source.duration-duration,snap(action.start)));
    clips[i]={...c,start,end:start+duration,posterUrl:action.posterUrl||undefined,weak:false};
  }else throw new Error('不支持的镜头操作');
  if(clips.length>500)throw new Error('最多支持 500 个镜头');
  let matches=project.matches;
  if(action.type==='replace'&&c.matchId&&matches){
    matches=matches.map(row=>{if(row.id!==c.matchId)return row;const index=row.candidates.findIndex(candidate=>Math.abs(candidate.start-action.start)<.05);return index<0?row:{...row,selected:index,confirmed:true,weak:false};});
  }
  return {...project,clips,...(matches?{matches}:{})};
}
