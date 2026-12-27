// Local-only request accounting. Never store credentials, prompts, media, or response text.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {AsyncLocalStorage}=require('node:async_hooks');
const storage=new AsyncLocalStorage();
const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
function provider(config){try{return new URL(config.baseUrl).origin;}catch{return '';}}
const modelKey=config=>JSON.stringify([provider(config),String(config.model||'')]);
function usageOf(data){
  const u=data?.usage||data?.usageMetadata||data;
  const input=number(u?.prompt_tokens??u?.input_tokens??u?.promptTokenCount);
  // Gemini's native output excludes thinking; compatible APIs normally include it.
  const native=number(u?.candidatesTokenCount);
  const output=number(u?.completion_tokens??u?.output_tokens)??(native===null?null:native+(number(u?.thoughtsTokenCount)||0));
  if(input===null||output===null)return null;
  const cached=Math.min(input,number(u?.prompt_tokens_details?.cached_tokens??u?.cachedContentTokenCount)||0);
  return {input,output,cached};
}
function priceOf(config,settings){
  const saved=settings?.rates?.[modelKey(config)];
  if(saved)return {...saved,source:'custom'};
  if(provider(config)==='https://api.openlux.ai'&&config.model==='gemini-3.8-flash')return {input:.1077,output:.5385,cache:null,source:'reference'};
  return null;
}
function estimate(usage,price){
  if(!usage||!price)return null;
  return ((usage.input-usage.cached)*price.input+usage.cached*(price.cache??price.input)+usage.output*price.output)/1e6;
}
function readJson(file,fallback){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fallback;}}
function readSettings(dir){return readJson(path.join(dir,'api-usage-settings.json'),{rates:{},budget:null});}
function saveSettings(dir,config,input){
  if(!config.model||!provider(config))throw new Error('请先保存模型服务地址和模型名称。');
  const settings=readSettings(dir),rates={...(settings.rates||{})};
  const clean=v=>v===''||v===null||v===undefined?null:number(Number(v));
  const a=clean(input.input),b=clean(input.output),c=clean(input.cache),budget=clean(input.budget);
  if(input.input!==''&&input.input!=null&&a===null||input.output!==''&&input.output!=null&&b===null||input.cache!==''&&input.cache!=null&&c===null||input.budget!==''&&input.budget!=null&&budget===null)throw new Error('价格和预算必须是非负数字。');
  if((a===null)!==(b===null))throw new Error('请同时填写输入和输出价格。');
  if(a!==null)rates[modelKey(config)]={input:a,output:b,cache:c};else delete rates[modelKey(config)];
  const next={rates,budget:budget>0?budget:null};fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'api-usage-settings.json'),temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(next));fs.renameSync(temp,file);return next;
}
const empty=()=>({calls:0,success:0,failed:0,unknownUsage:0,unpriced:0,input:0,output:0,cached:0,estimatedUsd:0,cacheHits:0});
function sum(total,e){
  if(e.type==='cache'){total.cacheHits+=e.count||1;return;}
  if(e.type!=='request')return;
  total.calls++;if(e.ok)total.success++;else total.failed++;
  if(!e.usage){total.unknownUsage++;return;}
  total.input+=e.usage.input;total.output+=e.usage.output;total.cached+=e.usage.cached;
  if(e.usd===null||e.usd===undefined)total.unpriced++;else total.estimatedUsd+=e.usd;
}
function createTask(dir,{projectId='',label=''}){
  const id=crypto.randomUUID(),settings=readSettings(dir),totals=empty(),startedAt=Date.now();
  const state={id,dir,projectId,label,settings,totals,startedAt,blocked:false,writeError:false};
  write(state,{type:'start'});return state;
}
function write(state,event){
  const record={...event,taskId:state.id,projectId:state.projectId,label:state.label,at:Date.now()};
  try{fs.mkdirSync(state.dir,{recursive:true});fs.appendFileSync(path.join(state.dir,'api-usage.jsonl'),JSON.stringify(record)+'\n');}catch{state.writeError=true;}
  sum(state.totals,record);
}
function finish(state,status){write(state,{type:'finish',status,blocked:state.blocked,writeError:state.writeError});}
function guard(state,config){
  if(!state||!state.settings.budget)return;
  if(state.totals.estimatedUsd>=state.settings.budget||state.totals.unknownUsage>0||state.totals.unpriced>0||!priceOf(config,state.settings)||state.writeError){state.blocked=true;throw new Error('已停止追加云端调用：达到估算费用阈值，或计费数据/模型单价不足。请核对费用统计后调整预算。');}
}
function begin(config){
  const state=storage.getStore();if(!state)return null;
  guard(state,config);
  return {state,model:String(config.model||''),provider:provider(config),price:priceOf(config,state.settings),done:false};
}
function end(request,ok,data){
  if(!request||request.done)return;request.done=true;
  const usage=usageOf(data);write(request.state,{type:'request',ok:Boolean(ok),model:request.model,provider:request.provider,usage,usd:estimate(usage,request.price),rateSource:request.price?.source||null,rate:request.price||null});
}
function cacheHit(count=1){const state=storage.getStore();if(state)write(state,{type:'cache',count});}
function summary(dir,projectId,config){
  const all=empty(),project=empty(),tasks=new Map();let content='';
  try{content=fs.readFileSync(path.join(dir,'api-usage.jsonl'),'utf8');}catch{}
  for(const line of content.split('\n')){
    if(!line)continue;let e;try{e=JSON.parse(line);}catch{continue;}
    sum(all,e);if(e.projectId!==projectId)continue;sum(project,e);
    if(!tasks.has(e.taskId))tasks.set(e.taskId,{...empty(),id:e.taskId,label:e.label,at:e.at,status:'running',blocked:false});
    const t=tasks.get(e.taskId);sum(t,e);if(e.type==='finish'){t.status=e.status;t.blocked=e.blocked;t.writeError=e.writeError;}
  }
  const settings=readSettings(dir);
  return {all,project,recent:[...tasks.values()].reverse().slice(0,12),rate:priceOf(config,settings),budget:settings.budget??null,model:config.model||'',provider:provider(config)};
}
async function trackNative(config,fn){const r=begin(config);let data;try{data=await fn();end(r,true,data);return data;}catch(e){end(r,false,data);throw e;}}
module.exports={storage,createTask,finish,begin,end,cacheHit,summary,readSettings,saveSettings,usageOf,estimate,priceOf,trackNative};
