// One frame clock for preview, MP4 sound and the editable Jianying audio tracks.
export function audioPlan(project){
  let target=0,voice=0;
  return (project.clips||[]).map(clip=>{
    const frames=Math.max(1,Math.round((clip.end-clip.start)*30)),original=clip.audioRole==='original';
    const mode=project.settings.audio;
    const kind=mode==='mute'?'silence':mode==='source'?'source':original?(mode==='story'?'source':'silence'):'voice';
    const item={clipId:clip.id,kind,start:target/30,duration:frames/30,sourceStart:clip.start,voiceStart:voice/30,original};
    target+=frames;if(!original)voice+=frames;return item;
  });
}
