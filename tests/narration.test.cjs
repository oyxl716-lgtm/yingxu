const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const n=require('../electron/narration.cjs'),a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
test('visual action lookup uses the action scene itself, not the preceding dialogue window',()=>{
  const scene=require('../electron/scene-index.cjs');
  const p={source:{duration:100},analysis:{scenes:[
    {start:10,end:13,description:'坐在桌前',people:[],actions:[],objects:[]},
    {start:13,end:16,description:'抬手指门',people:[],actions:[],objects:[]},
    {start:16,end:20,description:'当场脱下军装',people:[],actions:['脱下军装'],objects:['军装']}]}};
  const result=scene.sceneCandidates(p,{text:'脱下军装',voiceStart:0,voiceEnd:3});
  assert.equal(result[0].start,16);assert.equal(result[0].end,19);
});
test('script action changes follow recorded words instead of fixed-length ASR chunks',()=>{
  const voice={path:path.resolve('voice.wav'),duration:9,segments:[{start:0,end:8.9,text:'说话间其余几位被点名的同志陆续到齐他们走进会议室',words:[
    {start:0,end:.8,text:'说话间'},{start:.8,end:2,text:'其余几位'},{start:2,end:3,text:'被点名的'},
    {start:3,end:4.2,text:'同志陆续到齐'},{start:4.7,end:5.2,text:'他们'},{start:5.2,end:8.9,text:'走进会议室'}]}]};
  const script={text:'说话间，其余几位被点名的同志陆续到齐。\n他们走进会议室。'};
  const rows=n.alignNarration(voice,script);
  assert.equal(rows.length,2);assert.equal(rows[0].voiceEnd,4.2);assert.equal(rows[1].voiceStart,4.2);
  assert.ok(rows[0].voiceEnd<voice.segments[0].end);assert.ok(rows.every(r=>r.boundaryMethod==='word-aligned'&&r.scriptAligned));
  const p=e.freshProject();p.source={path:path.resolve('source.mp4'),duration:200};p.voice=voice;p.analysis={source:{path:p.source.path,segments:[{start:0,end:3,text:'到齐'}]},voice};
  p.matches=rows.map((r,i)=>({...r,confirmed:true,selected:0,candidates:[{start:20+i*10,end:40+i*10}]}));
  const timeline=a.buildTimeline(p,p.matches);
  assert.equal(n.auditTimeline(timeline).frames,270);
  assert.equal(timeline.matches[0].speechEnd,4.2);
  assert.equal(timeline.analysis.voice.segments[0].words.length,6);
  timeline.clips[0].end+=1/30;assert.throws(()=>n.auditTimeline(timeline),/未对齐/);
});
test('failed intermediate AI review never silently replaces the project with local guesses',async()=>{
  const p=e.freshProject();p.source={path:path.resolve('source.mp4'),duration:100};p.voice={path:path.resolve('voice.wav'),duration:9};
  p.analysis={source:{path:p.source.path,segments:[{start:20,end:24,text:'到齐进屋'}]},voice:{...p.voice,segments:[{start:0,end:3,text:'大家到齐'},{start:3,end:6,text:'进屋开会'},{start:6,end:9,text:'会议结束'}]}};
  let calls=0;await assert.rejects(a.autoTimeline(p,{review:async()=>{if(++calls===2)throw new Error('429');return {index:0};}}),/429.*原时间线已保留/);
  assert.equal(calls,2);assert.deepEqual(p.clips,[]);
});
test('acoustic valley refinement prevents cutting mid-syllable when word end timestamps sit early',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yx-narration-'));
  const wavPath=path.join(dir,'voice.wav');
  try{
    const sr=16000,dur=2.6,frames=Math.round(sr*dur);
    const buf=Buffer.alloc(44+frames*2);
    buf.write('RIFF',0);buf.writeUInt32LE(36+frames*2,4);buf.write('WAVE',8);
    buf.write('fmt ',12);buf.writeUInt32LE(16,16);buf.writeUInt16LE(1,20);buf.writeUInt16LE(1,22);
    buf.writeUInt32LE(sr,24);buf.writeUInt32LE(sr*2,28);buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);
    buf.write('data',36);buf.writeUInt32LE(frames*2,40);
    for(let i=0;i<frames;i++){
      const t=i/sr;
      const voiced=(t>=0.1&&t<1.48)||(t>=1.66&&t<2.5);
      const sample=voiced?Math.round(Math.sin(2*Math.PI*220*t)*12000):0;
      buf.writeInt16LE(sample,44+i*2);
    }
    fs.writeFileSync(wavPath,buf);
    const env=n.readWavEnvelope(wavPath);
    assert.ok(env&&env.rms.length>=250);
    const voice={path:wavPath,duration:dur,segments:[{start:0,end:2.5,text:'第一句的最后一个字第二句话紧接着',words:[
      {start:0.1,end:1.0,text:'第一句的最后一个'},{start:1.0,end:1.2,text:'字'},
      {start:1.2,end:1.9,text:'第二句话'},{start:1.9,end:2.5,text:'紧接着'}]}]};
    const script={text:'第一句的最后一个字，\n第二句话紧接着。'};
    const rows=n.alignNarration(voice,script);
    assert.equal(rows.length,2);
    assert.ok(rows[0].voiceEnd>=1.48&&rows[0].voiceEnd<=1.68,`expected silence-valley cut, got ${rows[0].voiceEnd}`);
    assert.equal(rows[1].voiceStart,rows[0].voiceEnd);
    const cutBin=Math.min(env.rms.length-1,Math.floor(rows[0].voiceEnd/env.step));
    assert.ok(env.rms[cutBin]<0.02,`expected quiet RMS at cut bin, got ${env.rms[cutBin]}`);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('alignNarration tags sentenceId, exactCoverage, auditFlags and exposes sentences()',()=>{
  assert.deepEqual(n.sentences('第一句，有逗号。第二句？\n第三句！'),['第一句，有逗号。','第二句？','第三句！']);
  const voice={path:path.resolve('v.wav'),duration:6,segments:[
    {start:0,end:2,text:'首先来到这里',words:[{start:0,end:2,text:'首先来到这里'}]},
    {start:2,end:4,text:'其次走进大厅',words:[{start:2,end:4,text:'其次走进大厅'}]},
    {start:4,end:6,text:'乱七八糟',words:[{start:4,end:6,text:'乱七八糟'}]}
  ]};
  const rows=n.alignNarration(voice,{text:'首先来到这里，其次走进大厅。\n完全不搭的一句话。'});
  assert.equal(rows[0].sentenceId,rows[1].sentenceId,'comma clauses inside one sentence share sentenceId');
  assert.notEqual(rows[1].sentenceId,rows[2].sentenceId,'next full sentence increments sentenceId');
  assert.equal(rows[0].exactCoverage,1);
  assert.ok(rows[2].auditFlags?.includes('low_exact_character_coverage'));
});
