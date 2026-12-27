import React,{useRef,useState,useEffect} from 'react';
import {audioPlan,clipTimelineFrames,clipTimelineDuration} from '../shared/audio-plan.mjs';
import {Layers3,Film,Music2,Plus,Minus,Scissors,Trash2,Copy,Undo2,Redo2,ScanLine,ArrowLeft,ArrowRight,CheckCircle2} from 'lucide-react';
const time=(s=0)=>`${String(Math.floor(s/60)).padStart(2,'0')}:${(s%60).toFixed(1).padStart(4,'0')}`;
const getSources=project=>Array.isArray(project?.sources)&&project.sources.length?project.sources:(project?.source?[project.source]:[]);
const clipSource=(project,clip)=>{const list=getSources(project);return (clip?.sourcePath&&list.find(s=>s.path===clip.sourcePath))||list[0]||null;};
export default function Timeline({project,selected,currentTime,onSelect,onSeek,onEdit,onUndo,onRedo,canUndo,canRedo,onMatch,onReplace,onRepairFlash,onImport,disabled}){
  const clips=project?.clips||[],sources=getSources(project),total=clips.reduce((n,c)=>n+clipTimelineDuration(c),0),[zoom,setZoom]=useState(1),[trim,setTrim]=useState(null),[drop,setDrop]=useState(null);
  const displayClips=clips.map(item=>trim?.id===item.id?{...item,[trim.edge]:trim.at,durationFrames:undefined,speed:undefined}:item);
  const displayFrames=displayClips.map(item=>clipTimelineFrames(item));
  const totalFrames=displayFrames.reduce((n,f)=>n+f,0);
  const canvas=useRef(null),dragging=useRef(null),trimRef=useRef(null),suppressClick=useRef(false),scroll=useRef(null);
  const c=clips.find(c=>c.id===selected),index=clips.indexOf(c);
  const matchingReasons=new Map((project?.matches||[]).map(r=>[r.id,r.review?.reason]));
  const width=Math.max(760,clips.length*85,total*8)*zoom;
  const ticks=Math.max(8,Math.round(width/100));
  const act=(type,extra={})=>onEdit({type,id:selected,...extra});
  useEffect(()=>()=>{if(trimRef.current){window.removeEventListener('pointermove',trimRef.current.move);window.removeEventListener('pointerup',trimRef.current.up);window.removeEventListener('pointercancel',trimRef.current.cancel);}},[]);
  const beginTrim=(e,clip,edge)=>{
    if(disabled)return;e.preventDefault();e.stopPropagation();onSelect(clip.id);suppressClick.current=true;
    const origin=e.clientX,start=clip[edge],scale=canvas.current.getBoundingClientRect().width/(total||1),maxDur=clipSource(project,clip)?.duration||project.source?.duration||0;
    let at=start;
    const move=event=>{const raw=start+(event.clientX-origin)/scale;at=Math.round(Math.max(edge==='start'?0:clip.start+1/30,Math.min(edge==='start'?clip.end-1/30:maxDur,raw))*30)/30;setTrim({id:clip.id,edge,at});};
    const cleanup=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);window.removeEventListener('pointercancel',cancel);trimRef.current=null;setTrim(null);};
    const up=()=>{cleanup();if(Math.abs(at-start)>1e-6)onEdit({type:'trim',id:clip.id,edge,at});setTimeout(()=>{suppressClick.current=false;},0);};
    const cancel=()=>{cleanup();suppressClick.current=false;};
    trimRef.current={move,up,cancel};window.addEventListener('pointermove',move);window.addEventListener('pointerup',up);window.addEventListener('pointercancel',cancel);
  };
  const seekAt=e=>{if(!total)return;const box=canvas.current.getBoundingClientRect();onSeek(Math.max(0,Math.min(total,(e.clientX-box.left)/box.width*total)));};
  const button=(label,Icon,fn,inactive=false)=><button aria-label={label} title={label} disabled={disabled||inactive} onClick={fn}><Icon size={14}/></button>;
  return <section className="timeline-panel interactive-timeline">
    <div className="timeline-heading"><div><Layers3 size={15}/><h2>剪辑时间线</h2><span className="timeline-count">{clips.length} 个镜头 · {time(total)}</span></div><div className="timeline-tools">
      <button className="timeline-match" disabled={disabled||!project?.source||!project?.voice} onClick={onMatch}><ScanLine size={14}/>自动匹配</button>
      {c?.weak&&<button className="timeline-match" disabled={disabled} onClick={()=>act('confirm')} title="确认选中镜头与旁白一致；不改变入出点，也不调用模型"><CheckCircle2 size={14}/>确认画面</button>}
      {c?.matchId&&c.audioRole!=='original'&&<button className="timeline-match" disabled={disabled} onClick={()=>onRepairFlash(c.id)} title="检测选中镜头首尾的短残帧，保持旁白时长，不调用模型"><ScanLine size={14}/>修复闪帧</button>}
      {button('撤销 Ctrl+Z',Undo2,onUndo,!canUndo)}{button('重做 Ctrl+Y',Redo2,onRedo,!canRedo)}<i/>
      {button('在播放头处分割 Ctrl+B',Scissors,()=>act('split'),!c)}{button('复制镜头',Copy,()=>act('duplicate'),!c)}
      {button('删除镜头 Delete',Trash2,()=>act('remove'),!c)}{button('更换选中镜头画面',ScanLine,onReplace,!c?.matchId)}
      {button('镜头前移',ArrowLeft,()=>act('reorder',{target:clips[index-1]?.id}),index<=0)}
      {button('镜头后移',ArrowRight,()=>act('reorder',{target:clips[index+1]?.id,after:true}),!c||index===clips.length-1)}<i/>
      {button('缩小时间线',Minus,()=>setZoom(z=>Math.max(.25,z/1.5)))}{button('放大时间线',Plus,()=>setZoom(z=>Math.min(8,z*1.5)))}
    </div></div>
    <div className="timeline-body"><div className="track-labels"><span>时间</span><div><Film size={14}/><span>画面</span><small>V1</small></div><div><Music2 size={14}/><span>声音</span><small>A1</small></div></div>
      <div className="timeline-scroll" ref={scroll}><div className="timeline-canvas" ref={canvas} style={{width}}>
        <div className="ruler" aria-label="时间尺" onPointerDown={seekAt}>{Array.from({length:ticks},(_,i)=><span key={i} style={{left:`${i/(ticks-1)*100}%`}}>{time(total*i/(ticks-1))}</span>)}</div>
        <div className="video-track">{clips.length?clips.map((item,i)=>{
          const display=displayClips[i];
          const itemSrc=clipSource(project,item);
          const itemSrcIdx=sources.length>1?sources.findIndex(s=>s.path===itemSrc?.path):-1;
          const pct=(displayFrames[i]/(totalFrames||1))*100;
          return <div key={item.id} role="button" tabIndex={0} aria-label={`镜头 ${i+1} ${item.label}`} aria-pressed={selected===item.id}
            className={`timeline-clip ${selected===item.id?'selected':''} ${item.weak?'weak':''} ${item.audioRole==='original'?'original':''} ${drop?.id===item.id?`drop-${drop.after?'after':'before'}`:''}`}
            style={{flex:`0 0 ${pct}%`}}
            draggable={!disabled&&!trim} onDragStart={e=>{if(e.target.closest('.clip-handle')){e.preventDefault();return;}dragging.current=item.id;e.dataTransfer.setData('text/x-yingxu-clip',item.id);e.dataTransfer.effectAllowed='move';}}
            onDragOver={e=>{if(disabled||!dragging.current)return;e.preventDefault();e.stopPropagation();const rect=e.currentTarget.getBoundingClientRect();setDrop({id:item.id,after:e.clientX>rect.left+rect.width/2});if(e.clientX>scroll.current.getBoundingClientRect().right-50)scroll.current.scrollLeft+=35;else if(e.clientX<scroll.current.getBoundingClientRect().left+50)scroll.current.scrollLeft-=35;}}
            onDrop={e=>{e.preventDefault();e.stopPropagation();if(dragging.current&&drop)onEdit({type:'reorder',id:dragging.current,target:drop.id,after:drop.after});dragging.current=null;setDrop(null);}}
            onDragEnd={()=>{dragging.current=null;setDrop(null);}}
            onClick={()=>{if(!suppressClick.current)onSelect(item.id);}} onDoubleClick={e=>{const rect=e.currentTarget.getBoundingClientRect();let offset=clips.slice(0,i).reduce((n,c)=>n+clipTimelineDuration(c),0);onSeek(offset+(e.clientX-rect.left)/rect.width*clipTimelineDuration(item));}}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();onSelect(item.id);}}}
            title={`${item.label}${itemSrcIdx>=0?` · 视频${itemSrcIdx+1}(${itemSrc.name})`:''} · ${time(display.start)} — ${time(display.end)}${display.speed&&display.speed<0.99?` · 慢放 ${Number(display.speed).toFixed(2)}x`:''}${item.weak?` · 待核验：${matchingReasons.get(item.matchId)||'匹配依据不足，仍可预览和导出，请确认画面与旁白一致。'}`:''}`}>
            <div className="clip-strip" style={{backgroundImage:`url("${item.posterUrl||itemSrc?.posterUrl||project.source.posterUrl}")`}}/><div className="clip-overlay"/>
            <span className="clip-number">{itemSrcIdx>=0?`V${itemSrcIdx+1} · `:''}{String(i+1).padStart(2,'0')}{item.audioRole==='original'?' · 原画对白':display.speed&&display.speed<0.99?` · ${Number(display.speed).toFixed(2)}x`:item.weak?' · 待核验':''}</span><strong>{item.label}</strong><span className="clip-length">{time(clipTimelineDuration(display))}</span>
            <span role="slider" tabIndex={selected===item.id?0:-1} aria-label={`镜头 ${i+1} 入点拖柄`} aria-valuemin={0} aria-valuemax={itemSrc?.duration||project.source.duration} aria-valuenow={display.start} className="clip-handle left" onPointerDown={e=>beginTrim(e,item,'start')} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();onEdit({type:'trim',id:item.id,edge:'start',at:item.start+(e.key==='ArrowLeft'?-1:1)/30});}}}/>
            <span role="slider" tabIndex={selected===item.id?0:-1} aria-label={`镜头 ${i+1} 出点拖柄`} aria-valuemin={0} aria-valuemax={itemSrc?.duration||project.source.duration} aria-valuenow={display.end} className="clip-handle right" onPointerDown={e=>beginTrim(e,item,'end')} onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();onEdit({type:'trim',id:item.id,edge:'end',at:item.end+(e.key==='ArrowLeft'?-1:1)/30});}}}/>
          </div>;
        }):<button className="empty-track" onClick={onImport}><Plus size={15}/>导入原片和配音，自动生成时间线</button>}</div>
        <div className={`audio-track ${['voice','story'].includes(project?.settings.audio)?'enabled':''}`} style={clips.some(c=>c.audioRole==='original')?{display:'flex'}:undefined}>{clips.some(c=>c.audioRole==='original')?audioPlan(project).map((part,i)=><div key={part.clipId} className={`story-sound ${part.kind}`} style={{flex:`0 0 ${(displayFrames[i]/(totalFrames||1))*100}%`}} title={part.kind==='source'?'原片人物对白':part.kind==='voice'?'解说配音，接着上段继续':'静音'}><Music2 size={10}/><span>{part.kind==='source'?'人物对白':part.kind==='voice'?'解说配音':'静音'}</span></div>):project?.voice?<div className="voice-clip"><div className="waveform">{Array.from({length:250},(_,i)=><i key={i} style={{height:`${Math.max(3,(project.voice.peaks?.[Math.floor(i/250*511)]||.18)*28)}px`}}/>)}</div><span><Music2 size={11}/>{project.voice.name}<small>配音固定从头播放</small></span></div>:<span className="empty-audio">尚未导入配音</span>}</div>
        {!!clips.length&&<div className="playhead" style={{left:`${Math.max(0,Math.min(100,currentTime/((totalFrames/30)||1)*100))}%`}}><span/><i/></div>}
      </div></div></div>
    <div className="timeline-help">拖动镜头排序 · 拖动两端裁切 · 点击时间尺定位 · 删剪会改变后续画面位置，原画段自动留出配音空位</div>
  </section>;
}
