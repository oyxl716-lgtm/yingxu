const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

// Store references only. Removing history never removes a project or its media.
function recentProjects(userData,options={}){
  const file=path.join(userData,'recent-projects.json');
  const projectsDir=options.projectsDir||'';
  let queue=Promise.resolve();
  const key=value=>path.normalize(value).toLowerCase();
  const valid=item=>item&&typeof item.path==='string'&&path.isAbsolute(item.path)&&path.extname(item.path).toLowerCase()==='.yingxu';
  const isAutoSavedDir=projectFile=>{
    const dirKey=key(path.dirname(projectFile));
    return dirKey===key(path.join(userData,'recovery'))||(Boolean(projectsDir)&&dirKey===key(projectsDir));
  };
  const normalize=items=>{
    const seen=new Set();
    return items.filter(valid).map(item=>({path:item.path,name:String(item.name||path.basename(item.path,'.yingxu')),
      ...(item.projectId?{projectId:String(item.projectId)}:{}),
      ...(typeof item.exportPath==='string'&&path.isAbsolute(item.exportPath)?{exportPath:item.exportPath,exportName:String(item.exportName||path.basename(item.exportPath)).slice(0,160)}:{}),
      openedAt:typeof item.openedAt==='string'?item.openedAt:null,recovery:Boolean(item.recovery)}))
      .filter(item=>{const id=key(item.path);if(seen.has(id))return false;seen.add(id);return true;})
      .sort((a,b)=>(Date.parse(b.openedAt)||0)-(Date.parse(a.openedAt)||0)).slice(0,50);
  };
  async function write(items){
    await fs.mkdir(userData,{recursive:true});
    const temp=file+'.'+crypto.randomUUID()+'.tmp';
    try{await fs.writeFile(temp,JSON.stringify({version:1,projects:items},null,2),'utf8');await fs.rename(temp,file);}
    finally{await fs.rm(temp,{force:true});}
    return items;
  }
  async function migrate(){
    const candidates=[];
    try{const last=JSON.parse(await fs.readFile(path.join(userData,'last-project.json'),'utf8'));if(valid(last))candidates.push(last.path);}catch{}
    const recoveryDir=path.join(userData,'recovery');
    try{for(const name of await fs.readdir(recoveryDir))if(name.endsWith('.yingxu'))candidates.push(path.join(recoveryDir,name));}catch{}
    const existing=(await Promise.all(candidates.map(async candidate=>{
      try{const stat=await fs.stat(candidate);return stat.isFile()?{path:candidate,openedAt:stat.mtime.toISOString(),size:stat.size}:null;}catch{return null;}
    }))).filter(Boolean).sort((a,b)=>Date.parse(b.openedAt)-Date.parse(a.openedAt)).slice(0,50);
    const projects=await Promise.all(existing.map(async item=>{
      let name,projectId;
      if(item.size<10*1024*1024)try{const parsed=JSON.parse(await fs.readFile(item.path,'utf8'));name=parsed.name;projectId=parsed.id;}catch{}
      return {...item,name,...(projectId?{projectId}:{}),recovery:key(path.dirname(item.path))===key(recoveryDir)};
    }));
    return write(normalize(projects));
  }
  async function read(){
    let raw;
    try{raw=await fs.readFile(file,'utf8');}catch(error){if(error.code==='ENOENT')return migrate();throw error;}
    // Do not silently reset a damaged history file or resurrect removed records.
    let saved;try{saved=JSON.parse(raw);}catch{throw new Error('最近项目记录无法读取，原项目文件不受影响。');}
    if(!Array.isArray(saved.projects))throw new Error('最近项目记录格式有误，原项目文件不受影响。');
    return normalize(saved.projects);
  }
  const serial=fn=>{const pending=queue.then(fn);queue=pending.catch(()=>{});return pending;};
  return {
    list:()=>serial(async()=>Promise.all((await read()).map(async item=>{
      let available=false;try{available=(await fs.stat(item.path)).isFile();}catch{}
      let exportAvailable=false;
      if(item.exportPath){try{exportAvailable=(await fs.stat(item.exportPath)).isFile();}catch{}}
      return {...item,available,exportAvailable};
    }))),
    remember:(projectFile,name,projectId,extra={})=>serial(async()=>{
      if(!valid({path:projectFile}))throw new Error('请选择 .yingxu 项目文件。');
      const items=await read();
      const existing=items.find(item=>key(item.path)===key(projectFile));
      const cleanId=projectId?String(projectId):(existing?.projectId||'');
      const expPath=typeof extra?.exportPath==='string'&&path.isAbsolute(extra.exportPath)?extra.exportPath:existing?.exportPath;
      const expName=expPath?String(extra?.exportName||existing?.exportName||path.basename(expPath)).slice(0,160):undefined;
      const rec=extra?.recovery!==undefined?Boolean(extra.recovery):isAutoSavedDir(projectFile);
      return write(normalize([{path:projectFile,name,...(cleanId?{projectId:cleanId}:{}),...(expPath?{exportPath:expPath,exportName:expName}:{}),openedAt:new Date().toISOString(),
        recovery:rec},...items.filter(item=>key(item.path)!==key(projectFile))]));
    }),
    remove:projectFile=>serial(async()=>{
      if(typeof projectFile!=='string')throw new Error('项目记录无效。');
      return write((await read()).filter(item=>key(item.path)!==key(projectFile)));
    }),
    clear:()=>serial(async()=>{await read();return write([]);}),
  };
}
module.exports={recentProjects};
