const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {decode,requestJson,ModelJsonError}=require('../electron/model-json.cjs');
const {buildSceneIndex}=require('../electron/scene-index.cjs');
const automation=require('../electron/automation.cjs'),engine=require('../electron/engine.cjs');

test('reads the expected complete JSON object amid examples, code fences and prose',()=>{
  const validate=value=>Array.isArray(value?.scenes)?value.scenes:undefined;
  assert.deepEqual(decode('例子：{"id":0}\n```json\n{"scenes":[{"description":"引号\\\"和}号"}]}\n```\n结束',validate),[{description:'引号"和}号'}]);
  assert.deepEqual(decode('<think>先思考一下 {"broken": "unclosed quote</think>\n{"scenes":[{"description":"思考后的真实结果"}]}',validate),[{description:'思考后的真实结果'}]);
  assert.throws(()=>decode('{"scenes":[{"id":0}',validate),ModelJsonError);
  assert.throws(()=>decode('{"groups":[]}',validate),/字段、编号或时间范围/);
  assert.throws(()=>decode('不是JSON',validate),/不是完整有效的 JSON/);
  assert.throws(()=>decode('{}',()=>{throw new Error('validator defect');}),/validator defect/);
});

test('re-asks for invalid structured results and leaves service errors intact',async()=>{
  const messages=[{role:'user',content:'定位场景'}],counts=[],seenOpts=[];
  const result=await requestJson(async(_config,prompt,opts)=>{
    counts.push(prompt.length);seenOpts.push(opts);return counts.length===1?'空回复':'{"index":0}';
  },{},messages,{label:'核验',validate:value=>value?.index});
  assert.equal(result,0);assert.deepEqual(counts,[1,2]);
  assert.equal(seenOpts[0].jsonObject,true);assert.equal(seenOpts[0].reasoningEffort,'low');
  let requests=0;
  await assert.rejects(requestJson(async()=>{requests++;throw new Error('401');},{},messages,{label:'核验',validate:value=>value?.index}),/401/);
  assert.equal(requests,1);
});

test('a batch missing a shot is split after retry, and completed shots resume from disk',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-scene-retry-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mp4'),poster=path.join(root,'frame.jpg'),config={baseUrl:'https://example.invalid',model:'test'};
  await fs.writeFile(source,'test');await fs.writeFile(poster,'test');
  const fingerprint=await automation.fingerprint(source),shots=Array.from({length:4},(_,id)=>({id,start:id,end:id+1}));
  await fs.writeFile(path.join(root,`scene-cuts-2-${fingerprint}.json`),JSON.stringify(shots));
  const project={source:{path:source,duration:4},script:{text:''},analysis:{source:{segments:[]}}};
  t.mock.method(engine,'poster',async()=>poster);
  t.mock.method(automation,'worker',async req=>fs.writeFile(req.output,'test'));
  let calls=0,phase=1;
  t.mock.method(automation,'chat',async(_config,messages)=>{
    calls++;
    const ids=messages[0].content[0].text.match(/编号：([\d, ]+)。/)[1].split(', ').map(Number);
    if(ids.length===4)return '{"scenes":[{"id":0,"description":"漏了三个"}]}';
    if(phase===1&&ids.includes(2))throw new Error('模拟连接中断');
    return JSON.stringify({scenes:ids.map(id=>({id:String(id),description:`镜头 ${id}`}))});
  });
  await assert.rejects(buildSceneIndex(project,config,root),/模拟连接中断/);
  assert.equal(calls,4);
  phase=2;
  const index=await buildSceneIndex(project,config,root);
  assert.equal(calls,5);assert.deepEqual(index.map(r=>r.description),['镜头 0','镜头 1','镜头 2','镜头 3']);
  const cache=crypto.createHash('sha256').update(JSON.stringify([2,fingerprint,config.baseUrl,config.model,''])).digest('hex');
  assert.equal(JSON.parse(await fs.readFile(path.join(root,`scene-index-${cache}.json`),'utf8')).scenes.length,4);
});
