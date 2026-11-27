const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {app}=require('electron');app.setName('映序');app.setPath('userData','C:/Users/Administrator/AppData/Roaming/映序');
const engine=require('../electron/engine.cjs'),auto=require('../electron/automation.cjs');app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  let folder;
  try{
    const recent=JSON.parse(await fs.readFile(path.join(app.getPath('userData'),'last-project.json'),'utf8'));
    const project=await engine.loadProject(recent.path);if(!project.source?.path)throw Error('Project has no source media.');
    folder=await fs.mkdtemp(path.join(os.tmpdir(),'yingxu-asr-smoke-'));
    const sample=path.join(folder,'voice-sample.wav'),clip=path.join(folder,'video-sample.mp4');
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-ss','20','-t','12','-i',project.source.path,'-vn','-ac','1','-ar','16000',sample]);
    await engine.run(engine.findTool('ffmpeg'),['-hide_banner','-loglevel','error','-y','-ss','20','-t','12','-i',project.source.path,'-an','-vf','scale=320:-2','-c:v','libx264','-preset','ultrafast',clip]);
    const probe=await engine.probe(sample),progress=[];
    const result=await auto.worker({action:'asr',path:sample,duration:probe.duration,model:'small',device:'auto'},{onProgress:e=>progress.push(e.label)});
    const scenes=await auto.worker({action:'scenes',path:clip,duration:12,ffmpeg:engine.findTool('ffmpeg')});
    const frame=await engine.poster({...project.source,path:clip,duration:12,size:(await fs.stat(clip)).size,mtimeMs:0},1,folder);
    const sheet=await auto.worker({action:'sheet',frames:[{path:frame,label:'本机镜头测试'}],output:path.join(folder,'sheet.jpg')});
    const report={model:result.model,device:result.device,duration:probe.duration,segments:result.segments?.length||0,
      wordSegments:result.segments?.filter(s=>s.words?.length).length||0,progress:progress.slice(0,6),
      localCutDetection:Array.isArray(scenes.scenes)&&scenes.scenes.length>0,pythonContactSheet:!!sheet.path};
    await fs.writeFile('docs/user-tool-smoke.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  }catch(error){await fs.writeFile('docs/user-tool-smoke-error.txt',error.stack||String(error));console.error(error.message);process.exitCode=1;}
  finally{if(folder)await fs.rm(folder,{recursive:true,force:true});app.quit();}
});
