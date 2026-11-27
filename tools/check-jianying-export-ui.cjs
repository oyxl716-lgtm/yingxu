// Test the built export UI in an isolated window; never opens Jianying or user projects.
const {app,BrowserWindow,ipcMain}=require('electron');
const path=require('node:path'),fs=require('node:fs/promises'),assert=require('node:assert/strict');
const engine=require('../electron/engine.cjs');
let win,calls=0;
app.whenReady().then(async()=>{
  try{
    const project=engine.freshProject();project.name='自动导出检查';
    project.source={path:'D:/test.mp4',name:'test.mp4',duration:3,width:320,height:180};
    project.clips=[{id:'shot',start:0,end:2,label:'镜头一'}];
    ipcMain.handle('yingxu:call',async(_event,name)=>{
      if(name==='environment')return {ok:true,value:{ffmpeg:true,version:'0.5.9'}};
      if(name==='bootstrap')return {ok:true,value:{project,path:null}};
      if(name==='setDirty')return {ok:true,value:true};
      if(name==='exportDraft'){calls++;return {ok:true,value:{path:'D:/剪映/JianyingPro Drafts/自动导出检查',name:'自动导出检查',registered:true}};}
      return {ok:false,error:`Unexpected call ${name}`};
    });
    win=new BrowserWindow({show:false,width:1480,height:960,webPreferences:{preload:path.resolve('electron/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
    await win.loadFile(path.resolve('dist/index.html'));
    const js=source=>win.webContents.executeJavaScript(source);
    const until=async source=>{const deadline=Date.now()+5000;while(Date.now()<deadline){if(await js(source))return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error(`UI timeout: ${source}`);};
    await until('document.querySelector(".project-title")?.textContent.includes("自动导出检查")');
    await js('document.querySelector(".export-menu-wrap > button").click()');
    await until('document.querySelectorAll(".export-menu [role=menuitem]").length===2');
    await js('document.querySelectorAll(".export-menu [role=menuitem]")[1].click()');
    await until('document.querySelector(".export-progress-heading strong")?.textContent==="已导出到剪映"');
    assert.equal(calls,1);assert.equal(await js('Boolean(document.querySelector(".draft-register-button"))'),false);
    assert.equal(await js('document.body.textContent.includes("导出成功，打开剪映即可在草稿列表找到。")'),true);
    await fs.writeFile('docs/jianying-export-ui-check.json',JSON.stringify({version:'0.5.9',builtRenderer:true,oneClickExport:true,successMessage:true,noManualRegistrationOnSuccess:true},null,2));
    console.log('Jianying one-click export UI passed');
  }finally{win?.destroy();app.quit();}
}).catch(error=>{console.error(error);app.exit(1);});
