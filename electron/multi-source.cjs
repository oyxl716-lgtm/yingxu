const path=require('node:path');

function samePath(a,b){
  if(!a||!b)return false;
  return path.normalize(String(a)).toLowerCase()===path.normalize(String(b)).toLowerCase();
}

function projectSources(project){
  if(Array.isArray(project?.sources)&&project.sources.length)return project.sources;
  return project?.source?[project.source]:[];
}

function clipSource(project,clip){
  const list=projectSources(project);
  if(!list.length)return null;
  if(clip?.sourcePath){
    const hit=list.find(s=>samePath(s.path,clip.sourcePath));
    if(hit)return hit;
  }
  return list[0];
}

function resolveVirtualTime(source,t){
  const time=Math.max(0,Number(t)||0);
  const entries=source?._virtualSources;
  if(!Array.isArray(entries)||!entries.length){
    const dur=Number(source?.duration)||0;
    return {source,index:0,offset:0,end:dur,localTime:Math.min(dur,time)};
  }
  for(const entry of entries){
    if(time<entry.end-1e-6){
      return {
        source:entry.source,
        index:entry.index,
        offset:entry.offset,
        end:entry.end,
        localTime:Math.max(0,Math.min(entry.source.duration,time-entry.offset)),
      };
    }
  }
  const last=entries[entries.length-1];
  return {
    source:last.source,
    index:last.index,
    offset:last.offset,
    end:last.end,
    localTime:Math.max(0,Math.min(last.source.duration,time-last.offset)),
  };
}

function toVirtualTime(virtualSource,sourcePath,localTime){
  const t=Math.max(0,Number(localTime)||0);
  const entries=virtualSource?._virtualSources;
  if(!Array.isArray(entries)||!entries.length)return t;
  const entry=entries.find(e=>samePath(e.source.path,sourcePath))||entries[0];
  return entry.offset+Math.max(0,Math.min(entry.source.duration,t));
}

function sourceBoundEnd(source,start){
  const resolved=resolveVirtualTime(source,start);
  return resolved.end;
}

function findSourceAnalysis(project,src,index){
  const list=project?.analysis?.sources;
  if(Array.isArray(list)){
    const byPath=list.find(item=>samePath(item?.path,src.path));
    if(byPath)return byPath;
    if(list[index])return list[index];
  }
  if(index===0&&project?.analysis?.source)return project.analysis.source;
  return null;
}

function buildMergedTranscript(project,entries){
  const segments=[];
  let firstAnalysis=null;
  for(const entry of entries){
    const item=findSourceAnalysis(project,entry.source,entry.index);
    if(!item?.segments?.length)continue;
    if(!firstAnalysis)firstAnalysis=item;
    for(const seg of item.segments){
      const start=entry.offset+Math.max(0,Math.min(entry.source.duration,Number(seg.start)||0));
      const end=entry.offset+Math.max(0,Math.min(entry.source.duration,Number(seg.end)||0));
      if(end<=start)continue;
      const shifted={
        ...seg,
        start,
        end,
        sourceIndex:entry.index,
        sourcePath:entry.source.path,
      };
      if(Array.isArray(seg.words)){
        shifted.words=seg.words.map(w=>({
          ...w,
          start:entry.offset+Math.max(0,Math.min(entry.source.duration,Number(w.start)||0)),
          end:entry.offset+Math.max(0,Math.min(entry.source.duration,Number(w.end)||0)),
        }));
      }
      segments.push(shifted);
    }
  }
  if(!segments.length&&project?.analysis?.source?.segments?.length){
    return project.analysis.source;
  }
  return {
    ...(firstAnalysis||{}),
    fingerprint:entries.map(e=>findSourceAnalysis(project,e.source,e.index)?.fingerprint||e.source.path).join('+'),
    segments,
  };
}

function virtualizeProject(project){
  const sources=projectSources(project);
  if(sources.length<=1){
    return {virtualProject:project,entries:null,isMulti:false};
  }
  let cursor=0;
  const entries=sources.map((src,index)=>{
    const offset=Math.round(cursor*30)/30;
    const dur=Math.max(0,Number(src.duration)||0);
    cursor=offset+dur;
    return {index,source:src,offset,end:cursor};
  });
  const virtualSource={
    ...sources[0],
    duration:cursor,
    hasAudio:sources.some(s=>s.hasAudio),
    _virtualSources:entries,
  };
  const mergedTranscript=buildMergedTranscript(project,entries);
  const virtualClips=Array.isArray(project.clips)?project.clips.map(c=>{
    const entry=entries.find(e=>samePath(e.source.path,c.sourcePath))||entries[0];
    const start=entry.offset+Math.max(0,Math.min(entry.source.duration,c.start));
    const end=entry.offset+Math.max(0,Math.min(entry.source.duration,c.end));
    const {sourcePath:_sp,...rest}=c;
    return {...rest,start,end};
  }):[];
  const virtualMatches=Array.isArray(project.matches)?project.matches.map(r=>({
    ...r,
    candidates:(r.candidates||[]).map(c=>{
      const entry=entries.find(e=>samePath(e.source.path,c.sourcePath))||entries[0];
      const {sourcePath:_sp,sourceName:_sn,sourceIndex:_si,...rest}=c;
      return {
        ...rest,
        start:entry.offset+Math.max(0,Math.min(entry.source.duration,c.start)),
        end:entry.offset+Math.max(0,Math.min(entry.source.duration,c.end)),
      };
    }),
    ...(Array.isArray(r.segments)?{segments:r.segments.map(seg=>{
      const entry=entries.find(e=>samePath(e.source.path,seg.sourcePath))||entries[0];
      const {sourcePath:_sp,...rest}=seg;
      return {...rest,start:entry.offset+seg.start,end:entry.offset+seg.end};
    })}:{}),
  })):undefined;
  const virtualProject={
    ...project,
    source:virtualSource,
    sources:[virtualSource],
    clips:virtualClips,
    ...(virtualMatches?{matches:virtualMatches}:{}),
    analysis:{
      ...(project.analysis||{}),
      source:mergedTranscript,
    },
  };
  return {virtualProject,entries,isMulti:true};
}

function mapIntervalToPhysical(virtualSource,start,end){
  const hit=resolveVirtualTime(virtualSource,start);
  const dur=hit.source.duration;
  const localStart=Math.max(0,Math.min(dur,Number(start)-hit.offset));
  const localEnd=Math.max(localStart+1/30,Math.min(dur,Number(end)-hit.offset));
  return {
    entry:hit,
    sourcePath:hit.source.path,
    sourceName:hit.source.name,
    sourceIndex:hit.index,
    start:Math.round(localStart*30)/30,
    end:Math.round(Math.min(dur,localEnd)*30)/30,
  };
}

function demapVirtualResult(originalProject,virtualProject){
  const vSource=virtualProject?.source;
  if(!vSource?._virtualSources?.length)return virtualProject;
  const clips=(virtualProject.clips||[]).map(c=>{
    const mapped=mapIntervalToPhysical(vSource,c.start,c.end);
    return {
      ...c,
      sourcePath:mapped.sourcePath,
      start:mapped.start,
      end:Math.min(mapped.entry.source.duration,mapped.end),
    };
  });
  const matches=Array.isArray(virtualProject.matches)?virtualProject.matches.map(row=>({
    ...row,
    candidates:(row.candidates||[]).map(cand=>{
      const mapped=mapIntervalToPhysical(vSource,cand.start,cand.end);
      return {
        ...cand,
        sourcePath:mapped.sourcePath,
        sourceName:mapped.sourceName,
        sourceIndex:mapped.sourceIndex,
        start:mapped.start,
        end:Math.min(mapped.entry.source.duration,mapped.end),
      };
    }),
    ...(Array.isArray(row.segments)?{segments:row.segments.map(seg=>{
      const mapped=mapIntervalToPhysical(vSource,seg.start,seg.end);
      return {...seg,sourcePath:mapped.sourcePath,start:mapped.start,end:Math.min(mapped.entry.source.duration,mapped.end)};
    })}:{}),
  })):undefined;
  return {
    ...originalProject,
    ...virtualProject,
    source:originalProject.source,
    sources:projectSources(originalProject),
    clips,
    ...(matches?{matches}:{}),
    analysis:originalProject.analysis,
  };
}

module.exports={
  samePath,
  projectSources,
  clipSource,
  resolveVirtualTime,
  toVirtualTime,
  sourceBoundEnd,
  findSourceAnalysis,
  buildMergedTranscript,
  virtualizeProject,
  demapVirtualResult,
};
