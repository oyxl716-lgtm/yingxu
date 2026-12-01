const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

function loadDefaultPresets(defaultPresetsFile){
  if(!defaultPresetsFile)return [];
  try{
    const raw=JSON.parse(fsSync.readFileSync(defaultPresetsFile,'utf8'));
    const list=Array.isArray(raw)?raw:(Array.isArray(raw?.presets)?raw.presets:[]);
    return list
      .filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&typeof item.content==='string')
      .map(item=>({
        id:item.id,
        name:item.name.trim().slice(0,80)||'未命名提示词',
        content:item.content.slice(0,50000),
        updatedAt:item.updatedAt||new Date().toISOString(),
      }));
  }catch{
    return [];
  }
}

function promptStore(file,{defaultPresetsFile=''}={}){
  const defaults=loadDefaultPresets(defaultPresetsFile);
  const defaultIds=new Set(defaults.map(d=>d.id));
  const publicState=({selectedId,wordCount,customWordCount,presets})=>({selectedId,wordCount,customWordCount,presets});
  async function readInternal(){
    let data=null;
    try{
      data=JSON.parse(await fs.readFile(file,'utf8'));
    }catch{}
    const dismissedIds=Array.isArray(data?.dismissedIds)?data.dismissedIds.filter(id=>typeof id==='string'):[];
    const dismissedSet=new Set(dismissedIds);
    const presets=Array.isArray(data?.presets)?data.presets
      .filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&typeof item.content==='string')
      .map(item=>({
        id:item.id,
        name:item.name.trim().slice(0,80)||'未命名提示词',
        content:item.content.slice(0,50000),
        updatedAt:item.updatedAt||new Date().toISOString(),
      })):[];
    const existingIds=new Set(presets.map(p=>p.id));
    for(const def of defaults){
      if(!existingIds.has(def.id)&&!dismissedSet.has(def.id)){
        presets.push({...def});
        existingIds.add(def.id);
      }
    }
    const selectedId=data?.selectedId===''?'':(presets.some(item=>item.id===data?.selectedId)?data.selectedId:(presets[0]?.id||''));
    const wordCount=typeof data?.wordCount==='string'?data.wordCount:'1800-2500';
    const customWordCount=Math.max(100,Math.min(15000,Number(data?.customWordCount)||1800));
    return {selectedId,wordCount,customWordCount,presets,dismissedIds};
  }
  async function writeInternal(state){
    await fs.mkdir(path.dirname(file),{recursive:true});
    const temp=`${file}.${crypto.randomUUID()}.tmp`;
    const disk=publicState(state);
    if(state.dismissedIds?.length)disk.dismissedIds=state.dismissedIds;
    await fs.writeFile(temp,JSON.stringify(disk,null,2),'utf8');
    await fs.rename(temp,file);
    return publicState(state);
  }
  async function list(){return publicState(await readInternal());}
  async function save(input={}){
    const name=String(input.name||'').trim().slice(0,80);
    const content=String(input.content||'').trim().slice(0,50000);
    if(!name)throw new Error('请填写提示词名称。');
    if(!content)throw new Error('请填写提示词内容后再保存。');
    const state=await readInternal();
    const now=new Date().toISOString();
    const existingIndex=input.id?state.presets.findIndex(item=>item.id===input.id):-1;
    const id=existingIndex>=0?input.id:crypto.randomUUID();
    const record={id,name,content,updatedAt:now};
    if(existingIndex>=0)state.presets[existingIndex]=record;
    else state.presets.unshift(record);
    state.dismissedIds=state.dismissedIds.filter(d=>d!==id);
    state.selectedId=id;
    return writeInternal(state);
  }
  async function select(id){
    const state=await readInternal();
    state.selectedId=state.presets.some(item=>item.id===id)?id:'';
    return writeInternal(state);
  }
  async function remove(id){
    const state=await readInternal();
    state.presets=state.presets.filter(item=>item.id!==id);
    if(defaultIds.has(id)&&!state.dismissedIds.includes(id))state.dismissedIds.push(id);
    if(state.selectedId===id)state.selectedId=state.presets[0]?.id||'';
    return writeInternal(state);
  }
  async function savePreferences(patch={}){
    const state=await readInternal();
    if(patch.wordCount!==undefined)state.wordCount=String(patch.wordCount||'');
    if(patch.customWordCount!==undefined)state.customWordCount=Math.max(100,Math.min(15000,Number(patch.customWordCount)||1800));
    return writeInternal(state);
  }
  return {list,save,select,remove,savePreferences};
}

module.exports={promptStore};
