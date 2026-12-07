// Align script clauses to recorded words. Never regroup across script sentences.
const crypto=require('node:crypto');
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const {toSimplified}=require('./zh-norm.cjs');
const normalize=s=>toSimplified(String(s||'').normalize('NFKC')).replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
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
function sentences(paragraph){
  const out=[];
  for(const part of String(paragraph||'').match(/[^。！？!?\n]+[。！？!?]*/g)||[]){
    const clean=part.trim();
    if(normalize(clean))out.push(clean);
  }
  return out;
}
const ENVELOPE_STEP=0.01;
function envelopeFromFloat32(samples,sampleRate){
  const samplesPerBin=Math.max(1,Math.round(sampleRate*ENVELOPE_STEP));
  const total=samples.length,bins=Math.ceil(total/samplesPerBin);
  const rms=new Float32Array(bins);
  for(let b=0;b<bins;b++){
    const start=b*samplesPerBin,end=Math.min(total,start+samplesPerBin);
    let sumSq=0;
    for(let s=start;s<end;s++){const v=samples[s];sumSq+=v*v;}
    rms[b]=Math.sqrt(sumSq/Math.max(1,end-start));
  }
  return {step:ENVELOPE_STEP,rms};
}
function readWavEnvelope(filePath){
  if(!filePath||typeof filePath!=='string')return null;
  let buf;
  try{buf=fs.readFileSync(filePath);}catch{return null;}
  if(buf.length<44||buf.toString('ascii',0,4)!=='RIFF'||buf.toString('ascii',8,12)!=='WAVE')return null;
  let format=0,channels=0,sampleRate=0,bits=0,dataOffset=-1,dataBytes=0;
  let offset=12;
  while(offset+8<=buf.length){
    const id=buf.toString('ascii',offset,offset+4);
    const size=buf.readUInt32LE(offset+4);
    const dataStart=offset+8;
    const dataEnd=Math.min(buf.length,dataStart+size);
    if(id==='fmt '&&size>=16){
      format=buf.readUInt16LE(dataStart);
      channels=buf.readUInt16LE(dataStart+2);
      sampleRate=buf.readUInt32LE(dataStart+4);
      bits=buf.readUInt16LE(dataStart+14);
      if(format===0xFFFE&&size>=40)format=buf.readUInt16LE(dataStart+24);
    }else if(id==='data'){
      dataOffset=dataStart;dataBytes=dataEnd-dataStart;
      if(sampleRate)break;
    }
    offset=dataStart+size+(size&1);
  }
  const supported=(format===1&&(bits===16||bits===24||bits===32))||(format===3&&bits===32);
  if(!supported||channels<1||sampleRate<100||dataOffset<0||dataBytes<=0)return null;
  const bytesPerSample=bits/8,frameSize=channels*bytesPerSample,frames=Math.floor(dataBytes/frameSize);
  if(!frames)return null;
  const mono=new Float32Array(frames);
  for(let f=0;f<frames;f++){
    let sum=0;const base=dataOffset+f*frameSize;
    for(let c=0;c<channels;c++){
      const p=base+c*bytesPerSample;
      if(format===3)sum+=buf.readFloatLE(p);
      else if(bits===16)sum+=buf.readInt16LE(p)/32768;
      else if(bits===24){
        let v=buf[p]|(buf[p+1]<<8)|(buf[p+2]<<16);
        if(v&0x800000)v|=~0xFFFFFF;
        sum+=v/8388608;
      }else sum+=buf.readInt32LE(p)/2147483648;
    }
    mono[f]=sum/channels;
  }
  return envelopeFromFloat32(mono,sampleRate);
}
function decodeEnvelopeWithFfmpeg(filePath,ffmpegPath){
  if(!filePath||!ffmpegPath)return Promise.resolve(null);
  return new Promise(resolve=>{
    let settled=false;
    const finish=val=>{if(!settled){settled=true;resolve(val);}};
    let proc;
    try{
      proc=spawn(ffmpegPath,['-hide_banner','-loglevel','error','-i',filePath,'-ac','1','-ar','8000','-f','f32le','pipe:1'],
        {windowsHide:true,stdio:['ignore','pipe','ignore']});
    }catch{finish(null);return;}
    const chunks=[];
    const timer=setTimeout(()=>{try{proc.kill('SIGKILL');}catch{}finish(null);},30000);
    proc.stdout.on('data',chunk=>chunks.push(chunk));
    proc.on('error',()=>{clearTimeout(timer);finish(null);});
    proc.on('close',code=>{
      clearTimeout(timer);
      if(code!==0){finish(null);return;}
      const raw=Buffer.concat(chunks);
      const count=Math.floor(raw.length/4);
      if(!count){finish(null);return;}
      const samples=new Float32Array(count);
      for(let i=0;i<count;i++)samples[i]=raw.readFloatLE(i*4);
      finish(envelopeFromFloat32(samples,8000));
    });
  });
}
function smoothEnvelope(envelope){
  const rms=envelope?.rms;
  if(!rms?.length)return null;
  const out=new Float32Array(rms.length);
  for(let i=0;i<rms.length;i++){
    const a=Math.max(0,i-1),b=Math.min(rms.length-1,i+1);
    let s=0;for(let k=a;k<=b;k++)s+=rms[k];
    out[i]=s/(b-a+1);
  }
  return {step:envelope.step||ENVELOPE_STEP,smooth:out};
}
function nextTokenStartAfter(chars,nextFirstIndex,nextLastIndex,firstTokenStart){
  if(nextFirstIndex==null)return Infinity;
  for(let k=nextFirstIndex+1;k<=nextLastIndex;k++){
    if(chars[k].tokenStart>firstTokenStart+0.001)return chars[k].tokenStart;
  }
  const following=chars[nextLastIndex+1];
  return following&&following.tokenStart>firstTokenStart+0.001?following.tokenStart:Infinity;
}
function refineBoundary(oldBoundary,last,next,nextSecondStart,smoothed,minTime,duration){
  if(!smoothed?.smooth?.length)return oldBoundary;
  const {step,smooth}=smoothed;
  const backFloor=Math.max(oldBoundary-0.12,last.start-0.04);
  const winStart=Math.max(minTime,Math.min(oldBoundary-0.02,Math.max(backFloor,last.tokenStart)));
  const winEnd=Math.min(
    duration,
    oldBoundary+0.48,
    Math.max(oldBoundary+0.14,(next.tokenEnd??oldBoundary)+0.08),
    Number.isFinite(nextSecondStart)?nextSecondStart+0.02:Infinity
  );
  if(winEnd<=winStart+step)return oldBoundary;
  const kStart=Math.max(0,Math.floor(winStart/step));
  const kEnd=Math.min(smooth.length-1,Math.ceil(winEnd/step));
  if(kEnd<=kStart)return oldBoundary;
  let minVal=Infinity,maxVal=0,minBin=kStart;
  for(let k=kStart;k<=kEnd;k++){
    const v=smooth[k];
    if(v<minVal){minVal=v;minBin=k;}
    if(v>maxVal)maxVal=v;
  }
  if(maxVal<=0.005)return oldBoundary;
  const threshold=Math.max(minVal*1.35,minVal+Math.max(0.003,(maxVal-minVal)*0.06));
  let L=minBin,R=minBin;
  while(L>kStart&&smooth[L-1]<=threshold)L--;
  while(R<kEnd&&smooth[R+1]<=threshold)R++;
  const refined=(L+(R-L)*0.65)*step;
  return Math.max(minTime,Math.min(winEnd,refined));
}
function alignNarration(voice,script,envelope=null){
  if(!voice?.segments?.length)throw new Error('请先识别解说配音。');
  const chars=timedCharacters(voice),heard=chars.map(c=>c.text).join('');
  if(!chars.length)throw new Error('配音识别结果没有有效时间，请重新识别。');
  const pars=paragraphs(script?.text),scriptText=pars.join('\n'),target=normalize(scriptText);
  const map=alignment(target,heard),units=[];
  if(map){
    let offset=0,sentIdx=0;
    for(const paragraph of pars){
      const list=clauses(paragraph);
      for(let ci=0;ci<list.length;ci++){
        const text=list[ci];
        const count=normalize(text).length,mappedSlice=Array.from(map.slice(offset,offset+count));offset+=count;
        const indices=mappedSlice.filter(i=>i>=0);
        if(!indices.length){if(/[。！？!?；;]$/.test(text)||ci===list.length-1)sentIdx++;continue;}
        units.push({text,scriptText:paragraph,first:indices[0],last:indices.at(-1),sentenceId:sentIdx,exactCoverage:count?Number((indices.length/count).toFixed(4)):1});
        if(/[。！？!?；;]$/.test(text)||ci===list.length-1)sentIdx++;
      }
    }
  }else{
    let offset=0,sentIdx=0;
    for(const segment of voice.segments){
      const count=timedCharacters({duration:voice.duration,segments:[segment]}).length;
      if(count)units.push({text:segment.text,scriptText:segment.text,first:offset,last:offset+count-1,sentenceId:sentIdx++,exactCoverage:0});
      offset+=count;
    }
  }
  const rawEnvelope=envelope?.rms?.length?envelope:readWavEnvelope(voice.path);
  const smoothed=smoothEnvelope(rawEnvelope);
  const rows=[];let cursor=0;
  for(let i=0;i<units.length;i++){
    const unit=units[i],first=chars[unit.first],last=chars[unit.last];
    const nextUnit=units[i+1]||null,next=nextUnit?chars[nextUnit.first]:null;
    // Do not allocate the start of the following spoken clause to this picture,
    // and snap inter-clause boundaries to the acoustic valley instead of mid-syllable.
    const rawBoundary=next?Math.min(last.end,next.start):voice.duration;
    const nextSecondStart=next?nextTokenStartAfter(chars,nextUnit.first,nextUnit.last,next.tokenStart):Infinity;
    const boundary=next?refineBoundary(rawBoundary,last,next,nextSecondStart,smoothed,cursor/30+0.04,voice.duration):voice.duration;
    const end=i===units.length-1?frame(voice.duration):Math.min(frame(voice.duration),frame(boundary));
    if(end<=cursor){if(rows.length)rows.at(-1).text+=unit.text;continue;}
    const auditFlags=[];
    if(map&&unit.exactCoverage<0.85)auditFlags.push('low_exact_character_coverage');
    if(next&&smoothed?.smooth?.length&&/[。！？!?；;]$/.test(unit.text.trim())){
      const cutBin=Math.min(smoothed.smooth.length-1,Math.max(0,Math.floor((end/30)/smoothed.step)));
      if(smoothed.smooth[cutBin]>=0.03)auditFlags.push('no_silent_pause_near_end');
    }
    rows.push({id:crypto.randomUUID(),text:unit.text,scriptText:unit.scriptText,sentenceId:unit.sentenceId,
      voiceStart:cursor/30,voiceEnd:end/30,speechStart:first.start,speechEnd:last.end,
      exactCoverage:unit.exactCoverage,...(auditFlags.length?{auditFlags}:{}),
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
  const matchSpans=new Map();
  for(const clip of project.clips){
    const length=Number.isInteger(clip.durationFrames)&&clip.durationFrames>0?clip.durationFrames:frame(clip.end-clip.start);
    total+=length;if(clip.audioRole==='original')continue;
    const row=project.matches?.find(r=>r.id===clip.matchId);
    if(row){
      const existing=matchSpans.get(row.id);
      if(existing){
        if(existing.end!==cursor)errors.push(`镜头未连续对齐配音：${clip.label}`);
        existing.end=cursor+length;
      }else{
        if(cursor!==frame(row.voiceStart))errors.push(`镜头未对齐配音：${clip.label}`);
        if(!boundaries.has(cursor))errors.push('镜头起点不在配音句子边界');
        matchSpans.set(row.id,{row,start:cursor,end:cursor+length});
      }
    }
    cursor+=length;
  }
  for(const {row,end} of matchSpans.values()){
    if(end!==frame(row.voiceEnd))errors.push(`镜头总时长未对齐配音：${row.text?.slice(0,20)||row.id}`);
  }
  if(['voice','story'].includes(project.settings.audio)&&Math.abs(cursor-frame(project.voice?.duration||0))>0)errors.push('解说画面总帧数与配音总帧数不一致');
  if(errors.length)throw new Error(errors[0]+'，请重新自动匹配。');
  return {frames:total,narrationFrames:cursor,clauses:project.matches?.length||0,frameRate:30};
}
module.exports={paragraphs,normalize,timedCharacters,alignment,clauses,sentences,readWavEnvelope,decodeEnvelopeWithFfmpeg,refineBoundary,alignNarration,auditTimeline};
