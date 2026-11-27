import {defineConfig} from 'vite';
import fs from 'node:fs';
import path from 'node:path';
const demoSource='D:/海棠依旧/第5集/1111.mp4';
const demoVoice='D:/海棠依旧/第5集/配音.wav';
export default defineConfig({
  base:'./',publicDir:false,
  plugins:[{
    name:'local-demo-preview',
    configureServer(server){
      server.middlewares.use((req,res,next)=>{
        const url=(req.url||'').split('?')[0];
        let file,mime;
        if(url==='/demo.json'){file=path.resolve('.local/demo.json');mime='application/json';}
        else if(url==='/__demo/source'){file=demoSource;mime='video/mp4';}
        else if(url==='/__demo/voice'){file=demoVoice;mime='audio/wav';}
        else if(/^\/__demo\/thumb-\d\.jpg$/.test(url)){file=path.resolve('.local',path.basename(url));mime='image/jpeg';}
        else return next();
        if(!['GET','HEAD'].includes(req.method)){res.writeHead(405).end();return;}
        fs.stat(file,(error,stat)=>{
          if(error){res.writeHead(404).end();return;}
          let start=0,end=stat.size-1,status=200;
          if(req.headers.range){const m=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);if(!m){res.writeHead(416).end();return;}start=Number(m[1]);end=m[2]?Math.min(end,Number(m[2])):end;status=206;}
          if(start>end||start>=stat.size){res.writeHead(416).end();return;}
          const headers={'Content-Type':mime,'Content-Length':end-start+1,'Accept-Ranges':'bytes'};
          if(status===206)headers['Content-Range']=`bytes ${start}-${end}/${stat.size}`;
          res.writeHead(status,headers);if(req.method==='HEAD'){res.end();return;}
          const stream=fs.createReadStream(file,{start,end});res.on('close',()=>stream.destroy());stream.pipe(res);
        });
      });
    }
  }],
});
