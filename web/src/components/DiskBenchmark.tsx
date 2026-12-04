import { useEffect, useRef, useState } from "react";
import { benchmarkStatus, cancelBenchmark, startBenchmark, type BenchmarkJob, type BenchmarkProfile, type BenchmarkRequest, type Direction } from "../api/diskBenchmark";
import { formatBytes } from "../lib/format";
import { capacityKnown, isNetworkStorage, scanDiskTargets } from "../lib/storageMounts";
import type { NodeSummary } from "../types/monitoring";
import { AdminCredentialFields, useAdminCredentials } from "./AdminCredentials";
import "./DiskBenchmark.css";

const localFs = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "ntfs", "refs"]);
const directions: Direction[] = ["read", "write"];
const sizeLabel = (size: number) => size === 1024 ? "1 GiB" : size + " MiB";
const profileLabel = (p: BenchmarkProfile) => (p.random ? "随机 " : "顺序 ") + (p.kib === 1024 ? "1 MiB" : p.kib + " KiB");
type Action = {start: BenchmarkRequest} | {cancel: string};

export function DiskBenchmark({nodes}: {nodes: NodeSummary[]}) {
  const [selected, setSelected] = useState("");
  const node = nodes.find(n => n.id === selected) ?? nodes.find(n => n.online && !n.monitoring_paused) ?? nodes[0];
  return <section className="panel disk-benchmark" aria-label="磁盘测速">
    <header className="panel-header"><div><h2>磁盘测速</h2><p>在选定卷的临时文件上测量顺序和随机读写速度。</p></div>
      {node && <label>节点<select value={node.id} onChange={e => setSelected(e.target.value)}>
        {nodes.map(n => <option key={n.id} value={n.id}>{n.hostname}{n.online ? "" : " · 离线"}</option>)}
      </select></label>}
    </header>
    {node ? <NodeBenchmark key={node.id} node={node}/> : <p className="table-empty">暂无已注册节点。</p>}
  </section>;
}

function NodeBenchmark({node}: {node: NodeSummary}) {
  const [mount, setMount] = useState("");
  const [size, setSize] = useState(64);
  const [rounds, setRounds] = useState(1);
  const [profiles, setProfiles] = useState<BenchmarkProfile[]>([]);
  const [job, setJob] = useState<BenchmarkJob | null>(null);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const version = useRef(0);
  const alive = useRef(false);
  const auth = useAdminCredentials([node.id]);
  const windows = /windows/i.test(node.os_name);
  const active = job?.status === "running" || job?.status === "cancelling";
  const disks = (node.metrics?.disks ?? []).filter(d => localFs.has(d.file_system.toLowerCase()) && capacityKnown(d)
    && !isNetworkStorage(d) && !d.mount?.read_only && (windows ? /^[a-z]:[\\/]$/i.test(d.mount_point) : !!d.mount?.device_id));
  const volumes = scanDiskTargets(disks, node.metrics?.block_devices, false);
  const selected = volumes.find(v => v.disk.mount_point === mount)?.disk;
  const enough = !!selected && selected.available_bytes >= (size + 2048) * 1024 * 1024;
  const canStart = loaded && node.online && !node.monitoring_paused && !node.agent_service_desired_stopped && enough && !active && !busy && !pending;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    const current = version.current;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 5000;
      try {
        const value = await benchmarkStatus(node.id, controller.signal);
        if (controller.signal.aborted || version.current !== current) return;
        setProfiles(value.profiles); setJob(value.job); setLoaded(true); setPollError("");
        delay = value.job?.status === "running" || value.job?.status === "cancelling" ? 1000 : 15000;
      } catch (e) {
        if (!controller.signal.aborted && version.current === current) setPollError(e instanceof Error ? e.message : "无法读取测速进度");
      }
      if (!controller.signal.aborted && version.current === current) timer = setTimeout(poll, delay);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [node.id, refresh]);

  async function execute(action: Action) {
    setBusy(true); setError("");
    version.current++;
    try {
      await auth.prepare();
      if (!alive.current) return;
      const result = "start" in action ? await startBenchmark(node.id, action.start) : await cancelBenchmark(node.id, action.cancel);
      if (alive.current) { setJob(result.job); setPending(null); }
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : "测速操作失败");
    } finally {
      if (alive.current) { setBusy(false); setRefresh(x => x + 1); }
    }
  }
  function choose(action: Action) {
    setError("");
    if (auth.ready && auth.mode === "saved") void execute(action);
    else setPending(action);
  }
  function start(row: number | null) { if (canStart) choose({start: {mount, size_mib: size, rounds, row}}); }
  const phase = job?.phase;
  return <div className="disk-benchmark__body">
    <div className="disk-benchmark__controls">
      <label>目标卷<select value={active && job ? job.request.mount : selected ? mount : ""} disabled={active || busy || !!pending} onChange={e => setMount(e.target.value)}>
        <option value="">{volumes.length ? "请选择磁盘或挂载点" : "暂无可测速的本地卷"}</option>
        {active && job && !volumes.some(v => v.disk.mount_point === job.request.mount) && <option value={job.request.mount}>{job.request.mount}</option>}
        {volumes.map(({disk,key}) => <option key={key} value={disk.mount_point}>{disk.mount_point} · {disk.name} · 可用 {formatBytes(disk.available_bytes)}</option>)}
      </select></label>
      <label>测试文件<select value={active && job ? job.request.size_mib : size} disabled={active || busy || !!pending} onChange={e => setSize(Number(e.target.value))}>
        {[64,256,1024].map(n => <option key={n} value={n}>{sizeLabel(n)}</option>)}
      </select></label>
      <label>测量轮数<select value={active && job ? job.request.rounds : rounds} disabled={active || busy || !!pending} onChange={e => setRounds(Number(e.target.value))}>
        {[1,3,5].map(n => <option key={n} value={n}>{n} 轮</option>)}
      </select></label>
      {active && job ? <button type="button" className="button button--secondary" disabled={busy || !!pending || job.status === "cancelling"} onClick={() => choose({cancel:job.id})}>停止测速</button>
        : <button type="button" className="button" disabled={!canStart} onClick={() => start(null)}>全部测速</button>}
    </div>
    <p className="hint">每项读、写各测 2 秒，多轮取最高值。测速会占用磁盘带宽，结束后释放测试文件；可用空间需额外保留 2 GiB。</p>
    {selected && !enough && <p role="status">所选卷的可用空间不足，请减小测试文件或选择其他卷。</p>}
    {pending && <div className="disk-benchmark__auth">
      <AdminCredentialFields auth={auth} disabled={busy} platform={windows ? "windows" : "linux"}/>
      <div><button className="button" type="button" disabled={busy || !auth.ready} onClick={() => void execute(pending)}>{busy ? "验证中…" : "start" in pending ? "验证并开始测速" : "验证并停止测速"}</button>
      <button className="button button--secondary" type="button" disabled={busy} onClick={() => { auth.clear(); setPending(null); }}>返回</button></div>
    </div>}
    {(error || pollError) && <p className="disk-benchmark__error" role="alert">{error || pollError}</p>}
    {job && <div className="disk-benchmark__state" role="status">
      <strong>{job.message}</strong><span>{job.request.mount} · {sizeLabel(job.request.size_mib)} · {job.request.rounds} 轮 · {new Date(job.started_at).toLocaleString()}</span>
      {active && <><progress max={job.total} value={job.completed}/><span>{job.completed}/{job.total}{phase && profiles[phase.row] ? " · " + profileLabel(profiles[phase.row]) + " Q" + profiles[phase.row].queue + " · " + (phase.direction === "read" ? "读取" : "写入") + " · 第 " + phase.round + " 轮" : ""}</span></>}
      {!active && <span>{job.released === true ? "临时空间已释放" : "尚未收到节点的空间释放确认"}</span>}
    </div>}
    {!!profiles.length && <div className="table-scroll"><table className="disk-benchmark__table">
      <thead><tr><th scope="col">测试项目</th><th scope="col">读取 <small>MB/s</small></th><th scope="col">写入 <small>MB/s</small></th><th scope="col">单项测试</th></tr></thead>
      <tbody>{profiles.map((p,i) => <tr key={i}>
        <th scope="row">{profileLabel(p)} <small>Q{p.queue}T{p.threads}</small></th>
        {directions.map(dir => <td key={dir} className={active && phase?.row === i && phase.direction === dir ? "is-measuring" : ""}>{job?.results[i]?.[dir]?.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2}) ?? "—"}</td>)}
        <td><button type="button" className="button button--secondary button--small" disabled={!canStart} aria-label={"测试" + profileLabel(p) + " Q" + p.queue + "T" + p.threads} onClick={() => start(i)}>测速</button></td>
      </tr>)}</tbody>
    </table></div>}
  </div>;
}
