// Exercise the built renderer with real temporary project/history files.
// The user's open app, projects, model settings and history are not touched.
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {recentProjects}=require('../electron/recent-projects.cjs');
const engine=require('../electron/engine.cjs');
let temp,win;
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  try{
    temp=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-recent-ui-'));
    const store=recentProjects(path.join(temp,'userdata'));
    let current=engine.freshProject();current.name='当前试剪项目';
    const currentFile=path.join(temp,'当前试剪项目.yingxu');await engine.saveProject(current,currentFile);
    for(let i=1;i<=14;i++){
      const p=engine.freshProject();p.name=`海棠依旧 · 第${i}集`;
      const file=path.join(temp,`第${i}集.yingxu`);await engine.saveProject(p,file);await store.remember(file,p.name);
    }
    const missingFile=path.join(temp,'已移动项目.yingxu');await store.remember(missingFile,'已移动项目');
    await store.remember(currentFile,current.name);
    let opens=0;
    ipcMain.handle('yingxu:call',async(_event,name,...args)=>{
      try{
        let value;
        if(name==='environment')value={ffmpeg:true,version:'0.5.9'};
        else if(name==='bootstrap')value={project:current,path:currentFile};
        else if(name==='setDirty')value=true;
        else if(name==='recentProjects')value=await store.list();
        else if(name==='removeRecentProject'){await store.remove(args[0]);value=await store.list();}
        else if(name==='clearRecentProjects'){await store.clear();value=[];}
        else if(name==='openRecentProject'){
          current=await engine.loadProject(args[0]);await store.remember(args[0],current.name);opens++;
          value={project:current,path:args[0]};
        }else if(name==='newProject')value=engine.freshProject();
        else throw new Error(`Unexpected call: ${name}`);
        return {ok:true,value};
      }catch(error){return {ok:false,error:error.message};}
    });
    win=new BrowserWindow({show:false,width:1480,height:960,webPreferences:{preload:path.resolve('electron/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
    win.webContents.on('render-process-gone',(_e,details)=>{throw new Error(JSON.stringify(details));});
    await win.loadFile(path.resolve('dist/index.html'));
    const js=async source=>{try{return await win.webContents.executeJavaScript(source);}catch(error){throw new Error(`${source}\n${error.message}`);}};
    const until=async source=>{
      const deadline=Date.now()+8000;
      while(Date.now()<deadline){if(await js(source))return;await new Promise(resolve=>setTimeout(resolve,35));}
      throw new Error(`UI timeout: ${source}`);
    };
    const clickText=text=>js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`);
    const close=()=>js(`document.querySelector('[role="dialog"] button[aria-label="关闭窗口"]').click()`);
    const openHistory=async()=>{await clickText('最近项目');await until('document.querySelectorAll(".recent-item").length>0');};
    await until('document.querySelector(".project-title")?.textContent.includes("当前试剪项目")');
    await openHistory();assert.equal(await js('document.querySelectorAll(".recent-item").length'),16);
    assert.equal(await js('document.activeElement.getAttribute("aria-label")'),'搜索最近项目');
    assert.equal(await js('document.querySelector(".recent-list").scrollHeight>document.querySelector(".recent-list").clientHeight'),true);
    assert.equal(await js('document.querySelector(".unavailable .recent-open").disabled'),true);
    await fs.writeFile('.local/recent-projects-ui.png',(await win.webContents.capturePage()).toPNG());
    win.setSize(1120,760);await new Promise(resolve=>setTimeout(resolve,80));
    const bounds=await js(`(()=>{const d=document.querySelector('[role="dialog"]').getBoundingClientRect(),f=document.querySelector('.recent-footer').getBoundingClientRect(),b=document.querySelector('.recent-projects-button').getBoundingClientRect();return {fits:d.top>=0&&d.bottom<=innerHeight&&d.right<=innerWidth,footerVisible:f.bottom<=d.bottom,toolbarVisible:b.right<=innerWidth};})()`);
    assert.ok(bounds.fits&&bounds.footerVisible&&bounds.toolbarVisible,JSON.stringify(bounds));
    await fs.writeFile('.local/recent-projects-ui-small.png',(await win.webContents.capturePage()).toPNG());
    await js(`(()=>{const input=document.querySelector('.recent-search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'第5集');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await until('document.querySelectorAll(".recent-item").length===1');
    await js('document.querySelector(".recent-open").click()');
    await until('!document.querySelector("[role=dialog]")&&document.querySelector(".project-title").textContent.includes("第5集")');assert.equal(opens,1);
    // Unsaved edits are protected even when switching through the new list.
    await js('document.querySelector(".project-title").click()');
    await js(`(()=>{const input=document.querySelector('.rename-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'未保存的名字');input.dispatchEvent(new Event('input',{bubbles:true}));input.blur();window.confirm=()=>false;})()`);
    await until('document.querySelector(".save-status").textContent.includes("未保存")');
    await openHistory();await js('document.querySelectorAll(".recent-open")[1].click()');
    assert.equal(opens,1);assert.equal(await js('Boolean(document.querySelector(".recent-modal"))'),true);
    await js('window.confirm=()=>true;document.querySelectorAll(".recent-open")[1].click()');
    await until('!document.querySelector(".recent-modal")');assert.equal(opens,2);
    await js('document.querySelector("button[aria-label=新建项目]").click()');
    await until('document.querySelector(".project-title").textContent.includes("未命名项目")');
    await openHistory();assert.equal((await store.list()).length,16,'new project must preserve old records');
    const removed=await js('document.querySelector(".recent-item .recent-path").textContent');
    await js('document.querySelector(".recent-remove").click()');await until('document.querySelectorAll(".recent-item").length===15');
    await fs.access(removed);await close();await openHistory();
    assert.equal(await js('document.querySelectorAll(".recent-item").length'),15);
    await js('void(window.confirm=()=>false)');await clickText('清空记录');assert.equal((await store.list()).length,15);
    await js('void(window.confirm=()=>true)');await clickText('清空记录');await until('document.querySelector(".recent-empty p")?.textContent==="还没有最近项目"');
    assert.deepEqual(await recentProjects(path.join(temp,'userdata')).list(),[]);await fs.access(currentFile);await fs.access(removed);
    const report={version:'0.5.9',builtRenderer:true,search:true,scroll:true,minimumWindowLayout:bounds,openProject:true,unsavedChangesProtected:true,newProjectPreservesHistory:true,removePersists:true,clearPersists:true,projectFilesPreserved:true};
    await fs.writeFile('docs/recent-projects-ui-check.json',JSON.stringify(report,null,2));
    await fs.rm('docs/recent-projects-ui-error.txt',{force:true});
    console.log(JSON.stringify(report));
  }finally{win?.destroy();if(temp)await fs.rm(temp,{recursive:true,force:true});}
  app.quit();
}).catch(error=>{require('node:fs').writeFileSync('docs/recent-projects-ui-error.txt',error.stack||String(error));app.exit(1);});
