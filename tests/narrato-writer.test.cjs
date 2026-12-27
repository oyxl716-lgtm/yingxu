const {test}=require('node:test');
const assert=require('node:assert/strict');
const writer=require('../electron/narrato-writer.cjs');
const template=require('../electron/narrato-templates.json');

const sources=[{path:'episode-one.mp4',name:'第一集.mp4'},{path:'episode-two.mp4',name:'第二集.mp4'}];
const analysis={sources:[{path:sources[0].path,segments:[{start:1.125,end:2.5,text:'你为什么回来？'}]},{path:sources[1].path,segments:[{start:1.125,end:3,text:'我还有事没办完。'}]}]};
const config={baseUrl:'https://example.invalid/v1',model:'mock-text'};

test('Narrato subtitle input preserves episode identity, local exact timestamps and original dialogue',()=>{
  const subtitle=writer.sourceSubtitle(sources,analysis);
  assert.equal(subtitle.count,2);
  assert.match(subtitle.text,/视频 1: 第一集\.mp4[\s\S]*00:00:01,125 --> 00:00:02,500\] 你为什么回来？/);
  assert.match(subtitle.text,/视频 2: 第二集\.mp4[\s\S]*00:00:01,125 --> 00:00:03,000\] 我还有事没办完。/);
  assert.notEqual(writer.sourceSubtitle([...sources].reverse(),analysis).key,subtitle.key);
  assert.throws(()=>writer.sourceSubtitle(sources,{}),/未识别到有效字幕/);
  assert.throws(()=>writer.sourceSubtitle([sources[0]],{source:{segments:[{start:0,end:1,text:'字'.repeat(writer.MAX_SUBTITLE_CHARS)}]}}),/超过当前单次创作上限/);
});

test('original Narrato prompts run as two independent text stages, preserving editable plot and selected genre',async()=>{
  const calls=[];const subtitles=writer.sourceSubtitle(sources,analysis);
  const chatImpl=async(c,m,o)=>{calls.push({c,m,o});return calls.length===1?'## 一、基础识别\n两人重逢。':'原画：\n人物：“你为什么回来？”\n\n两人的重逢并不寻常。';};
  const plot=await writer.analyzePlot({subtitles,title:'测试剧',backgroundNotes:'前情只作辅助',config,chatImpl});
  assert.equal(calls[0].m[0].content,template.plotSystem);
  assert.match(calls[0].m[1].content,/分段剧情解析/);
  assert.match(calls[0].m[1].content,/前情只作辅助/);
  const text=await writer.generateCopy({subtitles,plot:plot+'\n用户审核：人物甲并非反派。',title:'测试剧',genre:'历史/战争',userPrompt:'写2500-3000字，保留开头原声。',wordCount:'1800-2500',config,chatImpl});
  assert.equal(calls[1].m[0].content,template.copySystem);
  const prompt=calls[1].m[1].content;
  assert.match(prompt,/用户审核：人物甲并非反派/);
  assert.match(prompt,/<drama_genre>\n历史\/战争\n<\/drama_genre>/);
  assert.match(prompt,/2500—3000 字/);
  assert.match(prompt,/人物困境 \+ 反常信息 \+ 悬念问题/);
  assert.match(prompt,/映序输出兼容约束/);
  assert.doesNotMatch(prompt,/\$\{\w+\}/);
  assert.match(text,/原画：/);
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.m.every(m=>typeof m.content==='string')));
});

test('empty and truncated results fail before replacing an existing draft',async()=>{
  const subtitles=writer.sourceSubtitle(sources,analysis);
  await assert.rejects(writer.generateCopy({subtitles,plot:'剧情',config,chatImpl:async()=>''}),/空内容/);
  await assert.rejects(writer.generateCopy({subtitles,plot:'剧情',config,chatImpl:async(_c,_m,o)=>{o.onFinish({finishReason:'length',sawDone:true});return '未写完';}}),/未完整返回/);
  await assert.rejects(writer.generateCopy({subtitles,plot:'',config}),/先完成剧情理解/);
});

test('original sound selector keeps default prompt identical and uses time-based manual targets',()=>{
  const subtitles=writer.sourceSubtitle(sources,analysis),options={subtitles,plot:'剧情',title:'测试剧',wordCount:'1200'};
  assert.equal(writer.copyPrompt(options),writer.copyPrompt({...options,originalSoundRatio:'auto'}));
  assert.match(writer.copyPrompt({...options,originalSoundRatio:'0'}),/0%（纯解说）/);
  assert.match(writer.copyPrompt({...options,originalSoundRatio:'30'}),/原片原声时长\/\(原声音频时长\+解说配音时长\)/);
  assert.match(writer.copyPrompt({...options,originalSoundRatio:'60'}),/预计旁白时长×60\/40/);
  assert.match(writer.copyPrompt({...options,originalSoundRatio:'90'}),/以原片对白和表演为主/);
  assert.throws(()=>writer.copyPrompt({...options,originalSoundRatio:'95'}),/原片占比/);
});

test('manual 0% and nonzero targets validate original dialogue before publishing a draft',async()=>{
  const subtitles=writer.sourceSubtitle(sources,analysis),options={subtitles,plot:'剧情',title:'测试剧',config};
  const marked='原画：\n人物：『你为什么回来？』\n\n两人重逢。';
  const pure='两人重逢。';
  await assert.rejects(writer.generateCopy({...options,originalSoundRatio:0,chatImpl:async()=>marked}),/未符合 0%/);
  assert.equal(await writer.generateCopy({...options,originalSoundRatio:0,chatImpl:async()=>pure}),pure);
  await assert.rejects(writer.generateCopy({...options,originalSoundRatio:30,chatImpl:async()=>pure}),/未满足 30%/);
  assert.equal(await writer.generateCopy({...options,originalSoundRatio:30,chatImpl:async()=>marked}),marked);
});
