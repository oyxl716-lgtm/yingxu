// Real media playback in the built renderer, with isolated project IPC.
const {app,BrowserWindow,ipcMain,protocol}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const engine=require('../electron/engine.cjs');
protocol.registerSchemesAsPrivileged([{scheme:'yingxu-media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
let temp,win;
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  try{
    temp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-dialogue-ui-'));
    const source=path.join(temp,'source.mp4'),voice=path.join(temp,'voice.wav'),ffmpeg=engine.findTool('ffmpeg');
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=green:s=320x180:r=30:d=4','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',source]);
    await engine.run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','sine=frequency=660:duration=2',voice]);
    const files={source,voice};
    protocol.handle('yingxu-media',async request=>{
      const key=new URL(request.url).pathname.slice(1),file=files[key];if(!file)return new Response(null,{status:404});
      const data=await fs.readFile(file),range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range')||'');
      const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(data.length-1,Number(range[2])):data.length-1;
      const headers={'Content-Type':key==='source'?'video/mp4':'audio/wav','Accept-Ranges':'bytes','Content-Length':String(end-start+1)};
      if(range)headers['Content-Range']=`bytes ${start}-${end}/${data.length}`;
      return new Response(data.subarray(start,end+1),{status:range?206:200,headers});
    });
    const p=engine.freshProject();p.name='原画对白播放检查';p.settings.audio='story';
    p.source={...await engine.probe(source),url:'yingxu-media://local/source'};
    p.voice={...await engine.probe(voice),url:'yingxu-media://local/voice'};
    p.clips=[{id:'a',start:0,end:1,label:'前段解说'},{id:'b',start:2,end:3,label:'人物对白',audioRole:'original'},{id:'c',start:1,end:2,label:'后段解说'}];
    p.analysis={source:{segments:[{start:2,end:3,text:'人物对白'}]}};p.matches=[{id:'row'}];
    p.dialogueReport={requested:10,inserted:2,skipped:8};
    ipcMain.handle('yingxu:call',async(_e,name,...args)=>{
      if(name==='environment')return {ok:true,value:{ffmpeg:true,version:require('../package.json').version}};
      if(name==='bootstrap')return {ok:true,value:{project:p,path:null}};
      if(name==='setDirty')return {ok:true,value:true};
      if(name==='save'){assert.equal(args[0].clips[1].audioRole,'original');return {ok:true,value:{path:path.join(temp,'test.yingxu'),savedAt:new Date().toISOString()}};}
      if(name==='restoreDialogue')return {ok:true,value:{project:p,inserted:2,skipped:8}};
      return {ok:false,error:`Unexpected ${name}`};
    });
    win=new BrowserWindow({show:false,width:1480,height:960,webPreferences:{preload:path.resolve('electron/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false,offscreen:true}});
    win.webContents.setFrameRate(60);
    await win.loadFile(path.resolve('dist/index.html'));
    const js=source=>win.webContents.executeJavaScript(source);
    const until=async source=>{const deadline=Date.now()+7000;while(Date.now()<deadline){if(await js(source))return;await new Promise(r=>setTimeout(r,15));}throw new Error(`UI timeout: ${source}; state=${await js('JSON.stringify({video:{time:document.querySelector("video")?.currentTime,paused:document.querySelector("video")?.paused,error:document.querySelector("video")?.error?.message},audio:{time:document.querySelector("audio")?.currentTime,paused:document.querySelector("audio")?.paused},selected:document.querySelector(".timeline-clip.selected")?.textContent})')}`);};
    await until('document.querySelector("video")?.readyState>=2&&document.querySelector("audio")?.readyState>=2');
    assert.equal(await js('document.body.textContent.includes("还有 8 段未找到可靠对应，未插入。")'),true);
    await js('document.querySelector(".transport-play").click()');
    await until('document.querySelector(".timeline-clip.selected")?.textContent.includes("人物对白")&&!document.querySelector("video").muted&&document.querySelector("audio").paused');
    const originalState=await js('({sourceTime:document.querySelector("video").currentTime,voiceTime:document.querySelector("audio").currentTime})');
    assert.ok(originalState.sourceTime>=2&&originalState.sourceTime<3);assert.ok(originalState.voiceTime<1.2,JSON.stringify(originalState));
    await until('document.querySelector(".timeline-clip.selected")?.textContent.includes("后段解说")&&document.querySelector("video").muted&&!document.querySelector("audio").paused');
    assert.ok((await js('document.querySelector("audio").currentTime'))<1.5);
    await until('document.querySelector(".transport-play")?.getAttribute("aria-label")==="播放"');
    // Inspector trim must retain the source-audio role, not convert it to narration.
    await js('document.querySelectorAll(".timeline-clip")[1].click()');
    await js('document.querySelector(".apply-button").click()');
    assert.equal(await js('document.querySelectorAll(".timeline-clip")[1].textContent.includes("原画对白")'),true);
    await js('window.dispatchEvent(new KeyboardEvent("keydown",{key:"s",ctrlKey:true,bubbles:true}))');
    await until('document.body.textContent.includes("项目已保存")');
    await js('document.querySelector(".original-restore").click()');
    await until('document.body.textContent.includes("已补回 2 段人物对白")');
    await fs.mkdir('.local',{recursive:true});
    await fs.writeFile('.local/original-dialogue-ui.png',(await win.webContents.capturePage()).toPNG());
    const report={version:require('../package.json').version,builtRenderer:true,realMediaPlayback:true,originalVideoUnmuted:true,narratorPausedDuringDialogue:true,narratorResumedWithoutSkipping:true,inspectorTrimRetainsOriginalRole:true,persistentUnmatchedCount:true,restoreButton:true};
    await fs.writeFile('docs/original-dialogue-ui-check.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  }finally{win?.destroy();if(temp)await fs.rm(temp,{recursive:true,force:true});}
}).then(()=>app.quit()).catch(async error=>{await fs.writeFile('docs/original-dialogue-ui-error.txt',error.stack||String(error));console.error(error);app.exit(1);});
