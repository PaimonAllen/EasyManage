import {useScanBackView} from "./ScanBackNavigation";
import {Fragment,useEffect,useRef,useState,type ReactNode} from "react";
import {fetchSpacePage,type SpaceEntry,type SpacePage,type SpaceResult} from "../api/diskSpace";
import {readSpaceView,rememberSpaceView} from "../lib/diskSpaceSession";
import {stableSpacePage,type SpaceBasis,type SpaceSort} from "../lib/diskSpace";
import {formatBytes} from "../lib/format";
import {useSpacePathMenu} from "./SpacePathMenu";

const reasons:Record<string,string>={time_limit:"已达到扫描时限",entry_limit:"已达到条目上限",cancelled:"扫描已取消",memory_limit:"扫描达到内存保护上限",platform_memory_low:"平台可用内存不足",unreadable_entries:"部分目录读取受限",connection_lost:"扫描连接中断",platform_storage_low:"平台结果存储空间不足",platform_storage_unknown:"无法确认结果存储空间"};

export function UserSpaceVisualization({nodeId,scanId,result}:{nodeId:string;scanId:string;result:SpaceResult}){
  const [saved]=useState(()=>readSpaceView(nodeId,scanId));
  const [basis,setBasis]=useState<SpaceBasis>(saved?.basis??"allocated");
  const [sort,setSort]=useState<SpaceSort>(saved?.sort??"size");const [ascending,setAscending]=useState(saved?.ascending??false);
  const [search,setSearch]=useState(saved?.search??"");const [filter,setFilter]=useState(saved?.search??"");
  const [offset,setOffset]=useState(saved?.offset??0);const [expanded,setExpanded]=useState<number[]>(saved?.expanded??[]);
  const [diskOffsets,setDiskOffsets]=useState<Record<number,number>>({});
  const [page,setPage]=useState<SpacePage>();const [disks,setDisks]=useState<Map<number,SpacePage>>(new Map());
  const [busy,setBusy]=useState(false);const [error,setError]=useState("");
  const refresh=useRef<()=>void>(()=>{});const pathMenu=useSpacePathMenu();
  useEffect(()=>{if(search===filter)return;const timer=setTimeout(()=>{setFilter(search);setOffset(0);},250);return()=>clearTimeout(timer);},[search,filter]);
  const expandedKey=expanded.join(","),diskOffsetKey=JSON.stringify(diskOffsets);
  useEffect(()=>{
    const controller=new AbortController();let running=false,queued=false,initial=true;
    async function load(){
      if(running){queued=true;return;}running=true;
      do{
        queued=false;if(initial)setBusy(true);
        try{
          const next=await fetchSpacePage(nodeId,scanId,0,basis,sort,ascending,offset,filter,controller.signal);
          if(controller.signal.aborted)return;
          setPage(previous=>initial?next:stableSpacePage(previous,next));setError("");
          const children=await Promise.all(expanded.map(async id=>[id,await fetchSpacePage(nodeId,scanId,id,basis,sort,ascending,diskOffsets[id]??0,"",controller.signal)] as const));
          if(controller.signal.aborted)return;
          setDisks(previous=>new Map(children.map(([id,p])=>[id,initial?p:stableSpacePage(previous.get(id),p)])));initial=false;
        }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:"用户占用汇总读取失败");}
        finally{if(!controller.signal.aborted)setBusy(false);}
      }while(queued&&!controller.signal.aborted);
      running=false;
    }
    refresh.current=()=>void load();void load();
    return()=>{controller.abort();refresh.current=()=>{};};
  },[nodeId,scanId,basis,sort,ascending,offset,filter,expandedKey,diskOffsetKey]);
  useEffect(()=>{refresh.current();},[result.revision]);
  useEffect(()=>{rememberSpaceView(nodeId,scanId,{directory:0,basis,sort,ascending,search,offset,expanded});},[nodeId,scanId,basis,sort,ascending,search,offset,expanded]);
  const back=useScanBackView(()=>"root");
  const total=page?.directory??result.nodes[0];
  const windows=result.platform==="windows";
  const identity=windows?"SID":"UID";
  const singleUser=result.owner_uid!=null || result.owner_sid!=null;
  function toggle(id:number){setExpanded(previous=>previous.includes(id)?previous.filter(value=>value!==id):[...previous.slice(-7),id]);}
  function sortBy(value:SpaceSort){if(sort===value)setAscending(v=>!v);else{setSort(value);setAscending(value==="name");}setOffset(0);}
  const heading=(value:SpaceSort,label:string)=><button type="button" className="disk-explorer__sort" onClick={()=>sortBy(value)}>{label} {sort===value?(ascending?"↑":"↓"):"↕"}</button>;
  function pager(p:SpacePage,onPage:(offset:number)=>void):ReactNode{return <div className="disk-explorer__pager"><span>共 {p.total.toLocaleString()} 项 · {p.total?`${p.offset+1}–${Math.min(p.total,p.offset+p.limit)}`:"0"}</span><button className="button button--secondary button--small" disabled={busy||p.offset===0} onClick={()=>onPage(Math.max(0,p.offset-p.limit))}>上一页</button><button className="button button--secondary button--small" disabled={busy||p.offset+p.limit>=p.total} onClick={()=>onPage(p.offset+p.limit)}>下一页</button></div>;}
  function sizeCells(entry:SpaceEntry,parent:SpaceEntry){const percent=parent[basis]>0?Math.min(100,100*entry[basis]/parent[basis]):0;return <><td className="number">{formatBytes(entry[basis])}{entry.incomplete?" +":""}</td><td><div className="disk-explorer__percent"><span>{percent.toFixed(1)}%</span><div><i style={{width:`${percent}%`}}/></div></div></td><td className="number">{entry.files.toLocaleString()}</td><td className="number">{entry.directories.toLocaleString()}</td></>;}
  return <div className="disk-explorer__visual" {...back.props}>
    <p className={result.status==="complete"?"hint":"disk-explorer__notice"} role="status">{result.paused?"扫描已暂停，已有用户占用仍可查看。":result.status==="running"?"正在扫描全机本地磁盘，用户占用持续更新。":result.status==="complete"?"用户占用扫描完成。":(reasons[result.reason]??"本次扫描未完成")+"。"}{result.status!=="complete"&&" 当前大小为已读取部分的下限；未读取的文件及用户可能尚未出现，百分比仅相对于已扫描数据。"}</p>
    {singleUser&&<p className="hint">统计用户：{identity} {result.owner_sid??result.owner_uid} · 按所有者汇总本地磁盘占用。</p>}
    <div className="disk-explorer__summary"><div><span>{singleUser?"所选用户实际占用":"全机实际占用"}</span><strong>{formatBytes(total.allocated)}{total.incomplete?" +":""}</strong></div><div><span>{singleUser?"所选用户文件大小":"全机文件大小"}</span><strong>{formatBytes(total.apparent)}</strong></div><div><span>唯一文件 / 目录</span><strong>{total.files.toLocaleString()} / {total.directories.toLocaleString()}</strong></div><div><span>{filter?"匹配用户":"已发现用户"}</span><strong>{page?.total.toLocaleString()??"—"}</strong></div></div>
    <div className="disk-explorer__filter"><label>筛选用户 / {identity}<input value={search} maxLength={128} onChange={e=>setSearch(e.target.value)} placeholder={windows?"所有者 SID":"用户名或 UID"}/></label><label>统计口径<select value={basis} onChange={e=>{setBasis(e.target.value as SpaceBasis);setOffset(0);}}><option value="allocated">实际磁盘占用</option><option value="apparent">文件大小（逻辑大小）</option></select></label><span className="hint">单击用户展开各磁盘分布；表头可对全部用户排序。</span></div>
    {error&&<p className="form-error" role="alert">{error} <button className="button button--secondary button--small" onClick={()=>refresh.current()}>重试</button></p>}
    {!page&&busy&&<p role="status">正在加载用户占用…</p>}
    {page&&<><div className="table-scroll"><table className="disk-explorer__tree"><thead><tr><th>{heading("name",`用户 / ${identity} · 磁盘`)}</th><th>{heading("size",basis==="allocated"?"实际占用":"文件大小")}</th><th>{heading("percent","占全机 / 用户")}</th><th>{heading("files","唯一文件数")}</th><th>目录数</th></tr></thead><tbody>{page.entries.map(owner=><Fragment key={owner.id}><tr><td><button type="button" className="disk-explorer__name" aria-expanded={expanded.includes(owner.id)} onClick={()=>toggle(owner.id)}><span aria-hidden="true">{expanded.includes(owner.id)?"▾":"▸"} </span>{owner.name}</button></td>{sizeCells(owner,total)}</tr>{expanded.includes(owner.id)&&(disks.get(owner.id)?<>{disks.get(owner.id)!.entries.map(disk=><tr key={disk.id}><td onContextMenu={e=>pathMenu.open(e,disk.name)}><span className="disk-explorer__user-disk">{disk.name}</span></td>{sizeCells(disk,owner)}</tr>)}{disks.get(owner.id)!.total>disks.get(owner.id)!.limit&&<tr><td colSpan={5}>{pager(disks.get(owner.id)!,offset=>setDiskOffsets(old=>({...old,[owner.id]:offset})))}</td></tr>}</>:<tr><td colSpan={5}>正在加载磁盘分布…</td></tr>)}</Fragment>)}</tbody></table></div>{!page.entries.length&&<p className="table-empty">{filter?"没有匹配的用户。":"尚未读取到用户占用。"}</p>}{pager(page,setOffset)}</>}
    <p className="hint">{windows?"Windows 按所有者 SID 统计文件和目录，硬链接只计一次，跳过重解析点。":"按每个文件、目录和符号链接自身的所有者 UID 归属，包含系统用户及已删除账户的 UID；目录内其他用户的文件计入各自所有者。覆盖可读取的已挂载本地文件系统，排除网络和虚拟文件系统；硬链接及重复挂载去重。共享块、压缩、快照、文件系统保留空间、未挂载磁盘和已删除但仍打开的文件无法完整归属，因此汇总可能与磁盘总使用量不同。"}</p>
    <p className="hint">{result.visited.toLocaleString()} 个已扫描条目 · {result.errors} 个读取问题 · {result.hardlinks} 个重复硬链接 · {result.skipped_mounts} 个挂载边界。{(windows?!result.administrator:result.uid!==0)&&"当前为普通用户扫描，无权读取的文件不会计入。"}</p>
    {pathMenu.content}
  </div>;
}
