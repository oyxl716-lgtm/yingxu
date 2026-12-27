// Independent local retrieval channels (image similarity, scene-caption text,
// and ASR dialogue). This is a relative retrieval score, not a probability that
// a shot has been verified by a multimodal model.
const {normalize}=require('./narration.cjs');
const clamp=x=>Math.max(0,Math.min(1,Number(x)||0));
const round=x=>Number(clamp(x).toFixed(4));
function grams(text,n=2){
  const clean=normalize(String(text||''));
  const out=new Set();for(let i=0;i+n<=clean.length;i++)out.add(clean.slice(i,i+n));
  return out;
}
function overlap(a,b){
  if(!a.size||!b.size)return 0;
  let hits=0;for(const g of a)if(b.has(g))hits++;
  return .65*hits/a.size+.35*hits/Math.sqrt(a.size*b.size);
}
function words(s){return Array.isArray(s)?s.join(' '):String(s||'');}
// Different narration intents need different routes. These are heuristic
// retrieval weights, not probabilities; they should be calibrated on benchmark footage.
function retrievalIntent(text){
  const t=String(text||'');
  if(/(?:说道|问道|回答|质问|劝说|对话|商量|争吵|告诉|解释|坦白|喊道|说了|台词|[“”「」])/.test(t))return {type:'dialogue',clip:.28,description:.27,dialogue:.45};
  if(/(?:推开|关上|冲进|走向|走进|走出|跑向|举起|拿起|拿出|扔下|倒下|站起|转身|跪下|拍桌|打开|抓住|扛起|递给|抬起|跳下|进入|赶到)/.test(t))return {type:'action',clip:.56,description:.35,dialogue:.09};
  if(/(?:村庄|村口|街道|河边|山间|院子|房间|室内|室外|夜幕|天亮|天空|下雨|雪地|城市|车站|码头|清晨|深夜)/.test(t))return {type:'setting',clip:.50,description:.40,dialogue:.10};
  if(/(?:后悔|痛苦|心里|心中|失望|愤怒|害怕|担心|犹豫|无奈|难过|紧张|沉默|欣喜|眼神|表情|笑容|哭泣)/.test(t))return {type:'reaction',clip:.38,description:.47,dialogue:.15};
  return {type:'general',clip:.48,description:.30,dialogue:.22};
}
function buildSceneSearchIndex(scenes,segments=[]){
  const ordered=[...segments].filter(s=>Number.isFinite(s.start)&&Number.isFinite(s.end)).sort((a,b)=>a.start-b.start);
  const prefixEnd=[];for(let i=0;i<ordered.length;i++)prefixEnd[i]=Math.max(i?prefixEnd[i-1]:-Infinity,ordered[i].end);
  return (scenes||[]).filter(s=>!s.unindexed&&Number.isFinite(s.start)&&s.end>s.start).map(scene=>{
    // Binary-search the first transcript item that starts after the scene;
    // inspect preceding items for overlaps (ASR records are short in practice).
    let lo=0,hi=ordered.length;while(lo<hi){const m=(lo+hi)>>1;if(ordered[m].start<scene.end)lo=m+1;else hi=m;}
    const matches=[];for(let i=lo-1;i>=0&&prefixEnd[i]>scene.start;i--){const s=ordered[i];if(s.end>scene.start&&s.start<scene.end)matches.push(s.text);}
    const description=[scene.description,scene.setting,words(scene.people),words(scene.actions)].filter(Boolean).join(' ');
    const dialogue=matches.reverse().join(' ');
    return {scene,description,dialogue,descBi:grams(description),descUni:grams(description,1),dialogueBi:grams(dialogue),dialogueUni:grams(dialogue,1)};
  });
}
function rankSceneCandidates(group,index,{limit=20}={}){
  const query=(group.rows||[]).map(r=>r.text).join(' '),visual=group.clipQuery||query;
  const qb=grams(query),qu=grams(query,1),vb=grams(visual),vu=grams(visual,1);
  const clip=group.clipSceneScores||{},weights=retrievalIntent(query);
  // Use the actual cosine score; do not present it as a calibrated confidence.
  const result=[];
  for(const item of index||[]){
    const {scene}=item,id=String(scene.id);
    if(group.excludeSceneIds?.includes(scene.id))continue;
    const inAnchor=!group.anchorBracket||(scene.end>=group.anchorBracket.start-15&&scene.start<=group.anchorBracket.end+15);
    if(!inAnchor)continue;
    const description=round(Math.max(.8*overlap(qb,item.descBi)+.2*overlap(qu,item.descUni),.8*overlap(vb,item.descBi)+.2*overlap(vu,item.descUni)));
    const dialogue=round(.8*overlap(qb,item.dialogueBi)+.2*overlap(qu,item.dialogueUni));
    const raw=Number.isFinite(clip[id])?clip[id]:null;
    if(raw===null&&description===0&&dialogue===0)continue;
    const channels=[];
    if(item.description)channels.push({value:description,weight:weights.description});
    if(item.dialogue)channels.push({value:dialogue,weight:weights.dialogue});
    if(raw!==null)channels.push({value:clamp(raw),weight:weights.clip});
    const available=channels.reduce((s,c)=>s+c.weight,0);
    if(!available)continue;
    const score=round(channels.reduce((s,c)=>s+c.value*c.weight,0)/available*(.8+.2*available));
    result.push({sceneId:scene.id,start:scene.start,end:scene.end,score,signals:{clipCosine:raw,description,dialogue,intent:weights.type,coverage:round(available)},text:item.description||item.dialogue||'视觉向量候选'});
  }
  return result.sort((a,b)=>b.score-a.score||a.start-b.start).slice(0,limit);
}
module.exports={buildSceneSearchIndex,rankSceneCandidates,retrievalIntent};
