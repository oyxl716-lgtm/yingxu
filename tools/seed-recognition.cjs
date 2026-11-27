const fs=require('node:fs/promises'),path=require('node:path'),a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
(async()=>{
 const project=await e.loadProject(path.resolve('.local/海棠识别匹配检查.yingxu'));
 const demo=JSON.parse(await fs.readFile('.local/demo.json','utf8'));demo.analysis=project.analysis;demo.matches=project.matches;
 await fs.writeFile('.local/demo.json',JSON.stringify(demo));
 const cacheDir=path.join(process.env.APPDATA,'映序','analysis');await fs.mkdir(cacheDir,{recursive:true});
 for(const file of await fs.readdir('.local/analysis'))if(file.endsWith('.json'))await fs.copyFile(path.join('.local/analysis',file),path.join(cacheDir,file));
 console.log('Recognized demo and local desktop cache ready');
})().catch(e=>{console.error(e.message);process.exitCode=1;});
