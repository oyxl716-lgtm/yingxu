const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

function promptStore(file){
  const blank=()=>({selectedId:'',wordCount:'1800-2500',customWordCount:1800,presets:[]});
  async function read(){
    try{
      const data=JSON.parse(await fs.readFile(file,'utf8'));
      const presets=Array.isArray(data?.presets)?data.presets
        .filter(item=>item&&typeof item.id==='string'&&typeof item.name==='string'&&typeof item.content==='string')
        .map(item=>({
          id:item.id,
          name:item.name.trim().slice(0,80)||'未命名提示词',
          content:item.content.slice(0,50000),
          updatedAt:item.updatedAt||new Date().toISOString(),
        })):[];
      const selectedId=data?.selectedId===''?'':(presets.some(item=>item.id===data?.selectedId)?data.selectedId:(presets[0]?.id||''));
      const wordCount=typeof data?.wordCount==='string'?data.wordCount:'1800-2500';
      const customWordCount=Math.max(100,Math.min(15000,Number(data?.customWordCount)||1800));
      return {selectedId,wordCount,customWordCount,presets};
    }catch{
      return blank();
    }
  }
  async function write(state){
    await fs.mkdir(path.dirname(file),{recursive:true});
    const temp=`${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp,JSON.stringify(state,null,2),'utf8');
    await fs.rename(temp,file);
    return state;
  }
  async function list(){return read();}
  async function save(input={}){
    const name=String(input.name||'').trim().slice(0,80);
    const content=String(input.content||'').trim().slice(0,50000);
    if(!name)throw new Error('请填写提示词名称。');
    if(!content)throw new Error('请填写提示词内容后再保存。');
    const state=await read();
    const now=new Date().toISOString();
    const existingIndex=input.id?state.presets.findIndex(item=>item.id===input.id):-1;
    const id=existingIndex>=0?input.id:crypto.randomUUID();
    const record={id,name,content,updatedAt:now};
    if(existingIndex>=0)state.presets[existingIndex]=record;
    else state.presets.unshift(record);
    state.selectedId=id;
    return write(state);
  }
  async function select(id){
    const state=await read();
    state.selectedId=state.presets.some(item=>item.id===id)?id:'';
    return write(state);
  }
  async function remove(id){
    const state=await read();
    state.presets=state.presets.filter(item=>item.id!==id);
    if(state.selectedId===id)state.selectedId=state.presets[0]?.id||'';
    return write(state);
  }
  async function savePreferences(patch={}){
    const state=await read();
    if(patch.wordCount!==undefined)state.wordCount=String(patch.wordCount||'');
    if(patch.customWordCount!==undefined)state.customWordCount=Math.max(100,Math.min(15000,Number(patch.customWordCount)||1800));
    return write(state);
  }
  return {list,save,select,remove,savePreferences};
}

module.exports={promptStore};
