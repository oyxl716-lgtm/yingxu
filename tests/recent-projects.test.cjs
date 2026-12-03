const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {recentProjects}=require('../electron/recent-projects.cjs');

async function fixture(fn){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-recents-'));
  try{await fn(root);}finally{await fs.rm(root,{recursive:true,force:true});}
}
test('recent projects migrate last project and recovery copies, including Chinese names',()=>fixture(async root=>{
  const data=path.join(root,'data'),recovery=path.join(data,'recovery');await fs.mkdir(recovery,{recursive:true});
  const saved=path.join(root,'第5集.yingxu'),copy=path.join(recovery,'自动匹配-1.yingxu');
  await fs.writeFile(saved,JSON.stringify({name:'海棠依旧 第5集'}));await fs.writeFile(copy,JSON.stringify({name:'恢复副本'}));
  await fs.writeFile(path.join(data,'last-project.json'),JSON.stringify({path:saved}));
  const store=recentProjects(data),items=await store.list();assert.equal(items.length,2);
  assert.equal(items.find(x=>x.path===saved).name,'海棠依旧 第5集');assert.equal(items.find(x=>x.path===copy).recovery,true);
  assert.ok(items.every(x=>x.available));
  await store.remove(copy);
  assert.equal((await recentProjects(data).list()).length,1,'removed recovery must not migrate back on restart');
  await store.clear();assert.deepEqual(await recentProjects(data).list(),[]);
  assert.equal(JSON.parse(await fs.readFile(copy,'utf8')).name,'恢复副本');
  assert.equal(JSON.parse(await fs.readFile(saved,'utf8')).name,'海棠依旧 第5集');
}));
test('parallel saves preserve all recent records, deduplicate reopens and show missing files',()=>fixture(async root=>{
  const store=recentProjects(path.join(root,'data'));
  const a=path.join(root,'a.yingxu'),b=path.join(root,'b.yingxu');await fs.writeFile(a,'original project');
  await Promise.all([store.remember(a,'A'),store.remember(b,'B')]);
  await store.remember(a,'新的项目名','proj-a');const list=await store.list();assert.equal(list.length,2);
  assert.equal(list[0].path,a);assert.equal(list[0].name,'新的项目名');assert.equal(list[0].projectId,'proj-a');assert.equal(list[0].available,true);
  assert.equal(list.find(x=>x.path===b).available,false);
  await store.remove(b);await store.clear();assert.equal(await fs.readFile(a,'utf8'),'original project');
  assert.equal((await fs.readdir(path.join(root,'data'))).filter(x=>x.endsWith('.tmp')).length,0);
}));
test('empty cleared history stays empty even when last-project points at an old project',()=>fixture(async root=>{
  const data=path.join(root,'data');await fs.mkdir(data);
  const project=path.join(root,'old.yingxu');await fs.writeFile(project,'{}');
  const last=path.join(data,'last-project.json');await fs.writeFile(last,JSON.stringify({path:project}));
  await recentProjects(data).clear();assert.deepEqual(await recentProjects(data).list(),[]);
  assert.equal(JSON.parse(await fs.readFile(last,'utf8')).path,project);
}));
test('unreadable history is reported without overwriting its contents',()=>fixture(async root=>{
  const file=path.join(root,'recent-projects.json');await fs.writeFile(file,'broken-json');
  await assert.rejects(recentProjects(root).list(),/无法读取/);
  assert.equal(await fs.readFile(file,'utf8'),'broken-json');
  await assert.rejects(recentProjects(root).remember(path.join(root,'test.mp4'),'invalid'),/项目文件/);
}));
test('recent projects track exported videos, custom app projectsDir, and engine preserves lastExport',()=>fixture(async root=>{
  const projectsDir=path.join(root,'projects'),exportsDir=path.join(root,'exports');
  await fs.mkdir(projectsDir,{recursive:true});await fs.mkdir(exportsDir,{recursive:true});
  const projFile=path.join(projectsDir,'ep9.yingxu');
  const exportFile=path.join(exportsDir,'ep9_final.mp4');
  await fs.writeFile(projFile,'{}');await fs.writeFile(exportFile,'mp4-stub');
  const store=recentProjects(path.join(root,'data'),{projectsDir});
  await store.remember(projFile,'第9集','p9',{exportPath:exportFile,exportName:'ep9_final.mp4'});
  await store.remember(projFile,'第9集_改名','p9');
  const list=await store.list();
  assert.equal(list.length,1);
  assert.equal(list[0].recovery,true);
  assert.equal(list[0].exportPath,exportFile);
  assert.equal(list[0].exportName,'ep9_final.mp4');
  assert.equal(list[0].exportAvailable,true);
  const engine=require('../electron/engine.cjs');
  const p=engine.freshProject();
  p.lastExport={path:exportFile,name:'ep9_final.mp4',duration:120,width:1920,height:1080,size:1024,exportedAt:'2026-12-02T10:00:00Z'};
  const validated=engine.validateProject(p);
  assert.equal(validated.lastExport.path,exportFile);
  assert.equal(validated.lastExport.width,1920);
}));
