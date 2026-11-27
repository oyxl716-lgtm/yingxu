const {test}=require('node:test'),assert=require('node:assert/strict');
const {detectJianyingProcesses,tasklist,JIANYING_IMAGES}=require('../electron/jianying.cjs');
const {draftDestination,exportToJianying}=require('../electron/jianying.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
async function fixture(run){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-auto-jy-'));
  try{
    const userData=path.join(root,'JianyingPro','User Data'),defaultRoot=path.join(userData,'Projects','com.lveditor.draft');
    await fs.mkdir(defaultRoot,{recursive:true});await fs.mkdir(path.join(userData,'Config'),{recursive:true});
    await fs.writeFile(path.join(defaultRoot,'root_meta_info.json'),JSON.stringify({all_draft_store:[],draft_ids:0}));
    const custom=path.join(root,'剪映草稿');await fs.mkdir(custom);
    await run({root,userData,defaultRoot,custom,setting:path.join(userData,'Config','globalSetting')});
  }finally{await fs.rm(root,{recursive:true,force:true});}
}
test('detects both the Jianying editor and its background tray process',()=>{
  for(const image of JIANYING_IMAGES){
    const state=detectJianyingProcesses({status:0,stdout:`Image Name                     PID\r\n${image}               1234 Console`});
    assert.equal(state.running,true);assert.equal(state.known,true);assert.ok(state.processes.includes(image));
    assert.match(state.reason,/托盘/);
  }
});
test('only allows registry changes when tasklist confirms that Jianying is closed',()=>{
  assert.deepEqual(detectJianyingProcesses({status:0,stdout:'INFO: No tasks are running which match the specified criteria.'}),
    {running:false,known:true,processes:[],reason:''});
  assert.equal(detectJianyingProcesses({status:1,stdout:''}).running,true);
  assert.equal(detectJianyingProcesses(null).known,false);
});
test('detects exact Windows CSV image names without false positives',()=>{
  const state=detectJianyingProcesses({status:0,stdout:'"JianyingProTray.exe","1234","Console","1","10 K"\r\n"Explorer.EXE","3456","Console","1","20 K"'});
  assert.deepEqual(state.processes,['JianyingProTray.exe']);assert.equal(state.running,true);
  assert.equal(detectJianyingProcesses({status:0,stdout:'"NotJianyingPro.exe","1234","Console","1","10 K"'}).running,false);
});
test('tasklist uses the Windows system path instead of depending on a reduced PATH',()=>{
  let call;
  const result=tasklist({spawnSync:(...args)=>{call=args;return {status:0,stdout:'"JianyingProTray.exe","123"'};}});
  assert.match(call[0],/System32[\\/]tasklist\.exe$/);assert.deepEqual(call[1],['/FO','CSV','/NH']);
  assert.deepEqual(detectJianyingProcesses(result).processes,['JianyingProTray.exe']);
});
test('automatically reads the Chinese custom directory from Jianying settings, including escaped slashes',async()=>fixture(async f=>{
  await fs.writeFile(f.setting,`[General]\r\ncurrentCustomDraftPath=${f.custom.replaceAll('\\','\\\\')}\r\n`);
  const destination=await draftDestination(f.root);assert.equal(destination.folder,f.custom);
  assert.equal(destination.registry,path.join(f.defaultRoot,'root_meta_info.json'));
  assert.equal(destination.registries.length,2);
}));
test('default, older custom-root records and an explicitly reset setting resolve to the correct draft directory',async()=>fixture(async f=>{
  assert.equal((await draftDestination(f.root)).folder,f.defaultRoot);
  await fs.writeFile(path.join(f.defaultRoot,'root_meta_info.json'),JSON.stringify({all_draft_store:[{draft_root_path:f.custom,tm_draft_modified:2}]}));
  assert.equal((await draftDestination(f.root)).folder,f.custom);
  await fs.writeFile(f.setting,'[General]\ncurrentCustomDraftPath=\n');
  assert.equal((await draftDestination(f.root)).folder,f.defaultRoot);
}));
test('an unavailable configured disk or unreadable registry never silently exports somewhere else',async()=>fixture(async f=>{
  await fs.writeFile(f.setting,`currentCustomDraftPath=${path.join(f.root,'missing')}`);
  await assert.rejects(draftDestination(f.root),/草稿目录无法访问/);
  await fs.writeFile(path.join(f.defaultRoot,'root_meta_info.json'),'invalid');
  await assert.rejects(draftDestination(f.root),/未找到可读取/);
}));
test('an open Jianying app blocks export before generating files',async()=>{
  let generated=false;
  await assert.rejects(exportToJianying({localAppData:'unused',inspect:()=>({running:true}),generate:()=>{generated=true;}}),/先完全退出剪映/);
  assert.equal(generated,false);
});
test('an app opened during export preserves the generated file and offers registration instead of reporting success',async()=>fixture(async f=>{
  let checks=0,registered=false;
  const result=await exportToJianying({localAppData:f.root,inspect:()=>++checks===1?{running:false}:{running:true,reason:'退出托盘后重试'},generate:async()=>({path:path.join(f.defaultRoot,'new')}),register:async()=>{registered=true;}});
  assert.equal(result.registered,false);assert.equal(registered,false);assert.match(result.registerMessage,/托盘/);
}));
test('a registration failure retains the generated draft and does not claim it is in Jianying',async()=>fixture(async f=>{
  const result=await exportToJianying({localAppData:f.root,inspect:()=>({running:false}),generate:async folder=>({path:path.join(folder,'new')}),register:async()=>{throw new Error('access denied');}});
  assert.equal(result.registered,false);assert.match(result.registerMessage,/access denied/);assert.ok(result.path);
}));
