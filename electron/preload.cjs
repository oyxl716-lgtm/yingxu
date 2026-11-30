const {contextBridge,ipcRenderer,webUtils}=require('electron');
contextBridge.exposeInMainWorld('yingxu',{
  call:(name,...args)=>ipcRenderer.invoke('yingxu:call',name,...args),
  filePath:file=>webUtils.getPathForFile(file),
  onProgress:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:progress',handler);return()=>ipcRenderer.removeListener('yingxu:progress',handler);},
  onToolProgress:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:tool-progress',handler);return()=>ipcRenderer.removeListener('yingxu:tool-progress',handler);},
  onTasksState:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:tasks-state',handler);return()=>ipcRenderer.removeListener('yingxu:tasks-state',handler);},
  onCommand:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:command',handler);return()=>ipcRenderer.removeListener('yingxu:command',handler);},
  onUpdateState:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:update-state',handler);return()=>ipcRenderer.removeListener('yingxu:update-state',handler);},
  onProjectPatch:callback=>{const handler=(_,data)=>callback(data);ipcRenderer.on('yingxu:project-patch',handler);return()=>ipcRenderer.removeListener('yingxu:project-patch',handler);}
});
