const fs=require('node:fs/promises');
const path=require('node:path');
const engine=require('../electron/engine.cjs');
(async()=>{
  const local=path.resolve(__dirname,'../.local');await fs.mkdir(local,{recursive:true});
  const p=await engine.importFolder('D:/海棠依旧/第5集');p.name='海棠依旧 · 第5集';p.demo=true;
  p.clips=[{id:'demo-1',start:2141.6,end:2146.25,label:'开场 · 一身军装'},
    {id:'demo-2',start:2155,end:2162.86,label:'人物反应'},
    {id:'demo-3',start:392,end:397.62,label:'西花厅 · 赴宴'}];
  p.source.url='/__demo/source';p.source.posterUrl='/__demo/thumb-0.jpg';
  for(let i=0;i<p.clips.length;i++){
    const file=await engine.poster(p.source,p.clips[i].start,path.join(local,'thumbnails'));
    await fs.copyFile(file,path.join(local,`thumb-${i}.jpg`));p.clips[i].posterUrl=`/__demo/thumb-${i}.jpg`;
  }
  if(p.voice){p.voice.url='/__demo/voice';p.voice.peaks=await engine.waveform(p.voice.path);}
  await fs.writeFile(path.join(local,'demo.json'),JSON.stringify(p));
  console.log('Local demo ready; original media stays in place.');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
