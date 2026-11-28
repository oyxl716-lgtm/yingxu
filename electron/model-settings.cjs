const fs=require('node:fs/promises');
const automation=require('./automation.cjs');
function settingsStore(file,secureStorage){
  async function read(){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch{return {baseUrl:'',model:'',key:'',chatModels:[],chat:{baseUrl:'',model:'',key:''}};}}
  const cleanList=list=>[...new Set((Array.isArray(list)?list:[]).map(v=>String(v||'').trim()).filter(Boolean))].slice(0,100);
  async function publicSettings(){
    const d=await read();
    const chat=d.chat||{};
    return {
      baseUrl:d.baseUrl||'',
      model:d.model||'',
      hasKey:Boolean(d.key),
      chatModels:cleanList(d.chatModels),
      chat:{baseUrl:chat.baseUrl||'',model:chat.model||'',hasKey:Boolean(chat.key)},
    };
  }
  async function save(input){
    const old=await read();if(input.baseUrl)automation.endpoint(input.baseUrl);
    const data={
      baseUrl:String(input.baseUrl||'').trim(),
      model:String(input.model||'').trim(),
      key:input.clearKey?'':old.key||'',
      chatModels:input.chatModels!==undefined?cleanList(input.chatModels):cleanList(old.chatModels),
    };
    if(input.apiKey){
      if(!await secureStorage.isAsyncEncryptionAvailable())throw new Error('系统安全存储暂不可用，密钥没有保存。');
      data.key=(await secureStorage.encryptStringAsync(input.apiKey)).toString('base64');
    }
    const oldChat=old.chat||{};
    if(input.chat!==undefined){
      const chatIn=input.chat||{};
      const chatBase=String(chatIn.baseUrl||'').trim();
      if(chatBase)automation.endpoint(chatBase);
      const chatData={baseUrl:chatBase,model:String(chatIn.model||'').trim(),key:chatIn.clearKey?'':oldChat.key||''};
      if(chatIn.apiKey){
        if(!await secureStorage.isAsyncEncryptionAvailable())throw new Error('系统安全存储暂不可用，对话模型密钥没有保存。');
        chatData.key=(await secureStorage.encryptStringAsync(chatIn.apiKey)).toString('base64');
      }
      data.chat=chatData;
    }else if(old.chat){
      data.chat=oldChat;
    }
    const temp=file+'.tmp';await fs.writeFile(temp,JSON.stringify(data),'utf8');await fs.rename(temp,file);return publicSettings();
  }
  async function privateSettings(){
    const d=await read();
    const apiKey=d.key?(await secureStorage.decryptStringAsync(Buffer.from(d.key,'base64'))).result:'';
    return {baseUrl:d.baseUrl||'',model:d.model||'',apiKey};
  }
  async function privateChatSettings(overrideModel=''){
    const d=await read();
    const mainKey=d.key?(await secureStorage.decryptStringAsync(Buffer.from(d.key,'base64'))).result:'';
    const chat=d.chat||{};
    const chatBase=String(chat.baseUrl||'').trim();
    const chatModel=String(chat.model||'').trim();
    const chatKey=chat.key?(await secureStorage.decryptStringAsync(Buffer.from(chat.key,'base64'))).result:'';
    const chosen=String(overrideModel||'').trim();
    if(chosen){
      if(chosen===chatModel&&(chatBase||chatKey)){
        return {baseUrl:chatBase||d.baseUrl||'',model:chosen,apiKey:chatKey||((!chatBase||chatBase===(d.baseUrl||''))?mainKey:''),isDedicated:true};
      }
      return {baseUrl:d.baseUrl||'',model:chosen,apiKey:mainKey,isDedicated:chosen!==(d.model||'')};
    }
    const baseUrl=chatBase||d.baseUrl||'';
    const model=chatModel||d.model||'';
    const apiKey=chatKey||((!chatBase||chatBase===(d.baseUrl||''))?mainKey:'');
    return {baseUrl,model,apiKey,isDedicated:Boolean(chatBase||chatModel||chatKey)};
  }
  return {publicSettings,save,privateSettings,privateChatSettings};
}
module.exports={settingsStore};
