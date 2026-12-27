import React,{useEffect,useState} from 'react';
import {ChevronDown,ChevronUp,DollarSign,RefreshCw} from 'lucide-react';

export const readIndexMode=()=>{try{return localStorage.getItem('yingxu.indexMode')==='fine'?'fine':'normal';}catch{return 'normal';}};
export const readEditMode=()=>{try{const m=localStorage.getItem('yingxu.editModeV2');return ['fast','balanced','precision'].includes(m)?m:'fast';}catch{return 'fast';}};
export const savePreference=(key,value)=>{try{localStorage.setItem(`yingxu.${key==='editMode'?'editModeV2':key}`,value);}catch{}};
const dollars=n=>`$${Number(n||0).toFixed(4)}`;
const fmt=n=>Number(n||0).toLocaleString('zh-CN');
const cost=t=>!t?.calls?'$0.0000':(t.unknownUsage||t.unpriced)?`${dollars(t.estimatedUsd)} + 未知`:`≈ ${dollars(t.estimatedUsd)}`;
const labels={fast:'字幕极速匹配',balanced:'均衡剪辑',precision:'高精度剪辑'};
const descriptions={fast:'按原片字幕时间戳批量匹配，不调用视觉模型；低置信度画面标记待核验。',balanced:'字幕优先，整个任务最多额外复核6个疑难镜头，不做全片视觉索引。',precision:'保留完整视觉索引、多轮候选和画面复核；可能耗时较长并产生较多API费用。'};
export function IndexModeSelect({value,onChange,disabled}){return <label className="mode-select" title={value==='normal'?'普通索引：稀疏抽帧与对白，匹配时复用本地切镜和向量，不主动做全片视频视觉索引。':'精细索引：优先连续视频逐镜分析；不支持视频输入时采用更密集抽帧。'}><span>原片索引</span><select aria-label="原片索引模式" value={value} onChange={e=>onChange(e.target.value)} disabled={disabled}><option value="normal">普通索引 · 省费用</option><option value="fine">精细索引 · 更详细</option></select></label>;}
export function EditModeSelect({value,onChange,disabled}){return <label className="mode-select" title={descriptions[value]}><span>剪辑模式</span><select aria-label="剪辑模式" value={value} onChange={e=>onChange(e.target.value)} disabled={disabled}>{Object.entries(labels).map(([id,label])=><option key={id} value={id}>{label}{id==='fast'?'（推荐）':''}</option>)}</select></label>;}
export default function ApiUsagePanel({api,native,projectId='',active=true,running=false,modelRefreshKey,notify}){
  const [data,setData]=useState(null),[expanded,setExpanded]=useState(false),[form,setForm]=useState({input:'',output:'',cache:'',budget:''}),[saving,setSaving]=useState(false);
  const refresh=()=>api('getApiUsage',projectId).then(setData).catch(()=>{});
  useEffect(()=>{if(!native||!active)return;let live=true;const load=()=>api('getApiUsage',projectId).then(d=>{if(live)setData(d);}).catch(()=>{});load();const timer=running?setInterval(load,1600):null;return()=>{live=false;if(timer)clearInterval(timer);};},[native,active,projectId,running,modelRefreshKey]);
  useEffect(()=>{if(!data)return;setForm({input:data.rate?.input??'',output:data.rate?.output??'',cache:data.rate?.cache??'',budget:data.budget??''});},[data?.model,data?.provider,data?.rate?.input,data?.rate?.output,data?.rate?.cache,data?.budget]);
  const save=async()=>{setSaving(true);try{const next=await api('saveApiUsageSettings',{...form,projectId});setData(next);notify?.('已保存估算单价与费用阈值（下次任务生效）');}catch(e){notify?.(e.message,'error');}finally{setSaving(false);}};
  if(!native)return null;
  const last=data?.recent?.[0],totals=data?.project,all=data?.all;
  return <div className="api-usage-panel">
    <button className="api-usage-summary" type="button" onClick={()=>setExpanded(x=>!x)} aria-expanded={expanded}><DollarSign size={15}/><strong>费用统计</strong><span>本次 {last?cost(last):'—'}</span><span>本项目 {totals?cost(totals):'—'}</span><span>{last?`${fmt(last.calls)} 次请求`:'等待任务'}</span><small>估算 · USD</small>{expanded?<ChevronUp size={14}/>:<ChevronDown size={14}/>}</button>
    {expanded&&<div className="api-usage-details">
      <div className="api-usage-totals"><div><small>本次输入 / 输出 Token</small><strong>{fmt(last?.input)} / {fmt(last?.output)}</strong></div><div><small>本项目累计请求 / 本地缓存复用</small><strong>{fmt(totals?.calls)} / {fmt(totals?.cacheHits)}</strong></div><div><small>本机所有项目累计估算</small><strong>{all?cost(all):'—'}</strong></div><button className="button secondary compact-btn" onClick={refresh}><RefreshCw size={13}/>刷新</button></div>
      {last?.blocked&&<p className="api-usage-warning">本次已停止追加云端请求，请检查费用阈值或缺失的计费信息。</p>}
      {(last?.unknownUsage>0||last?.unpriced>0)&&<p className="api-usage-warning">{last.unknownUsage} 次请求未取得完整 Token，{last.unpriced} 次缺少单价；显示金额不是完整账单。</p>}
      <div className="api-usage-rates"><p>主模型：{data?.model||'未配置'} {data?.rate?.source==='reference'?'· 公开最低参考价（请按实际线路修改）':data?.rate?.source==='custom'?'· 自定义价格':'· 请填写实际单价'}</p><div className="api-rate-inputs">{[['input','输入 USD/百万 Token'],['output','输出 USD/百万 Token'],['cache','缓存读 USD/百万 Token（可空）'],['budget','每任务估算阈值 USD（可空）']].map(([key,label])=><label key={key}>{label}<input type="number" min="0" step="any" placeholder={key==='budget'?'不限':key==='cache'?'按输入价':'未配置'} value={form[key]} onChange={e=>setForm(f=>({...f,[key]:e.target.value}))} disabled={running||saving}/></label>)}<button className="button secondary compact-btn" onClick={save} disabled={running||saving}>保存价格</button></div><small>按服务商返回的 Token 估算，非账单扣费；费用阈值只阻止后续请求，已发出的并行请求仍可能产生费用。自 V0.6.6 起统计，不补算历史。</small></div>
      <div className="api-usage-history"><strong>最近任务</strong>{data?.recent?.length?data.recent.slice(0,6).map(t=><div key={t.id}><span title={t.label}>{t.label}</span><small>{t.status==='running'?'进行中':t.status==='complete'?'完成':t.status==='cancelled'?'取消':'失败'} · {fmt(t.calls)} 次 · {fmt(t.input+t.output)} Token</small><strong>{cost(t)}</strong></div>):<small>暂无记录</small>}</div>
    </div>}
  </div>;
}
