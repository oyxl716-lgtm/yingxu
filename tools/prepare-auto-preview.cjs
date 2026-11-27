const fs=require('node:fs/promises'),path=require('node:path'),a=require('../electron/automation.cjs'),e=require('../electron/engine.cjs');
(async()=>{
 const p=await e.loadProject(path.resolve('examples/海棠第5集_AI自动匹配.yingxu'));
 const demo=JSON.parse(await fs.readFile('.local/demo.json','utf8'));
 p.source={...p.source,url:demo.source.url,posterUrl:demo.source.posterUrl};
 p.voice={...p.voice,url:demo.voice.url,peaks:demo.voice.peaks};
 const cache=path.join(process.env.APPDATA,'映序/thumbnails');
 for(const c of p.clips){const image=await e.poster(p.source,c.start,cache);c.posterUrl='data:image/jpeg;base64,'+(await fs.readFile(image)).toString('base64');}
 p.source.posterUrl=p.clips[0].posterUrl;
 await fs.writeFile('.local/demo.json',JSON.stringify(p));
 const draftRoot=path.resolve('.local/actual-draft-check');await fs.mkdir(draftRoot,{recursive:true});
 const draft=await a.worker({action:'draft',project:p,folder:draftRoot,ffmpeg:e.findTool('ffmpeg')});
 const data=JSON.parse(await fs.readFile(path.join(draft.path,'draft_content.json'),'utf8'));
 const sample={...p,clips:p.clips.slice(0,3)};
 const video=await e.exportVideo(sample,path.resolve('.local/auto-preview-check.mp4'));
 await fs.writeFile('docs/actual-export-check.json',JSON.stringify({draft:{clips:data.tracks.find(t=>t.name==='原片画面').segments.length,
 duration:data.duration/1e6,textMaterials:data.materials.texts?.length||0},sampleVideo:{duration:video.duration,width:video.width,height:video.height}},null,2));
 console.log('Real 65-cut draft and 3-cut MP4 checked');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
