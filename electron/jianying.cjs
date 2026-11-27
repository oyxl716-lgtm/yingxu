const JIANYING_IMAGES=['JianyingPro.exe','JianyingProTray.exe'];
const path=require('node:path');
const fs=require('node:fs/promises');
function detectJianyingProcesses(result){
  if(!result||result.status!==0)return {running:true,known:false,processes:[],reason:'无法确认剪映是否已完全退出。请退出剪映后重试。'};
  const output=String(result.stdout||'');
  const csvNames=[...output.matchAll(/^"([^"]+)"/gm)].map(match=>match[1].toLowerCase());
  const processes=JIANYING_IMAGES.filter(name=>csvNames.includes(name.toLowerCase())||new RegExp(`(?:^|\\s)${name.replaceAll('.','\\.')}\\b`,'im').test(output));
  return processes.length?{running:true,known:true,processes,reason:'检测到剪映或剪映托盘仍在运行。请先完全退出剪映和右下角托盘，再点“加入剪映列表”。'}
    :{running:false,known:true,processes:[],reason:''};
}
function tasklist(childProcess=require('node:child_process')){
  const executable=path.join(process.env.SystemRoot||'C:\\Windows','System32','tasklist.exe');
  return childProcess.spawnSync(executable,['/FO','CSV','/NH'],
    {windowsHide:true,encoding:'utf8',timeout:5000});
}
// Use Jianying's own setting, rather than asking for an arbitrary export folder.
async function draftDestination(localAppData){
  const userData=path.join(localAppData,'JianyingPro','User Data');
  const defaultRoot=path.join(userData,'Projects','com.lveditor.draft');
  const registry=path.join(defaultRoot,'root_meta_info.json');
  let data;
  try{data=JSON.parse(await fs.readFile(registry,'utf8'));}
  catch{throw new Error('未找到可读取的剪映草稿列表。请先安装并打开一次剪映，再完全退出后重试。');}
  if(!Array.isArray(data.all_draft_store))throw new Error('剪映草稿列表格式不兼容，未写入任何草稿。');
  let config='';
  try{config=await fs.readFile(path.join(userData,'Config','globalSetting'),'utf8');}
  catch(error){if(error.code!=='ENOENT')throw new Error('无法读取剪映的草稿位置设置，请检查文件权限。');}
  const setting=config.match(/^\s*currentCustomDraftPath\s*=(.*)$/m);
  let folder=defaultRoot;
  if(setting){
    const value=setting[1].trim().replace(/^"(.*)"$/,'$1').replace(/\\x([0-9a-fA-F]{4})/g,(_,hex)=>String.fromCharCode(parseInt(hex,16))).replace(/\\\\/g,'\\');
    if(value){
      if(!path.isAbsolute(value))throw new Error('剪映设置中的草稿目录不是有效的完整路径，请在剪映设置中检查草稿位置。');
      folder=path.normalize(value);
    }
  }else{
    // Older versions can record a custom root only on local draft entries.
    const roots=data.all_draft_store.filter(d=>!d.tm_draft_removed&&d.draft_root_path&&path.isAbsolute(d.draft_root_path))
      .sort((a,b)=>(Number(b.tm_draft_modified)||0)-(Number(a.tm_draft_modified)||0));
    if(roots.length)folder=path.normalize(roots[0].draft_root_path);
  }
  try{if(!(await fs.stat(folder)).isDirectory())throw new Error('not a directory');}
  catch{throw new Error(`剪映草稿目录无法访问：${folder}。请检查磁盘是否连接，或在剪映中重新设置草稿位置。`);}
  const localRegistry=path.join(folder,'root_meta_info.json');
  return {folder,registry,registries:[...new Set([registry,localRegistry])]};
}
async function exportToJianying({localAppData,generate,register,inspect=()=>detectJianyingProcesses(tasklist())}){
  const before=inspect();
  if(before.running)throw new Error('请先完全退出剪映（包括右下角托盘），然后重新点击“导出到剪映”。');
  const destination=await draftDestination(localAppData);
  const draft=await generate(destination.folder);
  draft.registered=false;
  const after=inspect();
  if(after.running){draft.registerMessage=after.reason;return draft;}
  try{await register(draft.path,destination.registry);draft.registered=true;}
  catch(error){draft.registerMessage=`草稿已保存，但未能加入剪映列表：${error.message}`;return draft;}
  for(const registry of destination.registries.slice(1)){
    try{await fs.access(registry);await register(draft.path,registry);}
    catch(error){if(error.code!=='ENOENT')draft.registerWarning=error.message;}
  }
  return draft;
}
module.exports={detectJianyingProcesses,tasklist,JIANYING_IMAGES,draftDestination,exportToJianying};
