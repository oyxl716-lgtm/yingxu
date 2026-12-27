// Release gate for Yingxu: check the real desktop archive, then execute its backend regression tests.
// Usage: node tools/verify-desktop-release.cjs [optional-absolute-app.asar-path]
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const crypto=require('node:crypto');
const source=path.resolve(__dirname,'..');
const archive=path.resolve(process.argv[2]||path.join(source,'release-v066','Yingxu-win32-x64','resources','app.asar'));
const asar=require(path.join(source,'node_modules','@electron','asar','lib','asar.js'));
const logDir=path.join(source,'.local','release-verification');
fs.mkdirSync(logDir,{recursive:true});
const work=fs.mkdtempSync(path.join(logDir,'check-'));
const hash=buffer=>crypto.createHash('sha256').update(buffer).digest('hex');
const p=JSON.parse(asar.extractFile(archive,'package.json').toString('utf8'));
const sourcePackage=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
const report={archive,version:p.version,archiveSha256:hash(fs.readFileSync(archive)),verifiedAt:new Date().toISOString(),checks:[]};
let exit=1;
try{
  assert.equal(p.version,sourcePackage.version,'Desktop archive does not match source version');
  const core=['electron/main.cjs','electron/preload.cjs','electron/engine.cjs','electron/automation.cjs','electron/subtitle-planner.cjs','electron/flash-guard.cjs','electron/story-range.cjs','electron/credits-fingerprint.cjs','electron/editing-modes.cjs','electron/original-dialogue.cjs','electron/narrato-writer.cjs','electron/narrato-templates.json','shared/audio-plan.mjs',...fs.readdirSync(path.join(source,'dist'),{recursive:true}).filter(f=>fs.statSync(path.join(source,'dist',f)).isFile()).map(f=>`dist/${f.split(path.sep).join('/')}`)];
  for(const name of core){const packaged=asar.extractFile(archive,path.normalize(name));assert.ok(packaged.equals(fs.readFileSync(path.join(source,name))),`Actual shipped file differs from source: ${name}`);report.checks.push({file:name,sha256:hash(packaged),matchesSource:true});}
  asar.extractAll(archive,work);
  const dir=path.join(work,'tests');fs.mkdirSync(dir,{recursive:true});
  const tests=['narrato-writer.test.cjs','inspiration-optimization.test.cjs','prove-it-works.test.cjs','subtitle-planner.test.cjs','flash-guard.test.cjs','story-range.test.cjs'];
  for(const name of tests)fs.copyFileSync(path.join(source,'tests',name),path.join(dir,name));
  const result=spawnSync(process.execPath,['--test',...tests.map(f=>path.join(dir,f))],{cwd:work,encoding:'utf8',maxBuffer:16*1024*1024});
  report.testExitCode=result.status??1;report.testOutput=(result.stdout||'')+'\n'+(result.stderr||'');
  process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
  exit=report.testExitCode;
}catch(error){report.error=String(error.stack||error);console.error(report.error);}
finally{
  report.pass=exit===0;const log=path.join(logDir,`release-check-${Date.now()}.json`);
  fs.writeFileSync(log,JSON.stringify(report,null,2));console.log('Verification report:',log,'PASS:',report.pass);
  // Only delete the unique extraction created by this invocation.
  const resolved=path.resolve(work);if(path.dirname(resolved)===path.resolve(logDir)&&path.basename(resolved).startsWith('check-'))fs.rmSync(resolved,{recursive:true,force:true});
}
process.exitCode=exit;
