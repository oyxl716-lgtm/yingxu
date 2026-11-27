const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {spawn}=require('node:child_process');
const {protectConsolePipes}=require('../electron/console-pipes.cjs');

test('only a broken console pipe is ignored; other stream errors remain visible',()=>{
  const stream=new EventEmitter();protectConsolePipes([stream]);
  assert.doesNotThrow(()=>stream.emit('error',Object.assign(new Error('broken pipe'),{code:'EPIPE'})));
  const other=Object.assign(new Error('other stream failure'),{code:'EACCES'});
  assert.throws(()=>stream.emit('error',other),error=>error===other);
});

test('closing launcher stdout and stderr does not terminate the running app',async()=>{
  const child=spawn(process.execPath,['-e',`
    require(${JSON.stringify(require.resolve('../electron/console-pipes.cjs'))}).protectConsolePipes();
    process.on('message',()=>{
      console.warn('Electron warning after launcher closed');
      console.log('Normal log after launcher closed');
      setTimeout(()=>{process.send('still running');process.disconnect();},50);
    });
    process.send('ready');
  `],{stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
  let survived=false;
  await new Promise((resolve,reject)=>{
    child.on('error',reject);
    child.on('message',message=>{
      if(message==='ready'){child.stdout.destroy();child.stderr.destroy();child.send('launcher closed');}
      if(message==='still running')survived=true;
    });
    child.on('exit',(code,signal)=>code===0?resolve():reject(new Error(`Child exited ${code}/${signal}`)));
  });
  assert.equal(survived,true);
});
