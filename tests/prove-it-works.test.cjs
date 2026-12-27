const {test}=require('node:test');
const assert=require('node:assert/strict');
const writer=require('../electron/narrato-writer.cjs');
const sources=[{path:'sample.mp4',name:'sample.mp4'}];
const config={baseUrl:'https://example.invalid/v1',model:'mock'};
function analysis(segments){return {source:{segments}};}
test('malformed timestamps are rejected rather than turning missing or reversed times into original dialogue',()=>{
  for(const invalid of [{start:null,end:2},{start:'',end:2},{start:-1,end:2},{start:7,end:2},{start:2,end:2},{start:1.0001,end:1.0002}]){
    assert.throws(()=>writer.sourceSubtitle(sources,analysis([{start:0,end:1,text:'正常对白'},{...invalid,text:'异常对白'}])),/时间戳/);
  }
  const actual=writer.sourceSubtitle(sources,analysis([{start:0,end:1,text:'正常对白'},{start:null,end:null,text:'   '}]));
  assert.equal(actual.count,1);
  assert.match(actual.text,/\[00:00:00,000 --> 00:00:01,000\] 正常对白/);
});
test('plot analysis reports completion only after actual nonempty output is validated',async()=>{
  const subtitles=writer.sourceSubtitle(sources,analysis([{start:1,end:2,text:'有效对白'}]));
  const bad=[];
  await assert.rejects(writer.analyzePlot({subtitles,config,chatImpl:async()=>'',onProgress:ev=>bad.push(ev)}),/空内容/);
  assert.ok(!bad.some(ev=>ev.progress===1),'failed analysis must not publish a completion event');
  const good=[];
  assert.equal(await writer.analyzePlot({subtitles,config,chatImpl:async()=>'有效剧情',onProgress:ev=>good.push(ev)}),'有效剧情');
  assert.equal(good.at(-1).progress,1);
});