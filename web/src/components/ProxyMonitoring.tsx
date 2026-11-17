import {useEffect,useId,useRef,useState} from "react";
import {enableProxyProfile,setProxyMonitoring,setLocalNetworkMonitoring,type ProxyLabStatus,type ProxyMonitoringUpdate,type ProxyProfile} from "../api/proxyLab";
import {monitoringSummary,type MonitoringLevel} from "../lib/proxyMonitoring";
import "./ProxyMonitoring.css";

export type MonitoringChange=Pick<ProxyMonitoringUpdate,"monitoring"|"profiles">;
export function MonitoringSwitch({label,enabled,disabled,onClick}:{label:string;enabled:boolean;disabled?:boolean;onClick:()=>void}){
  return <button type="button" role="switch" aria-label={label} aria-checked={enabled} disabled={disabled} onClick={onClick} className="button button--small button--secondary proxy-monitoring__switch"><span className="proxy-monitoring__track" aria-hidden="true"/>{label}：{enabled?"开":"关"}</button>;
}
export function MonitoringConfirmation({enabled,busy,error,onConfirm,onCancel}:{enabled:boolean;busy:boolean;error:string;onConfirm:()=>void;onCancel:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{dialog.current?.showModal();},[]);
  return <dialog ref={dialog} className="credentials-dialog" onCancel={e=>{if(busy)e.preventDefault();else onCancel();}}><form onSubmit={e=>{e.preventDefault();onConfirm();}}><div className="dialog-title"><h2>{enabled?"确认打开所有检测？":"确认关闭所有检测？"}</h2><button type="button" className="icon-button" disabled={busy} onClick={onCancel} aria-label="关闭">×</button></div>
    <p>{enabled?"将所有现有 YAML 配置和本机网站检测全部开启，新上传的配置也默认开启。":"将所有现有 YAML 配置和本机网站检测全部关闭，新上传的配置也默认关闭；正在执行的检测和手动 IP 评分会取消。"}</p>
    <p className="hint">之后仍可单独调整各配置或本机网站开关，总状态会随之显示为部分开启检测。配置和历史保留，IP 评分始终需要手动发起。</p>
    {error&&<p className="form-error" role="alert">{error}</p>}<div className="dialog-actions"><button type="button" className="button button--secondary" disabled={busy} onClick={onCancel}>取消</button><button type="submit" className="button" disabled={busy}>{busy?"正在保存…":enabled?"确认打开所有检测":"确认关闭所有检测"}</button></div></form></dialog>;
}
export default function ProxyMonitoring({status,profile,local=false,onChanged}:{status?:ProxyLabStatus;profile?:ProxyProfile;local?:boolean;onChanged:(value:MonitoringChange)=>void}){
  const [busy,setBusy]=useState(false),[confirm,setConfirm]=useState<boolean|null>(null),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [draft,setDraft]=useState<MonitoringLevel|null>(null);
  const help=useId(),settings=status?.monitoring,summary=monitoringSummary(status);
  const available=Boolean(settings&&settings.default_enabled!==undefined);
  async function single(){
    if(busy||!available||!settings||(!local&&!profile))return;setBusy(true);setError("");setMessage("");
    try{
      const result=local?await setLocalNetworkMonitoring(settings,!settings.local_enabled):await enableProxyProfile(profile!,!profile!.enabled,settings);
      onChanged(result);setMessage(result.message);
    }catch(e){setError(e instanceof Error?e.message:"检测开关保存失败");}finally{setBusy(false);}
  }
  async function all(){
    if(busy||!settings||confirm==null)return;setBusy(true);setError("");setMessage("");
    try{const result=await setProxyMonitoring(settings,confirm);onChanged(result);setMessage(result.message);setConfirm(null);}
    catch(e){setError(e instanceof Error?e.message:"总开关保存失败");}finally{setBusy(false);}
  }
  function requestAll(value:number){
    setDraft(null);
    if(busy||!available||!settings||value===1)return;
    const enabled=value===2;
    if(summary.level===value&&settings.default_enabled===enabled)return;
    setError("");setMessage("");setConfirm(enabled);
  }
  return <div className="proxy-monitoring">
    {settings&&(profile||local)&&<MonitoringSwitch label={local?"本机网站检测":"本配置检测"} enabled={Boolean(settings.enabled&&(local?settings.local_enabled:profile?.enabled))} disabled={busy||!available} onClick={()=>void single()}/>}
    <label className="proxy-monitoring__all" data-state={summary.level}>
      <span>所有检测</span>
      <input type="range" className="proxy-monitoring__slider" min={0} max={2} step={1} value={draft??summary.level} disabled={busy||!available}
        aria-label="所有检测" aria-valuetext={summary.label} aria-describedby={help}
        onChange={e=>setDraft(Number(e.currentTarget.value) as MonitoringLevel)}
        onPointerUp={e=>requestAll(Number(e.currentTarget.value))}
        onPointerCancel={()=>setDraft(null)} onBlur={()=>setDraft(null)}
        onKeyDown={e=>{
          if(["ArrowLeft","ArrowDown","Home","ArrowRight","ArrowUp","End"].includes(e.key)){
            e.preventDefault();requestAll(["ArrowLeft","ArrowDown","Home"].includes(e.key)?0:2);
          }
        }}/>
      <strong>{summary.label}</strong>
    </label>
    <span id={help} className="proxy-monitoring__help">向左滑动全部关闭，向右滑动全部开启；单项操作后自动汇总为中间状态。</span>
    {settings&&available&&<span className="hint">新上传配置默认{settings.default_enabled?"开启":"关闭"} · 继承最近一次总操作</span>}
    {settings&&!available&&<span className="hint">平台更新后可使用批量检测开关</span>}
    {error&&confirm==null&&<span className="form-error" role="alert">{error}</span>}{message&&<span className="hint" role="status">{message}</span>}
    {confirm!=null&&<MonitoringConfirmation enabled={confirm} busy={busy} error={error} onConfirm={()=>void all()} onCancel={()=>setConfirm(null)}/>}
  </div>;
}
