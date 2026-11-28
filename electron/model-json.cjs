class ModelJsonError extends Error {}

function decode(text,validate){
  // Strip leaked thinking blocks so stray braces/quotes inside reasoning cannot block the JSON scan.
  const cleaned=String(text||'').replace(/<think>[\s\S]*?<\/think>/gi,'').replace(/^[\s\S]*?<\/think>/i,'');
  // Try the full reply, then individual balanced objects so prose and code fences are harmless.
  let parsed=false;
  const read=value=>{let data;try{data=JSON.parse(value);}catch{return undefined;}parsed=true;return validate(data);};
  const direct=read(cleaned);
  if(direct!==undefined)return direct;
  let start=-1,depth=0,quoted=false,escape=false;
  for(let i=0;i<cleaned.length;i++){
    const char=cleaned[i];
    if(!depth){if(char==='{'){start=i;depth=1;}continue;}
    if(quoted){if(escape)escape=false;else if(char==='\\')escape=true;else if(char==='"')quoted=false;continue;}
    if(char==='"')quoted=true;
    else if(char==='{')depth++;
    else if(char==='}'&&!--depth){const result=read(cleaned.slice(start,i+1));if(result!==undefined)return result;}
  }
  throw new ModelJsonError(parsed?'模型回复可以读取，但字段、编号或时间范围不符合要求':'模型回复不是完整有效的 JSON');
}

async function requestJson(chat,config,messages,{label,validate,onRetry=()=>{},...options}){
  const chatOptions={jsonObject:true,reasoningEffort:'low',...options};
  let reason='';
  for(let attempt=0;attempt<2;attempt++){
    options.signal?.throwIfAborted();
    const prompt=attempt?[...messages,{role:'user',content:`上一条结果未通过检查：${reason}。请根据原始材料重新回答，只输出一个完整闭合的 JSON 对象，严格使用指定字段和编号，严禁输出思考过程、Markdown标记、解释或分析。`}]:messages;
    try{return decode(await chat(config,prompt,chatOptions),validate);}
    catch(error){
      if(!(error instanceof ModelJsonError))throw error;
      reason=error.message;
      if(attempt)throw new ModelJsonError(`${label}：${reason}（已重试）`);
      onRetry();
    }
  }
}

const integer=value=>Number.isSafeInteger(value)?value:typeof value==='string'&&/^-?\d+$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):undefined;
module.exports={ModelJsonError,decode,requestJson,integer};
