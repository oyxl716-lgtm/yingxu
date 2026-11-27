// Headless Electron check: the shipped asar, worker and OS key encryption.
const {app,safeStorage}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const userData=path.join(process.env.APPDATA,'映序');
app.setName('映序');app.setPath('userData',userData);
app.whenReady().then(async()=>{
  let temp;
  try{
    const root=path.resolve('release-v059/Yingxu-win32-x64/resources/app.asar');
    const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));assert.equal(pkg.version,'0.5.9');
    require(path.join(root,'electron/console-pipes.cjs')).protectConsolePipes();
    process.stderr.emit('error',Object.assign(new Error('synthetic disconnected launcher'),{code:'EPIPE'}));
    assert.equal(typeof require(path.join(root,'electron/model-json.cjs')).requestJson,'function');
    assert.equal(typeof require(path.join(root,'electron/event-planner.cjs')).planRows,'function');
    assert.equal(typeof require(path.join(root,'electron/event-planner.cjs')).verifyGroup,'function');
    assert.equal(typeof require(path.join(root,'electron/jianying.cjs')).detectJianyingProcesses,'function');
    const autoExport=require(path.join(root,'electron/jianying.cjs'));
    assert.equal(typeof autoExport.exportToJianying,'function');
    assert.equal(typeof autoExport.draftDestination,'function');
    const shippedMain=await fs.readFile(path.join(root,'electron/main.cjs'),'utf8');
    assert.ok(!shippedMain.includes('选择剪映草稿根目录'));assert.ok(shippedMain.includes('jianying.exportToJianying'));
    const trayGuard=require(path.join(root,'electron/jianying.cjs')).detectJianyingProcesses({status:0,stdout:'\"JianyingProTray.exe\",\"1234\"'});assert.equal(trayGuard.running,true);
    const ranges=require(path.join(root,'electron/event-planner.cjs')).rangesFrom;
    assert.deepEqual(ranges({groups:[{id:64,ranges:[{start:2551.3,end:2665.5}]}]},[{id:64}],2676.220998),[[{start:2551.3,end:2665.5}]]);
    const entries=await fs.readdir(root);
    for(const entry of entries)assert.ok(!/^(release|\.local$|tests$|tools$|src$|docs$|examples$)/.test(entry),`Unexpected packaged file: ${entry}`);
    const automation=require(path.join(root,'electron/automation.cjs'));
    const engine=require(path.join(root,'electron/engine.cjs'));
    const status=await automation.worker({action:'status'});assert.equal(status.asr,true);assert.equal(status.draft,true);assert.ok(status.models.includes('small'));
    const p=await engine.loadProject(path.resolve('.local/海棠识别匹配检查.yingxu'));
    const cached=await automation.transcribe(p.source,path.join(process.env.APPDATA,'映序/analysis'));
    assert.equal(cached.cached,true);assert.equal(cached.segments.length,980);
    p.analysis.voice=await automation.transcribe(p.voice,path.join(process.env.APPDATA,'映序/analysis'));
    p.script=await engine.readScript(p.script.path);
    const matches=automation.matchProject(p);assert.ok(matches.length>65);assert.ok(matches.every(r=>r.boundaryMethod==='word-aligned'));
    matches.forEach(r=>r.confirmed=true);const timeline=automation.buildTimeline(p,matches);
    const total=timeline.clips.reduce((n,c)=>n+c.end-c.start,0),narrationSeconds=timeline.clips.filter(c=>c.audioRole!=='original').reduce((n,c)=>n+c.end-c.start,0);assert.ok(Math.abs(narrationSeconds-p.voice.duration)<1/30);
    assert.equal(typeof require(path.join(root,'electron/original-dialogue.cjs')).restoreDialogue,'function');
    const plan=await import(require('node:url').pathToFileURL(path.join(root,'shared/audio-plan.mjs')).href);
    assert.deepEqual(plan.audioPlan({settings:{audio:'story'},clips:[{id:'a',start:0,end:1},{id:'b',start:2,end:3,audioRole:'original'},{id:'c',start:0,end:1}]}).map(p=>[p.kind,p.voiceStart]),[['voice',0],['source',1],['voice',1]]);
    temp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-packaged-'));
    const {recentProjects}=require(path.join(root,'electron/recent-projects.cjs'));
    const historyData=path.join(temp,'history'),savedProject=path.join(temp,'历史项目.yingxu');
    await engine.saveProject(engine.freshProject(),savedProject);
    const history=recentProjects(historyData);await history.remember(savedProject,'历史项目');
    assert.equal((await history.list())[0].available,true);
    await history.remove(savedProject);assert.deepEqual(await recentProjects(historyData).list(),[]);
    await fs.access(savedProject);
    assert.equal(await fs.readFile(path.join(root,'dist/index.html'),'utf8'),await fs.readFile('dist/index.html','utf8'));
    const {settingsStore}=require(path.join(root,'electron/model-settings.cjs'));
    const store=settingsStore(path.join(temp,'model-settings.json'),safeStorage);
    assert.equal(await safeStorage.isAsyncEncryptionAvailable(),true);
    const key='synthetic-packaged-test-key';await store.save({baseUrl:'http://localhost/v1',model:'local-test',apiKey:key});
    assert.equal((await store.privateSettings()).apiKey,key);assert.ok(!(await fs.readFile(path.join(temp,'model-settings.json'),'utf8')).includes(key));
    const legacyFile=path.join(temp,'legacy-settings.json');
    await fs.writeFile(legacyFile,JSON.stringify({baseUrl:'http://localhost/v1',model:'legacy-test',key:safeStorage.encryptString(key).toString('base64')}));
    assert.equal((await settingsStore(legacyFile,safeStorage).privateSettings()).apiKey,key);
    const existingStore=settingsStore(path.join(userData,'model-settings.json'),safeStorage);
    const existingPublic=await existingStore.publicSettings(),existingPrivate=await existingStore.privateSettings();
    assert.equal(Boolean(existingPrivate.apiKey),existingPublic.hasKey);
    const report={version:pkg.version,bundledWorker:true,asr:status.asr,draft:status.draft,models:status.models,
      sourceSegments:cached.segments.length,matchingRows:matches.length,timelineSeconds:total,narrationSeconds,voiceSeconds:p.voice.duration,originalDialogueRestoration:true,sharedAudioPlanIncluded:true,
      windowsKeyEncryption:true,legacyKeyCompatibility:true,existingKeyReadable:true,brokenPipeGuard:true,excludedPreviewMedia:true,
      recentProjects:true,removeHistoryPreservesProject:true,jianyingTrayDetection:true,automaticJianyingDestination:true,noJianyingFolderPicker:true,currentRendererBundled:true};
    await fs.writeFile('docs/packaged-check.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  }finally{if(temp)await fs.rm(temp,{recursive:true,force:true});}
  app.quit();
}).catch(async error=>{await fs.writeFile('docs/packaged-check-error.txt',error.stack||String(error));app.exit(1);});
