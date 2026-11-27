// Align script clauses to recorded words. Never regroup across script sentences.
const crypto=require('node:crypto');
const normalize=s=>String(s||'').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
const frame=s=>Math.round(s*30);

function paragraphs(text){
  return require('./original-dialogue.cjs').parseScript(text).filter(p=>p.kind==='narration').map(p=>p.text)
    .filter(s=>!/^.{1,12}[：:][“「]/.test(s));
}
function timedCharacters(voice){
  const chars=[];
  for(const segment of voice.segments||[]){
    const words=segment.words?.length?segment.words:[{...segment,estimated:true}];
    for(const word of words){
      const text=normalize(word.text),start=Math.max(0,word.start),end=Math.min(voice.duration,word.end);
      if(!text||!Number.isFinite(start)||!Number.isFinite(end)||end<=start)continue;
      for(let i=0;i<text.length;i++)chars.push({text:text[i],start:start+(end-start)*i/text.length,
        end:start+(end-start)*(i+1)/text.length,estimated:word.estimated===true,tokenStart:start,tokenEnd:end});
    }
  }
  return chars;
}
function alignment(source,target){
  const n=source.length,m=target.length;
  if(!n||!m||n*m>25000000)return null;
  const trace=new Uint8Array((n+1)*(m+1));let prior=new Uint32Array(m+1),current=new Uint32Array(m+1);
  for(let j=0;j<=m;j++){prior[j]=j;trace[j]=2;}
  for(let i=1;i<=n;i++){
    current[0]=i;trace[i*(m+1)]=1;
    for(let j=1;j<=m;j++){
      const a=prior[j-1]+(source[i-1]===target[j-1]?0:1),b=prior[j]+1,c=current[j-1]+1;
      const cost=Math.min(a,b,c);current[j]=cost;trace[i*(m+1)+j]=cost===a?0:cost===b?1:2;
    }
    [prior,current]=[current,prior];
  }
  if(1-prior[m]/Math.max(n,m)<.55)return null;
  const mapping=new Int32Array(n).fill(-1);let i=n,j=m;
  while(i||j){if(!i){j--;continue;}if(!j){i--;continue;}const direction=trace[i*(m+1)+j];
    if(!direction){mapping[--i]=--j;}else if(direction===1)i--;else j--;}
  return mapping;
}
function clauses(paragraph){
  const out=[];let prefix='';
  for(const part of paragraph.match(/[^，,。！？!?；;：:]+[，,。！？!?；;：:]*/g)||[]){
    const text=prefix+part.trim();prefix='';
    // Connectives are attached to the following action, but never cross a full stop.
    if(normalize(text).length<5&&!/[。！？!?；;]$/.test(text)){prefix=text;continue;}
    out.push(text);
  }
  if(prefix){if(out.length)out[out.length-1]+=prefix;else out.push(prefix);}
  return out;
}
function alignNarration(voice,script){
  if(!voice?.segments?.length)throw new Error('请先识别解说配音。');
  const chars=timedCharacters(voice),heard=chars.map(c=>c.text).join('');
  if(!chars.length)throw new Error('配音识别结果没有有效时间，请重新识别。');
  const pars=paragraphs(script?.text),scriptText=pars.join('\n'),target=normalize(scriptText);
  const map=alignment(target,heard),units=[];
  if(map){
    let offset=0;
    for(const paragraph of pars)for(const text of clauses(paragraph)){
      const count=normalize(text).length,indices=Array.from(map.slice(offset,offset+count)).filter(i=>i>=0);offset+=count;
      if(!indices.length)continue;
      units.push({text,scriptText:paragraph,first:indices[0],last:indices.at(-1)});
    }
  }else{
    let offset=0;
    for(const segment of voice.segments){
      const count=timedCharacters({duration:voice.duration,segments:[segment]}).length;
      if(count)units.push({text:segment.text,scriptText:segment.text,first:offset,last:offset+count-1});
      offset+=count;
    }
  }
  const rows=[];let cursor=0;
  for(let i=0;i<units.length;i++){
    const unit=units[i],first=chars[unit.first],last=chars[unit.last];
    const next=units[i+1]?chars[units[i+1].first]:null;
    // Do not allocate the start of the following spoken clause to this picture.
    const boundary=next?Math.min(last.end,next.start):voice.duration;
    const end=i===units.length-1?frame(voice.duration):Math.min(frame(voice.duration),frame(boundary));
    if(end<=cursor){if(rows.length)rows.at(-1).text+=unit.text;continue;}
    rows.push({id:crypto.randomUUID(),text:unit.text,scriptText:unit.scriptText,
      voiceStart:cursor/30,voiceEnd:end/30,speechStart:first.start,speechEnd:last.end,
      boundaryMethod:chars.slice(unit.first,unit.last+1).some(c=>c.estimated)?'segment-estimate':'word-aligned',
      scriptAligned:Boolean(map)});
    cursor=end;
  }
  if(!rows.length)throw new Error('配音太短，无法生成句子时间线。');
  rows.at(-1).voiceEnd=frame(voice.duration)/30;
  return rows;
}
function auditTimeline(project){
  const boundaries=new Set([0,...(project.matches||[]).flatMap(r=>[frame(r.voiceStart),frame(r.voiceEnd)])]);
  let cursor=0,total=0;const errors=[];
  for(const clip of project.clips){
    const length=Number.isInteger(clip.durationFrames)?clip.durationFrames:frame(clip.end-clip.start);
    total+=length;if(clip.audioRole==='original')continue;
    const row=project.matches?.find(r=>r.id===clip.matchId);
    if(row&&(cursor!==frame(row.voiceStart)||cursor+length!==frame(row.voiceEnd)))errors.push(`镜头未对齐配音：${clip.label}`);
    if(row&&!boundaries.has(cursor))errors.push('镜头起点不在配音句子边界');
    cursor+=length;
  }
  if(['voice','story'].includes(project.settings.audio)&&Math.abs(cursor-frame(project.voice?.duration||0))>0)errors.push('解说画面总帧数与配音总帧数不一致');
  if(errors.length)throw new Error(errors[0]+'，请重新自动匹配。');
  return {frames:total,narrationFrames:cursor,clauses:project.matches?.length||0,frameRate:30};
}
module.exports={paragraphs,normalize,timedCharacters,alignment,clauses,alignNarration,auditTimeline};
