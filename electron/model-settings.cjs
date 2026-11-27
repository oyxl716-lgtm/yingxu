const fs=require('node:fs/promises');
const automation=require('./automation.cjs');
function settingsStore(file,secureStorage){
  async function read(){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch{return {baseUrl:'',model:'',key:''};}}
  async function publicSettings(){const d=await read();return {baseUrl:d.baseUrl||'',model:d.model||'',hasKey:Boolean(d.key)};}
  async function save(input){
    const old=await read();if(input.baseUrl)automation.endpoint(input.baseUrl);
    const data={baseUrl:String(input.baseUrl||'').trim(),model:String(input.model||'').trim(),key:input.clearKey?'':old.key||''};
    if(input.apiKey){
      if(!await secureStorage.isAsyncEncryptionAvailable())throw new Error('系统安全存储暂不可用，密钥没有保存。');
      data.key=(await secureStorage.encryptStringAsync(input.apiKey)).toString('base64');
    }
    const temp=file+'.tmp';await fs.writeFile(temp,JSON.stringify(data),'utf8');await fs.rename(temp,file);return publicSettings();
  }
  async function privateSettings(){
    const d=await read();
    const apiKey=d.key?(await secureStorage.decryptStringAsync(Buffer.from(d.key,'base64'))).result:'';
    return {baseUrl:d.baseUrl||'',model:d.model||'',apiKey};
  }
  return {publicSettings,save,privateSettings};
}
module.exports={settingsStore};
