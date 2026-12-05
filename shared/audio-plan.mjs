// One frame clock for preview, MP4 sound and the editable Jianying audio tracks.
export function clipTimelineFrames(clip){
  return Number.isInteger(clip?.durationFrames)&&clip.durationFrames>0
    ?clip.durationFrames
    :Math.max(1,Math.round((clip.end-clip.start)*30));
}
export function clipTimelineDuration(clip){
  return clipTimelineFrames(clip)/30;
}
export function audioPlan(project){
  let target=0,voice=0;
  return (project.clips||[]).map(clip=>{
    const frames=clipTimelineFrames(clip),original=clip.audioRole==='original';
    const srcDur=Math.max(1/30,Number(clip.end)-Number(clip.start));
    const speed=Number.isFinite(clip.speed)&&clip.speed>0?clip.speed:(srcDur/(frames/30));
    const mode=project.settings.audio;
    const kind=mode==='mute'?'silence':mode==='source'?'source':original?(mode==='story'?'source':'silence'):'voice';
    const item={clipId:clip.id,kind,start:target/30,duration:frames/30,sourceStart:clip.start,sourceEnd:clip.end,speed,voiceStart:voice/30,original};
    target+=frames;if(!original)voice+=frames;return item;
  });
}
