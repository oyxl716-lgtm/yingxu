import React,{useEffect,useRef,useState} from 'react';
import {Clock3,Search,FolderOpen,ArrowUpRight,Trash2,LoaderCircle,Film} from 'lucide-react';
import './RecentProjects.css';

const openedTime=value=>{
  const date=new Date(value);
  return value&&Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'时间未知';
};
export default function RecentProjects({api,currentPath,onOpen,onBrowse,disabled}){
  const [items,setItems]=useState([]),[query,setQuery]=useState(''),[loading,setLoading]=useState(true);
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  const search=useRef(null),alive=useRef(true);
  useEffect(()=>{
    alive.current=true;search.current?.focus();
    api('recentProjects').then(value=>{if(alive.current)setItems(value);})
      .catch(e=>{if(alive.current)setError(e.message);}).finally(()=>{if(alive.current)setLoading(false);});
    return()=>{alive.current=false;};
  },[api]);
  const mutate=async(name,...args)=>{
    setPending(true);setError('');
    try{const value=await api(name,...args);if(alive.current)setItems(value);}
    catch(e){if(alive.current)setError(e.message);}
    finally{if(alive.current)setPending(false);}
  };
  const locked=disabled||pending||loading;
  const visible=items.filter(item=>`${item.name} ${item.path}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="recent-workspace">
    <p className="recent-description">继续上次的剪辑。移除记录会保留项目文件和素材。</p>
    <div className="recent-toolbar">
      <label className="recent-search"><Search size={16}/><input ref={search} aria-label="搜索最近项目" placeholder="搜索项目名称或位置" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <button className="text-button" disabled={locked||!items.length} onClick={()=>{if(window.confirm('清空所有最近项目记录？项目文件和素材会保留。'))mutate('clearRecentProjects');}}><Trash2 size={14}/>清空记录</button>
    </div>
    {error&&<p className="recent-error" role="alert">{error}</p>}
    <div className="recent-list" aria-busy={loading||pending}>
      {loading?<div className="recent-empty"><LoaderCircle size={25} className="spin"/><p>正在读取最近项目</p></div>:visible.length?visible.map(item=><div key={item.path} className={`recent-item ${item.available?'':'unavailable'}`}>
        <button className="recent-open" disabled={locked||!item.available} onClick={()=>onOpen(item.path)} title={item.available?`打开 ${item.name}`:'项目文件已移动或删除，请重新选择位置'}>
          <span className="recent-project-icon"><Film size={23}/></span>
          <span className="recent-copy"><span className="recent-title"><strong>{item.name}</strong>{currentPath===item.path&&<small>当前项目</small>}{item.recovery&&<small>自动保存</small>}{!item.available&&<small className="missing">文件不在原位置</small>}</span><span className="recent-path" title={item.path}>{item.path}</span><span className="recent-time"><Clock3 size={11}/>{openedTime(item.openedAt)}</span></span>
          <ArrowUpRight size={17} className="recent-open-arrow"/>
        </button>
        <button className="recent-remove" title={`移除记录：${item.name}`} aria-label={`移除记录：${item.name}`} disabled={locked} onClick={()=>mutate('removeRecentProject',item.path)}><Trash2 size={16}/></button>
      </div>):<div className="recent-empty"><Clock3 size={29}/><p>{query?'没有找到这个项目':'还没有最近项目'}</p><span>{query?'换个名称搜索，或从文件夹打开。':'保存项目或完成自动匹配后，就会出现在这里。'}</span></div>}
    </div>
    <div className="recent-footer"><span>{items.length} 个最近项目</span><button className="button secondary" disabled={locked} onClick={onBrowse}><FolderOpen size={15}/>从文件夹打开</button></div>
  </div>;
}
