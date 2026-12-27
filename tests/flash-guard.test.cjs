const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const guard=require('../electron/flash-guard.cjs');
const automation=require('../electron/automation.cjs');
function project(start=984+25/30,end=start+78/30,extra={}){
  return {source:{path:'source.mp4',duration:2000},settings:{audio:'mute'},clips:[{id:'a',matchId:'m',start,end,durationFrames:Math.round((end-start)*30),...extra}],matches:[{id:'m',selected:0,candidates:[{start,end},{start:1,end:4}]}]};
}
test('actual 0.13-second leading remnant is removed while preserving 78 frames',()=>{
  const p=project(),r=guard.repairInterval(p,0,[984.96,986.16]);
  assert.equal(r.status,'fixed');assert.equal(r.start,985);assert.equal(r.end,987.6);assert.equal(Math.round((r.end-r.start)*30),78);
});
test('tail sliver is shifted backward rather than shortening the clip',()=>{
  const p=project(10,12.6),r=guard.repairInterval(p,0,[12.48]);
  assert.equal(r.status,'fixed');assert.ok(r.end<12.48);assert.equal(Math.round((r.end-r.start)*30),78);
});
test('continuous neighboring edit, original dialogue and stitched clips are preserved',()=>{
  const p=project(10,12.6);p.clips.unshift({id:'prev',start:8,end:10});
  assert.equal(guard.repairInterval(p,1,[10.1]).status,'clean');
  for(const ext of [{audioRole:'original'},{durationMethod:'stitch'},{speed:1.2}]) assert.equal(guard.repairInterval(project(10,12.6,ext),0,[10.1]).status,'skipped');
});
test('unsafe overlap or a new sliver prevent an automatic repair',()=>{
  const p=project(10,12.6);p.clips.push({id:'next',start:12.66,end:14});
  assert.equal(guard.repairInterval(p,0,[10.1]).status,'blocked');
  assert.equal(guard.repairInterval(project(10,12.6),0,[10.1,12.7]).status,'blocked');
});
test('repair copies project and updates only affected selected candidate and clip',()=>{
  const p=project();p.clips.push({id:'other',start:1,end:2});const before=JSON.stringify(p);
  const r=guard.applyScans(p,[{index:0,cuts:[984.96,986.16]}]);
  assert.equal(JSON.stringify(p),before);assert.equal(r.changes.length,1);
  assert.deepEqual(r.project.clips[1],p.clips[1]);assert.deepEqual(r.project.matches[0].candidates[1],p.matches[0].candidates[1]);
  assert.equal(r.project.matches[0].candidates[0].start,985);assert.equal(r.project.clips[0].durationFrames,78);
});
test('cached coarse index screens normal clips while selected repair always checks real frames',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'flash-guard-test-'));
  try{
    const src=path.join(dir,'source.mp4');await fs.writeFile(src,'dummy source');
    const p=project(10,12.6);p.source.path=src;const fp=await automation.fingerprint(src);
    await fs.writeFile(path.join(dir,'scene-cuts-3-'+fp+'.json'),JSON.stringify([{start:99}]));
    let calls=0;const probeImpl=async()=>{calls++;return [10.1];};
    const auto=await guard.scanAndRepair(p,dir,{probeImpl});assert.equal(auto.screened,1);assert.equal(calls,0);
    const selected=await guard.scanAndRepair(p,dir,{clipId:'a',probeImpl});assert.equal(selected.changes.length,1);assert.equal(calls,1);
    await guard.scanAndRepair(p,dir,{clipId:'a',probeImpl});assert.equal(calls,1);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});
